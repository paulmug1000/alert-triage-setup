/**
 * ============================================================================
 * PHASE 11 STAGE 6 SCHEMA PROBE & UNIFIED TENANT CONNECTOR CONFIG STORE
 * ============================================================================
 * Consolidates surviving non-grid metadata onto `public.tenant_key_info`
 * (`accounting_coa_categories` JSONB + `connector_state` JSONB) after
 * `pulse_master_sync_configs`, `pulse_recon_configs`, and
 * `pulse_financial_configs` are dropped by Migration `0043`.
 *
 * Pre-`0043` cutover safe: while `checkStage6SchemaStatus()` sees those columns
 * absent on live Supabase, reads/writes fall back cleanly to the 3 legacy
 * config tables via `// retired-table-ok:` annotated calls.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/stage6SchemaStatus.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const CONNECTOR_STATE_KEYS = Object.freeze([
  "script_properties",
  "inv_headers",
  "rev_headers",
  "jnl_headers",
  "pl_headers",
  "year0_pl_headers",
  "crm_raw_headers",
  "time_data_headers",
  "time_projects_headers",
  "inv_app_list_meta",
  "jnl_app_list_meta",
  "inv_comp_controls",
  "dir_comp_controls",
  "crm_list_config",
  "crm_comp_controls",
  "pl_comp_meta",
  "time_comp_controls",
  "year0_formula_rows",
  "financial_tab_meta",
  "client_key_info_notes",
  "recon_meta",
]);

let _cachedStage6Status = null;
let _cachedStage6At = 0;
let _cachedStage6Sb = null;

export function invalidateStage6SchemaStatusCache() {
  _cachedStage6Status = null;
  _cachedStage6At = 0;
  _cachedStage6Sb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateStage6SchemaStatus = invalidateStage6SchemaStatusCache;
}

export function isMissingStage6SchemaError(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the column|could not find the table/i.test(msg)
  );
}

function resolveClientIdAndName_(clientIdOrCtx, explicitClientName = "") {
  if (clientIdOrCtx && typeof clientIdOrCtx === "object") {
    return {
      clientId: String(clientIdOrCtx.clientId || clientIdOrCtx.client_id || "").trim(),
      clientName: String(explicitClientName || clientIdOrCtx.clientName || clientIdOrCtx.client_name || "").trim(),
    };
  }
  return {
    clientId: String(clientIdOrCtx || "").trim(),
    clientName: String(explicitClientName || "").trim(),
  };
}

function stripFormulaBlueprintsFromTabMeta_(tabMeta = {}) {
  if (!tabMeta || typeof tabMeta !== "object" || Array.isArray(tabMeta)) return {};
  const out = Object.create(null);
  for (const [tabName, entry] of Object.entries(tabMeta)) {
    if (PROTOTYPE_KEYS.has(tabName) || !entry || typeof entry !== "object") continue;
    const cleaned = Object.create(null);
    if (entry.present !== undefined) cleaned.present = Boolean(entry.present);
    if (entry.row_count !== undefined) cleaned.row_count = entry.row_count;
    if (entry.col_count !== undefined) cleaned.col_count = entry.col_count;
    if (entry.notes_grid && typeof entry.notes_grid === "object" && Object.keys(entry.notes_grid).length > 0) {
      cleaned.notes_grid = entry.notes_grid;
    }
    if (Array.isArray(entry.formulas_grid) && entry.formulas_grid.length > 0) {
      cleaned.formulas_grid = entry.formulas_grid;
    }
    if (entry.updated_at !== undefined) cleaned.updated_at = entry.updated_at;
    out[tabName] = { ...cleaned };
  }
  return { ...out };
}

/**
 * Normalizes surviving non-grid metadata from any legacy `pulse_master_sync_configs`,
 * `pulse_financial_configs`, or `pulse_recon_configs` row into unified `tenant_key_info` fields.
 */
