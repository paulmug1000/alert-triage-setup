/**
 * gridRetirementService.js (Phase 6E)
 *
 * Manages Phase 6E zero-grid hardening, `SheetBridgeBaseline` migration out of
 * `master_sheet_grids` into `pulse_master_sync_configs.sheet_bridge_baseline`,
 * tenant zero-grid readiness auditing, and dry-run-first retirement/purging of
 * obsolete `master_sheet_grids` rows.
 */

import fs from "fs";
import path from "path";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { escapeIlikeExact } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/gridRetirementService.js must never run in browser code.");
}

let _cachedMigration0020Sql = null;
let _schema6eCache = { checkedAt: 0, status: null };
let _cachedMigration0022Sql = null;
let _schema6fCache = { checkedAt: 0, status: null };

export function readMigration0020Sql() {
  if (_cachedMigration0020Sql !== null) return _cachedMigration0020Sql;
  try {
    const p = path.resolve(process.cwd(), "supabase/migrations/0020_phase6e_retire_grid_blobs.sql");
    _cachedMigration0020Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0020Sql = "";
  }
  return _cachedMigration0020Sql;
}

export function readMigration0022Sql() {
  if (_cachedMigration0022Sql !== null) return _cachedMigration0022Sql;
  try {
    const p = path.resolve(process.cwd(), "supabase/migrations/0022_phase6f_sheet_bridge_baselines.sql");
    _cachedMigration0022Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0022Sql = "";
  }
  return _cachedMigration0022Sql;
}

export async function checkPhase6fBaselineTableSchemaStatus({ forceRefresh = false } = {}) {
  const now = Date.now();
  const ttl = _schema6fCache.status?.schemaReady ? 300000 : 30000;
  if (!forceRefresh && _schema6fCache.status && now - _schema6fCache.checkedAt < ttl) {
    return _schema6fCache.status;
  }
  const supabase = getSupabaseAdmin();
  const migrationSql = readMigration0022Sql();
  if (!supabase) {
    return { schemaReady: false, migrationSql, error: "Supabase admin client not configured." };
  }
  const { error } = await supabase.from("pulse_sheet_bridge_baselines").select("client_id").limit(1);
  const status = {
    schemaReady: !error,
    migrationSql,
    error: error?.message || null,
  };
  _schema6fCache = { checkedAt: now, status };
  return status;
}

export async function checkPhase6eRetirementSchemaStatus({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && _schema6eCache.status && now - _schema6eCache.checkedAt < 15000) {
    return _schema6eCache.status;
  }

  const supabase = getSupabaseAdmin();
  const migrationSql = readMigration0020Sql();
  if (!supabase) {
    return { schemaReady: false, migrationSql, error: "Supabase admin client not configured." };
  }

  const status = {
    schemaReady: true,
    migrationSql,
    error: null,
  };
  _schema6eCache = { checkedAt: now, status };
  return status;
}

export async function getPhase6eRetirementOverviewStats() {
  const schema = await checkPhase6eRetirementSchemaStatus();
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return {
      schemaReady: false,
      migrationSql: schema.migrationSql,
      retiredClientsCount: 0,
      remainingGridRows: 0,
      migratedBaselinesCount: 0,
      error: schema.error || null,
    };
  }

  const remainingGridRows = 0;

  if (!schema.schemaReady) {
    return {
      schemaReady: false,
      retired: true,
      migrationSql: schema.migrationSql,
      retiredClientsCount: 0,
      remainingGridRows: 0,
      migratedBaselinesCount: 0,
      error: schema.error || null,
    };
  }

  const [clientsResp, dedicatedBaselineResp] = await Promise.all([
    supabase.from("clients").select("id", { count: "exact", head: true }),
    checkPhase6fBaselineTableSchemaStatus().then(async (s6f) => {
      if (!s6f.schemaReady) return { data: [] };
      const res = await supabase.from("pulse_sheet_bridge_baselines").select("client_id");
      return res.error ? { data: [] } : res;
    }),
  ]);

  const migratedClientIds = new Set([
    ...(dedicatedBaselineResp.data || []).map((r) => r.client_id).filter(Boolean),
  ]);

  return {
    schemaReady: true,
    retired: true,
    migrationSql: schema.migrationSql,
    retiredClientsCount: clientsResp.count ?? 0,
    remainingGridRows,
    migratedBaselinesCount: migratedClientIds.size,
  };
}

