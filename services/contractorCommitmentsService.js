// @ts-check
/**
 * ============================================================================
 * STRUCTURED CONTRACTOR COMMITMENTS SERVICE
 * (`services/contractorCommitmentsService.js`)
 * ============================================================================
 * Manages recurring monthly contractor commitments (`fixed_monthly` or
 * `day_rate`: `day_rate * days_per_month`) attached to `pulse_outgoing_items`
 * (`section = 'contractor'`).
 *
 * Materializes forecast `pulse_contractor_entries` placeholders for OPEN future
 * months ONLY (`period_ym > reconciledThroughYm`), leaving closed months and
 * matched real supplier bills 100% untouched. Compiles canonical `OutgNotes`
 * `raw_block` strings and recomputes `monthly_ym_amounts[ym]` so the paired
 * Google Sheet Bridge (`Outgoings` + `OutgNotes`) stays 100% in sync.
 *
 * Pre-migration safe: probes `checkApPhase1SchemaStatus` and degrades cleanly
 * to `pulse_outgoing_items.metadata.contractorCommitments` until Migration 0073
 * is applied in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17). Zero `sheetsClient` imports.
 * ============================================================================
 */

import crypto from "node:crypto";
import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { loadClientPaymentTranchesBundle } from "./paymentTranchesSchemaStatus.js";
import { isSettledTranche, resolveEffectiveTrancheDateYmd } from "../utils/paymentTranchesEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { checkApPhase1SchemaStatus, extractApPaymentRunConfig, isMissingApPhase1SchemaError } from "./apTimingAndAllocationsSchemaStatus.js";
import { loadClientYmLookups_, computeOutgoingFyTotals_ } from "./relationalWorkspaceInputsService.js";
import { convertColMapToYmMap, convertYmMapToColMap } from "./phase8BridgeLayoutService.js";
import { addDaysYmd, computeScheduledApRunDateYmd, normalizePaymentDateYmd } from "../utils/expensePaymentDateEngine.js";
import { toSheetDateFormat } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/contractorCommitmentsService.js must never run in browser code."
  );
}

const YM_RE = /^\d{4}-\d{2}$/;
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function parseNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const cleaned = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return fallback;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function monthEndYmd(ym) {
  const [y, m] = String(ym || "").split("-").map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return "";
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
}

function shiftYm(ym, delta) {
  const [y, m] = String(ym || "").split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function computeCommitmentMonthlyAmount(commitment) {
  const cType = String(commitment?.commitment_type ?? commitment?.commitmentType ?? "fixed_monthly").trim().toLowerCase();
  if (cType === "day_rate") {
    const rate = Math.max(0, parseNum(commitment?.day_rate ?? commitment?.dayRate, 0));
    const days = Math.max(0, parseNum(commitment?.days_per_month ?? commitment?.daysPerMonth, 0));
    return ROUND2(rate * days);
  }
  return ROUND2(Math.max(0, parseNum(commitment?.monthly_amount ?? commitment?.monthlyAmount, 0)));
}

export function buildCommitmentPlaceholderAppId(commitmentId, periodYm) {
  const idPart = String(commitmentId || "COMMIT").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase() || "COMMIT";
  const ymPart = String(periodYm || "").replace("-", "");
  return `PLACE-COMMIT-${idPart}-${ymPart}`;
}

function buildCommitmentRawBlock({ appId, amount, recDate, payDate, description }) {
  const safeDesc = sanitizeFormulaInput(String(description || "Contractor commitment").replace(/[{}]/g, "").replace(/[\r\n]+/g, " ").trim().slice(0, 180));
  return `{App ID: ${appId}}{Amt: ${ROUND2(amount).toFixed(2)}}{Status: Placeholder}{Rec date: ${recDate}}{Pay date: ${payDate}}{Description: ${safeDesc}}`;
}

function normalizeCommitmentRow(row) {
  const monthlyAmt = computeCommitmentMonthlyAmount(row);
  return {
    id: row.id,
    clientId: row.client_id,
    outgoingItemId: row.outgoing_item_id,
    supplierMatchName: String(row.supplier_match_name || "").trim(),
    title: String(row.title || "").trim(),
    commitmentType: row.commitment_type === "day_rate" ? "day_rate" : "fixed_monthly",
    dayRate: ROUND2(parseNum(row.day_rate, 0)),
    daysPerMonth: ROUND2(parseNum(row.days_per_month, 0)),
    monthlyAmount: monthlyAmt,
    vatApplicable: String(row.vat_applicable || "Yes").trim() || "Yes",
    invoiceTiming: String(row.invoice_timing || "Curr").trim() || "Curr",
    paymentLagDays: Math.max(0, Math.min(365, Math.round(parseNum(row.payment_lag_days, 30)))),
    startYm: String(row.start_ym || "").trim(),
    endYm: row.end_ym ? String(row.end_ym).trim() : null,
    isActive: row.is_active !== false,
    notes: String(row.notes || "").trim(),
    updatedAt: row.updated_at || null,
  };
}

const GENERIC_SUPPLIER_TOKENS = new Set([
  "ltd", "limited", "llp", "plc", "inc", "corp", "llc", "co", "company",
  "the", "and", "services", "service", "consulting", "consultant", "contractors",
  "contractor", "group", "solutions", "agency", "studio", "digital", "media",
  "creative", "design", "management", "uk", "london", "international",
]);

function matchesSupplierFuzzy(desc, supplierMatchName) {
  const cleanTokens = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !GENERIC_SUPPLIER_TOKENS.has(t));
  const needleTokens = cleanTokens(supplierMatchName);
  const rawNeedle = String(supplierMatchName || "").trim().toLowerCase();
  if (!rawNeedle || rawNeedle.length < 4 || needleTokens.length === 0) return false;
  const hay = String(desc || "").trim().toLowerCase();
  if (!hay) return false;
  if (hay.includes(rawNeedle)) return true;
  const hayTokens = new Set(cleanTokens(hay));
  if (hayTokens.size === 0) return false;
  const matchCount = needleTokens.filter((t) => hayTokens.has(t)).length;
  return needleTokens.length === 1
    ? matchCount === 1 && needleTokens[0].length >= 5
    : matchCount === needleTokens.length;
}

