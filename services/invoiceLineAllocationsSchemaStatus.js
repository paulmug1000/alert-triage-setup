// @ts-check
/**
 * ============================================================================
 * INVOICE LINE ALLOCATIONS SCHEMA STATUS & PRE-MIGRATION FALLBACK HELPERS
 * ============================================================================
 * Probes Migration 0069 column lazily with a 60s cache TTL:
 *   - `pulse_job_invoices.accounting_line_ids` (JSONB array of stable line IDs)
 *
 * Pre-migration safe:
 *   - Falls back cleanly to `field_notes._lineAllocations = { lineIds: [...] }`
 *     (or `cell_notes._lineAllocations`) without polluting visible sheet notes.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/invoiceLineAllocationsSchemaStatus.js must never be imported in browser code."
  );
}

const SCHEMA_STATUS_TTL_MS = 60_000;
const MAX_LINE_IDS = 500;
const MAX_LINE_ID_LEN = 80;

let _schemaCache = { value: null, expiresAt: 0 };

export function resetInvoiceLineAllocationsSchemaStatusCache() {
  _schemaCache = { value: null, expiresAt: 0 };
}

export function isMissingLineAllocationsColumnError(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.includes("accounting_line_ids") &&
      (msg.includes("does not exist") || msg.includes("schema cache") || msg.includes("column")))
  );
}

export function _resetInvoiceLineAllocationsSchemaCacheForTest() {
  _schemaCache = { value: null, expiresAt: 0 };
}

export async function checkInvoiceLineAllocationsSchemaStatus({
  supabase = null,
  bypassCache = false,
} = {}) {
  const now = Date.now();
  if (!bypassCache && _schemaCache.value && _schemaCache.expiresAt > now) {
    return _schemaCache.value;
  }

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) {
    return {
      configured: false,
      schemaReady: false,
      lineAllocationsReady: false,
    };
  }

  let lineAllocationsReady = false;
  try {
    const { error } = await sb.from("pulse_job_invoices").select("accounting_line_ids").limit(1);
    lineAllocationsReady = !error;
  } catch {
    lineAllocationsReady = false;
  }

  const status = {
    configured: true,
    schemaReady: lineAllocationsReady,
    lineAllocationsReady,
  };

  _schemaCache = { value: status, expiresAt: now + SCHEMA_STATUS_TTL_MS };
  return status;
}

/**
 * Normalizes an arbitrary line-ID input into a deduplicated, bounded string[].
 */
export function normalizeInvoiceLineIds(raw) {
  let list = raw;
  if (typeof list === "string") {
    const trimmed = list.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        list = Array.isArray(parsed) ? parsed : [];
      } catch {
        list = [];
      }
    } else {
      list = [trimmed];
    }
  }
  if (!Array.isArray(list) || list.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item ?? "").trim().slice(0, MAX_LINE_ID_LEN);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= MAX_LINE_IDS) break;
  }
  return out;
}

/**
 * Extracts normalized accounting line IDs from a `pulse_job_invoices` row,
 * preferring typed Migration 0069 `accounting_line_ids` and falling back to
 * `field_notes._lineAllocations.lineIds` / `cell_notes._lineAllocations.lineIds`.
 */
export function extractJobInvoiceLineIds(inv) {
  if (!inv || typeof inv !== "object") return [];
  const typed = normalizeInvoiceLineIds(inv.accounting_line_ids);
  if (typed.length > 0) return typed;
  const fnFallback =
    inv.field_notes &&
    typeof inv.field_notes === "object" &&
    inv.field_notes._lineAllocations &&
    typeof inv.field_notes._lineAllocations === "object"
      ? inv.field_notes._lineAllocations.lineIds
      : null;
  const fromFn = normalizeInvoiceLineIds(fnFallback);
  if (fromFn.length > 0) return fromFn;
  const cnFallback =
    inv.cell_notes &&
    typeof inv.cell_notes === "object" &&
    inv.cell_notes._lineAllocations &&
    typeof inv.cell_notes._lineAllocations === "object"
      ? inv.cell_notes._lineAllocations.lineIds
      : null;
  return normalizeInvoiceLineIds(cnFallback);
}