export async function migrateSheetBridgeBaselinesToRelational({
  dryRun = true,
} = {}) {
  return {
    dryRun: dryRun !== false,
    retired: true,
    rowCount: 0,
    baselinesFound: 0,
    migratedCount: 0,
    results: [],
  };
}

export async function verifyZeroGridReadiness({ clientName = null } = {}) {
  const checkedAt = new Date().toISOString();
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");

  const schema = await checkPhase6eRetirementSchemaStatus();

  let clientQuery = supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clientName) {
    clientQuery = clientQuery.ilike("client_name", escapeIlikeExact(String(clientName).trim()));
  }
  const { data: clients, error: cErr } = await clientQuery;
  if (cErr) throw new Error(`verifyZeroGridReadiness clients query failed: ${cErr.message}`);

  const syncSelect = "client_id, client_name, sync_orchestrator_backfilled_at";

  const clientIds = (clients || []).map((c) => c.id).filter(Boolean);
  const filterByClient = Boolean(clientName && clientIds.length > 0);

  const fetchPagedQuery_ = async (buildQuery, orderCol, label) => {
    const all = [];
    for (let from = 0; ; from += 1000) {
      let q = buildQuery().order(orderCol, { ascending: true }).range(from, from + 999);
      const { data: page, error: qErr } = await q;
      if (qErr) throw new Error(`verifyZeroGridReadiness ${label} query failed: ${qErr.message}`);
      if (!Array.isArray(page) || page.length === 0) break;
      all.push(...page);
      if (page.length < 1000) break;
    }
    return { data: all, error: null };
  };

  const [tkiRes, finRes, syncRes, dedicatedBaselineRes] = await Promise.all([
    fetchPagedQuery_(
      () => {
        let q = supabase.from("tenant_key_info").select("client_id");
        if (filterByClient) q = q.in("client_id", clientIds);
        return q;
      },
      "client_id",
      "tenant_key_info"
    ).catch(() => ({ data: [], error: null })),
    fetchPagedQuery_(
      () => {
        let q = supabase.from("pulse_financial_configs").select("client_id");
        if (filterByClient) q = q.in("client_id", clientIds);
        return q;
      },
      "client_id",
      "financials"
    ),
    fetchPagedQuery_(
      () => {
        let q = supabase.from("pulse_master_sync_configs").select(syncSelect);
        if (filterByClient) q = q.in("client_id", clientIds);
        return q;
      },
      "client_id",
      "sync configs"
    ),
    checkPhase6fBaselineTableSchemaStatus().then((s6f) =>
      s6f.schemaReady
        ? fetchPagedQuery_(
          () => {
            let q = supabase.from("pulse_sheet_bridge_baselines").select("client_id");
            if (filterByClient) q = q.in("client_id", clientIds);
            return q;
          },
          "client_id",
          "dedicated bridge baseline"
        ).catch(() => ({ data: [], error: null }))
        : Promise.resolve({ data: [], error: null })
    ),
  ]);

  if (finRes.error) throw new Error(`verifyZeroGridReadiness financials query failed: ${finRes.error.message}`);
  if (syncRes.error) throw new Error(`verifyZeroGridReadiness sync configs query failed: ${syncRes.error.message}`);

  const bpRows = [];
  const tkiSet = new Set((tkiRes?.data || []).map((r) => r.client_id).filter(Boolean));
  const finRows = finRes.data;
  const syncRows = syncRes.data;
  const gridMetaRows = [];
  const bridgeRows = [];
  const relBaselineSet = new Set([
    ...(dedicatedBaselineRes.data || []).map((r) => r.client_id).filter(Boolean),
  ]);

  const bpCountByClient = new Map();
  for (const r of bpRows || []) {
    if (r.client_id) bpCountByClient.set(r.client_id, (bpCountByClient.get(r.client_id) || 0) + 1);
  }
  const finSet = new Set((finRows || []).map((r) => r.client_id).filter(Boolean));
  const syncByClientId = new Map((syncRows || []).map((r) => [r.client_id, r]));
  const gridCountByName = new Map();
  for (const g of gridMetaRows || []) {
    if (g.client_name) gridCountByName.set(g.client_name, (gridCountByName.get(g.client_name) || 0) + 1);
  }
  const gridBaselineSet = new Set((bridgeRows || []).map((b) => b.client_name).filter(Boolean));

  const results = [];
  let totalRemainingGridRows = 0;

  for (const c of clients || []) {
    const blockers = [];
    const phase9CalcMode = "pure_relational";
    const isPureRel = true;
    const bpCount = bpCountByClient.get(c.id) || 0;
    const hasTenantKeyInfo = tkiSet.has(c.id);
    if (!hasTenantKeyInfo) blockers.push("missing tenant_key_info");
    if (!finSet.has(c.id)) blockers.push("missing pulse_financial_configs");
    const syncCfg = syncByClientId.get(c.id);
    if (!syncCfg) {
      blockers.push("missing pulse_master_sync_configs");
    } else if (!syncCfg.sync_orchestrator_backfilled_at) {
      blockers.push("missing sync_orchestrator_backfilled_at");
    }

    const hasGridBaseline = gridBaselineSet.has(c.client_name);
    const hasRelationalBaseline = relBaselineSet.has(c.id);
    const bridgeMode = String(c.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    if (schema.schemaReady && (hasGridBaseline || bridgeMode !== "off") && !hasRelationalBaseline) {
      blockers.push("SheetBridgeBaseline not yet migrated to pulse_sheet_bridge_baselines");
    }

    const remainingGridRows = gridCountByName.get(c.client_name) || 0;
    totalRemainingGridRows += remainingGridRows;

    const ready = blockers.length === 0;
    results.push({
      clientName: c.client_name,
      clientId: c.id,
      status: String(c.status || "live").toLowerCase(),
      phase9CalcMode,
      hasTenantKeyInfo,
      blueprintRetired: isPureRel && bpCount === 0,
      gridStorageRetired: true,
      gridRetiredAt: c.metadata?.grid_retirement_state?.retiredAt || null,
      blueprintTabsCount: bpCount,
      hasRelationalBaseline,
      hasLegacyGridBaseline: hasGridBaseline,
      remainingGridRows,
      ready,
      blockers,
    });
  }

  return {
    checkedAt,
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    readyClientsCount: results.filter((r) => r.ready).length,
    notReadyClientsCount: results.filter((r) => !r.ready).length,
    retiredClientsCount: results.filter((r) => r.gridStorageRetired).length,
    totalRemainingGridRows,
    results,
  };
}

