/**
 * ============================================================================
 * TENANT RENAME SERVICE
 * ============================================================================
 * Safely renames a tenant across all Supabase tables, virtual/real KeyInfo
 * tabs, AES-256-GCM AAD-bound vault credentials, user assignments,
 * system_config blobs, and in-memory / Redis caches.
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { encryptPayload, decryptPayload, invalidateIntegrationsCache } from "./vaultService.js";
import { invalidateUsersCache, getCanonicalAcSheetId } from "./userPermissions.js";
import { clearAllClientsMemoryCache } from "./workspaces.js";
import { clearSsrClientsMemoryCache } from "./ssrSession.js";
import { invalidateMasterEngineCache } from "./masterEngineService.js";
import { invalidatePmaClientCache, invalidateSheetIdClientMetaCache } from "./cacheService.js";
import { flushAllAlertMemoryCaches, buildAlertFingerprint } from "./alertMemory.js";
import {
  invalidatePrecomputedMemoryCache,
  readPrecomputedCache,
  writePrecomputedCache,
  getPrecomputedClientShardKey,
} from "./triageEngine.js";
import { RELATIONAL_BACKUP_TABLES } from "./supabaseBackupService.js";

const CLIENT_NAME_ONLY_TABLES = [
  "activity_logs",
  "pulse_notes",
  "accounting_invoices",
  "accounting_direct_costs",
  "accounting_pl_lines",
  "crm_deals_raw",
  "time_entries_raw",
  "bank_recon_periods",
  "bank_recon_items",
  "bank_recon_learning_map",
  "ai_usage_logs",
];

const SYSTEM_CONFIG_KEYS = [
  "eom_reporting_control_state",
  "eom_revenue_checks_state",
  "amd_tab_error_notifications",
  "supabase_client_backups_index",
  "client_parity_monitor_state",
  "assigned_expenses_state",
];

export function normalizeTenantClientKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
}

function getVaultRedisKey_(clientKey, tool) {
  return `pulse:vault:client:${normalizeTenantClientKey(clientKey)}:${normalizeTenantClientKey(tool)}`;
}

function getSheetIndexRedisKey_(masterSheetId, tool) {
  return `pulse:vault:sheet:${String(masterSheetId).trim()}:${normalizeTenantClientKey(tool)}`;
}

export function replaceSnapshotClientName_(rawValue, oldClientName, newClientName) {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return { changed: false, value: rawValue };
  }
  const isString = typeof rawValue === "string";
  let parsed = rawValue;
  if (isString) {
    try {
      parsed = JSON.parse(rawValue);
    } catch {
      return { changed: false, value: rawValue };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { changed: false, value: rawValue };
  }
  let changed = false;
  const next = { ...parsed };
  const oldLower = String(oldClientName || "").toLowerCase();
  if (next.clientName === oldClientName) {
    next.clientName = newClientName;
    changed = true;
  }
  if (next.client_name === oldClientName) {
    next.client_name = newClientName;
    changed = true;
  }
  if (typeof next.taskKey === "string" && oldClientName && next.taskKey.toLowerCase().startsWith(`${oldLower}||`)) {
    next.taskKey = `${newClientName}${next.taskKey.slice(oldClientName.length)}`;
    changed = true;
  }
  for (const keyField of ["alertKey", "legacyAlertKey"]) {
    if (typeof next[keyField] === "string" && oldClientName) {
      if (next[keyField].startsWith(`${oldClientName}___`)) {
        next[keyField] = `${newClientName}___${next[keyField].slice(oldClientName.length + 3)}`;
        changed = true;
      } else if (next[keyField].toLowerCase().startsWith(`${oldLower}||`)) {
        next[keyField] = `${newClientName}${next[keyField].slice(oldClientName.length)}`;
        changed = true;
      }
    }
  }
  if (next.alertData !== undefined && next.alertData !== null) {
    const nested = replaceSnapshotClientName_(next.alertData, oldClientName, newClientName);
    if (nested.changed) {
      next.alertData = nested.value;
      changed = true;
    }
  }
  if (!changed) return { changed: false, value: rawValue };
  return { changed: true, value: isString ? JSON.stringify(next) : next };
}

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function renameClientReferencesRecursive_(node, oldClientName, newClientName) {
  if (Array.isArray(node)) {
    let anyChanged = false;
    const mapped = node.map((item) => {
      const res = renameClientReferencesRecursive_(item, oldClientName, newClientName);
      if (res.changed) anyChanged = true;
      return res.value;
    });
    return { changed: anyChanged, value: anyChanged ? mapped : node };
  }
  if (!node || typeof node !== "object") {
    return { changed: false, value: node };
  }
  let anyChanged = false;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    let nextKey = k === oldClientName ? newClientName : k;
    if (oldClientName && k.startsWith(`${oldClientName}___`)) {
      nextKey = `${newClientName}___${k.slice(oldClientName.length + 3)}`;
    }
    if (FORBIDDEN_PROTO_KEYS.has(k) || FORBIDDEN_PROTO_KEYS.has(nextKey)) {
      anyChanged = true;
      continue;
    }
    if (nextKey !== k) anyChanged = true;
    if (v === oldClientName && (k === "clientName" || k === "client_name" || k === "client")) {
      out[nextKey] = newClientName;
      anyChanged = true;
    } else {
      const child = renameClientReferencesRecursive_(v, oldClientName, newClientName);
      if (child.changed) anyChanged = true;
      out[nextKey] = child.value;
    }
  }
  return { changed: anyChanged, value: anyChanged ? out : node };
}

function patchGridB1Cell_(grid, newClientName) {
  if (!Array.isArray(grid) || grid.length === 0 || !Array.isArray(grid[0])) {
    return { changed: false, grid };
  }
  if (grid[0][1] === newClientName) {
    return { changed: false, grid };
  }
  const cloned = grid.map((row, idx) => (idx === 0 && Array.isArray(row) ? [...row] : row));
  cloned[0][1] = newClientName;
  return { changed: true, grid: cloned };
}

function clearGridB1FormulaCell_(grid) {
  if (!Array.isArray(grid) || grid.length === 0 || !Array.isArray(grid[0])) {
    return { changed: false, grid };
  }
  const current = grid[0][1];
  if (current === undefined || current === null || current === "") {
    return { changed: false, grid };
  }
  const cloned = grid.map((row, idx) => (idx === 0 && Array.isArray(row) ? [...row] : row));
  cloned[0][1] = "";
  return { changed: true, grid: cloned };
}

function decryptWithCandidates_(ciphertext, cleanTool, aadCandidates) {
  let lastErr = null;
  for (const keyCandidate of aadCandidates) {
    const cleanCandidate = normalizeTenantClientKey(keyCandidate);
    if (!cleanCandidate) continue;
    try {
      return decryptPayload(ciphertext, `${cleanCandidate}:${cleanTool}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Unable to decrypt tenant integration payload with candidate AAD keys");
}

async function resolveTargetClientRow_(sb, { clientId, oldClientName }) {
  if (clientId) {
    const { data, error } = await sb
      .from("clients")
      .select("*")
      .eq("id", clientId)
      .maybeSingle();
    if (error) throw new Error(`Failed to look up client by id: ${error.message}`);
    if (data) return data;
  }

  const trimmedOld = String(oldClientName || "").trim();
  if (trimmedOld) {
    const { data: exactData, error: exactErr } = await sb
      .from("clients")
      .select("*")
      .eq("client_name", trimmedOld)
      .maybeSingle();
    if (exactErr) throw new Error(`Failed to look up client "${trimmedOld}": ${exactErr.message}`);
    if (exactData) return exactData;

    const oldNorm = normalizeTenantClientKey(trimmedOld);
    if (oldNorm) {
      const { data: normData, error: normErr } = await sb
        .from("clients")
        .select("*")
        .eq("normalized_key", oldNorm)
        .maybeSingle();
      if (normErr) throw new Error(`Failed to look up client key "${oldNorm}": ${normErr.message}`);
      if (normData) return normData;
    }
  }

  throw new Error("Target client record could not be found.");
}

async function assertNoNameCollision_(sb, { existingId, newClientName, newNormKey }) {
  const { data: allClients, error } = await sb
    .from("clients")
    .select("id, client_name, normalized_key");
  if (error) throw new Error(`Failed to check existing client names: ${error.message}`);

  const lowerNew = newClientName.toLowerCase();
  const conflict = (allClients || []).find((row) => {
    if (row.id === existingId) return false;
    const rowName = String(row.client_name || "").trim().toLowerCase();
    const rowNorm = String(row.normalized_key || normalizeTenantClientKey(row.client_name)).trim();
    return rowName === lowerNew || (newNormKey && rowNorm === newNormKey);
  });

  if (conflict) {
    throw new Error(
      `Another client ("${conflict.client_name}") already uses that name or normalized key ("${conflict.normalized_key}").`
    );
  }
}

async function rekeyTenantIntegrations_({
  sb,
  clientRow,
  oldClientName,
  newClientName,
  oldNormKey,
  newNormKey,
  summary,
}) {
  const candidateKeys = [...new Set([oldNormKey, normalizeTenantClientKey(oldClientName), oldClientName.toLowerCase()].filter(Boolean))];

  const { data: byClientId } = await sb
    .from("tenant_integrations")
    .select("*")
    .eq("client_id", clientRow.id);

  const { data: byClientKey } = await sb
    .from("tenant_integrations")
    .select("*")
    .in("client_key", candidateKeys);

  const uniqueRowsMap = new Map();
  for (const r of [...(byClientId || []), ...(byClientKey || [])]) {
    if (r?.id) uniqueRowsMap.set(r.id, r);
  }
  const rows = [...uniqueRowsMap.values()];
  summary.vaultIntegrationsTotal = rows.length;

  const redisReady = await ensureRedisConnected().catch(() => false);
  const nowIso = new Date().toISOString();
  const appliedVaultRollbacks = [];

  const preparedVaultUpdates = [];
  for (const row of rows) {
    const cleanTool = normalizeTenantClientKey(row.tool);
    if (!cleanTool) continue;

    let parsedPayload = {};
    try {
      parsedPayload = row.encrypted_payload ? JSON.parse(row.encrypted_payload) : {};
    } catch {
      parsedPayload = {};
    }

    const nextPayload = /** @type {any} */ ({
      ...parsedPayload,
      tool: parsedPayload.tool || cleanTool,
      clientKey: newNormKey,
      clientName: newClientName,
      masterSheetId: parsedPayload.masterSheetId || row.master_sheet_id || clientRow.master_sheet_id || "",
      updatedAt: nowIso,
    });

    if (nextPayload.encryptedTokens && !nextPayload.isSharedGrant) {
      const oldAadKey = normalizeTenantClientKey(parsedPayload.clientKey || row.client_key || oldNormKey);
      if (oldAadKey !== newNormKey) {
        const decrypted = decryptWithCandidates_(nextPayload.encryptedTokens, cleanTool, [
          parsedPayload.clientKey,
          row.client_key,
          oldNormKey,
          oldClientName,
        ]);
        nextPayload.encryptedTokens = encryptPayload(decrypted, `${newNormKey}:${cleanTool}`);
      }
    }

    preparedVaultUpdates.push({
      row,
      cleanTool,
      nextPayload,
      serializedPayload: JSON.stringify(nextPayload),
    });
  }

  try {
    for (const { row, cleanTool, nextPayload, serializedPayload } of preparedVaultUpdates) {
      const { error: updErr } = await sb
        .from("tenant_integrations")
        .update({
          client_id: clientRow.id,
          client_key: newNormKey,
          encrypted_payload: serializedPayload,
        })
        .eq("id", row.id);
      if (updErr) {
        throw new Error(`Failed to update tenant_integrations (${cleanTool}): ${updErr.message}`);
      }

      const oldRedisKey = getVaultRedisKey_(row.client_key || oldNormKey, cleanTool);
      const newRedisKey = getVaultRedisKey_(newNormKey, cleanTool);
      const mId = String(nextPayload.masterSheetId || row.master_sheet_id || clientRow.master_sheet_id || "").trim();
      const sheetIdxKey = mId ? getSheetIndexRedisKey_(mId, cleanTool) : "";
      appliedVaultRollbacks.push({
        id: row.id,
        prevClientId: row.client_id,
        prevClientKey: row.client_key,
        prevEncryptedPayload: row.encrypted_payload,
        oldRedisKey,
        newRedisKey,
        sheetIdxKey,
      });

      if (redisReady && redisClient?.isOpen) {
        if (oldRedisKey !== newRedisKey) {
          await redisClient.del(oldRedisKey).catch(() => {});
        }
        await redisClient.set(newRedisKey, serializedPayload).catch(() => {});
        if (sheetIdxKey) {
          await redisClient.set(sheetIdxKey, newRedisKey).catch(() => {});
        }
      }

      summary.vaultIntegrationsUpdated += 1;
    }
  } catch (err) {
    for (const rb of appliedVaultRollbacks.reverse()) {
      const { error: rbErr } = await sb
        .from("tenant_integrations")
        .update({
          client_id: rb.prevClientId,
          client_key: rb.prevClientKey,
          encrypted_payload: rb.prevEncryptedPayload,
        })
        .eq("id", rb.id);
      if (rbErr) {
        console.warn(`[tenantRenameService] Vault rollback warning (${rb.id}):`, rbErr.message);
      }
      if (redisReady && redisClient?.isOpen) {
        if (rb.oldRedisKey !== rb.newRedisKey) {
          await redisClient.del(rb.newRedisKey).catch(() => {});
        }
        if (rb.prevEncryptedPayload) {
          await redisClient.set(rb.oldRedisKey, rb.prevEncryptedPayload).catch(() => {});
        }
        if (rb.sheetIdxKey) {
          await redisClient.set(rb.sheetIdxKey, rb.oldRedisKey).catch(() => {});
        }
      }
    }
    throw err;
  }
}

