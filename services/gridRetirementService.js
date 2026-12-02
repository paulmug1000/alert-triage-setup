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

  const checks = await Promise.all([
    supabase.from("clients").select("grid_storage_retired, grid_retired_at").limit(1),
    supabase.from("pulse_master_sync_configs").select("sheet_bridge_baseline").limit(1),
  ]);

  const errors = checks.map((c) => c.error?.message).filter(Boolean);
  const schemaReady = errors.length === 0;
  const status = {
    schemaReady,
    migrationSql,
    error: errors.join("; ") || null,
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

  const gridCountPromise = (async () => {
    try {
      const r = await supabase
        .from("master_sheet_grids")
        .select("id", { count: "exact", head: true });
      return r.count ?? 0;
    } catch {
      return 0;
    }
  })();

  if (!schema.schemaReady) {
    const remainingGridRows = await gridCountPromise;
    return {
      schemaReady: false,
      migrationSql: schema.migrationSql,
      retiredClientsCount: 0,
      remainingGridRows,
      migratedBaselinesCount: 0,
      error: schema.error || null,
    };
  }

  const [retiredResp, baselineResp, dedicatedBaselineResp, remainingGridRows] = await Promise.all([
    supabase.from("clients").select("id", { count: "exact", head: true }).eq("grid_storage_retired", true),
    supabase
      .from("pulse_master_sync_configs")
      .select("client_id")
      .not("sheet_bridge_baseline", "is", null),
    checkPhase6fBaselineTableSchemaStatus().then(async (s6f) => {
      if (!s6f.schemaReady) return { data: [] };
      const res = await supabase.from("pulse_sheet_bridge_baselines").select("client_id");
      return res.error ? { data: [] } : res;
    }),
    gridCountPromise,
  ]);

  const migratedClientIds = new Set([
    ...(baselineResp.data || []).map((r) => r.client_id).filter(Boolean),
    ...(dedicatedBaselineResp.data || []).map((r) => r.client_id).filter(Boolean),
  ]);

  return {
    schemaReady: true,
    migrationSql: schema.migrationSql,
    retiredClientsCount: retiredResp.count ?? 0,
    remainingGridRows,
    migratedBaselinesCount: migratedClientIds.size,
  };
}

