import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { extractSheetIdFromUrl } from "../../../services/sheetUtils.js";
import {
  getSupabaseAdmin,
  isSupabaseConfigured,
  isSupabaseControlPlaneActive,
  shouldDualWriteLegacyControlPlaneSheets,
} from "../../../services/supabaseClient.js";
import { patchSystemConfigJsonb } from "../../../services/systemConfigAtomicService.js";
import { redisClient } from "../../../services/redisClient.js";
import { getAllUsers, createOrUpdateUser, deleteUserByEmail, getCanonicalAcSheetId, clearClientMappingCaches, invalidateUsersCache } from "../../../services/userPermissions.js";
import {
  getUsersCredentialSummaryMap,
  requestPasswordSetupOrReset,
  adminResetUserMfa,
} from "../../../services/passwordAuthService.js";
import { clearSsrClientsMemoryCache } from "../../../services/ssrSession.js";
import {
  memoryCache,
  REDIS_CLIENTS_REGISTRY_KEY,
  get2TierCache,
  del2TierCache,
  invalidatePmaClientCache,
  invalidateSheetIdClientMetaCache,
} from "../../../services/cacheService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import { readPrecomputedCache, writePrecomputedCache } from "../../../services/triageShared.js";

const VALID_CLIENT_STATUSES = new Set(["live", "setup", "paused", "suspended", "archived"]);
const VALID_ENGINE_MODES = new Set(["sheet", "supabase", "shadow"]);
const EXCLUDED_CLIENT_STATUSES = new Set(["inactive", "archived", "suspended"]);

const CLIENT_REGISTRY_SELECT_COLS =
  "id, normalized_key, client_name, status, client_sheet_id, master_sheet_id, recon_sheet_id, version_in_use, client_sheet_url, drive_folder_id, reports_folder_id, client_script_id, metadata";
const CLIENTS_REGISTRY_L1_TTL_SECS = 60;
const CLIENTS_REGISTRY_REDIS_TTL_SECS = 300;
let _inFlightClientsRegistry = null;

function isExcludedClientStatus_(status) {
  return EXCLUDED_CLIENT_STATUSES.has(String(status || "").trim().toLowerCase());
}

function normalizeClientStatusFromDb_(row) {
  if (!row || typeof row !== "object") return row;
  const override = String(row?.metadata?.statusOverride || "").trim().toLowerCase();
  if (override && VALID_CLIENT_STATUSES.has(override)) {
    return { ...row, status: override };
  }
  return row;
}

function stripClientRegistryRow_(row) {
  const normalized = normalizeClientStatusFromDb_(row);
  if (!normalized || typeof normalized !== "object") return normalized;
  const { metadata: _meta, ...lean } = normalized;
  return lean;
}

function buildClientStatusListsFromRegistry_(clients = []) {
  const clientNames = [];
  const clientStatusMap = {};
  for (const row of Array.isArray(clients) ? clients : []) {
    const name = String(row?.client_name || "").trim();
    if (!name) continue;
    const status = String(row?.status || "live").trim().toLowerCase();
    clientStatusMap[name] = status;
    if (!isExcludedClientStatus_(status)) {
      clientNames.push(name);
    }
  }
  clientNames.sort();
  return { clientNames, clientStatusMap };
}

async function loadClientsRegistryCached_(sb, { bypassCache = false } = {}) {
  if (!bypassCache) {
    const cached = await get2TierCache(REDIS_CLIENTS_REGISTRY_KEY);
    if (cached && Array.isArray(cached.clients)) {
      return cached;
    }
    if (_inFlightClientsRegistry) {
      return _inFlightClientsRegistry;
    }
  }

  const runLoad = async () => {
    const [{ data: clientRows, error: clientErr }, { data: tplRow }] = await Promise.all([
      sb
        .from("clients")
        .select(CLIENT_REGISTRY_SELECT_COLS)
        .order("client_name", { ascending: true }),
      sb
        .from("system_config")
        .select("value")
        .eq("key", "client_provisioning_templates")
        .maybeSingle(),
    ]);
    if (clientErr) throw new Error(clientErr.message);
    const payload = {
      clients: (clientRows || []).map(stripClientRegistryRow_),
      templates: tplRow?.value || null,
    };
    memoryCache.set(REDIS_CLIENTS_REGISTRY_KEY, payload, CLIENTS_REGISTRY_L1_TTL_SECS);
    if (redisClient?.isOpen) {
      redisClient
        .set(REDIS_CLIENTS_REGISTRY_KEY, JSON.stringify(payload), { EX: CLIENTS_REGISTRY_REDIS_TTL_SECS })
        .catch(() => { });
    }
    return payload;
  };

  if (bypassCache) {
    return runLoad();
  }
  _inFlightClientsRegistry = runLoad();
  try {
    return await _inFlightClientsRegistry;
  } finally {
    _inFlightClientsRegistry = null;
  }
}

async function loadSheetsClient_() {
  const { getSheetsClient } = await import("../../../services/sheetsClient.js");
  return getSheetsClient();
}

async function logPmaActivityLazy_(sheets, payload) {
  const { logPmaActivity } = await import("../../../services/pmaLogger.js");
  return logPmaActivity(sheets, payload);
}

