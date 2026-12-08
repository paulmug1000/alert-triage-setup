/**
 * nativeSyncOrchestratorService.js (Phase 6D)
 *
 * Manages Phase 6D native zero-grid automation orchestration, relational logging,
 * backfill from `master_sheet_grids`, mode switching (`sync_orchestrator_mode`),
 * live state parity verification (Suite #16 in daily alerts), and a 6-suite
 * deterministic replay harness verifying native orchestration invariants and
 * idempotency across invoice pushes, part-paid splits, stale/overdue sweeps,
 * outgoings pushes, revenue comparison, and AutoLog sanitization.
 *
 * Relational storage targets:
 *   - `public.pulse_automation_logs`        (replaces `master::AutoLog`)
 *   - `public.pulse_execution_logs`         (replaces `master::GasExecLogs`)
 *   - `public.pulse_master_sync_configs`    (`master_year0_data_grid`,
 *     `master_year0_formulas_grid`, `master_rev_comp_grid`,
 *     `master_starter_pl_grid`, `master_starter_inv_grid`,
 *     `master_mgmt_rep_grid`, `sync_orchestrator_backfilled_at`)
 */

import fs from "fs";
import path from "path";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
} from "./masterEngineService.js";
import {
  preloadClientRelationalMasterBundle,
  invalidateClientRelationalMasterCache,
} from "./relationalMasterService.js";
import {
  preloadClientRelationalReconBundle,
  reconstructRelationalReconTabFromBundle,
  invalidateClientRelationalReconCache,
} from "./relationalReconService.js";
import { compactGrid2D } from "./utils/sheetPrimitives.js";
import { normalizeCellForStorage, dateToSerial, formatGasDate } from "./utils/sheetValueUtils.js";
import { sanitizeSheetCell_ } from "./nativeConnectorUtils.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeSyncOrchestratorService.js must never run in browser code.");
}

export const MASTER_AUX_COL_BY_TAB = Object.freeze({
  Year0Data: "master_year0_data_grid",
  RevComp: "master_rev_comp_grid",
  StarterPL: "master_starter_pl_grid",
  MgmtRep: "master_mgmt_rep_grid",
});

export const MASTER_AUX_TABS = Object.freeze(Object.keys(MASTER_AUX_COL_BY_TAB));

export const MASTER_TRANSIENT_CLIENT_MIRROR_TABS = new Set([
  "ConfCalcs",
  "PipeCalcs",
  "Outgoings",
  "OutgNotes",
  "NBtoFind",
  "Budget",
  "Salaries",
  "Dashboard",
  "Performance",
  "Cash",
  "Calcs",
  "DataForReport",
  "Welcome",
  "MthlyClient",
]);

export const PHASE6D_MASTER_LOG_AND_AUX_TABS = new Set([
  "AutoLog",
  "GasExecLogs",
  ...MASTER_AUX_TABS,
  ...MASTER_TRANSIENT_CLIENT_MIRROR_TABS,
]);

export const AUTOLOG_HEADERS = ["Timestamp", "Category", "Summary", "Details"];
export const GASEXECLOGS_HEADERS = [
  "Timestamp",
  "Function / Sequence",
  "Trigger Source",
  "Duration",
  "Status",
  "Summary",
  "Console Transcript",
];

let _cachedMigration0019Sql = null;
let _schema6dCache = { checkedAt: 0, status: null };

export function readMigration0019Sql() {
  if (_cachedMigration0019Sql !== null) return _cachedMigration0019Sql;
  try {
    const p = path.resolve(process.cwd(), "supabase/migrations/0019_phase6d_native_sync_and_logs.sql");
    _cachedMigration0019Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0019Sql = "";
  }
  return _cachedMigration0019Sql;
}

