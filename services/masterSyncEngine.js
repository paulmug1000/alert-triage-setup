/**
 * ============================================================================
 * PULSE MASTER SYNC ENGINE (services/masterSyncEngine.js)
 * ============================================================================
 * Pure-native Node/Supabase Master Sync Engine (Phase 7E-5: GAS VM retired).
 *
 * Orchestrates 100% verbatim native accounting, CRM, outgoings, invoice,
 * expense, comparison, and scheduled sync workflows across all tenants with
 * zero dependency on compiledMasterGas.js or gasEnvironment.js.
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { mapWithConcurrency } from "../utils/helpers.js";
import { patchSyncScheduleFlagsAtomically } from "./automators/sequenceLockService.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { getGlobalExecutionControls } from "./globalExecutionControlsService.js";
import {
  resolveSupabaseSheetContext,
  getLastClientEditTimestamp,
  isVirtualSupabaseSheetId,
  flushPendingClientRecomputes,
  invalidateMasterEngineCache,
  yieldIfInteractiveTrafficActive_,
} from "./masterEngineService.js";
import { getIntegrationTokens } from "./vaultService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { invalidateClientActivityCache } from "./activityService.js";
import {
  evaluateScheduledCrmPreflight,
  captureCrmPreflightBaseline,
} from "./crmPreflightService.js";
import {
  evaluateScheduledAccountingPreflight,
  captureAccountingPreflightBaseline,
} from "./accountingPreflightService.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import {
  loadTenantConnectorConfig,
  patchTenantConnectorConfig,
  loadEstateConnectorConfigsMap,
} from "./stage6SchemaStatus.js";
import {
  CLIENT_PROBE_TABLES_BY_KIND,
  getFreshnessTablesForDomains,
  fetchLatestRelationalUpdatedAtMs,
  fetchLatestRelationalUpdatedAtByTable,
} from "./relationalDomainTables.js";
import {
  pullNativeAccountingInvoices,
  pullNativeAccountingDirectCosts,
  pullNativeProfitAndLoss,
  refreshNativeChartOfAccountsDirect,
  runNativeRevenueComparisonDirect,
} from "./nativeAccountingPullService.js";
import { pullNativeBalanceSheetSnapshots } from "./accountingBalanceSheetPullService.js";
import { pullNativeCrmDeals } from "./nativeCrmPullService.js";
import { parseBtbConversationsCell, DEFAULT_BTB_CONVERSATIONS_CELL } from "../utils/btbTasksHelpers.js";
import {
  pushOutgoingsToClientSheetDirect,
  pullOutgoingsNotesDirect,
  syncExpenseTransactionBreakdownDirect,
  pushOutgoingsAndExpenseBreakdownDirect,
} from "./nativeOutgoingsSyncService.js";
import {
  pushMatchedInvoicesToConfirmedDirect,
  processPartPaidInvoicesDirect,
  updateStaleUnsentInvoicesDirect,
  updateOverdueInvoicesInConfirmedDirect,
  runRetainerInvoiceFixDirect,
  runManualInvoiceGapScanDirect,
  runNativeInvoiceSequenceDirect,
  computeUpdatedRollingLog_,
} from "./nativeInvoiceAutomatorService.js";
import {
  parseSequenceLockTimestampMs,
  readSequenceLocksFromFlags,
  SEQUENCE_LOCK_DISPATCH_LEASE_MS,
} from "./automators/sequenceLockService.js";
import {
  pushMatchedDirectCostsDirect,
  runManualExpenseGapScanDirect,
  runNativeExpenseSequenceDirect,
} from "./nativeExpenseAutomatorService.js";
import { runNativeCrmSequenceDirect } from "./nativeCrmAutomatorService.js";
import {
  insertExecutionLogEntry,
  insertAutomationLogEntries,
} from "./nativeSyncOrchestratorService.js";

/**
 * Returns true if a client is currently in setup/onboarding mode and NOT yet marked live for Pulse/automations.
 */
export function isClientRecordInSetupMode(clientRow, setupStateRow) {
  if (clientRow?.metadata?.setupMode === true) return true;
  if (clientRow?.metadata?.pulseLive === true || clientRow?.metadata?.setupMode === false) return false;
  const setupStatus = String(setupStateRow?.setup_status || "").trim().toUpperCase();
  return setupStatus === "IN_PROGRESS";
}

/**
 * Mirrors updated automation frequencies (Invoices/CRM/Expenses) to Supabase `sync_schedules`.
 * Only updates fields explicitly defined in the payload.
 */
export async function mirrorAutomationFrequenciesToSyncSchedules(clientName, { invoices = undefined, crm = undefined, expenses = undefined } = {}) {
  if (!clientName) return;
  const sb = getSupabaseAdmin();
  if (!sb) return;
  const patch = { updated_at: new Date().toISOString() };
  if (invoices !== undefined) patch.inv_freq = String(invoices ?? "").trim();
  if (crm !== undefined) patch.crm_freq = String(crm ?? "").trim();
  if (expenses !== undefined) patch.exp_freq = String(expenses ?? "").trim();
  if (Object.keys(patch).length <= 1) return;
  const { error } = await sb.from("sync_schedules").update(patch).eq("client_name", clientName);
  if (error) {
    throw new Error(`Failed to mirror automation frequencies to sync_schedules for ${clientName}: ${error.message}`);
  }
}

async function resolveActiveAccountingSession_(ctx) {
  for (const tool of ["xero", "quickbooks", "freeagent", "sage"]) {
    const rec = await getIntegrationTokens({
      clientKey: ctx.clientName,
      masterSheetId: ctx.masterSheetId,
      tool,
    });
    if (rec && rec.tokens?.accessToken) {
      return { tool, record: rec };
    }
  }
  return null;
}

async function recordNativeExecutionLogSafe_(ctx, { fnName, triggerSource, startMs, summary, status = "Completed" }) {
  if (!ctx?.clientId || ctx.syncOrchestratorMode !== "native") return;
  try {
    const nowIso = new Date().toISOString();
    const durationText = `${((Date.now() - startMs) / 1000).toFixed(2)}s`;
    await insertExecutionLogEntry(ctx, {
      timestampDisplay: nowIso,
      executedAt: nowIso,
      functionName: fnName,
      triggerSource,
      durationText,
      status,
      summary,
      transcript: `[${nowIso.slice(11, 23)}] [INFO] ${summary}`,
    });
  } catch (err) {
    console.warn(`[Phase7E ExecLog] Warning (${ctx.clientName}):`, err?.message);
  }
}

async function summarizeComparisonsDirect_(ctx) {
  if (String(ctx?.comparisonExecMode || "").toLowerCase() === "relational") {
    const [invMeta, dirMeta, crmMeta] = await Promise.all([
      loadRelationalDiscrepancies(ctx, { domain: "inv", side: "meta" }).catch(() => null),
      loadRelationalDiscrepancies(ctx, { domain: "dir", side: "meta" }).catch(() => null),
      loadRelationalDiscrepancies(ctx, { domain: "crm", crmMode: "Pipeline", side: "meta" }).catch(() => null),
    ]);
    const invSnap = invMeta?.meta?.app_snapshot || {};
    const dirSnap = dirMeta?.meta?.app_snapshot || {};
    const crmSnap = crmMeta?.meta?.app_snapshot || {};
    const crmDashDiscrepancyCount = Number(crmSnap.crmDashDiscrepancyCount || 0);
    const crmAppDiscrepancyCount = Number(crmSnap.crmAppDiscrepancyCount || 0);
    return {
      success: true,
      clientName: ctx.clientName,
      confirmedInvoicesScanned: Number(invSnap.confirmedInvoicesScanned || 0),
      confirmedDirectCostsScanned: Number(dirSnap.confirmedDirectCostsScanned || 0),
      invDiscrepancyCount: Number(invSnap.invDiscrepancyCount || 0),
      dirDiscrepancyCount: Number(dirSnap.dirDiscrepancyCount || 0),
      crmDiscrepancyCount: crmDashDiscrepancyCount + crmAppDiscrepancyCount,
      crmDashDiscrepancyCount,
      crmAppDiscrepancyCount,
    };
  }
  const { loadPersistedOrEvaluateMasterComparisonTab, summarizeMasterComparisonsFromGrids } = await import(
    "./nativeMasterComparisonService.js"
  );
  const [invDash, dirDash, invComp, dirComp, crmComp] = await Promise.all([
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "InvDashList").catch(() => []),
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "DirDashList").catch(() => []),
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "InvComp").catch(() => []),
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "DirComp").catch(() => []),
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "CRMComp").catch(() => []),
  ]);
  return summarizeMasterComparisonsFromGrids(
    { InvDashList: invDash, DirDashList: dirDash, InvComp: invComp, DirComp: dirComp, CRMComp: crmComp },
    ctx.clientName
  );
}

const _lastComparisonRecomputeMap = new Map();
const _inFlightComparisonMap = new Map();

export function markMasterComparisonsFresh(clientName) {
  if (!clientName) return;
  _lastComparisonRecomputeMap.set(String(clientName).trim().toLowerCase(), Date.now());
}

/**
 * Ensures `ConfCalcs`, `PipeCalcs`, `InvComp`, `DirComp`, `CRMComp`, and `PLComp` in Supabase
 * are freshly recomputed against the live Client Sheet (`Confirmed`, `Pipeline`, `Outgoings`)
 * if the client is on `master_mode === 'supabase'` and hasn't been recomputed within `maxAgeMs`.
 */
export async function ensureFreshMasterComparisons(
  sheets,
  { clientName = "", spreadsheetId = "", maxAgeMs = 15000 } = {}
) {
  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId });
  if (!ctx || ctx.masterMode !== "supabase") return null;
  if (!sheets && ctx.masterMode !== "supabase") return null;

  const key = String(ctx.clientName || "").trim().toLowerCase();
  const lastAt = _lastComparisonRecomputeMap.get(key) || 0;
  const lastClientEditAt = getLastClientEditTimestamp(key);
  if (maxAgeMs > 0 && lastAt > lastClientEditAt && Date.now() - lastAt < maxAgeMs) {
    return null;
  }

  // In cold serverless Lambdas RAM map is empty; check persisted DB timestamps before full recompute
  if (maxAgeMs > 0 && ctx.masterComputeMode === "native" && ctx.clientId) {
    try {
      const supabase = getSupabaseAdmin();
      if (supabase) {
        const latestRelUpdatedMs_ = () =>
          fetchLatestRelationalUpdatedAtMs(
            supabase,
            ctx.clientId,
            getFreshnessTablesForDomains(["inv", "dir", "crm", "pl", "time"])
          );
        const [discMetaRes, tkiRes, reconPeriodMaxRes, relMaxRes] = await Promise.all([
          fetchAllPagedRows((from, to) =>
            supabase
              .from("pulse_discrepancies")
              .select("domain, computed_at")
              .eq("client_id", ctx.clientId)
              .eq("side", "meta")
              .order("id", { ascending: true })
              .range(from, to)
          ),
          supabase
            .from("tenant_key_info")
            .select("updated_at")
            .eq("client_id", ctx.clientId)
            .maybeSingle(),
          supabase
            .from("bank_recon_periods")
            .select("updated_at")
            .eq("client_id", ctx.clientId)
            .order("updated_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
          latestRelUpdatedMs_(),
        ]);

        let dbMaxUpdatedMs = tkiRes?.data?.updated_at
          ? (Date.parse(tkiRes.data.updated_at) || 0)
          : 0;
        if (reconPeriodMaxRes?.data?.updated_at) {
          const t = Date.parse(reconPeriodMaxRes.data.updated_at) || 0;
          if (t > dbMaxUpdatedMs) dbMaxUpdatedMs = t;
        }
        const relMaxMs = Number(relMaxRes) || 0;
        if (relMaxMs > dbMaxUpdatedMs) dbMaxUpdatedMs = relMaxMs;
        const effectiveLastEditMs = Math.max(lastClientEditAt, dbMaxUpdatedMs);

        const discRows = discMetaRes?.data || [];
        const discDomainSet = new Set(discRows.map((r) => r.domain).filter(Boolean));
        const timestamps = [];
        let hasAllRequired =
          !discMetaRes?.error &&
          ["inv", "dir", "crm"].every((d) => discDomainSet.has(d));
        if (hasAllRequired) {
          for (const r of discRows) {
            const ms = r.computed_at ? Date.parse(r.computed_at) : 0;
            if (ms > 0) timestamps.push(ms); else hasAllRequired = false;
          }
        }

        const oldestCompMs = timestamps.length > 0 ? Math.min(...timestamps) : 0;
        const todayUtcPrefix = new Date().toISOString().slice(0, 10);
        if (
          hasAllRequired &&
          oldestCompMs > 0 &&
          oldestCompMs >= effectiveLastEditMs &&
          new Date(oldestCompMs).toISOString().slice(0, 10) === todayUtcPrefix
        ) {
          markMasterComparisonsFresh(ctx.clientName);
          return null;
        }
      }
    } catch (freshErr) {
      console.warn(`[ensureFreshMasterComparisons] DB freshness check warning (${ctx.clientName}):`, freshErr?.message);
    }
  }

  if (_inFlightComparisonMap.has(key)) {
    return _inFlightComparisonMap.get(key);
  }

  const p = (async () => {
    try {
      const res = await recomputeClientComparisonsInSupabase(sheets, ctx.clientName);
      _lastComparisonRecomputeMap.set(key, Date.now());
      return res;
    } catch (err) {
      console.warn(`[ensureFreshMasterComparisons] Warning for ${ctx.clientName}:`, err.message);
      return null;
    } finally {
      _inFlightComparisonMap.delete(key);
    }
  })();

  _inFlightComparisonMap.set(key, p);
  return p;
}