function normalizeClientKey_(name) {
  return String(name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

function extractDriveFolderId_(val) {
  const str = String(val || "").trim();
  if (!str) return "";
  const match = str.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : str;
}

function buildClientRegistryPayload_(raw = {}, { isUpdate = false } = {}) {
  const clientName = String(raw.client_name || "").trim();
  if (!clientName) {
    throw new Error("Client name is required.");
  }
  const normalizedKey = normalizeClientKey_(clientName);
  if (!normalizedKey) {
    throw new Error(`Invalid client name "${clientName}".`);
  }

  const rawStatus = String(raw.status || "live").trim().toLowerCase();
  const status = VALID_CLIENT_STATUSES.has(rawStatus) ? rawStatus : "live";

  const clientSheetUrl = String(raw.client_sheet_url || "").trim();
  const masterSheetUrl = String(raw.master_sheet_url || "").trim();
  const reconSheetUrl = String(raw.recon_sheet_url || "").trim();

  const payload = {
    client_name: clientName,
    normalized_key: normalizedKey,
    status,
    client_sheet_url: clientSheetUrl,
    client_sheet_id: extractSheetIdFromUrl(clientSheetUrl) || String(raw.client_sheet_id || "").trim(),
    master_sheet_id: extractSheetIdFromUrl(masterSheetUrl) || String(raw.master_sheet_id || "").trim(),
    recon_sheet_id: extractSheetIdFromUrl(reconSheetUrl) || String(raw.recon_sheet_id || "").trim(),
    drive_folder_id: extractDriveFolderId_(raw.drive_folder_id),
    reports_folder_id: extractDriveFolderId_(raw.reports_folder_id),
    client_script_id: String(raw.client_script_id || "").trim(),
  };

  if (!isUpdate) {
    const shortCodeRaw = String(raw.short_code || "").trim();

    payload.short_code = shortCodeRaw || null;
    payload.service_type = String(raw.service_type || "").trim();
    payload.version_in_use = String(raw.version_in_use || "").trim();
  }

  return payload;
}

async function syncReportsFolderToEomConfig_(sb, savedClients, actorEmail = "Admin") {
  if (!Array.isArray(savedClients) || savedClients.length === 0) return;
  try {
    const { data: cfgRow, error } = await sb
      .from("system_config")
      .select("value")
      .eq("key", "eom_reporting_control_state")
      .maybeSingle();
    if (error || !cfgRow?.value || typeof cfgRow.value !== "object") return;

    const state = { ...cfgRow.value };
    const configsByClient = { ...(state.configsByClient || {}) };
    let changed = false;

    const patchedConfigs = {};
    const nowIso = new Date().toISOString();

    for (const c of savedClients) {
      if (!c?.client_name) continue;
      const existingKey =
        Object.keys(configsByClient).find(k => k.trim().toLowerCase() === c.client_name.trim().toLowerCase()) ||
        c.client_name;
      const targetUrl = c.reports_folder_id
        ? `https://drive.google.com/drive/folders/${c.reports_folder_id}`
        : "";
      const prevConf = configsByClient[existingKey] || {};
      if (String(prevConf.folderUrl || "") !== targetUrl) {
        patchedConfigs[existingKey] = {
          ...prevConf,
          folderUrl: targetUrl,
          updatedAt: nowIso,
        };
        changed = true;
      }
    }

    if (changed) {
      const patchRes = await patchSystemConfigJsonb({
        supabase: sb,
        key: "eom_reporting_control_state",
        topPatch: { updatedAt: nowIso },
        nestedPatches: { configsByClient: patchedConfigs },
        updatedBy: actorEmail || "Admin",
      });
      if (!patchRes.ok) console.warn("syncReportsFolderToEomConfig_ patch warning:", patchRes.error?.message || "unknown error");
    }
  } catch (err) {
    console.warn("syncReportsFolderToEomConfig_ warning:", err.message);
  }
}

async function upsertClientRegistryRecord_(sb, rawRow) {
  const existingId = rawRow?.id && !String(rawRow.id).startsWith("__new_") ? String(rawRow.id).trim() : null;

  if (existingId) {
    const payload = buildClientRegistryPayload_(rawRow, { isUpdate: true });
    const { data: existingRow, error: existingErr } = await sb
      .from("clients")
      .select("id, client_name, metadata, client_sheet_id, master_sheet_id, recon_sheet_id")
      .eq("id", existingId)
      .maybeSingle();
    if (existingErr) {
      throw new Error(`Failed loading client "${existingId}": ${existingErr.message}`);
    }
    if (!existingRow) {
      throw new Error(`Client "${existingId}" was not found.`);
    }

    if (
      existingRow?.client_name &&
      payload.client_name &&
      String(existingRow.client_name).trim() !== String(payload.client_name).trim()
    ) {
      throw new Error(
        `Renaming existing client "${existingRow.client_name}" via inline edit is blocked. Use the Rename action next to the client name to migrate all tenant data.`
      );
    }

    if (existingRow) {
      if (!payload.client_sheet_id) {
        payload.client_sheet_id = existingRow.client_sheet_id || `sb-client-${payload.normalized_key}`;
      }
      if (!payload.master_sheet_id) {
        payload.master_sheet_id = existingRow.master_sheet_id || `sb-master-${payload.normalized_key}`;
      }
      if (!payload.recon_sheet_id) {
        payload.recon_sheet_id = existingRow.recon_sheet_id || `sb-recon-${payload.normalized_key}`;
      }
    }

    const nextMetadata = { ...(existingRow?.metadata || {}) };
    if (payload.status === "suspended") {
      nextMetadata.statusOverride = "suspended";
    } else {
      delete nextMetadata.statusOverride;
    }
    payload.metadata = nextMetadata;

    let { data, error } = await sb
      .from("clients")
      .update(payload)
      .eq("id", existingId)
      .select("*")
      .single();

    if (
      error &&
      (error.code === "23514" || String(error.message || "").includes("clients_status_check")) &&
      payload.status === "suspended"
    ) {
      const retryRes = await sb
        .from("clients")
        .update({
          ...payload,
          status: "archived",
          metadata: { ...nextMetadata, statusOverride: "suspended" },
        })
        .eq("id", existingId)
        .select("*")
        .single();
      data = retryRes.data;
      error = retryRes.error;
    }

    if (error) throw new Error(error.message);
    return normalizeClientStatusFromDb_(data);
  }

  const payload = buildClientRegistryPayload_(rawRow, { isUpdate: false });
  const { data: existingByKey, error: existingByKeyErr } = await sb
    .from("clients")
    .select("id, metadata")
    .eq("normalized_key", payload.normalized_key)
    .maybeSingle();
  if (existingByKeyErr) {
    throw new Error(`Failed to check existing client registry row: ${existingByKeyErr.message}`);
  }

  const nextMetadata = { ...(existingByKey?.metadata || {}) };
  if (payload.status === "suspended") {
    nextMetadata.statusOverride = "suspended";
  } else {
    delete nextMetadata.statusOverride;
  }
  payload.metadata = nextMetadata;

  let { data, error } = await sb
    .from("clients")
    .upsert(payload, { onConflict: "normalized_key" })
    .select("*")
    .single();

  if (
    error &&
    (error.code === "23514" || String(error.message || "").includes("clients_status_check")) &&
    payload.status === "suspended"
  ) {
    const retryRes = await sb
      .from("clients")
      .upsert(
        {
          ...payload,
          status: "archived",
          metadata: { ...nextMetadata, statusOverride: "suspended" },
        },
        { onConflict: "normalized_key" }
      )
      .select("*")
      .single();
    data = retryRes.data;
    error = retryRes.error;
  }

  if (error) throw new Error(error.message);
  return normalizeClientStatusFromDb_(data);
}

async function invalidateSingleClientCaches_(clientRow) {
  if (!clientRow) return;
  const id = clientRow.id || null;
  const name = clientRow.client_name || null;
  const clientSheetId = clientRow.client_sheet_id || null;
  const masterSheetId = clientRow.master_sheet_id || null;
  invalidateSheetIdClientMetaCache([id, name, clientSheetId, masterSheetId].filter(Boolean));
  await invalidatePmaClientCache(clientSheetId || id, masterSheetId || null, ["all"]).catch(() => { });
  await Promise.allSettled([
    import("../../../services/tenantKeyInfoService.js").then(({ invalidateTenantKeyInfoCache }) =>
      invalidateTenantKeyInfoCache(name, id)
    ),
    import("../../../services/masterEngineCore.js").then(({ invalidateMasterEngineCache }) => {
      if (name) invalidateMasterEngineCache(name, null, null, { invalidateSheetContext: true });
    }),
    import("../../../services/setupService.js").then(({ invalidatePortalLiveGateCache }) => {
      if (name) invalidatePortalLiveGateCache(name);
    }),
    import("../../../services/metricSeriesService.js").then(({ invalidateClientMetricSeriesCache }) => {
      if (id) invalidateClientMetricSeriesCache(id);
      if (name) invalidateClientMetricSeriesCache(name);
    }),
  ]);
}

async function invalidateClientsCache_(acId, extraExcludedNames = []) {
  memoryCache.del(REDIS_CLIENTS_REGISTRY_KEY);
  await import("../../../services/workspaces.js")
    .then((m) => m.clearAllClientsMemoryCache?.())
    .catch(() => { });
  clearSsrClientsMemoryCache();
  clearClientMappingCaches();
  await import("../../../services/triageEngine.js")
    .then((m) => m.invalidatePrecomputedMemoryCache?.())
    .catch(() => { });
  await import("../../../services/masterEngineService.js")
    .then((m) => m.invalidateSheetContextCache?.())
    .catch(() => { });
  const canonicalAcId = acId || getCanonicalAcSheetId();
  if (canonicalAcId) {
    memoryCache.del(`pulse:portal:allClients:${canonicalAcId}`);
  }
  if (process.env.AUTOMATION_COMMANDER_SHEET_ID) {
    memoryCache.del(`pulse:portal:allClients:${process.env.AUTOMATION_COMMANDER_SHEET_ID}`);
  }
  if (!redisClient?.isOpen) return;
  const keys = new Set(["pulse:integrations:status_all", REDIS_CLIENTS_REGISTRY_KEY]);
  if (canonicalAcId) {
    keys.add(`pulse:all_clients:${canonicalAcId}`);
    keys.add(`pulse:portal:allClients:${canonicalAcId}`);
  }
  if (process.env.AUTOMATION_COMMANDER_SHEET_ID) {
    keys.add(`pulse:all_clients:${process.env.AUTOMATION_COMMANDER_SHEET_ID}`);
    keys.add(`pulse:portal:allClients:${process.env.AUTOMATION_COMMANDER_SHEET_ID}`);
  }
  for (const k of keys) {
    await redisClient.del(k).catch(() => { });
  }

  // Prune any inactive/archived/suspended/deleted clients from triage_precomputed so PMA Alerts updates immediately
  try {
    const sb = getSupabaseAdmin();
    const pre = await readPrecomputedCache({ bypassMemory: true });
    if (sb && pre) {
      const { data: statusRows } = await sb
        .from("clients")
        .select("client_name, status, metadata");
      const excluded = new Set(
        (statusRows || [])
          .filter((c) => {
            const eff = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
            return c.client_name && (eff === "inactive" || eff === "archived" || eff === "suspended");
          })
          .map((c) => String(c.client_name).trim().toLowerCase())
      );
      for (const extraName of (Array.isArray(extraExcludedNames) ? extraExcludedNames : [])) {
        const cleanExtra = String(extraName || "").trim().toLowerCase();
        if (cleanExtra) excluded.add(cleanExtra);
      }
      if (excluded.size > 0) {
        const keep = (item) => !excluded.has(String(item?.clientName || "").trim().toLowerCase());
        const nextClients = Array.isArray(pre.clientsWithFlags) ? pre.clientsWithFlags.filter(keep) : pre.clientsWithFlags;
        const nextAlerts = Array.isArray(pre.alerts) ? pre.alerts.filter(keep) : pre.alerts;
        const nextProactive = Array.isArray(pre.proactiveAlerts) ? pre.proactiveAlerts.filter(keep) : pre.proactiveAlerts;
        const nextNoAction = Array.isArray(pre.noActionAlerts) ? pre.noActionAlerts.filter(keep) : pre.noActionAlerts;
        const changed =
          (Array.isArray(pre.clientsWithFlags) && nextClients.length !== pre.clientsWithFlags.length) ||
          (Array.isArray(pre.alerts) && nextAlerts.length !== pre.alerts.length) ||
          (Array.isArray(pre.proactiveAlerts) && nextProactive.length !== pre.proactiveAlerts.length) ||
          (Array.isArray(pre.noActionAlerts) && nextNoAction.length !== pre.noActionAlerts.length);
        if (changed) {
          pre.clientsWithFlags = nextClients;
          pre.alerts = nextAlerts;
          pre.proactiveAlerts = nextProactive;
          pre.noActionAlerts = nextNoAction;
          pre.totalAlerts = Array.isArray(nextAlerts) ? nextAlerts.length : 0;
          pre.noActionCount = Array.isArray(nextNoAction) ? nextNoAction.length : 0;
          await writePrecomputedCache(pre);
        }
      }
    }
  } catch (pruneErr) {
    console.warn("invalidateClientsCache_ triage_precomputed prune warning:", pruneErr.message);
  }
}

async function refreshPrecomputedAlerts_(sheets, acId) {
  const { invalidatePrecomputedMemoryCache, handleStorePrecomputed } = await import("../../../services/triageEngine.js");
  invalidatePrecomputedMemoryCache();
  try {
    const mockReq = {
      body: {
        secret: (process.env.CRON_SECRET || "").trim(),
        automationCommanderSheetId: acId,
      },
      headers: {},
    };
    const mockRes = {
      status: () => ({ json: () => { } }),
    };
    await handleStorePrecomputed(mockReq, mockRes, sheets);
  } catch (err) {
    console.warn("⚠️ refreshPrecomputedAlerts_ warning:", err.message);
  }
}

export const config = {
  maxDuration: 120,
};

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({
      success: false,
      error: "Active session required.",
    });
  }
  installSheetIdBoundary(req, res, sessionUser);
  if (!sessionUser.isAdmin || sessionUser.isReadOnly) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: System administrator access is required.",
    });
  }

  const rl = await checkRateLimit("pma-control-plane", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many control-plane requests. Please wait a moment.",
    });
  }

  try {
    if (req.method === "GET") {
      return res.status(200).json({
        success: true,
        supabaseConfigured: isSupabaseConfigured(),
        activeSource: "supabase",
        retiredControlPlaneSheetsMigration: true,
      });
    }

    if (req.method !== "POST") {
      return res.status(405).json({ success: false, error: "Method not allowed." });
    }
    if (!assertTrustedOrigin(req, res)) return;

    const { action, automationCommanderSheetId } = req.body || {};
    const bypassCache = Boolean(req.body?.bypassCache);

    if (!action || action === "status") {
      return res.status(200).json({
        success: true,
        supabaseConfigured: isSupabaseConfigured(),
        activeSource: "supabase",
        retiredControlPlaneSheetsMigration: true,
      });
    }

    if (action === "get_admin_directory") {
      if (!isSupabaseConfigured()) {
        return res.status(400).json({ success: false, error: "Supabase is not configured." });
      }
      const sb = getSupabaseAdmin();
      const [registry, users] = await Promise.all([
        loadClientsRegistryCached_(sb, { bypassCache }),
        getAllUsers(null, automationCommanderSheetId, bypassCache),
      ]);
      const credMap = await getUsersCredentialSummaryMap(users.map((u) => u.email));
      const enrichedUsers = users.map((u) => ({
        ...u,
        hasPassword: Boolean(credMap[u.email]?.hasPassword),
        totpEnabled: Boolean(credMap[u.email]?.totpEnabled),
      }));
      const { clientNames, clientStatusMap } = buildClientStatusListsFromRegistry_(registry.clients);
      return res.status(200).json({
        success: true,
        clients: registry.clients,
        templates: registry.templates,
        users: enrichedUsers,
        clientNames,
        clientStatusMap,
      });
    }

    if (action === "search_alert_memory") {
      const { query = "", clientName = "", status = "all", limit = 50 } = req.body || {};
      const acId = automationCommanderSheetId || getCanonicalAcSheetId();
      const [sheets, { searchAlertMemoryEntries }] = await Promise.all([
        loadSheetsClient_(),
        import("../../../services/alertMemory.js"),
      ]);
      const entries = await searchAlertMemoryEntries(sheets, acId, {
        query,
        clientName,
        status,
        limit,
      });
      return res.status(200).json({ success: true, entries });
    }

    if (action === "delete_alert_memory") {
      const { fingerprintHash } = req.body || {};
      if (!fingerprintHash) {
        return res.status(400).json({ success: false, error: "fingerprintHash is required." });
      }
      const acId = automationCommanderSheetId || getCanonicalAcSheetId();
      const supabaseActive = await isSupabaseControlPlaneActive();
      const needsSheets = !supabaseActive || shouldDualWriteLegacyControlPlaneSheets();
      const [sheets, { deleteAlertMemoryEntryByHash }, { removeAlertFingerprintFromPrecomputed }, { invalidateTasksCache }] =
        await Promise.all([
          needsSheets ? loadSheetsClient_() : Promise.resolve(null),
          import("../../../services/alertMemory.js"),
          import("../../../services/triageEngine.js"),
          import("../../../services/tasksController.js"),
        ]);
      const result = await deleteAlertMemoryEntryByHash(sheets, acId, fingerprintHash);
      await Promise.all([
        removeAlertFingerprintFromPrecomputed(result.fingerprintHash),
        result.deletedStatus === "task" || result.deletedStatus === "task_resolved" || !result.deletedStatus
          ? invalidateTasksCache().catch(() => { })
          : Promise.resolve(),
        logPmaActivityLazy_(sheets, {
          automationCommanderSheetId: acId,
          clientName: result.clientName || "System",
          category: "TRIAGE",
          action: "ALERT_MEMORY_ENTRY_DELETED",
          summary: `Deleted AlertMemory entry ${result.fingerprintHash} across Supabase, Google Sheet, and Redis cache`,
          details: result,
          userEmail: sessionUser.email || "Admin",
        }),
      ]);
      return res.status(200).json(result);
    }

    if (action === "flush_alert_memory_cache") {
      const acId = automationCommanderSheetId || getCanonicalAcSheetId();
      const [sheets, { flushAllAlertMemoryCaches }] = await Promise.all([
        loadSheetsClient_(),
        import("../../../services/alertMemory.js"),
      ]);
      await flushAllAlertMemoryCaches(acId);
      await refreshPrecomputedAlerts_(sheets, acId);
      return res.status(200).json({ success: true });
    }

    if (action === "list_users") {
      const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
      const [users, registry] = await Promise.all([
        getAllUsers(null, automationCommanderSheetId, bypassCache),
        sb ? loadClientsRegistryCached_(sb, { bypassCache }) : Promise.resolve({ clients: [], templates: null }),
      ]);
      const credMap = await getUsersCredentialSummaryMap(users.map((u) => u.email));
      const enrichedUsers = users.map((u) => ({
        ...u,
        hasPassword: Boolean(credMap[u.email]?.hasPassword),
        totpEnabled: Boolean(credMap[u.email]?.totpEnabled),
      }));
      const { clientNames, clientStatusMap } = buildClientStatusListsFromRegistry_(registry.clients);
      return res.status(200).json({
        success: true,
        users: enrichedUsers,
        clientNames,
        clientStatusMap,
      });
    }

    if (action === "save_user") {
      const { userPayload } = req.body || {};
      if (!userPayload || !userPayload.email) {
        return res.status(400).json({ success: false, error: "User email is required." });
      }
      const sheets = await loadSheetsClient_();
      const result = await createOrUpdateUser(sheets, {
        ...userPayload,
      });
      await logPmaActivityLazy_(sheets, {
        automationCommanderSheetId,
        category: "SECURITY",
        action: result.isNew ? "USER_CREATED" : "USER_UPDATED",
        summary: `${result.isNew ? "Added" : "Updated"} user ${result.user?.email || userPayload.email} (${result.user?.role || userPayload.role})`,
        details: {
          email: result.user?.email || userPayload.email,
          name: result.user?.name || userPayload.name,
          role: result.user?.role || userPayload.role,
          assignedClients: result.user?.assignedClients,
          status: result.user?.status,
          dailyAlertsEmail: result.user?.dailyAlertsEmail,
        },
        userEmail: sessionUser.email || "Admin",
      });
      if (Array.isArray(result.users) && result.users.length > 0) {
        const credMap = await getUsersCredentialSummaryMap(result.users.map((u) => u.email)).catch(() => ({}));
        result.users = result.users.map((u) => {
          const normEmail = String(u.email || "").toLowerCase().trim();
          const c = credMap[normEmail] || { hasPassword: false, totpEnabled: false };
          return { ...u, hasPassword: Boolean(c.hasPassword), totpEnabled: Boolean(c.totpEnabled) };
        });
      }
      return res.status(200).json(result);
    }

    if (action === "send_user_password_link") {
      const { email } = req.body || {};
      if (!email) {
        return res.status(400).json({ success: false, error: "User email is required." });
      }
      const linkRes = await requestPasswordSetupOrReset({
        email,
        clientIp: getTrustedClientIp(req),
        purpose: "admin_invite",
        actorEmail: sessionUser.email || "Admin",
      });
      if (!linkRes.success) {
        return res.status(linkRes.status || 400).json({
          success: false,
          error: linkRes.message || "Failed to send password setup link.",
        });
      }
      const sheets = await loadSheetsClient_().catch(() => null);
      await logPmaActivityLazy_(sheets, {
        automationCommanderSheetId,
        category: "SECURITY",
        action: "USER_PASSWORD_LINK_SENT",
        summary: `Sent password setup link to ${email}`,
        details: { email },
        userEmail: sessionUser.email || "Admin",
      }).catch(() => { });
      return res.status(200).json({ success: true, message: linkRes.message });
    }

    if (action === "reset_user_mfa") {
      const { email } = req.body || {};
      if (!email) {
        return res.status(400).json({ success: false, error: "User email is required." });
      }
      const result = await adminResetUserMfa({
        targetEmail: email,
        actorEmail: sessionUser.email || "Admin",
      });
      return res.status(200).json(result);
    }

    if (action === "delete_user") {
      const { email } = req.body || {};
      if (!email) {
        return res.status(400).json({ success: false, error: "User email is required." });
      }
      const sheets = await loadSheetsClient_();
      const result = await deleteUserByEmail(sheets, {
        email,
        actorEmail: sessionUser.email || "Admin",
      });
      if (Array.isArray(result.users) && result.users.length > 0) {
        const credMap = await getUsersCredentialSummaryMap(result.users.map((u) => u.email)).catch(() => ({}));
        result.users = result.users.map((u) => {
          const normEmail = String(u.email || "").toLowerCase().trim();
          const c = credMap[normEmail] || { hasPassword: false, totpEnabled: false };
          return { ...u, hasPassword: Boolean(c.hasPassword), totpEnabled: Boolean(c.totpEnabled) };
        });
      }
      await logPmaActivityLazy_(sheets, {
        automationCommanderSheetId,
        category: "SECURITY",
        action: "USER_DELETED",
        summary: `Deleted user ${email}`,
        details: { email },
        userEmail: sessionUser.email || "Admin",
      });
      return res.status(200).json(result);
    }

    if (action === "list_clients_registry") {
      if (!isSupabaseConfigured()) {
        return res.status(400).json({ success: false, error: "Supabase is not configured." });
      }
      const sb = getSupabaseAdmin();
      const registry = await loadClientsRegistryCached_(sb, { bypassCache });
      return res.status(200).json({
        success: true,
        clients: registry.clients,
        templates: registry.templates,
      });
    }

    if (action === "save_client_registry_row") {
      if (!isSupabaseConfigured()) {
        return res.status(400).json({ success: false, error: "Supabase is not configured." });
      }
      const { row } = req.body || {};
      if (!row || !String(row.client_name || "").trim()) {
        return res.status(400).json({ success: false, error: "Client name is required." });
      }
      const sb = getSupabaseAdmin();
      const saved = await upsertClientRegistryRecord_(sb, row);
      const acId = automationCommanderSheetId || getCanonicalAcSheetId();
      const sheets = await loadSheetsClient_().catch(() => null);
      await syncReportsFolderToEomConfig_(sb, [saved], sessionUser.email || "Admin");
      let archiveRes = { archivedCount: 0 };
      if (isExcludedClientStatus_(saved.status)) {
        const { archiveClientAlertMemory } = await import("../../../services/alertMemory.js");
        archiveRes = await archiveClientAlertMemory(sheets, acId, [saved.client_name]).catch((e) => {
          console.warn("archiveClientAlertMemory warning:", e.message);
          return { archivedCount: 0 };
        });
      }
      await invalidateClientsCache_(acId);
      await invalidateSingleClientCaches_(saved);
      await logPmaActivityLazy_(sheets, {
        automationCommanderSheetId: acId,
        clientName: saved.client_name,
        category: "SYSTEM",
        action: "CLIENT_REGISTRY_SAVED",
        summary: `Saved client registry record for "${saved.client_name}" (status: ${saved.status})`,
        details: {
          clientId: saved.id,
          status: saved.status,
          driveFolderId: saved.drive_folder_id,
          reportsFolderId: saved.reports_folder_id,
          archivedAlertMemoryCount: archiveRes?.archivedCount || 0,
        },
        userEmail: sessionUser.email || "Admin",
      }).catch(() => { });
      return res.status(200).json({ success: true, client: saved });
    }

    if (action === "save_client_registry_batch") {
      if (!isSupabaseConfigured()) {
        return res.status(400).json({ success: false, error: "Supabase is not configured." });
      }
      const { rows } = req.body || {};
      if (!Array.isArray(rows) || rows.length === 0) {
        return res.status(400).json({ success: false, error: "At least one client row is required." });
      }
      if (rows.length > 200) {
        return res.status(400).json({ success: false, error: "Batch client registry size exceeds maximum limit (200)." });
      }
      const sb = getSupabaseAdmin();
      const savedClients = [];
      for (const row of rows) {
        const saved = await upsertClientRegistryRecord_(sb, row);
        savedClients.push(saved);
      }
      const acId = automationCommanderSheetId || getCanonicalAcSheetId();
      const sheets = await loadSheetsClient_().catch(() => null);
      await syncReportsFolderToEomConfig_(sb, savedClients, sessionUser.email || "Admin");
      const excludedSavedNames = savedClients.filter((c) => isExcludedClientStatus_(c.status)).map((c) => c.client_name);
      if (excludedSavedNames.length > 0) {
        const { archiveClientAlertMemory } = await import("../../../services/alertMemory.js");
        await archiveClientAlertMemory(sheets, acId, excludedSavedNames).catch((e) => {
          console.warn("archiveClientAlertMemory batch warning:", e.message);
        });
      }
      await invalidateClientsCache_(acId);
      for (const savedClient of savedClients) {
        await invalidateSingleClientCaches_(savedClient);
      }
      await logPmaActivityLazy_(sheets, {
        automationCommanderSheetId: acId,
        clientName: savedClients.length === 1 ? savedClients[0].client_name : "Global",
        category: "SYSTEM",
        action: "CLIENT_REGISTRY_SAVED",
        summary: `Batch saved ${savedClients.length} client registry record${savedClients.length === 1 ? "" : "s"}: ${savedClients.map(c => c.client_name).join(", ")}`,
        details: { count: savedClients.length, clients: savedClients.map(c => c.client_name) },
        userEmail: sessionUser.email || "Admin",
      }).catch(() => { });
      return res.status(200).json({ success: true, clients: savedClients });
    }

    if (action === "delete_client_registry_row") {
      if (!isSupabaseConfigured()) {
        return res.status(400).json({ success: false, error: "Supabase is not configured." });
      }
      const { id, clientName } = req.body || {};
      const cleanId = String(id || "").trim();
      const cleanName = String(clientName || "").trim();
      if (!cleanId && !cleanName) {
        return res.status(400).json({ success: false, error: "Client ID or name is required." });
      }
      const sb = getSupabaseAdmin();
      let resolvedClientName = cleanName;
      let resolvedNormKey = "";
      let existingClientMeta = null;
      {
        let lookupQuery = sb.from("clients").select("id, client_name, normalized_key, client_sheet_id, master_sheet_id");
        lookupQuery = cleanId ? lookupQuery.eq("id", cleanId) : lookupQuery.eq("client_name", cleanName);
        const { data: existingClient, error: lookupErr } = await lookupQuery.maybeSingle();
        if (lookupErr) throw new Error(`Failed to look up client before delete: ${lookupErr.message}`);
        existingClientMeta = existingClient || null;
        if (!resolvedClientName && existingClient?.client_name) {
          resolvedClientName = String(existingClient.client_name).trim();
        }
        if (existingClient?.normalized_key) {
          resolvedNormKey = String(existingClient.normalized_key).trim();
        }
      }
      const { error: delErr } = await (cleanId
        ? sb.from("clients").delete().eq("id", cleanId)
        : sb.from("clients").delete().eq("client_name", cleanName));
      if (delErr) throw new Error(delErr.message);

      if (resolvedClientName) {
        const { error: eomDelErr } = await sb
          .from("eom_cycles_and_tasks")
          .delete()
          .eq("client_name", resolvedClientName);
        if (eomDelErr) {
          console.warn("eom_cycles_and_tasks delete cleanup warning:", eomDelErr.message);
        }
      }
      if (resolvedNormKey) {
        const { error: cfgDelErr } = await sb
          .from("system_config")
          .delete()
          .eq("key", `cash_bank_breakdowns:${resolvedNormKey}`);
        if (cfgDelErr) {
          console.warn("cash_bank_breakdowns delete cleanup warning:", cfgDelErr.message);
        }
        const { error: tiDelErr } = await sb
          .from("tenant_integrations")
          .delete()
          .eq("client_key", resolvedNormKey);
        if (tiDelErr) {
          console.warn("tenant_integrations delete cleanup warning:", tiDelErr.message);
        }
        if (redisClient?.isOpen) {
          try {
            const vKeys = [];
            for await (const k of redisClient.scanIterator({ MATCH: `pulse:vault:*:${resolvedNormKey}:*` })) {
              vKeys.push(k);
            }
            if (vKeys.length > 0) await redisClient.del(vKeys);
          } catch { }
        }
      }

      if (resolvedClientName) {
        await Promise.all([
          sb.from("pma_tasks").delete().eq("client_name", resolvedClientName).then((r) => {
            if (r?.error) console.warn("pma_tasks delete cleanup warning:", r.error.message);
          }),
          sb.from("alert_memory").delete().eq("client_name", resolvedClientName).then((r) => {
            if (r?.error) console.warn("alert_memory delete cleanup warning:", r.error.message);
          }),
        ]);
        const targetLower = resolvedClientName.trim().toLowerCase();
        const { data: usersWithClient } = await sb.from("users").select("id, assigned_clients");
        const userUpdates = [];
        for (const u of usersWithClient || []) {
          if (!Array.isArray(u.assigned_clients)) continue;
          const filtered = u.assigned_clients.filter((c) => String(c || "").trim().toLowerCase() !== targetLower);
          if (filtered.length !== u.assigned_clients.length) {
            userUpdates.push({ id: u.id, assigned_clients: filtered });
          }
        }
        for (let i = 0; i < userUpdates.length; i += 25) {
          const chunk = userUpdates.slice(i, i + 25);
          await Promise.all(
            chunk.map(async (u) => {
              const { error: uUpdErr } = await sb.from("users").update({ assigned_clients: u.assigned_clients }).eq("id", u.id);
              if (uUpdErr) console.warn(`users.assigned_clients delete cleanup warning (${u.id}):`, uUpdErr.message);
            })
          );
        }
      }

      const acId = automationCommanderSheetId || getCanonicalAcSheetId();
      const [sheets, { archiveClientAlertMemory }, { invalidateTasksCache }] = await Promise.all([
        loadSheetsClient_().catch(() => null),
        import("../../../services/alertMemory.js"),
        import("../../../services/tasksController.js"),
      ]);
      if (resolvedClientName) {
        await archiveClientAlertMemory(sheets, acId, [resolvedClientName]).catch((e) => {
          console.warn("archiveClientAlertMemory delete warning:", e.message);
        });
      }
      await invalidateClientsCache_(acId, resolvedClientName ? [resolvedClientName] : []);
      await invalidateSingleClientCaches_(
        existingClientMeta || {
          id: cleanId || null,
          client_name: resolvedClientName || null,
          normalized_key: resolvedNormKey || null,
        }
      );
      await invalidateTasksCache().catch(() => { });
      await invalidateUsersCache().catch(() => { });
      await logPmaActivityLazy_(sheets, {
        automationCommanderSheetId: acId,
        clientName: resolvedClientName || "Global",
        category: "SYSTEM",
        action: "CLIENT_REGISTRY_DELETED",
        summary: `Deleted client registry record "${resolvedClientName || cleanId}"`,
        details: { id: cleanId || null, clientName: resolvedClientName || null },
        userEmail: sessionUser.email || "Admin",
      }).catch(() => { });
      return res.status(200).json({ success: true });
    }

    if (action === "save_provisioning_templates") {
      if (!isSupabaseConfigured()) {
        return res.status(400).json({ success: false, error: "Supabase is not configured." });
      }
      const t = req.body?.templates || req.body || {};
      const templatesPayload = {
        clientTemplateId: String(t.clientTemplateId || "").trim(),
        masterTemplateId: String(t.masterTemplateId || "").trim(),
        reconTemplateId: String(t.reconTemplateId || "").trim(),
        clientTemplateScriptId: String(t.clientTemplateScriptId || "").trim(),
        masterTemplateScriptId: String(t.masterTemplateScriptId || "").trim(),
        reconTemplateScriptId: String(t.reconTemplateScriptId || "").trim(),
        updatedAt: new Date().toISOString(),
        updatedBy: sessionUser.email || "Admin",
      };
      const sb = getSupabaseAdmin();
      const { error: tplErr } = await sb.from("system_config").upsert({
        key: "client_provisioning_templates",
        value: templatesPayload,
        description: "Template Google Sheet and Apps Script IDs used when provisioning new clients",
        updated_by: sessionUser.email || "Admin",
      });
      if (tplErr) throw new Error(tplErr.message);
      await del2TierCache(REDIS_CLIENTS_REGISTRY_KEY);
      if (redisClient?.isOpen) {
        await redisClient.del("pulse:setup:provisioning_templates").catch(() => { });
      }
      const sheets = await loadSheetsClient_().catch(() => null);
      await logPmaActivityLazy_(sheets, {
        automationCommanderSheetId,
        category: "SYSTEM",
        action: "PROVISIONING_TEMPLATES_SAVED",
        summary: "Updated client provisioning template sheet and script IDs",
        details: templatesPayload,
        userEmail: sessionUser.email || "Admin",
      }).catch(() => { });
      return res.status(200).json({ success: true, templates: templatesPayload });
    }

    if (action === "rename_client") {
      const { clientId, oldClientName, newClientName } = req.body || {};
      const acId = automationCommanderSheetId || getCanonicalAcSheetId();
      const [sheets, { renameTenantClient }] = await Promise.all([
        loadSheetsClient_().catch(() => null),
        import("../../../services/tenantRenameService.js"),
      ]);
      const result = await renameTenantClient({
        clientId,
        oldClientName,
        newClientName,
        sheets,
        acId,
      });
      await invalidateClientsCache_(acId);
      await logPmaActivityLazy_(sheets, {
        automationCommanderSheetId: acId,
        source: "PMA",
        clientName: result.newClientName,
        category: "SYSTEM",
        action: "RENAMED_CLIENT",
        summary: `Renamed client "${result.oldClientName}" to "${result.newClientName}"`,
        details: result,
        userEmail: sessionUser.email || "Admin",
      }).catch(() => { });
      return res.status(200).json({ success: true, result });
    }

    return res.status(400).json({ success: false, error: `Unknown action: ${action}` });
  } catch (err) {
    console.error("❌ /api/pma/control-plane error:", err.message);
    return res.status(500).json({
      success: false,
      error: err.message || "Internal server error",
    });
  }
}