export function hydrateConnectorStateFromLegacyTablesPayload({
  masterSyncCfg = null,
  finCfg = null,
  reconCfg = null,
  existingConnectorState = {},
  existingCoa = [],
} = {}) {
  const nextState =
    existingConnectorState && typeof existingConnectorState === "object" && !Array.isArray(existingConnectorState)
      ? { ...existingConnectorState }
      : {};
  let nextCoa = Array.isArray(existingCoa) ? [...existingCoa] : [];

  if (masterSyncCfg && typeof masterSyncCfg === "object") {
    if (Array.isArray(masterSyncCfg.accounting_coa_categories) && masterSyncCfg.accounting_coa_categories.length > 0) {
      nextCoa = [...masterSyncCfg.accounting_coa_categories];
    }
    for (const k of [
      "script_properties",
      "inv_headers",
      "rev_headers",
      "jnl_headers",
      "pl_headers",
      "year0_pl_headers",
      "crm_raw_headers",
      "time_data_headers",
      "time_projects_headers",
      "inv_app_list_meta",
      "jnl_app_list_meta",
      "inv_comp_controls",
      "dir_comp_controls",
      "crm_list_config",
      "crm_comp_controls",
      "pl_comp_meta",
      "time_comp_controls",
    ]) {
      const val = masterSyncCfg[k];
      if (val !== undefined && val !== null) {
        nextState[k] = val;
      }
    }
    if (Array.isArray(masterSyncCfg.master_year0_formulas_grid) && masterSyncCfg.master_year0_formulas_grid.length > 0) {
      const y0FormRows = {};
      for (const r0 of [6, 14, 24]) {
        if (Array.isArray(masterSyncCfg.master_year0_formulas_grid[r0])) {
          y0FormRows[String(r0)] = masterSyncCfg.master_year0_formulas_grid[r0];
        }
      }
      if (Object.keys(y0FormRows).length > 0) {
        nextState.year0_formula_rows = y0FormRows;
      }
    }
  }

  if (finCfg && typeof finCfg === "object") {
    if (finCfg.tab_meta && typeof finCfg.tab_meta === "object") {
      nextState.financial_tab_meta = {
        ...(nextState.financial_tab_meta || {}),
        ...stripFormulaBlueprintsFromTabMeta_(finCfg.tab_meta),
      };
    }
    if (finCfg.client_key_info_notes && typeof finCfg.client_key_info_notes === "object" && Object.keys(finCfg.client_key_info_notes).length > 0) {
      nextState.client_key_info_notes = {
        ...(nextState.client_key_info_notes || {}),
        ...finCfg.client_key_info_notes,
      };
    }
  }

  if (reconCfg && typeof reconCfg === "object") {
    const reconMeta = {
      ...(nextState.recon_meta && typeof nextState.recon_meta === "object" ? nextState.recon_meta : {}),
    };
    if (reconCfg.template_meta && typeof reconCfg.template_meta === "object" && Object.keys(reconCfg.template_meta).length > 0) {
      reconMeta.template_meta = reconCfg.template_meta;
    }
    if (Array.isArray(reconCfg.data_grid) && reconCfg.data_grid.length > 0) {
      reconMeta.data_grid = reconCfg.data_grid;
    }
    if (Array.isArray(reconCfg.tab_list) && reconCfg.tab_list.length > 0) {
      reconMeta.tab_list = reconCfg.tab_list;
    }
    if (Array.isArray(reconCfg.key_info_grid) && reconCfg.key_info_grid.length > 2) {
      reconMeta.key_info_grid = reconCfg.key_info_grid;
    }
    if (Object.keys(reconMeta).length > 0) {
      nextState.recon_meta = reconMeta;
    }
  }

  return {
    accounting_coa_categories: nextCoa,
    connector_state: nextState,
  };
}

/**
 * @param {{ clientId?: any, clientName?: string, coa?: any[], connectorState?: Record<string, any>, updatedAt?: any }} params
 */
