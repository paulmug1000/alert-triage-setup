// @ts-check
/**
 * ============================================================================
 * EXPENSE / AP PAYMENT DATE SERVICE (`services/expensePaymentDateService.js`)
 * ============================================================================
 * Server-only orchestration service for:
 *   1. Setting or resetting a user AP payment-date override (+ optional note) on:
 *        - Assigned `pulse_job_expenses` (single-slot, multi-job split, or placeholder)
 *        - Assigned `pulse_contractor_entries` (updating `payment_date` & `{Pay date: ...}`)
 *        - Unassigned `accounting_direct_costs` (persisting so future assignment
 *          inherits the override automatically)
 *   2. Configuring per-tenant AP payment-run schedule (`ap_payment_run_config`:
 *      `'terms' | 'weekly_weekday' | 'monthly_days'`) and reconciling open unpaid
 *      job expenses & contractor entries.
 *
 * Keeps the paired Client Google Sheet Bridge 100% consistent by writing the
 * winning effective `days_to_pay` onto `pulse_job_expenses` (`days_to_pay` +
 * `raw_cells[4]`) and compiled `payment_date` onto `pulse_contractor_entries`
 * (`payment_date` + `raw_block`), then scheduling outbound bridge sync.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { syncOutgoingItemNotesAndTotalsForMonths } from "./contractorCommitmentsService.js";
import { sanitizeFormulaInput, unwrapSheetId } from "./userPermissions.js";
import {
  buildContractorEntryTimingPatch,
  buildJobExpenseTimingPatch,
  checkApPhase1SchemaStatus,
  extractAccountingDirectCostOverrideMeta,
  extractApPaymentRunConfig,
  extractContractorEntryTimingMeta,
  extractJobExpenseTimingMeta,
  getFallbackContractorEntryOverridesMap,
  getFallbackDirectCostOverridesMap,
  isMissingApPhase1SchemaError,
} from "./apTimingAndAllocationsSchemaStatus.js";
import {
  normalizeApPaymentRunConfig,
  normalizePaymentDateYmd,
  resolveExpensePaymentDates,
} from "../utils/expensePaymentDateEngine.js";
import {
  DEFAULT_STALE_PUSH_DAYS,
  getTodayLocalIsoDate,
  parseStalePushDays,
  toSheetDateFormat,
} from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/expensePaymentDateService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function clearDaysToPayFormulasOnExpense(exp) {
  const cf = exp?.custom_formulas && typeof exp.custom_formulas === "object" ? { ...exp.custom_formulas } : {};
  const ff = exp?.field_formulas && typeof exp.field_formulas === "object" ? { ...exp.field_formulas } : {};
  const sf = exp?.semantic_formulas && typeof exp.semantic_formulas === "object" ? { ...exp.semantic_formulas } : null;
  delete ff.days_to_pay;
  delete cf["4"];
  delete cf["fg:4"];
  delete cf.days_to_pay;
  if (sf) {
    delete sf.days_to_pay;
    if (sf._exact && typeof sf._exact === "object") {
      const nextExact = { ...sf._exact };
      delete nextExact.days_to_pay;
      sf._exact = nextExact;
    }
  }
  return {
    custom_formulas: cf,
    field_formulas: ff,
    ...(sf ? { semantic_formulas: sf } : {}),
  };
}

function sanitizeNote(raw) {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 240);
  return cleaned ? sanitizeFormulaInput(cleaned) : "";
}

function isSettledExpenseStatus(status) {
  const st = String(status || "").trim().toLowerCase();
  if (st === "paid") return true;
  if (st.includes("part-paid") && !st.includes("balance") && st.includes("paid")) return true;
  return false;
}

function isCreditNoteDirectCost(acct) {
  if (!acct) return false;
  const t = String(acct.source_type || acct.bill_details?.entityType || "").toUpperCase();
  return t.includes("CREDIT") || Number(acct.net_amount || 0) < -0.005;
}

function updateRawBlockPayDate(rawBlock, sheetPayDateStr) {
  const s = String(rawBlock || "");
  if (!s || !sheetPayDateStr) return s;
  if (/\{Pay date:\s*[^}]*\}/i.test(s)) {
    return s.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${sheetPayDateStr}}`);
  }
  return s;
}

async function patchTenantKeyInfoExtraSafe(supabase, clientId, mutatorFn, { typedRunConfig = undefined, runConfigColReady = false } = {}) {
  const { data: rows } = await supabase
    .from("tenant_key_info")
    .select("key_info_extra")
    .eq("client_id", clientId)
    .limit(1);
  const currentExtra =
    rows?.[0]?.key_info_extra && typeof rows[0].key_info_extra === "object"
      ? { ...rows[0].key_info_extra }
      : {};
  mutatorFn(currentExtra);
  const updatePayload = { key_info_extra: currentExtra };
  if (runConfigColReady && typedRunConfig !== undefined) {
    updatePayload.ap_payment_run_config = typedRunConfig;
  }
  const { error } = await supabase
    .from("tenant_key_info")
    .update(updatePayload)
    .eq("client_id", clientId);
  if (error) {
    throw new Error(`Failed saving AP payment timing config: ${error.message}`);
  }
}

async function fetchAcctDirectCostById(supabase, clientId, acctId, status) {
  if (!acctId) return null;
  const baseCols =
    "id, client_id, external_id, supplier_name, description, txn_date, due_date, paid_date, status, source_type, net_amount, bill_details";
  const selectCols = status.accountingDirectCostsTimingReady
    ? `${baseCols}, override_payment_date, override_note, override_status, override_set_by, override_set_at`
    : baseCols;
  const { data, error } = await supabase
    .from("accounting_direct_costs")
    .select(selectCols)
    .eq("client_id", clientId)
    .eq("id", acctId)
    .maybeSingle();
  if (error && isMissingApPhase1SchemaError(error)) {
    const retry = await supabase
      .from("accounting_direct_costs")
      .select(baseCols)
      .eq("client_id", clientId)
      .eq("id", acctId)
      .maybeSingle();
    return retry?.data || null;
  }
  if (error) throw new Error(`Failed loading accounting direct cost: ${error.message}`);
  return data || null;
}

async function fetchJobExpensesForTarget(
  supabase,
  clientId,
  { accountingDirectCostId, expenseUuid, externalAppId },
  status
) {
  const baseCols =
    "id, client_id, job_id, accounting_direct_cost_id, external_app_id, description, amount, vat_applicable, received_date, days_to_pay, status, is_placeholder, raw_cells, custom_formulas, field_formulas, field_notes, cell_notes";
  const selectCols = status.jobExpensesTimingReady
    ? `${baseCols}, terms_due_date, terms_days_to_pay, override_payment_date, override_note, override_status, override_set_by, override_set_at, payment_date_source`
    : baseCols;

  const found = new Map();
  const runQuery = async (builderFn) => {
    const { data, error } = await builderFn(selectCols);
    if (error && isMissingApPhase1SchemaError(error)) {
      const retry = await builderFn(baseCols);
      return retry?.data || [];
    }
    if (error) throw new Error(`Failed loading job expenses: ${error.message}`);
    return Array.isArray(data) ? data : [];
  };

  if (expenseUuid) {
    const rows = await runQuery((cols) =>
      supabase.from("pulse_job_expenses").select(cols).eq("client_id", clientId).eq("id", expenseUuid).limit(5)
    );
    for (const r of rows) found.set(r.id, r);
  }
  if (accountingDirectCostId) {
    const rows = await runQuery((cols) =>
      supabase
        .from("pulse_job_expenses")
        .select(cols)
        .eq("client_id", clientId)
        .eq("accounting_direct_cost_id", accountingDirectCostId)
        .limit(100)
    );
    for (const r of rows) found.set(r.id, r);
  }
  if (externalAppId && found.size === 0) {
    const cleanExt = String(externalAppId).trim();
    const rows = await runQuery((cols) =>
      supabase
        .from("pulse_job_expenses")
        .select(cols)
        .eq("client_id", clientId)
        .eq("external_app_id", cleanExt)
        .limit(100)
    );
    for (const r of rows) found.set(r.id, r);
  }
  return [...found.values()];
}

async function fetchContractorEntriesForTarget(
  supabase,
  clientId,
  { accountingDirectCostId, contractorEntryId, externalAppId },
  status
) {
  const baseCols =
    "id, client_id, outgoing_item_id, accounting_direct_cost_id, external_app_id, period_ym, amount, status, received_date, payment_date, description, is_placeholder, raw_block";
  const selectCols = status.contractorEntriesTimingReady
    ? `${baseCols}, terms_due_date, override_payment_date, override_note, override_status, override_set_by, override_set_at, payment_date_source`
    : baseCols;

  const found = new Map();
  const runQuery = async (builderFn) => {
    const { data, error } = await builderFn(selectCols);
    if (error && isMissingApPhase1SchemaError(error)) {
      const retry = await builderFn(baseCols);
      return retry?.data || [];
    }
    if (error) throw new Error(`Failed loading contractor entries: ${error.message}`);
    return Array.isArray(data) ? data : [];
  };

  if (contractorEntryId) {
    const rows = await runQuery((cols) =>
      supabase.from("pulse_contractor_entries").select(cols).eq("client_id", clientId).eq("id", contractorEntryId).limit(5)
    );
    for (const r of rows) found.set(r.id, r);
  }
  if (accountingDirectCostId) {
    const rows = await runQuery((cols) =>
      supabase
        .from("pulse_contractor_entries")
        .select(cols)
        .eq("client_id", clientId)
        .eq("accounting_direct_cost_id", accountingDirectCostId)
        .limit(100)
    );
    for (const r of rows) found.set(r.id, r);
  }
  if (externalAppId && found.size === 0) {
    const cleanExt = String(externalAppId).trim();
    const rows = await runQuery((cols) =>
      supabase
        .from("pulse_contractor_entries")
        .select(cols)
        .eq("client_id", clientId)
        .eq("external_app_id", cleanExt)
        .limit(100)
    );
    for (const r of rows) found.set(r.id, r);
  }
  return [...found.values()];
}

/**
 * Reads resolved AP payment timing metadata for a single direct cost,
 * job expense, or contractor entry (read-only).
 *
 * @param {object} params
 * @param {string} [params.clientId]
 * @param {string} [params.clientSheetId]
 * @param {string} [params.clientName]
 * @param {string | null} [params.accountingDirectCostId]
 * @param {string | null} [params.expenseUuid]
 * @param {string | null} [params.contractorEntryId]
 * @param {string} [params.externalAppId]
 */
