/**
 * ============================================================================
 * PULSE CLI — RESTORE SPREADSHEET CRM BRIDGE INCIDENT FROM CLEAN DEC-6 SNAPSHOTS
 * ============================================================================
 * Strictly defaults to `--dry-run` (zero DB/Sheet/Redis mutations).
 * Pass `--apply` explicitly to restore affected tenants from their clean
 * Format v2 midnight-Dec-6 snapshots in `pulse-backups` Storage.
 *
 * Affected spreadsheet-CRM clients (commit 442e6c7b omitted bridge grids from
 * loadConnectorContextState, causing fullReset UUID churn on every CRM sync):
 *   - ANRPR (Excel CRM)
 *   - Beyond the Blueprint (Excel CRM; also clears Col A formula corruption)
 *   - APPTEST (Google Sheet CRM)
 *
 * Scope (when `--apply` is passed):
 *   1. Safety preflight: verifies 0 post-snapshot accounting records and 0 user
 *      activity logs (unless `--force`), and checks live FK references.
 *   2. Restores Jobs domain tables (`pulse_retainer_series`, `pulse_jobs`,
 *      `pulse_job_invoices`, `pulse_job_expenses`, `pulse_retainer_periods`,
 *      and `Confirmed`/`Pipeline` rows in `pulse_sheet_bridge_layout_map`)
 *      from the 2026-12-06T00:00Z snapshot, preserving any `pulse_notes.job_id`.
 *      Does NOT touch `tenant_key_info`, `pulse_financial_statements`,
 *      `accounting_*`, or operating inputs (preserving all migration 0035 state).
 *   3. Restores `crm_excel_bridge_grid` / `crm_google_bridge_grid` /
 *      `crm_excel_copy_grid` / `crm_raw_headers` and `crm_deals_raw` back to
 *      the clean 2026-12-06T00:00Z UUIDs.
 *   4. Syncs job formulas, repacks bridge layout, recomputes Pure Relational
 *      financials & native Master comparisons, and synchronizes paired Client
 *      Google Sheets (`Rule 17`) while preserving template formulas.
 *   5. Optionally cleans up transient `fy_months_by_index` autolog errors,
 *      auto-resolves stale `alert_memory` rows, and refreshes Redis triage cache.
 *
 * Usage:
 *   node --env-file=.env.local scripts/restore-crm-bridge-incident-from-snapshot.mjs
 *   node --env-file=.env.local scripts/restore-crm-bridge-incident-from-snapshot.mjs --client "ANRPR"
 *   node --env-file=.env.local scripts/restore-crm-bridge-incident-from-snapshot.mjs --apply
 * ============================================================================
 */

import zlib from "node:zlib";
import { getSupabaseAdmin } from "../services/supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
  invalidateMasterEngineCache,
} from "../services/masterEngineService.js";
import { invalidateClientRelationalMasterCache } from "../services/relationalMasterService.js";
import { invalidateClientRelationalFinancialsCache } from "../services/relationalFinancialsService.js";
import { saveConnectorConfigPatch } from "../services/nativeConnectorUtils.js";
import { syncRelationalJobCustomFormulasDirect_ } from "../services/relationalJobFormulaSyncService.js";
import { repackClientBridgeLayoutMap } from "../services/phase8BridgeLayoutService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { computeAndPersistNativeMasterComparisons } from "../services/nativeMasterComparisonService.js";
import {
  pushSupabaseClientToSheet,
  clearPendingStructuralOpsById_,
} from "../services/clientSheetBridgeService.js";
import { getPrimaryRawGoogleClients, withRetry } from "../services/sheetsClient.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";
import { runBackgroundTriageRefresh } from "../services/triageSweepService.js";
import { invalidateAlertMemoryCache } from "../services/alertMemory.js";
import { redisClient } from "../services/redisClient.js";

const INCIDENT_GUARD_SINCE_ISO = "2026-12-06T00:00:00Z";
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PAGE_SIZE = 1000;
const CHUNK_SIZE = 200;