async function resolveReconciledThroughYm(supabase, clientId) {
  try {
    const { data } = await supabase
      .from("bank_recon_periods")
      .select("month_key, is_complete")
      .eq("client_id", clientId)
      .eq("is_complete", true)
      .order("month_key", { ascending: false })
      .limit(1);
    const mk = String(data?.[0]?.month_key || "").trim();
    if (/^\d{4}$/.test(mk)) {
      return `20${mk.slice(0, 2)}-${mk.slice(2, 4)}`;
    }
  } catch {
    // fallback below
  }
  const prev = new Date();
  prev.setUTCDate(1);
  prev.setUTCMonth(prev.getUTCMonth() - 1);
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Lists contractor commitments for a client (optionally filtered to one contractor row).
 */
export async function listContractorCommitments({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  outgoingItemId = null,
  supabase = null,
}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Database is not configured.");
  let cid = String(clientId || "").trim();
  if (!cid) {
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: clientSheetId, clientName });
    cid = sbCtx?.clientId || "";
  }
  if (!cid) throw new Error("Client workspace could not be resolved.");

  const status = await checkApPhase1SchemaStatus({ supabase: sb });
  if (status.commitmentsTableReady) {
    const { data, error } = await fetchAllPagedRows((from, to) => {
      let q = sb
        .from("pulse_contractor_commitments")
        .select("id, client_id, outgoing_item_id, supplier_match_name, title, commitment_type, day_rate, days_per_month, monthly_amount, vat_applicable, invoice_timing, payment_lag_days, start_ym, end_ym, is_active, notes, updated_at")
        .eq("client_id", cid)
        .order("start_ym", { ascending: false })
        .order("id", { ascending: true });
      if (outgoingItemId) q = q.eq("outgoing_item_id", outgoingItemId);
      return q.range(from, to);
    });
    if (error && !isMissingApPhase1SchemaError(error)) {
      throw new Error(`Failed loading contractor commitments: ${error.message}`);
    }
    return {
      success: true,
      schemaReady: true,
      commitments: (data || []).map(normalizeCommitmentRow),
    };
  }

  // Pre-0073 metadata fallback
  const { data: outgRows } = await fetchAllPagedRows((from, to) => {
    let q = sb
      .from("pulse_outgoing_items")
      .select("id, metadata")
      .eq("client_id", cid)
      .eq("section", "contractor")
      .order("id", { ascending: true });
    if (outgoingItemId) q = q.eq("id", outgoingItemId);
    return q.range(from, to);
  });
  const list = [];
  for (const row of outgRows || []) {
    const rawArr = Array.isArray(row?.metadata?.contractorCommitments) ? row.metadata.contractorCommitments : [];
    for (const c of rawArr) {
      if (c && typeof c === "object") list.push(normalizeCommitmentRow({ ...c, client_id: cid, outgoing_item_id: row.id }));
    }
  }
  return { success: true, schemaReady: false, commitments: list };
}

/**
 * Pure deterministic materializer (callable with real or in-memory Supabase).
 * Generates/updates `PLACE-COMMIT-*` forecast entries for open future months only.
 */