export async function getExpensePaymentTiming({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  accountingDirectCostId = null,
  expenseUuid = null,
  contractorEntryId = null,
  externalAppId = "",
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    ...(clientId ? { clientId: String(clientId).trim() } : {}),
    spreadsheetId: unwrapSheetId(clientSheetId || "") || clientId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Client workspace could not be resolved.");
  const cid = sbCtx.clientId;
  const todayYmd = getTodayLocalIsoDate();

  const [status, tki] = await Promise.all([
    checkApPhase1SchemaStatus({ supabase }),
    loadTenantKeyInfo(cid, { supabase }).catch(() => null),
  ]);
  const rawDefaultDays = Number(tki?.automation_config?.expenses?.defaultDaysToPay);
  const defaultDaysToPay = Number.isFinite(rawDefaultDays) && rawDefaultDays >= 0 ? Math.min(365, Math.round(rawDefaultDays)) : 30;
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.expenses?.stalePushDays ??
      tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );
  const activeRunConfig = extractApPaymentRunConfig(tki);

  const acctRow = await fetchAcctDirectCostById(supabase, cid, accountingDirectCostId, status);
  const [jobExpRows, contrRows] = await Promise.all([
    fetchJobExpensesForTarget(
      supabase,
      cid,
      {
        accountingDirectCostId: acctRow?.id || accountingDirectCostId,
        expenseUuid,
        externalAppId: externalAppId || acctRow?.external_id || "",
      },
      status
    ),
    fetchContractorEntriesForTarget(
      supabase,
      cid,
      {
        accountingDirectCostId: acctRow?.id || accountingDirectCostId,
        contractorEntryId,
        externalAppId: externalAppId || acctRow?.external_id || "",
      },
      status
    ),
  ]);

  let resolvedAcct = acctRow;
  if (!resolvedAcct && jobExpRows[0]?.accounting_direct_cost_id) {
    resolvedAcct = await fetchAcctDirectCostById(supabase, cid, jobExpRows[0].accounting_direct_cost_id, status);
  }
  if (!resolvedAcct && contrRows[0]?.accounting_direct_cost_id) {
    resolvedAcct = await fetchAcctDirectCostById(supabase, cid, contrRows[0].accounting_direct_cost_id, status);
  }
  if (!resolvedAcct && externalAppId) {
    const cleanExt = String(externalAppId).trim();
    const { data: extMatch } = await supabase
      .from("accounting_direct_costs")
      .select("id")
      .eq("client_id", cid)
      .eq("external_id", cleanExt)
      .limit(1);
    if (extMatch?.[0]?.id) {
      resolvedAcct = await fetchAcctDirectCostById(supabase, cid, extMatch[0].id, status);
    }
  }

  const primaryContr = contractorEntryId
    ? contrRows[0] || null
    : contrRows.length > 0 && jobExpRows.length === 0
      ? contrRows[0]
      : null;
  const primaryExp = !primaryContr ? jobExpRows[0] || null : null;

  if (!primaryContr && !primaryExp && !resolvedAcct) {
    return {
      success: true,
      found: false,
      contractorEntryId: null,
      expenseUuid: null,
      accountingDirectCostId: null,
      termsDueDate: "",
      effectivePaymentDate: "",
      overridePaymentDate: "",
      overrideNote: "",
      overrideStatus: "",
      paymentDateSource: "",
    };
  }

  const isCredit = isCreditNoteDirectCost(resolvedAcct);
  /** @type {any} */
  let resolved;
  if (primaryContr) {
    const fallbackContrOverrides = getFallbackContractorEntryOverridesMap(tki);
    const meta = extractContractorEntryTimingMeta(primaryContr, fallbackContrOverrides);
    resolved = resolveExpensePaymentDates({
      status: primaryContr.status || "Received",
      isCreditNote: isCredit || Number(primaryContr.amount || 0) < -0.005,
      receivedDateYmd: primaryContr.received_date || resolvedAcct?.txn_date || "",
      termsDueDateYmd: meta.termsDueDate,
      acctDueDateYmd: resolvedAcct?.due_date || "",
      acctPaidDateYmd: resolvedAcct?.paid_date || "",
      defaultDaysToPay,
      apPaymentRunConfig: activeRunConfig,
      overridePaymentDateYmd: meta.overridePaymentDate,
      overrideNote: meta.overrideNote,
      overrideStatus: meta.overrideStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      existingPaymentDateYmd: primaryContr.payment_date || "",
      storedPaymentDateSource: meta.paymentDateSource,
      hasAttachedSlot: true,
    });
  } else if (primaryExp) {
    const meta = extractJobExpenseTimingMeta(primaryExp);
    resolved = resolveExpensePaymentDates({
      status: primaryExp.status || "Received",
      isCreditNote: isCredit || Number(primaryExp.amount || 0) < -0.005,
      receivedDateYmd: primaryExp.received_date || resolvedAcct?.txn_date || "",
      termsDueDateYmd: meta.termsDueDate,
      termsDays: meta.termsDaysToPay,
      acctDueDateYmd: resolvedAcct?.due_date || "",
      acctPaidDateYmd: resolvedAcct?.paid_date || "",
      defaultDaysToPay,
      apPaymentRunConfig: activeRunConfig,
      overridePaymentDateYmd: meta.overridePaymentDate,
      overrideNote: meta.overrideNote,
      overrideStatus: meta.overrideStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      existingDaysToPay: primaryExp.days_to_pay,
      storedPaymentDateSource: meta.paymentDateSource,
      hasAttachedSlot: true,
    });
  } else {
    const fallbackDcOverrides = getFallbackDirectCostOverridesMap(tki);
    const meta = extractAccountingDirectCostOverrideMeta(resolvedAcct, fallbackDcOverrides);
    resolved = resolveExpensePaymentDates({
      status: resolvedAcct?.status || "AUTHORISED",
      isCreditNote: isCredit,
      receivedDateYmd: resolvedAcct?.txn_date || "",
      acctDueDateYmd: resolvedAcct?.due_date || "",
      acctPaidDateYmd: resolvedAcct?.paid_date || "",
      defaultDaysToPay,
      apPaymentRunConfig: activeRunConfig,
      overridePaymentDateYmd: meta.overridePaymentDate,
      overrideNote: meta.overrideNote,
      overrideStatus: meta.overrideStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      hasAttachedSlot: false,
    });
  }

  return {
    success: true,
    found: true,
    contractorEntryId: primaryContr?.id || contrRows[0]?.id || null,
    expenseUuid: primaryExp?.id || jobExpRows[0]?.id || null,
    accountingDirectCostId: resolvedAcct?.id || primaryExp?.accounting_direct_cost_id || null,
    termsDueDate: resolved.termsDueDateYmd || "",
    effectivePaymentDate: resolved.effectivePaymentDateYmd || "",
    overridePaymentDate: resolved.overridePaymentDateYmd || "",
    overrideNote: resolved.overrideNote || "",
    overrideStatus: resolved.overrideStatus || "",
    paymentDateSource: resolved.paymentDateSource || "",
  };
}