/**
 * Recomputes all Master comparison datasets (`InvAppList`, `InvDashList`, `InvComp`,
 * `JnlAppList`, `DirDashList`, `DirComp`, `CRMList`, `CRMComp`, `KeyInfo`, `PLComp`, `DataChgAlert`)
 * in Supabase using the native comparison service against the latest live Client data.
 */
export async function recomputeClientComparisonsInSupabase(sheets, clientName = "APPTEST") {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  await flushPendingClientRecomputes(sheets, ctx.clientName).catch(() => { });

  const { computeAndPersistNativeMasterComparisons } = await import("./nativeMasterComparisonService.js");
  const natRes = await computeAndPersistNativeMasterComparisons(ctx, { source: "db" });
  markMasterComparisonsFresh(ctx.clientName);
  return natRes.summary;
}

/**
 * Recomputes `CRMList` and `CRMComp` in Supabase for the requested mode ("Pipeline" or "Confirmed")
 * using the native comparison service against the latest live Client `ConfCalcs` / `PipeCalcs`.
 */
export async function recomputeCrmComparisonInSupabase(sheets, clientName, requestedMode = null) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) return { success: false };

  await flushPendingClientRecomputes(sheets, ctx.clientName).catch(() => { });

  const { computeAndPersistNativeMasterComparisons } = await import("./nativeMasterComparisonService.js");
  const natRes = await computeAndPersistNativeMasterComparisons(ctx, {
    requestedCrmMode: requestedMode || null,
    source: "db",
    domains: ["crm"],
  });
  markMasterComparisonsFresh(ctx.clientName);
  return {
    success: true,
    mode: natRes.crmMode,
    crmDealsCount: natRes.crmDealsCount,
    sheetJobsCount: natRes.sheetJobsCount,
    dashDiscrCount: natRes.summary.crmDashDiscrepancyCount,
    appDiscrCount: natRes.summary.crmAppDiscrepancyCount,
  };
}

/**
 * 1A. Verbatim native `processPartPaidInvoices`
 */
export async function processPartPaidInvoicesNative(sheets, ctxOrName) {
  const ctx =
    typeof ctxOrName === "string"
      ? await resolveSupabaseSheetContext({ clientName: ctxOrName })
      : ctxOrName;
  if (!ctx) return { count: 0 };

  const startMs = Date.now();
  const res = await processPartPaidInvoicesDirect(ctx, { sheets });
  await recordNativeExecutionLogSafe_(ctx, {
    fnName: "processPartPaidInvoices",
    triggerSource: "Manual (PMA)",
    startMs,
    summary: `Part-paid invoices: ${res?.count || 0} update(s)`,
  });
  return res || { count: 0 };
}

/**
 * 1B. Verbatim native `PushInvDetailsToConfirmed`
 */
export async function pushMatchedInvoicesToConfirmedNative(sheets, ctxOrName) {
  const ctx =
    typeof ctxOrName === "string"
      ? await resolveSupabaseSheetContext({ clientName: ctxOrName })
      : ctxOrName;
  if (!ctx) return { updatedCount: 0 };

  const startMs = Date.now();
  const res = await pushMatchedInvoicesToConfirmedDirect(ctx, { sheets });
  await recordNativeExecutionLogSafe_(ctx, {
    fnName: "PushInvDetailsToConfirmed",
    triggerSource: "Manual (PMA)",
    startMs,
    summary: `Pushed ${res?.count || res?.updatedCount || 0} invoice(s)`,
  });
  return res || { updatedCount: 0 };
}

/**
 * 1C. Verbatim native `updateStaleUnsentInvoices`
 */
export async function updateStaleUnsentInvoicesNative(sheets, ctxOrName) {
  const ctx =
    typeof ctxOrName === "string"
      ? await resolveSupabaseSheetContext({ clientName: ctxOrName })
      : ctxOrName;
  if (!ctx) return { count: 0 };

  const startMs = Date.now();
  const res = await updateStaleUnsentInvoicesDirect(ctx, { sheets });
  await recordNativeExecutionLogSafe_(ctx, {
    fnName: "updateStaleUnsentInvoices",
    triggerSource: "Manual (PMA)",
    startMs,
    summary: `Updated ${res?.count || 0} stale invoice(s)`,
  });
  return res || { count: 0 };
}

/**
 * 1D. Verbatim native `updateOverdueInvoicesInConfirmed`
 */
export async function updateOverdueInvoicesInConfirmedNative(sheets, ctxOrName) {
  const ctx =
    typeof ctxOrName === "string"
      ? await resolveSupabaseSheetContext({ clientName: ctxOrName })
      : ctxOrName;
  if (!ctx) return { count: 0 };

  const startMs = Date.now();
  const res = await updateOverdueInvoicesInConfirmedDirect(ctx, { sheets });
  await recordNativeExecutionLogSafe_(ctx, {
    fnName: "updateOverdueInvoicesInConfirmed",
    triggerSource: "Manual (PMA)",
    startMs,
    summary: `Updated ${res?.count || 0} overdue invoice(s)`,
  });
  return res || { count: 0 };
}

/**
 * 2A. Verbatim native `PushExpDetails`
 */
export async function pushMatchedDirectCostsNative(sheets, ctxOrName) {
  const ctx =
    typeof ctxOrName === "string"
      ? await resolveSupabaseSheetContext({ clientName: ctxOrName })
      : ctxOrName;
  if (!ctx) return { updatedCount: 0 };

  const startMs = Date.now();
  const res = await pushMatchedDirectCostsDirect(ctx, { sheets });
  await recordNativeExecutionLogSafe_(ctx, {
    fnName: "PushExpDetails",
    triggerSource: "Manual (PMA)",
    startMs,
    summary: `Pushed ${res?.count || res?.updatedCount || 0} direct cost(s)`,
  });
  return res || { updatedCount: 0 };
}

/**
 * 2B. Verbatim native `refreshAccountingToolChartOfAccounts`
 */
export async function refreshNativeChartOfAccounts(sheets, clientName) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const res = await refreshNativeChartOfAccountsDirect(ctx, { persistToDb: true });
  const categories = res?.categories || [];

  if (categories.length > 0) {
    if (ctx.clientMode === "supabase") {
      // Pure-relational Chart of Accounts already persisted to relational tables via refreshNativeChartOfAccountsDirect.
    } else if (sheets && ctx.clientSheetId) {
      try {
        const colValues = Array.from({ length: Math.max(categories.length, 200) }, (_, idx) => [
          categories[idx] || "",
        ]);
        await sheets.spreadsheets.values.update({
          spreadsheetId: ctx.clientSheetId,
          range: `KeyInfo!AW2:AW${colValues.length + 1}`,
          valueInputOption: "RAW",
          requestBody: { values: colValues },
          _bypassSupabaseVirtualSheet: true,
        });
      } catch (_) { }
    }
  }

  return res || { success: true, categories };
}

/**
 * 2C. Verbatim native `PullPLBasedOn`
 */
export async function pullLivePLToSupabaseNative(_sheets, clientName) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const res = await pullNativeProfitAndLoss(ctx, { persistToDb: true });
  if (res && res.success === false) {
    return {
      success: false,
      error: res.lastError || "Failed to pull live P&L",
    };
  }
  const plGrid = res?.nextGrid || [];

  invalidateMasterEngineCache(ctx.clientName, "master", ["PLComp"]);

  await pullNativeBalanceSheetSnapshots(ctx, { persistToDb: true, force: false }).catch((bsErr) =>
    console.warn("[CrossCheck BS Sync] pullLivePLToSupabaseNative:", bsErr?.message || bsErr)
  );

  const categories = plGrid
    .slice(1)
    .map((r) => String(r?.[0] || "").trim())
    .filter(Boolean);
  const months = (plGrid[0] || [])
    .slice(1)
    .map((m) => String(m || "").trim())
    .filter(Boolean);

  return {
    success: true,
    categories,
    months,
  };
}

/**
 * 2D. Verbatim native `pushOutgoingsToClientSheet` / `pushOutgoingsWithPLAddsToClientSheet`
 */
export async function pushOutgoingsToClientSheetNative(
  sheets,
  clientName,
  { includeUnreconciled = false, selectedCheckboxes = null } = {}
) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const fnName = includeUnreconciled ? "pushOutgoingsWithPLAddsToClientSheet" : "pushOutgoingsToClientSheet";
  const startMs = Date.now();
  const res = await pushOutgoingsToClientSheetDirect(ctx, { sheets, includeUnreconciled, selectedCheckboxes });
  const ok = res?.success !== false;
  await recordNativeExecutionLogSafe_(ctx, {
    fnName,
    triggerSource: "Manual (PMA)",
    startMs,
    status: ok ? "Completed" : "Failed",
    summary: ok
      ? res?.message || "Pushed Outgoings to Client Sheet"
      : res?.error || res?.message || "Push Outgoings aborted",
  });
  await invalidateClientActivityCache(ctx.clientName);
  return res || { success: true };
}

/**
 * 2E. Verbatim native `syncExpenseTransactionBreakdownToClientSheet_`
 */
export async function syncExpenseBreakdownToClientSheetNative(sheets, clientName, { targetMonthKey = "" } = {}) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const startMs = Date.now();
  const res = await syncExpenseTransactionBreakdownDirect(ctx, { sheets, targetMonthKey });
  const ok = res?.success !== false;
  await recordNativeExecutionLogSafe_(ctx, {
    fnName: "syncExpenseTransactionBreakdownToClientSheet_",
    triggerSource: "Manual (PMA)",
    startMs,
    status: ok ? "Completed" : "Failed",
    summary: ok
      ? res?.message || "Synced expense breakdown to Client Sheet"
      : res?.error || res?.message || "Expense breakdown sync aborted",
  });
  await invalidateClientActivityCache(ctx.clientName).catch(() => { });
  return res || { success: true };
}

/**
 * Runs pushOutgoingsToClientSheet and syncExpenseTransactionBreakdownToClientSheet_
 * in a single combined native pass.
 */
export async function pushOutgoingsAndExpenseBreakdownNative(
  sheets,
  clientName,
  { includeUnreconciled = false, selectedCheckboxes = null } = {}
) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const fnName = includeUnreconciled ? "pushOutgoingsWithPLAddsToClientSheet" : "pushOutgoingsToClientSheet";
  const startMs = Date.now();
  const { pushRes, breakdownRes } = await pushOutgoingsAndExpenseBreakdownDirect(ctx, {
    sheets,
    includeUnreconciled,
    selectedCheckboxes,
  });
  const ok = pushRes?.success !== false && breakdownRes?.success !== false;
  const errSummary = !ok
    ? [
        pushRes?.success === false ? pushRes?.error || "Push Outgoings aborted" : null,
        breakdownRes?.success === false ? breakdownRes?.error || "Expense breakdown sync aborted" : null,
      ]
        .filter(Boolean)
        .join("; ")
    : "";
  await recordNativeExecutionLogSafe_(ctx, {
    fnName: `${fnName} + syncExpenseBreakdown`,
    triggerSource: "Manual (PMA)",
    startMs,
    status: ok ? "Completed" : "Failed",
    summary: ok ? pushRes?.message || "Pushed Outgoings & synced expense breakdown to Client Sheet" : errSummary,
  });
  await invalidateClientActivityCache(ctx.clientName);
  return { success: true, pushRes, breakdownRes };
}

const BTB_CONVERSATION_TARGET_SECTIONS = [
  "proposal sent",
  "requested proposal",
  "in active dialogue",
  "active dialogue",
  "interest expressed",
];

const BTB_KNOWN_NON_TARGET_SECTIONS = [
  "delivered",
  "in delivery",
  "won",
  "lost",
  "on hold",
  "backlog",
  "current pipeline",
  "speculative",
  "step backs",
  "stepbacks",
  "step back",
  "parked",
  "paused",
  "cold",
  "dormant",
  "archived",
  "archive",
  "closed",
  "dead",
  "declined",
  "inactive",
  "not proceeding",
  "unqualified",
  "future",
  "long term",
  "watchlist",
];

// Main pipeline table columns (Cols A & C–P); deliberately excludes side summary cols >= 16 (e.g. R45 cols 18..22).
const BTB_DESCRIPTIVE_DEAL_COL_INDICES = [0, 2, 3, 4, 5, 6, 7, 8, 9, 12, 15];
const BTB_ALL_MAIN_TABLE_OTHER_COL_INDICES = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