function buildConnectorConfigView_({ clientId, clientName = "", coa = [], connectorState = {}, updatedAt = null }) {
  const cs = connectorState && typeof connectorState === "object" && !Array.isArray(connectorState) ? connectorState : {};
  return {
    client_id: clientId,
    client_name: clientName || "",
    accounting_coa_categories: Array.isArray(coa) ? coa : [],
    script_properties: cs.script_properties && typeof cs.script_properties === "object" ? cs.script_properties : {},
    inv_headers: Array.isArray(cs.inv_headers) ? cs.inv_headers : [],
    rev_headers: Array.isArray(cs.rev_headers) ? cs.rev_headers : [],
    jnl_headers: Array.isArray(cs.jnl_headers) ? cs.jnl_headers : [],
    pl_headers: Array.isArray(cs.pl_headers) ? cs.pl_headers : [],
    year0_pl_headers: Array.isArray(cs.year0_pl_headers) ? cs.year0_pl_headers : [],
    crm_raw_headers: Array.isArray(cs.crm_raw_headers) ? cs.crm_raw_headers : [],
    time_data_headers: Array.isArray(cs.time_data_headers) ? cs.time_data_headers : [],
    time_projects_headers: Array.isArray(cs.time_projects_headers) ? cs.time_projects_headers : [],
    inv_app_list_meta: cs.inv_app_list_meta && typeof cs.inv_app_list_meta === "object" ? cs.inv_app_list_meta : {},
    jnl_app_list_meta: cs.jnl_app_list_meta && typeof cs.jnl_app_list_meta === "object" ? cs.jnl_app_list_meta : {},
    inv_comp_controls: cs.inv_comp_controls && typeof cs.inv_comp_controls === "object" ? cs.inv_comp_controls : {},
    dir_comp_controls: cs.dir_comp_controls && typeof cs.dir_comp_controls === "object" ? cs.dir_comp_controls : {},
    crm_list_config: cs.crm_list_config && typeof cs.crm_list_config === "object" ? cs.crm_list_config : {},
    crm_comp_controls: cs.crm_comp_controls && typeof cs.crm_comp_controls === "object" ? cs.crm_comp_controls : {},
    pl_comp_meta: cs.pl_comp_meta && typeof cs.pl_comp_meta === "object" ? cs.pl_comp_meta : {},
    time_comp_controls: cs.time_comp_controls && typeof cs.time_comp_controls === "object" ? cs.time_comp_controls : {},
    year0_formula_rows: cs.year0_formula_rows && typeof cs.year0_formula_rows === "object" ? cs.year0_formula_rows : {},
    financial_tab_meta: cs.financial_tab_meta && typeof cs.financial_tab_meta === "object" ? cs.financial_tab_meta : {},
    client_key_info_notes: cs.client_key_info_notes && typeof cs.client_key_info_notes === "object" ? cs.client_key_info_notes : {},
    recon_meta: cs.recon_meta && typeof cs.recon_meta === "object" ? cs.recon_meta : {},
    connector_state: cs,
    updated_at: updatedAt || null,
  };
}

/**
 * Probes Supabase for Migration 0043 readiness (`tenant_key_info.accounting_coa_categories` + `connector_state`).
 */
export async function checkStage6SchemaStatus({ supabase = null, bypassCache = false, forceRefresh = false } = {}) {
  const skipCache = Boolean(bypassCache || forceRefresh);
  const now = Date.now();
  if (
    !skipCache &&
    _cachedStage6Status &&
    _cachedStage6Sb === (supabase || null) &&
    now - _cachedStage6At < SCHEMA_PROBE_TTL_MS
  ) {
    return _cachedStage6Status;
  }

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) {
    return { tenantConnectorColsReady: false, stage6Ready: false };
  }

  let tenantConnectorColsReady = false;
  try {
    const { error } = await sb
      .from("tenant_key_info")
      .select("client_id, accounting_coa_categories, connector_state")
      .limit(1);
    tenantConnectorColsReady = !error;
  } catch {
    tenantConnectorColsReady = false;
  }

  const status = {
    tenantConnectorColsReady,
    stage6Ready: tenantConnectorColsReady,
  };
  _cachedStage6Status = status;
  _cachedStage6At = now;
  _cachedStage6Sb = supabase || null;
  return status;
}

/**
 * Loads the tenant's unified connector, header, comparison control, financial tab_meta,
 * and recon metadata record. Reads `tenant_key_info` post-`0043` and falls back to the 3
 * legacy config tables pre-`0043`.
 */