/**
 * Applies normalized accounting line IDs to an in-memory `pulse_job_invoices` row,
 * mirroring into `field_notes._lineAllocations` so pre-0069 fallbacks stay consistent.
 */
export function applyJobInvoiceLineIdsToMemory(inv, lineIds = []) {
  if (!inv || typeof inv !== "object") return [];
  const clean = normalizeInvoiceLineIds(lineIds);
  inv.accounting_line_ids = clean;
  const baseFn =
    inv.field_notes && typeof inv.field_notes === "object" ? { ...inv.field_notes } : {};
  if (clean.length > 0) {
    baseFn._lineAllocations = { lineIds: clean };
  } else if (Object.prototype.hasOwnProperty.call(baseFn, "_lineAllocations")) {
    delete baseFn._lineAllocations;
  }
  inv.field_notes = baseFn;
  return clean;
}

/**
 * Builds the SQL column patch for a `pulse_job_invoices` upsert/insert.
 *   - When `typedReady === true`: emits `{ accounting_line_ids: clean }` and
 *     strips `_lineAllocations` from `field_notes` if present.
 *   - When `typedReady === false`: omits `accounting_line_ids` and stores
 *     `_lineAllocations: { lineIds: clean }` inside `field_notes`.
 */
export function buildJobInvoiceLineIdsDbPatch(
  inv,
  { typedReady = false, existingFieldNotes = null } = {}
) {
  const clean = extractJobInvoiceLineIds(inv);
  const srcNotes =
    existingFieldNotes && typeof existingFieldNotes === "object"
      ? existingFieldNotes
      : inv?.field_notes && typeof inv.field_notes === "object"
        ? inv.field_notes
        : {};
  const nextFieldNotes = { ...srcNotes };

  if (typedReady) {
    if (Object.prototype.hasOwnProperty.call(nextFieldNotes, "_lineAllocations")) {
      delete nextFieldNotes._lineAllocations;
      return {
        accounting_line_ids: clean,
        field_notes: nextFieldNotes,
      };
    }
    return {
      accounting_line_ids: clean,
    };
  }

  if (clean.length > 0) {
    nextFieldNotes._lineAllocations = { lineIds: clean };
    return { field_notes: nextFieldNotes };
  }
  if (Object.prototype.hasOwnProperty.call(nextFieldNotes, "_lineAllocations")) {
    delete nextFieldNotes._lineAllocations;
    return { field_notes: nextFieldNotes };
  }
  return {};
}

/**
 * Copies accounting_invoice_id and accounting_line_ids onto newly moved invoice
 * slot rows after a cross-job move reconciles (and optionally repacks) the destination job.
 */