/**
 * Updates AP payment date override, resets to default, or updates the tenant's
 * AP payment-run schedule (`terms` | `weekly_weekday` | `monthly_days`).
 *
 * @param {object} params
 * @param {any} params.sessionUser
 * @param {string} [params.clientId]
 * @param {string} [params.clientSheetId]
 * @param {string} [params.clientName]
 * @param {string | null} [params.accountingDirectCostId]
 * @param {string | null} [params.expenseUuid]
 * @param {string | null} [params.contractorEntryId]
 * @param {string} [params.externalAppId]
 * @param {string} [params.mode]
 * @param {string} [params.overridePaymentDate]
 * @param {string} [params.overrideNote]
 * @param {import("../types/pulse-domain.js").ApPaymentRunConfig | null} [params.apPaymentRunConfig]
 */
export async function updateExpensePaymentTiming({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  accountingDirectCostId = null,
  expenseUuid = null,
  contractorEntryId = null,
  externalAppId = "",
  mode = "override",
  overridePaymentDate = "",
  overrideNote = "",
  apPaymentRunConfig = null,
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");

  const sbCtx = await resolveSupabaseSheetContext({
    ...(clientId ? { clientId: String(clientId).trim() } : {}),
    spreadsheetId: unwrapSheetId(clientSheetId || "") || clientId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Client workspace could not be resolved.");

  const cid = sbCtx.clientId;
  const cleanMode = String(mode || "override").trim().toLowerCase();
  const actor = String(sessionUser?.email || sessionUser?.name || "Portal user").slice(0, 120);
  const nowIso = new Date().toISOString();
  const todayYmd = getTodayLocalIsoDate();

  const [status, tki] = await Promise.all([
    checkApPhase1SchemaStatus({ supabase }),
    loadTenantKeyInfo(cid, { supabase, bypassCache: true }).catch(() => null),
  ]);

  const rawDefaultDays = Number(tki?.automation_config?.expenses?.defaultDaysToPay);
  const defaultDaysToPay = Number.isFinite(rawDefaultDays) && rawDefaultDays >= 0 ? Math.min(365, Math.round(rawDefaultDays)) : 30;
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.expenses?.stalePushDays ??
      tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );
  let activeRunConfig = extractApPaymentRunConfig(tki);

  if (cleanMode === "set_payment_run_config") {
    const isManager = Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin" || sessionUser?.role === "ClientManager");
    if (!isManager) {
      throw new Error("Only admins and client managers can change the AP payment run schedule.");
    }
    const nextCfg = normalizeApPaymentRunConfig(apPaymentRunConfig);
    await patchTenantKeyInfoExtraSafe(
      supabase,
      cid,
      (extra) => {
        extra.apPaymentRunConfig = nextCfg;
      },
      { typedRunConfig: nextCfg, runConfigColReady: status.tenantKeyInfoRunConfigReady }
    );
    activeRunConfig = nextCfg;
    const reconSummary = await reconcileClientUnpaidExpensesTiming({
      supabase,
      clientId: cid,
      apPaymentRunConfig: nextCfg,
      stalePushDays,
      defaultDaysToPay,
      todayYmd,
      status,
      tki,
    });
    await finalizeApTimingMutation_(sbCtx, clientName, { syncTabs: ["Confirmed", "Outgoings", "OutgNotes"] });
    return {
      success: true,
      mode: "set_payment_run_config",
      apPaymentRunConfig: nextCfg,
      reconciledCount: reconSummary.updatedCount,
    };
  }

  const isReset = cleanMode === "reset" || cleanMode === "terms" || cleanMode === "scheduled_run" || cleanMode === "clear";
  const cleanOverrideYmd = isReset ? "" : normalizePaymentDateYmd(overridePaymentDate);
  if (!isReset && !cleanOverrideYmd) {
    throw new Error("Please select a valid expected payment date (YYYY-MM-DD).");
  }
  const cleanNote = isReset ? "" : sanitizeNote(overrideNote);

  let acctRow = await fetchAcctDirectCostById(supabase, cid, accountingDirectCostId, status);
  const jobExpRows = await fetchJobExpensesForTarget(
    supabase,
    cid,
    {
      accountingDirectCostId: acctRow?.id || accountingDirectCostId,
      expenseUuid,
      externalAppId: externalAppId || acctRow?.external_id || "",
    },
    status
  );
  const contrRows = await fetchContractorEntriesForTarget(
    supabase,
    cid,
    {
      accountingDirectCostId: acctRow?.id || accountingDirectCostId,
      contractorEntryId,
      externalAppId: externalAppId || acctRow?.external_id || "",
    },
    status
  );

  if (!acctRow) {
    const inferredAcctId =
      jobExpRows.find((e) => e?.accounting_direct_cost_id)?.accounting_direct_cost_id ||
      contrRows.find((c) => c?.accounting_direct_cost_id)?.accounting_direct_cost_id ||
      null;
    if (inferredAcctId) {
      acctRow = await fetchAcctDirectCostById(supabase, cid, inferredAcctId, status);
    }
  }

  if (!acctRow && jobExpRows.length === 0 && contrRows.length === 0) {
    throw new Error("Direct cost or expense entry was not found.");
  }

  const fallbackAcctOverrides = getFallbackDirectCostOverridesMap(tki);
  const fallbackContrOverrides = getFallbackContractorEntryOverridesMap(tki);
  const isCredit = isCreditNoteDirectCost(acctRow);

  let resolvedSummary = null;
  const touchedTabs = new Set();

  // 1. Update matching unassigned / parent accounting_direct_costs override
  if (acctRow?.id) {
    if (status.accountingDirectCostsTimingReady) {
      const { error: acctErr } = await supabase
        .from("accounting_direct_costs")
        .update({
          override_payment_date: cleanOverrideYmd,
          override_note: cleanNote,
          override_status: cleanOverrideYmd ? "active" : "",
          override_set_by: cleanOverrideYmd ? actor : "",
          override_set_at: cleanOverrideYmd ? nowIso : null,
        })
        .eq("client_id", cid)
        .eq("id", acctRow.id);
      if (acctErr) throw new Error(`Failed updating supplier bill payment date: ${acctErr.message}`);
    } else {
      await patchTenantKeyInfoExtraSafe(supabase, cid, (extra) => {
        const map =
          extra.directCostPaymentOverrides && typeof extra.directCostPaymentOverrides === "object"
            ? { ...extra.directCostPaymentOverrides }
            : {};
        if (cleanOverrideYmd) {
          map[acctRow.id] = {
            overridePaymentDate: cleanOverrideYmd,
            overrideNote: cleanNote,
            overrideStatus: "active",
            overrideSetBy: actor,
            overrideSetAt: nowIso,
          };
        } else {
          delete map[acctRow.id];
        }
        extra.directCostPaymentOverrides = map;
      });
    }
    const prevMeta = extractAccountingDirectCostOverrideMeta(acctRow, fallbackAcctOverrides);
    resolvedSummary = resolveExpensePaymentDates({
      status: acctRow.status || "Received",
      isCreditNote: isCredit,
      receivedDateYmd: acctRow.txn_date || "",
      acctDueDateYmd: acctRow.due_date || "",
      acctPaidDateYmd: acctRow.paid_date || "",
      defaultDaysToPay,
      apPaymentRunConfig: activeRunConfig,
      overridePaymentDateYmd: cleanOverrideYmd,
      overrideNote: cleanNote,
      overrideStatus: cleanOverrideYmd ? "active" : "",
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      hasAttachedSlot: jobExpRows.length > 0 || contrRows.length > 0,
      storedPaymentDateSource: prevMeta.overrideStatus ? "override" : "",
    });
  }

  // 2. Update matching unpaid pulse_job_expenses rows
  let updatedExpenses = 0;
  for (const exp of jobExpRows) {
    if (isSettledExpenseStatus(exp.status)) continue;
    const existingMeta = extractJobExpenseTimingMeta(exp);
    const resolved = resolveExpensePaymentDates({
      status: exp.status || "Received",
      isCreditNote: isCredit || Number(exp.amount || 0) < -0.005,
      receivedDateYmd: exp.received_date || acctRow?.txn_date || "",
      termsDueDateYmd: existingMeta.termsDueDate,
      termsDays: existingMeta.termsDaysToPay,
      acctDueDateYmd: acctRow?.due_date || "",
      acctPaidDateYmd: acctRow?.paid_date || "",
      defaultDaysToPay,
      apPaymentRunConfig: activeRunConfig,
      overridePaymentDateYmd: cleanOverrideYmd,
      overrideNote: cleanNote,
      overrideStatus: cleanOverrideYmd ? "active" : "",
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      existingDaysToPay: exp.days_to_pay,
      storedPaymentDateSource: existingMeta.paymentDateSource,
      hasAttachedSlot: true,
    });
    if (!resolvedSummary) resolvedSummary = resolved;

    const clearedForms = clearDaysToPayFormulasOnExpense(exp);
    const nextRawCells = Array.isArray(exp.raw_cells) ? [...exp.raw_cells] : [];
    if (nextRawCells.length > 0) {
      while (nextRawCells.length <= 4) nextRawCells.push("");
      nextRawCells[4] = resolved.effectiveDaysToPay;
    }

    const timingPatch = buildJobExpenseTimingPatch(
      {
        termsDueDate: resolved.termsDueDateYmd,
        termsDaysToPay: resolved.termsDaysToPay,
        overridePaymentDate: cleanOverrideYmd,
        overrideNote: cleanNote,
        overrideStatus: cleanOverrideYmd ? resolved.overrideStatus : "",
        overrideSetBy: cleanOverrideYmd ? actor : "",
        overrideSetAt: cleanOverrideYmd ? nowIso : null,
        paymentDateSource: resolved.paymentDateSource,
      },
      { typedReady: status.jobExpensesTimingReady, existingFieldNotes: exp.field_notes }
    );

    const { error: updErr } = await supabase
      .from("pulse_job_expenses")
      .update({
        days_to_pay: resolved.effectiveDaysToPay,
        ...(nextRawCells.length > 0 ? { raw_cells: nextRawCells } : {}),
        custom_formulas: clearedForms.custom_formulas,
        field_formulas: clearedForms.field_formulas,
        ...timingPatch,
      })
      .eq("client_id", cid)
      .eq("id", exp.id);
    if (updErr) throw new Error(`Failed updating job expense payment timing: ${updErr.message}`);
    updatedExpenses++;
    touchedTabs.add("Confirmed");
  }

  // 3. Update matching unpaid pulse_contractor_entries rows
  let updatedContractors = 0;
  const contrFallbackUpdates = Object.create(null);
  const touchedContrNotesByOutgId = new Map();
  for (const ce of contrRows) {
    if (isSettledExpenseStatus(ce.status)) continue;
    const existingMeta = extractContractorEntryTimingMeta(ce, fallbackContrOverrides);
    const resolved = resolveExpensePaymentDates({
      status: ce.status || "Received",
      isCreditNote: isCredit || Number(ce.amount || 0) < -0.005,
      receivedDateYmd: ce.received_date || acctRow?.txn_date || "",
      termsDueDateYmd: existingMeta.termsDueDate,
      acctDueDateYmd: acctRow?.due_date || "",
      acctPaidDateYmd: acctRow?.paid_date || "",
      defaultDaysToPay,
      apPaymentRunConfig: activeRunConfig,
      overridePaymentDateYmd: cleanOverrideYmd,
      overrideNote: cleanNote,
      overrideStatus: cleanOverrideYmd ? "active" : "",
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      existingPaymentDateYmd: ce.payment_date || "",
      storedPaymentDateSource: existingMeta.paymentDateSource,
      hasAttachedSlot: true,
    });
    if (!resolvedSummary) resolvedSummary = resolved;

    const sheetPayStr = resolved.effectivePaymentDateYmd
      ? toSheetDateFormat(resolved.effectivePaymentDateYmd) || resolved.effectivePaymentDateYmd
      : ce.payment_date || "";

    const metaObj = {
      termsDueDate: resolved.termsDueDateYmd,
      overridePaymentDate: cleanOverrideYmd,
      overrideNote: cleanNote,
      overrideStatus: cleanOverrideYmd ? resolved.overrideStatus : "",
      overrideSetBy: cleanOverrideYmd ? actor : "",
      overrideSetAt: cleanOverrideYmd ? nowIso : null,
      paymentDateSource: resolved.paymentDateSource,
    };

    const timingPatch = buildContractorEntryTimingPatch(metaObj, {
      typedReady: status.contractorEntriesTimingReady,
    });

    const { error: updErr } = await supabase
      .from("pulse_contractor_entries")
      .update({
        payment_date: sheetPayStr,
        raw_block: updateRawBlockPayDate(ce.raw_block, sheetPayStr),
        ...timingPatch,
      })
      .eq("client_id", cid)
      .eq("id", ce.id);
    if (updErr) throw new Error(`Failed updating contractor payment timing: ${updErr.message}`);

    if (!status.contractorEntriesTimingReady && !PROTOTYPE_KEYS.has(String(ce.id))) {
      contrFallbackUpdates[ce.id] = cleanOverrideYmd ? metaObj : null;
    }
    if (ce.outgoing_item_id && ce.period_ym) {
      if (!touchedContrNotesByOutgId.has(ce.outgoing_item_id)) {
        touchedContrNotesByOutgId.set(ce.outgoing_item_id, new Set());
      }
      touchedContrNotesByOutgId.get(ce.outgoing_item_id).add(String(ce.period_ym));
    }
    updatedContractors++;
    touchedTabs.add("OutgNotes");
  }
  for (const [outgId, ymsSet] of touchedContrNotesByOutgId.entries()) {
    await syncOutgoingItemNotesAndTotalsForMonths({
      supabase,
      clientId: cid,
      outgoingItemId: outgId,
      touchedMonths: [...ymsSet],
      updateAmounts: false,
    }).catch(() => {});
  }

  if (Object.keys(contrFallbackUpdates).length > 0) {
    await patchTenantKeyInfoExtraSafe(supabase, cid, (extra) => {
      const map =
        extra.contractorEntryTimingOverrides && typeof extra.contractorEntryTimingOverrides === "object"
          ? { ...extra.contractorEntryTimingOverrides }
          : {};
      for (const [k, v] of Object.entries(contrFallbackUpdates)) {
        if (PROTOTYPE_KEYS.has(k)) continue;
        if (v) map[k] = v;
        else delete map[k];
      }
      extra.contractorEntryTimingOverrides = map;
    });
  }

  await finalizeApTimingMutation_(sbCtx, clientName, {
    syncTabs: touchedTabs.size > 0 ? [...touchedTabs] : [],
  });

  return {
    success: true,
    mode: isReset ? "reset" : "override",
    updatedExpenses,
    updatedContractors,
    apPaymentRunConfig: activeRunConfig,
    timing: resolvedSummary,
  };
}

async function reconcileClientUnpaidExpensesTiming({
  supabase,
  clientId,
  apPaymentRunConfig,
  stalePushDays,
  defaultDaysToPay,
  todayYmd,
  status,
  tki,
}) {
  const baseCols =
    "id, accounting_direct_cost_id, received_date, days_to_pay, status, amount, raw_cells, field_notes, cell_notes";
  const selectCols = status.jobExpensesTimingReady
    ? `${baseCols}, terms_due_date, terms_days_to_pay, override_payment_date, override_note, override_status, override_set_by, override_set_at, payment_date_source`
    : baseCols;

  const [{ data: exps }, { data: acctDcs }] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_expenses")
        .select(selectCols)
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("accounting_direct_costs")
        .select("id, txn_date, due_date, paid_date")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ).catch(() => ({ data: [] })),
  ]);
  const acctDcById = new Map();
  for (const dc of acctDcs || []) {
    if (dc?.id) acctDcById.set(String(dc.id), dc);
  }

  const fallbackContrMap = getFallbackContractorEntryOverridesMap(tki);
  let updatedCount = 0;

  for (const exp of exps || []) {
    if (isSettledExpenseStatus(exp.status)) continue;
    const meta = extractJobExpenseTimingMeta(exp);
    if (meta.overrideStatus === "active" && meta.overridePaymentDate) continue;
    const acctDc = exp.accounting_direct_cost_id ? acctDcById.get(String(exp.accounting_direct_cost_id)) || null : null;
    const resolved = resolveExpensePaymentDates({
      status: exp.status || "Received",
      isCreditNote: Number(exp.amount || 0) < -0.005,
      receivedDateYmd: exp.received_date || acctDc?.txn_date || "",
      acctDueDateYmd: acctDc?.due_date || "",
      acctPaidDateYmd: acctDc?.paid_date || "",
      termsDueDateYmd: meta.termsDueDate,
      termsDays: meta.termsDaysToPay,
      defaultDaysToPay,
      apPaymentRunConfig,
      overridePaymentDateYmd: meta.overridePaymentDate,
      overrideNote: meta.overrideNote,
      overrideStatus: meta.overrideStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      existingDaysToPay: exp.days_to_pay,
      storedPaymentDateSource: meta.paymentDateSource,
      hasAttachedSlot: true,
    });
    if (Number(exp.days_to_pay) === resolved.effectiveDaysToPay && meta.paymentDateSource === resolved.paymentDateSource) {
      continue;
    }
    const nextRawCells = Array.isArray(exp.raw_cells) ? [...exp.raw_cells] : [];
    if (nextRawCells.length > 0) {
      while (nextRawCells.length <= 4) nextRawCells.push("");
      nextRawCells[4] = resolved.effectiveDaysToPay;
    }
    const clearedForms = clearDaysToPayFormulasOnExpense(exp);
    const patch = buildJobExpenseTimingPatch(
      {
        termsDueDate: resolved.termsDueDateYmd,
        termsDaysToPay: resolved.termsDaysToPay,
        overridePaymentDate: meta.overridePaymentDate,
        overrideNote: meta.overrideNote,
        overrideStatus: resolved.overrideStatus,
        overrideSetBy: meta.overrideSetBy,
        overrideSetAt: meta.overrideSetAt,
        paymentDateSource: resolved.paymentDateSource,
      },
      { typedReady: status.jobExpensesTimingReady, existingFieldNotes: exp.field_notes }
    );
    const { error } = await supabase
      .from("pulse_job_expenses")
      .update({
        days_to_pay: resolved.effectiveDaysToPay,
        ...(nextRawCells.length > 0 ? { raw_cells: nextRawCells } : {}),
        custom_formulas: clearedForms.custom_formulas,
        field_formulas: clearedForms.field_formulas,
        ...(clearedForms.semantic_formulas ? { semantic_formulas: clearedForms.semantic_formulas } : {}),
        ...patch,
      })
      .eq("client_id", clientId)
      .eq("id", exp.id);
    if (!error) updatedCount++;
  }

  // Also reconcile open contractor entries when not manually overridden
  const ceBase = "id, outgoing_item_id, period_ym, received_date, payment_date, status, amount, raw_block";
  const ceCols = status.contractorEntriesTimingReady
    ? `${ceBase}, terms_due_date, override_payment_date, override_note, override_status, override_set_by, override_set_at, payment_date_source`
    : ceBase;
  const { data: ces } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_contractor_entries")
      .select(ceCols)
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, to)
  );
  const touchedReconNotesByOutgId = new Map();
  for (const ce of ces || []) {
    if (isSettledExpenseStatus(ce.status)) continue;
    const meta = extractContractorEntryTimingMeta(ce, fallbackContrMap);
    if (meta.overrideStatus === "active" && meta.overridePaymentDate) continue;
    if (!ce.received_date && !ce.payment_date) continue;
    const resolved = resolveExpensePaymentDates({
      status: ce.status || "Received",
      isCreditNote: Number(ce.amount || 0) < -0.005,
      receivedDateYmd: ce.received_date || "",
      termsDueDateYmd: meta.termsDueDate,
      defaultDaysToPay,
      apPaymentRunConfig,
      overridePaymentDateYmd: meta.overridePaymentDate,
      overrideNote: meta.overrideNote,
      overrideStatus: meta.overrideStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      existingPaymentDateYmd: ce.payment_date || "",
      storedPaymentDateSource: meta.paymentDateSource,
      hasAttachedSlot: true,
    });
    const nextPayStr = resolved.effectivePaymentDateYmd
      ? toSheetDateFormat(resolved.effectivePaymentDateYmd) || resolved.effectivePaymentDateYmd
      : ce.payment_date || "";
    if (!nextPayStr || (nextPayStr === ce.payment_date && meta.paymentDateSource === resolved.paymentDateSource)) {
      continue;
    }
    const patch = buildContractorEntryTimingPatch(
      {
        termsDueDate: resolved.termsDueDateYmd,
        overridePaymentDate: meta.overridePaymentDate,
        overrideNote: meta.overrideNote,
        overrideStatus: resolved.overrideStatus,
        overrideSetBy: meta.overrideSetBy,
        overrideSetAt: meta.overrideSetAt,
        paymentDateSource: resolved.paymentDateSource,
      },
      { typedReady: status.contractorEntriesTimingReady }
    );
    const { error } = await supabase
      .from("pulse_contractor_entries")
      .update({
        payment_date: nextPayStr,
        raw_block: updateRawBlockPayDate(ce.raw_block, nextPayStr),
        ...patch,
      })
      .eq("client_id", clientId)
      .eq("id", ce.id);
    if (!error) {
      updatedCount++;
      if (ce.outgoing_item_id && ce.period_ym) {
        if (!touchedReconNotesByOutgId.has(ce.outgoing_item_id)) {
          touchedReconNotesByOutgId.set(ce.outgoing_item_id, new Set());
        }
        touchedReconNotesByOutgId.get(ce.outgoing_item_id).add(String(ce.period_ym));
      }
    }
  }
  for (const [outgId, ymsSet] of touchedReconNotesByOutgId.entries()) {
    await syncOutgoingItemNotesAndTotalsForMonths({
      supabase,
      clientId,
      outgoingItemId: outgId,
      touchedMonths: [...ymsSet],
      updateAmounts: false,
    }).catch(() => {});
  }

  return { updatedCount };
}