export async function loadTenantConnectorConfig(clientIdOrCtx, { supabase = null, throwOnError = false } = {}) {
  const { clientId, clientName } = resolveClientIdAndName_(clientIdOrCtx);
  if (!clientId) {
    return buildConnectorConfigView_({ clientId: "", clientName });
  }

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) {
    return buildConnectorConfigView_({ clientId, clientName });
  }

  const st6 = await checkStage6SchemaStatus({ supabase: sb });
  if (st6.stage6Ready) {
    const { data, error } = await sb
      .from("tenant_key_info")
      .select("client_id, client_name, accounting_coa_categories, connector_state, updated_at")
      .eq("client_id", clientId)
      .maybeSingle();
    if (error) {
      if (throwOnError) throw new Error(`tenant_key_info connector load failed: ${error.message}`);
      return buildConnectorConfigView_({ clientId, clientName });
    }
    return buildConnectorConfigView_({
      clientId,
      clientName: data?.client_name || clientName,
      coa: data?.accounting_coa_categories || [],
      connectorState: data?.connector_state || {},
      updatedAt: data?.updated_at || null,
    });
  }

  // Pre-0043 cutover fallback
  const [mscRes, fcRes, rcRes] = await Promise.all([
    sb.from("pulse_master_sync_configs").select("client_id, client_name, inv_headers, rev_headers, jnl_headers, pl_headers, year0_pl_headers, crm_raw_headers, time_data_headers, time_projects_headers, inv_app_list_meta, jnl_app_list_meta, inv_comp_controls, dir_comp_controls, crm_list_config, crm_comp_controls, pl_comp_meta, time_comp_controls, accounting_coa_categories, script_properties, master_year0_formulas_grid, updated_at").eq("client_id", clientId).maybeSingle(), // retired-table-ok: Stage 6 pre-0043 cutover fallback
    sb.from("pulse_financial_configs").select("client_id, client_key_info_notes, tab_meta, updated_at").eq("client_id", clientId).maybeSingle(), // retired-table-ok: Stage 6 pre-0043 cutover fallback
    sb.from("pulse_recon_configs").select("client_id, data_grid, key_info_grid, template_meta, tab_list, updated_at").eq("client_id", clientId).maybeSingle(), // retired-table-ok: Stage 6 pre-0043 cutover fallback
  ]);

  if (throwOnError && mscRes?.error) {
    throw new Error(`Pre-0043 connector config load failed: ${mscRes.error.message}`);
  }

  const hydrated = hydrateConnectorStateFromLegacyTablesPayload({
    masterSyncCfg: mscRes?.data || null,
    finCfg: fcRes?.data || null,
    reconCfg: rcRes?.data || null,
  });
  const latestUpdatedAt = [mscRes?.data?.updated_at, fcRes?.data?.updated_at, rcRes?.data?.updated_at]
    .filter(Boolean)
    .sort()
    .pop() || null;

  return buildConnectorConfigView_({
    clientId,
    clientName: mscRes?.data?.client_name || clientName,
    coa: hydrated.accounting_coa_categories,
    connectorState: hydrated.connector_state,
    updatedAt: latestUpdatedAt,
  });
}

/**
 * Atomically merges `patch` keys (`accounting_coa_categories` + any `CONNECTOR_STATE_KEYS`)
 * into `tenant_key_info`, invalidating `tenantKeyInfoService` L1 cache.
 */