export async function materializeContractorCommitmentEntries({
  supabase,
  clientId,
  clientName = "",
  outgoingItemId,
  fyCalendar = null,
  reconciledThroughYm = "",
  commitmentsOverride = null,
  dryRun = false,
}) {
  if (!supabase || !clientId || !outgoingItemId) {
    return { placeholdersCreated: 0, placeholdersUpdated: 0, placeholdersRemoved: 0, touchedMonths: [] };
  }
  const status = await checkApPhase1SchemaStatus({ supabase });

  const { data: outgItem, error: outgErr } = await supabase
    .from("pulse_outgoing_items")
    .select("id, name, section, sheet_row_num, vat_applicable, invoice_timing, payment_timing, monthly_ym_amounts, metadata")
    .eq("client_id", clientId)
    .eq("id", outgoingItemId)
    .maybeSingle();
  if (outgErr || !outgItem) return { placeholdersCreated: 0, placeholdersUpdated: 0, placeholdersRemoved: 0, touchedMonths: [] };

  let commitments = Array.isArray(commitmentsOverride) ? commitmentsOverride : null;
  if (!commitments) {
    const res = await listContractorCommitments({ clientId, outgoingItemId, supabase });
    commitments = res.commitments || [];
  }

  const closedCutoffYm =
    YM_RE.test(String(reconciledThroughYm || "").trim())
      ? String(reconciledThroughYm).trim()
      : await resolveReconciledThroughYm(supabase, clientId);

  const calMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months.map((m) => String(m?.ym || "").trim()).filter((ym) => YM_RE.test(ym)) : [];
  const defaultMaxYm = calMonths.length > 0 ? calMonths[calMonths.length - 1] : shiftYm(closedCutoffYm, 24);
  const openMonths = [...new Set(
    calMonths.length > 0
      ? calMonths.filter((ym) => ym > closedCutoffYm)
      : Array.from({ length: 24 }, (_, i) => shiftYm(closedCutoffYm, i + 1))
  )].sort();

  const { data: existingEntriesRes } = await fetchAllPagedRows((from, to) => {
    const baseCols = "id, outgoing_item_id, period_ym, block_order, entry_type, external_app_id, amount, status, received_date, payment_date, description, is_placeholder, raw_block";
    const cols = status.contractorEntriesCommitmentReady ? `${baseCols}, commitment_id` : baseCols;
    return supabase
      .from("pulse_contractor_entries")
      .select(cols)
      .eq("client_id", clientId)
      .eq("outgoing_item_id", outgoingItemId)
      .order("id", { ascending: true })
      .range(from, to);
  });
  const allEntries = Array.isArray(existingEntriesRes) ? existingEntriesRes : [];

  const desiredByAppId = new Map();
  const touchedMonths = new Set();
  const tkiForRun = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const apRunCfg = extractApPaymentRunConfig(tkiForRun);

  for (const c of commitments) {
    if (!c || c.isActive === false) continue;
    const expectedAmt = computeCommitmentMonthlyAmount(c);
    if (expectedAmt <= 0.005) continue;
    const endYm = c.endYm && YM_RE.test(c.endYm) ? c.endYm : defaultMaxYm;
    for (const ym of openMonths) {
      if (ym < c.startYm || ym > endYm) continue;
      const appId = buildCommitmentPlaceholderAppId(c.id, ym);
      const monthEntries = allEntries.filter((e) => e.period_ym === ym && e.entry_type !== "note");
      const matchedRealTotal = ROUND2(
        monthEntries
          .filter((e) => !e.is_placeholder && !String(e.external_app_id || "").toUpperCase().startsWith("PLACE-"))
          .filter(
            (e) =>
              (c.id && e.commitment_id === c.id) ||
              matchesSupplierFuzzy(e.description, c.supplierMatchName)
          )
          .reduce((s, e) => s + parseNum(e.amount, 0), 0)
      );
      if (matchedRealTotal >= expectedAmt - 0.02) {
        // Real supplier bill fully covers this commitment month — no placeholder needed
        continue;
      }
      const remainingAmt = ROUND2(expectedAmt - matchedRealTotal);
      if (remainingAmt <= 0.005) continue;

      const invTiming = String(c.invoiceTiming || outgItem.invoice_timing || "Curr").trim().toLowerCase();
      const recYm = invTiming === "next" ? shiftYm(ym, 1) : ym;
      const recYmd = monthEndYmd(recYm);
      const basePayYmd = addDaysYmd(recYmd, c.paymentLagDays ?? 30);
      const payYmd = apRunCfg && apRunCfg.mode !== "terms"
        ? (computeScheduledApRunDateYmd(basePayYmd, apRunCfg) || basePayYmd)
        : basePayYmd;
      const sheetRec = toSheetDateFormat(recYmd) || recYmd;
      const sheetPay = toSheetDateFormat(payYmd) || payYmd;
      const desc = c.title || c.supplierMatchName || outgItem.name || "Contractor commitment";

      desiredByAppId.set(appId, {
        commitmentId: c.id,
        periodYm: ym,
        externalAppId: appId,
        amount: remainingAmt,
        receivedDate: sheetRec,
        paymentDate: sheetPay,
        description: desc,
        rawBlock: buildCommitmentRawBlock({ appId, amount: remainingAmt, recDate: sheetRec, payDate: sheetPay, description: desc }),
      });
    }
  }

  let placeholdersCreated = 0;
  let placeholdersUpdated = 0;
  let placeholdersRemoved = 0;

  const existingPlaceCommit = allEntries.filter(
    (e) => e.is_placeholder && String(e.external_app_id || "").toUpperCase().startsWith("PLACE-COMMIT-")
  );
  const existingByAppId = new Map(existingPlaceCommit.map((e) => [String(e.external_app_id).trim(), e]));

  // Remove stale placeholders for open months ONLY (never touch closed months)
  const removeIds = [];
  for (const ex of existingPlaceCommit) {
    if (ex.period_ym <= closedCutoffYm) continue;
    if (!desiredByAppId.has(String(ex.external_app_id || "").trim())) {
      removeIds.push(ex.id);
      touchedMonths.add(ex.period_ym);
    }
  }
  if (removeIds.length > 0) {
    if (!dryRun) {
      const { error: delErr } = await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .in("id", removeIds);
      if (delErr) throw new Error(`Failed removing stale commitment placeholders: ${delErr.message}`);
    }
    placeholdersRemoved = removeIds.length;
  }

  // Upsert desired placeholders
  for (const [appId, desired] of desiredByAppId.entries()) {
    const ex = existingByAppId.get(appId);
    if (ex) {
      if (Math.abs(parseNum(ex.amount, 0) - desired.amount) <= 0.01 && ex.description === desired.description && ex.payment_date === desired.paymentDate) {
        continue;
      }
      if (!dryRun) {
        const { error: updErr } = await supabase
          .from("pulse_contractor_entries")
          .update({
            amount: desired.amount,
            received_date: desired.receivedDate,
            payment_date: desired.paymentDate,
            description: desired.description,
            raw_block: desired.rawBlock,
            ...(status.contractorEntriesCommitmentReady ? { commitment_id: desired.commitmentId } : {}),
          })
          .eq("client_id", clientId)
          .eq("id", ex.id);
        if (updErr) throw new Error(`Failed updating commitment placeholder: ${updErr.message}`);
      }
      placeholdersUpdated++;
      touchedMonths.add(desired.periodYm);
    } else {
      const monthEntries = allEntries.filter((e) => e.period_ym === desired.periodYm);
      const nextOrder = monthEntries.reduce((m, e) => Math.max(m, Number(e.block_order) || 0), -1) + 1;
      if (!dryRun) {
        const { error: insErr } = await supabase
          .from("pulse_contractor_entries")
          .insert({
            client_id: clientId,
            client_name: clientName,
            outgoing_item_id: outgoingItemId,
            entry_type: "placeholder",
            period_ym: desired.periodYm,
            sheet_row_num: outgItem.sheet_row_num ?? null,
            block_order: nextOrder,
            external_app_id: appId,
            amount: desired.amount,
            status: "Placeholder",
            received_date: desired.receivedDate,
            payment_date: desired.paymentDate,
            description: desired.description,
            is_placeholder: true,
            raw_block: desired.rawBlock,
            ...(status.contractorEntriesCommitmentReady ? { commitment_id: desired.commitmentId } : {}),
          });
        if (insErr) throw new Error(`Failed inserting commitment placeholder: ${insErr.message}`);
      }
      placeholdersCreated++;
      touchedMonths.add(desired.periodYm);
    }
  }

  // Recompute field_notes, cell_notes, monthly_ym_amounts, monthly_amounts, fy_totals for touched open months
  if (!dryRun && touchedMonths.size > 0) {
    await syncOutgoingItemNotesAndTotalsForMonths({
      supabase,
      clientId,
      outgoingItemId,
      touchedMonths: [...touchedMonths],
      updateAmounts: true,
    });
  }

  return {
    placeholdersCreated,
    placeholdersUpdated,
    placeholdersRemoved,
    touchedMonths: [...touchedMonths].sort(),
  };
}