export async function migrateSheetBridgeBaselinesToRelational({
  clientName = null,
  dryRun = true,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");

  const isDryRun = dryRun !== false;
  if (!isDryRun) {
    const schema = await checkPhase6eRetirementSchemaStatus({ forceRefresh: true });
    if (!schema.schemaReady) {
      throw new Error("Migration 0020 must be applied before migrating SheetBridgeBaseline rows to pulse_master_sync_configs.");
    }
  }

  let q = supabase
    .from("master_sheet_grids")
    .select("client_id, client_name, notes_grid, updated_at")
    .eq("sheet_role", "master")
    .eq("tab_name", "SheetBridgeBaseline")
    .order("client_name", { ascending: true });
  if (clientName) {
    q = q.ilike("client_name", escapeIlikeExact(String(clientName).trim()));
  }
  const { data: baselineRows, error } = await q;
  if (error) throw new Error(`Failed reading SheetBridgeBaseline rows: ${error.message}`);

  const results = [];
  let migratedCount = 0;

  for (const row of baselineRows || []) {
    let targetClientId = row.client_id;
    let targetClientName = row.client_name;
    if (!targetClientId && targetClientName) {
      const { data: cRow } = await supabase
        .from("clients")
        .select("id, client_name")
        .ilike("client_name", escapeIlikeExact(targetClientName))
        .maybeSingle();
      if (cRow) {
        targetClientId = cRow.id;
        targetClientName = cRow.client_name;
      }
    }
    const tabCount =
      row.notes_grid?.tabs && typeof row.notes_grid.tabs === "object"
        ? Object.keys(row.notes_grid.tabs).length
        : 0;

    if (!targetClientId) {
      results.push({
        clientName: targetClientName,
        status: "skipped_no_client_id",
        tabCount,
      });
      continue;
    }

    if (isDryRun) {
      results.push({
        clientName: targetClientName,
        clientId: targetClientId,
        status: "would_migrate",
        driveVersion: String(row.notes_grid?.driveVersion || ""),
        tabCount,
      });
      continue;
    }

    const nowIso = new Date().toISOString();
    const payload = row.notes_grid && typeof row.notes_grid === "object" ? row.notes_grid : {};
    const { error: upErr } = await supabase
      .from("pulse_master_sync_configs")
      .upsert(
        {
          client_id: targetClientId,
          client_name: targetClientName,
          sheet_bridge_baseline: payload,
          updated_at: nowIso,
        },
        { onConflict: "client_id" }
      );
    if (upErr) {
      throw new Error(`Failed migrating bridge baseline for ${targetClientName}: ${upErr.message}`);
    }

    // Lossless read-back check
    const { data: readBack, error: rbErr } = await supabase
      .from("pulse_master_sync_configs")
      .select("sheet_bridge_baseline")
      .eq("client_id", targetClientId)
      .maybeSingle();
    if (rbErr || JSON.stringify(readBack?.sheet_bridge_baseline || {}) !== JSON.stringify(payload)) {
      throw new Error(`Baseline read-back verification failed for ${targetClientName}.`);
    }

    migratedCount++;
    results.push({
      clientName: targetClientName,
      clientId: targetClientId,
      status: "migrated",
      driveVersion: String(payload?.driveVersion || ""),
      tabCount,
    });
  }

  return {
    dryRun: isDryRun,
    baselinesFound: (baselineRows || []).length,
    migratedCount,
    results,
  };
}

export async function verifyZeroGridReadiness({ clientName = null } = {}) {
  const checkedAt = new Date().toISOString();
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");

  const schema = await checkPhase6eRetirementSchemaStatus();

  const clientCols = [
    "id",
    "client_name",
    "status",
    "client_mode",
    "master_mode",
    "jobs_mode",
    "jobs_read_mode",
    "inputs_mode",
    "inputs_read_mode",
    "master_ingestion_mode",
    "master_read_mode",
    "recon_mode",
    "recon_read_mode",
    "financials_mode",
    "financials_read_mode",
    "client_compute_mode",
    "master_compute_mode",
    "connector_pull_mode",
    "sync_orchestrator_mode",
    "phase8_mode",
    "phase9_calc_mode",
    ...(schema.schemaReady ? ["grid_storage_retired", "grid_retired_at"] : []),
    "metadata",
  ].join(", ");

  let clientQuery = supabase.from("clients").select(clientCols).order("client_name", { ascending: true });
  if (clientName) {
    clientQuery = clientQuery.ilike("client_name", escapeIlikeExact(String(clientName).trim()));
  }
  let { data: clients, error: cErr } = await clientQuery;
  if (cErr && /phase8_mode|phase9_calc_mode/i.test(String(cErr.message || ""))) {
    const fallbackCols = [
      "id",
      "client_name",
      "status",
      "client_mode",
      "master_mode",
      "jobs_mode",
      "jobs_read_mode",
      "inputs_mode",
      "inputs_read_mode",
      "master_ingestion_mode",
      "master_read_mode",
      "recon_mode",
      "recon_read_mode",
      "financials_mode",
      "financials_read_mode",
      "client_compute_mode",
      "master_compute_mode",
      "connector_pull_mode",
      "sync_orchestrator_mode",
      ...(schema.schemaReady ? ["grid_storage_retired", "grid_retired_at"] : []),
      "metadata",
    ].join(", ");
    let fallbackQuery = supabase.from("clients").select(fallbackCols).order("client_name", { ascending: true });
    if (clientName) {
      fallbackQuery = fallbackQuery.ilike("client_name", escapeIlikeExact(String(clientName).trim()));
    }
    ({ data: clients, error: cErr } = await fallbackQuery);
  }
  if (cErr) throw new Error(`verifyZeroGridReadiness clients query failed: ${cErr.message}`);

  // Never select the full sheet_bridge_baseline JSONB blob across all tenants; use relBaselineRes below instead
  const syncSelect = "client_id, client_name, sync_orchestrator_backfilled_at";

  const clientIds = (clients || []).map((c) => c.id).filter(Boolean);
  const filterByClient = Boolean(clientName && clientIds.length > 0);
  const cleanClientPattern = clientName ? escapeIlikeExact(String(clientName).trim()) : null;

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

  const [bpRes, tkiRes, finRes, syncRes, gridMetaRows, bridgeRes, relBaselineRes, dedicatedBaselineRes] = await Promise.all([
    fetchPagedQuery_(
      () => {
        let q = supabase.from("pulse_client_tab_blueprints").select("client_id");
        if (filterByClient) q = q.in("client_id", clientIds);
        return q;
      },
      "id",
      "blueprints"
    ),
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
    (async () => {
      const all = [];
      for (let from = 0; ; from += 1000) {
        let gq = supabase
          .from("master_sheet_grids")
          .select("client_name")
          .order("client_name", { ascending: true })
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (cleanClientPattern) gq = gq.ilike("client_name", cleanClientPattern);
        const { data: page, error: gErr } = await gq;
        if (gErr) throw new Error(`verifyZeroGridReadiness master_sheet_grids query failed: ${gErr.message}`);
        if (!Array.isArray(page) || page.length === 0) break;
        all.push(...page);
        if (page.length < 1000) break;
      }
      return all;
    })(),
    fetchPagedQuery_(
      () => {
        let q = supabase
          .from("master_sheet_grids")
          .select("client_name")
          .eq("sheet_role", "master")
          .eq("tab_name", "SheetBridgeBaseline");
        if (cleanClientPattern) q = q.ilike("client_name", cleanClientPattern);
        return q;
      },
      "id",
      "bridge baseline"
    ),
    schema.schemaReady
      ? fetchPagedQuery_(
        () => {
          let q = supabase
            .from("pulse_master_sync_configs")
            .select("client_id")
            .not("sheet_bridge_baseline->tabs", "is", null);
          if (filterByClient) q = q.in("client_id", clientIds);
          return q;
        },
        "client_id",
        "relational bridge baseline"
      )
      : Promise.resolve({ data: [], error: null }),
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

  if (bpRes.error) throw new Error(`verifyZeroGridReadiness blueprints query failed: ${bpRes.error.message}`);
  if (finRes.error) throw new Error(`verifyZeroGridReadiness financials query failed: ${finRes.error.message}`);
  if (syncRes.error) throw new Error(`verifyZeroGridReadiness sync configs query failed: ${syncRes.error.message}`);
  if (bridgeRes.error) throw new Error(`verifyZeroGridReadiness bridge baseline query failed: ${bridgeRes.error.message}`);
  if (relBaselineRes.error) throw new Error(`verifyZeroGridReadiness relational bridge baseline query failed: ${relBaselineRes.error.message}`);

  const bpRows = bpRes.data;
  const tkiSet = new Set((tkiRes?.data || []).map((r) => r.client_id).filter(Boolean));
  const finRows = finRes.data;
  const syncRows = syncRes.data;
  const bridgeRows = bridgeRes.data;
  const relBaselineSet = new Set([
    ...(relBaselineRes.data || []).map((r) => r.client_id).filter(Boolean),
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
    const checkEq = (field, expected) => {
      const actual = String(c[field] || c.metadata?.[field] || "").trim().toLowerCase();
      if (actual !== expected) blockers.push(`${field}=${actual || "unset"} (expected ${expected})`);
    };

    checkEq("client_mode", "supabase");
    checkEq("master_mode", "supabase");
    checkEq("jobs_mode", "relational");
    checkEq("jobs_read_mode", "relational");
    checkEq("inputs_mode", "relational");
    checkEq("inputs_read_mode", "relational");
    checkEq("master_ingestion_mode", "relational");
    checkEq("master_read_mode", "relational");
    checkEq("recon_mode", "relational");
    checkEq("recon_read_mode", "relational");
    checkEq("financials_mode", "relational");
    checkEq("financials_read_mode", "relational");
    checkEq("client_compute_mode", "native");
    checkEq("master_compute_mode", "native");
    checkEq("connector_pull_mode", "native");
    checkEq("sync_orchestrator_mode", "native");

    const phase9CalcMode = String(c.phase9_calc_mode || c.metadata?.phase9_calc_mode || "blueprint_ast")
      .trim()
      .toLowerCase();
    const isPureRel = phase9CalcMode === "pure_relational";
    const bpCount = bpCountByClient.get(c.id) || 0;
    const hasTenantKeyInfo = tkiSet.has(c.id);
    if (isPureRel) {
      if (!hasTenantKeyInfo) blockers.push("missing tenant_key_info");
    } else if (bpCount === 0) {
      blockers.push("missing pulse_client_tab_blueprints");
    }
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
      blockers.push("SheetBridgeBaseline not yet migrated to pulse_master_sync_configs");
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
      gridStorageRetired: Boolean(c.grid_storage_retired),
      gridRetiredAt: c.grid_retired_at || null,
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
      grid_storage_retired: true,
      grid_retired_at: nowIso,
      metadata: nextMeta,
    })
    .eq("id", target.clientId);
  if (upErr) {
    throw new Error(`Failed setting grid_storage_retired for ${target.clientName}: ${upErr.message}`);
  }

  if (target.remainingGridRows > 0) {
    const { error: delErr } = await supabase
      .from("master_sheet_grids")
      .delete()
      .eq("client_name", target.clientName);
    if (delErr) {
      throw new Error(`Failed purging master_sheet_grids for ${target.clientName}: ${delErr.message}`);
    }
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
  clientName = null,
  dryRun = true,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");
  const isDryRun = dryRun !== false;
  const s6f = await checkPhase6fBaselineTableSchemaStatus({ forceRefresh: !isDryRun });
  if (!isDryRun && !s6f.schemaReady) {
    throw new Error("Migration 0022 must be applied in Supabase SQL Editor first.");
  }

  let q = supabase
    .from("pulse_master_sync_configs")
    .select("client_id, client_name, sheet_bridge_baseline, updated_at")
    .not("sheet_bridge_baseline", "is", null)
    .order("client_name", { ascending: true });
  if (clientName) {
    q = q.ilike("client_name", escapeIlikeExact(String(clientName).trim()));
  }
  const { data: cfgRows, error } = await q;
  if (error) throw new Error(`Failed reading legacy sync config baselines: ${error.message}`);

  const results = [];
  let migratedCount = 0;
  for (const row of cfgRows || []) {
    const baseline = row.sheet_bridge_baseline && typeof row.sheet_bridge_baseline === "object" ? row.sheet_bridge_baseline : {};
    const tabs = baseline.tabs && typeof baseline.tabs === "object" ? baseline.tabs : {};
    const tabCount = Object.keys(tabs).length;
    if (isDryRun) {
      results.push({ clientName: row.client_name, status: "would_migrate", tabCount });
      continue;
    }
    const { error: upErr } = await supabase.from("pulse_sheet_bridge_baselines").upsert(
      {
        client_id: row.client_id,
        client_name: row.client_name,
        drive_version: String(baseline.driveVersion || ""),
        note_bounds_version: Number(baseline.noteBoundsVersion || 2),
        tabs,
        updated_at: baseline.updatedAt || row.updated_at || new Date().toISOString(),
      },
      { onConflict: "client_id" }
    );
    if (upErr) throw new Error(`Dedicated baseline upsert failed (${row.client_name}): ${upErr.message}`);
    const { error: clrErr } = await supabase
      .from("pulse_master_sync_configs")
      .update({ sheet_bridge_baseline: null })
      .eq("client_id", row.client_id);
    if (clrErr) throw new Error(`Legacy baseline clear failed (${row.client_name}): ${clrErr.message}`);
    migratedCount++;
    results.push({ clientName: row.client_name, status: "migrated", tabCount });
  }
  return {
    dryRun: isDryRun,
    schemaReady: s6f.schemaReady,
    baselinesFound: (cfgRows || []).length,
    migratedCount,
    results,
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

  const clientCols = [
    "id",
    "client_name",
    "status",
    "client_mode",
    "master_mode",
    "grid_storage_retired",
    "phase8_mode",
    "phase9_calc_mode",
    "metadata",
  ].join(", ");

  let clientQuery = supabase.from("clients").select(clientCols).order("client_name", { ascending: true });
  if (clientName) {
    clientQuery = clientQuery.ilike("client_name", escapeIlikeExact(String(clientName).trim()));
  }
  let { data: rawClients, error: cErr } = await clientQuery;
  if (cErr && /phase9_calc_mode|phase8_mode|grid_storage_retired/i.test(String(cErr.message || ""))) {
    let fallbackQuery = supabase
      .from("clients")
      .select("id, client_name, status, client_mode, master_mode, metadata")
      .order("client_name", { ascending: true });
    if (clientName) {
      fallbackQuery = fallbackQuery.ilike("client_name", escapeIlikeExact(String(clientName).trim()));
    }
    ({ data: rawClients, error: cErr } = await fallbackQuery);
  }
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

  const [bpRows, tkiRows, finRows, syncRows] = await Promise.all([
    fetchPaged_(
      () => {
        let q = supabase.from("pulse_client_tab_blueprints").select("client_id");
        if (filterByClient) q = q.in("client_id", clientIds);
        return q;
      },
      "id",
      "blueprints"
    ),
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
    const clientMode = String(c.client_mode || c.metadata?.client_mode || "").trim().toLowerCase();
    const masterMode = String(c.master_mode || c.metadata?.master_mode || "").trim().toLowerCase();
    const phase8Mode = String(c.phase8_mode || c.metadata?.phase8_mode || "legacy_hybrid").trim().toLowerCase();
    const phase9CalcMode = String(c.phase9_calc_mode || c.metadata?.phase9_calc_mode || "blueprint_ast").trim().toLowerCase();
    const gridRetired = Boolean(c.grid_storage_retired);
    const bridgeMode = String(c.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    const burnInBridgeActive = bridgeMode === "live" || bridgeMode === "dry_run";
    if (burnInBridgeActive) burnInBridgeActiveCount++;

    if (clientMode !== "supabase") blockers.push(`client_mode=${clientMode || "unset"} (expected supabase)`);
    if (masterMode !== "supabase") blockers.push(`master_mode=${masterMode || "unset"} (expected supabase)`);
    if (!gridRetired) blockers.push("grid_storage_retired is false");
    if (phase8Mode !== "pure_relational") blockers.push(`phase8_mode=${phase8Mode} (expected pure_relational)`);
    if (phase9CalcMode !== "pure_relational") blockers.push(`phase9_calc_mode=${phase9CalcMode} (expected pure_relational)`);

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
      clientName: target.clientName,
      ready: target.ready,
      blockers: target.blockers,
      wouldPurgeBlueprintRows: target.blueprintRowsCount,
      alreadyRetired: target.alreadyRetired,
      sheetBridgeMode: target.sheetBridgeMode,
      burnInBridgeActive: target.burnInBridgeActive,
    };
  }

  let safetySnapshotId = null;
  if (createSafetyBackup && target.blueprintRowsCount > 0) {
    const { createClientSnapshot } = await import("./supabaseBackupService.js");
    const snap = await createClientSnapshot({
      clientName: target.clientName,
      triggerType: "pre_blueprint_retirement",
      label: "Pre-Phase 9D blueprint retirement snapshot",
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

  if (target.blueprintRowsCount > 0) {
    const { error: delErr } = await supabase
      .from("pulse_client_tab_blueprints")
      .delete()
      .eq("client_id", target.clientId);
    if (delErr) {
      throw new Error(`Failed purging pulse_client_tab_blueprints for ${target.clientName}: ${delErr.message}`);
    }
  }

  const nextMeta = {
    ...(curClient.metadata || {}),
    blueprint_retirement_state: {
      retiredAt: nowIso,
      purgedBlueprintRows: target.blueprintRowsCount,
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

  const [{ invalidateMasterEngineCache }, { invalidateClientNativeCalcCache }] = await Promise.all([
    import("./masterEngineService.js"),
    import("./nativeClientCalcService.js"),
  ]);
  invalidateMasterEngineCache(target.clientName);
  invalidateClientNativeCalcCache(target.clientName);

  return {
    dryRun: false,
    clientName: target.clientName,
    retired: true,
    retiredAt: nowIso,
    purgedBlueprintRows: target.blueprintRowsCount,
    safetySnapshotId,
    sheetBridgeMode: target.sheetBridgeMode,
    burnInBridgeActive: target.burnInBridgeActive,
  };
}
