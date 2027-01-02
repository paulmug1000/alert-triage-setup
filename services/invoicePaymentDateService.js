// @ts-check
/**
 * ============================================================================
 * INVOICE PAYMENT DATE SERVICE (`services/invoicePaymentDateService.js`)
 * ============================================================================
 * Server-only orchestration service for:
 *   1. Setting or resetting a user payment-date override (+ optional note) on:
 *        - Assigned single-slot & placeholder `pulse_job_invoices`
 *        - Part-paid invoices (targets ONLY `Part-paid (balance)` tranche(s))
 *        - Multi-job split invoices (targets all unpaid/balance tranches)
 *        - Unassigned `accounting_invoices` (persists so future matching/
 *          assignment inherits the override automatically)
 *   2. Reconciling effective `days_to_pay`, `terms_*`, `predicted_*`,
 *      `override_status` (`active` / `lapsed`), and `payment_date_source`
 *      across all unpaid invoices for a client (e.g. when switching the
 *      per-client `expectedPaymentDateMode` between `'predicted'` and `'terms'`).
 *
 * Keeps the paired Client Google Sheet Bridge 100% consistent by writing the
 * winning effective `days_to_pay` into `pulse_job_invoices.days_to_pay` and
 * `raw_cells[3]` and scheduling outbound bridge sync.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17).
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadClientCustomerPaymentStats } from "./customerPaymentStatsService.js";
import { invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import {
  buildJobInvoiceTimingPatch,
  checkInvoiceTimingSchemaStatus,
  extractAccountingInvoiceOverrideMeta,
  extractJobInvoiceTimingMeta,
  getFallbackAccountingOverridesMap,
  isMissingInvoiceTimingColumnError,
} from "./invoiceTimingSchemaStatus.js";
import {
  isAutoPlaceholderInvoiceSlot,
  lookupCustomerPaymentStatPure,
  normalizePaymentDateYmd,
  resolveExpectedPaymentDateMode,
  resolveInvoicePaymentDates,
  resolveTenantDefaultDaysToPay,
} from "../utils/invoicePaymentDateEngine.js";
import {
  DEFAULT_STALE_PUSH_DAYS,
  getTodayLocalIsoDate,
  parseStalePushDays,
} from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/invoicePaymentDateService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normalizeRefKey(ref) {
  return String(ref || "")
    .replace(/^['#]+/, "")
    .trim()
    .toLowerCase();
}

function clearDaysToPayFormulasOnRow(inv) {
  const cf = inv?.custom_formulas && typeof inv.custom_formulas === "object" ? { ...inv.custom_formulas } : {};
  const ff = inv?.field_formulas && typeof inv.field_formulas === "object" ? { ...inv.field_formulas } : {};
  const sfRaw = inv?.semantic_formulas && typeof inv.semantic_formulas === "object" ? inv.semantic_formulas : null;
  const sf = sfRaw
    ? {
        ...sfRaw,
        ...(sfRaw._exact && typeof sfRaw._exact === "object" ? { _exact: { ...sfRaw._exact } } : {}),
      }
    : {};
  delete ff.days_to_pay;
  delete cf["3"];
  delete cf["fg:3"];
  delete cf.days_to_pay;
  delete sf.days_to_pay;
  if (sf._exact) delete sf._exact.days_to_pay;
  return { custom_formulas: cf, field_formulas: ff, semantic_formulas: sf };
}

function sanitizeNote(raw) {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 240);
  return cleaned ? sanitizeFormulaInput(cleaned) : "";
}

function isPartPaidReceivedSlot(inv) {
  const st = String(inv?.status || "").trim().toLowerCase();
  return st.includes("part-paid") && st.includes("received");
}

function isPaidOrReceivedSlot(inv) {
  const st = String(inv?.status || "").trim().toLowerCase();
  return st === "paid" || isPartPaidReceivedSlot(inv);
}

function isCreditNoteAcctRow(acct) {
  if (!acct) return false;
  const t = String(acct.invoice_type || "").toUpperCase();
  return t === "ACCRECCREDIT" || t === "CREDITMEMO" || Number(acct.total || 0) < -0.005;
}

async function fetchAcctInvoiceById(supabase, clientId, acctId, timingStatus) {
  if (!acctId) return null;
  const baseCols =
    "id, client_id, external_id, invoice_number, contact_name, issue_date, due_date, fully_paid_date, status, invoice_type, total";
  const selectCols = timingStatus.accountingInvoicesTimingReady
    ? `${baseCols}, override_payment_date, override_note, override_status, override_set_by, override_set_at`
    : baseCols;
  const { data, error } = await supabase
    .from("accounting_invoices")
    .select(selectCols)
    .eq("client_id", clientId)
    .eq("id", acctId)
    .maybeSingle();
  if (error) {
    if (isMissingInvoiceTimingColumnError(error)) {
      const retry = await supabase
        .from("accounting_invoices")
        .select(baseCols)
        .eq("client_id", clientId)
        .eq("id", acctId)
        .maybeSingle();
      return retry?.data || null;
    }
    throw new Error(`Failed loading accounting invoice: ${error.message}`);
  }
  return data || null;
}

async function fetchJobInvoiceRowsForTarget(
  supabase,
  clientId,
  { accountingInvoiceId, invoiceUuid, invoiceNo },
  timingStatus
) {
  const baseCols =
    "id, client_id, job_id, accounting_invoice_id, invoice_ref, send_date, days_to_pay, status, is_placeholder, raw_cells, custom_formulas, field_formulas, semantic_formulas, field_notes, cell_notes";
  const selectCols = timingStatus.jobInvoicesTimingReady
    ? `${baseCols}, terms_due_date, terms_days_to_pay, predicted_payment_date, predicted_days_to_pay, override_payment_date, override_note, override_status, override_set_by, override_set_at, payment_date_source`
    : baseCols;

  const found = new Map();

  const runQuery = async (builderFn) => {
    const { data, error } = await builderFn(selectCols);
    if (error && isMissingInvoiceTimingColumnError(error)) {
      const retry = await builderFn(baseCols);
      return retry?.data || [];
    }
    if (error) throw new Error(`Failed loading job invoice rows: ${error.message}`);
    return data || [];
  };

  if (accountingInvoiceId) {
    const rows = await runQuery((cols) =>
      supabase
        .from("pulse_job_invoices")
        .select(cols)
        .eq("client_id", clientId)
        .eq("accounting_invoice_id", accountingInvoiceId)
        .limit(500)
    );
    for (const r of rows) found.set(r.id, r);
  }

  if (invoiceUuid) {
    const rows = await runQuery((cols) =>
      supabase
        .from("pulse_job_invoices")
        .select(cols)
        .eq("client_id", clientId)
        .eq("id", invoiceUuid)
        .limit(500)
    );
    for (const r of rows) found.set(r.id, r);
  }

  // Expand to sibling unpaid/balance rows sharing resolved accounting_invoice_id or canonical invoice_ref
  const seedAcctIds = new Set();
  if (accountingInvoiceId) seedAcctIds.add(accountingInvoiceId);
  const seedRefs = new Set();
  if (invoiceNo) {
    const nt = normalizeRefKey(invoiceNo);
    if (nt) seedRefs.add(nt);
  }
  for (const r of found.values()) {
    if (r?.accounting_invoice_id) seedAcctIds.add(r.accounting_invoice_id);
    const nr = normalizeRefKey(r?.invoice_ref);
    if (nr) seedRefs.add(nr);
  }
  if (seedAcctIds.size > 0 && !accountingInvoiceId) {
    const sibRows = await runQuery((cols) =>
      supabase
        .from("pulse_job_invoices")
        .select(cols)
        .eq("client_id", clientId)
        .in("accounting_invoice_id", Array.from(seedAcctIds))
        .limit(500)
    );
    for (const r of sibRows) {
      if (r?.id) found.set(r.id, r);
    }
  }

  if ((found.size === 0 || seedRefs.size > 0) && seedRefs.size > 0) {
    const startedEmpty = found.size === 0;
    let pagedRows = [];
    const firstPage = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_invoices")
        .select(selectCols)
        .eq("client_id", clientId)
        .neq("invoice_ref", "")
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (firstPage?.error && isMissingInvoiceTimingColumnError(firstPage.error)) {
      const retryPage = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_job_invoices")
          .select(baseCols)
          .eq("client_id", clientId)
          .neq("invoice_ref", "")
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (retryPage?.error) throw new Error(`Failed loading job invoice rows: ${retryPage.error.message}`);
      pagedRows = retryPage?.data || [];
    } else if (firstPage?.error) {
      throw new Error(`Failed loading job invoice rows: ${firstPage.error.message}`);
    } else {
      pagedRows = firstPage?.data || [];
    }
    for (const r of pagedRows) {
      const nr = normalizeRefKey(r.invoice_ref);
      if (nr && seedRefs.has(nr)) {
        if (startedEmpty || seedAcctIds.size === 0 || !r.accounting_invoice_id || seedAcctIds.has(r.accounting_invoice_id)) {
          found.set(r.id, r);
        }
      }
    }
  }

  return Array.from(found.values());
}

async function persistAccountingOverride({
  supabase,
  clientId,
  clientName,
  tki,
  accountingInvoiceId,
  timingStatus,
  overridePatch,
}) {
  if (!accountingInvoiceId || PROTOTYPE_KEYS.has(String(accountingInvoiceId))) return;
  if (timingStatus.accountingInvoicesTimingReady) {
    const { error } = await supabase
      .from("accounting_invoices")
      .update({
        override_payment_date: overridePatch.overridePaymentDate,
        override_note: overridePatch.overrideNote,
        override_status: overridePatch.overrideStatus,
        override_set_by: overridePatch.overrideSetBy,
        override_set_at: overridePatch.overrideSetAt,
      })
      .eq("client_id", clientId)
      .eq("id", accountingInvoiceId);
    if (error && !isMissingInvoiceTimingColumnError(error)) {
      throw new Error(`Failed saving accounting invoice payment override: ${error.message}`);
    }
    if (!error) return;
  }

  // Pre-Migration-0068 JSONB fallback on tenant_key_info.key_info_extra.invoicePaymentOverrides
  const existingExtra =
    tki?.key_info_extra && typeof tki.key_info_extra === "object"
      ? { ...tki.key_info_extra }
      : {};
  const map = getFallbackAccountingOverridesMap({ key_info_extra: existingExtra });
  const key = String(accountingInvoiceId);
  if (!overridePatch.overridePaymentDate) {
    delete map[key];
  } else {
    map[key] = {
      overridePaymentDate: overridePatch.overridePaymentDate,
      overrideNote: overridePatch.overrideNote,
      overrideStatus: overridePatch.overrideStatus,
      overrideSetBy: overridePatch.overrideSetBy,
      overrideSetAt: overridePatch.overrideSetAt,
    };
  }
  existingExtra.invoicePaymentOverrides = map;
  await upsertTenantKeyInfo(
    { clientId, clientName },
    { key_info_extra: existingExtra },
    { supabase }
  );
}

/**
 * Sets or resets a user payment-date override (+ optional note) on any invoice
 * shape (assigned, placeholder, part-paid balance, multi-job split, or
 * unassigned accounting invoice).
 */