function normalizeBtbSectionLabel_(val) {
  return String(val ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function matchesBtbSectionPhrase_(normalizedLabel, phrase) {
  if (!normalizedLabel || !phrase) return false;
  return ` ${normalizedLabel} `.includes(` ${phrase} `);
}

function hasAnyNonEmptyCellAt_(row, indices) {
  for (const idx of indices) {
    if (String(row[idx] ?? "").trim() !== "") return true;
  }
  return false;
}

/**
 * Extracts Beyond the Blueprint active conversation rows from a CRMExcelCopy grid.
 * Only includes entries inside:
 *  - Proposal sent (e.g. "PROPOSAL SENT/SUBJECT TO FINAL AGREEMENT")
 *  - Requested Proposal
 *  - In Active Dialogue (including "ACTIVE DIALOGUE")
 *  - Interest Expressed
 * Any known non-target section heading or any blank-row-preceded heading with
 * empty main-table deal columns (Cols A, C–P) ends the active target section.
 */
export function extractBeyondTheBlueprintConversationsFromGrid(grid) {
  if (!Array.isArray(grid) || grid.length === 0) return { count: 0, items: [] };

  // Locate table header row ("Client" in Col B + at least one adjacent header col), default row 3 (idx 2)
  let headerIdx = 2;
  const maxHeaderScan = Math.min(grid.length, 10);
  for (let i = 0; i < maxHeaderScan; i++) {
    const row = grid[i] || [];
    if (
      normalizeBtbSectionLabel_(row[1]) === "client" &&
      hasAnyNonEmptyCellAt_(row, [2, 3, 4, 5, 6])
    ) {
      headerIdx = i;
      break;
    }
  }

  let inTarget = false;
  let currentSection = "";
  let afterBlankRow = true;
  const items = [];

  for (let r = headerIdx + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const clientVal = String(row[1] ?? "").trim(); // Col B (index 1)
    const hasDealMetadata = hasAnyNonEmptyCellAt_(row, BTB_ALL_MAIN_TABLE_OTHER_COL_INDICES);

    if (!clientVal) {
      if (!hasDealMetadata) {
        afterBlankRow = true;
      }
      continue;
    }

    const label = normalizeBtbSectionLabel_(clientVal);
    const hasDescriptiveDealCols = hasAnyNonEmptyCellAt_(row, BTB_DESCRIPTIVE_DEAL_COL_INDICES);

    const matchedTarget =
      !hasDescriptiveDealCols &&
      BTB_CONVERSATION_TARGET_SECTIONS.some((s) => matchesBtbSectionPhrase_(label, s));

    if (matchedTarget) {
      inTarget = true;
      currentSection = clientVal;
      afterBlankRow = false;
      continue;
    }

    const matchedKnownNonTarget =
      !hasDescriptiveDealCols &&
      BTB_KNOWN_NON_TARGET_SECTIONS.some((s) => matchesBtbSectionPhrase_(label, s));

    const isUnknownSectionHeaderAfterBlank = afterBlankRow && !hasDealMetadata;

    if (matchedKnownNonTarget || isUnknownSectionHeaderAfterBlank) {
      inTarget = false;
      currentSection = "";
      afterBlankRow = false;
      continue;
    }

    afterBlankRow = false;

    if (inTarget) {
      const dealName = String(row[2] ?? row[3] ?? "").trim();
      items.push({
        rowNum: r + 1,
        section: currentSection,
        client: clientVal,
        deal: dealName,
      });
    }
  }

  return { count: items.length, items };
}

/**
 * Counts Beyond the Blueprint active conversation rows from a CRMExcelCopy grid.
 */
export function countBeyondTheBlueprintConversationsFromGrid(grid) {
  return extractBeyondTheBlueprintConversationsFromGrid(grid).count;
}

/**
 * Calculates Beyond the Blueprint's active conversation count from CRMExcelCopy
 * and updates the configured destination cell (default Delivered!D81) in the client Google Sheet.
 * Target sections:
 *  - Proposal sent
 *  - Requested Proposal
 *  - In Active Dialogue (including Active Dialogue)
 *  - Interest Expressed
 */
export async function syncBeyondTheBlueprintConversations_({ masterSS = null, ctx = null, sheets = null } = {}) {
  const targetClient = "Beyond the Blueprint";
  if (ctx && ctx.clientName !== targetClient) return;

  try {
    let grid = null;
    if (masterSS) {
      const copySheet = masterSS.getSheetByName("CRMExcelCopy");
      grid = copySheet?.valuesGrid;
    }

    const supabase = getSupabaseAdmin();

    if (!Array.isArray(grid) || grid.length === 0) {
      if (supabase) {
        const { checkStage4SchemaStatus } = await import("./stage4SchemaStatus.js");
        const s4 = await checkStage4SchemaStatus({ supabase });
        if (s4?.externalCrmRowsReady && ctx?.clientId) {
          const { loadExternalCrmGrid } = await import("./nativeCrmPullService.js");
          const extGrid = await loadExternalCrmGrid(supabase, ctx.clientId, "excel_copy").catch(() => []);
          if (Array.isArray(extGrid) && extGrid.length > 0) {
            grid = extGrid;
          }
        }
        if ((!Array.isArray(grid) || grid.length === 0) && ctx?.clientId) {
          const estateMap = await loadEstateConnectorConfigsMap(supabase, [targetClient]).catch(() => new Map());
          const cfg = estateMap.get(targetClient);
          if (Array.isArray(cfg?.crm_excel_copy_grid) && cfg.crm_excel_copy_grid.length > 0) {
            grid = cfg.crm_excel_copy_grid;
          }
        }
      }
    }

    if (!Array.isArray(grid) || grid.length === 0) return;

    const extracted = extractBeyondTheBlueprintConversationsFromGrid(grid);
    const count = extracted.count;

    let rawDestCell = ctx?.metadata?.btb_conversations_cell || DEFAULT_BTB_CONVERSATIONS_CELL;
    if (supabase) {
      const { data: curClient, error: curErr } = await supabase
        .from("clients")
        .select("metadata")
        .eq("client_name", targetClient)
        .maybeSingle();

      if (!curErr && curClient) {
        const prevMeta = curClient.metadata && typeof curClient.metadata === "object" ? curClient.metadata : {};
        if (prevMeta.btb_conversations_cell) {
          rawDestCell = prevMeta.btb_conversations_cell;
        }
        const { error: btbMetaErr } = await supabase
          .from("clients")
          .update({
            metadata: {
              ...prevMeta,
              btb_conversations_cell: rawDestCell || DEFAULT_BTB_CONVERSATIONS_CELL,
              btb_conversations_count: count,
              btb_conversations_updated_at: new Date().toISOString(),
            },
          })
          .eq("client_name", targetClient);
        if (btbMetaErr) {
          throw new Error(`Failed updating BTB conversations metadata for ${targetClient}: ${btbMetaErr.message}`);
        }
      }
    }

    const parsedDest = parseBtbConversationsCell(rawDestCell);
    const targetCoord = parsedDest.ok
      ? parsedDest
      : parseBtbConversationsCell(DEFAULT_BTB_CONVERSATIONS_CELL);

    if (
      targetCoord.tabName === "Delivered" &&
      ctx?.clientMode === "supabase" &&
      ctx.sheetBridgeMode &&
      ctx.sheetBridgeMode !== "off"
    ) {
      const { scheduleOutboundSheetBridgeSync } = await import("./clientSheetBridgeService.js");
      scheduleOutboundSheetBridgeSync(targetClient, ["Delivered"]);
    } else {
      const clientSheetId = ctx?.clientSheetId;
      if (!clientSheetId) {
        return { skipped: true, reason: "missing_client_sheet_id", count, items: extracted.items, targetCell: targetCoord.fullRef };
      }
      const sheetsClient = sheets || (await (await import("./sheetsClient.js")).getSheetsClient());

      await sheetsClient.spreadsheets.values.update({
        spreadsheetId: clientSheetId,
        range: targetCoord.quotedRange,
        valueInputOption: "RAW",
        requestBody: {
          values: [[count]],
        },
      });
    }

    console.log(`[BtB Hook] Updated ${targetCoord.fullRef} to ${count} active conversations.`);
    return count;
  } catch (err) {
    console.warn("[BtB Hook] Note updating Beyond the Blueprint conversation count:", err.message);
  }
}

/**
 * 3A. Verbatim native `PullCRMBasedOn`
 */
export async function pullLiveCrmDealsToSupabaseNative(sheets, ctxOrName) {
  const ctx =
    typeof ctxOrName === "string"
      ? await resolveSupabaseSheetContext({ clientName: ctxOrName })
      : ctxOrName;
  if (!ctx) throw new Error("Client context not found.");

  const res = await pullNativeCrmDeals(ctx, { persistToDb: true });
  if (ctx.clientName === "Beyond the Blueprint") {
    await syncBeyondTheBlueprintConversations_({ ctx, sheets });
  }
  return {
    dealsPulled: res?.rowsCount ?? 0,
    crmTool: res?.toolLabel || res?.tool || "",
  };
}

/**
 * 4A. Verbatim native `runRevenueComparison`
 */
export async function runNativeRevenueComparison(sheets, clientName, customTargetMonth = null) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const startedAtMs = Date.now();
  const res = await runNativeRevenueComparisonDirect(ctx, {
    sheets,
    customTargetMonth,
    persistToDb: true,
  });
  try {
    const { insertExecutionLogEntry: logEntryFn } = await import("./nativeSyncOrchestratorService.js");
    await logEntryFn(ctx, {
      executedAt: new Date().toISOString(),
      functionName: "runRevenueComparison",
      triggerSource: "Manual (PMA)",
      durationText: ((Date.now() - startedAtMs) / 1000).toFixed(2) + "s",
      status: res?.success === false ? "Completed with warnings" : "Completed",
      summary: `Revenue comparison (${res?.targetMonthLabel || customTargetMonth || "latest"})`,
      transcript: `[INFO] Native revenue comparison finished (variance=${res?.variance ?? 0})`,
    });
  } catch (_) { }
  return {
    success: Boolean(res?.success !== false),
    targetMonth: res?.targetMonth ?? customTargetMonth,
    targetMonthLabel: res?.targetMonthLabel,
    dashboardTotal: res?.dashboardTotal ?? 0,
    accountingTotal: res?.accountingTotal ?? 0,
    variance: res?.variance ?? 0,
    revFromAppGrid: res?.revFromAppGrid,
    dashboardData: res?.dashboardData,
    rechargedExpenseItems: res?.rechargedExpenseItems,
    ...(res?.error ? { error: res.error } : {}),
  };
}

/**
 * 4B. Dynamically populate the full MgmtRep virtual grid in Supabase master_sheet_grids
 * from Client Sheet + Supabase Master tables via the Native MgmtRep Engine.
 */
export async function syncVirtualMgmtRepGridNative(sheets, clientName, reportMonthKey = null, isoDateToWrite = null) {
  const { computeNativeMgmtRepForClient } = await import("./mgmtRepEngine.js");
  const result = await computeNativeMgmtRepForClient({
    sheets,
    clientName,
    reportMonthKey: isoDateToWrite || reportMonthKey,
    persistToSupabase: true,
  });
  return Boolean(result?.mgmtGrid);
}

/**
 * Clears in_flight_since/in_flight_seqs while preserving any concurrent flags written by an earlier phase.
 */
async function clearInFlightFlagsSafe_(supabase, clientName, fallbackFlags) {
  let latestFlags = fallbackFlags && typeof fallbackFlags === "object" ? fallbackFlags : {};
  try {
    const { data } = await supabase
      .from("sync_schedules")
      .select("flags")
      .eq("client_name", clientName)
      .maybeSingle();
    if (data?.flags && typeof data.flags === "object") {
      latestFlags = data.flags;
    }
  } catch (_) { }
  try {
    const { error: clearErr } = await supabase
      .from("sync_schedules")
      .update({ flags: { ...latestFlags, in_flight_since: null, in_flight_seqs: null } })
      .eq("client_name", clientName);
    if (clearErr) {
      console.warn(`[clearInFlightFlagsSafe_] Failed clearing in-flight flags for ${clientName}:`, clearErr.message);
    }
  } catch (err) {
    console.warn(`[clearInFlightFlagsSafe_] Failed clearing in-flight flags for ${clientName}:`, err?.message || err);
  }
}

const VALID_TRACKED_SEQS = ["invoice", "crm", "expense"];

/**
 * Updates per-sequence consecutive failure counters and auto-pauses scheduled
 * cron runs after 3 consecutive automated failures. Clean runs (manual or
 * scheduled) immediately reset the counter and lift any auto-pause.
 */
export function applySequenceErrorTrackingToScheduleFlags({
  prevFlags = /** @type {Record<string, any>} */ ({}),
  isAutomated = true,
  outcomesBySeq = {},
  nowIso = new Date().toISOString(),
  autoPauseThreshold = 3,
} = {}) {
  const rawCounts =
    prevFlags?.consecutive_sync_errors && typeof prevFlags.consecutive_sync_errors === "object"
      ? prevFlags.consecutive_sync_errors
      : {};
  const rawPaused =
    prevFlags?.auto_paused_seqs && typeof prevFlags.auto_paused_seqs === "object"
      ? prevFlags.auto_paused_seqs
      : {};
  const rawLastStatus =
    prevFlags?.last_seq_status && typeof prevFlags.last_seq_status === "object"
      ? prevFlags.last_seq_status
      : {};

  const nextCounts = {};
  const nextPaused = {};
  const nextLastStatus = {};
  for (const k of VALID_TRACKED_SEQS) {
    if (Number.isFinite(Number(rawCounts[k]))) nextCounts[k] = Math.max(0, Number(rawCounts[k]));
    if (rawPaused[k] && typeof rawPaused[k] === "object") nextPaused[k] = { ...rawPaused[k] };
    if (rawLastStatus[k] && typeof rawLastStatus[k] === "object") nextLastStatus[k] = { ...rawLastStatus[k] };
  }

  const newlyPausedSeqs = [];
  for (const seq of VALID_TRACKED_SEQS) {
    if (!Object.prototype.hasOwnProperty.call(outcomesBySeq, seq) || !outcomesBySeq[seq]) continue;
    const outcome = outcomesBySeq[seq];
    if (outcome.hadError) {
      const nextCount = (Number(nextCounts[seq]) || 0) + 1;
      nextCounts[seq] = nextCount;
      const errText = String(outcome.errorSummary || "Sequence failed").slice(0, 240);
      nextLastStatus[seq] = {
        status: "error",
        failedAt: nowIso,
        consecutiveErrors: nextCount,
        lastError: errText,
      };
      if (isAutomated && nextCount >= autoPauseThreshold) {
        if (!nextPaused[seq]) newlyPausedSeqs.push(seq);
        nextPaused[seq] = {
          pausedAt: nextPaused[seq]?.pausedAt || nowIso,
          consecutiveErrors: nextCount,
          lastError: errText,
          lastFailedAt: nowIso,
        };
      }
    } else {
      nextCounts[seq] = 0;
      delete nextPaused[seq];
      nextLastStatus[seq] = {
        status: "ok",
        succeededAt: nowIso,
      };
    }
  }

  return {
    consecutive_sync_errors: nextCounts,
    auto_paused_seqs: nextPaused,
    last_seq_status: nextLastStatus,
    newlyPausedSeqs,
  };
}

/**
 * Decouples downstream financial recompute failures from CRM preflight fingerprints:
 * if CRM pull + entity writes succeeded and only `recalculateClientPureRelational`
 * failed, preserves the captured fingerprint and sets `pendingRecomputeRetry: true`
 * so unchanged external CRM files are not re-ingested on the next scheduled tick.
 */
export function resolvePostRunCrmPreflightState({
  crmSeqRes = undefined,
  prevPreflight = null,
  capturedState = null,
  nowIso = new Date().toISOString(),
} = {}) {
  if (!crmSeqRes) return prevPreflight || null;
  if (crmSeqRes.crmSyncBlocked) {
    return {
      ...(prevPreflight || {}),
      fingerprint: null,
      pendingRecomputeRetry: false,
      lastOutcome: "crm_sync_blocked",
      lastCheckedAt: nowIso,
    };
  }
  const hasErr = Boolean(crmSeqRes.hadError || crmSeqRes.success === false);
  if (!hasErr) {
    const base = capturedState || prevPreflight;
    if (!base) return null;
    return {
      ...base,
      pendingRecomputeRetry: false,
      lastRecomputeError: null,
    };
  }
  const preservedFp = capturedState?.fingerprint || prevPreflight?.fingerprint || null;
  if (crmSeqRes.recomputeOnlyError && preservedFp) {
    return {
      ...(prevPreflight || {}),
      ...(capturedState || {}),
      fingerprint: preservedFp,
      pendingRecomputeRetry: true,
      lastOutcome: "recompute_failed_pending_retry",
      lastRecomputeError: String(crmSeqRes.summary || "Financial recompute failed").slice(0, 240),
      lastCheckedAt: nowIso,
    };
  }
  if (!prevPreflight && !capturedState) return null;
  return {
    ...(prevPreflight || {}),
    fingerprint: null,
    pendingRecomputeRetry: false,
    lastOutcome: "sync_had_error",
    lastCheckedAt: nowIso,
  };
}

/**
 * Runs the 100% verbatim GAS `runAgencyAutomator(runInv, runCrm, runExp)` sequence
 * for a client in `master_mode = 'supabase'`.
 */
export async function runNativeMasterSync({
  sheets,
  clientName = "APPTEST",
  syncType = "all",
  types = null,
  runId = null,
  onProgress = null,
  userEmail = "System",
  allowCrmSwingOverride = false,
  overrideApprovedBy = "",
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.automationsEnabled) {
    console.log(`runNativeMasterSync: Skipping ${clientName} (${syncType}) because global Automations toggle is off.`);
    return {
      clientName,
      syncType,
      skipped: true,
      pausedByGlobalControl: true,
      accountingConnected: false,
      accountingTool: "none",
      invoicesPulled: 0,
      directCostsPulled: 0,
      crmDealsPulled: 0,
      crmSyncBlocked: null,
      comparisons: null,
      executionLogsCount: 0,
    };
  }

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const session = await resolveActiveAccountingSession_(ctx);

  const typeSet = new Set(
    Array.isArray(types) && types.length > 0
      ? types.map((t) => String(t).toLowerCase())
      : syncType === "all"
        ? ["invoice", "crm", "expense"]
        : [String(syncType).toLowerCase()]
  );

  const runInv = typeSet.has("invoice") || typeSet.has("all");
  const runCrm = typeSet.has("crm") || typeSet.has("all");
  const runExp = typeSet.has("expense") || typeSet.has("all");

  const runStartedIso = new Date().toISOString();
  const activeSeqs = [
    runInv ? "Invoice" : null,
    runCrm ? "CRM" : null,
    runExp ? "Expense" : null,
  ].filter(Boolean);
  const fnLabel = `runAgencyAutomator (${activeSeqs.join(", ") || syncType})`;
  const isAutomated =
    !userEmail ||
    userEmail === "System" ||
    userEmail === "system@cron" ||
    String(userEmail).startsWith("System (");
  const triggerLabel = isAutomated ? "Scheduled (cron)" : `Manual (${userEmail})`;

  if (!(runInv || runCrm || runExp)) {
    return {
      clientName: ctx.clientName,
      syncType,
      accountingConnected: Boolean(session),
      accountingTool: session?.tool || "none",
      invoicesPulled: 0,
      directCostsPulled: 0,
      crmDealsPulled: 0,
      crmSyncBlocked: null,
      comparisons: await summarizeComparisonsDirect_(ctx),
      executionLogsCount: 0,
    };
  }

  const startMs = Date.now();
  const { data: curSched, error: schedErr } = await supabase
    .from("sync_schedules")
    .select("flags")
    .eq("client_name", ctx.clientName)
    .maybeSingle();
  const hasSchedRow = !schedErr && Boolean(curSched);
  const baseFlags = curSched?.flags && typeof curSched.flags === "object" ? curSched.flags : {};

  if (hasSchedRow) {
    const { error: inFlightErr } = await supabase
      .from("sync_schedules")
      .update({
        flags: {
          ...baseFlags,
          in_flight_since: runStartedIso,
          in_flight_seqs: activeSeqs,
        },
      })
      .eq("client_name", ctx.clientName);
    if (inFlightErr) {
      console.warn(`[masterSyncEngine] Failed stamping in_flight flags for ${ctx.clientName}:`, inFlightErr.message);
    }
  }

  let invSeqRes = null;
  let crmSeqRes = null;
  let expSeqRes = null;
  try {
    if (runInv) {
      invSeqRes = await runNativeInvoiceSequenceDirect(ctx, {
        sheets,
        userEmail,
        onProgress,
      });
    }
    if (runCrm) {
      crmSeqRes = await runNativeCrmSequenceDirect(ctx, {
        sheets,
        userEmail,
        onProgress,
        allowCrmSwingOverride,
        overrideApprovedBy,
      });
    }
    if (runExp) {
      expSeqRes = await runNativeExpenseSequenceDirect(ctx, {
        sheets,
        userEmail,
        onProgress,
      });
    }

    if (typeof onProgress === "function") {
      await Promise.resolve(
        onProgress({ stage: "done", message: "All requested sequences complete.", done: true })
      ).catch(() => { });
    }

    const captureAcctPreflight = async (sequence, seqRes, prevState) => {
      if (!seqRes) return null;
      const seqFailed = Boolean(seqRes.hadError || seqRes.success === false);
      if (seqFailed && !seqRes.recomputeOnlyError) {
        if (!prevState) return null;
        return {
          ...prevState,
          fingerprint: null,
          pendingRecomputeRetry: false,
          lastOutcome: "sync_had_error",
          lastCheckedAt: new Date().toISOString(),
        };
      }
      try {
        const pfCapture = await captureAccountingPreflightBaseline({
          ctx,
          sequence,
          tki: seqRes.tki || null,
          keyInfoGrid: seqRes.keyInfoGrid,
          dcaGrid: seqRes.dcaGrid,
          runStartedIso,
          completedAtIso: new Date().toISOString(),
          prevPreflight: prevState || null,
        });
        if (pfCapture?.autoLogError) {
          await insertAutomationLogEntries(
            ctx,
            [
              {
                timestamp: new Date().toISOString(),
                category: pfCapture.autoLogError.category,
                summary: pfCapture.autoLogError.summary,
                details: pfCapture.autoLogError.details,
              },
            ],
            { source: "automator" }
          ).catch(() => { });
        }
        const baseState = pfCapture?.state || prevState || null;
        if (seqFailed && seqRes.recomputeOnlyError && baseState?.fingerprint) {
          return {
            ...baseState,
            pendingRecomputeRetry: true,
            lastOutcome: "recompute_failed_pending_retry",
            lastRecomputeError: String(seqRes.summary || "Financial recompute failed").slice(0, 240),
            lastCheckedAt: new Date().toISOString(),
          };
        }
        return baseState ? { ...baseState, pendingRecomputeRetry: false, lastRecomputeError: null } : null;
      } catch (pfErr) {
        console.warn(`[${sequence} Preflight] Baseline capture note for ${ctx.clientName}:`, pfErr.message);
        return null;
      }
    };

    const capturedInvPreflightState = await captureAcctPreflight("invoice", invSeqRes, baseFlags?.inv_preflight);
    const capturedExpPreflightState = await captureAcctPreflight("expense", expSeqRes, baseFlags?.exp_preflight);

    let capturedCrmPreflightState = null;
    if (runCrm && crmSeqRes) {
      let pfCapturedState = null;
      const crmHadHardPullOrWriteError = Boolean(
        crmSeqRes.crmSyncBlocked || ((crmSeqRes.hadError || crmSeqRes.success === false) && !crmSeqRes.recomputeOnlyError)
      );
      if (!crmHadHardPullOrWriteError) {
        try {
          const pfCapture = await captureCrmPreflightBaseline({
            ctx,
            tki: crmSeqRes.tki || null,
            keyInfoGrid: crmSeqRes.keyInfoGrid,
            crmListGrid: crmSeqRes.crmListGrid || [],
            dcaGrid: crmSeqRes.dcaGrid,
            runStartedIso,
            completedAtIso: new Date().toISOString(),
            prevPreflight: baseFlags?.crm_preflight || null,
          });
          if (pfCapture?.state) pfCapturedState = pfCapture.state;
          if (pfCapture?.autoLogError) {
            await insertAutomationLogEntries(
              ctx,
              [
                {
                  timestamp: new Date().toISOString(),
                  category: pfCapture.autoLogError.category,
                  summary: pfCapture.autoLogError.summary,
                  details: pfCapture.autoLogError.details,
                },
              ],
              { source: "automator" }
            ).catch(() => { });
          }
        } catch (pfErr) {
          console.warn(`[CRM Preflight] Baseline capture note for ${ctx.clientName}:`, pfErr.message);
        }
      }
      capturedCrmPreflightState = resolvePostRunCrmPreflightState({
        crmSeqRes,
        prevPreflight: baseFlags?.crm_preflight || null,
        capturedState: pfCapturedState,
        nowIso: new Date().toISOString(),
      });
    }

    if (runCrm && ctx.clientName === "Beyond the Blueprint") {
      await syncBeyondTheBlueprintConversations_({ ctx, sheets });
    }

    const invFailed = Boolean(runInv && invSeqRes && (invSeqRes.hadError || invSeqRes.success === false));
    const crmFailed = Boolean(runCrm && crmSeqRes && (crmSeqRes.hadError || crmSeqRes.success === false));
    const expFailed = Boolean(runExp && expSeqRes && (expSeqRes.hadError || expSeqRes.success === false));
    const anyHadError = invFailed || crmFailed || expFailed;

    const summaryParts = [];
    if (invSeqRes) summaryParts.push(`INVOICES: ${invSeqRes.summary || "Completed"}`);
    if (crmSeqRes) summaryParts.push(`CRM: ${crmSeqRes.summary || "Completed"}`);
    if (expSeqRes) summaryParts.push(`EXPENSES: ${expSeqRes.summary || "Completed"}`);
    await recordNativeExecutionLogSafe_(ctx, {
      fnName: fnLabel,
      triggerSource: triggerLabel,
      startMs,
      status: anyHadError ? "Failed" : "Completed",
      summary: summaryParts.join(" | ") || `Completed ${activeSeqs.join(", ")} sequence`,
    });
    markMasterComparisonsFresh(ctx.clientName);
    await invalidateClientActivityCache(ctx.clientName).catch(() => { });

    let latestSuccessFlags = baseFlags;
    if (hasSchedRow) {
      try {
        const { data: latestSched } = await supabase
          .from("sync_schedules")
          .select("flags")
          .eq("client_name", ctx.clientName)
          .maybeSingle();
        if (latestSched?.flags && typeof latestSched.flags === "object") {
          latestSuccessFlags = latestSched.flags;
        }
      } catch (_) { }
    }
    const outcomesBySeq = {};
    if (runInv && invSeqRes) {
      outcomesBySeq.invoice = { hadError: invFailed, errorSummary: invSeqRes.summary || "Invoice sequence failed" };
    }
    if (runCrm && crmSeqRes) {
      outcomesBySeq.crm = { hadError: crmFailed, errorSummary: crmSeqRes.summary || "CRM sequence failed" };
    }
    if (runExp && expSeqRes) {
      outcomesBySeq.expense = { hadError: expFailed, errorSummary: expSeqRes.summary || "Expense sequence failed" };
    }
    const errorTrackingFlags = applySequenceErrorTrackingToScheduleFlags({
      prevFlags: latestSuccessFlags,
      isAutomated,
      outcomesBySeq,
      nowIso: new Date().toISOString(),
    });
    if (errorTrackingFlags.newlyPausedSeqs.length > 0) {
      console.warn(
        `[MasterSyncEngine] Auto-paused scheduled sequence(s) for ${ctx.clientName} after repeated failures: ${errorTrackingFlags.newlyPausedSeqs.join(", ")}`
      );
    }

    const schedulePatch = {
      flags: {
        ...latestSuccessFlags,
        in_flight_since: null,
        in_flight_seqs: null,
        consecutive_sync_errors: errorTrackingFlags.consecutive_sync_errors,
        auto_paused_seqs: errorTrackingFlags.auto_paused_seqs,
        last_seq_status: errorTrackingFlags.last_seq_status,
        ...(capturedInvPreflightState ? { inv_preflight: capturedInvPreflightState } : {}),
        ...(capturedCrmPreflightState ? { crm_preflight: capturedCrmPreflightState } : {}),
        ...(capturedExpPreflightState ? { exp_preflight: capturedExpPreflightState } : {}),
      },
    };
    if (runInv && invSeqRes) {
      schedulePatch.last_inv_run = runStartedIso;
      schedulePatch.inv_status = String(invSeqRes.dcaGrid?.[1]?.[28] || `Synced (${invSeqRes.invoicesPulled || 0} invoices)`);
    }
    if (runCrm && crmSeqRes) {
      schedulePatch.last_crm_run = runStartedIso;
      schedulePatch.crm_status = String(crmSeqRes.dcaGrid?.[2]?.[28] || `Synced (${crmSeqRes.crmDealsPulled || 0} deals)`);
    }
    if (runExp && expSeqRes) {
      schedulePatch.last_exp_run = runStartedIso;
      schedulePatch.exp_status = String(expSeqRes.dcaGrid?.[3]?.[28] || `Synced (${expSeqRes.directCostsPulled || 0} bills)`);
    }
    if (hasSchedRow) {
      // Re-read fresh flags right before patching so sequence_locks / rolling_exec_history writes from concurrent domains are preserved
      try {
        const { data: freshSchedRow } = await supabase
          .from("sync_schedules")
          .select("flags")
          .eq("client_name", ctx.clientName)
          .maybeSingle();
        if (freshSchedRow?.flags && typeof freshSchedRow.flags === "object") {
          schedulePatch.flags = {
            ...freshSchedRow.flags,
            ...schedulePatch.flags,
            sequence_locks: freshSchedRow.flags.sequence_locks || schedulePatch.flags.sequence_locks,
            rolling_exec_history:
              freshSchedRow.flags.rolling_exec_history || schedulePatch.flags.rolling_exec_history,
          };
        }
      } catch (_) {}
      const { error: schedUpdErr } = await supabase
        .from("sync_schedules")
        .update(schedulePatch)
        .eq("client_name", ctx.clientName);
      if (schedUpdErr) {
        throw new Error(`Failed updating sync_schedules after native sync for ${ctx.clientName}: ${schedUpdErr.message}`);
      }
    }

    const comparisons = await summarizeComparisonsDirect_(ctx);
    const results = {
      clientName: ctx.clientName,
      syncType,
      accountingConnected: Boolean(session),
      accountingTool: session?.tool || "none",
      invoicesPulled: invSeqRes?.invoicesPulled || 0,
      directCostsPulled: expSeqRes?.directCostsPulled || 0,
      crmDealsPulled: crmSeqRes?.crmDealsPulled || 0,
      crmSyncBlocked: crmSeqRes?.crmSyncBlocked || null,
      comparisons,
      executionLogsCount:
        (invSeqRes?.logs?.length || 0) +
        (crmSeqRes?.logs?.length || 0) +
        (expSeqRes?.logs?.length || 0),
    };
    if (!isAutomated) {
      await logPmaActivity(sheets, {
        clientName: ctx.clientName,
        category: "SYNC",
        action: `Native Phase 7E sync (${syncType})`,
        summary: `Completed native ${syncType} sequence for ${ctx.clientName} (${results.invoicesPulled} invoices, ${results.directCostsPulled} direct costs, ${results.crmDealsPulled} CRM deals)`,
        details: results,
        user: userEmail,
      }).catch(() => { });
    }
    return results;
  } catch (nativeSeqErr) {
    await recordNativeExecutionLogSafe_(ctx, {
      fnName: fnLabel,
      triggerSource: triggerLabel,
      startMs,
      status: "Failed",
      summary: `Error: ${nativeSeqErr.message}`,
    });
    if (hasSchedRow) {
      let latestErrFlags = baseFlags;
      try {
        const { data: latestSched } = await supabase
          .from("sync_schedules")
          .select("flags")
          .eq("client_name", ctx.clientName)
          .maybeSingle();
        if (latestSched?.flags && typeof latestSched.flags === "object") {
          latestErrFlags = latestSched.flags;
        }
      } catch (_) { }
      const errOutcomesBySeq = {};
      if (runInv && (!invSeqRes || invSeqRes.hadError || invSeqRes.success === false)) {
        errOutcomesBySeq.invoice = { hadError: true, errorSummary: nativeSeqErr?.message || "Invoice error" };
      }
      if (runCrm && (!crmSeqRes || crmSeqRes.hadError || crmSeqRes.success === false)) {
        errOutcomesBySeq.crm = { hadError: true, errorSummary: nativeSeqErr?.message || "CRM error" };
      }
      if (runExp && (!expSeqRes || expSeqRes.hadError || expSeqRes.success === false)) {
        errOutcomesBySeq.expense = { hadError: true, errorSummary: nativeSeqErr?.message || "Expense error" };
      }
      const errTrack = applySequenceErrorTrackingToScheduleFlags({
        prevFlags: latestErrFlags,
        isAutomated,
        outcomesBySeq: errOutcomesBySeq,
        nowIso: new Date().toISOString(),
      });
      try {
        const { error: errTrackErr } = await supabase
          .from("sync_schedules")
          .update({
            flags: {
              ...latestErrFlags,
              in_flight_since: null,
              in_flight_seqs: null,
              consecutive_sync_errors: errTrack.consecutive_sync_errors,
              auto_paused_seqs: errTrack.auto_paused_seqs,
              last_seq_status: errTrack.last_seq_status,
            },
          })
          .eq("client_name", ctx.clientName);
        if (errTrackErr) {
          console.warn(`[masterSyncEngine] Failed persisting sync error flags for ${ctx.clientName}:`, errTrackErr.message);
        }
      } catch (errTrackCatch) {
        console.warn(`[masterSyncEngine] Failed persisting sync error flags for ${ctx.clientName}:`, errTrackCatch?.message || errTrackCatch);
      }
    }
    await invalidateClientActivityCache(ctx.clientName).catch(() => { });
    throw nativeSeqErr;
  }
}

/**
 * Dispatches all due native master syncs across every tenant concurrently in isolated executions.
 * Completely decouples long-running sync execution from the 30-minute flag sweep.
 */
export async function dispatchDueNativeMasterSyncs({
  baseUrl = undefined,
  cronSecret = undefined,
  bypassToken = "",
  maxConcurrency = 6,
  userEmail = "System (Scheduled Sweep)",
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return { dispatched: 0, syncs: [], syncedClientNames: [] };

  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.automationsEnabled) {
    console.log("dispatchDueNativeMasterSyncs: Skipping scheduled master syncs because global Automations toggle is off.");
    return { dispatched: 0, syncs: [], syncedClientNames: [], skippedByGlobalControl: true };
  }

  await ensureRedisConnected(800).catch(() => { });
  const lockKey = "pulse:lock:cron_master_dispatch";
  let lockAcquired = false;
  if (redisClient?.isOpen) {
    try {
      const lockRes = await redisClient.set(lockKey, `${Date.now()}`, { NX: true, EX: 240 });
      lockAcquired = lockRes === "OK";
      if (!lockAcquired) {
        console.log("dispatchDueNativeMasterSyncs: Another cron dispatch wave is currently active; skipping.");
        return { dispatched: 0, syncs: [], syncedClientNames: [], skipped: true };
      }
    } catch (_) { }
  }

  try {
    const clientsResp = await supabase
      .from("clients")
      .select("id, client_name, status, metadata, master_sheet_id, client_sheet_id, recon_sheet_id");
    const clientRows = clientsResp?.data || [];

    const [{ data: schedRows }, estateCfgMap, { data: setupStateRows }] = await Promise.all([
      supabase.from("sync_schedules").select("*"),
      loadEstateConnectorConfigsMap(supabase).catch(() => new Map()),
      supabase.from("client_setup_state").select("client_name, setup_status"),
    ]);
    const nativeSyncCfgRows = [...estateCfgMap.values()];
    if (!Array.isArray(schedRows) || schedRows.length === 0) return { dispatched: 0, syncs: [], syncedClientNames: [] };

    const setupStateByClient = new Map();
    for (const s of setupStateRows || []) {
      if (s.client_name) setupStateByClient.set(String(s.client_name).trim().toLowerCase(), s);
    }

    const supabaseClients = new Set();
    const supabaseClientRowByName = new Map();
    const sheetClientByName = new Map();
    for (const c of clientRows || []) {
      const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
      if (st !== "live") continue;
      if (c?.metadata?.isSandboxTest === true) continue;
      const cNameLower = String(c.client_name || "").trim().toLowerCase();
      if (isClientRecordInSetupMode(c, setupStateByClient.get(cNameLower))) continue;
      supabaseClients.add(c.client_name);
      supabaseClientRowByName.set(c.client_name, c);
    }

    const crmCompMap = new Map();
    if (Array.isArray(nativeSyncCfgRows)) {
      for (const cfg of nativeSyncCfgRows) {
        if (cfg.client_name && cfg.crm_comp_controls && typeof cfg.crm_comp_controls === "object") {
          crmCompMap.set(cfg.client_name, cfg.crm_comp_controls);
        }
      }
    }

    const fmtUkParts = (dt) => {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/London",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        hour12: false,
      }).formatToParts(dt);
      const get = (t) => parts.find((p) => p.type === t)?.value || "";
      const hRaw = parseInt(get("hour"), 10);
      return {
        ymd: `${get("year")}${get("month")}${get("day")}`,
        day: parseInt(get("day"), 10),
        hour: hRaw === 24 ? 0 : hRaw,
      };
    };

    const nowDate = new Date();
    const shouldRunUpdate = (freqStr, lastIso) => {
      if (!freqStr) return false;
      const freq = String(freqStr).toLowerCase().trim();
      const validKeywords = ["24", "daily", "week", "month", "hr", "min"];
      if (!validKeywords.some((key) => freq.includes(key))) return false;
      if (!lastIso) return true;
      const lastRunDate = new Date(lastIso);
      if (Number.isNaN(lastRunDate.getTime())) return true;
      const isScheduled = freq.includes("24") || freq.includes("daily") || freq.includes("week") || freq.includes("month");
      if (isScheduled) {
        const nowUk = fmtUkParts(nowDate);
        if (nowUk.hour < 2) return false;
        const lastUk = fmtUkParts(lastRunDate);
        if (lastUk.ymd === nowUk.ymd) return false;
        if (freq.includes("month")) {
          const dayMatch = freq.match(/\d+/);
          const targetDay = dayMatch ? parseInt(dayMatch[0], 10) : 1;
          return nowUk.day === targetDay;
        }
        if (freq.includes("week")) {
          return nowDate.getTime() - lastRunDate.getTime() >= 7 * 24 * 3600 * 1000;
        }
        return true;
      }
      const diff = nowDate.getTime() - lastRunDate.getTime();
      let reqMs = 0;
      if (freq.includes("hr")) reqMs = (parseFloat(freq) || 0) * 3600 * 1000;
      else if (freq.includes("min")) reqMs = (parseFloat(freq) || 0) * 60 * 1000;
      if (reqMs <= 0) return false;
      const jitterToleranceMs = reqMs <= 60_000 ? 10_000 : 15_000;
      return diff >= Math.max(0, reqMs - jitterToleranceMs);
    };

    const getFreqIntervalMs = (freqStr) => {
      if (!freqStr) return 0;
      const freq = String(freqStr).toLowerCase().trim();
      if (freq.includes("month")) return 30 * 24 * 3600 * 1000;
      if (freq.includes("week")) return 7 * 24 * 3600 * 1000;
      if (freq.includes("24") || freq.includes("daily")) return 24 * 3600 * 1000;
      if (freq.includes("hr")) return (parseFloat(freq) || 0) * 3600 * 1000;
      if (freq.includes("min")) return (parseFloat(freq) || 0) * 60 * 1000;
      return 0;
    };

    const dueCandidates = [];
    const sheetSignals = [];
    let activeInFlightCount = 0;
    for (const sched of schedRows) {
      const clientName = sched.client_name;
      if (sched.automation_enabled === false) continue;

      const isSupa = supabaseClients.has(clientName);
      const sheetClient = sheetClientByName.get(clientName) || null;
      if (!isSupa && !sheetClient) continue;

      const flags = sched.flags && typeof sched.flags === "object" ? sched.flags : {};
      if (flags.in_flight_since) {
        const inFlightMs = new Date(flags.in_flight_since).getTime();
        const ageMs = Date.now() - inFlightMs;
        if (!Number.isNaN(inFlightMs) && ageMs < 360_000) {
          if (isSupa) activeInFlightCount++;
          console.log(
            `dispatchDueNativeMasterSyncs: Skipping ${clientName} (already in-flight for ${Math.round(ageMs / 1000)}s).`
          );
          continue;
        }
        console.warn(
          `dispatchDueNativeMasterSyncs: Clearing stale in_flight_since lease for ${clientName} (${flags.in_flight_since}).`
        );

        // Clear any orphaned relational sequence_locks older than 6 minutes left by crashed workers
        // and log timeout failure + reset CRMComp!U4 = "No"
        const nextLocks = readSequenceLocksFromFlags(flags);
        const staleClientRow = supabaseClientRowByName.get(clientName) || sheetClientByName.get(clientName) || null;
        const staleCtx = staleClientRow
          ? {
              clientId: staleClientRow.id,
              clientName: staleClientRow.client_name,
              masterSheetId: staleClientRow.master_sheet_id || "",
              clientSheetId: staleClientRow.client_sheet_id || "",
            }
          : null;
        const LOCK_SLOTS = [
          { domain: "invoice", category: "INVOICES", label: "Invoice Sequence", statusCol: "inv_status" },
          { domain: "outgoings", category: null, label: "Outgoings Sequence", statusCol: null },
          { domain: "expense", category: "EXPENSES", label: "Expenses Sequence", statusCol: "exp_status" },
          { domain: "crm", category: "CRM", label: "CRM Sequence", statusCol: "crm_status", resetCrmU4: true },
        ];
        const timedOutSlots = [];
        let clearedAnyLock = false;
        for (const slot of LOCK_SLOTS) {
          const curSlot = nextLocks[slot.domain];
          if (!curSlot?.locked) continue;
          const tsMs = parseSequenceLockTimestampMs(curSlot.locked_at);
          if (!Number.isFinite(tsMs) || Date.now() - tsMs > SEQUENCE_LOCK_DISPATCH_LEASE_MS) {
            nextLocks[slot.domain] = { locked: false, locked_at: "" };
            clearedAnyLock = true;
            if (slot.category) timedOutSlots.push({ slot, startMs: Number.isFinite(tsMs) ? tsMs : inFlightMs });
          }
        }

        // Fallback if in_flight_since expired with in_flight_seqs while lock flags were unset
        if (timedOutSlots.length === 0 && Array.isArray(flags.in_flight_seqs)) {
          for (const seqKey of flags.in_flight_seqs) {
            const up = String(seqKey || "").trim().toUpperCase();
            const matched = LOCK_SLOTS.find((s) => s.category && (s.category === up || s.category.startsWith(up)));
            if (matched && !timedOutSlots.some((x) => x.slot.category === matched.category)) {
              timedOutSlots.push({ slot: matched, startMs: inFlightMs });
            }
          }
        }

        const schedStatusPatch = {};
        let resetCrmControls = null;
        if (timedOutSlots.length > 0) {
          const healNowIso = nowDate.toISOString();
          const autoLogItems = [];
          for (const { slot, startMs } of timedOutSlots) {
            const startedStr = Number.isFinite(startMs) && startMs > 0
              ? new Intl.DateTimeFormat("en-GB", {
                  timeZone: "Europe/London",
                  hour: "2-digit",
                  minute: "2-digit",
                  hour12: false,
                }).format(new Date(startMs))
              : "";
            const errSummary = `Error: ${slot.label} Timeout`;
            const errDetails = `Error: ${slot.label} - Execution timed out or terminated unexpectedly (exceeded worker execution lease${startedStr ? `; started at ${startedStr}` : ""}).`;
            autoLogItems.push({ timestamp: healNowIso, category: slot.category, summary: errSummary, details: errDetails });

            if (slot.statusCol) {
              const rolling = computeUpdatedRollingLog_("", 0, false, errSummary, nowDate.getTime());
              schedStatusPatch[slot.statusCol] = rolling.summary;
            }

            if (slot.resetCrmU4) {
              const prevCrmCtrl = crmCompMap.get(clientName);
              if (prevCrmCtrl && typeof prevCrmCtrl === "object") {
                const nextHdrs = Array.isArray(prevCrmCtrl.headerRows)
                  ? prevCrmCtrl.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
                  : [];
                while (nextHdrs.length <= 3) nextHdrs.push([]);
                while (nextHdrs[3].length <= 20) nextHdrs[3].push("");
                nextHdrs[3][20] = "No";
                resetCrmControls = { ...prevCrmCtrl, headerRows: nextHdrs };
                crmCompMap.set(clientName, resetCrmControls);
              }
            }
            if (staleCtx) {
              await insertExecutionLogEntry(staleCtx, {
                executedAt: healNowIso,
                functionName: "healStaleAutomatorLocks_",
                triggerSource: "Timeout Recovery",
                status: "Failed",
                summary: errSummary,
                transcript: errDetails,
              }).catch(() => { });
            }
          }
          if (staleCtx && autoLogItems.length > 0) {
            await insertAutomationLogEntries(staleCtx, autoLogItems, { source: "automator" }).catch(() => { });
          }
        }

        const { error: healErr } = await supabase
          .from("sync_schedules")
          .update({
            ...schedStatusPatch,
            flags: {
              ...flags,
              in_flight_since: null,
              in_flight_seqs: null,
              ...(clearedAnyLock ? { sequence_locks: nextLocks } : {}),
            },
          })
          .eq("client_name", clientName);
        if (healErr) {
          console.warn(`[healStaleAutomatorLocks_] Failed clearing stale lock flags for ${clientName}:`, healErr.message);
          continue;
        }

        if (resetCrmControls) {
          try {
            const clientRow = supabaseClientRowByName.get(clientName);
            if (clientRow?.id) {
              await patchTenantConnectorConfig(
                { clientId: clientRow.id, clientName },
                { crm_comp_controls: resetCrmControls },
                { supabase, clientName }
              );
            }
          } catch { }
        }
      }

      const effectiveInvFreq = String(sched.inv_freq ?? "").trim();
      const effectiveCrmFreq = String(sched.crm_freq ?? "").trim();
      const effectiveExpFreq = String(sched.exp_freq ?? "").trim();

      const dueTypes = [];
      const scoreByType = {};
      let oldestLastRunMs = Infinity;
      const nowMs = nowDate.getTime();
      const recordDue = (t, freqStr, lastIso) => {
        dueTypes.push(t);
        const intervalMs = getFreqIntervalMs(freqStr);
        const lastMs = lastIso ? new Date(lastIso).getTime() : NaN;
        if (Number.isNaN(lastMs)) {
          scoreByType[t] = Number.MAX_SAFE_INTEGER;
          oldestLastRunMs = 0;
        } else {
          scoreByType[t] = intervalMs > 0 ? Math.max(0, nowMs - lastMs) / intervalMs : 1;
          if (lastMs < oldestLastRunMs) oldestLastRunMs = lastMs;
        }
      };
      const autoPausedSeqs =
        flags?.auto_paused_seqs && typeof flags.auto_paused_seqs === "object" ? flags.auto_paused_seqs : {};
      if (shouldRunUpdate(effectiveInvFreq, sched.last_inv_run) && !autoPausedSeqs.invoice) {
        recordDue("invoice", effectiveInvFreq, sched.last_inv_run);
      }
      if (shouldRunUpdate(effectiveCrmFreq, sched.last_crm_run) && !autoPausedSeqs.crm) {
        recordDue("crm", effectiveCrmFreq, sched.last_crm_run);
      }
      if (shouldRunUpdate(effectiveExpFreq, sched.last_exp_run) && !autoPausedSeqs.expense) {
        recordDue("expense", effectiveExpFreq, sched.last_exp_run);
      }

      if (dueTypes.length > 0) {
        if (isSupa) {
          dueCandidates.push({
            clientName,
            sched,
            types: dueTypes,
            flags,
            scoreByType,
            oldestLastRunMs,
          });
        } else if (sheetClient) {
          sheetSignals.push({
            clientName,
            masterSheetId: sheetClient.master_sheet_id,
            types: dueTypes,
          });
        }
      }
    }

    const preflightSkips = [];
    const candidateNames = dueCandidates.map((item) => item.clientName);

    if (candidateNames.length > 0) {
      const fetchEstatePaged_ = async (buildQ, orderCol) => {
        const out = [];
        for (let from = 0; ; from += 1000) {
          const { data: page, error: qErr } = await buildQ()
            .order(orderCol, { ascending: true })
            .range(from, from + 999);
          if (qErr || !Array.isArray(page) || page.length === 0) break;
          out.push(...page);
          if (page.length < 1000) break;
        }
        return { data: out };
      };

      const fetchEstateChunkedByClients_ = async (namesList, queryBuilderFactory, orderCol = "id") => {
        if (!Array.isArray(namesList) || namesList.length === 0) return { data: [] };
        const combined = [];
        for (let i = 0; i < namesList.length; i += 200) {
          const nameChunk = namesList.slice(i, i + 200);
          const resp = await fetchEstatePaged_(() => queryBuilderFactory(nameChunk), orderCol);
          if (Array.isArray(resp?.data)) combined.push(...resp.data);
        }
        return { data: combined };
      };

      const probePureRelUpdates_ = async (namesList) => {
        if (!Array.isArray(namesList) || namesList.length === 0) return [];
        const allProbeTables = [
          ...new Set([
            ...CLIENT_PROBE_TABLES_BY_KIND.jobs,
            ...CLIENT_PROBE_TABLES_BY_KIND.invoices,
            ...CLIENT_PROBE_TABLES_BY_KIND.expenses,
          ]),
        ];
        const maxForKind = (byTable, kind) => {
          let best = 0;
          for (const tbl of CLIENT_PROBE_TABLES_BY_KIND[kind] || []) {
            const ms = byTable.get(tbl) || 0;
            if (ms > best) best = ms;
          }
          return best;
        };
        return mapWithConcurrency(namesList, 8, async (cName) => {
          const cRow = supabaseClientRowByName.get(cName);
          if (!cRow?.id) return { clientName: cName, jobsMs: 0, invoiceMs: 0, expenseMs: 0 };
          const { byTable } = await fetchLatestRelationalUpdatedAtByTable(
            supabase,
            cRow.id,
            allProbeTables
          );
          return {
            clientName: cName,
            clientId: cRow.id,
            jobsMs: maxForKind(byTable, "jobs"),
            invoiceMs: maxForKind(byTable, "invoices"),
            expenseMs: maxForKind(byTable, "expenses"),
          };
        });
      };

      const [estateCfgMap, { data: reconPeriodRows }, pureRelStamps] = await Promise.all([
        loadEstateConnectorConfigsMap(supabase, candidateNames).catch(() => new Map()),
        fetchEstateChunkedByClients_(
          candidateNames,
          (chunk) =>
            supabase
              .from("bank_recon_periods")
              .select("client_name, updated_at")
              .in("client_name", chunk),
          "id"
        ),
        probePureRelUpdates_(candidateNames),
      ]);
      const nativeSyncCfgMeta = [...estateCfgMap.values()];
      const reconCfgRows = [];

      const tkiByClient = new Map();
      const kiByClient = new Map();
      const dcaByClient = new Map();
      const crmListByClient = new Map();
      for (const cfg of nativeSyncCfgMeta || []) {
        if (!cfg.client_name) continue;
        if (Array.isArray(cfg.crm_list_config?.headerRows) && cfg.crm_list_config.headerRows.length > 0) {
          crmListByClient.set(cfg.client_name, cfg.crm_list_config.headerRows);
        }
      }

      if (candidateNames.length > 0) {
        try {
          const { loadTenantKeyInfo, patchMasterGridsFromTenantKeyInfo } = await import("./tenantKeyInfoService.js");
          await mapWithConcurrency(candidateNames, 8, async (cName) => {
            const cRow = supabaseClientRowByName.get(cName);
            if (!cRow?.id) return;
            const tki = await loadTenantKeyInfo(cRow.id, { supabase }).catch(() => null);
            if (tki) {
              tkiByClient.set(cName, tki);
              const patched = patchMasterGridsFromTenantKeyInfo(tki);
              if (Array.isArray(patched?.masterKeyInfoGrid) && patched.masterKeyInfoGrid.length > 0) {
                kiByClient.set(cName, patched.masterKeyInfoGrid);
              }
              if (Array.isArray(patched?.dataChgAlertGrid) && patched.dataChgAlertGrid.length > 0) {
                dcaByClient.set(cName, patched.dataChgAlertGrid);
              }
            }
          });
        } catch { }
      }

      const maxClientJobsUpdatedByClient = new Map();
      const maxInvoiceSheetsUpdatedByClient = new Map();
      const maxExpenseSheetsUpdatedByClient = new Map();
      for (const stamp of pureRelStamps || []) {
        if (stamp.jobsMs > (maxClientJobsUpdatedByClient.get(stamp.clientName) || 0)) {
          maxClientJobsUpdatedByClient.set(stamp.clientName, stamp.jobsMs);
        }
        if (stamp.invoiceMs > (maxInvoiceSheetsUpdatedByClient.get(stamp.clientName) || 0)) {
          maxInvoiceSheetsUpdatedByClient.set(stamp.clientName, stamp.invoiceMs);
        }
        if (stamp.expenseMs > (maxExpenseSheetsUpdatedByClient.get(stamp.clientName) || 0)) {
          maxExpenseSheetsUpdatedByClient.set(stamp.clientName, stamp.expenseMs);
        }
      }
      for (const r of [...(reconCfgRows || []), ...(reconPeriodRows || [])]) {
        if (!r.client_name) continue;
        const ms = r.updated_at ? new Date(r.updated_at).getTime() : 0;
        if (Number.isNaN(ms) || ms <= 0) continue;
        if (ms > (maxExpenseSheetsUpdatedByClient.get(r.client_name) || 0)) {
          maxExpenseSheetsUpdatedByClient.set(r.client_name, ms);
        }
      }

      for (let i = 0; i < dueCandidates.length; i += 4) {
        const batch = dueCandidates.slice(i, i + 4);
        await Promise.allSettled(
          batch.map(async (item) => {
            const cRow = supabaseClientRowByName.get(item.clientName);
            if (!cRow) return;
            const ctx = {
              clientName: item.clientName,
              masterSheetId: cRow.master_sheet_id || "",
              clientSheetId: cRow.client_sheet_id || "",
              reconSheetId: cRow.recon_sheet_id || "",
            };
            const tki = tkiByClient.get(item.clientName) || null;
            const keyInfoGrid = kiByClient.get(item.clientName) || [];
            const crmListGrid = crmListByClient.get(item.clientName) || [];
            const dcaGrid = dcaByClient.get(item.clientName) || [];
            const nextFlags = { ...(item.flags && typeof item.flags === "object" ? item.flags : {}) };
            const schedPatch = {};
            let hasScheduleUpdate = false;

            for (const acctCfg of [
              {
                type: "invoice",
                label: "Invoice",
                flagKey: "inv_preflight",
                runCol: "last_inv_run",
                maxLocalUpdatedMs: maxInvoiceSheetsUpdatedByClient.get(item.clientName) || maxClientJobsUpdatedByClient.get(item.clientName) || 0,
              },
              {
                type: "expense",
                label: "Expense",
                flagKey: "exp_preflight",
                runCol: "last_exp_run",
                maxLocalUpdatedMs: maxExpenseSheetsUpdatedByClient.get(item.clientName) || 0,
              },
            ]) {
              if (!item.types.includes(acctCfg.type)) continue;
              const pfRes = await evaluateScheduledAccountingPreflight({
                ctx,
                sequence: acctCfg.type,
                schedRow: item.sched,
                tki,
                keyInfoGrid,
                dcaGrid,
                maxLocalUpdatedMs: acctCfg.maxLocalUpdatedMs,
              });
              if (pfRes.decision === "skip_unchanged") {
                const nowIso = new Date().toISOString();
                item.types = item.types.filter((t) => t !== acctCfg.type);
                schedPatch[acctCfg.runCol] = nowIso;
                nextFlags[acctCfg.flagKey] = {
                  ...(nextFlags[acctCfg.flagKey] || {}),
                  lastCheckedAt: nowIso,
                  lastSkippedAt: nowIso,
                  lastOutcome: "unchanged_skipped",
                };
                hasScheduleUpdate = true;
                console.log(
                  `[${acctCfg.label} Preflight] ${item.clientName} (${pfRes.probe?.tool || "Accounting"}): No changes detected — skipped full ${acctCfg.type} sync.`
                );
                preflightSkips.push({
                  clientName: item.clientName,
                  mode: "supabase_preflight_skip",
                  types: [acctCfg.type],
                  success: true,
                  skippedUnchanged: true,
                });
              }
            }

            if (item.types.includes("crm")) {
              const pfRes = await evaluateScheduledCrmPreflight({
                ctx,
                schedRow: item.sched,
                tki,
                keyInfoGrid,
                crmListGrid,
                dcaGrid,
                maxClientJobsUpdatedMs: maxClientJobsUpdatedByClient.get(item.clientName) || 0,
              });

              if (pfRes.decision === "skip_unchanged") {
                const nowIso = new Date().toISOString();
                item.types = item.types.filter((t) => t !== "crm");
                if (nextFlags.crm_preflight?.pendingRecomputeRetry && cRow?.id) {
                  try {
                    const { recalculateClientPureRelational } = await import("./calcEngine/pureRelationalCalcEngine.js");
                    // multi-tenant-recalc-loop-ok: scheduled sync sweep across distinct clients
                    await recalculateClientPureRelational({
                      clientId: cRow.id,
                      clientName: item.clientName,
                      persist: true,
                    });
                    schedPatch.last_crm_run = nowIso;
                    invalidateMasterEngineCache(item.clientName, "client", null, { invalidateSheetContext: false });
                    nextFlags.crm_preflight = {
                      ...(nextFlags.crm_preflight || {}),
                      pendingRecomputeRetry: false,
                      lastRecomputeError: null,
                      lastCheckedAt: nowIso,
                      lastOutcome: "recompute_retry_succeeded",
                    };
                    const clearedTrack = applySequenceErrorTrackingToScheduleFlags({
                      prevFlags: nextFlags,
                      isAutomated: true,
                      outcomesBySeq: { crm: { hadError: false } },
                      nowIso,
                    });
                    nextFlags.consecutive_sync_errors = clearedTrack.consecutive_sync_errors;
                    nextFlags.auto_paused_seqs = clearedTrack.auto_paused_seqs;
                    nextFlags.last_seq_status = clearedTrack.last_seq_status;
                    await insertExecutionLogEntry(
                      { clientId: cRow.id, clientName: item.clientName, syncOrchestratorMode: "native" },
                      {
                        executedAt: nowIso,
                        functionName: "runAgencyAutomator (CRM Recompute Retry)",
                        triggerSource: "Scheduled (cron)",
                        status: "Completed",
                        summary: "CRM: Deferred financial recompute retry succeeded (unchanged CRM source skipped)",
                        transcript: `[${nowIso.slice(11, 23)}] [INFO] Financial recompute succeeded without re-ingesting CRM.`,
                      }
                    ).catch(() => { });
                    preflightSkips.push({
                      clientName: item.clientName,
                      mode: "supabase_recompute_retry_only",
                      types: ["crm"],
                      success: true,
                      skippedUnchanged: true,
                    });
                  } catch (retryErr) {
                    const retryErrTrack = applySequenceErrorTrackingToScheduleFlags({
                      prevFlags: nextFlags,
                      isAutomated: true,
                      outcomesBySeq: { crm: { hadError: true, errorSummary: retryErr?.message || "Recompute retry failed" } },
                      nowIso,
                    });
                    nextFlags.consecutive_sync_errors = retryErrTrack.consecutive_sync_errors;
                    nextFlags.auto_paused_seqs = retryErrTrack.auto_paused_seqs;
                    nextFlags.last_seq_status = retryErrTrack.last_seq_status;
                    nextFlags.crm_preflight = {
                      ...(nextFlags.crm_preflight || {}),
                      pendingRecomputeRetry: true,
                      lastCheckedAt: nowIso,
                      lastOutcome: "recompute_retry_failed",
                      lastRecomputeError: String(retryErr?.message || retryErr).slice(0, 240),
                    };
                    await insertExecutionLogEntry(
                      { clientId: cRow.id, clientName: item.clientName, syncOrchestratorMode: "native" },
                      {
                        executedAt: nowIso,
                        functionName: "runAgencyAutomator (CRM Recompute Retry)",
                        triggerSource: "Scheduled (cron)",
                        status: "Failed",
                        summary: `CRM: Error: Deferred financial recompute retry failed - ${String(retryErr?.message || retryErr).slice(0, 180)}`,
                        transcript: `[${nowIso.slice(11, 23)}] [ERROR] ${String(retryErr?.message || retryErr)}`,
                      }
                    ).catch(() => { });
                    preflightSkips.push({
                      clientName: item.clientName,
                      mode: "supabase_recompute_retry_only",
                      types: ["crm"],
                      success: false,
                      error: retryErr?.message || "Recompute retry failed",
                    });
                  }
                  hasScheduleUpdate = true;
                } else {
                  nextFlags.crm_preflight = {
                    ...(nextFlags.crm_preflight || {}),
                    lastCheckedAt: nowIso,
                    lastSkippedAt: nowIso,
                    lastOutcome: "unchanged_skipped",
                  };
                  hasScheduleUpdate = true;
                  console.log(
                    `[CRM Preflight] ${item.clientName} (${pfRes.probe?.tool || "CRM"}): No changes detected — skipped full CRM sync.`
                  );
                  preflightSkips.push({
                    clientName: item.clientName,
                    mode: "supabase_preflight_skip",
                    types: ["crm"],
                    success: true,
                    skippedUnchanged: true,
                  });
                }
              } else if (pfRes.decision === "defer_quiet_window") {
                const nowIso = new Date().toISOString();
                item.types = item.types.filter((t) => t !== "crm");
                nextFlags.crm_preflight = {
                  ...(nextFlags.crm_preflight || {}),
                  lastCheckedAt: nowIso,
                  lastOutcome: "deferred_quiet_window",
                  observedModifiedAt: pfRes.probe?.modifiedIso || null,
                };
                hasScheduleUpdate = true;
                console.log(
                  `[CRM Preflight] ${item.clientName} (${pfRes.probe?.tool || "Spreadsheet"}): Edited recently (${pfRes.reason}) — deferring until 60s quiet window settles.`
                );
                preflightSkips.push({
                  clientName: item.clientName,
                  mode: "supabase_preflight_defer",
                  types: ["crm"],
                  success: true,
                  deferredQuietWindow: true,
                });
              }
            }

            if (hasScheduleUpdate) {
              item.flags = nextFlags;
              try {
                const { error: preflightSchedErr } = await supabase
                  .from("sync_schedules")
                  .update({ ...schedPatch, flags: nextFlags })
                  .eq("client_name", item.clientName);
                if (preflightSchedErr) {
                  console.warn(`[dispatchDueNativeMasterSyncs] Failed updating preflight schedule state for ${item.clientName}:`, preflightSchedErr.message);
                }
              } catch (preflightCatchErr) {
                console.warn(`[dispatchDueNativeMasterSyncs] Failed updating preflight schedule state for ${item.clientName}:`, preflightCatchErr?.message || preflightCatchErr);
              }
            }
          })
        );
      }
    }

    const queue = [];
    for (const item of dueCandidates) {
      if (!item.types || item.types.length === 0) continue;
      const scores = Object.values(item.scoreByType || {});
      const maxOverdueScore = scores.length > 0 ? Math.max(...scores) : 1;
      queue.push({
        clientName: item.clientName,
        types: item.types,
        flags: item.flags,
        scoreByType: item.scoreByType || {},
        maxOverdueScore,
        oldestLastRunMs: Number.isFinite(item.oldestLastRunMs) ? item.oldestLastRunMs : 0,
        syncType: item.types.length === 3 ? "all" : item.types.length === 1 ? item.types[0] : "all",
      });
    }

    // Prioritize most-overdue clients first so slow reconciliations never starve other tenants
    queue.sort((a, b) => {
      if (b.maxOverdueScore !== a.maxOverdueScore) {
        return b.maxOverdueScore - a.maxOverdueScore;
      }
      return a.oldestLastRunMs - b.oldestLastRunMs;
    });

    const results = [];

    if (sheetSignals.length > 0) {
      const { getSheetsClient } = await import("./sheetsClient.js");
      const rawSheets = await getSheetsClient("background");
      for (const sig of sheetSignals) {
        const tsIso = new Date().toISOString();
        const batchData = [];
        const schedPatch = {};
        if (sig.types.includes("invoice")) {
          batchData.push({ range: "DataChgAlert!Z2", values: [[tsIso]] });
          schedPatch.last_inv_run = tsIso;
          schedPatch.inv_status = "OK: Signal Sent";
        }
        if (sig.types.includes("crm")) {
          batchData.push({ range: "DataChgAlert!Z3", values: [[tsIso]] });
          schedPatch.last_crm_run = tsIso;
          schedPatch.crm_status = "OK: Signal Sent";
        }
        if (sig.types.includes("expense")) {
          batchData.push({ range: "DataChgAlert!Z4", values: [[tsIso]] });
          schedPatch.last_exp_run = tsIso;
          schedPatch.exp_status = "OK: Signal Sent";
        }
        try {
          await rawSheets.spreadsheets.values.batchUpdate({
            spreadsheetId: sig.masterSheetId,
            _bypassSupabaseVirtualSheet: true,
            requestBody: {
              valueInputOption: "USER_ENTERED",
              data: batchData,
            },
          });
          const { error: sigSchedErr } = await supabase.from("sync_schedules").update(schedPatch).eq("client_name", sig.clientName);
          if (sigSchedErr) {
            throw new Error(`Failed updating sync_schedules after sheet signal for ${sig.clientName}: ${sigSchedErr.message}`);
          }
          results.push({ clientName: sig.clientName, mode: "sheet", types: sig.types, success: true });
        } catch (sigErr) {
          console.warn(`dispatchDueNativeMasterSyncs: Sheet signal error for ${sig.clientName}:`, sigErr.message);
          results.push({ clientName: sig.clientName, mode: "sheet", types: sig.types, success: false, error: sigErr.message });
        }
      }
    }

    if (queue.length === 0) {
      if (results.length === 0 && preflightSkips.length === 0) {
        console.log("dispatchDueNativeMasterSyncs: No syncs currently due.");
      }
      return {
        dispatched: results.length,
        skippedUnchanged: preflightSkips.length,
        syncs: [...results, ...preflightSkips],
        syncedClientNames: [...new Set(results.filter((r) => r?.success && r?.clientName).map((r) => r.clientName))],
      };
    }

    console.log(
      `dispatchDueNativeMasterSyncs: Found ${queue.length} Supabase client job(s) due. Dispatching with concurrency ${maxConcurrency}...`
    );

    const headers = {
      "Content-Type": "application/json",
      ...(cronSecret ? { "x-cron-secret": cronSecret } : {}),
      ...(bypassToken ? { "x-vercel-protection-bypass": bypassToken } : {}),
    };

    const runChunk = async (clientName, chunkTypes, chunkSyncType) => {
      try {
        if (baseUrl) {
          const res = await fetch(`${baseUrl}/api/pma/master-engine`, {
            method: "POST",
            headers,
            redirect: "manual",
            body: JSON.stringify({
              action: "run_native_sync",
              clientName,
              syncType: chunkSyncType,
              types: chunkTypes,
              skipAlertsRefresh: true,
              secret: cronSecret,
            }),
          });
          const json = await res.json().catch(() => ({}));
          return {
            types: chunkTypes,
            success: Boolean(res.ok && json.success),
            error: json.error || (!res.ok ? `HTTP ${res.status}` : null),
          };
        }
        const { getSheetsClient } = await import("./sheetsClient.js");
        const sheets = await getSheetsClient("background");
        await runNativeMasterSync({
          sheets,
          clientName,
          syncType: chunkSyncType,
          types: chunkTypes,
          userEmail,
        });
        return { types: chunkTypes, success: true, error: null };
      } catch (err) {
        return { types: chunkTypes, success: false, error: err.message };
      }
    };

    const executeItem = async (item) => {
      const itemStart = Date.now();
      const baseFlags = item.flags && typeof item.flags === "object" ? item.flags : {};
      const { error: execInFlightErr } = await supabase
        .from("sync_schedules")
        .update({
          flags: {
            ...baseFlags,
            in_flight_since: new Date().toISOString(),
            in_flight_seqs: item.types,
          },
        })
        .eq("client_name", item.clientName);
      if (execInFlightErr) {
        console.warn(`[dispatchDueNativeMasterSyncs] Failed stamping in_flight flags for ${item.clientName}:`, execInFlightErr.message);
      }

      const shouldSplitExpense = item.types.includes("expense") && item.types.length > 1;
      if (shouldSplitExpense) {
        const nonExpTypes = item.types.filter((t) => t !== "expense");
        const firstSyncType = nonExpTypes.length === 1 ? nonExpTypes[0] : "all";
        const firstRes = await runChunk(item.clientName, nonExpTypes, firstSyncType);
        const secondRes = await runChunk(item.clientName, ["expense"], "expense");
        const ok = firstRes.success && secondRes.success;
        if (!ok) {
          await clearInFlightFlagsSafe_(supabase, item.clientName, baseFlags);
        }
        results.push({
          ...item,
          success: ok,
          durationMs: Date.now() - itemStart,
          error: [firstRes.error, secondRes.error].filter(Boolean).join("; ") || null,
          phases: [firstRes, secondRes],
        });
        return;
      }

      const singleRes = await runChunk(item.clientName, item.types, item.syncType);
      if (!singleRes.success) {
        await clearInFlightFlagsSafe_(supabase, item.clientName, baseFlags);
      }
      results.push({
        ...item,
        success: singleRes.success,
        durationMs: Date.now() - itemStart,
        error: singleRes.error,
      });
    };

    if (baseUrl) {
      const maxActiveWorkers = Math.max(1, Number(maxConcurrency) || 6);
      const availableSlots = Math.max(0, maxActiveWorkers - activeInFlightCount);
      const dispatchBatch = queue.slice(0, availableSlots);
      console.log(
        `dispatchDueNativeMasterSyncs: Found ${queue.length} Supabase client job(s) due (${activeInFlightCount} in-flight, dispatching ${dispatchBatch.length} via async fan-out)...`
      );

      const dispatchAsyncItem = async (item) => {
        const itemStart = Date.now();
        const baseFlags = item.flags && typeof item.flags === "object" ? item.flags : {};

        // Isolate expense reconciliation into its own 300s Lambda when multiple sequences are due
        let dispatchTypes = item.types;
        let dispatchSyncType = item.syncType;
        if (item.types.includes("expense") && item.types.length > 1) {
          const nonExpTypes = item.types.filter((t) => t !== "expense");
          const expScore = item.scoreByType?.expense || 0;
          const nonExpMaxScore = Math.max(...nonExpTypes.map((t) => item.scoreByType?.[t] || 0));
          if (expScore > nonExpMaxScore * 1.5) {
            dispatchTypes = ["expense"];
            dispatchSyncType = "expense";
          } else {
            dispatchTypes = nonExpTypes;
            dispatchSyncType = nonExpTypes.length === 1 ? nonExpTypes[0] : "all";
          }
        }

        const flagPatchRes = await patchSyncScheduleFlagsAtomically(
          item.clientName,
          {
            in_flight_since: new Date().toISOString(),
            in_flight_seqs: dispatchTypes,
          },
          { supabase }
        );
        if (!flagPatchRes?.ok && flagPatchRes?.error) {
          console.warn(`[dispatchDueNativeMasterSyncs] Failed stamping dispatch in_flight flags for ${item.clientName}:`, flagPatchRes.error.message);
        }

        try {
          const res = await fetch(`${baseUrl}/api/pma/master-engine`, {
            method: "POST",
            headers,
            redirect: "manual",
            body: JSON.stringify({
              action: "run_native_sync",
              clientName: item.clientName,
              syncType: dispatchSyncType,
              types: dispatchTypes,
              skipAlertsRefresh: true,
              asyncDispatch: true,
              secret: cronSecret,
            }),
          });
          const json = await res.json().catch(() => ({}));
          const ok = Boolean((res.status === 202 || res.ok) && json.success);
          if (!ok) {
            await clearInFlightFlagsSafe_(supabase, item.clientName, baseFlags);
          }
          results.push({
            clientName: item.clientName,
            types: dispatchTypes,
            asyncDispatch: true,
            success: ok,
            durationMs: Date.now() - itemStart,
            error: json.error || (!res.ok && res.status !== 202 ? `HTTP ${res.status}` : null),
          });
        } catch (dispErr) {
          await clearInFlightFlagsSafe_(supabase, item.clientName, baseFlags);
          results.push({
            clientName: item.clientName,
            types: dispatchTypes,
            asyncDispatch: true,
            success: false,
            durationMs: Date.now() - itemStart,
            error: dispErr.message,
          });
        }
      };

      for (let i = 0; i < dispatchBatch.length; i++) {
        if (i > 0) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          await yieldIfInteractiveTrafficActive_({ maxWaitMs: 1500 });
        }
        await dispatchAsyncItem(dispatchBatch[i]);
      }

      return {
        dispatched: dispatchBatch.length + sheetSignals.length,
        queuedRemaining: Math.max(0, queue.length - dispatchBatch.length),
        skippedUnchanged: preflightSkips.length,
        syncs: [...results, ...preflightSkips],
        syncedClientNames: [...new Set(results.filter((r) => r?.success && r?.clientName).map((r) => r.clientName))],
      };
    }

    for (let i = 0; i < queue.length; i += maxConcurrency) {
      if (i > 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        await yieldIfInteractiveTrafficActive_();
      }
      const chunk = queue.slice(i, i + maxConcurrency);
      await Promise.allSettled(chunk.map(executeItem));
    }

    return {
      dispatched: queue.length + sheetSignals.length,
      skippedUnchanged: preflightSkips.length,
      syncs: [...results, ...preflightSkips],
      syncedClientNames: [...new Set(results.filter((r) => r?.success && r?.clientName).map((r) => r.clientName))],
    };
  } finally {
    if (lockAcquired && redisClient?.isOpen) {
      await redisClient.del(lockKey).catch(() => { });
    }
  }
}