export async function patchTenantConnectorConfig(
  clientIdOrCtx,
  patch = {},
  { supabase = null, clientName = "" } = {}
) {
  const resolved = resolveClientIdAndName_(clientIdOrCtx, clientName);
  if (!resolved.clientId) throw new Error("clientId is required to patch connector config.");

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const nowIso = new Date().toISOString();
  const st6 = await checkStage6SchemaStatus({ supabase: sb });

  if (st6.stage6Ready) {
    const mergeKeys = ["script_properties", "year0_formula_rows", "client_key_info_notes"];
    const connectorPatch = {};
    for (const k of CONNECTOR_STATE_KEYS) {
      if (PROTOTYPE_KEYS.has(k) || !Object.prototype.hasOwnProperty.call(patch, k)) continue;
      if (patch[k] === undefined) continue;
      connectorPatch[k] = patch[k];
    }
    const setCoa = Object.prototype.hasOwnProperty.call(patch, "accounting_coa_categories");
    const coaPayload = setCoa
      ? (Array.isArray(patch.accounting_coa_categories) ? patch.accounting_coa_categories : [])
      : null;

    let rpcHandled = false;
    let finalClientName = resolved.clientName;
    let finalCoa = coaPayload || [];
    let finalState = connectorPatch;

    if (typeof sb.rpc === "function") {
      try {
        const { data: rpcData, error: rpcErr } = await sb.rpc("patch_tenant_connector_state_tx", {
          p_client_id: resolved.clientId,
          p_connector_patch: connectorPatch,
          p_set_coa: setCoa,
          p_accounting_coa_categories: coaPayload,
          p_merge_keys: mergeKeys,
          p_client_name: resolved.clientName || null,
        });
        if (!rpcErr && rpcData && typeof rpcData === "object") {
          rpcHandled = true;
          finalClientName = rpcData.client_name || resolved.clientName;
          finalCoa = Array.isArray(rpcData.accounting_coa_categories) ? rpcData.accounting_coa_categories : [];
          finalState =
            rpcData.connector_state && typeof rpcData.connector_state === "object" && !Array.isArray(rpcData.connector_state)
              ? rpcData.connector_state
              : {};
        } else if (rpcErr) {
          const code = String(rpcErr.code || "");
          const msg = String(rpcErr.message || "");
          const isMissingRpc =
            code === "PGRST202" ||
            code === "42883" ||
            /patch_tenant_connector_state_tx/i.test(msg) && /not found|does not exist|schema cache/i.test(msg);
          if (!isMissingRpc) {
            throw new Error(`tenant_key_info connector RPC update failed: ${rpcErr.message}`);
          }
        }
      } catch (rpcThrown) {
        const code = String(rpcThrown?.code || "");
        const msg = String(rpcThrown?.message || "");
        const isMissingRpc =
          code === "PGRST202" ||
          code === "42883" ||
          (/patch_tenant_connector_state_tx/i.test(msg) && /not found|does not exist|schema cache/i.test(msg));
        if (!isMissingRpc) throw rpcThrown;
      }
    }

    if (!rpcHandled) {
      // Pre-0093 live compatibility fallback (read-modify-write)
      const { data: existing, error: readErr } = await sb
        .from("tenant_key_info")
        .select("client_id, client_name, accounting_coa_categories, connector_state")
        .eq("client_id", resolved.clientId)
        .maybeSingle();
      if (readErr) {
        throw new Error(`tenant_key_info connector read failed: ${readErr.message}`);
      }

      const prevState =
        existing?.connector_state && typeof existing.connector_state === "object" && !Array.isArray(existing.connector_state)
          ? { ...existing.connector_state }
          : {};
      for (const k of CONNECTOR_STATE_KEYS) {
        if (PROTOTYPE_KEYS.has(k) || !Object.prototype.hasOwnProperty.call(patch, k)) continue;
        if (patch[k] === undefined) continue;
        if (
          mergeKeys.includes(k) &&
          patch[k] &&
          typeof patch[k] === "object" &&
          !Array.isArray(patch[k])
        ) {
          prevState[k] = { ...(prevState[k] || {}), ...patch[k] };
        } else {
          prevState[k] = patch[k];
        }
      }

      const nextCoa = setCoa
        ? coaPayload
        : (Array.isArray(existing?.accounting_coa_categories) ? existing.accounting_coa_categories : []);

      if (existing?.client_id) {
        const { error: updErr } = await sb
          .from("tenant_key_info")
          .update({
            accounting_coa_categories: nextCoa,
            connector_state: prevState,
            updated_at: nowIso,
          })
          .eq("client_id", resolved.clientId);
        if (updErr) throw new Error(`tenant_key_info connector update failed: ${updErr.message}`);
      } else {
        const { data: clientRow } = await sb
          .from("clients")
          .select("client_name, normalized_key")
          .eq("id", resolved.clientId)
          .maybeSingle();
        const effClientName = String(clientRow?.client_name || resolved.clientName || resolved.clientId).trim();
        const effNormalizedKey =
          String(clientRow?.normalized_key || "").trim() ||
          effClientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_") ||
          resolved.clientId;
        const { error: insErr } = await sb
          .from("tenant_key_info")
          .upsert(
            {
              client_id: resolved.clientId,
              client_name: effClientName,
              normalized_key: effNormalizedKey,
              accounting_coa_categories: nextCoa,
              connector_state: prevState,
              updated_at: nowIso,
            },
            { onConflict: "client_id" }
          );
        if (insErr) throw new Error(`tenant_key_info connector upsert failed: ${insErr.message}`);
      }
      finalClientName = existing?.client_name || resolved.clientName;
      finalCoa = nextCoa;
      finalState = prevState;
    }

    try {
      const { invalidateTenantKeyInfoCache } = await import("./tenantKeyInfoService.js");
      invalidateTenantKeyInfoCache(resolved.clientId);
      if (resolved.clientName) invalidateTenantKeyInfoCache(resolved.clientName);
    } catch { }

    return buildConnectorConfigView_({
      clientId: resolved.clientId,
      clientName: finalClientName,
      coa: finalCoa,
      connectorState: finalState,
      updatedAt: nowIso,
    });
  }

  // Pre-0043 cutover fallback
  const mscPatch = { updated_at: nowIso };
  let hasMscPatch = false;
  for (const k of [
    "accounting_coa_categories",
    "script_properties",
    "inv_headers",
    "rev_headers",
    "jnl_headers",
    "pl_headers",
    "year0_pl_headers",
    "crm_raw_headers",
    "time_data_headers",
    "time_projects_headers",
    "inv_app_list_meta",
    "jnl_app_list_meta",
    "inv_comp_controls",
    "dir_comp_controls",
    "crm_list_config",
    "crm_comp_controls",
    "pl_comp_meta",
    "time_comp_controls",
  ]) {
    if (Object.prototype.hasOwnProperty.call(patch, k) && patch[k] !== undefined) {
      mscPatch[k] = patch[k];
      hasMscPatch = true;
    }
  }
  if (hasMscPatch) {
    const { error } = await sb.from("pulse_master_sync_configs").upsert({ client_id: resolved.clientId, client_name: resolved.clientName, ...mscPatch }, { onConflict: "client_id" }); // retired-table-ok: Stage 6 pre-0043 cutover fallback
    if (error) throw new Error(`Pre-0043 sync config upsert failed: ${error.message}`);
  }
  if (patch.financial_tab_meta || patch.client_key_info_notes) {
    const fcPayload = {
      client_id: resolved.clientId,
      client_name: resolved.clientName,
      ...(patch.financial_tab_meta ? { tab_meta: patch.financial_tab_meta } : {}),
      ...(patch.client_key_info_notes ? { client_key_info_notes: patch.client_key_info_notes } : {}),
      updated_at: nowIso,
    };
    const { error } = await sb.from("pulse_financial_configs").upsert(fcPayload, { onConflict: "client_id" }); // retired-table-ok: Stage 6 pre-0043 cutover fallback
    if (error) throw new Error(`Pre-0043 financial config upsert failed: ${error.message}`);
  }
  if (patch.recon_meta) {
    const rm = patch.recon_meta;
    const rcPayload = {
      client_id: resolved.clientId,
      client_name: resolved.clientName,
      ...(rm.template_meta !== undefined ? { template_meta: rm.template_meta } : {}),
      ...(rm.data_grid !== undefined ? { data_grid: rm.data_grid } : {}),
      ...(rm.tab_list !== undefined ? { tab_list: rm.tab_list } : {}),
      ...(rm.key_info_grid !== undefined ? { key_info_grid: rm.key_info_grid } : {}),
      updated_at: nowIso,
    };
    const { error } = await sb.from("pulse_recon_configs").upsert(rcPayload, { onConflict: "client_id" }); // retired-table-ok: Stage 6 pre-0043 cutover fallback
    if (error) throw new Error(`Pre-0043 recon config upsert failed: ${error.message}`);
  }
  return loadTenantConnectorConfig(resolved.clientId, { supabase: sb });
}