export async function updateInvoicePaymentTiming({
  sessionUser = null,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  accountingInvoiceId = null,
  invoiceUuid = null,
  invoiceNo = "",
  mode = "override",
  overridePaymentDate = "",
  overrideNote = "",
  todayYmd = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()),
  supabase = null,
} = {}) {
  const cid = String(clientId || "").trim();
  if (!cid) {
    throw new Error("Missing clientId for invoice payment date update.");
  }
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    throw new Error("Database client unavailable.");
  }

  const cleanMode = String(mode || "override").trim().toLowerCase();
  if (cleanMode !== "override" && cleanMode !== "reset") {
    throw new Error("Invalid mode. Use 'override' or 'reset'.");
  }

  const cleanOverrideYmd =
    cleanMode === "override" ? normalizePaymentDateYmd(overridePaymentDate) : "";
  if (cleanMode === "override" && !cleanOverrideYmd) {
    throw new Error("Please enter a valid expected payment date (YYYY-MM-DD).");
  }
  const cleanNote = cleanMode === "override" ? sanitizeNote(overrideNote) : "";
  const setBy = String(sessionUser?.email || "Portal user").trim().slice(0, 120);
  const nowIso = new Date().toISOString();

  const [timingStatus, tki, statsByCustomer] = await Promise.all([
    checkInvoiceTimingSchemaStatus({ supabase: sb }),
    loadTenantKeyInfo(cid, { supabase: sb }),
    loadClientCustomerPaymentStats(sb, { clientId: cid }).catch(() => ({})),
  ]);

  const expectedMode = resolveExpectedPaymentDateMode(tki);
  const defaultDaysToPay = resolveTenantDefaultDaysToPay(tki, 30);
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );

  // Locate target job invoice rows first
  const jobInvRows = await fetchJobInvoiceRowsForTarget(
    sb,
    cid,
    { accountingInvoiceId, invoiceUuid, invoiceNo },
    timingStatus
  );

  // Resolve accounting invoice record (either passed directly or linked from slot)
  const resolvedAcctId =
    accountingInvoiceId ||
    jobInvRows.find((r) => r.accounting_invoice_id)?.accounting_invoice_id ||
    null;

  const acctRow = resolvedAcctId
    ? await fetchAcctInvoiceById(sb, cid, resolvedAcctId, timingStatus)
    : null;

  if (!acctRow && jobInvRows.length === 0) {
    throw new Error("Unable to locate the specified invoice.");
  }

  if (acctRow && String(acctRow.status || "").trim().toUpperCase() === "PAID") {
    throw new Error("Cannot change the expected payment date of a paid invoice.");
  }
  if (isCreditNoteAcctRow(acctRow)) {
    throw new Error("Expected payment dates cannot be overridden on credit notes.");
  }

  // Validate override date >= send date (when known)
  const refSendDate =
    normalizePaymentDateYmd(acctRow?.issue_date) ||
    normalizePaymentDateYmd(jobInvRows[0]?.send_date);
  if (cleanMode === "override" && refSendDate && cleanOverrideYmd < refSendDate) {
    throw new Error("Expected payment date cannot be earlier than the invoice send date.");
  }

  // Load owner jobs for customer_name lookup when accounting invoice is absent
  const jobIds = Array.from(new Set(jobInvRows.map((r) => r.job_id).filter(Boolean)));
  const jobById = new Map();
  if (jobIds.length > 0) {
    const { data: jRows } = await sb
      .from("pulse_jobs")
      .select("id, customer_name, tab_type")
      .eq("client_id", cid)
      .in("id", jobIds)
      .limit(500);
    for (const j of jRows || []) jobById.set(j.id, j);
  }

  const overridePatch =
    cleanMode === "override"
      ? {
          overridePaymentDate: cleanOverrideYmd,
          overrideNote: cleanNote,
          overrideStatus: "active",
          overrideSetBy: setBy,
          overrideSetAt: nowIso,
        }
      : {
          overridePaymentDate: "",
          overrideNote: "",
          overrideStatus: "",
          overrideSetBy: "",
          overrideSetAt: null,
        };

  // Persist on accounting_invoices when linked or unassigned
  if (acctRow?.id) {
    await persistAccountingOverride({
      supabase: sb,
      clientId: cid,
      clientName: clientName || tki?.client_name || "",
      tki,
      accountingInvoiceId: acctRow.id,
      timingStatus,
      overridePatch,
    });
  }

  // Persist on eligible unpaid / Part-paid (balance) pulse_job_invoices rows
  let updatedSlots = 0;
  let primaryResolved = null;

  for (const inv of jobInvRows) {
    if (isPaidOrReceivedSlot(inv)) continue; // never alter Paid or Part-paid (received) tranches

    const ownerJob = jobById.get(inv.job_id) || null;
    const customerName = String(acctRow?.contact_name || ownerJob?.customer_name || "").trim();
    const customerStat = lookupCustomerPaymentStatPure(statsByCustomer, customerName);
    const existingMeta = extractJobInvoiceTimingMeta(inv);
    const sendYmd = normalizePaymentDateYmd(acctRow?.issue_date || inv.send_date);
    const acctDueYmd = normalizePaymentDateYmd(acctRow?.due_date);

    const resolved = resolveInvoicePaymentDates({
      status: inv.status,
      isCreditNote: false,
      isPlaceholder: isAutoPlaceholderInvoiceSlot(inv),
      sendDateYmd: sendYmd,
      termsDueDateYmd: existingMeta.termsDueDate,
      termsDays: existingMeta.termsDaysToPay,
      acctDueDateYmd: acctDueYmd,
      defaultDaysToPay,
      expectedPaymentDateMode: expectedMode,
      customerStat,
      overridePaymentDateYmd: overridePatch.overridePaymentDate,
      overrideNote: overridePatch.overrideNote,
      overrideStatus: overridePatch.overrideStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      existingDaysToPay: inv.days_to_pay,
      storedPaymentDateSource: existingMeta.paymentDateSource,
    });

    if (!primaryResolved) primaryResolved = resolved;

    const timingPatch = buildJobInvoiceTimingPatch(
      {
        termsDueDate: resolved.termsDueDateYmd,
        termsDaysToPay: resolved.termsDaysToPay,
        predictedPaymentDate: resolved.predictedPaymentDateYmd,
        predictedDaysToPay: resolved.predictedDaysToPay,
        overridePaymentDate: resolved.overridePaymentDateYmd,
        overrideNote: resolved.overrideNote,
        overrideStatus: resolved.overrideStatus,
        overrideSetBy: overridePatch.overrideSetBy,
        overrideSetAt: overridePatch.overrideSetAt,
        paymentDateSource: resolved.paymentDateSource,
      },
      {
        typedReady: timingStatus.jobInvoicesTimingReady,
        existingFieldNotes: inv.field_notes,
      }
    );

    const nextRawCells = Array.isArray(inv.raw_cells) ? [...inv.raw_cells] : [];
    while (nextRawCells.length <= 3) nextRawCells.push("");
    nextRawCells[3] = resolved.effectiveDaysToPay;

    const clearedFormulas = clearDaysToPayFormulasOnRow(inv);

    const updatePayload = {
      days_to_pay: resolved.effectiveDaysToPay,
      raw_cells: nextRawCells,
      custom_formulas: clearedFormulas.custom_formulas,
      field_formulas: clearedFormulas.field_formulas,
      semantic_formulas: clearedFormulas.semantic_formulas,
      ...timingPatch,
    };

    const { error: updErr } = await sb
      .from("pulse_job_invoices")
      .update(updatePayload)
      .eq("client_id", cid)
      .eq("id", inv.id);
    if (updErr) {
      throw new Error(`Failed updating invoice payment date: ${updErr.message}`);
    }
    updatedSlots++;
  }

  // Compute resolved payload for unassigned accounting invoice too
  if (!primaryResolved && acctRow) {
    const customerStat = lookupCustomerPaymentStatPure(statsByCustomer, acctRow.contact_name);
    primaryResolved = resolveInvoicePaymentDates({
      status: acctRow.status || "Sent",
      isCreditNote: false,
      sendDateYmd: acctRow.issue_date,
      acctDueDateYmd: acctRow.due_date,
      defaultDaysToPay,
      expectedPaymentDateMode: expectedMode,
      customerStat,
      overridePaymentDateYmd: overridePatch.overridePaymentDate,
      overrideNote: overridePatch.overrideNote,
      overrideStatus: overridePatch.overrideStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
    });
  }

  // Trigger financial recalculation FIRST, then invalidate caches so concurrent reads never repopulate stale values
  const resolvedName = clientName || tki?.client_name || "";
  let sbCtxForCache = null;
  if (updatedSlots > 0) {
    sbCtxForCache = await resolveSupabaseSheetContext({
      clientId: cid,
      spreadsheetId: clientSheetId || undefined,
      clientName: resolvedName || undefined,
    }).catch(() => null);
    if (sbCtxForCache?.clientId) {
      const bridgeName = resolvedName || sbCtxForCache.clientName || "";
      await markClientRelationalInputsDirty(sbCtxForCache.clientId);
      try {
        await recalculateClientPureRelational({
          clientId: sbCtxForCache.clientId,
          clientName: bridgeName,
          persist: true,
          dirtyDomains: ["confirmed", "pipeline"],
        });
      } finally {
        invalidateClientRelationalMasterCache(resolvedName);
        await invalidatePmaClientCache(
          sbCtxForCache.clientSheetId || clientSheetId || cid,
          sbCtxForCache.masterSheetId || null,
          ["invoices", "jobs", "cash", "views"]
        ).catch(() => {});
      }
      if (sbCtxForCache.clientSheetId && sbCtxForCache.sheetBridgeMode === "live" && bridgeName) {
        try {
          scheduleOutboundSheetBridgeSync(bridgeName, ["Confirmed", "Pipeline"]);
        } catch {
          // Non-fatal best-effort outbound bridge scheduling
        }
      }
    } else {
      invalidateClientRelationalMasterCache(resolvedName);
      await invalidatePmaClientCache(clientSheetId || cid, null, [
        "invoices",
        "jobs",
        "cash",
        "views",
      ]).catch(() => {});
    }
  } else {
    invalidateClientRelationalMasterCache(resolvedName);
    await invalidatePmaClientCache(clientSheetId || cid, null, [
      "invoices",
      "jobs",
      "cash",
      "views",
    ]).catch(() => {});
  }

  return {
    success: true,
    mode: cleanMode,
    updatedSlots,
    accountingInvoiceId: acctRow?.id || null,
    timing: primaryResolved,
  };
}