/**
 * Projects `pulse_contractor_entries` blocks into `pulse_outgoing_items`
 * `field_notes["ym:..."]`, `cell_notes[colIdx]`, and optionally recomputes
 * `monthly_ym_amounts`, `monthly_amounts`, and `fy_totals` for touched months.
 *
 * @param {{ supabase: any, clientId: string, outgoingItemId: string, touchedMonths: string[], updateAmounts?: boolean }} params
 */
export async function syncOutgoingItemNotesAndTotalsForMonths({
  supabase,
  clientId,
  outgoingItemId,
  touchedMonths,
  updateAmounts = true,
}) {
  if (!supabase || !clientId || !outgoingItemId || !Array.isArray(touchedMonths) || touchedMonths.length === 0) {
    return;
  }
  const uniqueMonths = [...new Set(touchedMonths.map((ym) => String(ym || "").trim()).filter((ym) => YM_RE.test(ym)))];
  if (uniqueMonths.length === 0) return;

  const [{ data: outgItem, error: outgErr }, { data: entries, error: entErr }, ymLookups, tranchesBundle] = await Promise.all([
    supabase
      .from("pulse_outgoing_items")
      .select("id, sheet_row_num, monthly_amounts, monthly_ym_amounts, fy_totals, field_notes, cell_notes")
      .eq("client_id", clientId)
      .eq("id", outgoingItemId)
      .maybeSingle(),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_contractor_entries")
        .select("id, period_ym, block_order, amount, entry_type, external_app_id, received_date, description, raw_block")
        .eq("client_id", clientId)
        .eq("outgoing_item_id", outgoingItemId)
        .in("period_ym", uniqueMonths)
        .order("block_order", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    loadClientYmLookups_({ clientId }, supabase).catch((err) => {
      console.warn("[contractorCommitmentsService] Failed loading YM lookups:", err?.message || err);
      return null;
    }),
    loadClientPaymentTranchesBundle(supabase, clientId).catch(() => ({ byContractorEntryId: new Map() })),
  ]);
  const tranchesByCeId = tranchesBundle?.byContractorEntryId instanceof Map ? tranchesBundle.byContractorEntryId : new Map();
  if (outgErr || !outgItem) return;
  if (entErr) throw new Error(`Failed reading contractor entries for note sync: ${entErr.message}`);

  const fieldNotes =
    outgItem.field_notes && typeof outgItem.field_notes === "object" ? { ...outgItem.field_notes } : {};
  const cellNotes =
    outgItem.cell_notes && typeof outgItem.cell_notes === "object" ? { ...outgItem.cell_notes } : {};
  const monthlyAmounts =
    outgItem.monthly_amounts && typeof outgItem.monthly_amounts === "object" ? { ...outgItem.monthly_amounts } : {};
  const monthlyYmAmounts =
    outgItem.monthly_ym_amounts && typeof outgItem.monthly_ym_amounts === "object"
      ? { ...outgItem.monthly_ym_amounts }
      : {};
  const ymToCol = ymLookups?.Outgoings?.ymToCol;
  const colToYm = ymLookups?.Outgoings?.colToYm;

  const rowsByYm = new Map();
  for (const e of entries || []) {
    if (!e || e.entry_type === "note") continue;
    const ym = String(e.period_ym || "").trim();
    if (!ym) continue;
    if (!rowsByYm.has(ym)) rowsByYm.set(ym, []);
    rowsByYm.get(ym).push(e);
  }

  for (const ym of uniqueMonths) {
    const mEntries = rowsByYm.get(ym) || [];
    const combinedNoteBlocks = mEntries
      .map((e) => {
        const ceTr = e?.id ? tranchesByCeId.get(e.id) : null;
        if (Array.isArray(ceTr) && ceTr.length >= 2) {
          const raw = String(e.raw_block || "").trim();
          const appId = String(e.external_app_id || "").trim() || (raw.match(/\{App ID:\s*([^}]*)\}/i)?.[1] || "").trim();
          const recStr = (raw.match(/\{Rec date:\s*([^}]*)\}/i)?.[1] || "").trim() || String(e.received_date || "").replace(/^(\d{4})-(\d{2})-(\d{2})$/, "$3/$2/$1");
          const desc = (raw.match(/\{Description:\s*([^}]*)\}/i)?.[1] || "").trim() || String(e.description || "").trim();
          return [...ceTr]
            .sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0))
            .map((tr) => {
              const st = isSettledTranche(tr) ? "Part-paid (paid)" : "Part-paid (balance)";
              const payYmd = resolveEffectiveTrancheDateYmd(tr);
              const payStr = payYmd ? payYmd.replace(/^(\d{4})-(\d{2})-(\d{2})$/, "$3/$2/$1") : "";
              return `{App ID: ${appId}}{Amt: ${(Number(tr.amount_net) || 0).toFixed(2)}}{Status: ${st}}{Rec date: ${recStr}}{Pay date: ${payStr}}{Description: ${desc}}`;
            })
            .join("\n\n");
        }
        return String(e.raw_block || "").trim();
      })
      .filter(Boolean)
      .join("");
    const colIdx = ymToCol instanceof Map ? ymToCol.get(ym) : undefined;
    if (combinedNoteBlocks) {
      fieldNotes[`ym:${ym}`] = combinedNoteBlocks;
      if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = combinedNoteBlocks;
    } else {
      delete fieldNotes[`ym:${ym}`];
      if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
    }

    if (updateAmounts) {
      const sum = ROUND2(mEntries.reduce((s, e) => s + parseNum(e.amount, 0), 0));
      if (mEntries.length > 0 || Math.abs(sum) > 0.005) {
        monthlyYmAmounts[ym] = sum;
      } else {
        delete monthlyYmAmounts[ym];
      }
    }
  }

  /** @type {Record<string, any>} */
  const updatePayload = {
    field_notes: fieldNotes,
    cell_notes: cellNotes,
  };
  if (updateAmounts) {
    const mergedYmAmounts = { ...convertColMapToYmMap(monthlyAmounts, colToYm), ...monthlyYmAmounts };
    for (const ym of uniqueMonths) {
      if (!Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)) {
        delete mergedYmAmounts[ym];
      }
    }
    const nextMonthlyAmounts = {
      ...monthlyAmounts,
      ...convertYmMapToColMap(mergedYmAmounts, ymToCol),
    };
    for (const ym of uniqueMonths) {
      const colIdx = ymToCol instanceof Map ? ymToCol.get(ym) : undefined;
      if (Number.isInteger(colIdx) && !Object.prototype.hasOwnProperty.call(mergedYmAmounts, ym)) {
        delete nextMonthlyAmounts[String(colIdx)];
      }
    }
    updatePayload.monthly_ym_amounts = mergedYmAmounts;
    updatePayload.monthly_amounts = nextMonthlyAmounts;
    updatePayload.fy_totals = computeOutgoingFyTotals_(nextMonthlyAmounts, outgItem.fy_totals, outgItem.sheet_row_num);
  }

  const { error: outgUpdErr } = await supabase
    .from("pulse_outgoing_items")
    .update(updatePayload)
    .eq("client_id", clientId)
    .eq("id", outgoingItemId);
  if (outgUpdErr) throw new Error(`Failed updating contractor item notes/totals: ${outgUpdErr.message}`);
}