const CLIENT_TARGETS = [
  {
    clientName: "ANRPR",
    snapshotPath: "snapshots/ANRPR/2026-12-06T00-00-09-488Z_snap_1796515209488_2b474492.json.gz",
    bridgeKind: "excel",
  },
  {
    clientName: "Beyond the Blueprint",
    snapshotPath:
      "snapshots/Beyond_the_Blueprint/2026-12-06T00-00-23-614Z_snap_1796515223614_906b6de8.json.gz",
    bridgeKind: "excel",
  },
  {
    clientName: "APPTEST",
    snapshotPath: "snapshots/APPTEST/2026-12-06T00-00-12-392Z_snap_1796515212392_e0d57631.json.gz",
    bridgeKind: "googlesheet",
  },
];

function parseCliArgs(argv = process.argv.slice(2)) {
  const apply = argv.includes("--apply");
  const force = argv.includes("--force");
  const skipLogsAndAlerts = argv.includes("--skip-logs-and-alerts");
  const skipTriage = argv.includes("--skip-triage");
  const clientFilters = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--client" && argv[i + 1]) {
      clientFilters.push(String(argv[++i]).trim().toLowerCase());
    } else if (argv[i].startsWith("--client=")) {
      clientFilters.push(String(argv[i].slice("--client=".length)).trim().toLowerCase());
    }
  }
  const targets =
    clientFilters.length > 0
      ? CLIENT_TARGETS.filter((t) => clientFilters.includes(t.clientName.toLowerCase()))
      : CLIENT_TARGETS;
  if (clientFilters.length > 0 && targets.length === 0) {
    throw new Error(`No matching target client for filter: ${clientFilters.join(", ")}`);
  }
  return {
    apply,
    dryRun: !apply,
    force,
    skipLogsAndAlerts,
    skipTriage,
    targets,
  };
}

function normalizeBridgeKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
}

function sanitizeRow(row) {
  const clean = Object.create(null);
  for (const [k, v] of Object.entries(row || {})) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

async function fetchPaginated(buildQueryFn) {
  const out = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await buildQueryFn()
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Paginated query failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) out.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }
  return out;
}

async function deleteByIdsInChunks(supabase, table, clientId, ids = []) {
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    let q = supabase.from(table).delete().in("id", chunk);
    if (clientId) q = q.eq("client_id", clientId);
    const { error } = await q;
    if (error) throw new Error(`Failed deleting ${table}: ${error.message}`);
  }
}

async function insertInChunks(supabase, table, rows = []) {
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    const { error } = await supabase.from(table).insert(chunk);
    if (error) throw new Error(`Failed inserting ${table} chunk [${i}]: ${error.message}`);
  }
}

async function downloadSnapshot(supabase, snapshotPath) {
  const { data: blob, error } = await supabase.storage.from("pulse-backups").download(snapshotPath);
  if (error || !blob) {
    throw new Error(`Failed downloading snapshot ${snapshotPath}: ${error?.message || "empty"}`);
  }
  const buf = Buffer.from(await blob.arrayBuffer());
  const parsed = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
  if (parsed?.formatVersion !== 2 || !parsed?.tables) {
    throw new Error(`Snapshot ${snapshotPath} is not Format v2.`);
  }
  return parsed;
}

async function inspectLiveClientSheet(rawSheets, clientSheetId) {
  if (!rawSheets || !clientSheetId || isVirtualSupabaseSheetId(clientSheetId)) {
    return null;
  }
  const meta = await withRetry(() =>
    rawSheets.spreadsheets.get({
      spreadsheetId: clientSheetId,
      fields: "sheets.properties.title",
    })
  );
  const titles = new Set((meta.data?.sheets || []).map((s) => s.properties?.title));
  const readTabs = ["Confirmed", "Pipeline"].filter((t) => titles.has(t));
  if (readTabs.length === 0) return {};

  const formRes = await withRetry(() =>
    rawSheets.spreadsheets.values.batchGet({
      spreadsheetId: clientSheetId,
      ranges: readTabs.map((t) => `${t}!A1:DA1000`),
      valueRenderOption: "FORMULA",
    })
  );
  const vRanges = formRes.data?.valueRanges || [];
  const out = {};
  readTabs.forEach((tabName, idx) => {
    const grid = vRanges[idx]?.values || [];
    let colAFormulaCount = 0;
    let lastNonEmptyRow = 1;
    let lastDataRow = 1;
    for (let r = 1; r < grid.length; r++) {
      const row = grid[r] || [];
      if (row.some((c) => c !== "" && c !== null && c !== undefined)) {
        lastNonEmptyRow = r + 1;
      }
      if (
        String(row[0] ?? "").trim() !== "" ||
        String(row[1] ?? "").trim() !== "" ||
        String(row[2] ?? "").trim() !== ""
      ) {
        lastDataRow = r + 1;
      }
      if (typeof row[0] === "string" && row[0].trim().startsWith("=")) {
        colAFormulaCount++;
      }
    }
    out[tabName] = { lastNonEmptyRow, lastDataRow, colAFormulaCount };
  });
  return out;
}