async function renameKeyedTenantTables_({
  sb,
  clientRow,
  oldClientName,
  newClientName,
  oldNormKey,
  newNormKey,
  summary,
}) {
  let coreUpdatedViaRpc = false;
  let coreRpcVersion = 0;
  const rpcUpdatedTablesSet = new Set();
  if (typeof sb.rpc === "function") {
    const rpcRes = await sb.rpc("rename_tenant_client_core_tx", {
      p_client_id: clientRow.id,
      p_old_name: oldClientName,
      p_new_name: newClientName,
      p_old_norm_key: oldNormKey,
      p_new_norm_key: newNormKey,
    });
    if (!rpcRes?.error) {
      coreUpdatedViaRpc = true;
      coreRpcVersion = Number(rpcRes?.data?.rpc_version || 1);
      const updatedList = Array.isArray(rpcRes?.data?.updated_tables) ? rpcRes.data.updated_tables : ["clients"];
      for (const tbl of updatedList) {
        if (tbl) {
          rpcUpdatedTablesSet.add(tbl);
          if (!summary.tablesUpdated.includes(tbl)) summary.tablesUpdated.push(tbl);
        }
      }
    } else {
      const msg = String(rpcRes.error?.message || "");
      const code = String(rpcRes.error?.code || "");
      const missingRpc =
        code === "PGRST202" ||
        code === "42883" ||
        /schema cache|could not find the function|does not exist/i.test(msg);
      if (!missingRpc) {
        throw new Error(`Atomic tenant core rename failed: ${msg}`);
      }
    }
  }

  if (!coreUpdatedViaRpc) {
    const clientUpdateErr = (
      await sb
        .from("clients")
        .update({ client_name: newClientName, normalized_key: newNormKey })
        .eq("id", clientRow.id)
    ).error;
    if (clientUpdateErr) {
      throw new Error(`Failed to update clients table: ${clientUpdateErr.message}`);
    }
    summary.tablesUpdated.push("clients");

    const normKeyTables = ["client_setup_state", "tenant_key_info"];
    for (const table of normKeyTables) {
      const { error: byIdErr } = await sb
        .from(table)
        .update({ client_name: newClientName, normalized_key: newNormKey })
        .eq("client_id", clientRow.id);
      if (byIdErr) throw new Error(`Failed to update ${table} by client_id: ${byIdErr.message}`);

      const { error: byNameErr } = await sb
        .from(table)
        .update({ client_name: newClientName, normalized_key: newNormKey })
        .eq("client_name", oldClientName);
      if (byNameErr) throw new Error(`Failed to update ${table} by client_name: ${byNameErr.message}`);

      if (oldNormKey) {
        const { error: byNormErr } = await sb
          .from(table)
          .update({ client_name: newClientName, normalized_key: newNormKey })
          .eq("normalized_key", oldNormKey);
        if (byNormErr) throw new Error(`Failed to update ${table} by normalized_key: ${byNormErr.message}`);
      }
      summary.tablesUpdated.push(table);
    }

    for (const table of [
      "sync_schedules",
      "pulse_tax_bills",
      "pulse_crm_overrides",
      "pulse_job_commissions",
      "pulse_job_commission_instalments",
      "pulse_commission_payee_aliases",
      "pulse_employee_bonuses",
      "pulse_employee_adjustments",
      "pulse_employee_terms",
      "pulse_director_dividend_schedules",
      "pulse_director_dividend_items",
      "pulse_pipeline_snapshots",
      "pulse_pipeline_snapshot_items",
      "pulse_ye_journal_treatments",
      "pulse_alerts",
      "pulse_ignored_accounting_items",
      "pulse_matching_affinities",
    ]) {
      const isOptionalTbl = table !== "sync_schedules";
      const { error: byIdErr } = await sb
        .from(table)
        .update({ client_name: newClientName })
        .eq("client_id", clientRow.id);
      if (byIdErr) {
        const msg = String(byIdErr.message || "");
        if (isOptionalTbl && (byIdErr.code === "42P01" || byIdErr.code === "PGRST205" || /does not exist|Could not find/i.test(msg))) {
          continue;
        }
        throw new Error(`Failed to update ${table} by client_id: ${msg}`);
      }

      const { error: byNameErr } = await sb
        .from(table)
        .update({ client_name: newClientName })
        .eq("client_name", oldClientName);
      if (byNameErr) {
        const msg = String(byNameErr.message || "");
        if (isOptionalTbl && (byNameErr.code === "42P01" || byNameErr.code === "PGRST205" || /does not exist|Could not exist|Could not find/i.test(msg))) {
          continue;
        }
        throw new Error(`Failed to update ${table} by client_name: ${msg}`);
      }
      summary.tablesUpdated.push(table);
    }
  }

  // alert_memory: paginated rename client_name and patch clientName inside data_snapshot JSON
  let alertUpdated = 0;
  let prevAlertFirstId = null;
  for (;;) {
    const { data: alertRows, error: alertReadErr } = await sb
      .from("alert_memory")
      .select("id, fingerprint_hash, alert_type, data_snapshot")
      .eq("client_name", oldClientName)
      .order("id", { ascending: true })
      .range(0, 999);
    if (alertReadErr) throw new Error(`Failed reading alert_memory for rename: ${alertReadErr.message}`);
    if (!Array.isArray(alertRows) || alertRows.length === 0) break;
    const firstId = alertRows[0]?.id ?? null;
    if (firstId !== null && firstId === prevAlertFirstId) {
      throw new Error(`Pagination stalled while renaming alert_memory for ${oldClientName} (id=${firstId})`);
    }
    prevAlertFirstId = firstId;
    const nameOnlyAlertIds = [];
    const patchedAlertUpdates = [];
    for (const aRow of alertRows) {
      const snapRes = replaceSnapshotClientName_(aRow.data_snapshot, oldClientName, newClientName);
      if (snapRes.changed) {
        /** @type {Record<string, any>} */
        const patch = { client_name: newClientName, data_snapshot: snapRes.value };
        try {
          const parsedSnap = typeof snapRes.value === "string" ? JSON.parse(snapRes.value) : snapRes.value;
          if (parsedSnap && typeof parsedSnap === "object" && (parsedSnap.alertKey || parsedSnap.type || parsedSnap.flagType || parsedSnap.alertType)) {
            const nextFp = buildAlertFingerprint(parsedSnap);
            if (nextFp) patch.fingerprint_hash = nextFp;
          }
        } catch { }
        patchedAlertUpdates.push({ id: aRow.id, patch });
      } else {
        nameOnlyAlertIds.push(aRow.id);
      }
    }
    for (let i = 0; i < nameOnlyAlertIds.length; i += 200) {
      const chunkIds = nameOnlyAlertIds.slice(i, i + 200);
      const { error } = await sb.from("alert_memory").update({ client_name: newClientName }).in("id", chunkIds);
      if (error) throw new Error(`Failed to update alert_memory batch: ${error.message}`);
    }
    for (let i = 0; i < patchedAlertUpdates.length; i += 25) {
      const slice = patchedAlertUpdates.slice(i, i + 25);
      await Promise.all(
        slice.map(async (u) => {
          const { error } = await sb.from("alert_memory").update(u.patch).eq("id", u.id);
          if (error) {
            const isDup =
              error.code === "23505" || /duplicate key/i.test(String(error.message || ""));
            if (isDup && u.patch.fingerprint_hash) {
              const { fingerprint_hash: _fp, ...fallbackPatch } = u.patch;
              const { error: retryErr } = await sb
                .from("alert_memory")
                .update(fallbackPatch)
                .eq("id", u.id);
              if (!retryErr) return;
              throw new Error(`Failed to update alert_memory (${u.id}) after 23505 fallback: ${retryErr.message}`);
            }
            throw new Error(`Failed to update alert_memory (${u.id}): ${error.message}`);
          }
        })
      );
    }
    alertUpdated += alertRows.length;
    if (alertRows.length < 1000) break;
  }
  summary.alertMemoryRowsUpdated = alertUpdated;
  summary.tablesUpdated.push("alert_memory");

  // pma_tasks: paginated rename matching client_id OR client_name, task_key prefix, and patch clientName/taskKey/alertData inside data_snapshot JSONB
  let tasksUpdated = 0;
  let lastTaskId = null;
  const oldTaskPrefixLower = `${oldClientName.toLowerCase()}||`;
  const hasClientIdCol = await (async () => {
    const probe = await sb.from("pma_tasks").select("client_id").limit(1);
    return !probe?.error;
  })().catch(() => false);
  const escFilterVal = (s) => `"${String(s || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  for (;;) {
    let taskQuery = sb
      .from("pma_tasks")
      .select("id, client_name, fingerprint_hash, alert_type, task_key, data_snapshot");
    if (hasClientIdCol && clientRow.id) {
      taskQuery = taskQuery.or(`client_id.eq.${clientRow.id},client_name.eq.${escFilterVal(oldClientName)}`);
    } else {
      taskQuery = taskQuery.eq("client_name", oldClientName);
    }
    if (lastTaskId !== null) {
      taskQuery = taskQuery.gt("id", lastTaskId);
    }
    const { data: taskRows, error: taskReadErr } = await taskQuery
      .order("id", { ascending: true })
      .range(0, 999);
    if (taskReadErr) throw new Error(`Failed reading pma_tasks for rename: ${taskReadErr.message}`);
    if (!Array.isArray(taskRows) || taskRows.length === 0) break;
    const pageLastId = taskRows[taskRows.length - 1]?.id ?? null;
    if (pageLastId !== null && pageLastId === lastTaskId) {
      throw new Error(`Pagination stalled while renaming pma_tasks for ${oldClientName} (id=${pageLastId})`);
    }
    lastTaskId = pageLastId;
    const nameOnlyTaskIds = [];
    const patchedTaskUpdates = [];
    for (const tRow of taskRows) {
      const snapRes = replaceSnapshotClientName_(tRow.data_snapshot, oldClientName, newClientName);
      const hasPrefix = typeof tRow.task_key === "string" && tRow.task_key.toLowerCase().startsWith(oldTaskPrefixLower);
      if (snapRes.changed || hasPrefix) {
        /** @type {Record<string, any>} */
        const patch = { client_name: newClientName };
        if (snapRes.changed) {
          patch.data_snapshot = snapRes.value;
          try {
            const parsedSnap = typeof snapRes.value === "string" ? JSON.parse(snapRes.value) : snapRes.value;
            const alertObj = parsedSnap?.alertData && typeof parsedSnap.alertData === "object" ? parsedSnap.alertData : parsedSnap;
            if (alertObj && typeof alertObj === "object" && (alertObj.alertKey || alertObj.type || alertObj.flagType || alertObj.alertType)) {
              const nextFp = buildAlertFingerprint(alertObj);
              if (nextFp && nextFp !== tRow.fingerprint_hash) patch.fingerprint_hash = nextFp;
            }
          } catch { }
        }
        if (hasPrefix) patch.task_key = `${newClientName}${tRow.task_key.slice(oldClientName.length)}`;
        patchedTaskUpdates.push({ id: tRow.id, patch });
      } else {
        nameOnlyTaskIds.push(tRow.id);
      }
    }
    for (let i = 0; i < nameOnlyTaskIds.length; i += 200) {
      const chunkIds = nameOnlyTaskIds.slice(i, i + 200);
      const { error } = await sb.from("pma_tasks").update({ client_name: newClientName }).in("id", chunkIds);
      if (error) throw new Error(`Failed to update pma_tasks batch: ${error.message}`);
    }
    for (let i = 0; i < patchedTaskUpdates.length; i += 25) {
      const slice = patchedTaskUpdates.slice(i, i + 25);
      await Promise.all(
        slice.map(async (u) => {
          const { error } = await sb.from("pma_tasks").update(u.patch).eq("id", u.id);
          if (error) {
            if (u.patch.fingerprint_hash && (error.code === "23505" || /duplicate key/i.test(String(error.message || "")))) {
              const retryPatch = { ...u.patch };
              delete retryPatch.fingerprint_hash;
              const { error: retryErr } = await sb.from("pma_tasks").update(retryPatch).eq("id", u.id);
              if (retryErr) throw new Error(`Failed to update pma_tasks (${u.id}): ${retryErr.message}`);
            } else {
              throw new Error(`Failed to update pma_tasks (${u.id}): ${error.message}`);
            }
          }
        })
      );
    }
    tasksUpdated += taskRows.length;
    if (taskRows.length < 1000) break;
  }
  summary.pmaTasksRowsUpdated = tasksUpdated;
  summary.tablesUpdated.push("pma_tasks");

  // eom_cycles_and_tasks: keyset cursor pagination (.gt("id", lastEomId)) so a single row warning never stalls or skips later rows
  let lastEomId = null;
  for (;;) {
    let eomQuery = sb
      .from("eom_cycles_and_tasks")
      .select("id, tasks_payload, narrative_payload")
      .eq("client_name", oldClientName)
      .order("id", { ascending: true })
      .range(0, 999);
    if (lastEomId !== null) {
      eomQuery = eomQuery.gt("id", lastEomId);
    }
    const { data: eomRows, error: eomReadErr } = await eomQuery;
    if (eomReadErr) {
      summary.warnings.push(`eom_cycles_and_tasks lookup warning: ${eomReadErr.message}`);
      break;
    }
    if (!Array.isArray(eomRows) || eomRows.length === 0) break;
    const pageLastId = eomRows[eomRows.length - 1]?.id ?? null;
    if (pageLastId !== null && pageLastId === lastEomId) {
      summary.warnings.push(`eom_cycles_and_tasks rename pagination stopped early at id=${pageLastId}`);
      break;
    }
    lastEomId = pageLastId;
    const nameOnlyEomIds = [];
    const patchedEomUpdates = [];
    for (const eRow of eomRows) {
      const tRes = renameClientReferencesRecursive_(eRow.tasks_payload, oldClientName, newClientName);
      const nRes = renameClientReferencesRecursive_(eRow.narrative_payload, oldClientName, newClientName);
      if (tRes.changed || nRes.changed) {
        const patch = { client_name: newClientName };
        if (tRes.changed) patch.tasks_payload = tRes.value;
        if (nRes.changed) patch.narrative_payload = nRes.value;
        patchedEomUpdates.push({ id: eRow.id, patch });
      } else {
        nameOnlyEomIds.push(eRow.id);
      }
    }
    for (let i = 0; i < nameOnlyEomIds.length; i += 200) {
      const chunkIds = nameOnlyEomIds.slice(i, i + 200);
      const { error: eBatchErr } = await sb.from("eom_cycles_and_tasks").update({ client_name: newClientName }).in("id", chunkIds);
      if (eBatchErr) summary.warnings.push(`eom_cycles_and_tasks batch update warning: ${eBatchErr.message}`);
    }
    for (let i = 0; i < patchedEomUpdates.length; i += 25) {
      const slice = patchedEomUpdates.slice(i, i + 25);
      await Promise.all(
        slice.map(async (u) => {
          const { error: eUpdErr } = await sb.from("eom_cycles_and_tasks").update(u.patch).eq("id", u.id);
          if (eUpdErr) summary.warnings.push(`eom_cycles_and_tasks (${u.id}) update warning: ${eUpdErr.message}`);
        })
      );
    }
    if (eomRows.length < 1000) break;
  }
  summary.tablesUpdated.push("eom_cycles_and_tasks");

  for (const table of CLIENT_NAME_ONLY_TABLES) {
    const { error } = await sb
      .from(table)
      .update({ client_name: newClientName })
      .eq("client_name", oldClientName);
    if (error) {
      const msg = String(error.message || "");
      if (error.code === "42P01" || error.code === "PGRST205" || error.code === "42703" || /does not exist|schema cache|could not find the table/i.test(msg)) {
        continue;
      }
      throw new Error(`Failed to update table ${table} during tenant rename: ${msg}`);
    }
    // Also backfill client_id IS NULL log rows matching old client_name (already covered by eq client_name above; explicitly ensure tables with client_id also sweep NULL client_id rows)
    if (table === "activity_logs" || table === "ai_usage_logs") {
      const { error: nullLogErr } = await sb
        .from(table)
        .update({ client_name: newClientName })
        .is("client_id", null)
        .eq("client_name", oldClientName);
      if (nullLogErr && !/42703|42P01|PGRST205|does not exist|schema cache/i.test(String(nullLogErr.message || ""))) {
        summary.warnings.push(`${table} null client_id rename warning: ${nullLogErr.message}`);
      }
    }
    if (!summary.tablesUpdated.includes(table)) summary.tablesUpdated.push(table);
  }

  // Phase 2-6D relational tables keyed by client_id / client_name.
  // Also runs as a safety backfill when v1 RPC (migration 0079) executed before migration 0080 is applied.
  if (!coreUpdatedViaRpc || coreRpcVersion < 2) {
    const seenRelTables = new Set(CLIENT_NAME_ONLY_TABLES);
    const tablesToSweep = [
      ...RELATIONAL_BACKUP_TABLES.filter((t) => !t.keyedBy || t.keyedBy === "client_id").map((t) => t.table),
      "pulse_tax_transfers",
    ];
    for (const table of tablesToSweep) {
      if (seenRelTables.has(table)) continue;
      seenRelTables.add(table);
      if (coreUpdatedViaRpc && rpcUpdatedTablesSet.has(table)) continue;
      const { error: relErr } = await sb
        .from(table)
        .update({ client_name: newClientName })
        .eq("client_id", clientRow.id);
      if (relErr) {
        const msg = String(relErr.message || "");
        if (
          /42703|42P01|PGRST205|does not exist|schema cache|could not find the table/i.test(msg)
        ) {
          continue;
        }
        throw new Error(`Failed to update relational table ${table} during tenant rename: ${msg}`);
      }
      if (!summary.tablesUpdated.includes(table)) summary.tablesUpdated.push(table);
    }
  }
}

async function renameUserAssignments_({ sb, oldClientName, newClientName, summary }) {
  const { data: users, error } = await sb
    .from("users")
    .select("id, email, assigned_clients");
  if (error) {
    summary.warnings.push(`Users table lookup warning: ${error.message}`);
    return;
  }

  for (const user of users || []) {
    if (!Array.isArray(user.assigned_clients) || user.assigned_clients.length === 0) continue;
    const hasOld = user.assigned_clients.some((c) => String(c || "").trim() === oldClientName);
    if (!hasOld) continue;

    const updatedList = [];
    const seen = new Set();
    for (const rawEntry of user.assigned_clients) {
      const trimmed = String(rawEntry || "").trim();
      const mapped = trimmed === oldClientName ? newClientName : rawEntry;
      const dedupeKey = String(mapped || "").trim().toLowerCase();
      if (!dedupeKey || seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      updatedList.push(mapped);
    }

    const { error: updErr } = await sb
      .from("users")
      .update({ assigned_clients: updatedList })
      .eq("id", user.id);
    if (updErr) {
      summary.warnings.push(`Failed updating assigned_clients for ${user.email}: ${updErr.message}`);
    } else {
      summary.usersUpdated += 1;
    }
  }
}

async function renameSystemConfigReferences_({ sb, oldClientName, newClientName, oldNormKey, newNormKey, summary }) {
  const { data: rows, error } = await sb
    .from("system_config")
    .select("key, value")
    .in("key", SYSTEM_CONFIG_KEYS);
  if (error) {
    summary.warnings.push(`system_config lookup warning: ${error.message}`);
  } else {
    for (const row of rows || []) {
      const res = renameClientReferencesRecursive_(row.value, oldClientName, newClientName);
      if (!res.changed) continue;
      const { error: updErr } = await sb
        .from("system_config")
        .update({ value: res.value, updated_by: "TenantRename" })
        .eq("key", row.key);
      if (updErr) {
        summary.warnings.push(`system_config[${row.key}] update warning: ${updErr.message}`);
      } else {
        summary.systemConfigKeysUpdated.push(row.key);
      }
    }
  }

  if (oldNormKey && newNormKey && oldNormKey !== newNormKey) {
    const oldBdKey = `cash_bank_breakdowns:${oldNormKey}`;
    const newBdKey = `cash_bank_breakdowns:${newNormKey}`;
    try {
      const { data: bdRow } = await sb
        .from("system_config")
        .select("key, value, description")
        .eq("key", oldBdKey)
        .maybeSingle();
      if (bdRow?.value) {
        const nextVal = {
          ...(typeof bdRow.value === "object" && !Array.isArray(bdRow.value) ? bdRow.value : {}),
          clientName: newClientName,
        };
        const { error: upErr } = await sb.from("system_config").upsert({
          key: newBdKey,
          value: nextVal,
          description: bdRow.description || "Per-month bank balance breakdowns for Cash Row 36",
          updated_by: "TenantRename",
        });
        if (upErr) {
          summary.warnings.push(`system_config[${newBdKey}] upsert warning: ${upErr.message}`);
        } else {
          const { error: delErr } = await sb.from("system_config").delete().eq("key", oldBdKey);
          if (delErr) {
            console.warn(`[tenantRenameService] system_config[${oldBdKey}] delete warning: ${delErr.message}`);
            summary.warnings.push(`system_config[${oldBdKey}] delete warning: ${delErr.message}`);
          } else {
            summary.systemConfigKeysUpdated.push(newBdKey);
          }
        }
      }
    } catch (bdErr) {
      summary.warnings.push(`system_config[${oldBdKey}] rename warning: ${bdErr.message}`);
    }
  }
}

async function updateKeyInfoGridsAndSheets_({
  sb,
  sheets,
  clientRow,
  newClientName,
  summary,
}) {
  // TenantKeyInfo (already renamed in database) carries consolidated recon_meta cleanly in Stage 6.
  void sb;

  if (!sheets?.spreadsheets?.values?.update) return;

  const googleSheetsTargets = [
    { role: "master", id: clientRow.master_sheet_id },
    { role: "client", id: clientRow.client_sheet_id },
    { role: "recon", id: clientRow.recon_sheet_id },
  ];
  for (const target of googleSheetsTargets) {
    const cleanId = String(target.id || "").trim();
    if (!cleanId || cleanId.startsWith("sb-")) continue;
    try {
      await sheets.spreadsheets.values.update({
        spreadsheetId: cleanId,
        range: "KeyInfo!B1",
        valueInputOption: "RAW",
        requestBody: { values: [[newClientName]] },
        _bypassSupabaseVirtualSheet: true,
      });
      summary.googleSheetsUpdated.push(target.role);
    } catch (sheetErr) {
      summary.warnings.push(`Google Sheet KeyInfo!B1 (${target.role}) skipped: ${sheetErr.message}`);
    }
  }
}

async function rewriteTriageRedisAndBustCaches_({
  oldClientName,
  newClientName,
  oldNormKey,
  newNormKey,
  clientRow,
  acId,
}) {
  clearAllClientsMemoryCache();
  clearSsrClientsMemoryCache();
  invalidateMasterEngineCache(oldClientName, null, null, { invalidateSheetContext: true });
  invalidateMasterEngineCache(newClientName, null, null, { invalidateSheetContext: true });
  invalidatePrecomputedMemoryCache();
  await invalidateUsersCache();
  await invalidateIntegrationsCache();
  invalidateSheetIdClientMetaCache([
    clientRow.id,
    oldClientName,
    newClientName,
    clientRow.client_sheet_id,
    clientRow.master_sheet_id,
    `sb-client-${oldNormKey}`,
    `sb-client-${newNormKey}`,
  ]);
  await invalidatePmaClientCache(clientRow.client_sheet_id || clientRow.id, clientRow.master_sheet_id, ["all"]);
  if (oldNormKey) {
    await invalidatePmaClientCache(`sb-client-${oldNormKey}`, clientRow.master_sheet_id, ["all"]).catch(() => {});
  }
  if (newNormKey) {
    await invalidatePmaClientCache(`sb-client-${newNormKey}`, clientRow.master_sheet_id, ["all"]).catch(() => {});
  }
  await Promise.all([
    import("./clientSettingsService.js").then(async (m) => {
      if (typeof m.invalidateClientSettingsOnlyCache === "function") {
        await m.invalidateClientSettingsOnlyCache(oldClientName, { includeCrmPreview: true }).catch(() => {});
        await m.invalidateClientSettingsOnlyCache(newClientName, { includeCrmPreview: true }).catch(() => {});
        if (clientRow.master_sheet_id) {
          await m.invalidateClientSettingsOnlyCache(clientRow.master_sheet_id, { includeCrmPreview: true }).catch(() => {});
        }
        if (clientRow.client_sheet_id) {
          await m.invalidateClientSettingsOnlyCache(clientRow.client_sheet_id, { includeCrmPreview: true }).catch(() => {});
        }
      }
    }).catch(() => {}),
    import("./cacheService.js").then((m) => {
      if (m.memoryCache?.del) {
        const l1Keys = [
          `pulse:client_settings:${oldNormKey}`,
          `pulse:client_settings:${newNormKey}`,
          `pulse:client_settings_crm:${oldNormKey}`,
          `pulse:client_settings_crm:${newNormKey}`,
          `pulse:tolerance:c:${String(oldClientName || "").toLowerCase()}`,
          `pulse:tolerance:c:${String(newClientName || "").toLowerCase()}`,
          ...(clientRow.master_sheet_id ? [`pulse:tolerance:${clientRow.master_sheet_id}`] : []),
        ];
        for (const k of l1Keys) m.memoryCache.del(k);
      }
    }).catch(() => {}),
    import("./relationalMasterService.js").then((m) => {
      m.invalidateClientRelationalMasterCache(oldClientName);
      m.invalidateClientRelationalMasterCache(newClientName);
    }).catch(() => {}),
    import("./relationalReconService.js").then((m) => {
      m.invalidateClientRelationalReconCache(oldClientName);
      m.invalidateClientRelationalReconCache(newClientName);
    }).catch(() => {}),
    import("./relationalWorkspaceInputsService.js").then((m) => {
      m.invalidateClientYmLookupsCache(clientRow.id);
    }).catch(() => {}),
    import("./relationalComparisonEngine.js").then((m) => {
      m.invalidateClientRelationalDiscrepanciesCache(oldClientName);
      m.invalidateClientRelationalDiscrepanciesCache(newClientName);
    }).catch(() => {}),
    import("./mgmtRepEngine.js").then((m) => {
      m.invalidateMgmtRepCache(oldClientName);
      m.invalidateMgmtRepCache(newClientName);
    }).catch(() => {}),
    import("./metricSeriesService.js").then((m) => {
      m.invalidateClientMetricSeriesCache(clientRow.id);
      m.invalidateClientMetricSeriesCache(oldClientName);
      m.invalidateClientMetricSeriesCache(newClientName);
    }).catch(() => {}),
    import("./customerPaymentStatsService.js").then((m) => {
      m.invalidateCustomerPaymentStatsCache(clientRow.id);
    }).catch(() => {}),
    import("./taxTransfersService.js").then((m) => {
      m.invalidateTaxTransfersAccountingCache(clientRow.id);
    }).catch(() => {}),
    import("./bankReconciliationStatusService.js").then((m) => {
      m.invalidateBankReconStatusCache(oldClientName);
      m.invalidateBankReconStatusCache(newClientName);
    }).catch(() => {}),
    import("./setupService.js").then((m) => {
      m.invalidatePortalLiveGateCache(oldClientName);
      m.invalidatePortalLiveGateCache(newClientName);
    }).catch(() => {}),
    import("./clientSheetBridgeService.js").then((m) => {
      m.invalidateBridgeClientNameCache(oldClientName);
      m.invalidateBridgeClientNameCache(newClientName);
    }).catch(() => {}),
    import("./relationalFinancialsService.js").then((m) => {
      m.invalidateClientRelationalFinancialsCache?.(oldClientName);
      m.invalidateClientRelationalFinancialsCache?.(newClientName);
    }).catch(() => {}),
    import("./nativeMasterComparisonService.js").then((m) => {
      m.invalidateClientNativeMasterCompCache?.(oldClientName);
      m.invalidateClientNativeMasterCompCache?.(newClientName);
    }).catch(() => {}),
    import("./tenantKeyInfoService.js").then((m) => {
      m.invalidateTenantKeyInfoCache?.(oldClientName, clientRow.id);
      m.invalidateTenantKeyInfoCache?.(newClientName, clientRow.id);
    }).catch(() => {}),
    import("./tasksController.js").then((m) => m.invalidateTasksCache?.()).catch(() => {}),
    import("./activityService.js").then((m) => {
      m.invalidateClientActivityCache?.(oldClientName);
      m.invalidateClientActivityCache?.(newClientName);
    }).catch(() => {}),
  ]);

  const canonicalAcId = acId || getCanonicalAcSheetId();
  const redisReady = await ensureRedisConnected().catch(() => false);
  if (redisReady && redisClient?.isOpen) {
    const keysToDelete = [
      `pulse:setup:${oldNormKey}`,
      `pulse:setup:${newNormKey}`,
      `pulse:client_settings:${oldNormKey}`,
      `pulse:client_settings:${newNormKey}`,
      `pulse:client_settings_crm:${oldNormKey}`,
      `pulse:client_settings_crm:${newNormKey}`,
      `pulse:tolerance:c:${String(oldClientName || "").toLowerCase()}`,
      `pulse:tolerance:c:${String(newClientName || "").toLowerCase()}`,
      `pulse:all_clients:${canonicalAcId}`,
      `pulse:portal:allClients:${canonicalAcId}`,
      "pulse:integrations:status_all",
      `salaries_data:${clientRow.id}`,
    ];
    if (clientRow.master_sheet_id) {
      keysToDelete.push(
        `pulse:client_settings:${clientRow.master_sheet_id}`,
        `pulse:tolerance:${clientRow.master_sheet_id}`,
        `salaries_data:${clientRow.master_sheet_id}`
      );
    }
    if (clientRow.client_sheet_id) {
      keysToDelete.push(`pulse:client_settings:${clientRow.client_sheet_id}`, `salaries_data:${clientRow.client_sheet_id}`);
    }
    if (process.env.AUTOMATION_COMMANDER_SHEET_ID) {
      keysToDelete.push(
        `pulse:all_clients:${process.env.AUTOMATION_COMMANDER_SHEET_ID}`,
        `pulse:portal:allClients:${process.env.AUTOMATION_COMMANDER_SHEET_ID}`
      );
    }
    await Promise.all(keysToDelete.map((k) => redisClient.del(k).catch(() => {})));

    try {
      const pre = await readPrecomputedCache({ bypassMemory: true });
      if (pre) {
        const res = renameClientReferencesRecursive_(pre, oldClientName, newClientName);
        if (res.changed) {
          await writePrecomputedCache(res.value);
          await redisClient.del(getPrecomputedClientShardKey(oldClientName)).catch(() => {});
        }
      }
    } catch (_) {}
  }

  await flushAllAlertMemoryCaches(canonicalAcId).catch(() => {});
}

/**
 * End-to-end client rename across Supabase tables, KeyInfo, encrypted OAuth vault,
 * user permissions, system_config blobs, and caches.
 */
export async function renameTenantClient({
  clientId,
  oldClientName,
  newClientName,
  sheets = null,
  acId = null,
}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured. Tenant rename requires Supabase.");
  }
  const sb = getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client is unavailable.");
  }

  const cleanNewName = String(newClientName || "").trim();
  if (!cleanNewName) {
    throw new Error("New client name cannot be empty.");
  }
  if (cleanNewName.length > 160) {
    throw new Error("New client name cannot exceed 160 characters.");
  }
  if (/^[=+\-@]/.test(cleanNewName)) {
    throw new Error("New client name cannot start with a formula prefix (=, +, -, @).");
  }
  if (FORBIDDEN_PROTO_KEYS.has(cleanNewName) || FORBIDDEN_PROTO_KEYS.has(cleanNewName.toLowerCase())) {
    throw new Error("New client name is reserved.");
  }

  const newNormKey = normalizeTenantClientKey(cleanNewName);
  if (
    !newNormKey ||
    newNormKey === "__shared_xero__" ||
    newNormKey === "system" ||
    FORBIDDEN_PROTO_KEYS.has(newNormKey)
  ) {
    throw new Error("New client name produces an invalid internal identifier.");
  }

  const clientRow = await resolveTargetClientRow_(sb, { clientId, oldClientName });
  const currentName = String(clientRow.client_name || "").trim();
  const oldNormKey = String(clientRow.normalized_key || normalizeTenantClientKey(currentName)).trim();

  if (currentName === cleanNewName) {
    throw new Error("New client name is identical to the current client name.");
  }

  await assertNoNameCollision_(sb, {
    existingId: clientRow.id,
    newClientName: cleanNewName,
    newNormKey,
  });

  const summary = {
    clientId: clientRow.id,
    oldClientName: currentName,
    newClientName: cleanNewName,
    oldNormalizedKey: oldNormKey,
    newNormalizedKey: newNormKey,
    vaultIntegrationsTotal: 0,
    vaultIntegrationsUpdated: 0,
    alertMemoryRowsUpdated: 0,
    pmaTasksRowsUpdated: 0,
    usersUpdated: 0,
    tablesUpdated: [],
    systemConfigKeysUpdated: [],
    keyInfoTabsUpdated: [],
    googleSheetsUpdated: [],
    warnings: [],
  };

  // Pre-verify vault ciphertext readability before mutating any tenant keys/tables
  {
    const candidateKeys = [...new Set([oldNormKey, normalizeTenantClientKey(currentName), currentName.toLowerCase()].filter(Boolean))];
    const [{ data: vById }, { data: vByKey }] = await Promise.all([
      sb.from("tenant_integrations").select("id, tool, client_key, encrypted_payload").eq("client_id", clientRow.id),
      sb.from("tenant_integrations").select("id, tool, client_key, encrypted_payload").in("client_key", candidateKeys),
    ]);
    const precheckMap = new Map();
    for (const r of [...(vById || []), ...(vByKey || [])]) {
      if (r?.id) precheckMap.set(r.id, r);
    }
    for (const row of precheckMap.values()) {
      const cleanTool = normalizeTenantClientKey(row.tool);
      if (!cleanTool || !row.encrypted_payload) continue;
      let parsedPayload = {};
      try {
        parsedPayload = JSON.parse(row.encrypted_payload);
      } catch {
        continue;
      }
      if (parsedPayload?.encryptedTokens && !parsedPayload.isSharedGrant) {
        const oldAadKey = normalizeTenantClientKey(parsedPayload.clientKey || row.client_key || oldNormKey);
        if (oldAadKey !== newNormKey) {
          decryptWithCandidates_(parsedPayload.encryptedTokens, cleanTool, [
            parsedPayload.clientKey,
            row.client_key,
            oldNormKey,
            currentName,
          ]);
        }
      }
    }
  }

  await renameKeyedTenantTables_({
    sb,
    clientRow,
    oldClientName: currentName,
    newClientName: cleanNewName,
    oldNormKey,
    newNormKey,
    summary,
  });

  await renameUserAssignments_({
    sb,
    oldClientName: currentName,
    newClientName: cleanNewName,
    summary,
  });

  await renameSystemConfigReferences_({
    sb,
    oldClientName: currentName,
    newClientName: cleanNewName,
    oldNormKey,
    newNormKey,
    summary,
  });

  await rekeyTenantIntegrations_({
    sb,
    clientRow,
    oldClientName: currentName,
    newClientName: cleanNewName,
    oldNormKey,
    newNormKey,
    summary,
  });

  invalidateMasterEngineCache(currentName, null, null, { invalidateSheetContext: true });

  await updateKeyInfoGridsAndSheets_({
    sb,
    sheets,
    clientRow,
    newClientName: cleanNewName,
    summary,
  });

  await rewriteTriageRedisAndBustCaches_({
    oldClientName: currentName,
    newClientName: cleanNewName,
    oldNormKey,
    newNormKey,
    clientRow,
    acId,
  });

  return summary;
}