/**
 * Reconciles effective `days_to_pay`, `terms_*`, `predicted_*`, `override_status`,
 * and `payment_date_source` across all unpaid `pulse_job_invoices` for a client.
 * Never overwrites active user overrides; rolls lapsed overrides and expired
 * non-override dates safely.
 */
export async function reconcileClientUnpaidInvoiceEffectiveDates({
  clientId = "",
  clientName = "",
  todayYmd = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()),
  supabase = null,
} = {}) {
  const cid = String(clientId || "").trim();
  if (!cid) return { updatedCount: 0, lapsedCount: 0 };
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { updatedCount: 0, lapsedCount: 0 };

  const [timingStatus, tki, statsByCustomer] = await Promise.all([
    checkInvoiceTimingSchemaStatus({ supabase: sb }),
    loadTenantKeyInfo(cid, { supabase: sb }),
    loadClientCustomerPaymentStats(sb, { clientId: cid }).catch(() => ({})),
  ]);

  const expectedMode = resolveExpectedPaymentDateMode(tki);
  const defaultDaysToPay = resolveTenantDefaultDaysToPay(tki, 30);
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );
  const fallbackAcctOverrides = getFallbackAccountingOverridesMap(tki);

  const invBaseCols =
    "id, job_id, accounting_invoice_id, invoice_ref, send_date, days_to_pay, status, is_placeholder, raw_cells, custom_formulas, field_formulas, semantic_formulas, field_notes, cell_notes";
  const invSelectCols = timingStatus.jobInvoicesTimingReady
    ? `${invBaseCols}, terms_due_date, terms_days_to_pay, predicted_payment_date, predicted_days_to_pay, override_payment_date, override_note, override_status, override_set_by, override_set_at, payment_date_source`
    : invBaseCols;

  const acctBaseCols = "id, invoice_number, contact_name, issue_date, due_date, fully_paid_date, status, invoice_type, total";
  const acctSelectCols = timingStatus.accountingInvoicesTimingReady
    ? `${acctBaseCols}, override_payment_date, override_note, override_status, override_set_by, override_set_at`
    : acctBaseCols;

  const [jobsRes, invsRes, acctsRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_jobs")
        .select("id, customer_name, tab_type, copied_to_confirmed, likelihood_pct")
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_job_invoices")
        .select(invSelectCols)
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("accounting_invoices")
        .select(acctSelectCols)
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);
  if (jobsRes?.error) throw new Error(`Failed loading jobs for payment date reconciliation: ${jobsRes.error.message}`);
  if (invsRes?.error) throw new Error(`Failed loading job invoices for payment date reconciliation: ${invsRes.error.message}`);
  if (acctsRes?.error) throw new Error(`Failed loading accounting invoices for payment date reconciliation: ${acctsRes.error.message}`);

  const jobById = new Map((jobsRes?.data || []).map((j) => [j.id, j]));
  const acctById = new Map((acctsRes?.data || []).map((a) => [a.id, a]));

  let updatedCount = 0;
  let lapsedCount = 0;
  const lapsedAcctIds = new Set();

  for (const inv of invsRes?.data || []) {
    const stLow = String(inv.status || "").trim().toLowerCase();
    if (isPaidOrReceivedSlot(inv) || ["void", "voided", "deleted", "cancelled", "complete"].includes(stLow)) continue;
    const ownerJob = jobById.get(inv.job_id);
    if (!ownerJob) continue;
    if (String(ownerJob.tab_type || "").trim().toLowerCase() === "pipeline") {
      const copied = String(ownerJob.copied_to_confirmed || "").trim().toLowerCase() === "yes";
      const pctRaw = ownerJob.likelihood_pct;
      const zeroPct =
        pctRaw !== null &&
        pctRaw !== undefined &&
        pctRaw !== "" &&
        Number.isFinite(Number(pctRaw)) &&
        Number(pctRaw) === 0;
      if (copied || zeroPct) continue;
    }
    const acct = inv.accounting_invoice_id ? acctById.get(inv.accounting_invoice_id) || null : null;
    if (isCreditNoteAcctRow(acct)) continue;

    const existingMeta = extractJobInvoiceTimingMeta(inv);
    const acctOv = acct ? extractAccountingInvoiceOverrideMeta(acct, fallbackAcctOverrides) : null;
    const effOvDate = existingMeta.overridePaymentDate || acctOv?.overridePaymentDate || "";
    const effOvNote = existingMeta.overrideNote || acctOv?.overrideNote || "";
    const effOvStatus = existingMeta.overrideStatus || acctOv?.overrideStatus || "";
    const effOvSetBy = existingMeta.overrideSetBy || acctOv?.overrideSetBy || "";
    const effOvSetAt = existingMeta.overrideSetAt || acctOv?.overrideSetAt || null;

    const customerName = String(acct?.contact_name || ownerJob.customer_name || "").trim();
    const customerStat = lookupCustomerPaymentStatPure(statsByCustomer, customerName);
    const sendYmd = normalizePaymentDateYmd(acct?.issue_date || inv.send_date);
    if (!sendYmd && !acct?.due_date) continue;

    const resolved = resolveInvoicePaymentDates({
      status: inv.status,
      isCreditNote: false,
      isPlaceholder: isAutoPlaceholderInvoiceSlot(inv),
      sendDateYmd: sendYmd,
      termsDueDateYmd: existingMeta.termsDueDate,
      termsDays: existingMeta.termsDaysToPay,
      acctDueDateYmd: acct?.due_date || "",
      defaultDaysToPay,
      expectedPaymentDateMode: expectedMode,
      customerStat,
      overridePaymentDateYmd: effOvDate,
      overrideNote: effOvNote,
      overrideStatus: effOvStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: stLow !== "" || Boolean(effOvDate),
      existingDaysToPay: inv.days_to_pay,
      storedPaymentDateSource: existingMeta.paymentDateSource,
    });

    const curDays = inv.days_to_pay === null || inv.days_to_pay === undefined || inv.days_to_pay === ""
      ? NaN
      : Number(inv.days_to_pay);
    const daysChanged = !Number.isFinite(curDays) || Math.round(curDays) !== resolved.effectiveDaysToPay;
    const metaChanged =
      existingMeta.termsDueDate !== resolved.termsDueDateYmd ||
      existingMeta.termsDaysToPay !== resolved.termsDaysToPay ||
      existingMeta.predictedPaymentDate !== resolved.predictedPaymentDateYmd ||
      existingMeta.predictedDaysToPay !== resolved.predictedDaysToPay ||
      existingMeta.overrideStatus !== resolved.overrideStatus ||
      existingMeta.paymentDateSource !== resolved.paymentDateSource;

    if (!daysChanged && !metaChanged) continue;

    if (resolved.hasLapsedOverride && existingMeta.overrideStatus !== "lapsed") {
      lapsedCount++;
      if (acct?.id) lapsedAcctIds.add(acct.id);
    }

    const timingPatch = buildJobInvoiceTimingPatch(
      {
        termsDueDate: resolved.termsDueDateYmd,
        termsDaysToPay: resolved.termsDaysToPay,
        predictedPaymentDate: resolved.predictedPaymentDateYmd,
        predictedDaysToPay: resolved.predictedDaysToPay,
        overridePaymentDate: resolved.overridePaymentDateYmd,
        overrideNote: resolved.overrideNote,
        overrideStatus: resolved.overrideStatus,
        overrideSetBy: effOvSetBy,
        overrideSetAt: effOvSetAt,
        paymentDateSource: resolved.paymentDateSource,
      },
      {
        typedReady: timingStatus.jobInvoicesTimingReady,
        existingFieldNotes: inv.field_notes,
      }
    );

    /** @type {Record<string, any>} */
    const payload = { ...timingPatch };
    if (daysChanged) {
      payload.days_to_pay = resolved.effectiveDaysToPay;
      const nextRawCells = Array.isArray(inv.raw_cells) ? [...inv.raw_cells] : [];
      while (nextRawCells.length <= 3) nextRawCells.push("");
      nextRawCells[3] = resolved.effectiveDaysToPay;
      payload.raw_cells = nextRawCells;
      const clearedFormulas = clearDaysToPayFormulasOnRow(inv);
      payload.custom_formulas = clearedFormulas.custom_formulas;
      payload.field_formulas = clearedFormulas.field_formulas;
      payload.semantic_formulas = clearedFormulas.semantic_formulas;
    }

    const { error } = await sb
      .from("pulse_job_invoices")
      .update(payload)
      .eq("client_id", cid)
      .eq("id", inv.id);
    if (error) {
      throw new Error(`Failed updating unpaid invoice payment date (${inv.id}): ${error.message}`);
    }
    updatedCount++;
  }

  if (lapsedAcctIds.size > 0 && timingStatus.accountingInvoicesTimingReady) {
    try {
      const { error: lapseErr } = await sb
        .from("accounting_invoices")
        .update({ override_status: "lapsed" })
        .eq("client_id", cid)
        .in("id", Array.from(lapsedAcctIds));
      if (lapseErr) {
        console.warn("[reconcileClientUnpaidInvoiceEffectiveDates] Failed syncing lapsed status to accounting_invoices:", lapseErr.message);
      }
    } catch (lapseCatchErr) {
      console.warn("[reconcileClientUnpaidInvoiceEffectiveDates] Failed syncing lapsed status to accounting_invoices:", lapseCatchErr?.message || lapseCatchErr);
    }
  }

  if (updatedCount > 0) {
    const resolvedName = clientName || tki?.client_name || "";
    const sbCtx = await resolveSupabaseSheetContext({
      clientId: cid,
      clientName: resolvedName || undefined,
    }).catch(() => null);
    if (sbCtx?.clientId) {
      const bridgeName = resolvedName || sbCtx.clientName || "";
      await markClientRelationalInputsDirty(sbCtx.clientId);
      try {
        await recalculateClientPureRelational({
          clientId: sbCtx.clientId,
          clientName: bridgeName,
          persist: true,
          dirtyDomains: ["confirmed", "pipeline"],
        });
      } finally {
        invalidateClientRelationalMasterCache(resolvedName);
        await invalidatePmaClientCache(
          sbCtx.clientSheetId || cid,
          sbCtx.masterSheetId || null,
          ["invoices", "jobs", "cash", "views"]
        ).catch(() => {});
      }
      if (sbCtx.clientSheetId && sbCtx.sheetBridgeMode === "live" && bridgeName) {
        try {
          scheduleOutboundSheetBridgeSync(bridgeName, ["Confirmed", "Pipeline"]);
        } catch {
          // Non-fatal best-effort outbound bridge scheduling
        }
      }
    } else {
      invalidateClientRelationalMasterCache(resolvedName);
      await invalidatePmaClientCache(cid, null, ["invoices", "jobs", "cash", "views"]).catch(() => {});
    }
  }

  return { updatedCount, lapsedCount };
}