/**
 * Reconciles open unpaid job expenses and contractor entries against the
 * tenant's current `ap_payment_run_config` without clobbering active manual
 * payment-date overrides. Triggers pure-relational recalculation and
 * outbound Sheet Bridge sync only when at least one row changes.
 *
 * @param {{ clientId: string, clientName?: string, supabase?: any }} params
 */
export async function reconcileClientUnpaidExpensesEffectiveDates({
  clientId,
  clientName = "",
  supabase = null,
}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !clientId) {
    return { updatedCount: 0, apPaymentRunConfig: normalizeApPaymentRunConfig(null) };
  }
  const [status, tki] = await Promise.all([
    checkApPhase1SchemaStatus({ supabase: sb }),
    loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null),
  ]);
  const apPaymentRunConfig = extractApPaymentRunConfig(tki);
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.expenses?.stalePushDays ??
      tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );
  const todayYmd = getTodayLocalIsoDate();
  const rawDefaultDays = Number(tki?.automation_config?.expenses?.defaultDaysToPay);
  const defaultDaysToPay = Number.isFinite(rawDefaultDays) && rawDefaultDays >= 0 ? Math.min(365, Math.round(rawDefaultDays)) : 30;
  const recon = await reconcileClientUnpaidExpensesTiming({
    supabase: sb,
    clientId,
    apPaymentRunConfig,
    stalePushDays,
    defaultDaysToPay,
    todayYmd,
    status,
    tki,
  });
  if (recon.updatedCount > 0) {
    const sbCtx = await resolveSupabaseSheetContext({
      ...(clientId ? { clientId: String(clientId).trim() } : {}),
      spreadsheetId: unwrapSheetId(clientId || "") || undefined,
      clientName,
    }).catch(() => null);
    if (sbCtx?.clientId) {
      await finalizeApTimingMutation_(sbCtx, clientName, {
        syncTabs: ["Confirmed", "Outgoings", "OutgNotes"],
      });
    }
  }
  return {
    updatedCount: recon.updatedCount,
    apPaymentRunConfig,
  };
}

async function finalizeApTimingMutation_(sbCtx, clientName, { syncTabs = [] } = {}) {
  const cid = sbCtx.clientId;
  const bridgeName = sbCtx.clientName || clientName;
  await markClientRelationalInputsDirty(cid);
  try {
    await recalculateClientPureRelational({
      clientId: cid,
      clientName: bridgeName,
      persist: true,
      dirtyDomains: ["confirmed", "outgoings", "cash"],
    });
  } finally {
    invalidateClientRelationalMasterCache(bridgeName);
    await invalidatePmaClientCache(
      sbCtx.clientSheetId,
      sbCtx.masterSheetId,
      ["jobs", "outgoings", "cash", "views", "directcosts"]
    ).catch(() => {});
  }
  if (syncTabs.length > 0 && sbCtx.clientSheetId && sbCtx.sheetBridgeMode === "live" && bridgeName) {
    try {
      scheduleOutboundSheetBridgeSync(bridgeName, syncTabs);
    } catch {
      // Non-fatal best-effort outbound bridge scheduling
    }
  }
}