export async function retireClientGridStorage(
  clientName,
  {
    dryRun = true,
    createSafetyBackup = true,
    triggeredBy = "Admin",
  } = {}
) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");
  if (!clientName || !String(clientName).trim()) {
    throw new Error("clientName is required.");
  }

  const isDryRun = dryRun !== false;
  const schema = await checkPhase6eRetirementSchemaStatus({ forceRefresh: true });
  if (!isDryRun && !schema.schemaReady) {
    throw new Error("Migration 0020 must be applied before retiring grid storage.");
  }

  // Migrate baseline automatically if present before readiness validation
  if (!isDryRun) {
    await migrateSheetBridgeBaselinesToRelational({ clientName, dryRun: false });
  }

  const readiness = await verifyZeroGridReadiness({ clientName });
  const target = readiness.results?.[0];
  if (!target) throw new Error(`Client "${clientName}" not found.`);

  if (!isDryRun && !target.ready) {
    throw new Error(
      `Cannot retire grid storage for ${target.clientName}: ${target.blockers.join("; ")}`
    );
  }

  if (isDryRun) {
    return {
      dryRun: true,
      clientName: target.clientName,
      ready: target.ready,
      blockers: target.blockers,
      wouldPurgeGridRows: target.remainingGridRows,
      alreadyRetired: target.gridStorageRetired,
    };
  }

  let safetySnapshotId = null;
  if (createSafetyBackup) {
    const { createClientSnapshot } = await import("./supabaseBackupService.js");
    const snap = await createClientSnapshot({
      clientName: target.clientName,
      triggerType: "pre_grid_retirement",
      label: "Pre-Phase 6E grid retirement snapshot (Format v2)",
      createdBy: triggeredBy,
    });
    safetySnapshotId = snap?.id || null;
  }

  const nowIso = new Date().toISOString();
  const { data: curClient, error: curErr } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", target.clientId)
    .maybeSingle();
  if (curErr || !curClient) {
    throw new Error(curErr?.message || `Failed reading client metadata for ${target.clientName}.`);
  }

  const nextMeta = {
    ...(curClient.metadata || {}),
    grid_retirement_state: {
      retiredAt: nowIso,
      purgedGridRows: target.remainingGridRows,
      safetySnapshotId,
      triggeredBy,
    },
  };

  const { error: upErr } = await supabase
    .from("clients")
    .update({
      metadata: nextMeta,
    })
    .eq("id", target.clientId);
  if (upErr) {
    throw new Error(`Failed setting grid_retirement_state for ${target.clientName}: ${upErr.message}`);
  }

  const [
    { invalidateMasterEngineCache },
    { invalidateClientRelationalMasterCache },
    { invalidateClientRelationalReconCache },
  ] = await Promise.all([
    import("./masterEngineService.js"),
    import("./relationalMasterService.js"),
    import("./relationalReconService.js"),
  ]);
  invalidateMasterEngineCache(target.clientName);
  invalidateClientRelationalMasterCache(target.clientName);
  invalidateClientRelationalReconCache(target.clientName);

  return {
    dryRun: false,
    clientName: target.clientName,
    retired: true,
    retiredAt: nowIso,
    purgedGridRows: target.remainingGridRows,
    safetySnapshotId,
  };
}