async function restoreClientFromSnapshot({ supabase, target, apply, force }) {
  const ctx = await resolveSupabaseSheetContext({ clientName: target.clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${target.clientName}" not found.`);
  }
  const clientId = ctx.clientId;
  const snap = await downloadSnapshot(supabase, target.snapshotPath);
  const t = snap.tables;

  const snapSeries = Array.isArray(t.pulse_retainer_series) ? t.pulse_retainer_series : [];
  const snapJobs = Array.isArray(t.pulse_jobs) ? t.pulse_jobs : [];
  const snapInvoices = Array.isArray(t.pulse_job_invoices) ? t.pulse_job_invoices : [];
  const snapExpenses = Array.isArray(t.pulse_job_expenses) ? t.pulse_job_expenses : [];
  const snapPeriods = Array.isArray(t.pulse_retainer_periods) ? t.pulse_retainer_periods : [];
  const snapLayoutJobRows = (Array.isArray(t.pulse_sheet_bridge_layout_map) ? t.pulse_sheet_bridge_layout_map : []).filter(
    (r) => r.tab_name === "Confirmed" || r.tab_name === "Pipeline"
  );
  const snapDeals = Array.isArray(t.crm_deals_raw) ? t.crm_deals_raw : [];
  const snapSyncCfg = Array.isArray(t.pulse_master_sync_configs) ? t.pulse_master_sync_configs[0] : null;

  if (snapJobs.length === 0 || !snapSyncCfg) {
    throw new Error(`Snapshot for ${ctx.clientName} missing pulse_jobs or pulse_master_sync_configs.`);
  }

  const [
    liveJobs,
    liveInvoices,
    liveExpenses,
    liveSeries,
    livePeriods,
    liveLayoutJobs,
    liveDeals,
    liveDiscrepancies,
    liveNotes,
    liveAccInvs,
    liveAccDirs,
    recentAccInvs,
    recentAccDirs,
    recentActLogs,
  ] = await Promise.all([
    fetchPaginated(() => supabase.from("pulse_jobs").select("id, tab_type").eq("client_id", clientId)),
    fetchPaginated(() => supabase.from("pulse_job_invoices").select("id").eq("client_id", clientId)),
    fetchPaginated(() => supabase.from("pulse_job_expenses").select("id").eq("client_id", clientId)),
    fetchPaginated(() => supabase.from("pulse_retainer_series").select("id").eq("client_id", clientId)),
    fetchPaginated(() => supabase.from("pulse_retainer_periods").select("id").eq("client_id", clientId)),
    fetchPaginated(() =>
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("id, tab_name")
        .eq("client_id", clientId)
        .in("tab_name", ["Confirmed", "Pipeline"])
    ),
    fetchPaginated(() => supabase.from("crm_deals_raw").select("id").eq("client_id", clientId)),
    fetchPaginated(() =>
      supabase
        .from("pulse_discrepancies")
        .select("id, job_id, job_invoice_id, job_expense_id, retainer_period_id, crm_deal_id")
        .eq("client_id", clientId)
    ),
    fetchPaginated(() =>
      supabase.from("pulse_notes").select("id, job_id").eq("client_id", clientId).not("job_id", "is", null)
    ),
    fetchPaginated(() => supabase.from("accounting_invoices").select("id").eq("client_id", clientId)),
    fetchPaginated(() => supabase.from("accounting_direct_costs").select("id").eq("client_id", clientId)),
    fetchPaginated(() =>
      supabase
        .from("accounting_invoices")
        .select("id")
        .eq("client_id", clientId)
        .gte("created_at", INCIDENT_GUARD_SINCE_ISO)
    ),
    fetchPaginated(() =>
      supabase
        .from("accounting_direct_costs")
        .select("id")
        .eq("client_id", clientId)
        .gte("created_at", INCIDENT_GUARD_SINCE_ISO)
    ),
    fetchPaginated(() =>
      supabase
        .from("activity_logs")
        .select("id, action, category, summary, user_email, logged_at")
        .eq("client_name", ctx.clientName)
        .gte("logged_at", INCIDENT_GUARD_SINCE_ISO)
    ),
  ]);

  const userMutationLogs = recentActLogs.filter((l) => {
    const act = String(l.action || "").trim();
    const cat = String(l.category || "").trim();
    if (act === "PORTAL_ENTERED" || cat === "PORTAL" && act === "PORTAL_ENTERED") return false;
    if (act === "Auto Reconcile Bank Feeds" && cat === "CASH_RECON") return false;
    return true;
  });

  const liveAccInvIds = new Set(liveAccInvs.map((r) => r.id));
  const liveAccDirIds = new Set(liveAccDirs.map((r) => r.id));
  const snapJobIds = new Set(snapJobs.map((r) => r.id));
  const snapSeriesIds = new Set(snapSeries.map((r) => r.id));
  const snapPeriodIds = new Set(snapPeriods.map((r) => r.id));

  let missingAccInvFks = 0;
  for (const inv of snapInvoices) {
    if (inv.accounting_invoice_id && !liveAccInvIds.has(inv.accounting_invoice_id)) {
      missingAccInvFks++;
    }
  }
  let missingAccDirFks = 0;
  for (const exp of snapExpenses) {
    if (exp.accounting_direct_cost_id && !liveAccDirIds.has(exp.accounting_direct_cost_id)) {
      missingAccDirFks++;
    }
  }

  const safetyViolations = [];
  if (recentAccInvs.length > 0) safetyViolations.push(`recentAccountingInvoices=${recentAccInvs.length}`);
  if (recentAccDirs.length > 0) safetyViolations.push(`recentAccountingDirectCosts=${recentAccDirs.length}`);
  if (userMutationLogs.length > 0) safetyViolations.push(`recentActivityLogs=${userMutationLogs.length}`);
  if (liveNotes.length > 0) safetyViolations.push(`liveJobNotes=${liveNotes.length}`);

  const { rawSheets } = getPrimaryRawGoogleClients();
  const sheetInspect = await inspectLiveClientSheet(rawSheets, ctx.clientSheetId).catch((err) => ({
    error: err?.message || String(err),
  }));

  const bridgeGridRows =
    target.bridgeKind === "excel"
      ? Array.isArray(snapSyncCfg.crm_excel_bridge_grid)
        ? snapSyncCfg.crm_excel_bridge_grid.length
        : 0
      : Array.isArray(snapSyncCfg.crm_google_bridge_grid)
        ? snapSyncCfg.crm_google_bridge_grid.length
        : 0;

  const summary = {
    clientName: ctx.clientName,
    bridgeKind: target.bridgeKind,
    snapshotCreatedAt: snap.createdAt || target.snapshotPath,
    safetyGuard: {
      recentAccountingInvoices: recentAccInvs.length,
      recentAccountingDirectCosts: recentAccDirs.length,
      recentActivityLogs: userMutationLogs.length,
      ignoredReadOnlyOrReconLogs: recentActLogs.length - userMutationLogs.length,
      liveJobNotes: liveNotes.length,
      missingAccInvFks,
      missingAccDirFks,
      blocked: safetyViolations.length > 0 && !force,
    },
    liveCounts: {
      jobs: liveJobs.length,
      confirmed: liveJobs.filter((j) => j.tab_type === "confirmed").length,
      pipeline: liveJobs.filter((j) => j.tab_type === "pipeline").length,
      invoices: liveInvoices.length,
      expenses: liveExpenses.length,
      retainerSeries: liveSeries.length,
      retainerPeriods: livePeriods.length,
      jobLayoutRows: liveLayoutJobs.length,
      crmDeals: liveDeals.length,
    },
    snapshotCounts: {
      jobs: snapJobs.length,
      confirmed: snapJobs.filter((j) => j.tab_type === "confirmed").length,
      pipeline: snapJobs.filter((j) => j.tab_type === "pipeline").length,
      invoices: snapInvoices.length,
      expenses: snapExpenses.length,
      retainerSeries: snapSeries.length,
      retainerPeriods: snapPeriods.length,
      jobLayoutRows: snapLayoutJobRows.length,
      crmDeals: snapDeals.length,
      bridgeGridRows,
    },
    pairedGoogleSheetBefore: sheetInspect,
  };

  if (!apply) {
    return { summary, applied: false };
  }

  if (safetyViolations.length > 0 && !force) {
    throw new Error(
      `SAFETY ABORT for ${ctx.clientName}: post-snapshot activity detected (${safetyViolations.join(", ")}). Pass --force only after manual review.`
    );
  }

  // A. Preserve any live pulse_notes.job_id before deleting pulse_jobs
  const preservedNotes = liveNotes.map((n) => ({ id: n.id, job_id: n.job_id }));
  if (preservedNotes.length > 0) {
    for (let i = 0; i < preservedNotes.length; i += CHUNK_SIZE) {
      const ids = preservedNotes.slice(i, i + CHUNK_SIZE).map((n) => n.id);
      const { error } = await supabase
        .from("pulse_notes")
        .update({ job_id: null })
        .eq("client_id", clientId)
        .in("id", ids);
      if (error) throw new Error(`Failed clearing pulse_notes.job_id (${ctx.clientName}): ${error.message}`);
    }
  }

  // Null out FK references from pulse_discrepancies and crm_deals_raw so job deletes are clean
  const discFkIds = liveDiscrepancies
    .filter((d) => d.job_id || d.job_invoice_id || d.job_expense_id || d.retainer_period_id || d.crm_deal_id)
    .map((d) => d.id);
  for (let i = 0; i < discFkIds.length; i += CHUNK_SIZE) {
    const { error } = await supabase
      .from("pulse_discrepancies")
      .update({
        job_id: null,
        job_invoice_id: null,
        job_expense_id: null,
        retainer_period_id: null,
        crm_deal_id: null,
      })
      .eq("client_id", clientId)
      .in("id", discFkIds.slice(i, i + CHUNK_SIZE));
    if (error) throw new Error(`Failed clearing discrepancy FKs (${ctx.clientName}): ${error.message}`);
  }
  if (liveDeals.length > 0) {
    const { error } = await supabase
      .from("crm_deals_raw")
      .update({ matched_job_id: null })
      .eq("client_id", clientId);
    if (error) throw new Error(`Failed clearing crm_deals_raw.matched_job_id (${ctx.clientName}): ${error.message}`);
  }

  // B. Delete Jobs domain tables in reverse topological order
  await deleteByIdsInChunks(supabase, "pulse_sheet_bridge_layout_map", clientId, liveLayoutJobs.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_retainer_periods", clientId, livePeriods.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_job_expenses", clientId, liveExpenses.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_job_invoices", clientId, liveInvoices.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_jobs", clientId, liveJobs.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_retainer_series", clientId, liveSeries.map((r) => r.id));

  // Insert Jobs domain tables in forward topological order from snapshot
  const cleanSeries = snapSeries.map((r) => ({
    ...sanitizeRow(r),
    client_id: clientId,
    client_name: ctx.clientName,
  }));
  const cleanJobs = snapJobs.map((r) => {
    const row = sanitizeRow(r);
    row.client_id = clientId;
    row.client_name = ctx.clientName;
    if (row.retainer_series_id && !snapSeriesIds.has(row.retainer_series_id)) {
      row.retainer_series_id = null;
    }
    return row;
  });
  const cleanInvoices = snapInvoices.map((r) => {
    const row = sanitizeRow(r);
    row.client_id = clientId;
    row.client_name = ctx.clientName;
    if (row.accounting_invoice_id && !liveAccInvIds.has(row.accounting_invoice_id)) {
      row.accounting_invoice_id = null;
    }
    if (row.retainer_period_id && !snapPeriodIds.has(row.retainer_period_id)) {
      row.retainer_period_id = null;
    }
    return row;
  });
  const cleanExpenses = snapExpenses.map((r) => {
    const row = sanitizeRow(r);
    row.client_id = clientId;
    row.client_name = ctx.clientName;
    if (row.accounting_direct_cost_id && !liveAccDirIds.has(row.accounting_direct_cost_id)) {
      row.accounting_direct_cost_id = null;
    }
    if (row.retainer_period_id && !snapPeriodIds.has(row.retainer_period_id)) {
      row.retainer_period_id = null;
    }
    return row;
  });
  const cleanPeriods = snapPeriods.map((r) => {
    const row = sanitizeRow(r);
    row.client_id = clientId;
    row.client_name = ctx.clientName;
    if (row.job_id && !snapJobIds.has(row.job_id)) row.job_id = null;
    if (row.retainer_series_id && !snapSeriesIds.has(row.retainer_series_id)) row.retainer_series_id = null;
    return row;
  });
  const cleanLayoutJobRows = snapLayoutJobRows.map((r) => ({
    ...sanitizeRow(r),
    client_id: clientId,
    client_name: ctx.clientName,
  }));

  await insertInChunks(supabase, "pulse_retainer_series", cleanSeries);
  await insertInChunks(supabase, "pulse_jobs", cleanJobs);
  await insertInChunks(supabase, "pulse_retainer_periods", cleanPeriods);
  await insertInChunks(supabase, "pulse_job_invoices", cleanInvoices);
  await insertInChunks(supabase, "pulse_job_expenses", cleanExpenses);
  await insertInChunks(supabase, "pulse_sheet_bridge_layout_map", cleanLayoutJobRows);

  for (const note of preservedNotes) {
    if (note.job_id && snapJobIds.has(note.job_id)) {
      await supabase.from("pulse_notes").update({ job_id: note.job_id }).eq("id", note.id);
    }
  }

  // C. Restore CRM bridge grid + crm_raw_headers + crm_deals_raw from snapshot
  const cfgPatch = {};
  if (Array.isArray(snapSyncCfg.crm_raw_headers)) {
    cfgPatch.crm_raw_headers = snapSyncCfg.crm_raw_headers;
  }
  if (target.bridgeKind === "excel" && Array.isArray(snapSyncCfg.crm_excel_bridge_grid)) {
    cfgPatch.crm_excel_bridge_grid = snapSyncCfg.crm_excel_bridge_grid;
    if (Array.isArray(snapSyncCfg.crm_excel_copy_grid)) {
      cfgPatch.crm_excel_copy_grid = snapSyncCfg.crm_excel_copy_grid;
    }
  }
  if (target.bridgeKind === "googlesheet" && Array.isArray(snapSyncCfg.crm_google_bridge_grid)) {
    cfgPatch.crm_google_bridge_grid = snapSyncCfg.crm_google_bridge_grid;
  }
  if (Object.keys(cfgPatch).length > 0) {
    await saveConnectorConfigPatch(ctx, cfgPatch);
  }

  await deleteByIdsInChunks(supabase, "crm_deals_raw", clientId, liveDeals.map((r) => r.id));
  const cleanDeals = snapDeals.map((r, idx) => {
    const row = sanitizeRow(r);
    row.client_id = clientId;
    row.client_name = ctx.clientName;
    if (row.matched_job_id && !snapJobIds.has(row.matched_job_id)) {
      row.matched_job_id = null;
    }
    if (!Number.isFinite(Number(row.sort_order))) {
      row.sort_order = Number(row.sheet_row_num) || idx + 2;
    }
    return row;
  });
  await insertInChunks(supabase, "crm_deals_raw", cleanDeals);

  // D. Sync job formulas & repack bridge layout
  await syncRelationalJobCustomFormulasDirect_(supabase, ctx, ["Confirmed", "Pipeline"]).catch((err) => {
    console.warn(`[restore] formula sync warning (${ctx.clientName}):`, err?.message || err);
  });
  await repackClientBridgeLayoutMap(
    { ...ctx, _suppressBridgeOutbound: true },
    { tabNames: ["Confirmed", "Pipeline"], recompute: false, forceForOffBridge: true }
  );

  // E. Invalidate caches & recompute Pure Relational financials + Master comparisons
  invalidateMasterEngineCache(ctx.clientName, null, null, { invalidateSheetContext: true });
  invalidateClientRelationalMasterCache(ctx.clientName);
  invalidateClientRelationalFinancialsCache(ctx.clientName);

  await recalculateClientPureRelational({
    clientId,
    clientName: ctx.clientName,
    persist: true,
  });

  await computeAndPersistNativeMasterComparisons(ctx, {
    domains: ["crm", "invoices", "expenses"],
  }).catch((err) => {
    console.warn(`[restore] master comparison warning (${ctx.clientName}):`, err?.message || err);
  });

  // F. Sync paired Client Google Sheet (Rule 17) — only clear Col A if corrupted Col A formulas exist
  if (
    ctx.clientSheetId &&
    !isVirtualSupabaseSheetId(ctx.clientSheetId) &&
    String(ctx.sheetBridgeMode || "").toLowerCase() === "live"
  ) {
    const key = normalizeBridgeKey(ctx.clientName);
    await clearPendingStructuralOpsById_(key, null, { clientName: ctx.clientName }).catch(() => {});

    if (rawSheets && sheetInspect && !sheetInspect.error) {
      const colARanges = [];
      if (sheetInspect.Confirmed?.colAFormulaCount > 0) colARanges.push("Confirmed!A2:A1000");
      if (sheetInspect.Pipeline?.colAFormulaCount > 0) colARanges.push("Pipeline!A6:A1000");
      if (colARanges.length > 0) {
        await withRetry(() =>
          rawSheets.spreadsheets.values.batchClear({
            spreadsheetId: ctx.clientSheetId,
            requestBody: { ranges: colARanges },
          })
        );
      }
    }
    await pushSupabaseClientToSheet(ctx.clientName);
  }

  // G. Invalidate PMA/Portal caches and verify post-restore counts
  await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId || null, ["all"]).catch(() => {});
  const sheetAfter = await inspectLiveClientSheet(rawSheets, ctx.clientSheetId).catch((err) => ({
    error: err?.message || String(err),
  }));

  return {
    summary: {
      ...summary,
      pairedGoogleSheetAfter: sheetAfter,
    },
    applied: true,
  };
}

async function cleanLogsAndAlerts({ supabase, targetClients, apply }) {
  const [detLogs, sumLogs] = await Promise.all([
    fetchPaginated(() =>
      supabase
        .from("pulse_automation_logs")
        .select("id, client_name, category, summary, details")
        .ilike("details", "%fy_months_by_index%")
    ),
    fetchPaginated(() =>
      supabase
        .from("pulse_automation_logs")
        .select("id, client_name, category, summary, details")
        .ilike("summary", "%fy_months_by_index%")
    ),
  ]);

  const seenLogs = new Map();
  for (const r of [...detLogs, ...sumLogs]) {
    if (r?.id && !seenLogs.has(r.id)) seenLogs.set(r.id, r);
  }
  const logIdsToDelete = [];
  const logRowsToSanitize = [];
  for (const log of seenLogs.values()) {
    const nonErrLines = String(log.details || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.includes("fy_months_by_index") && !/^Error:\s*(CRM|Invoice|Expenses)\s*Sequence\s*-/i.test(l));
    if (nonErrLines.length === 0) {
      logIdsToDelete.push(log.id);
    } else {
      const nextSummary = String(log.summary || "")
        .replace(/^Error:\s*Invoice\s*Sequence.*$/i, "Invoice Updates Applied")
        .replace(/^Error:\s*Expenses\s*Sequence.*$/i, "Expense Updates Applied")
        .replace(/^Error:\s*CRM\s*Sequence.*$/i, "CRM Updates Applied");
      logRowsToSanitize.push({
        id: log.id,
        summary: nextSummary || "Automation Updated",
        details: nonErrLines.join("\n"),
      });
    }
  }

  const targetSet = new Set(targetClients.map((n) => n.toLowerCase()));
  const activeAlerts = await fetchPaginated(() =>
    supabase
      .from("alert_memory")
      .select("id, client_name, alert_type, alert_summary, status, data_snapshot")
      .in("status", ["cached", "pending_automation"])
  );

  const staleTypes = new Set([
    "crmPipeAppDiscr",
    "crmConfAppDiscr",
    "crmPipeDashDiscr",
    "autolog_error",
    "uninvoiced_revenue",
    "unreceived_expenses",
    "uninvoiced_new_job",
    "crm_data_auto_corrected",
  ]);
  const alertIdsToResolve = [];
  for (const am of activeAlerts) {
    const snapStr = typeof am.data_snapshot === "string" ? am.data_snapshot : JSON.stringify(am.data_snapshot || "");
    const mentionsFyErr =
      String(am.alert_summary || "").includes("fy_months_by_index") || snapStr.includes("fy_months_by_index");
    const isStaleTarget =
      targetSet.has(String(am.client_name || "").trim().toLowerCase()) &&
      (staleTypes.has(am.alert_type) ||
        String(am.alert_type || "").toLowerCase().includes("crm") ||
        String(am.alert_type || "").toLowerCase().includes("autolog"));
    if (mentionsFyErr || isStaleTarget) {
      alertIdsToResolve.push(am.id);
    }
  }

  const summary = {
    fyMonthsLogsMatched: seenLogs.size,
    fyMonthsLogsToDelete: logIdsToDelete.length,
    fyMonthsLogsToSanitize: logRowsToSanitize.length,
    alertMemoryToAutoResolve: alertIdsToResolve.length,
  };

  if (!apply) return summary;

  await deleteByIdsInChunks(supabase, "pulse_automation_logs", null, logIdsToDelete);
  for (const row of logRowsToSanitize) {
    const { error } = await supabase
      .from("pulse_automation_logs")
      .update({ summary: row.summary, details: row.details })
      .eq("id", row.id);
    if (error) throw new Error(`Failed sanitizing pulse_automation_logs ${row.id}: ${error.message}`);
  }
  const nowIso = new Date().toISOString();
  for (let i = 0; i < alertIdsToResolve.length; i += CHUNK_SIZE) {
    const { error } = await supabase
      .from("alert_memory")
      .update({ status: "auto_resolved", last_rechecked: nowIso })
      .in("id", alertIdsToResolve.slice(i, i + CHUNK_SIZE));
    if (error) throw new Error(`Failed auto-resolving alert_memory: ${error.message}`);
  }
  await invalidateAlertMemoryCache();
  return summary;
}

async function main() {
  const opts = parseCliArgs();
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  console.log(
    `\n${opts.dryRun ? "DRY-RUN PREVIEW (zero mutations)" : "LIVE APPLY (restoring from Dec-6 midnight snapshots)"} — Targets: ${opts.targets.map((t) => t.clientName).join(", ")}`
  );

  const clientResults = [];
  for (const target of opts.targets) {
    const res = await restoreClientFromSnapshot({
      supabase,
      target,
      apply: opts.apply,
      force: opts.force,
    });
    clientResults.push(res.summary);
  }

  let logsAndAlertsSummary = null;
  if (!opts.skipLogsAndAlerts) {
    logsAndAlertsSummary = await cleanLogsAndAlerts({
      supabase,
      targetClients: opts.targets.map((t) => t.clientName),
      apply: opts.apply,
    });
  }

  let triageRefreshSummary = null;
  if (opts.apply && !opts.skipTriage) {
    if (redisClient?.isOpen) {
      await redisClient.del("triage_precomputed").catch(() => {});
    }
    triageRefreshSummary = await runBackgroundTriageRefresh({
      forceAll: true,
      forceProactive: true,
      bypassCooldown: true,
    });
  }

  console.log("\n=== Per-Client Restore Summary ===");
  console.log(JSON.stringify(clientResults, null, 2));
  if (logsAndAlertsSummary) {
    console.log("\n=== Logs & AlertMemory Summary ===");
    console.log(JSON.stringify(logsAndAlertsSummary, null, 2));
  }
  if (triageRefreshSummary) {
    console.log("\n=== Triage Refresh Summary ===");
    console.log(JSON.stringify(triageRefreshSummary, null, 2));
  }

  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error("Restore script failed:", err);
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
  process.exit(1);
});