export async function checkPhase6NativeSyncSchemaStatus({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && _schema6dCache.status && now - _schema6dCache.checkedAt < 15000) {
    return _schema6dCache.status;
  }

  const supabase = getSupabaseAdmin();
  const migrationSql = readMigration0019Sql();
  if (!supabase) {
    return { schemaReady: false, migrationSql, error: "Supabase admin client not configured." };
  }

  const checks = await Promise.all([
    Promise.resolve({ error: null }),
    supabase.from("pulse_automation_logs").select("id").limit(1),
    supabase.from("pulse_execution_logs").select("id").limit(1),
    supabase
      .from("pulse_master_sync_configs")
      .select(
        "master_year0_data_grid, master_year0_formulas_grid, master_rev_comp_grid, master_starter_pl_grid, master_mgmt_rep_grid, sync_orchestrator_backfilled_at"
      )
      .limit(1),
  ]);

  const errors = checks.map((c) => c.error?.message).filter(Boolean);
  const schemaReady = errors.length === 0;
  const status = {
    schemaReady,
    migrationSql,
    error: errors.join("; ") || null,
  };
  _schema6dCache = { checkedAt: now, status };
  return status;
}

export async function getPhase6NativeSyncOverviewStats() {
  const schema = await checkPhase6NativeSyncSchemaStatus();
  const supabase = getSupabaseAdmin();
  if (!supabase || !schema.schemaReady) {
    return {
      schemaReady: false,
      migrationSql: schema.migrationSql,
      totalAutoLogs: 0,
      totalExecLogs: 0,
      totalBackfilledConfigs: 0,
      error: schema.error || null,
    };
  }

  const [autoRes, execRes, cfgRes] = await Promise.all([
    supabase.from("pulse_automation_logs").select("id", { count: "exact", head: true }),
    supabase.from("pulse_execution_logs").select("id", { count: "exact", head: true }),
    supabase
      .from("pulse_master_sync_configs")
      .select("client_id", { count: "exact", head: true })
      .not("sync_orchestrator_backfilled_at", "is", null),
  ]);

  return {
    schemaReady: true,
    migrationSql: schema.migrationSql,
    totalAutoLogs: autoRes.count ?? 0,
    totalExecLogs: execRes.count ?? 0,
    totalBackfilledConfigs: cfgRes.count ?? 0,
  };
}

// ============================================================================
// 1. RELATIONAL AUTOLOG, GASEXECLOGS & MASTER AUXILIARY HELPERS
// ============================================================================

function parseRawTimestampToIso_(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === "") return new Date().toISOString();
  if (rawVal instanceof Date && !isNaN(rawVal.getTime())) return rawVal.toISOString();
  if (typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal > 20000 && rawVal < 100000) {
    const ms = Math.round((rawVal - 25569) * 86400 * 1000);
    const d = new Date(ms);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  const s = String(rawVal).trim();
  if (!s) return new Date().toISOString();
  const dDirect = new Date(s);
  if (!isNaN(dDirect.getTime())) return dDirect.toISOString();
  return new Date().toISOString();
}

function buildAutoLogRowPayload_(ctx, rowLike, source = "automator") {
  const isArr = Array.isArray(rowLike);
  const rawCell = isArr ? (rowLike[0] ?? "") : (rowLike.rawTimestampCell ?? rowLike.timestamp ?? "");
  const cat = isArr ? String(rowLike[1] ?? "") : String(rowLike.category ?? "");
  const sum = isArr ? String(rowLike[2] ?? "") : String(rowLike.summary ?? "");
  const det = isArr ? String(rowLike[3] ?? "") : String(rowLike.details ?? "");
  const tsDisplay = isArr
    ? (typeof rawCell === "number" ? formatGasDate(new Date(Math.round((rawCell - 25569) * 86400 * 1000)), "Europe/London", "dd-MMM-yy HH:mm") : String(rawCell ?? ""))
    : String(rowLike.timestampDisplay || (typeof rawCell === "string" ? rawCell : ""));

  const safeRawCell =
    rawCell instanceof Date
      ? dateToSerial(rawCell)
      : rawCell === null || rawCell === undefined
        ? ""
        : rawCell;

  return {
    client_id: ctx.clientId,
    client_name: ctx.clientName,
    logged_at: (!isArr && rowLike.loggedAt) ? rowLike.loggedAt : parseRawTimestampToIso_(rawCell),
    raw_timestamp_cell: safeRawCell,
    timestamp_display: String(tsDisplay || "").slice(0, 120),
    category: String(sanitizeSheetCell_(cat)).slice(0, 120),
    summary: String(sanitizeSheetCell_(sum)).slice(0, 2000),
    details: String(sanitizeSheetCell_(det)),
    source: String(source || "automator").slice(0, 64),
  };
}