export async function loadTenantFinancialTabMeta(clientIdOrCtx, { supabase = null } = {}) {
  const cfg = await loadTenantConnectorConfig(clientIdOrCtx, { supabase });
  return {
    tab_meta: cfg.financial_tab_meta || {},
    client_key_info_notes: cfg.client_key_info_notes || {},
    updated_at: cfg.updated_at || null,
  };
}

export async function patchTenantFinancialTabMeta(
  clientIdOrCtx,
  { tab_meta = null, client_key_info_notes = null } = {},
  { supabase = null, clientName = "" } = {}
) {
  const resolved = resolveClientIdAndName_(clientIdOrCtx, clientName);
  const current = await loadTenantFinancialTabMeta(resolved.clientId, { supabase });
  const nextTabMeta = { ...(current.tab_meta || {}) };
  if (tab_meta && typeof tab_meta === "object") {
    for (const [k, v] of Object.entries(tab_meta)) {
      if (PROTOTYPE_KEYS.has(k) || !v || typeof v !== "object") continue;
      nextTabMeta[k] = { ...(nextTabMeta[k] || {}), ...v };
    }
  }
  const nextNotes =
    client_key_info_notes && typeof client_key_info_notes === "object"
      ? { ...(current.client_key_info_notes || {}), ...client_key_info_notes }
      : undefined;

  return patchTenantConnectorConfig(
    resolved,
    {
      ...(tab_meta ? { financial_tab_meta: stripFormulaBlueprintsFromTabMeta_(nextTabMeta) } : {}),
      ...(nextNotes ? { client_key_info_notes: nextNotes } : {}),
    },
    { supabase, clientName: resolved.clientName }
  );
}