export async function applyMovedInvoiceSlotMetadataDirect(
  supabase,
  clientId,
  jobId,
  movedSlotMeta = [],
  relocations = []
) {
  if (!supabase || !clientId || !jobId || !Array.isArray(movedSlotMeta) || movedSlotMeta.length === 0) return;
  try {
    const allocStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase });
    const normRef = (v) => String(v || "").replace(/^#/, "").trim().toLowerCase();
    const usedPlacedIds = new Set();
    for (const meta of movedSlotMeta) {
      const fromVRow = Number(meta.rowOffset) + 2;
      const fromVSlot = Number(meta.slotIndex) + 1;
      const reloc = Array.isArray(relocations)
        ? relocations.find(
            (r) =>
              !r?.isEmpty &&
              Number(r?.fromRow) === fromVRow &&
              Number(r?.fromSlot) === fromVSlot
          )
        : null;
      const targetRowOffset = reloc ? Math.max(0, Number(reloc.toRow) - 2) : Math.max(0, Number(meta.rowOffset) || 0);
      const targetSlotIndex = reloc ? Math.max(0, Number(reloc.toSlot) - 1) : Math.max(0, Number(meta.slotIndex) || 0);
      let { data: placedRow } = await supabase
        .from("pulse_job_invoices")
        .select("id, invoice_ref, field_notes, accounting_invoice_id")
        .eq("client_id", clientId)
        .eq("job_id", jobId)
        .eq("row_offset", targetRowOffset)
        .eq("slot_index", targetSlotIndex)
        .maybeSingle();
      const wantedRef = normRef(meta.invoiceRef);
      if (placedRow?.id && (usedPlacedIds.has(placedRow.id) || (wantedRef && normRef(placedRow.invoice_ref) !== wantedRef))) {
        placedRow = null;
      }
      if (!placedRow?.id && wantedRef) {
        const { data: jobInvs } = await supabase
          .from("pulse_job_invoices")
          .select("id, invoice_ref, field_notes, accounting_invoice_id")
          .eq("client_id", clientId)
          .eq("job_id", jobId)
          .limit(500);
        placedRow =
          (jobInvs || []).find(
            (r) =>
              !usedPlacedIds.has(r.id) &&
              normRef(r.invoice_ref) === wantedRef &&
              (!r.accounting_invoice_id || (meta.accountingInvoiceId && r.accounting_invoice_id === meta.accountingInvoiceId))
          ) || null;
      }
      if (!placedRow?.id) continue;
      usedPlacedIds.add(placedRow.id);
      const metaPatch = {};
      if (meta.accountingInvoiceId && !placedRow.accounting_invoice_id) {
        metaPatch.accounting_invoice_id = meta.accountingInvoiceId;
      }
      if (Array.isArray(meta.accountingLineIds) && meta.accountingLineIds.length > 0) {
        Object.assign(
          metaPatch,
          buildJobInvoiceLineIdsDbPatch(
            { accounting_line_ids: meta.accountingLineIds, field_notes: placedRow.field_notes },
            { typedReady: allocStatus.lineAllocationsReady, existingFieldNotes: placedRow.field_notes }
          )
        );
      }
      if (Object.keys(metaPatch).length > 0) {
        const { error: metaErr } = await supabase.from("pulse_job_invoices").update(metaPatch).eq("client_id", clientId).eq("id", placedRow.id);
        if (metaErr) throw metaErr;
      }
    }
  } catch (err) {
    if (isMissingLineAllocationsColumnError(err)) return;
    throw err;
  }
}