export async function retireAllClientsGridStorage({
  dryRun = true,
  createSafetyBackup = true,
  triggeredBy = "Admin",
} = {}) {
  const readiness = await verifyZeroGridReadiness();
  const results = [];
  for (const r of readiness.results || []) {
    try {
      results.push(
        await retireClientGridStorage(r.clientName, {
          dryRun,
          createSafetyBackup,
          triggeredBy,
        })
      );
    } catch (err) {
      results.push({
        dryRun: dryRun !== false,
        clientName: r.clientName,
        error: err.message,
      });
    }
  }
  return {
    dryRun: dryRun !== false,
    clientsProcessed: results.length,
    retiredCount: results.filter((r) => r.retired || r.wouldPurgeGridRows >= 0).length,
    totalPurgedOrEligibleRows: results.reduce(
      (sum, r) => sum + (Number(r.purgedGridRows ?? r.wouldPurgeGridRows) || 0),
      0
    ),
    results,
  };
}

export async function migrateSheetBridgeBaselinesToDedicatedTable({
  dryRun = true,
} = {}) {
  return {
    dryRun: dryRun !== false,
    retired: true,
    schemaReady: true,
    baselinesFound: 0,
    migratedCount: 0,
    results: [],
  };
}

/**
 * Phase 9D: Read-only readiness check for retiring `pulse_client_tab_blueprints`.
 * Ensures a tenant is on `pure_relational` with complete `tenant_key_info` +
 * `pulse_financial_configs` + `pulse_master_sync_configs` before any blueprint purge.
 */