export async function loadEstateConnectorConfigsMap(supabase, clientNames = null) {
  const out = new Map();
  if (!supabase) return out;
  const st = await checkStage6SchemaStatus({ supabase });
  const filterSet = Array.isArray(clientNames) && clientNames.length > 0
    ? new Set(clientNames.map((n) => String(n || "").trim()).filter(Boolean))
    : null;

  if (st.stage6Ready) {
    const PAGE = 500;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from("tenant_key_info")
        .select("client_id, client_name, accounting_coa_categories, connector_state, updated_at")
        .order("client_id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error || !Array.isArray(data) || data.length === 0) break;
      for (const r of data) {
        if (!r?.client_name) continue;
        if (filterSet && !filterSet.has(r.client_name)) continue;
        const conn = r.connector_state && typeof r.connector_state === "object" ? r.connector_state : {};
        out.set(r.client_name, {
          client_id: r.client_id,
          client_name: r.client_name,
          accounting_coa_categories: Array.isArray(r.accounting_coa_categories) ? r.accounting_coa_categories : [],
          ...conn,
          updated_at: r.updated_at || null,
        });
      }
      if (data.length < PAGE) break;
    }
    return out;
  }

  const { data: legacyRows } = await supabase
    .from("pulse_master_sync_configs") // retired-table-ok: Stage 6 pre-0043 cutover fallback
    .select("client_id, client_name, crm_comp_controls, crm_list_config, crm_excel_copy_grid, updated_at");
  for (const r of legacyRows || []) {
    if (!r?.client_name) continue;
    if (filterSet && !filterSet.has(r.client_name)) continue;
    out.set(r.client_name, r);
  }
  return out;
}

export async function loadTenantReconMeta(clientIdOrCtx, { supabase = null } = {}) {
  const cfg = await loadTenantConnectorConfig(clientIdOrCtx, { supabase });
  return cfg.recon_meta || {};
}

export async function patchTenantReconMeta(
  clientIdOrCtx,
  reconMetaPatch = {},
  { supabase = null, clientName = "" } = {}
) {
  const resolved = resolveClientIdAndName_(clientIdOrCtx, clientName);
  const current = await loadTenantReconMeta(resolved.clientId, { supabase });
  const nextReconMeta = { ...(current || {}) };
  for (const [k, v] of Object.entries(reconMetaPatch || {})) {
    if (PROTOTYPE_KEYS.has(k) || v === undefined) continue;
    nextReconMeta[k] = v;
  }
  return patchTenantConnectorConfig(resolved, { recon_meta: nextReconMeta }, { supabase, clientName: resolved.clientName });
}