/**
 * Re-materializes open-month `PLACE-COMMIT-*` forecast entries for all active
 * contractor commitments belonging to a client. Fast no-op when none exist.
 *
 * @param {{ clientId: string, clientName?: string, supabase?: any, dryRun?: boolean }} params
 */
export async function reconcileClientContractorCommitments({
  clientId,
  clientName = "",
  supabase = null,
  dryRun = false,
}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !clientId) {
    return {
      placeholdersCreated: 0,
      placeholdersUpdated: 0,
      placeholdersRemoved: 0,
      touchedOutgoingItems: 0,
      logs: [],
    };
  }
  const { commitments } = await listContractorCommitments({ clientId, supabase: sb });
  const activeByOutgoingId = new Map();
  for (const c of commitments || []) {
    if (!c || c.isActive === false || !c.outgoingItemId) continue;
    if (!activeByOutgoingId.has(c.outgoingItemId)) activeByOutgoingId.set(c.outgoingItemId, []);
    activeByOutgoingId.get(c.outgoingItemId).push(c);
  }
  if (activeByOutgoingId.size === 0) {
    return {
      placeholdersCreated: 0,
      placeholdersUpdated: 0,
      placeholdersRemoved: 0,
      touchedOutgoingItems: 0,
      logs: [],
    };
  }

  const tki = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
  const fyCalendar =
    tki?.fyCalendar ||
    (tki?.fy_start_date
      ? computeFyCalendar(tki.fy_start_date, { fyCount: Math.max(3, Number(tki?.fy_count) || 3) })
      : null);

  let placeholdersCreated = 0;
  let placeholdersUpdated = 0;
  let placeholdersRemoved = 0;
  let touchedOutgoingItems = 0;
  for (const [outgoingItemId, list] of activeByOutgoingId.entries()) {
    const res = await materializeContractorCommitmentEntries({
      supabase: sb,
      clientId,
      clientName,
      outgoingItemId,
      fyCalendar,
      commitmentsOverride: list,
      dryRun,
    });
    placeholdersCreated += res.placeholdersCreated || 0;
    placeholdersUpdated += res.placeholdersUpdated || 0;
    placeholdersRemoved += res.placeholdersRemoved || 0;
    if ((res.placeholdersCreated || 0) + (res.placeholdersUpdated || 0) + (res.placeholdersRemoved || 0) > 0) {
      touchedOutgoingItems++;
    }
  }
  const totalChanges = placeholdersCreated + placeholdersUpdated + placeholdersRemoved;
  const logs =
    totalChanges > 0
      ? [
          `[Contractor commitments] Reconciled ${touchedOutgoingItems} contractor(s): +${placeholdersCreated} created, ${placeholdersUpdated} updated, -${placeholdersRemoved} removed${dryRun ? " (dry run)" : ""}.`,
        ]
      : [];
  return {
    placeholdersCreated,
    placeholdersUpdated,
    placeholdersRemoved,
    touchedOutgoingItems,
    logs,
  };
}