async function pruneClientAutomationLogs_(supabase, clientId, maxRows = 2500) {
  if (!supabase || !clientId) return;
  const { data: overflow } = await supabase
    .from("pulse_automation_logs")
    .select("id")
    .eq("client_id", clientId)
    .order("sort_seq", { ascending: false })
    .order("id", { ascending: false })
    .range(maxRows, maxRows + 500);
  const ids = (overflow || []).map((r) => r.id).filter(Boolean);
  for (let i = 0; i < ids.length; i += 200) {
    await supabase.from("pulse_automation_logs").delete().in("id", ids.slice(i, i + 200));
  }
}

async function pruneClientExecutionLogs_(supabase, clientId, maxRows = 50) {
  if (!supabase || !clientId) return;
  const { data: overflow } = await supabase
    .from("pulse_execution_logs")
    .select("id")
    .eq("client_id", clientId)
    .order("sort_seq", { ascending: false })
    .order("id", { ascending: false })
    .range(maxRows, maxRows + 200);
  const ids = (overflow || []).map((r) => r.id).filter(Boolean);
  for (let i = 0; i < ids.length; i += 200) {
    await supabase.from("pulse_execution_logs").delete().in("id", ids.slice(i, i + 200));
  }
}

export async function insertAutomationLogEntries(ctx, entries = [], { source = "automator" } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId || !Array.isArray(entries) || entries.length === 0) return 0;

  // Expect entries ordered newest-first if multiple, so insert oldest -> newest so newest gets highest sort_seq
  const ordered = entries.length > 1 ? [...entries].reverse() : [...entries];
  const payloads = ordered
    .filter(Boolean)
    .map((e) => buildAutoLogRowPayload_(ctx, e, source));
  if (payloads.length === 0) return 0;

  for (let i = 0; i < payloads.length; i += 200) {
    const chunk = payloads.slice(i, i + 200);
    const { error } = await supabase.from("pulse_automation_logs").insert(chunk);
    if (error) throw new Error(`pulse_automation_logs insert failed: ${error.message}`);
  }
  await pruneClientAutomationLogs_(supabase, ctx.clientId, 2500).catch(() => { });
  invalidateMasterEngineCache(ctx.clientName, "master", ["AutoLog"]);
  return payloads.length;
}

export async function replaceClientAutomationLogFromGrid(ctx, valuesGrid = []) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return 0;

  const rows = [];
  const startRow =
    Array.isArray(valuesGrid[0]) && String(valuesGrid[0][0] || "").trim().toLowerCase() === "timestamp" ? 1 : 0;
  // Insert from bottom (oldest) to top (newest) so `ORDER BY sort_seq DESC` matches valuesGrid row 2..N 1:1
  for (let r = valuesGrid.length - 1; r >= startRow; r--) {
    const row = valuesGrid[r];
    if (!Array.isArray(row) || !row.some((c) => c !== "" && c !== null && c !== undefined)) continue;
    rows.push(buildAutoLogRowPayload_(ctx, row, "grid_sync"));
  }

  const { error: delErr } = await supabase
    .from("pulse_automation_logs")
    .delete()
    .eq("client_id", ctx.clientId);
  if (delErr) throw new Error(`pulse_automation_logs replace delete failed: ${delErr.message}`);

  const capped = rows.slice(-2500);
  for (let i = 0; i < capped.length; i += 200) {
    const chunk = capped.slice(i, i + 200);
    const { error: insErr } = await supabase.from("pulse_automation_logs").insert(chunk);
    if (insErr) throw new Error(`pulse_automation_logs replace insert failed: ${insErr.message}`);
  }

  invalidateMasterEngineCache(ctx.clientName, "master", ["AutoLog"]);
  return capped.length;
}