function parseMoneyVal_(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  const cleaned = String(raw ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return 0;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Computes remaining unallocated net balance and unallocated line IDs for a
 * partially-placed accounting invoice so it can still appear in Unassigned and
 * be placed on a second job instead of returning HTTP 409.
 */
/**
 * @param {number | string | null | undefined} acctAmount
 * @param {import("../types/pulse-domain.js").InvoiceSlotPlacement[]} [placements]
 * @param {import("../types/pulse-domain.js").CompactInvoiceLineItem[]} [lineItems]
 */
export function computeUnallocatedInvoiceRemainder(acctAmount, placements = [], lineItems = []) {
  const total = Math.round(parseMoneyVal_(acctAmount) * 100) / 100;
  const placedSum = Math.round(
    (Array.isArray(placements) ? placements : []).reduce(
      (s, p) => s + parseMoneyVal_(p?.slotRow?.amount ?? p?.slot?.amount ?? p?.amount ?? p?.allocatedNetAmount ?? 0),
      0
    ) * 100
  ) / 100;
  const sameSign = total === 0 || placedSum === 0 || Math.sign(total) === Math.sign(placedSum);
  const absRemaining = Math.abs(total) - Math.abs(placedSum);
  const hasRemainder = sameSign && Math.abs(total) > 0.02 && absRemaining > 0.02;
  const remainingAmount = hasRemainder ? Math.round((total - placedSum) * 100) / 100 : 0;
  const usedLineIds = new Set();
  for (const p of Array.isArray(placements) ? placements : []) {
    for (const lid of extractJobInvoiceLineIds(p?.slotRow || p?.slot || p)) usedLineIds.add(lid);
  }
  const parsedLines = Array.isArray(lineItems) ? lineItems : [];
  const unallocatedLineIds = hasRemainder
    ? parsedLines
        .map((li) => String(li?.LineItemID || li?.lineItemId || li?.lineId || li?.Id || li?.id || "").trim())
        .filter((lid) => lid && !usedLineIds.has(lid))
    : [];
  return { hasRemainder, placedSum, remainingAmount, unallocatedLineIds };
}

/**
 * @param {object} params
 * @param {any} params.authItem
 * @param {any} params.reqItem
 * @param {import("../types/pulse-domain.js").InvoiceSlotPlacement[]} params.otherPlacements
 */
export function resolvePartialInvoiceAssignmentWrite({ authItem, reqItem, otherPlacements }) {
  const lineList = Array.isArray(authItem?.rawLineItems) && authItem.rawLineItems.length > 0
    ? authItem.rawLineItems
    : (Array.isArray(authItem?.lineItems) ? authItem.lineItems : []);
  const rem = computeUnallocatedInvoiceRemainder(authItem?.amount, otherPlacements, lineList);
  if (!rem.hasRemainder) return { allowed: false, rem };
  const reqAmtRaw = typeof reqItem === "object" && reqItem?.amount !== undefined ? parseMoneyVal_(reqItem.amount) : NaN;
  const useReqAmt =
    Number.isFinite(reqAmtRaw) &&
    Math.abs(reqAmtRaw) > 0.005 &&
    Math.sign(reqAmtRaw) === Math.sign(rem.remainingAmount) &&
    Math.abs(reqAmtRaw) <= Math.abs(rem.remainingAmount) + 0.02;
  const amount = useReqAmt ? Math.round(reqAmtRaw * 100) / 100 : rem.remainingAmount;
  const totalAbs = Math.abs(parseMoneyVal_(authItem?.amount));
  const ratio = totalAbs > 0.005 ? Math.min(1, Math.abs(amount) / totalAbs) : 1;
  const fullRech = parseMoneyVal_(authItem?.detectedRechargedAmount);
  const effectiveRech =
    typeof reqItem === "object" && reqItem?.ofWhichRechgd !== undefined
      ? reqItem.ofWhichRechgd
      : Math.round(fullRech * ratio * 100) / 100;
  const reqLineIds = typeof reqItem === "object" ? normalizeInvoiceLineIds(reqItem?.lineIds || reqItem?.accountingLineIds) : [];
  const lineIds = reqLineIds.length > 0 ? reqLineIds : rem.unallocatedLineIds;
  return {
    allowed: true,
    rem,
    amount,
    detectedRechargedAmount: effectiveRech,
    lineIds,
  };
}

export function lookupPlacementsByInvoiceAliases(slotMap, key, authItem) {
  const out = [];
  const seen = new Set();
  const keys = [key, authItem?.key, String(authItem?.displayRef || "").trim().toLowerCase()];
  if (/^\d+$/.test(String(authItem?.displayRef || "").trim())) {
    keys.push(String(authItem.displayRef).trim().replace(/^0+(?=\d)/, "").toLowerCase());
  }
  for (const k of keys) {
    if (!k) continue;
    for (const p of slotMap.get(k) || []) {
      const id = `${p?.job?.id || ""}:${p?.slotRow?.id || ""}:${p?.rowOffset ?? ""}:${p?.slotNum ?? ""}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(p);
    }
  }
  if (authItem?.accountingInvoiceId) {
    for (const list of slotMap.values()) {
      for (const p of list || []) {
        if (p?.slotRow?.accounting_invoice_id === authItem.accountingInvoiceId) {
          const id = `${p?.job?.id || ""}:${p?.slotRow?.id || ""}:${p?.rowOffset ?? ""}:${p?.slotNum ?? ""}`;
          if (seen.has(id)) continue;
          seen.add(id);
          out.push(p);
        }
      }
    }
  }
  return out;
}

/**
 * @param {import("../types/pulse-domain.js").InvoiceSlotPlacement[]} [otherPlacements]
 * @param {(v: any) => number} [parseAmt]
 */
export function groupOtherPlacementsByJob(otherPlacements = [], parseAmt = parseMoneyVal_) {
  const byJobKey = new Map();
  for (const p of Array.isArray(otherPlacements) ? otherPlacements : []) {
    const job = p?.job;
    if (!job) continue;
    const jobKey = String(job.jobUuid || job.id || job.parentRowNum || "");
    if (!byJobKey.has(jobKey)) {
      byJobKey.set(jobKey, { job, placements: [] });
    }
    byJobKey.get(jobKey).placements.push(p);
  }
  return Array.from(byJobKey.entries()).map(([jobKey, entry]) => ({
    jobKey,
    job: entry.job,
    placements: entry.placements,
    amountOnJob: Math.round(entry.placements.reduce((s, p) => s + parseAmt(p?.slotRow?.amount ?? p?.slot?.amount ?? 0), 0) * 100) / 100,
  }));
}

/**
 * Finds the first empty expense slot in a job row group while skipping the
 * parent master row (rowNum === group.parentRowNum) on multi-row Fixed Retainers.
 */
export function resolveExpenseFreeSlotSkippingParent(group, valuesGrid, isMultiRowFixedRetainer) {
  const parentRn = Number(group?.parentRowNum || group?.allRowNums?.[0] || 2);
  for (const rn of group?.allRowNums || []) {
    if (isMultiRowFixedRetainer && Number(rn) === parentRn) continue;
    const rArr = valuesGrid?.[rn - 1] || [];
    for (let s = 1; s <= 3; s++) {
      const bc = s === 1 ? 75 : s === 2 ? 82 : 89;
      const dV = String(rArr[bc] ?? "").trim();
      const aV = parseFloat(String(rArr[bc + 1] ?? "").replace(/[£$€,\s]/g, "")) || 0;
      const idV = String(rArr[bc + 6] ?? "").trim();
      if (!idV && !dV && aV === 0) return { rowNum: rn, slotNum: s };
    }
  }
  return null;
}

/**
 * Computes Variable Retainer direct cost / Job Costing Col K target from real
 * non-draft attached bills (including negative credit notes).
 */
export function computeVarRetainerDcAutoBump({
  allRowNums = [],
  valuesGrid = [],
  formulasGrid = [],
  headerRow = [],
  isJC = false,
  isDraftExpenseFn,
  isAutoExpensePhFn,
  isPlaceholderExpenseFn,
  computeJcContractorFn,
}) {
  let realBillsTotal = 0;
  for (const rn of allRowNums) {
    const rArr = valuesGrid[rn - 1] || [];
    for (const bCol of [75, 82, 89]) {
      const dStr = String(rArr[bCol] ?? "").trim();
      const aNum = parseFloat(String(rArr[bCol + 1] ?? "").replace(/[£$€,\s]/g, "")) || 0;
      const stStr = String(rArr[bCol + 5] ?? "").trim();
      const idStr = String(rArr[bCol + 6] ?? "").trim();
      if (aNum !== 0 && !isDraftExpenseFn(idStr, stStr) && !isAutoExpensePhFn(idStr) && !isPlaceholderExpenseFn(idStr, dStr, stStr)) {
        realBillsTotal += aNum;
      }
    }
  }
  realBillsTotal = Math.round(realBillsTotal * 100) / 100;
  if (isJC) {
    const extCosts = parseFloat(String(valuesGrid[1]?.[16] ?? "").replace(/[£$€,\s]/g, "")) || 0;
    const nextK = computeJcContractorFn({ realAttachedBills: realBillsTotal, externalCosts: extCosts, legacyPropSuccFeeAmt: 0 });
    const curK = parseFloat(String(valuesGrid[1]?.[10] ?? "").replace(/[£$€,\s]/g, "")) || 0;
    const existingF = String(formulasGrid[1]?.[10] ?? "").trim();
    if (nextK > curK + 0.01 && !existingF.startsWith("=")) return { dcCol: 10, value: nextK, syncCol33: realBillsTotal };
    return null;
  }
  const curDC = parseFloat(String(valuesGrid[1]?.[33] ?? "").replace(/[£$€,\s]/g, "")) || 0;
  const existingF = String(formulasGrid[1]?.[33] ?? "").trim();
  if (realBillsTotal > curDC + 0.01 && !existingF.startsWith("=")) return { dcCol: 33, value: realBillsTotal, syncCol33: null };
  return null;
}