/**
 * Creates or updates a contractor commitment and materializes open-month placeholders.
 *
 * @param {object} params
 * @param {any} params.sessionUser
 * @param {string} [params.clientId]
 * @param {string} [params.clientSheetId]
 * @param {string} [params.clientName]
 * @param {import("../types/pulse-domain.js").ContractorCommitmentInput} params.commitment
 */
export async function saveContractorCommitment({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  commitment,
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || clientId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Client workspace could not be resolved.");
  const cid = sbCtx.clientId;
  const resolvedName = sbCtx.clientName || clientName;
  const actor = String(sessionUser?.email || sessionUser?.name || "Portal user").slice(0, 120);

  if (!commitment || !String(commitment.outgoingItemId || "").trim()) {
    throw new Error("Contractor item is required.");
  }
  const outgoingItemId = String(commitment.outgoingItemId).trim();
  const startYm = String(commitment.startYm || "").trim();
  const endYm = commitment.endYm ? String(commitment.endYm).trim() : null;
  if (!YM_RE.test(startYm)) throw new Error("Start month must be YYYY-MM.");
  if (endYm && (!YM_RE.test(endYm) || endYm < startYm)) {
    throw new Error("End month must be on or after the start month.");
  }

  const cType = commitment.commitmentType === "day_rate" ? "day_rate" : "fixed_monthly";
  const dayRate = Math.max(0, ROUND2(parseNum(commitment.dayRate, 0)));
  const daysPerMonth = Math.max(0, ROUND2(parseNum(commitment.daysPerMonth, 0)));
  const monthlyAmount =
    cType === "day_rate"
      ? ROUND2(dayRate * daysPerMonth)
      : Math.max(0, ROUND2(parseNum(commitment.monthlyAmount, 0)));
  if (monthlyAmount <= 0) {
    throw new Error("Commitment amount must be greater than zero.");
  }

  const { data: outgRow } = await supabase
    .from("pulse_outgoing_items")
    .select("id, section, name, metadata")
    .eq("client_id", cid)
    .eq("id", outgoingItemId)
    .maybeSingle();
  if (!outgRow || String(outgRow.section || "").toLowerCase() !== "contractor") {
    throw new Error("Selected contractor was not found.");
  }

  const payload = {
    client_id: cid,
    client_name: resolvedName,
    outgoing_item_id: outgoingItemId,
    supplier_match_name: sanitizeFormulaInput(String(commitment.supplierMatchName || outgRow.name || "").trim().slice(0, 160)),
    title: sanitizeFormulaInput(String(commitment.title || outgRow.name || "Monthly commitment").trim().slice(0, 160)),
    commitment_type: cType,
    day_rate: dayRate,
    days_per_month: daysPerMonth,
    monthly_amount: monthlyAmount,
    vat_applicable: String(commitment.vatApplicable || "Yes").trim().toLowerCase() === "no" ? "No" : "Yes",
    invoice_timing: String(commitment.invoiceTiming || "Curr").trim() === "Next" ? "Next" : "Curr",
    payment_lag_days: Math.max(0, Math.min(365, Math.round(parseNum(commitment.paymentLagDays, 30)))),
    start_ym: startYm,
    end_ym: endYm,
    is_active: commitment.isActive !== false,
    notes: sanitizeFormulaInput(String(commitment.notes || "").trim().slice(0, 300)),
    updated_by: actor,
  };

  const status = await checkApPhase1SchemaStatus({ supabase });
  let savedRow = null;
  if (status.commitmentsTableReady) {
    if (commitment.id) {
      const { data, error } = await supabase
        .from("pulse_contractor_commitments")
        .update(payload)
        .eq("client_id", cid)
        .eq("id", String(commitment.id).trim())
        .select("*")
        .single();
      if (error) throw new Error(`Failed updating contractor commitment: ${error.message}`);
      savedRow = data;
    } else {
      const { data, error } = await supabase
        .from("pulse_contractor_commitments")
        .insert({ ...payload, created_by: actor })
        .select("*")
        .single();
      if (error) throw new Error(`Failed creating contractor commitment: ${error.message}`);
      savedRow = data;
    }
  } else {
    const nextMeta = outgRow.metadata && typeof outgRow.metadata === "object" ? { ...outgRow.metadata } : {};
    const prevList = Array.isArray(nextMeta.contractorCommitments) ? [...nextMeta.contractorCommitments] : [];
    const recId = commitment.id ? String(commitment.id).trim() : crypto.randomUUID();
    const rec = { ...payload, id: recId, updated_at: new Date().toISOString() };
    const idx = prevList.findIndex((x) => x?.id === recId);
    if (idx >= 0) prevList[idx] = rec;
    else prevList.push(rec);
    nextMeta.contractorCommitments = prevList;
    const { error } = await supabase
      .from("pulse_outgoing_items")
      .update({ metadata: nextMeta })
      .eq("client_id", cid)
      .eq("id", outgoingItemId);
    if (error) throw new Error(`Failed saving contractor commitment metadata: ${error.message}`);
    savedRow = rec;
  }

  const tki = await loadTenantKeyInfo(cid, { supabase }).catch(() => null);
  const fyCal = tki?.fyCalendar || (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: Math.max(3, Number(tki?.fy_count) || 3) }) : null);
  const matRes = await materializeContractorCommitmentEntries({
    supabase,
    clientId: cid,
    clientName: resolvedName,
    outgoingItemId,
    fyCalendar: fyCal,
  });

  await finalizeCommitmentMutation_(sbCtx, resolvedName);
  return {
    success: true,
    commitment: normalizeCommitmentRow(savedRow),
    materialized: matRes,
  };
}