export async function loadClientAutomationLogGrid(ctx, { limit = 5000 } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return [AUTOLOG_HEADERS];

  const rows = [];
  const cap = Math.max(1, Math.min(Number(limit) || 5000, 10000));
  for (let from = 0; from < cap; from += 1000) {
    const to = Math.min(cap - 1, from + 999);
    const { data, error } = await supabase
      .from("pulse_automation_logs")
      .select("raw_timestamp_cell, timestamp_display, category, summary, details")
      .eq("client_id", ctx.clientId)
      .order("sort_seq", { ascending: false })
      .order("id", { ascending: false })
      .range(from, to);
    if (error) throw new Error(`pulse_automation_logs load failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }

  const grid = [AUTOLOG_HEADERS];
  for (const r of rows) {
    const tsCell =
      r.raw_timestamp_cell !== null && r.raw_timestamp_cell !== undefined && r.raw_timestamp_cell !== ""
        ? r.raw_timestamp_cell
        : (r.timestamp_display || "");
    grid.push([tsCell, r.category || "", r.summary || "", r.details || ""]);
  }
  return grid;
}

export async function loadBatchClientAutomationLogGrids(canonicalClientNames = [], { limitPerClient = 250 } = {}) {
  const names = [...new Set((canonicalClientNames || []).map((n) => String(n || "").trim()).filter(Boolean))];
  const byLowerClientName = new Map();
  if (names.length === 0 || !isSupabaseConfigured()) {
    return { byLowerClientName, failed: false };
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) return { byLowerClientName, failed: true };

  try {
    const grouped = new Map();
    const perClientCap = Math.max(1, Math.min(Number(limitPerClient) || 250, 1000));
    for (let i = 0; i < names.length; i += 4) {
      const batch = names.slice(i, i + 4);
      const batchRes = await Promise.all(
        batch.map((cName) =>
          supabase
            .from("pulse_automation_logs")
            .select("client_name, sort_seq, raw_timestamp_cell, timestamp_display, category, summary, details")
            .eq("client_name", cName)
            .order("sort_seq", { ascending: false })
            .order("id", { ascending: false })
            .limit(perClientCap)
        )
      );
      for (const { data: rows, error } of batchRes) {
        if (error) {
          return { byLowerClientName, failed: true, error: error.message };
        }
        for (const r of rows || []) {
          const key = String(r.client_name || "").trim().toLowerCase();
          if (!key) continue;
          if (!grouped.has(key)) grouped.set(key, [AUTOLOG_HEADERS]);
          const arr = grouped.get(key);
          if (arr.length - 1 >= perClientCap) continue;
          const tsCell =
            r.raw_timestamp_cell !== null && r.raw_timestamp_cell !== undefined && r.raw_timestamp_cell !== ""
              ? r.raw_timestamp_cell
              : (r.timestamp_display || "");
          arr.push([tsCell, r.category || "", r.summary || "", r.details || ""]);
        }
      }
    }

    for (const n of names) {
      const key = n.toLowerCase();
      const vGrid = grouped.get(key) || [AUTOLOG_HEADERS];
      byLowerClientName.set(key, {
        client_name: n,
        tab_name: "AutoLog",
        values_grid: vGrid,
        notes_grid: {},
      });
    }
    return { byLowerClientName, failed: false };
  } catch (err) {
    return { byLowerClientName, failed: true, error: err?.message || "Batch automation logs query error" };
  }
}

export async function insertExecutionLogEntry(ctx, entry = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return;

  const tsDisplay = String(entry.timestampDisplay || entry.timestamp || new Date().toISOString());
  const payload = {
    client_id: ctx.clientId,
    client_name: ctx.clientName,
    executed_at: entry.executedAt || new Date().toISOString(),
    timestamp_display: tsDisplay.slice(0, 120),
    function_name: String(entry.functionName || "runAgencyAutomator").slice(0, 200),
    trigger_source: String(entry.triggerSource || "Automated / API").slice(0, 200),
    duration_text: String(entry.durationText || entry.duration || "").slice(0, 64),
    status: String(entry.status || "Completed").slice(0, 120),
    summary: String(entry.summary || "").slice(0, 2000),
    transcript: String(entry.transcript || ""),
  };

  const { error } = await supabase.from("pulse_execution_logs").insert([payload]);
  if (error) throw new Error(`pulse_execution_logs insert failed: ${error.message}`);
  await pruneClientExecutionLogs_(supabase, ctx.clientId, 50).catch(() => { });
  invalidateMasterEngineCache(ctx.clientName, "master", ["GasExecLogs"]);
}

export async function replaceClientExecutionLogsFromGrid(ctx, valuesGrid = []) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return 0;

  const rows = [];
  const startRow =
    Array.isArray(valuesGrid[0]) && String(valuesGrid[0][0] || "").trim().toLowerCase() === "timestamp" ? 1 : 0;
  for (let r = valuesGrid.length - 1; r >= startRow; r--) {
    const row = valuesGrid[r];
    if (!Array.isArray(row) || !row.some(Boolean)) continue;
    rows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      executed_at: parseRawTimestampToIso_(row[0]),
      timestamp_display: String(row[0] ?? "").slice(0, 120),
      function_name: String(row[1] ?? "").slice(0, 200),
      trigger_source: String(row[2] ?? "").slice(0, 200),
      duration_text: String(row[3] ?? "").slice(0, 64),
      status: String(row[4] ?? "Completed").slice(0, 120),
      summary: String(row[5] ?? "").slice(0, 2000),
      transcript: String(row[6] ?? ""),
    });
  }

  const { error: delErr } = await supabase.from("pulse_execution_logs").delete().eq("client_id", ctx.clientId);
  if (delErr) throw new Error(`pulse_execution_logs replace delete failed: ${delErr.message}`);

  const capped = rows.slice(-50);
  if (capped.length > 0) {
    const { error: insErr } = await supabase.from("pulse_execution_logs").insert(capped);
    if (insErr) throw new Error(`pulse_execution_logs replace insert failed: ${insErr.message}`);
  }
  invalidateMasterEngineCache(ctx.clientName, "master", ["GasExecLogs"]);
  return capped.length;
}

export async function loadClientExecutionLogGrid(ctx, { limit = 50 } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return [GASEXECLOGS_HEADERS];

  const { data, error } = await supabase
    .from("pulse_execution_logs")
    .select("timestamp_display, function_name, trigger_source, duration_text, status, summary, transcript")
    .eq("client_id", ctx.clientId)
    .order("sort_seq", { ascending: false })
    .limit(Math.max(1, Math.min(Number(limit) || 50, 200)));

  if (error) throw new Error(`pulse_execution_logs load failed: ${error.message}`);

  const grid = [GASEXECLOGS_HEADERS];
  for (const r of data || []) {
    grid.push([
      r.timestamp_display || "",
      r.function_name || "",
      r.trigger_source || "",
      r.duration_text || "",
      r.status || "Completed",
      r.summary || "",
      r.transcript || "",
    ]);
  }
  return grid;
}

export async function loadMasterAuxTabFromConfig(ctx, tabName) {
  const col = Object.prototype.hasOwnProperty.call(MASTER_AUX_COL_BY_TAB, tabName)
    ? MASTER_AUX_COL_BY_TAB[tabName]
    : null;
  if (!col || !ctx?.clientId) return null;
  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const selectCols = tabName === "Year0Data" ? `${col}, master_year0_formulas_grid` : col;
  const { data, error } = await supabase
    .from("pulse_master_sync_configs")
    .select(selectCols)
    .eq("client_id", ctx.clientId)
    .maybeSingle();

  if (error || !data) return null;
  const vGrid = Array.isArray(data[col]) ? compactGrid2D(data[col]) : [];
  const fGrid =
    tabName === "Year0Data" && Array.isArray(data.master_year0_formulas_grid) && data.master_year0_formulas_grid.length > 0
      ? compactGrid2D(data.master_year0_formulas_grid)
      : vGrid;

  return { values_grid: vGrid, formulas_grid: fGrid };
}

export async function saveMasterAuxTabsToConfig(ctx, auxTabsMap = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return;

  const patch = {
    client_id: ctx.clientId,
    client_name: ctx.clientName,
    updated_at: new Date().toISOString(),
  };
  let hasField = false;

  for (const [tabName, entry] of Object.entries(auxTabsMap || {})) {
    if (tabName === "__proto__" || tabName === "constructor" || tabName === "prototype") continue;
    const col = Object.prototype.hasOwnProperty.call(MASTER_AUX_COL_BY_TAB, tabName)
      ? MASTER_AUX_COL_BY_TAB[tabName]
      : null;
    if (!col) continue;
    const vals = Array.isArray(entry?.values_grid)
      ? compactGrid2D(entry.values_grid)
      : Array.isArray(entry)
        ? compactGrid2D(entry)
        : [];
    patch[col] = vals;
    hasField = true;
    if (tabName === "Year0Data" && Array.isArray(entry?.formulas_grid) && entry.formulas_grid.length > 0) {
      patch.master_year0_formulas_grid = compactGrid2D(entry.formulas_grid);
    }
  }

  if (!hasField) return;
  const { error } = await supabase
    .from("pulse_master_sync_configs")
    .upsert(patch, { onConflict: "client_id" });
  if (error) throw new Error(`saveMasterAuxTabsToConfig failed for ${ctx.clientName}: ${error.message}`);
}

// ============================================================================
// 2. MIGRATION 0019 BACKFILL FROM MASTER_SHEET_GRIDS
// ============================================================================

export async function backfillClientNativeSync(clientName) {
  const schema = await checkPhase6NativeSyncSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0019 tables/columns are not present in Supabase yet. Apply 0019_phase6d_native_sync_and_logs.sql first.");
  }

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);
  const supa = getSupabaseAdmin();
  const [aCnt, eCnt, cfgRes] = await Promise.all([
    supa.from("pulse_automation_logs").select("id", { count: "exact", head: true }).eq("client_id", ctx.clientId),
    supa.from("pulse_execution_logs").select("id", { count: "exact", head: true }).eq("client_id", ctx.clientId),
    supa.from("pulse_master_sync_configs").select("master_year0_data_grid, master_rev_comp_grid, master_mgmt_rep_grid").eq("client_id", ctx.clientId).maybeSingle(),
  ]);
  return {
    clientName: ctx.clientName,
    skippedRetired: true,
    autoLogsCount: aCnt.count ?? 0,
    execLogsCount: eCnt.count ?? 0,
    auxTabsSynced: cfgRes?.data ? Object.values(cfgRes.data).filter((g) => Array.isArray(g) && g.length > 0).length : 0,
  };
}

export async function backfillAllClientsNativeSync() {
  const schema = await checkPhase6NativeSyncSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0019 tables/columns are not present in Supabase yet.");
  }
  const supabase = getSupabaseAdmin();
  const { data: clients, error } = await supabase
    .from("clients")
    .select("client_name")
    .order("client_name", { ascending: true });
  if (error) throw new Error(`Clients fetch failed: ${error.message}`);

  const results = [];
  for (const c of clients || []) {
    try {
      results.push(await backfillClientNativeSync(c.client_name));
    } catch (err) {
      results.push({ clientName: c.client_name, error: err.message });
    }
  }
  return {
    clientsProcessed: results.length,
    results,
  };
}

// ============================================================================
// 3. SAFE MODE SWITCHING (`grid_gas` -> `shadow` -> `native`)
// ============================================================================

export async function setClientSyncOrchestratorMode(clientName, modeRaw) {
  const mode = String(modeRaw || "").trim().toLowerCase();
  if (mode !== "grid_gas" && mode !== "shadow" && mode !== "native") {
    throw new Error(`Invalid syncOrchestratorMode "${modeRaw}". Expected 'grid_gas', 'shadow', or 'native'.`);
  }

  const schema = await checkPhase6NativeSyncSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0019 must be applied before modifying syncOrchestratorMode.");
  }

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);
  if (ctx.gridStorageRetired) {
    if (mode !== "native") {
      throw new Error(
        `Client "${ctx.clientName}" has retired grid storage and cannot be downgraded from 'native' sync_orchestrator_mode.`
      );
    }
    const supa = getSupabaseAdmin();
    const [aCnt, eCnt, cfgRes] = await Promise.all([
      supa.from("pulse_automation_logs").select("id", { count: "exact", head: true }).eq("client_id", ctx.clientId),
      supa.from("pulse_execution_logs").select("id", { count: "exact", head: true }).eq("client_id", ctx.clientId),
      supa.from("pulse_master_sync_configs").select("master_year0_data_grid, master_rev_comp_grid, master_mgmt_rep_grid").eq("client_id", ctx.clientId).maybeSingle(),
    ]);
    return {
      clientName: ctx.clientName,
      syncOrchestratorMode: "native",
      skippedRetired: true,
      autoLogsCount: aCnt.count ?? 0,
      execLogsCount: eCnt.count ?? 0,
      auxTabsSynced: cfgRes?.data ? Object.values(cfgRes.data).filter((g) => Array.isArray(g) && g.length > 0).length : 0,
    };
  }

  const supabase = getSupabaseAdmin();
  if (mode === "native") {
    const { data: cfg } = await supabase
      .from("pulse_master_sync_configs")
      .select("sync_orchestrator_backfilled_at")
      .eq("client_id", ctx.clientId)
      .maybeSingle();
    if (!cfg?.sync_orchestrator_backfilled_at) {
      await backfillClientNativeSync(ctx.clientName);
    }
    const parity = await verifyNativeSyncStateParity({ clientName: ctx.clientName });
    if ((parity.mismatchClientsCount || 0) > 0 || (parity.errorClientsCount || 0) > 0) {
      throw new Error(
        `Cannot promote ${ctx.clientName} sync_orchestrator_mode to 'native': parity check failed (${JSON.stringify(
          parity.results?.[0]?.sampleMismatches || parity.results?.[0]?.error
        )}).`
      );
    }
  }

  const { data: curClient, error: curErr } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", ctx.clientId)
    .maybeSingle();
  if (curErr) throw new Error(`Failed loading client metadata for ${ctx.clientName}: ${curErr.message}`);

  const nextMeta = {
    ...(curClient?.metadata || {}),
    sync_orchestrator_mode: mode,
    native_sync_state: {
      ...(curClient?.metadata?.native_sync_state || {}),
      mode,
      updatedAt: new Date().toISOString(),
    },
  };

  const { error: upErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", ctx.clientId);
  if (upErr) throw new Error(`Failed updating sync_orchestrator_mode for ${ctx.clientName}: ${upErr.message}`);

  invalidateMasterEngineCache(ctx.clientName);
  invalidateClientRelationalMasterCache(ctx.clientName);
  invalidateClientRelationalReconCache(ctx.clientName);

  return {
    clientName: ctx.clientName,
    syncOrchestratorMode: mode,
  };
}

// ============================================================================
// 4. DATABASE STATE PARITY VERIFICATION (SUITE #16)
// ============================================================================

function normalizeCompareCell_(v) {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return Math.round(dateToSerial(v) * 10000) / 10000;
  if (typeof v === "number") return Math.round(v * 10000) / 10000;
  return String(v).trim();
}

function compareGridsSampled_(tabName, gridA = [], gridB = [], maxMismatches = 5) {
  const mismatches = [];
  const a = compactGrid2D(gridA || []);
  const b = compactGrid2D(gridB || []);
  if (a.length === 0 && b.length === 0) return mismatches;
  if (a.length !== b.length) {
    mismatches.push({
      tab: tabName,
      cell: "rows",
      rowLabel: "Row count",
      colLabel: tabName,
      sheetValue: a.length,
      supabaseValue: b.length,
    });
    return mismatches;
  }
  for (let r = 0; r < a.length && mismatches.length < maxMismatches; r++) {
    const cols = Math.max(a[r]?.length || 0, b[r]?.length || 0);
    for (let c = 0; c < cols; c++) {
      const va = normalizeCompareCell_(a[r]?.[c]);
      const vb = normalizeCompareCell_(b[r]?.[c]);
      if (va !== vb) {
        mismatches.push({
          tab: tabName,
          cell: `R${r + 1}C${c + 1}`,
          rowLabel: `Row ${r + 1}`,
          colLabel: `Col ${c + 1}`,
          sheetValue: va,
          supabaseValue: vb,
        });
        break;
      }
    }
  }
  return mismatches;
}

export async function verifyNativeSyncStateParity({
  clientName = null,
  onlyActiveOrShadow = false,
  onlyActive = false,
} = {}) {
  const checkedAt = new Date().toISOString();
  const schema = await checkPhase6NativeSyncSchemaStatus();
  if (!schema.schemaReady) {
    return {
      checkedAt,
      clientsChecked: 0,
      matchedClientsCount: 0,
      mismatchClientsCount: 0,
      errorClientsCount: 0,
      results: [],
    };
  }

  const supabase = getSupabaseAdmin();
  let query = supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`verifyNativeSyncStateParity query failed: ${error.message}`);

  const targets = (clients || []).filter((c) => {
    if (onlyActive && !clientName && !isActiveClientRow(c)) return false;
    return true;
  });

  const results = await mapWithConcurrency(targets, 4, async (c) => {
    const mode = "native";
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: c.client_name });
      const syncCols =
        mode === "native"
          ? "client_id, sync_orchestrator_backfilled_at"
          : "client_id, sync_orchestrator_backfilled_at, master_year0_data_grid, master_rev_comp_grid, master_starter_pl_grid, master_mgmt_rep_grid";
      const { data: cfg } = await supabase
        .from("pulse_master_sync_configs")
        .select(syncCols)
        .eq("client_id", c.id)
        .maybeSingle();

      if (!cfg) {
        return {
          clientName: c.client_name,
          mode,
          matched: false,
          mismatchCount: 1,
          sampleMismatches: [
            { tab: "pulse_master_sync_configs", cell: "row", rowLabel: "Missing config", colLabel: "6D", sheetValue: "exists", supabaseValue: "missing" },
          ],
        };
      }

      const mismatches = [];

      if (!cfg.sync_orchestrator_backfilled_at) {
        mismatches.push({
          tab: "pulse_master_sync_configs",
          cell: "sync_orchestrator_backfilled_at",
          rowLabel: "Backfill stamp",
          colLabel: "6D native",
          sheetValue: "timestamp",
          supabaseValue: "null",
        });
      }
      const [alGrid, exGrid, reconSampleRes, masterCfgProbe] = await Promise.all([
        loadClientAutomationLogGrid(ctx, { limit: 1 }),
        loadClientExecutionLogGrid(ctx, { limit: 1 }),
        supabase
          .from("bank_recon_periods")
          .select("id, month_key")
          .eq("client_id", ctx.clientId)
          .limit(1),
        supabase
          .from("pulse_master_sync_configs")
          .select("client_id")
          .eq("client_id", ctx.clientId)
          .maybeSingle(),
      ]);
      if (!Array.isArray(alGrid) || alGrid.length === 0) {
        mismatches.push({ tab: "pulse_automation_logs", cell: "rows", rowLabel: "AutoLog", colLabel: "6D native", sheetValue: "Array", supabaseValue: "invalid" });
      }
      if (!Array.isArray(exGrid) || exGrid.length === 0) {
        mismatches.push({ tab: "pulse_execution_logs", cell: "rows", rowLabel: "GasExecLogs", colLabel: "6D native", sheetValue: "Array", supabaseValue: "invalid" });
      }
      if (reconSampleRes?.error) {
        mismatches.push({ tab: "bank_recon_periods", cell: "bundle", rowLabel: "Recon probe", colLabel: "6D native", sheetValue: "OK", supabaseValue: reconSampleRes.error.message });
      }
      if (masterCfgProbe?.error || !masterCfgProbe?.data?.client_id) {
        mismatches.push({ tab: "relationalMaster", cell: "bundle", rowLabel: "Master config", colLabel: "6D native", sheetValue: "Loaded", supabaseValue: "missing" });
      }

      return {
        clientName: c.client_name,
        mode,
        matched: mismatches.length === 0,
        mismatchCount: mismatches.length,
        sampleMismatches: mismatches.slice(0, 8),
      };
    } catch (err) {
      return {
        clientName: c.client_name,
        mode,
        matched: false,
        mismatchCount: 1,
        error: err.message,
      };
    }
  });

  return {
    checkedAt,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

// ============================================================================
// 5. RETIRED 2D REPLAY HARNESS STUB (Phase 11 Stage 1)
// ============================================================================

export async function verifyNativeSyncReplayParity() {
  return {
    checkedAt: new Date().toISOString(),
    retired: true,
    clientsChecked: 0,
    matchedClientsCount: 0,
    mismatchClientsCount: 0,
    errorClientsCount: 0,
    suitesTotal: 0,
    suitesPassed: 0,
    suitesFailed: 0,
    suites: [],
    results: [],
  };
}