export async function verifyBlueprintRetirementReadiness({ clientName = null, onlyActive = false } = {}) {
  const checkedAt = new Date().toISOString();
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");

  let clientQuery = supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clientName) {
    clientQuery = clientQuery.ilike("client_name", escapeIlikeExact(String(clientName).trim()));
  }
  const { data: rawClients, error: cErr } = await clientQuery;
  if (cErr) throw new Error(`verifyBlueprintRetirementReadiness clients query failed: ${cErr.message}`);

  const clients = (rawClients || []).filter((c) => {
    if (!onlyActive) return true;
    const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    return Boolean(c.client_name) && !["inactive", "archived", "suspended"].includes(st);
  });

  const clientIds = clients.map((c) => c.id).filter(Boolean);
  const filterByClient = Boolean(clientName && clientIds.length > 0);

  const fetchPaged_ = async (buildQuery, orderCol, label) => {
    const all = [];
    for (let from = 0; ; from += 1000) {
      const { data: page, error: qErr } = await buildQuery()
        .order(orderCol, { ascending: true })
        .range(from, from + 999);
      if (qErr) throw new Error(`verifyBlueprintRetirementReadiness ${label} query failed: ${qErr.message}`);
      if (!Array.isArray(page) || page.length === 0) break;
      all.push(...page);
      if (page.length < 1000) break;
    }
    return all;
  };

  const [tkiRows, finRows, syncRows] = await Promise.all([
    fetchPaged_(
      () => {
        let q = supabase.from("tenant_key_info").select("client_id, fy_start_date, payroll_tax_tables");
        if (filterByClient) q = q.in("client_id", clientIds);
        return q;
      },
      "client_id",
      "tenant_key_info"
    ),
    fetchPaged_(
      () => {
        let q = supabase.from("pulse_financial_configs").select("client_id");
        if (filterByClient) q = q.in("client_id", clientIds);
        return q;
      },
      "client_id",
      "pulse_financial_configs"
    ),
    fetchPaged_(
      () => {
        let q = supabase.from("pulse_master_sync_configs").select("client_id, sync_orchestrator_backfilled_at");
        if (filterByClient) q = q.in("client_id", clientIds);
        return q;
      },
      "client_id",
      "pulse_master_sync_configs"
    ),
  ]);
  const bpRows = [];

  const bpCountByClient = new Map();
  for (const r of bpRows) {
    if (r?.client_id) bpCountByClient.set(r.client_id, (bpCountByClient.get(r.client_id) || 0) + 1);
  }
  const tkiByClient = new Map(tkiRows.map((r) => [r.client_id, r]));
  const finSet = new Set(finRows.map((r) => r.client_id).filter(Boolean));
  const syncByClient = new Map(syncRows.map((r) => [r.client_id, r]));

  const results = [];
  let totalBlueprintRowsRemaining = 0;
  let burnInBridgeActiveCount = 0;

  for (const c of clients) {
    const blockers = [];
    const clientMode = "supabase";
    const masterMode = "supabase";
    const phase8Mode = "pure_relational";
    const phase9CalcMode = "pure_relational";
    const gridRetired = true;
    const bridgeMode = String(c.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    const burnInBridgeActive = bridgeMode === "live" || bridgeMode === "dry_run";
    if (burnInBridgeActive) burnInBridgeActiveCount++;

    const tki = tkiByClient.get(c.id);
    if (!tki) {
      blockers.push("missing tenant_key_info");
    } else {
      if (!String(tki.fy_start_date || "").trim()) blockers.push("tenant_key_info.fy_start_date is blank");
      if (!tki.payroll_tax_tables || Object.keys(tki.payroll_tax_tables).length === 0) {
        blockers.push("tenant_key_info.payroll_tax_tables is empty");
      }
    }
    if (!finSet.has(c.id)) blockers.push("missing pulse_financial_configs");
    const syncCfg = syncByClient.get(c.id);
    if (!syncCfg) {
      blockers.push("missing pulse_master_sync_configs");
    } else if (!syncCfg.sync_orchestrator_backfilled_at) {
      blockers.push("missing sync_orchestrator_backfilled_at");
    }

    const blueprintRowsCount = bpCountByClient.get(c.id) || 0;
    totalBlueprintRowsRemaining += blueprintRowsCount;

    results.push({
      clientName: c.client_name,
      clientId: c.id,
      status: String(c?.metadata?.statusOverride || c.status || "live").trim().toLowerCase(),
      phase8Mode,
      phase9CalcMode,
      gridStorageRetired: gridRetired,
      blueprintRowsCount,
      alreadyRetired: phase9CalcMode === "pure_relational" && blueprintRowsCount === 0,
      sheetBridgeMode: bridgeMode,
      burnInBridgeActive,
      ready: blockers.length === 0,
      blockers,
    });
  }

  return {
    checkedAt,
    clientsChecked: results.length,
    readyClientsCount: results.filter((r) => r.ready).length,
    notReadyClientsCount: results.filter((r) => !r.ready).length,
    alreadyRetiredCount: results.filter((r) => r.alreadyRetired).length,
    totalBlueprintRowsRemaining,
    burnInBridgeActiveCount,
    results,
  };
}