/**
 * Deletes (or ends) a contractor commitment and optionally cleans open future placeholders.
 */
export async function deleteContractorCommitment({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  commitmentId,
  outgoingItemId = null,
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || clientId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Client workspace could not be resolved.");
  const cid = sbCtx.clientId;
  const resolvedName = sbCtx.clientName || clientName;
  const cleanId = String(commitmentId || "").trim();
  if (!cleanId) throw new Error("Missing commitment ID.");

  const status = await checkApPhase1SchemaStatus({ supabase });
  let targetOutgoingId = outgoingItemId ? String(outgoingItemId).trim() : null;

  if (status.commitmentsTableReady) {
    if (!targetOutgoingId) {
      const { data } = await supabase
        .from("pulse_contractor_commitments")
        .select("outgoing_item_id")
        .eq("client_id", cid)
        .eq("id", cleanId)
        .maybeSingle();
      targetOutgoingId = data?.outgoing_item_id || null;
    }
    const { error } = await supabase
      .from("pulse_contractor_commitments")
      .delete()
      .eq("client_id", cid)
      .eq("id", cleanId);
    if (error) throw new Error(`Failed deleting contractor commitment: ${error.message}`);
  } else if (targetOutgoingId) {
    const { data: outgRow } = await supabase
      .from("pulse_outgoing_items")
      .select("metadata")
      .eq("client_id", cid)
      .eq("id", targetOutgoingId)
      .maybeSingle();
    const nextMeta = outgRow?.metadata && typeof outgRow.metadata === "object" ? { ...outgRow.metadata } : {};
    nextMeta.contractorCommitments = (Array.isArray(nextMeta.contractorCommitments) ? nextMeta.contractorCommitments : []).filter(
      (c) => c?.id !== cleanId
    );
    const { error } = await supabase
      .from("pulse_outgoing_items")
      .update({ metadata: nextMeta })
      .eq("client_id", cid)
      .eq("id", targetOutgoingId);
    if (error) throw new Error(`Failed removing contractor commitment metadata: ${error.message}`);
  }

  let matRes = null;
  if (targetOutgoingId) {
    const tki = await loadTenantKeyInfo(cid, { supabase }).catch(() => null);
    const fyCal = tki?.fyCalendar || (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: Math.max(3, Number(tki?.fy_count) || 3) }) : null);
    matRes = await materializeContractorCommitmentEntries({
      supabase,
      clientId: cid,
      clientName: resolvedName,
      outgoingItemId: targetOutgoingId,
      fyCalendar: fyCal,
    });
  }

  await finalizeCommitmentMutation_(sbCtx, resolvedName);
  return { success: true, deletedId: cleanId, materialized: matRes };
}

async function finalizeCommitmentMutation_(sbCtx, clientName) {
  await markClientRelationalInputsDirty(sbCtx.clientId);
  try {
    await recalculateClientPureRelational({
      clientId: sbCtx.clientId,
      clientName,
      persist: true,
      dirtyDomains: ["outgoings", "cash"],
    });
  } finally {
    await invalidatePmaClientCache(sbCtx.clientSheetId, sbCtx.masterSheetId, ["outgoings", "cash", "views", "directcosts"]).catch(() => {});
  }
  if (sbCtx.clientSheetId && sbCtx.sheetBridgeMode === "live") {
    try {
      scheduleOutboundSheetBridgeSync(clientName, ["Outgoings", "OutgNotes"]);
    } catch {
      // Non-fatal
    }
  }
}