const AMD_ACTION_CONFIG = {
  pull_invoices: {
    fnName: "PullInvoicesBasedOn",
    label: "Pull invoices",
  },
  pull_expenses: {
    fnName: "syncAccountingDataToSheet",
    label: "Pull expenses",
  },
  pull_crm: {
    fnName: "PullCRMBasedOn",
    label: "Pull CRM",
  },
  pull_pl: {
    fnName: "PullPLBasedOn",
    label: "Pull P&L",
  },
  expenses_gap_check: {
    fnName: "runManualEntryAndGapScan",
    label: "Run expenses gap check",
  },
  invoices_gap_check: {
    fnName: "runManualInvoiceGapScan",
    label: "Run invoices gap check",
  },
  retainer_fix: {
    fnName: "RetainerInvoiceFix",
    label: "Run retainer fix",
  },
  pull_outgoings_notes: {
    fnName: "refreshOutgoingsAndUI",
    label: "Pull outgoings notes metadata",
  },
};

/**
 * Executes an individual AMD Master command purely natively in Supabase/Node.
 */
export async function runNativeMasterAmdAction({
  sheets,
  clientName = "APPTEST",
  amdAction = "",
  userEmail = "Admin",
  dryRun = false,
  forceOverwrite = false,
}) {
  const cfg = AMD_ACTION_CONFIG[amdAction];
  if (!cfg) {
    throw new Error(`Unsupported AMD action: ${amdAction}`);
  }
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const startMs = Date.now();
  const metrics = {};
  let rawResult = null;
  try {
    const persistToDb = !dryRun;
    if (amdAction === "pull_invoices") {
      rawResult = await pullNativeAccountingInvoices(ctx, { persistToDb });
      if (!rawResult?.success) throw new Error(rawResult?.lastError || "Native invoice pull failed");
      metrics.rowsCount = rawResult?.rowsCount ?? 0;
    } else if (amdAction === "pull_expenses") {
      rawResult = await pullNativeAccountingDirectCosts(ctx, { persistToDb });
      if (!rawResult?.success) throw new Error(rawResult?.lastError || "Native direct cost pull failed");
      metrics.rowsCount = rawResult?.rowsCount ?? 0;
      if (!dryRun && Array.isArray(rawResult.allExpenseData)) {
        await syncExpenseTransactionBreakdownDirect(ctx, {
          sheets,
          injectedExpenseRows: rawResult.allExpenseData,
          dryRun,
        }).catch(() => { });
      }
    } else if (amdAction === "pull_crm") {
      rawResult = await pullNativeCrmDeals(ctx, { persistToDb, forceOverwrite: Boolean(forceOverwrite) });
      if (!rawResult?.success && !rawResult?.blocked) {
        throw new Error(rawResult?.lastError || "Native CRM pull failed");
      }
      metrics.rowsCount = rawResult?.rowsCount ?? Math.max(0, (rawResult?.nextGrid?.length || 1) - 1);
    } else if (amdAction === "pull_pl") {
      rawResult = await pullNativeProfitAndLoss(ctx, { persistToDb });
      metrics.categoriesCount = rawResult?.rowsCount ?? 0;
      if (persistToDb && !dryRun && rawResult?.success) {
        await pullNativeBalanceSheetSnapshots(ctx, { persistToDb: true, force: false }).catch((bsErr) =>
          console.warn("[CrossCheck BS Sync] pull_pl:", bsErr?.message || bsErr)
        );
      }
    } else if (amdAction === "pull_outgoings_notes") {
      rawResult = await pullOutgoingsNotesDirect(ctx, { sheets, dryRun });
      if (!rawResult?.success) throw new Error(rawResult?.error || "Pull outgoings notes failed");
      metrics.notesCount = rawResult?.notesCount ?? 0;
    } else if (amdAction === "invoices_gap_check") {
      rawResult = await runManualInvoiceGapScanDirect(ctx, { sheets, dryRun });
      if (rawResult?.hasError) throw new Error(rawResult?.error || "Invoices gap check failed");
      if (String(ctx?.comparisonExecMode || "").toLowerCase() === "relational") {
        const disc = await loadRelationalDiscrepancies(ctx, { domain: "inv", side: "meta" }).catch(() => null);
        metrics.staleUnsentCount = disc?.meta?.app_snapshot?.staleUnsentCount ?? 0;
      }
    } else if (amdAction === "expenses_gap_check") {
      rawResult = await runManualExpenseGapScanDirect(ctx, { sheets, dryRun });
      if (rawResult?.hasError) throw new Error(rawResult?.error || "Expenses gap check failed");
      if (String(ctx?.comparisonExecMode || "").toLowerCase() === "relational") {
        const disc = await loadRelationalDiscrepancies(ctx, { domain: "dir", side: "meta" }).catch(() => null);
        metrics.unreconciledGaps = disc?.meta?.app_snapshot?.unreconGapCount ?? 0;
        metrics.placeholderEntries = disc?.meta?.app_snapshot?.manualEntryCount ?? 0;
      }
    } else if (amdAction === "retainer_fix") {
      rawResult = await runRetainerInvoiceFixDirect(ctx, { sheets, dryRun });
      if (rawResult?.hasError) throw new Error(rawResult?.error || "Retainer audit failed");
      metrics.fixesCount = rawResult?.count ?? 0;
    }

    const durationMs = Date.now() - startMs;
    const summaryText = `${cfg.label} completed in ${(durationMs / 1000).toFixed(1)}s`;
    if (!dryRun) {
      await recordNativeExecutionLogSafe_(ctx, {
        fnName: cfg.fnName,
        triggerSource: `Manual (${userEmail})`,
        startMs,
        summary: summaryText,
      });
      if (amdAction === "pull_crm" && ctx.clientName === "Beyond the Blueprint") {
        await syncBeyondTheBlueprintConversations_({ ctx, sheets });
      }
      markMasterComparisonsFresh(ctx.clientName);
      await invalidateClientActivityCache(ctx.clientName).catch(() => { });
    }
    const comparisons = await summarizeComparisonsDirect_(ctx);
    return {
      success: true,
      clientName: ctx.clientName,
      amdAction,
      fnName: cfg.fnName,
      actionLabel: cfg.label,
      durationMs,
      uiAlerts: rawResult?.blocked && rawResult?.lastError ? [rawResult.lastError] : [],
      metrics,
      comparisons,
      rawResult: rawResult && typeof rawResult === "object" ? rawResult : null,
    };
  } catch (nativeErr) {
    if (!dryRun) {
      await recordNativeExecutionLogSafe_(ctx, {
        fnName: cfg.fnName,
        triggerSource: `Manual (${userEmail})`,
        startMs,
        status: "Failed",
        summary: `Error: ${nativeErr.message}`,
      });
      await invalidateClientActivityCache(ctx.clientName).catch(() => { });
    }
    throw nativeErr;
  }
}