/**
 * Phase 9D: Retires (purges) `pulse_client_tab_blueprints` rows for a client
 * once `verifyBlueprintRetirementReadiness` passes. Strictly defaults `dryRun = true`.
 * Never modifies `sheet_bridge_mode` (live Option 1 burn-in bridge runs blueprint-free).
 */
export async function retireClientTabBlueprints(
  clientName,
  {
    dryRun = true,
    createSafetyBackup = true,
    triggeredBy = "Admin",
  } = {}
) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");
  if (!clientName || !String(clientName).trim()) {
    throw new Error("clientName is required.");
  }

  const isDryRun = dryRun !== false;
  const readiness = await verifyBlueprintRetirementReadiness({ clientName });
  const target = readiness.results?.[0];
  if (!target) throw new Error(`Client "${clientName}" not found.`);

  if (!isDryRun && !target.ready) {
    throw new Error(
      `Cannot retire blueprints for ${target.clientName}: ${target.blockers.join("; ")}`
    );
  }

  if (isDryRun) {
    return {
      dryRun: true,
      retired: true,
      rowCount: 0,
      clientName: target.clientName,
      ready: target.ready,
      blockers: target.blockers,
      wouldPurgeBlueprintRows: 0,
      alreadyRetired: target.alreadyRetired,
      sheetBridgeMode: target.sheetBridgeMode,
      burnInBridgeActive: target.burnInBridgeActive,
    };
  }

  const safetySnapshotId = null;
  const nowIso = new Date().toISOString();
  const { data: curClient, error: curErr } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", target.clientId)
    .maybeSingle();
  if (curErr || !curClient) {
    throw new Error(curErr?.message || `Failed reading client metadata for ${target.clientName}.`);
  }

  const nextMeta = {
    ...(curClient.metadata || {}),
    blueprint_retirement_state: {
      retiredAt: nowIso,
      purgedBlueprintRows: 0,
      safetySnapshotId,
      triggeredBy,
    },
  };
  const { error: upErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", target.clientId);
  if (upErr) {
    throw new Error(`Failed recording blueprint_retirement_state for ${target.clientName}: ${upErr.message}`);
  }

  const { invalidateMasterEngineCache } = await import("./masterEngineService.js");
  invalidateMasterEngineCache(target.clientName);

  return {
    dryRun: false,
    clientName: target.clientName,
    retired: true,
    rowCount: 0,
    retiredAt: nowIso,
    purgedBlueprintRows: 0,
    safetySnapshotId,
    sheetBridgeMode: target.sheetBridgeMode,
    burnInBridgeActive: target.burnInBridgeActive,
  };
}
