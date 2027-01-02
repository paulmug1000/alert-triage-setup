import { resolveZeroSafeDaysToPay } from "../utils/daysToPayHelpers.js";
import { extractPortalMenuFlagsFromFeatureFlags } from "../utils/portalMenuFlags.js";
// Split module from workspaces.js (workspacesShared.js)
import {
  getSheetsClient,
  withRetry,
  extractSheetIdFromUrl,
  colLetterToNum,
  colIndexToLetter,
  getSheetGid,
} from "./sheetsClient.js";
import {
  setMasterSwitch,
  checkAllGASLocks,
  getToleranceValues,
  buildInvFromAppMetaMap,
  lookupInvFromAppMeta,
  findInvoiceDetailInInvFromApp,
  normalizeAccountingInvoiceDbRow,
  matchInvoiceRowByNumberAndRule,
} from "./sharedHelpers.js";
import {
  isPlaceholderInvoice,
  formatInvoiceRefForSheet,
  formatTextForSheetUserEntered,
  stripSheetTextEscape,
  toSheetDateFormat,
  parseSheetDate,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  classifyExpenseCategory,
  isJobCostingStyle,
  hasActiveAccountingIntegration,
  formatLikelihood,
  sanitizeSpreadsheetTerms,
  isFixedScheduleRetainer,
  escapeIlikeExact,
  resolveDirectCostPlaceholderVat,
  buildAllocatedInvoiceRefVariants,
  matchesAllocatedInvoiceRef,
} from "../utils/helpers.js";
import { loadIgnoredAccountingItemsForClient } from "./ignoredAccountingItemsService.js";
import { buildIgnoredItemsLookup, findIgnoredAccountingItemMatch } from "../utils/ignoredAccountingItemsHelpers.js";
import {
  isUserAuthorizedForClient,
  matchesClientName,
  sanitizeFormulaInput,
  getClientManagerClientMap,
  DEFAULT_AC_SHEET_ID,
  verifyUserAuthorizedForSheet,
  resolveMasterSheetIdByClientName,
  assertSetupClientSheetBinding,
  unwrapSheetId,
} from "./userPermissions.js";
import { isSysAdminUser } from "./sheetTokenService.js";
import { getSessionUser } from "./authService.js";
import { redisClient } from "./redisClient.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { readRelationalSequenceLocksForClient } from "./automators/sequenceLockService.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import { memoryCache, get2TierCache, set2TierCache } from "./cacheService.js";
import { retDetectIntervalMonths } from "./retainers.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { checkDirectCostsV2SchemaStatus } from "./directCostsV2SchemaStatus.js";

let _allClientsMemoryCache = null;

let _allClientsCachedAt = 0;

let _assignedExpensesMemoryCache = null;

let _assignedExpensesCachedAt = 0;

export function clearAllClientsMemoryCache() {
  _allClientsMemoryCache = null;
  _allClientsCachedAt = 0;
  memoryCache.del("pulse:portal:allClients:*");
  memoryCache.del("pma:control_plane:clients_registry");
}

export let assignedExpensesTabVerified = false;

export async function ensureAssignedExpensesTab_(sheets, spreadsheetId) {
  return;
}

export async function getAllClients(sheets, sessionUser = { isAdmin: true }, bypassCache = false, _ignoredAcId = DEFAULT_AC_SHEET_ID) {
  const acId = process.env.AUTOMATION_COMMANDER_SHEET_ID || DEFAULT_AC_SHEET_ID;
  const cacheKey = `pulse:all_clients:${acId}`;
  const now = Date.now();
  const isCallerAdmin = !sessionUser || Boolean(sessionUser.isAdmin || sessionUser.role === "Admin");
  const effectiveBypass = Boolean(bypassCache && isCallerAdmin);

  let clientsArray = null;
  let clientsObj = null;
  let servedFromMemoryCache = false;
  let parsedFromRedisSetupEnriched = false;

  const isValidClientsArr = (arr) =>
    Array.isArray(arr) &&
    arr.every((c) => Boolean(c?.clientId) && (c?.clientMode !== "supabase" || (typeof c?.wave10DirectCostsActive === "boolean" && typeof c?.hasCash === "boolean")));

  if (!effectiveBypass && _allClientsMemoryCache && (now - _allClientsCachedAt < 600000)) {
    const cachedArr = _allClientsMemoryCache.clientsArray;
    if (isValidClientsArr(cachedArr)) {
      clientsArray = cachedArr;
      clientsObj = _allClientsMemoryCache.clientsObj;
      servedFromMemoryCache = true;
    }
  } else if (!effectiveBypass && redisClient?.isOpen) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (isValidClientsArr(parsed?.clientsArray)) {
          clientsArray = parsed.clientsArray;
          clientsObj = parsed.clientsObj;
          parsedFromRedisSetupEnriched = Boolean(parsed._setupEnriched === true);
          _allClientsMemoryCache = { clientsArray, clientsObj };
          _allClientsCachedAt = now;
        }
      }
    } catch (e) {
      console.warn("⚠️ Redis get all clients cache error:", e.message);
    }
  }

  if (!clientsArray || !clientsObj) {
    if (await isSupabaseControlPlaneActive()) {
      try {
        const sb = getSupabaseAdmin();
        const dcSchema = await checkDirectCostsV2SchemaStatus({ supabase: sb }).catch(() => ({ tenantKeyInfoReady: false }));
        const kiSelect = dcSchema?.tenantKeyInfoReady
          ? "client_name, normalized_key, revenue_or_income_mode, direct_costs_mode, accounting_tool, crm_tool, crm_drives, invoice_method, uneven_split, job_costing_style, standard_charge_out_rate, contractor_day_rate, use_direct_contractor_costs, use_direct_passthrough_costs, job_costing_pct, portal_feature_flags, key_info_extra"
          : "client_name, normalized_key, revenue_or_income_mode, direct_costs_mode, accounting_tool, crm_tool, crm_drives, invoice_method, uneven_split, job_costing_style, standard_charge_out_rate, contractor_day_rate, portal_feature_flags, key_info_extra";
        const [{ data: sbClients, error: sbErr }, { data: kiRows }, cmMap] = await Promise.all([
          sb.from("clients").select("*").order("client_name", { ascending: true }),
          sb
            .from("tenant_key_info")
            .select(kiSelect)
            .then((r) => r)
            .catch(() => ({ data: [] })),
          getClientManagerClientMap(sheets, acId),
        ]);
        if (!sbErr && Array.isArray(sbClients) && sbClients.length > 0) {
          const kiByNorm = new Map();
          const kiByName = new Map();
          for (const k of kiRows || []) {
            if (k.normalized_key) kiByNorm.set(String(k.normalized_key).trim().toLowerCase(), k);
            if (k.client_name) kiByName.set(String(k.client_name).trim().toLowerCase(), k);
          }
          clientsArray = [];
          clientsObj = {};
          for (const c of sbClients) {
            const effectiveStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
            if (["inactive", "archived", "suspended"].includes(effectiveStatus)) continue;
            const clientName = String(c.client_name || "").trim();
            const normKey = String(
              c.normalized_key || clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_")
            ).trim();
            const ki = kiByNorm.get(normKey.toLowerCase()) || kiByName.get(clientName.toLowerCase()) || null;
            const clientSheetId =
              String(c.client_sheet_id || "").trim() ||
              (normKey ? `sb-client-${normKey}` : "");
            const masterSheetId =
              String(c.master_sheet_id || "").trim() ||
              (normKey ? `sb-master-${normKey}` : "");
            if (!clientName) continue;
            const reconSheetUrl = c.recon_sheet_id && !String(c.recon_sheet_id).startsWith("sb-") ? `https://docs.google.com/spreadsheets/d/${c.recon_sheet_id}` : "";
            const reconSheetId =
              String(c.recon_sheet_id || "").trim() ||
              (normKey ? `sb-recon-${normKey}` : "");
            const scriptId = String(c.client_script_id || "").trim();
            const webAppUrl = String(c.metadata?.webAppUrl || "").trim();
            const hasWebAppUrl = true;
            const invMethod = String(ki?.invoice_method || c.metadata?.invoiceMethod || "").trim();
            const d16Val = ki?.uneven_split !== undefined && ki?.uneven_split !== null ? String(ki.uneven_split).trim() : "";
            const splitEnabled = d16Val
              ? d16Val.toLowerCase() === "yes"
              : Boolean(c.metadata?.splitEnabled || invMethod.toLowerCase().includes("split"));
            const hasClientManager = cmMap.hasManager(clientName);
            const accountingTool = ki?.accounting_tool || c.metadata?.accountingTool || "None";
            const crmTool = ki?.crm_tool || c.metadata?.crmTool || "None";
            const crmDrives = ki?.crm_drives || c.metadata?.crmDrives || "NA";
            const revFocus = String(ki?.revenue_or_income_mode || c.metadata?.revenueFocus || "Revenue").trim();
            const rawDcMode = String(ki?.direct_costs_mode || c.metadata?.directCostsMode || "Contractors").trim();
            const directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
            const dcSettings = resolveDirectCostsSettings(
              ki || { revenue_or_income_mode: revFocus, direct_costs_mode: rawDcMode, ...(c.metadata || {}) }
            );
            const hasAccountingIntegration = hasActiveAccountingIntegration(accountingTool);
            const selfServeEdition = Boolean(c.metadata?.self_serve_edition === true || c.metadata?.selfServeEdition === true);
            const menuFlags = extractPortalMenuFlagsFromFeatureFlags(ki?.portal_feature_flags, { selfServeEdition });
            const item = {
              clientId: c.id,
              clientName,
              normalizedKey: normKey,
              clientSheetId,
              masterSheetId,
              scriptId,
              webAppUrl,
              hasWebAppUrl,
              splitEnabled,
              reconSheetUrl,
              reconSheetId,
              hasClientManager,
              accountingTool,
              crmTool,
              crmDrives,
              directCostsMode,
              wave10DirectCostsActive: dcSettings.wave10Active,
              useDirectContractorCosts: dcSettings.useDirectContractorCosts,
              useDirectPassthroughCosts: dcSettings.useDirectPassthroughCosts,
              hasAccountingIntegration,
              clientMode: "supabase",
              masterMode: "supabase",
              sheetBridgeMode: c.metadata?.sheet_bridge_mode || "off",
              phase9CalcMode: "pure_relational",
              gridStorageRetired: true,
              selfServeEdition,
              setupMode: Boolean(c.metadata?.setup_mode === true || c.metadata?.setupMode === true),
              pulseLive: c.metadata?.pulse_live !== false && c.metadata?.pulseLive !== false,
              isSandboxTest: Boolean(c.metadata?.isSandboxTest === true),
              mgmtReportsFolderUrl: String(c.metadata?.mgmtReportsFolderUrl || "").trim(),
              hasCash: menuFlags.hasCash,
              hasBudget: menuFlags.hasBudget,
              hasTaxes: menuFlags.hasTaxes,
              hasLeadSourceAnalysis: menuFlags.hasLeadSourceAnalysis,
            };
            clientsArray.push(item);
            clientsObj[clientName] = { ...item };
          }
          if (redisClient?.isOpen) {
            await redisClient.set(cacheKey, JSON.stringify({ clientsArray, clientsObj }), { EX: 86400 * 7 }).catch(() => { });
          }
          _allClientsMemoryCache = { clientsArray, clientsObj };
          _allClientsCachedAt = now;
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase getAllClients fallback to sheet:", sbErr.message);
      }
    }
  }

  if (!clientsArray || !clientsObj) {
    const resp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: acId,
      range: "AutoUpdates!A2:DB500",
    }));
    const cmMap = await getClientManagerClientMap(sheets, acId);
    const rows = resp.data.values || [];
    clientsArray = [];
    clientsObj = {};
    for (const row of rows) {
      const clientName = String(row[0] || "").trim();
      const reconSheetUrl = row[9];
      const reconSheetId = extractSheetIdFromUrl(reconSheetUrl) || String(reconSheetUrl || "").trim();
      const scriptId = String(row[10] || "").trim();
      const clientSheetUrl = row[11];
      const masterSheetUrl = row[12];
      const webAppUrl = String(row[13] || "").trim();
      const hasWebAppUrl = !!webAppUrl;
      const splitEnabled = String(row[104] || "").trim().toLowerCase() === "yes";
      if (!clientName || !clientSheetUrl) continue;
      if (clientName.toLowerCase() === "client" || clientName.toLowerCase() === "client name") continue;
      const clientSheetId = extractSheetIdFromUrl(clientSheetUrl) || String(clientSheetUrl).trim();
      const masterSheetId = extractSheetIdFromUrl(masterSheetUrl) || String(masterSheetUrl || "").trim();
      const hasClientManager = cmMap.hasManager(clientName);
      clientsArray.push({ clientName, clientSheetId, masterSheetId, scriptId, webAppUrl, hasWebAppUrl, splitEnabled, reconSheetUrl, reconSheetId, hasClientManager });
      if (clientSheetId || masterSheetId) clientsObj[clientName] = { clientSheetId, masterSheetId, scriptId, webAppUrl, hasWebAppUrl, splitEnabled, reconSheetUrl, reconSheetId, hasClientManager };
    }

    if (redisClient?.isOpen) {
      try {
        // 7-day TTL in Redis — clients in AutoUpdates change very rarely
        await redisClient.set(cacheKey, JSON.stringify({ clientsArray, clientsObj, _setupEnriched: false }), { EX: 86400 * 7 });
      } catch (e) {
        console.warn("⚠️ Redis set all clients cache error:", e.message);
      }
    }
    _allClientsMemoryCache = { clientsArray, clientsObj };
    _allClientsCachedAt = now;
  }

  // Enrich clientsArray and clientsObj with accountingTool, directCostsMode, and hasAccountingIntegration from Redis setup config
  if (!servedFromMemoryCache && !parsedFromRedisSetupEnriched && redisClient?.isOpen && clientsArray && clientsArray.length > 0) {
    try {
      const normalizeClientKey = (str) => String(str || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
      const setupKeys = clientsArray.map(c => `pulse:setup:${normalizeClientKey(c.clientName)}`);
      const configs = await redisClient.mGet(setupKeys);
      let anyConfigChanged = false;
      clientsArray.forEach((c, idx) => {
        const raw = configs[idx];
        const prevAcc = c.accountingTool;
        const prevCrm = c.crmTool;
        const prevDrives = c.crmDrives;
        const prevDcMode = c.directCostsMode;
        const prevHasAcc = c.hasAccountingIntegration;
        if (raw) {
          try {
            const cfg = JSON.parse(raw);
            c.accountingTool = cfg.accountingTool || c.accountingTool || "None";
            c.crmTool = cfg.crmTool || c.crmTool || "None";
            c.crmDrives = cfg.crmDrives || c.crmDrives || "NA";
            const revFocus = String(cfg.revenueFocus || "Revenue").trim();
            const rawDcMode = String(cfg.directCostsMode || c.directCostsMode || "Contractors").trim();
            c.directCostsMode = cfg.revenueFocus
              ? (revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"))
              : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
            c.hasAccountingIntegration = hasActiveAccountingIntegration(c.accountingTool);
            if (clientsObj[c.clientName]) {
              clientsObj[c.clientName].accountingTool = c.accountingTool;
              clientsObj[c.clientName].crmTool = c.crmTool;
              clientsObj[c.clientName].crmDrives = c.crmDrives;
              clientsObj[c.clientName].directCostsMode = c.directCostsMode;
              clientsObj[c.clientName].hasAccountingIntegration = c.hasAccountingIntegration;
            }
          } catch (_) { }
        } else {
          c.accountingTool = c.accountingTool || "None";
          c.directCostsMode = c.directCostsMode || "Contractors";
          c.hasAccountingIntegration = c.hasAccountingIntegration || false;
        }
        if (
          c.accountingTool !== prevAcc ||
          c.crmTool !== prevCrm ||
          c.crmDrives !== prevDrives ||
          c.directCostsMode !== prevDcMode ||
          c.hasAccountingIntegration !== prevHasAcc
        ) {
          anyConfigChanged = true;
        }
      });
      _allClientsMemoryCache = { clientsArray, clientsObj };
      _allClientsCachedAt = now;
      if (anyConfigChanged || !parsedFromRedisSetupEnriched) {
        redisClient.set(cacheKey, JSON.stringify({ clientsArray, clientsObj, _setupEnriched: true }), { EX: 86400 * 7 }).catch(() => { });
      }
    } catch (cfgErr) {
      console.warn("⚠️ Redis get tenant configs warning:", cfgErr.message);
    }
  }

  let finalClientsArray = clientsArray;
  let finalClientsObj = clientsObj;

  const isAdminUser = !sessionUser || sessionUser.isAdmin || sessionUser.role === "Admin";
  if (!isAdminUser) {
    const assignedList = Array.isArray(sessionUser?.assignedClients) ? sessionUser.assignedClients : [];
    const stripAdminBridgeFields = (entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const { sheetBridgeMode: _sbm, ...rest } = entry;
      return rest;
    };
    finalClientsArray = clientsArray
      .filter(c => assignedList.some(assigned => matchesClientName(assigned, c.clientName)))
      .map(stripAdminBridgeFields);
    finalClientsObj = Object.fromEntries(
      Object.entries(clientsObj)
        .filter(([k]) => assignedList.some(assigned => matchesClientName(assigned, k)))
        .map(([k, v]) => [k, stripAdminBridgeFields(v)])
    );
  }

  finalClientsArray.sort((a, b) => a.clientName.localeCompare(b.clientName));
  return { clientsArray: finalClientsArray, clientsObj: finalClientsObj };
}

export async function getClients(sessionUser = { isAdmin: true }, bypassCache = false) {
  const sheets = await getSheetsClient();
  const { clientsArray } = await getAllClients(sheets, sessionUser, bypassCache);
  return clientsArray || [];
}

export function stripNonAdminSheetRefs(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const {
    clientSheetId: _csid,
    masterSheetId: _msid,
    reconSheetId: _rsid,
    reconSheetUrl: _rurl,
    scriptId: _scid,
    sheetId: _sid,
    clientUrl: _cu,
    masterUrl: _mu,
    reconUrl: _ru,
    ...rest
  } = entry;
  return rest;
}

export async function handleGetAllClients(req, res, sheets) {
  const automationCommanderSheetId = process.env.AUTOMATION_COMMANDER_SHEET_ID || DEFAULT_AC_SHEET_ID;
  const { bypassCache } = req.body || {};

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  try {
    const { clientsArray, clientsObj } = await getAllClients(sheets, sessionUser, bypassCache, automationCommanderSheetId);
    if (!isSysAdminUser(sessionUser)) {
      const cleanArray = Array.isArray(clientsArray) ? clientsArray.map(stripNonAdminSheetRefs) : [];
      const cleanObj = {};
      for (const [k, v] of Object.entries(clientsObj || {})) {
        cleanObj[k] = stripNonAdminSheetRefs(v);
      }
      return res.status(200).json({ success: true, clients: cleanArray, clientsMap: cleanObj });
    }
    return res.status(200).json({ success: true, clients: clientsArray, clientsMap: clientsObj });
  } catch (err) {
    console.error("❌ get_all_clients error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

const ASSIGNED_EXPENSES_STATE_KEY = "assigned_expenses_state";

const ASSIGNED_EXPENSES_REDIS_KEY = "pulse:assigned_expenses:state";

export const ASSIGNED_EXPENSE_TTL_MS = 15 * 60 * 1000;

export function filterActiveAssignedEntries_(entries = [], nowMs = Date.now()) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const latestByKey = new Map();
  for (const item of entries) {
    const clientName = String(item?.clientName || "").trim();
    const rawAppId = String(item?.appId ?? "").trim();
    const cleanAppId = rawAppId.replace(/^#/, "");
    if (!clientName || !cleanAppId) continue;
    const assignedAtMs = Date.parse(String(item?.assignedAt || ""));
    if (!Number.isFinite(assignedAtMs) || nowMs - assignedAtMs >= ASSIGNED_EXPENSE_TTL_MS) continue;
    const dedupeKey = `${clientName.toLowerCase()}::${cleanAppId.toLowerCase()}`;
    const prev = latestByKey.get(dedupeKey);
    const prevMs = prev ? Date.parse(String(prev.assignedAt || "")) : -Infinity;
    if (!prev || assignedAtMs >= prevMs) {
      latestByKey.set(dedupeKey, {
        clientName,
        appId: cleanAppId,
        assignedAt: new Date(assignedAtMs).toISOString(),
      });
    }
  }
  return [...latestByKey.values()];
}

function buildAssignedByClientMap_(entries = []) {
  const assignedByClient = {};
  for (const item of entries) {
    if (!item?.clientName || !item?.appId) continue;
    if (!assignedByClient[item.clientName]) assignedByClient[item.clientName] = [];
    assignedByClient[item.clientName].push(item.appId);
  }
  return assignedByClient;
}

export async function getOrSeedAssignedExpensesState_(sheets, automationCommanderSheetId) {
  const aeAcId =
    extractSheetIdFromUrl(automationCommanderSheetId) ||
    automationCommanderSheetId ||
    process.env.AUTOMATION_COMMANDER_SHEET_ID ||
    DEFAULT_AC_SHEET_ID;
  const sb = getSupabaseAdmin();

  if (sb) {
    try {
      const { data: existing } = await sb
        .from("system_config")
        .select("value")
        .eq("key", ASSIGNED_EXPENSES_STATE_KEY)
        .maybeSingle();

      if (existing?.value && Array.isArray(existing.value.entries)) {
        return {
          entries: existing.value.entries,
          seededAt: existing.value.seededAt || null,
          updatedAt: existing.value.updatedAt || null,
        };
      }
    } catch (err) {
      console.warn("[getOrSeedAssignedExpensesState_] Read error:", err.message);
    }
  }

  let entries = [];
  if (aeAcId) {
    try {
      const activeSheets = sheets || (await getSheetsClient().catch(() => null));
      if (activeSheets) {
        const resp = await withRetry(() =>
          activeSheets.spreadsheets.values.get({
            spreadsheetId: aeAcId,
            range: "AssignedExpenses!A2:F5000",
          })
        );
        entries = (resp.data.values || [])
          .filter((r) => r?.[0] && r?.[1])
          .map((r) => ({
            clientName: String(r[0]).trim(),
            appId: String(r[1]).trim(),
            assignedAt: r[2] ? String(r[2]) : "",
          }));
      }
    } catch (sheetErr) {
      console.warn("[getOrSeedAssignedExpensesState_] AC sheet seed fallback:", sheetErr.message);
    }
  }

  const nowIso = new Date().toISOString();
  const state = { entries, seededAt: nowIso, updatedAt: nowIso };
  if (sb) {
    const { error: seedAeErr } = await sb.from("system_config").upsert(
      {
        key: ASSIGNED_EXPENSES_STATE_KEY,
        value: state,
        description: "Assigned expense tracking migrated from AssignedExpenses tab",
        updated_by: "System (Migration Seed)",
      },
      { onConflict: "key" }
    );
    if (seedAeErr) {
      console.warn("[getOrSeedAssignedExpensesState_] Failed seeding assigned_expenses_state:", seedAeErr.message);
    }
  }
  return state;
}

async function saveAssignedExpensesState_(sb, entries, seededAt) {
  if (!sb) return;
  const { error: saveAeErr } = await sb.from("system_config").upsert(
    {
      key: ASSIGNED_EXPENSES_STATE_KEY,
      value: {
        entries: Array.isArray(entries) ? entries : [],
        seededAt: seededAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      description: "Assigned expense tracking migrated from AssignedExpenses tab",
      updated_by: "System (Workspaces)",
    },
    { onConflict: "key" }
  );
  if (saveAeErr) {
    throw new Error(`Failed saving assigned_expenses_state: ${saveAeErr.message}`);
  }
}

export async function handleGetAssignedExpenses(req, res, sheets) {
  const aeAcId = process.env.AUTOMATION_COMMANDER_SHEET_ID || DEFAULT_AC_SHEET_ID;
  const { bypassCache } = req.body || {};
  const legacyCacheKey = `pulse:assigned_expenses:${aeAcId}`;
  const now = Date.now();

  try {
    const sessionUser = getSessionUser(req);
    const filterAssignedForUser = (assignedMap) => {
      if (!sessionUser || sessionUser.isAdmin) return assignedMap;
      const filtered = {};
      for (const [cName, ids] of Object.entries(assignedMap || {})) {
        if (isUserAuthorizedForClient(sessionUser, cName)) {
          filtered[cName] = ids;
        }
      }
      return filtered;
    };

    if (!bypassCache && _assignedExpensesMemoryCache && (now - _assignedExpensesCachedAt < 15000)) {
      return res.status(200).json({ success: true, assignedByClient: filterAssignedForUser(_assignedExpensesMemoryCache) });
    }

    if (!bypassCache && redisClient?.isOpen) {
      try {
        const cached = await redisClient.get(ASSIGNED_EXPENSES_REDIS_KEY);
        if (cached) {
          const parsed = JSON.parse(cached);
          _assignedExpensesMemoryCache = parsed;
          _assignedExpensesCachedAt = now;
          return res.status(200).json({ success: true, assignedByClient: filterAssignedForUser(parsed) });
        }
      } catch (e) {
        console.warn("⚠️ Redis get assigned expenses cache error:", e.message);
      }
    }

    const sb = getSupabaseAdmin();
    const state = await getOrSeedAssignedExpensesState_(sheets, aeAcId);
    const rawEntries = Array.isArray(state.entries) ? state.entries : [];
    const activeEntries = filterActiveAssignedEntries_(rawEntries, now);
    if (sb && activeEntries.length !== rawEntries.length) {
      await saveAssignedExpensesState_(sb, activeEntries, state.seededAt).catch(() => { });
    }
    const assignedByClient = buildAssignedByClientMap_(activeEntries);

    if (redisClient?.isOpen) {
      try {
        await redisClient.set(ASSIGNED_EXPENSES_REDIS_KEY, JSON.stringify(assignedByClient), { EX: 60 });
        await redisClient.del(legacyCacheKey).catch(() => { });
      } catch (e) {
        console.warn("⚠️ Redis set assigned expenses cache error:", e.message);
      }
    }
    _assignedExpensesMemoryCache = assignedByClient;
    _assignedExpensesCachedAt = now;

    return res.status(200).json({ success: true, assignedByClient: filterAssignedForUser(assignedByClient) });
  } catch (err) {
    console.error("❌ get_assigned_expenses error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleMarkExpenseAssigned(req, res, sheets) {
  const { automationCommanderSheetId: aeAcId, clientName: aeClientName, appId: aeAppId } = req.body || {};
  const sb = getSupabaseAdmin();
  if ((!sb && !aeAcId) || !aeClientName || !aeAppId) {
    return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId, clientName, or appId" });
  }
  try {
    _assignedExpensesMemoryCache = null;
    _assignedExpensesCachedAt = 0;
    if (redisClient?.isOpen) {
      await Promise.all([
        redisClient.del(ASSIGNED_EXPENSES_REDIS_KEY).catch(() => { }),
        aeAcId ? redisClient.del(`pulse:assigned_expenses:${aeAcId}`).catch(() => { }) : Promise.resolve(),
      ]);
    }

    const clientClean = String(aeClientName).trim();
    const appIdClean = String(aeAppId).trim().replace(/^#/, "");
    if (!appIdClean) {
      return res.status(400).json({ success: false, error: "Missing valid appId" });
    }
    const nowMs = Date.now();
    const assignedAt = new Date(nowMs).toISOString();

    if (sb) {
      const state = await getOrSeedAssignedExpensesState_(sheets, aeAcId);
      const entries = filterActiveAssignedEntries_(state.entries || [], nowMs);
      const existingIdx = entries.findIndex(
        (e) =>
          matchesClientName(e.clientName, clientClean) &&
          String(e.appId || "").trim().replace(/^#/, "").toLowerCase() === appIdClean.toLowerCase()
      );
      if (existingIdx >= 0) {
        entries[existingIdx] = { clientName: clientClean, appId: appIdClean, assignedAt };
      } else {
        entries.push({ clientName: clientClean, appId: appIdClean, assignedAt });
      }
      await saveAssignedExpensesState_(sb, entries, state.seededAt);
    }

    const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
    if (!supaControlPlane && aeAcId && sheets) {
      await ensureAssignedExpensesTab_(sheets, aeAcId);
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: aeAcId, range: "AssignedExpenses!A:C", valueInputOption: "RAW",
        requestBody: { values: [[clientClean, appIdClean, assignedAt]] },
      }));
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ mark_expense_assigned error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handlePruneAssignedExpenses(req, res, sheets) {
  const { automationCommanderSheetId: aeAcId, clientName: aeClientName, validAppIds } = req.body || {};
  const sb = getSupabaseAdmin();
  if ((!sb && !aeAcId) || !aeClientName || !Array.isArray(validAppIds)) {
    return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId, clientName, or validAppIds" });
  }
  try {
    const clientClean = String(aeClientName).trim();
    const validSet = new Set(validAppIds.map((id) => String(id).trim().replace(/^#/, "").toLowerCase()).filter(Boolean));
    let removed = 0;

    if (sb) {
      const state = await getOrSeedAssignedExpensesState_(sheets, aeAcId);
      const entries = Array.isArray(state.entries) ? state.entries : [];
      const activeEntries = filterActiveAssignedEntries_(entries);
      const keptEntries = activeEntries.filter((e) => {
        if (!matchesClientName(e.clientName, clientClean)) return true;
        const normId = String(e.appId || "").trim().replace(/^#/, "").toLowerCase();
        return validSet.has(normId);
      });
      removed = entries.length - keptEntries.length;
      if (removed > 0) {
        await saveAssignedExpensesState_(sb, keptEntries, state.seededAt);
        _assignedExpensesMemoryCache = null;
        _assignedExpensesCachedAt = 0;
        if (redisClient?.isOpen) {
          await Promise.all([
            redisClient.del(ASSIGNED_EXPENSES_REDIS_KEY).catch(() => { }),
            aeAcId ? redisClient.del(`pulse:assigned_expenses:${aeAcId}`).catch(() => { }) : Promise.resolve(),
          ]);
        }
      }
    }

    const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
    if (!supaControlPlane && aeAcId && sheets) {
      await ensureAssignedExpensesTab_(sheets, aeAcId);
      const resp = await sheets.spreadsheets.values.get({ spreadsheetId: aeAcId, range: "AssignedExpenses!A2:C50000" });
      const rows = resp.data.values || [];
      const keptRows = rows.filter(r => !(r[0] === clientClean) || validSet.has(String(r[1] || "").trim().replace(/^#/, "").toLowerCase()));
      if (keptRows.length !== rows.length) {
        await sheets.spreadsheets.values.clear({ spreadsheetId: aeAcId, range: `AssignedExpenses!A2:C${rows.length + 1}` });
        if (keptRows.length > 0) {
          await sheets.spreadsheets.values.update({
            spreadsheetId: aeAcId, range: `AssignedExpenses!A2:C${1 + keptRows.length}`, valueInputOption: "RAW", requestBody: { values: keptRows },
          });
        }
      }
      if (!sb) removed = rows.length - keptRows.length;
    }

    return res.status(200).json({ success: true, removed });
  } catch (err) {
    console.error("❌ prune_assigned_expenses error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function removeAssignedExpensesFromState_({
  clientName = "",
  appIds = [],
  automationCommanderSheetId = "",
} = {}) {
  const clientClean = String(clientName || "").trim();
  const normRemoveSet = new Set(
    (Array.isArray(appIds) ? appIds : [appIds])
      .map((id) => String(id ?? "").trim().replace(/^#/, "").toLowerCase())
      .filter(Boolean)
  );
  if (!clientClean || normRemoveSet.size === 0) {
    return { removed: 0 };
  }

  _assignedExpensesMemoryCache = null;
  _assignedExpensesCachedAt = 0;
  if (redisClient?.isOpen) {
    await Promise.all([
      redisClient.del(ASSIGNED_EXPENSES_REDIS_KEY).catch(() => { }),
      automationCommanderSheetId
        ? redisClient.del(`pulse:assigned_expenses:${automationCommanderSheetId}`).catch(() => { })
        : Promise.resolve(),
    ]);
  }

  const sb = getSupabaseAdmin();
  if (!sb) {
    return { removed: 0 };
  }

  const state = await getOrSeedAssignedExpensesState_(null, automationCommanderSheetId);
  const rawEntries = Array.isArray(state.entries) ? state.entries : [];
  const activeEntries = filterActiveAssignedEntries_(rawEntries);
  const keptEntries = activeEntries.filter((e) => {
    if (!matchesClientName(e.clientName, clientClean)) return true;
    const normEntryId = String(e.appId ?? "").trim().replace(/^#/, "").toLowerCase();
    return !normRemoveSet.has(normEntryId);
  });
  const removed = rawEntries.length - keptEntries.length;
  if (removed > 0) {
    await saveAssignedExpensesState_(sb, keptEntries, state.seededAt);
  }
  return { removed };
}

export async function handleRemoveAssignedExpense(req, res, sheets) {
  const { automationCommanderSheetId: aeAcId, clientName: aeClientName, appId, appIds } = req.body || {};
  const rawCombined = [
    ...(Array.isArray(appIds) ? appIds : []),
    ...(appId !== undefined && appId !== null ? [appId] : []),
  ];
  const cleanIds = rawCombined
    .map((id) => String(id ?? "").trim().replace(/^#/, ""))
    .filter(Boolean);

  if (rawCombined.length > 100) {
    return res.status(400).json({ success: false, error: "Too many expense IDs in request (max 100)." });
  }
  const clientClean = String(aeClientName || "").trim();
  if (!clientClean || cleanIds.length === 0) {
    return res.status(400).json({ success: false, error: "Missing clientName or appId/appIds" });
  }

  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, clientClean)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
  }

  try {
    const { removed } = await removeAssignedExpensesFromState_({
      clientName: clientClean,
      appIds: cleanIds,
      automationCommanderSheetId: aeAcId,
    });
    return res.status(200).json({ success: true, removed });
  } catch (err) {
    console.error("remove_assigned_expense error:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser?.isAdmin ? err.message : "Failed to remove assigned expense.",
    });
  }
}

export async function handleGetOutgoingsInbox(req, res, sheets) {
  const { masterSheetId, clientSheetId, bypassCache, clientName } = req.body;
  const sheetId = masterSheetId || clientSheetId;
  if (!sheetId) return res.status(400).json({ success: false, error: "Missing masterSheetId or clientSheetId" });
  try {
    const sheetIdClean = extractSheetIdFromUrl(sheetId) || sheetId;

    const sessionUser = getSessionUser(req);
    if (sessionUser && !sessionUser.isAdmin) {
      const auth = await verifyUserAuthorizedForSheet(sessionUser, sheetIdClean, clientName, sheets);
      if (!auth.authorized) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client." });
      }
    }
    const cacheKey = `pulse:pma:outgoings_inbox:${sheetIdClean}`;

    if (!bypassCache) {
      const cached = await get2TierCache(cacheKey);
      if (cached && Array.isArray(cached.inbox) && cached.directCostsMode !== undefined) {
        return res.status(200).json({
          ...cached,
          inbox: cached.inbox.map((item) => ({
            ...item,
            date: item?.date ? toSheetDateFormat(item.date) : "",
            datePaid: item?.datePaid ? toSheetDateFormat(item.datePaid) : "",
          })),
        });
      }
    }

    const buildOutgoingsInboxFromRows = (rows, revFocus, rawDcMode, contractorsList, passThroughList) => {
      const directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
      const inbox = [];
      for (const row of rows) {
        if (!row || row.length === 0) continue;
        const rawFlag = String(row[40] || "").trim();
        if (rawFlag !== "1") continue;

        const date = row[0] !== undefined && row[0] !== null && String(row[0]).trim() !== "" ? toSheetDateFormat(row[0]) : "";
        const description = String(row[1] || "").trim();
        const amount = parseFloat(String(row[2] || "0").replace(/,/g, "")) || 0;
        const reference = String(row[3] || "").trim();
        const accountName = String(row[4] || "").trim();
        const status = String(row[5] || "").trim();
        const appId = String(row[6] || "").trim();
        const datePaid = row[7] !== undefined && row[7] !== null && String(row[7]).trim() !== "" ? toSheetDateFormat(row[7]) : "";
        const vatAmount = parseFloat(String(row[8] || "0").replace(/[£$€,]/g, "")) || 0;
        const vatYesNo = Math.abs(vatAmount) > 0.005 ? "Yes" : "No";
        const contactName = String(row[11] || "").trim();

        if (!appId) continue;
        const { flagType, expenseCategoryType } = classifyExpenseCategory(accountName, contractorsList, passThroughList, directCostsMode);
        inbox.push({ appId, amount, date, description, reference, accountName, status, datePaid, vatAmount, vatYesNo, contactName, expenseCategoryType, flagType });
      }
      return { success: true, inbox, directCostsMode };
    };

    // Fast Path: Supabase-native master compute / Phase 7A relational discrepancies
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const [tki, allLocks, dirDisc] = await Promise.all([
            loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
            readRelationalSequenceLocksForClient(sbCtx, { supabase }),
            loadRelationalDiscrepancies(sbCtx, { domain: "dir", side: "app_vs_pulse", onlyFlagged: true }),
          ]);

          if (allLocks.expense?.locked) {
            return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Expense automation is currently running - try again in a moment" });
          }

          if (tki) {
            const revFocus = String(tki.revenue_or_income_mode || "Revenue").trim();
            const rawDcMode = String(tki.direct_costs_mode || "Contractors").trim();
            const directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
            const contractorsList = (Array.isArray(tki.contractor_categories) ? tki.contractor_categories : []).map((v) => String(v || "").trim()).filter(Boolean);
            const passThroughList = (Array.isArray(tki.passthrough_categories) ? tki.passthrough_categories : []).map((v) => String(v || "").trim()).filter(Boolean);
            const inbox = [];
            for (const dRow of dirDisc?.rows || []) {
              if (!dRow?.discrepancy_flags?.missing) continue;
              const snap = dRow.app_snapshot || {};
              const appId = String(snap.txId || dRow.entity_key || "").trim();
              if (!appId) continue;
              const date = snap.recDate !== undefined && snap.recDate !== null && String(snap.recDate).trim() !== "" ? toSheetDateFormat(snap.recDate) : "";
              const description = String(snap.desc || "").trim();
              const amount = parseFloat(String(snap.net || "0").replace(/,/g, "")) || 0;
              const reference = String(snap.ref || "").trim();
              const accountName = String(snap.account || "").trim();
              const status = String(snap.status || "").trim();
              const datePaid = snap.paidDate !== undefined && snap.paidDate !== null && String(snap.paidDate).trim() !== "" ? toSheetDateFormat(snap.paidDate) : "";
              const vatAmount = parseFloat(String(snap.vat || "0").replace(/[£$€,]/g, "")) || 0;
              const vatYesNo = Math.abs(vatAmount) > 0.005 ? "Yes" : "No";
              const contactName = String(snap.contactName || "").trim();
              const { flagType, expenseCategoryType } = classifyExpenseCategory(accountName, contractorsList, passThroughList, directCostsMode);
              inbox.push({ appId, amount, date, description, reference, accountName, status, datePaid, vatAmount, vatYesNo, contactName, expenseCategoryType, flagType });
            }
            const payload = { success: true, inbox, directCostsMode };
            await set2TierCache(cacheKey, payload, 60);
            return res.status(200).json(payload);
          }
        }
      } catch (relOutgoingsErr) {
        console.warn(`handleGetOutgoingsInbox Phase7A fast-path fallback (${sbCtx.clientName}):`, relOutgoingsErr?.message);
      }
    }
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.masterComputeMode === "native") {
      try {
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const { loadPersistedOrEvaluateMasterComparisonTab } = await import("./nativeMasterComparisonService.js");
          const [tki, allLocks, dirCompGrid] = await Promise.all([
            loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
            readRelationalSequenceLocksForClient(sbCtx, { supabase }),
            loadPersistedOrEvaluateMasterComparisonTab(sbCtx, "DirComp"),
          ]);

          if (allLocks.expense?.locked) {
            return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Expense automation is currently running - try again in a moment" });
          }

          if (Array.isArray(dirCompGrid) && dirCompGrid.length > 0 && tki) {
            const revFocus = String(tki.revenue_or_income_mode || "Revenue").trim();
            const rawDcMode = String(tki.direct_costs_mode || "Contractors").trim();
            const contractorsList = (Array.isArray(tki.contractor_categories) ? tki.contractor_categories : []).map((v) => String(v || "").trim()).filter(Boolean);
            const passThroughList = (Array.isArray(tki.passthrough_categories) ? tki.passthrough_categories : []).map((v) => String(v || "").trim()).filter(Boolean);
            const payload = buildOutgoingsInboxFromRows(dirCompGrid.slice(5, 1000), revFocus, rawDcMode, contractorsList, passThroughList);
            await set2TierCache(cacheKey, payload, 60);
            return res.status(200).json(payload);
          }
        }
      } catch (nativeOutgoingsErr) {
        console.warn(`handleGetOutgoingsInbox native fast-path fallback (${sbCtx.clientName}):`, nativeOutgoingsErr?.message);
      }
    }

    const allLocks = await checkAllGASLocks(sheets, sheetIdClean);
    const expLock = allLocks.expense;
    if (expLock.locked) {
      return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Expense automation is currently running - try again in a moment" });
    }

    await setMasterSwitch(sheets, sheetIdClean, "DirComp", true);
    const dataResp = await sheets.spreadsheets.values.batchGet({
      spreadsheetId: sheetIdClean,
      ranges: ["DirComp!A6:AV1000", "KeyInfo!B15", "KeyInfo!D8", "KeyInfo!AT4:AT22", "KeyInfo!AT24:AT40"],
    });
    await setMasterSwitch(sheets, sheetIdClean, "DirComp", false);

    const valRanges = dataResp.data.valueRanges || [];
    const rows = valRanges[0]?.values || [];
    const revFocus = String(valRanges[1]?.values?.[0]?.[0] || "Revenue").trim();
    const rawDcMode = String(valRanges[2]?.values?.[0]?.[0] || "Contractors").trim();
    const contractorsList = (valRanges[3]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean);
    const passThroughList = (valRanges[4]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean);

    const payload = buildOutgoingsInboxFromRows(rows, revFocus, rawDcMode, contractorsList, passThroughList);
    await set2TierCache(cacheKey, payload, 60);
    return res.status(200).json(payload);
  } catch (err) {
    try { await setMasterSwitch(sheets, extractSheetIdFromUrl(req.body.masterSheetId || req.body.clientSheetId) || req.body.masterSheetId || req.body.clientSheetId, "DirComp", false); } catch (e) { }
    console.error("❌ get_outgoings_inbox error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetInvoicesInbox(req, res, sheets) {
  const { masterSheetId, clientSheetId, bypassCache, clientName } = req.body;
  const sheetId = masterSheetId || clientSheetId;
  if (!sheetId) return res.status(400).json({ success: false, error: "Missing masterSheetId or clientSheetId" });
  try {
    const sheetIdClean = extractSheetIdFromUrl(sheetId) || sheetId;

    const sessionUser = getSessionUser(req);
    if (sessionUser && !sessionUser.isAdmin) {
      const auth = await verifyUserAuthorizedForSheet(sessionUser, sheetIdClean, clientName, sheets);
      if (!auth.authorized) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client." });
      }
    }
    const cacheKey = `pulse:pma:invoices_inbox:${sheetIdClean}`;

    if (!bypassCache) {
      const cached = await get2TierCache(cacheKey);
      const hasEpochDateArtifact = Array.isArray(cached?.inbox) && cached.inbox.some(
        (item) => item?.sentDate === "1-Jan-70" || item?.dueDate === "1-Jan-70" || item?.fullyPaidOn === "1-Jan-70"
      );
      if (cached && Array.isArray(cached.inbox) && !hasEpochDateArtifact) {
        return res.status(200).json(cached);
      }
    }

    const fmtDate = (val) => {
      if (val === undefined || val === null || val === "" || val === 0 || val === "0") return "";
      const s = String(val).trim();
      if (!s || s === "0") return "";
      return toSheetDateFormat(val);
    };

    const buildInboxEntry = (row, metaLookup) => {
      const isMissing = String(row[18] || "").trim() === "1";
      if (!isMissing) return null;
      const invoiceNo = String(row[5] || "").trim();
      if (!invoiceNo) return null;

      const client = String(row[0] || "").trim();
      const job = String(row[1] || "").trim();
      const invoiceAmt = parseFloat(String(row[2] || "0").replace(/,/g, "")) || 0;
      const totalExclVAT = parseFloat(String(row[3] || "0").replace(/,/g, "")) || 0;
      const vatIncluded = parseFloat(String(row[4] || "0").replace(/,/g, "")) || 0;
      const sentDate = fmtDate(row[6]);
      const dueDate = fmtDate(row[7]);
      const fullyPaidOn = fmtDate(row[8]);
      const status = String(row[9] || "").trim();
      const currency = String(row[10] || "").trim() || "GBP";
      const meta = metaLookup(invoiceNo);
      const isCreditNote = Boolean(
        meta?.isCreditNote ||
        invoiceAmt < -0.005 ||
        totalExclVAT < -0.005 ||
        /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(invoiceNo)
      );

      return {
        invoiceNo, client, job, currency, sentDate, dueDate, fullyPaidOn, status,
        amount: totalExclVAT !== 0 ? totalExclVAT : invoiceAmt,
        grossAmount: invoiceAmt, vatAmount: vatIncluded,
        isMissing,
        isCreditNote,
        invoiceType: meta?.invoiceType || (isCreditNote ? "ACCRECCREDIT" : "ACCREC"),
        allocatedInvoiceNumbers: Array.isArray(meta?.allocatedInvoiceNumbers) ? meta.allocatedInvoiceNumbers : [],
        hasCashRefund: Boolean(meta?.hasCashRefund),
        remainingCredit: Number(meta?.remainingCredit) || 0,
        detectedRechargedAmount: meta?.rechargedAmountGbp || 0,
        lineItems: meta?.lineItems || [],
      };
    };

    // Fast Path: Supabase-native master compute / Phase 7A relational discrepancies
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const [cfgData, allLocks, invDisc, ignoredInvRows, tkiRel] = await Promise.all([
            loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null),
            readRelationalSequenceLocksForClient(sbCtx, { supabase }),
            loadRelationalDiscrepancies(sbCtx, { domain: "inv", side: "app_vs_pulse", onlyFlagged: true }),
            loadIgnoredAccountingItemsForClient(sbCtx.clientId, { itemType: "invoice", supabase }).catch(() => []),
            loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
          ]);

          if (allLocks.invoice?.locked) {
            return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Invoice automation is currently running - try again in a moment" });
          }

          const missingDiscrepancyRows = (invDisc?.rows || []).filter((d) => d?.discrepancy_flags?.missing);
          const candidateInvNos = new Set();
          for (const dRow of missingDiscrepancyRows) {
            const rawNo = String(dRow?.app_snapshot?.invNo || dRow?.entity_key || "").trim();
            if (!rawNo) continue;
            candidateInvNos.add(rawNo);
            candidateInvNos.add(rawNo.replace(/^#/, ""));
            if (!rawNo.startsWith("#")) candidateInvNos.add(`#${rawNo}`);
          }
          let dbInvRes = { data: [], error: null };
          if (candidateInvNos.size > 0) {
            const rows = [];
            const candArr = [...candidateInvNos];
            for (let i = 0; i < candArr.length; i += 200) {
              const { data, error } = await supabase
                .from("accounting_invoices")
                .select("invoice_number, invoice_type, currency_code, currency_rate, recharged_amount, line_items, raw_row")
                .eq("client_id", sbCtx.clientId)
                .eq("record_kind", "invoice")
                .in("invoice_number", candArr.slice(i, i + 200));
              if (error) {
                dbInvRes = { data: rows, error };
                break;
              }
              if (Array.isArray(data) && data.length > 0) rows.push(...data);
            }
            if (!dbInvRes.error) dbInvRes.data = rows;
          }

          if (!dbInvRes?.error) {
            const dbInvRows = dbInvRes.data || [];
            const invFormatRule = String(cfgData?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
            const ignoredInvLookup = buildIgnoredItemsLookup(ignoredInvRows || [], "invoice", invFormatRule);
            const exactInvMap = new Map();
            for (const dbRow of dbInvRows) {
              const rawNo = String(dbRow?.invoice_number ?? "").replace(/^'/, "").trim().toLowerCase();
              if (!rawNo) continue;
              if (!exactInvMap.has(rawNo)) exactInvMap.set(rawNo, dbRow);
              const noHash = rawNo.replace(/^#/, "");
              if (noHash && !exactInvMap.has(noHash)) exactInvMap.set(noHash, dbRow);
            }
            const lookupNativeMeta = (invoiceNo) => {
              const clean = String(invoiceNo || "").trim().toLowerCase().replace(/^#/, "");
              const matched = exactInvMap.get(clean) || matchInvoiceRowByNumberAndRule(dbInvRows, invFormatRule, invoiceNo);
              if (!matched) return null;
              const detail = normalizeAccountingInvoiceDbRow(matched, { accountingTool: tkiRel?.accounting_tool || "", baseCurrency: tkiRel?.primary_currency || "GBP" });
              return detail
                ? {
                  rechargedAmountGbp: detail.rechargedAmountGbp || 0,
                  lineItems: detail.lineItems || [],
                  isCreditNote: Boolean(detail.isCreditNote),
                  invoiceType: detail.type || "ACCREC",
                  allocatedInvoiceNumbers: detail.allocatedInvoiceNumbers || [],
                  hasCashRefund: Boolean(detail.hasCashRefund),
                  remainingCredit: Number(detail.remainingCredit) || 0,
                }
                : null;
            };

            const inbox = [];
            for (const dRow of invDisc?.rows || []) {
              if (!dRow?.discrepancy_flags?.missing) continue;
              const snap = dRow.app_snapshot || {};
              const invoiceNo = String(snap.invNo || dRow.entity_key || "").trim();
              if (!invoiceNo) continue;
              if (findIgnoredAccountingItemMatch(ignoredInvLookup, { id: dRow.accounting_id, invoiceNo }, invFormatRule)) {
                continue;
              }
              const client = String(snap.client || "").trim();
              const job = String(snap.job || "").trim();
              const invoiceAmt = parseFloat(String(snap.gross || "0").replace(/,/g, "")) || 0;
              const totalExclVAT = parseFloat(String(snap.net || "0").replace(/,/g, "")) || 0;
              const vatIncluded = parseFloat(String(snap.vat || "0").replace(/,/g, "")) || 0;
              const sentDate = fmtDate(snap.sentDate);
              const dueDate = fmtDate(snap.dueDate);
              const fullyPaidOn = fmtDate(snap.paidDate);
              const status = String(snap.status || "").trim();
              const currency = String(snap.type || "").trim() || "GBP";
              const meta = lookupNativeMeta(invoiceNo);
              const netAmt = totalExclVAT !== 0 ? totalExclVAT : invoiceAmt;
              const isCreditNote = Boolean(
                meta?.isCreditNote ||
                netAmt < -0.005 ||
                /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(invoiceNo)
              );
              inbox.push({
                invoiceNo, client, job, currency, sentDate, dueDate, fullyPaidOn, status,
                amount: netAmt,
                grossAmount: invoiceAmt, vatAmount: vatIncluded,
                isMissing: true,
                isCreditNote,
                invoiceType: meta?.invoiceType || (isCreditNote ? "ACCRECCREDIT" : "ACCREC"),
                allocatedInvoiceNumbers: Array.isArray(meta?.allocatedInvoiceNumbers) ? meta.allocatedInvoiceNumbers : [],
                hasCashRefund: Boolean(meta?.hasCashRefund),
                remainingCredit: Number(meta?.remainingCredit) || 0,
                detectedRechargedAmount: meta?.rechargedAmountGbp || 0,
                lineItems: meta?.lineItems || [],
              });
            }
            const payload = { success: true, inbox };
            await set2TierCache(cacheKey, payload, 60);
            return res.status(200).json(payload);
          }
        }
      } catch (relInboxErr) {
        console.warn(`handleGetInvoicesInbox Phase7A fast-path fallback (${sbCtx.clientName}):`, relInboxErr?.message);
      }
    }
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.masterComputeMode === "native") {
      try {
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const { loadPersistedOrEvaluateMasterComparisonTab } = await import("./nativeMasterComparisonService.js");
          const [cfgData2, allLocks, invCompGrid, ignoredInvRows2, tkiNat] = await Promise.all([
            loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null),
            readRelationalSequenceLocksForClient(sbCtx, { supabase }),
            loadPersistedOrEvaluateMasterComparisonTab(sbCtx, "InvComp"),
            loadIgnoredAccountingItemsForClient(sbCtx.clientId, { itemType: "invoice", supabase }).catch(() => []),
            loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
          ]);

          if (allLocks.invoice?.locked) {
            return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Invoice automation is currently running - try again in a moment" });
          }

          if (Array.isArray(invCompGrid) && invCompGrid.length > 0) {
            const nativeRows = invCompGrid.slice(5, 1000);
            const candidateInvNos = new Set();
            for (const row of nativeRows) {
              if (!row || row.length === 0) continue;
              if (String(row[18] || "").trim() !== "1") continue;
              const rawNo = String(row[5] || "").trim();
              if (!rawNo) continue;
              candidateInvNos.add(rawNo);
              candidateInvNos.add(rawNo.replace(/^#/, ""));
              if (!rawNo.startsWith("#")) candidateInvNos.add(`#${rawNo}`);
            }

            let dbInvRes = { data: [], error: null };
            if (candidateInvNos.size > 0) {
              const rows = [];
              const candArr = [...candidateInvNos];
              for (let i = 0; i < candArr.length; i += 200) {
                const { data, error } = await supabase
                  .from("accounting_invoices")
                  .select("invoice_number, invoice_type, currency_code, currency_rate, recharged_amount, line_items, raw_row")
                  .eq("client_id", sbCtx.clientId)
                  .eq("record_kind", "invoice")
                  .in("invoice_number", candArr.slice(i, i + 200));
                if (error) {
                  dbInvRes = { data: rows, error };
                  break;
                }
                if (Array.isArray(data) && data.length > 0) rows.push(...data);
              }
              if (!dbInvRes.error) dbInvRes.data = rows;
            }

            if (!dbInvRes?.error) {
              const dbInvRows = dbInvRes.data || [];
              const invFormatRule = String(cfgData2?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
              const ignoredInvLookup2 = buildIgnoredItemsLookup(ignoredInvRows2 || [], "invoice", invFormatRule);
              const exactInvMap = new Map();
              for (const dbRow of dbInvRows) {
                const rawNo = String(dbRow?.invoice_number ?? "").replace(/^'/, "").trim().toLowerCase();
                if (!rawNo) continue;
                if (!exactInvMap.has(rawNo)) exactInvMap.set(rawNo, dbRow);
                const noHash = rawNo.replace(/^#/, "");
                if (noHash && !exactInvMap.has(noHash)) exactInvMap.set(noHash, dbRow);
              }

              const lookupNativeMeta = (invoiceNo) => {
                const clean = String(invoiceNo || "").trim().toLowerCase().replace(/^#/, "");
                const matched = exactInvMap.get(clean) || matchInvoiceRowByNumberAndRule(dbInvRows, invFormatRule, invoiceNo);
                if (!matched) return null;
                const detail = normalizeAccountingInvoiceDbRow(matched, { accountingTool: tkiNat?.accounting_tool || "", baseCurrency: tkiNat?.primary_currency || "GBP" });
                return detail
                  ? {
                    rechargedAmountGbp: detail.rechargedAmountGbp || 0,
                    lineItems: detail.lineItems || [],
                    isCreditNote: Boolean(detail.isCreditNote),
                    invoiceType: detail.type || "ACCREC",
                    allocatedInvoiceNumbers: detail.allocatedInvoiceNumbers || [],
                    hasCashRefund: Boolean(detail.hasCashRefund),
                    remainingCredit: Number(detail.remainingCredit) || 0,
                  }
                  : null;
              };

              const inbox = [];
              for (const row of nativeRows) {
                if (!row || row.length === 0) continue;
                const entry = buildInboxEntry(row, lookupNativeMeta);
                if (entry && !findIgnoredAccountingItemMatch(ignoredInvLookup2, entry, invFormatRule)) {
                  inbox.push(entry);
                }
              }

              const payload = { success: true, inbox };
              await set2TierCache(cacheKey, payload, 60);
              return res.status(200).json(payload);
            }
          }
        }
      } catch (nativeInboxErr) {
        console.warn(`handleGetInvoicesInbox native fast-path fallback (${sbCtx.clientName}):`, nativeInboxErr?.message);
      }
    }

    const allLocks = await checkAllGASLocks(sheets, sheetIdClean);
    const invLock = allLocks.invoice;
    if (invLock.locked) {
      return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Invoice automation is currently running - try again in a moment" });
    }

    await setMasterSwitch(sheets, sheetIdClean, "InvComp", true);
    let dataResp;
    let invFromAppRows = [];
    let invFormatRule = "";
    try {
      const batchResp = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetIdClean,
        ranges: ["InvComp!A6:Y1000", "InvFromApp!A1:S5000", "InvAppList!F1"],
      });
      const vRanges = batchResp.data.valueRanges || [];
      dataResp = { data: { values: vRanges[0]?.values || [] } };
      invFromAppRows = vRanges[1]?.values || [];
      invFormatRule = String(vRanges[2]?.values?.[0]?.[0] || "").trim();
    } catch (_) {
      dataResp = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "InvComp!A6:Y1000",
      });
    }
    await setMasterSwitch(sheets, sheetIdClean, "InvComp", false);

    const invMetaIndex = buildInvFromAppMetaMap(invFromAppRows, invFormatRule);
    const rows = dataResp.data.values || [];
    const inbox = [];
    for (const row of rows) {
      if (!row || row.length === 0) continue;
      const entry = buildInboxEntry(row, (invNo) => lookupInvFromAppMeta(invMetaIndex, invNo));
      if (entry) inbox.push(entry);
    }

    const payload = { success: true, inbox };
    await set2TierCache(cacheKey, payload, 60);
    return res.status(200).json(payload);
  } catch (err) {
    try { await setMasterSwitch(sheets, extractSheetIdFromUrl(req.body.masterSheetId || req.body.clientSheetId) || req.body.masterSheetId || req.body.clientSheetId, "InvComp", false); } catch (e) { }
    console.error("❌ get_invoices_inbox error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * @param {object} params
 * @param {any} params.sheets
 * @param {string} [params.masterSheetId]
 * @param {string} [params.clientSheetId]
 * @param {string} [params.clientName]
 * @param {string} [params.invoiceNo]
 * @param {string} [params.invoiceUuid]
 * @param {string} [params.accountingInvoiceId]
 * @param {boolean | string} [params.bypassCache]
 */
export async function fetchInvoiceDetailsForClient({
  sheets,
  masterSheetId = "",
  clientSheetId = "",
  clientName = "",
  invoiceNo = "",
  invoiceUuid = "",
  accountingInvoiceId = "",
  bypassCache = false,
}) {
  let cleanInvNo = String(invoiceNo || "").replace(/^#/, "").trim();
  const cleanInvUuid = String(invoiceUuid || "").trim();
  const cleanAcctInvId = String(accountingInvoiceId || "").trim();
  if ((!cleanInvNo && !cleanInvUuid && !cleanAcctInvId) || cleanInvNo.length > 120 || cleanInvUuid.length > 80 || cleanAcctInvId.length > 80) {
    return { success: false, status: 400, error: "Invalid or missing invoice number." };
  }

  let masterIdClean = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
  const clientIdClean = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";

  let sbCtx = null;
  try {
    sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: masterIdClean || clientIdClean,
      clientName: String(clientName || "").trim(),
    });
    if (!masterIdClean && sbCtx?.masterSheetId) {
      masterIdClean = unwrapSheetId(extractSheetIdFromUrl(sbCtx.masterSheetId) || sbCtx.masterSheetId);
    }
  } catch (_) { }

  const cacheTargetId = masterIdClean || sbCtx?.clientId || clientIdClean;
  const cacheIdentity = cleanAcctInvId
    ? `acct:${cleanAcctInvId}`
    : cleanInvUuid
      ? `uuid:${cleanInvUuid}`
      : cleanInvNo.toLowerCase();
  const cacheKey = cacheTargetId ? `pulse:pma:invoice_detail:${cacheTargetId}:${cacheIdentity}` : "";
  if (cacheKey && !bypassCache && bypassCache !== "true") {
    const cached = await get2TierCache(cacheKey);
    if (cached && cached.success) {
      return cached;
    }
  }

  // Fast Path: UUID-first and relational accounting_invoices lookup
  if (sbCtx?.clientId && (sbCtx.masterReadMode === "relational" || sbCtx.stage1ReadMode === "pure_entity" || cleanInvUuid || cleanAcctInvId)) {
    try {
      const supabase = getSupabaseAdmin();
      if (supabase) {
        const selectCols =
          "external_id, invoice_number, contact_name, reference, description, invoice_type, issue_date, due_date, fully_paid_date, sent_to_contact, status, sub_total, tax_total, total, amount_paid, amount_due, currency_code, currency_rate, recharged_amount, line_items";

        let targetAcctId = cleanAcctInvId;
        if (!targetAcctId && cleanInvUuid) {
          const { data: jiRec } = await supabase
            .from("pulse_job_invoices")
            .select("id, invoice_ref, accounting_invoice_id")
            .eq("client_id", sbCtx.clientId)
            .eq("id", cleanInvUuid)
            .maybeSingle();
          if (jiRec?.accounting_invoice_id) targetAcctId = jiRec.accounting_invoice_id;
          if (!cleanInvNo && jiRec?.invoice_ref) cleanInvNo = String(jiRec.invoice_ref).replace(/^#/, "").trim();
        }

        let matchedRow = null;
        let queryOk = true;
        if (targetAcctId) {
          const { data: byAcctId, error: byAcctErr } = await supabase
            .from("accounting_invoices")
            .select(selectCols)
            .eq("client_id", sbCtx.clientId)
            .eq("id", targetAcctId)
            .maybeSingle();
          if (byAcctErr) queryOk = false;
          else if (byAcctId) matchedRow = byAcctId;
        }

        if (!matchedRow && cleanInvNo) {
          const { data: exactRows, error: exactErr } = await supabase
            .from("accounting_invoices")
            .select(selectCols)
            .eq("client_id", sbCtx.clientId)
            .eq("record_kind", "invoice")
            .ilike("invoice_number", escapeIlikeExact(cleanInvNo))
            .limit(5);
          if (exactErr) {
            queryOk = false;
          } else {
            matchedRow = Array.isArray(exactRows) && exactRows.length > 0 ? exactRows[0] : null;
            if (!matchedRow) {
              const cleanNoZeros = cleanInvNo.replace(/^0+(?=\d)/, "") || cleanInvNo;
              const [suffixRes, cfgData] = await Promise.all([
                supabase
                  .from("accounting_invoices")
                  .select(selectCols)
                  .eq("client_id", sbCtx.clientId)
                  .eq("record_kind", "invoice")
                  .ilike("invoice_number", `%${escapeIlikeExact(cleanNoZeros)}`)
                  .limit(25),
                loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null),
              ]);
              if (!suffixRes.error && Array.isArray(suffixRes.data) && suffixRes.data.length > 0) {
                const invFormatRule = String(cfgData?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
                matchedRow = matchInvoiceRowByNumberAndRule(suffixRes.data, invFormatRule, cleanInvNo);
              }
            }
          }
        }

        if (matchedRow) {
          const tkiDet = await loadTenantKeyInfo(sbCtx.clientId).catch(() => null);
          const detail = normalizeAccountingInvoiceDbRow(matchedRow, { accountingTool: tkiDet?.accounting_tool || "", baseCurrency: tkiDet?.primary_currency || "GBP" });
          const payload = {
            success: true,
            foundInAccounting: Boolean(detail),
            detail: detail || null,
          };
          if (cacheKey) await set2TierCache(cacheKey, payload, 60);
          return payload;
        }

        if (queryOk && (sbCtx.stage1ReadMode === "pure_entity" || sbCtx.gridStorageRetired)) {
          const emptyPayload = { success: true, foundInAccounting: false, detail: null };
          if (cacheKey) await set2TierCache(cacheKey, emptyPayload, 60);
          return emptyPayload;
        }

        if (queryOk) {
          const { count } = await supabase
            .from("accounting_invoices")
            .select("id", { count: "exact", head: true })
            .eq("client_id", sbCtx.clientId)
            .eq("record_kind", "invoice");
          if ((count || 0) > 0) {
            const emptyPayload = { success: true, foundInAccounting: false, detail: null };
            if (cacheKey) await set2TierCache(cacheKey, emptyPayload, 60);
            return emptyPayload;
          }
        }
      }
    } catch (relErr) {
      console.warn(`[invoice-details] Direct relational query fallback for ${clientName || sbCtx.clientName}:`, relErr?.message);
    }
  }

  if (sbCtx?.stage1ReadMode === "pure_entity" || sbCtx?.gridStorageRetired || !cleanInvNo) {
    return { success: true, foundInAccounting: false, detail: null };
  }

  if (!masterIdClean && clientName && sheets) {
    try {
      const byName = await resolveMasterSheetIdByClientName(sheets, clientName);
      if (byName) {
        masterIdClean = unwrapSheetId(extractSheetIdFromUrl(byName) || byName);
      }
    } catch (_) { }
  }

  if (!masterIdClean && clientIdClean && sheets) {
    try {
      const byClientSheet = await resolveMasterSheetIdForClient_(sheets, clientIdClean, clientName);
      if (byClientSheet) {
        masterIdClean = unwrapSheetId(extractSheetIdFromUrl(byClientSheet) || byClientSheet);
      }
    } catch (_) { }
  }

  if (!masterIdClean) {
    return { success: true, foundInAccounting: false, detail: null };
  }

  const finalCacheKey = `pulse:pma:invoice_detail:${masterIdClean}:${cleanInvNo.toLowerCase()}`;
  if (finalCacheKey !== cacheKey && !bypassCache && bypassCache !== "true") {
    const cached = await get2TierCache(finalCacheKey);
    if (cached && cached.success) {
      return cached;
    }
  }

  // Sheets / Grid fallback: read InvFromApp!A1:S5000 only first (skipping InvAppList evaluation unless needed)
  const singleResp = await sheets.spreadsheets.values.get({
    spreadsheetId: masterIdClean,
    range: "InvFromApp!A1:S5000",
  });
  const invFromAppRows = singleResp.data?.values || [];
  let detail = findInvoiceDetailInInvFromApp(invFromAppRows, "", cleanInvNo);

  if (!detail && invFromAppRows.length > 1) {
    try {
      const ruleResp = await sheets.spreadsheets.values.get({
        spreadsheetId: masterIdClean,
        range: "InvAppList!F1",
      });
      const invFormatRule = String(ruleResp.data?.values?.[0]?.[0] || "").trim();
      if (invFormatRule) {
        detail = findInvoiceDetailInInvFromApp(invFromAppRows, invFormatRule, cleanInvNo);
      }
    } catch (_) { }
  }

  const payload = {
    success: true,
    foundInAccounting: Boolean(detail),
    detail: detail || null,
  };
  await set2TierCache(finalCacheKey, payload, 60);
  return payload;
}

export async function handleGetInvoiceDetails(req, res, sheets) {
  const input = { ...(req.query || {}), ...(req.body || {}) };
  const { masterSheetId, clientSheetId, clientName, invoiceNo, invoiceUuid = "", accountingInvoiceId = "", bypassCache } = input;
  const cleanInvNo = String(invoiceNo || "").replace(/^#/, "").trim();
  const cleanInvUuid = String(invoiceUuid || "").trim();
  const cleanAcctInvId = String(accountingInvoiceId || "").trim();
  if ((!cleanInvNo && !cleanInvUuid && !cleanAcctInvId) || cleanInvNo.length > 120 || cleanInvUuid.length > 80 || cleanAcctInvId.length > 80) {
    return res.status(400).json({ success: false, error: "Invalid or missing invoice number." });
  }
  const masterIdClean = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
  const clientIdClean = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
  if (!masterIdClean && !clientIdClean && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing client or workspace identifier." });
  }

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  try {
    const auth = await assertSetupClientSheetBinding(sessionUser, {
      clientName: clientName || "",
      masterSheetId: masterIdClean,
      clientSheetId: clientIdClean,
      sheets,
    });
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: sessionUser.isAdmin ? (auth.error || "Forbidden") : sanitizeSpreadsheetTerms(auth.error || "Access denied to this client."),
      });
    }

    const payload = await fetchInvoiceDetailsForClient({
      sheets,
      masterSheetId: masterIdClean,
      clientSheetId: clientIdClean,
      clientName: auth.clientName || clientName || "",
      invoiceNo: cleanInvNo,
      invoiceUuid: cleanInvUuid,
      accountingInvoiceId: cleanAcctInvId,
      bypassCache: Boolean(bypassCache && bypassCache !== "false"),
    });
    if (!payload.success) {
      return res.status(payload.status || 400).json({ success: false, error: payload.error });
    }
    return res.status(200).json(payload);
  } catch (err) {
    console.error("❌ get_invoice_details error:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser?.isAdmin ? (err.message || "Failed to load invoice details.") : sanitizeSpreadsheetTerms(err.message || "Failed to load invoice details."),
    });
  }
}

export function parseOutgoingsMonthHeaders_(headerCells) {
  const SHEET_EPOCH = new Date(1899, 11, 30);
  const MONTH_NAMES_SHORT = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const months = [];
  for (let i = 6; i < (headerCells || []).length; i++) {
    const cell = headerCells[i];
    if (!cell) continue;
    const fv = String(cell.formattedValue ?? cell.effectiveValue?.stringValue ?? "").trim();
    const ev = cell.effectiveValue;
    if (fv.toLowerCase().includes("total") || fv.toLowerCase().includes("fy")) continue;

    let dateObj = null;
    if (ev?.numberValue) {
      const d = new Date(SHEET_EPOCH.getTime() + ev.numberValue * 86400000);
      if (!isNaN(d.getTime()) && d.getFullYear() > 2020) dateObj = d;
    }
    if (!dateObj && fv && /^\d{5}(?:\.\d+)?$/.test(fv)) {
      const d = new Date(SHEET_EPOCH.getTime() + Number(fv) * 86400000);
      if (!isNaN(d.getTime()) && d.getFullYear() > 2020) dateObj = d;
    }
    if (!dateObj && fv) {
      const isoMatch = fv.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/);
      if (isoMatch) {
        const yr = parseInt(isoMatch[1], 10);
        const mo = parseInt(isoMatch[2], 10);
        if (yr > 2020 && mo >= 1 && mo <= 12) dateObj = new Date(yr, mo - 1, 1);
      }
    }
    if (!dateObj && fv) {
      const myMatch = fv.match(/^([A-Za-z]{3,9})[\s\-']+(\d{2,4})$/);
      if (myMatch) {
        const mIdx = MONTH_NAMES_SHORT.indexOf(myMatch[1].slice(0, 3).toLowerCase());
        let yr = parseInt(myMatch[2], 10);
        if (yr < 100) yr += 2000;
        if (mIdx >= 0 && yr > 2020) dateObj = new Date(yr, mIdx, 1);
      }
    }
    if (!dateObj && fv) {
      const d = new Date(fv);
      if (!isNaN(d.getTime()) && d.getFullYear() > 2020) dateObj = d;
    }
    if (dateObj) {
      const label = dateObj.toLocaleString("en-GB", { month: "short", year: "2-digit" });
      const isoMonth = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}`;
      months.push({ colIndex: i, colLetter: colIndexToLetter(i + 1), label, isoMonth, dateObj: dateObj.toISOString() });
    }
  }
  return months;
}

export function parseOutgoingsNoteParts_(note) {
  if (!note) return { topNote: "", blocks: [] };
  const firstIdxMatch = String(note).match(/\{App ID:/i);
  const firstBlockIdx = firstIdxMatch ? firstIdxMatch.index : -1;
  let topNote = "";
  let blockText = "";
  if (firstBlockIdx !== -1) {
    topNote = note.substring(0, firstBlockIdx).trim();
    blockText = note.substring(firstBlockIdx);
  } else if (note.includes("{") && note.includes("}")) {
    blockText = note;
  } else {
    topNote = note.trim();
  }

  const blocks = [];
  const trailingNotes = [];
  const rawBlocks = blockText.split(/(?=\{App ID:)/i).map((s) => s.trim()).filter(Boolean);
  for (const raw of rawBlocks) {
    if (!/\{App ID:/i.test(raw)) continue;
    const lastBrace = raw.lastIndexOf("}");
    const blockOnly = lastBrace !== -1 ? raw.slice(0, lastBrace + 1) : raw;
    const trailing = lastBrace !== -1 ? raw.slice(lastBrace + 1).trim() : "";
    if (trailing) trailingNotes.push(trailing);

    const getTag = (key) => {
      const m = blockOnly.match(new RegExp(`\\{${key}:\\s*([^}]*)\\}`, "i"));
      return m ? m[1].trim() : "";
    };
    const appId = getTag("App ID");
    const amtStr = getTag("Amt");
    const amount = parseFloat(amtStr.replace(/[£$€,\s]/g, "")) || 0;
    const status = getTag("Status");
    const recDate = getTag("Rec date");
    const payDate = getTag("Pay date");
    const description = getTag("Description");
    if (appId) {
      blocks.push({ appId, amount, status, recDate, payDate, description });
    }
  }
  const combinedTopNote = [topNote, ...trailingNotes].filter(Boolean).join("\n\n");
  return { topNote: combinedTopNote, blocks };
}

const PENDING_JOB_FIELDS_TTL_SECS = 120;

const JOB_FIELD_COL_MAP = {
  0: "client",
  1: "jobName",
  2: "projectCode",
  3: "dateConf",
  4: "leadSrc",
  17: "rechargedExpenses",
  30: "unevenSplit",
  32: "revenue",
  33: "directCosts",
  34: "vat",
  35: "projectRetainer",
  36: "prodLine",
  37: "startDate",
  38: "endDate",
  39: "likelihood",
};

const JOB_COSTING_COL_MAP = { 5: "startDate", 6: "endDate", 8: "revenue", 10: "directCosts" };

const INV_SLOT_KEYS = ["amount", "ref", "sentDate", "daysToPay", "status", "ofWhichRechgd", "costMonth"];

const EXP_SLOT_KEYS = ["description", "amount", "vat", "date", "daysToPay", "status", "transactionId"];

function parseBatchDataToCellEntries_(batchData = [], batchId = "") {
  const entries = [];
  const expiresAt = Date.now() + PENDING_JOB_FIELDS_TTL_SECS * 1000;
  for (const item of batchData) {
    if (!item?.range || !Array.isArray(item.values)) continue;
    const bangIdx = item.range.indexOf("!");
    if (bangIdx === -1) continue;
    const tabName = item.range.slice(0, bangIdx).replace(/^'+|'+$/g, "").trim();
    const startPart = item.range.slice(bangIdx + 1).split(":")[0].replace(/\$/g, "").trim().toUpperCase();
    const m = startPart.match(/^([A-Z]+)(\d+)$/);
    if (!m) continue;
    const startCol0 = colLetterToNum(m[1]) - 1;
    const startRowNum = parseInt(m[2], 10);
    item.values.forEach((rowVals, rOffset) => {
      const cells = Array.isArray(rowVals) ? rowVals : [rowVals];
      cells.forEach((val, cOffset) => {
        entries.push({
          batchId,
          tabName,
          rowNum: startRowNum + rOffset,
          colIdx0: startCol0 + cOffset,
          value: val,
          expiresAt,
        });
      });
    });
  }
  return entries;
}

export async function getPendingJobFieldOverlay_(sheetIdClean) {
  const key = `pulse:pending_job_fields:${sheetIdClean}`;
  const now = Date.now();
  const filterValid = (list) => (Array.isArray(list) ? list.filter((e) => e && e.expiresAt > now) : []);
  const mem = filterValid(memoryCache.get(key));
  if (mem.length > 0) return mem;
  if (redisClient?.isOpen) {
    try {
      const raw = await redisClient.get(key);
      if (raw) {
        const parsed = filterValid(JSON.parse(raw));
        if (parsed.length > 0) {
          memoryCache.set(key, parsed, PENDING_JOB_FIELDS_TTL_SECS);
          return parsed;
        }
      }
    } catch (_) { }
  }
  return [];
}

export async function recordPendingJobFieldOverlay_(sheetIdClean, batchData) {
  const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const newEntries = parseBatchDataToCellEntries_(batchData, batchId);
  if (newEntries.length === 0) return batchId;

  const key = `pulse:pending_job_fields:${sheetIdClean}`;
  const existing = await getPendingJobFieldOverlay_(sheetIdClean);
  const merged = [...existing, ...newEntries];
  memoryCache.set(key, merged, PENDING_JOB_FIELDS_TTL_SECS);
  if (redisClient?.isOpen) {
    try {
      await redisClient.set(key, JSON.stringify(merged), { EX: PENDING_JOB_FIELDS_TTL_SECS });
    } catch (_) { }
  }

  // Also keep in-memory raw sheet cache warm for immediate subsequent reads
  const sharedCached = memoryCache.get(`pulse:pma:shared_jobs_raw:${sheetIdClean}`);
  if (sharedCached) {
    for (const e of newEntries) {
      const targetRows = e.tabName === "Pipeline" ? sharedCached.pipeRows : e.tabName === "Confirmed" ? sharedCached.confRows : null;
      if (Array.isArray(targetRows) && e.rowNum >= 1) {
        if (!targetRows[e.rowNum - 1]) targetRows[e.rowNum - 1] = [];
        targetRows[e.rowNum - 1][e.colIdx0] = e.value;
      }
    }
  }
  return batchId;
}

export async function clearPendingJobFieldOverlay_(sheetIdClean, batchId) {
  if (!batchId) return;
  const key = `pulse:pending_job_fields:${sheetIdClean}`;
  const existing = await getPendingJobFieldOverlay_(sheetIdClean);
  const remaining = existing.filter((e) => e.batchId !== batchId);
  if (remaining.length > 0) {
    memoryCache.set(key, remaining, PENDING_JOB_FIELDS_TTL_SECS);
    if (redisClient?.isOpen) {
      try {
        await redisClient.set(key, JSON.stringify(remaining), { EX: PENDING_JOB_FIELDS_TTL_SECS });
      } catch (_) { }
    }
  } else {
    memoryCache.del(key);
    if (redisClient?.isOpen) {
      try {
        await redisClient.del(key);
      } catch (_) { }
    }
  }
}

function applyOverlayToJobRow_(row, entriesForRow) {
  const next = { ...row };
  let nextInv = null;
  let nextExp = null;
  for (const e of entriesForRow) {
    const c = e.colIdx0;
    const directField = (next.isJobCosting && JOB_COSTING_COL_MAP[c]) || JOB_FIELD_COL_MAP[c];
    if (directField) {
      next[directField] = directField === "likelihood" ? formatLikelihood(e.value) : e.value;
    } else if (c >= 41 && c <= 61) {
      const slotNum = Math.floor((c - 41) / 7) + 1;
      const key = INV_SLOT_KEYS[(c - 41) % 7];
      if (!nextInv) nextInv = (next.invoiceSlots || []).map((s) => ({ ...s }));
      const slot = nextInv.find((s) => s.slotNum === slotNum);
      if (slot && key) slot[key] = key === "status" ? canonicalizeInvoiceStatus(e.value) : e.value;
    } else if (c >= 75 && c <= 95) {
      const slotNum = Math.floor((c - 75) / 7) + 1;
      const key = EXP_SLOT_KEYS[(c - 75) % 7];
      if (!nextExp) nextExp = (next.expenseSlots || []).map((s) => ({ ...s }));
      const slot = nextExp.find((s) => s.slotNum === slotNum);
      if (slot && key) slot[key] = key === "status" ? canonicalizeExpenseStatus(e.value) : e.value;
    }
  }
  if (nextInv) next.invoiceSlots = nextInv;
  if (nextExp) next.expenseSlots = nextExp;
  return next;
}

export function applyPendingJobFieldOverlayToJobs_(jobs, overlayEntries) {
  if (!Array.isArray(jobs) || !Array.isArray(overlayEntries) || overlayEntries.length === 0) return jobs;
  const byTabRow = new Map();
  for (const e of overlayEntries) {
    const k = `${e.tabName}:${e.rowNum}`;
    if (!byTabRow.has(k)) byTabRow.set(k, []);
    byTabRow.get(k).push(e);
  }
  return jobs.map((job) => {
    if (!Array.isArray(job.rows)) return job;
    let changed = false;
    const nextRows = job.rows.map((r) => {
      const matches = byTabRow.get(`${r.tabName || job.tabName}:${r.rowNum}`);
      if (!matches) return r;
      changed = true;
      return applyOverlayToJobRow_(r, matches);
    });
    if (!changed) return job;
    const parent = nextRows[0] || {};
    return {
      ...job,
      client: parent.client !== undefined ? parent.client : job.client,
      jobName: parent.jobName !== undefined ? parent.jobName : job.jobName,
      rows: nextRows,
    };
  });
}

export async function resetInvoiceSlotFormatting_(sheets, spreadsheetId, tabName, rowNum, slotNum) {
  try {
    const targetTab = tabName || "Confirmed";
    const gid = await getSheetGid(sheets, spreadsheetId, targetTab);
    if (gid === null || gid === undefined) return;
    const rIdx = parseInt(rowNum, 10) - 1;
    if (isNaN(rIdx) || rIdx < 1) return;
    const slotIdx = parseInt(slotNum, 10);
    const startCol = slotIdx === 1 ? 41 : slotIdx === 2 ? 48 : slotIdx === 3 ? 55 : -1;
    if (startCol < 0) return;
    const isConfTab = targetTab === "Confirmed";
    const endCol = startCol + (isConfTab ? 7 : 5);
    const refCol = startCol + 1;
    const dateCol = startCol + 2;

    /** @type {any[]} */
    const requests = [
      {
        repeatCell: {
          range: {
            sheetId: gid,
            startRowIndex: rIdx,
            endRowIndex: rIdx + 1,
            startColumnIndex: startCol,
            endColumnIndex: endCol,
          },
          cell: {
            userEnteredFormat: {
              textFormat: { bold: false, underline: false, italic: false, strikethrough: false },
            },
          },
          fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.underline,userEnteredFormat.textFormat.italic,userEnteredFormat.textFormat.strikethrough",
        },
      },
      {
        repeatCell: {
          range: {
            sheetId: gid,
            startRowIndex: rIdx,
            endRowIndex: rIdx + 1,
            startColumnIndex: refCol,
            endColumnIndex: refCol + 1,
          },
          cell: {
            userEnteredFormat: {
              numberFormat: { type: "TEXT" },
            },
          },
          fields: "userEnteredFormat.numberFormat",
        },
      },
      {
        repeatCell: {
          range: {
            sheetId: gid,
            startRowIndex: rIdx,
            endRowIndex: rIdx + 1,
            startColumnIndex: dateCol,
            endColumnIndex: dateCol + 1,
          },
          cell: {
            userEnteredFormat: {
              numberFormat: { type: "DATE", pattern: "d-mmm-yy" },
            },
          },
          fields: "userEnteredFormat.numberFormat",
        },
      },
    ];
    if (isConfTab) {
      requests.push(
        {
          repeatCell: {
            range: {
              sheetId: gid,
              startRowIndex: rIdx,
              endRowIndex: rIdx + 1,
              startColumnIndex: startCol + 5,
              endColumnIndex: startCol + 6,
            },
            cell: {
              userEnteredFormat: {
                numberFormat: { type: "CURRENCY", pattern: "[$£]#,##0.00" },
              },
            },
            fields: "userEnteredFormat.numberFormat",
          },
        },
        {
          repeatCell: {
            range: {
              sheetId: gid,
              startRowIndex: rIdx,
              endRowIndex: rIdx + 1,
              startColumnIndex: startCol + 6,
              endColumnIndex: startCol + 7,
            },
            cell: {
              userEnteredFormat: {
                wrapStrategy: "CLIP",
              },
            },
            fields: "userEnteredFormat.wrapStrategy",
          },
        }
      );
    }

    await withRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      _skipFormulaRecompute: true,
      requestBody: { requests },
    }));
  } catch (err) {
    console.warn(`[resetInvoiceSlotFormatting_] Failed on ${tabName} row ${rowNum} slot ${slotNum}:`, err.message);
  }
}

export async function resetExpenseSlotFormatting_(sheets, spreadsheetId, tabName, rowNum, slotNum) {
  try {
    const targetTab = tabName || "Confirmed";
    const gid = await getSheetGid(sheets, spreadsheetId, targetTab);
    if (gid === null || gid === undefined) return;
    const rIdx = parseInt(rowNum, 10) - 1;
    if (isNaN(rIdx) || rIdx < 1) return;
    const slotIdx = parseInt(slotNum, 10);
    const startCol = slotIdx === 1 ? 75 : slotIdx === 2 ? 82 : slotIdx === 3 ? 89 : -1;
    if (startCol < 0) return;
    const endCol = startCol + 7;
    const dateCol = startCol + 3;

    await withRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      _skipFormulaRecompute: true,
      requestBody: {
        requests: [
          {
            repeatCell: {
              range: {
                sheetId: gid,
                startRowIndex: rIdx,
                endRowIndex: rIdx + 1,
                startColumnIndex: startCol,
                endColumnIndex: endCol,
              },
              cell: {
                userEnteredFormat: {
                  textFormat: { bold: false, underline: false, italic: false, strikethrough: false },
                },
              },
              fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.underline,userEnteredFormat.textFormat.italic,userEnteredFormat.textFormat.strikethrough",
            },
          },
          {
            repeatCell: {
              range: {
                sheetId: gid,
                startRowIndex: rIdx,
                endRowIndex: rIdx + 1,
                startColumnIndex: dateCol,
                endColumnIndex: dateCol + 1,
              },
              cell: {
                userEnteredFormat: {
                  numberFormat: { type: "DATE", pattern: "d-mmm-yy" },
                },
              },
              fields: "userEnteredFormat.numberFormat",
            },
          },
        ],
      },
    }));
  } catch (err) {
    console.warn(`[resetExpenseSlotFormatting_] Failed on ${tabName} row ${rowNum} slot ${slotNum}:`, err.message);
  }
}

export async function insertChildJobRow_(sheets, sheetIdClean, jobLastRow, jobClient, jobName, options = {}) {
  const { cachedAllRows = null, deferValueWrites = false, tabName = "Confirmed", inMemoryOnly = false } = options;
  const targetTab = tabName || "Confirmed";
  if (inMemoryOnly || !sheets) {
    const targetRowNum = Number(jobLastRow) + 1;
    const jobVAT = Array.isArray(cachedAllRows) ? (cachedAllRows[jobLastRow - 1]?.[34] ?? "") : "";
    const valueUpdates = [
      { range: `${targetTab}!A${targetRowNum}`, values: [[sanitizeFormulaInput(jobClient || "")]] },
      { range: `${targetTab}!B${targetRowNum}`, values: [[sanitizeFormulaInput(jobName || "")]] },
      ...(jobVAT !== "" ? [{ range: `${targetTab}!AI${targetRowNum}`, values: [[sanitizeFormulaInput(jobVAT)]] }] : []),
    ];
    return deferValueWrites ? { targetRowNum, valueUpdates } : targetRowNum;
  }
  const canReuseCachedRows = Array.isArray(cachedAllRows) && cachedAllRows.length >= 200;

  const [metaResp, fullResp] = await Promise.all([
    sheets.spreadsheets.get({
      spreadsheetId: sheetIdClean,
      fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
    }),
    canReuseCachedRows
      ? Promise.resolve(null)
      : sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: `${targetTab}!A1:CR5000`,
        valueRenderOption: "UNFORMATTED_VALUE",
      }),
  ]);
  const confirmedSheet = metaResp.data.sheets.find(s => s.properties.title === targetTab);
  if (!confirmedSheet) throw new Error(`${targetTab} tab not found`);
  const gridSheetId = confirmedSheet.properties.sheetId;
  const currentMaxRows = confirmedSheet.properties.gridProperties.rowCount;
  const existingRowGroups = confirmedSheet.rowGroups || [];

  const allRows = canReuseCachedRows ? cachedAllRows : (fullResp?.data?.values || []);
  let trueLastRow = 0;
  for (let r = allRows.length - 1; r >= 0; r--) {
    const row = allRows[r] || [];
    const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
    const hasRech = targetTab === "Confirmed" && hasNonZeroMoney_(row[17]);
    const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
    const z3 = row.slice(41, targetTab === "Confirmed" ? 62 : 60).some(c => c !== "" && c != null);
    const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
    if (z1 || z2 || z3 || z4 || hasRech) { trueLastRow = r + 1; break; }
  }
  if (trueLastRow < jobLastRow) trueLastRow = jobLastRow;

  const jobVAT = allRows[jobLastRow - 1]?.[34] ?? "";

  const isRowBlankForMove_ = (row) => {
    if (!Array.isArray(row) || row.length === 0) return true;
    const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
    const hasRech = targetTab === "Confirmed" && hasNonZeroMoney_(row[17]);
    const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
    const z3 = row.slice(41, targetTab === "Confirmed" ? 62 : 60).some(c => c !== "" && c != null);
    const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
    return !(z1 || z2 || z3 || z4 || hasRech);
  };
  let sourceRowIndex0 = trueLastRow;
  while (sourceRowIndex0 < allRows.length && !isRowBlankForMove_(allRows[sourceRowIndex0])) {
    sourceRowIndex0++;
  }
  const destRowIndex0 = jobLastRow;
  const targetRowNum = jobLastRow + 1;

  const baseStructuralRequests = [];
  if (currentMaxRows - (sourceRowIndex0 + 1) < 1) {
    baseStructuralRequests.push({
      insertDimension: {
        range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + 5 },
        inheritFromBefore: true,
      },
    });
  }
  // Only moveDimension when the source blank row is below the destination row.
  // If sourceRowIndex0 <= destRowIndex0 (e.g. job is already the last row), the blank row
  // is already at destRowIndex0; attempting moveDimension would be invalid (destinationIndex inside source range).
  if (sourceRowIndex0 > destRowIndex0) {
    baseStructuralRequests.push({
      moveDimension: {
        source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: sourceRowIndex0, endIndex: sourceRowIndex0 + 1 },
        destinationIndex: destRowIndex0,
      },
    });
  }

  const groupRequests = [];
  const destRowIndex1based0 = jobLastRow;
  const coveringGroup = existingRowGroups.find(g =>
    g.range?.startIndex <= destRowIndex1based0 - 1 && g.range?.endIndex >= destRowIndex1based0
  );
  if (coveringGroup) {
    const groupEndIdx = coveringGroup.range.endIndex + 1;
    groupRequests.push(
      {
        deleteDimensionGroup: {
          range: {
            sheetId: gridSheetId, dimension: "ROWS",
            startIndex: coveringGroup.range.startIndex, endIndex: coveringGroup.range.endIndex,
          }
        }
      },
      {
        addDimensionGroup: {
          range: {
            sheetId: gridSheetId, dimension: "ROWS",
            startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx,
          }
        }
      },
    );
    if (coveringGroup.collapsed) {
      groupRequests.push(
        {
          updateDimensionGroup: {
            dimensionGroup: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx },
              depth: coveringGroup.depth || 1,
              collapsed: true,
            },
            fields: "collapsed",
          },
        },
        {
          updateDimensionProperties: {
            range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx },
            properties: { hiddenByUser: true },
            fields: "hiddenByUser",
          },
        }
      );
    } else {
      groupRequests.push({
        updateDimensionProperties: {
          range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
    }
  } else {
    groupRequests.push(
      {
        addDimensionGroup: {
          range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: destRowIndex1based0, endIndex: destRowIndex1based0 + 1 },
        },
      },
      {
        updateDimensionProperties: {
          range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: destRowIndex1based0, endIndex: destRowIndex1based0 + 1 },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      },
    );
  }

  const allStructuralRequests = [...baseStructuralRequests, ...groupRequests];
  if (allStructuralRequests.length > 0) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: { requests: allStructuralRequests },
        _skipFormulaRecompute: true,
      });
    } catch (combinedErr) {
      console.log(`  ⚠ Combined move+group failed (${combinedErr.message}), falling back to base structural requests only`);
      if (baseStructuralRequests.length > 0) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests: baseStructuralRequests },
          _skipFormulaRecompute: true,
        });
      }
    }
  }

  const rowValueUpdates = [
    { range: `${targetTab}!A${targetRowNum}`, values: [[sanitizeFormulaInput(jobClient || "")]] },
    { range: `${targetTab}!B${targetRowNum}`, values: [[sanitizeFormulaInput(jobName || "")]] },
    { range: `${targetTab}!AI${targetRowNum}`, values: [[jobVAT]] },
  ];

  if (deferValueWrites) {
    return { targetRowNum, valueUpdates: rowValueUpdates };
  }

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: sheetIdClean,
    requestBody: {
      valueInputOption: "RAW",
      data: rowValueUpdates,
    },
    _skipFormulaRecompute: true,
  });

  return targetRowNum;
}

export function generateAutoPlaceholderRef_(prefix = "PLACE-INV") {
  const ms = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const now = new Date();
  const dateStr = `${ms[now.getMonth()]}-${String(now.getFullYear()).slice(-2)}`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${dateStr}-${rand}`;
}

export function computeCalendarSpanMonths(start, end) {
  const startDate = start instanceof Date && !isNaN(start.getTime()) ? start : parseSheetDate(start);
  const endDate = end instanceof Date && !isNaN(end.getTime()) ? end : parseSheetDate(end);
  if (!(startDate instanceof Date) || isNaN(startDate.getTime()) || !(endDate instanceof Date) || isNaN(endDate.getTime())) return 1;
  if (endDate < startDate || endDate.getFullYear() >= 2035) return 1;
  const rawSpan = (endDate.getFullYear() * 12 + endDate.getMonth()) - (startDate.getFullYear() * 12 + startDate.getMonth()) + 1;
  const daysInEndMonth = new Date(endDate.getFullYear(), endDate.getMonth() + 1, 0).getDate();
  if (rawSpan > 1 && endDate.getDate() <= startDate.getDate() && endDate.getDate() < daysInEndMonth) {
    return Math.max(1, rawSpan - 1);
  }
  return Math.max(1, rawSpan);
}

export function calculateRevenueSplit(amount, mode, start, end, retainerDay = 28, xeroCount = 0, latestRealDate = null) {
  const startDate = start instanceof Date && !isNaN(start.getTime()) ? start : new Date();
  const endDate = end instanceof Date && !isNaN(end.getTime()) ? end : startDate;
  const midDate = new Date(startDate.getTime() + (endDate.getTime() - startDate.getTime()) / 2);
  const modeClean = String(mode || "50-50").trim().toLowerCase();

  if (modeClean === "even-split") {
    const totalMonths = computeCalendarSpanMonths(startDate, endDate);
    const startYm = startDate.getFullYear() * 12 + startDate.getMonth();
    const effectiveEndYm = startYm + totalMonths - 1;
    const countBasedYm = startYm + xeroCount;

    const parsedLatest = latestRealDate instanceof Date && !isNaN(latestRealDate.getTime())
      ? latestRealDate
      : (latestRealDate ? parseSheetDate(latestRealDate) : null);
    const dateBasedYm = (parsedLatest instanceof Date && !isNaN(parsedLatest.getTime()))
      ? (parsedLatest.getFullYear() * 12 + parsedLatest.getMonth() + 1)
      : startYm;

    const firstTargetYm = Math.min(effectiveEndYm, Math.max(countBasedYm, dateBasedYm));
    const slotsNeeded = Math.max(1, effectiveEndYm - firstTargetYm + 1);
    const amtPerMonth = amount / slotsNeeded;
    const allocations = [];
    for (let m = 0; m < slotsNeeded; m++) {
      const ym = firstTargetYm + m;
      const yr = Math.floor(ym / 12);
      const mo = ((ym % 12) + 12) % 12;
      const maxDays = new Date(yr, mo + 1, 0).getDate();
      const invDate = new Date(yr, mo, Math.min(retainerDay || 28, maxDays));
      allocations.push({ amt: Math.round(amtPerMonth * 100) / 100, date: invDate });
    }
    return allocations;
  }

  let weights = [1];
  let dates = [endDate];

  if (modeClean.includes("50-50")) {
    if (xeroCount === 0) {
      weights = [0.5, 0.5];
      dates = [startDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("33-33-33")) {
    if (xeroCount === 0) {
      weights = [1 / 3, 1 / 3, 1 / 3];
      dates = [startDate, midDate, endDate];
    } else if (xeroCount === 1) {
      weights = [0.5, 0.5];
      dates = [midDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("50-25-25")) {
    if (xeroCount === 0) {
      weights = [0.5, 0.25, 0.25];
      dates = [startDate, midDate, endDate];
    } else if (xeroCount === 1) {
      weights = [0.5, 0.5];
      dates = [midDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("25-25-50")) {
    if (xeroCount === 0) {
      weights = [0.25, 0.25, 0.5];
      dates = [startDate, midDate, endDate];
    } else if (xeroCount === 1) {
      weights = [1 / 3, 2 / 3];
      dates = [midDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("25-75")) {
    if (xeroCount === 0) {
      weights = [0.25, 0.75];
      dates = [startDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("100 at start")) {
    weights = [1];
    dates = [startDate];
  } else {
    // default / "100 at end"
    weights = [1];
    dates = [endDate];
  }

  const allocations = [];
  for (let i = 0; i < weights.length; i++) {
    allocations.push({ amt: Math.round(amount * weights[i] * 100) / 100, date: dates[i] });
  }
  return allocations;
}

export async function resolveMasterSheetIdForClient_(sheets, sheetIdClean, clientName) {
  if (!sheetIdClean && !clientName) return null;
  const cleanId = sheetIdClean ? (extractSheetIdFromUrl(sheetIdClean) || sheetIdClean) : "";
  try {
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: clientName || "",
      spreadsheetId: cleanId || "",
    }).catch(() => null);
    if (sbCtx?.masterSheetId) return sbCtx.masterSheetId;
  } catch (_) { }

  if (clientName) {
    try {
      const resolved = await resolveMasterSheetIdByClientName(clientName).catch(() => null);
      if (resolved) return extractSheetIdFromUrl(resolved) || String(resolved).trim();
    } catch (_) { }
  }

  if (!cleanId) return null;
  try {
    const d1Res = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: cleanId,
      range: "KeyInfo!D1",
    }));
    const d1Val = d1Res.data?.values?.[0]?.[0];
    if (d1Val) return extractSheetIdFromUrl(d1Val) || String(d1Val).trim();
  } catch (e) { }

  try {
    const { clientsArray } = await getAllClients(sheets);
    const clients = clientsArray || [];
    const found = clients.find(c =>
      (clientName && c.clientName && c.clientName.toLowerCase() === clientName.toLowerCase()) ||
      extractSheetIdFromUrl(c.clientSheetId) === cleanId ||
      extractSheetIdFromUrl(c.masterSheetId) === cleanId
    );
    if (found?.masterSheetId) {
      return extractSheetIdFromUrl(found.masterSheetId) || found.masterSheetId;
    }
  } catch (lookupErr) { }

  return null;
}

export function isAutoInvoicePlaceholderRef_(ref) {
  const r = String(ref || "").trim().toUpperCase();
  if (!r) return false;
  return r.startsWith("PLACE") || r.startsWith("MANUAL-INV") || r.startsWith("UNRECON-GAP");
}

export function isAutoExpensePlaceholderId_(id) {
  const cleanId = String(id || "").trim().toUpperCase();
  if (!cleanId) return false;
  return (
    cleanId.startsWith("PLACE-EXP") ||
    cleanId.startsWith("PLACE-GAP") ||
    cleanId.startsWith("MANUAL-ENTRY") ||
    cleanId.startsWith("MANUAL-GAP") ||
    cleanId.startsWith("UNRECON-GAP")
  );
}

export function hasNonZeroMoney_(val) {
  if (val === undefined || val === null || val === "") return false;
  if (typeof val === "number") return Math.abs(val) > 0.001;
  const s = String(val).trim();
  if (!s) return false;
  const n = parseFloat(s.replace(/[£$€,\s]/g, ""));
  return !isNaN(n) && Math.abs(n) > 0.001;
}

/**
 * Resolves the full parent + contiguous child row group for a job on Confirmed or Pipeline.
 * Even if called with only a single child row or parent row, walks upward to find the parent row
 * (the row holding Revenue/Direct Costs/Start Date) and downward to collect all child rows.
 */
export async function resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, seedRowNums, cachedAllRows = null) {
  const validSeeds = (Array.isArray(seedRowNums) ? seedRowNums : [seedRowNums])
    .map(r => parseInt(typeof r === "object" ? r?.rowNum : r, 10))
    .filter(n => !isNaN(n) && n >= 2);
  if (validSeeds.length === 0) return null;

  const minSeedRowNum = Math.min(...validSeeds);
  const maxSeedRowNum = Math.max(...validSeeds);

  let allRows = cachedAllRows;
  let usedWindowFetch = false;
  let windowStartRow = 1;
  let windowEndRow = 5000;

  if (!allRows) {
    windowStartRow = Math.max(1, minSeedRowNum - 60);
    windowEndRow = maxSeedRowNum + 80;
    usedWindowFetch = true;
    if (windowStartRow > 1) {
      const bResp = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: sheetIdClean,
          ranges: [`${targetTab}!A1:M1`, `${targetTab}!A${windowStartRow}:CR${windowEndRow}`],
          valueRenderOption: "UNFORMATTED_VALUE"
        })
      );
      const headerRow = bResp.data.valueRanges?.[0]?.values?.[0] || [];
      const fetched = bResp.data.valueRanges?.[1]?.values || [];
      allRows = [headerRow];
      for (let i = 0; i < fetched.length; i++) {
        allRows[windowStartRow - 1 + i] = fetched[i];
      }
    } else {
      const resp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A${windowStartRow}:CR${windowEndRow}`,
          valueRenderOption: "UNFORMATTED_VALUE"
        })
      );
      const fetched = resp.data.values || [];
      allRows = [];
      for (let i = 0; i < fetched.length; i++) {
        allRows[windowStartRow - 1 + i] = fetched[i];
      }
    }
  }

  const norm = (s) => String(s || "").trim().toLowerCase();
  const isParentRowAt = (idx0) => {
    const r = allRows[idx0] || [];
    const hasRech = targetTab === "Confirmed" && hasNonZeroMoney_(r[17]);
    const hasRev = hasNonZeroMoney_(r[32]);
    const hasDir = hasNonZeroMoney_(r[33]);
    const hasStart = r[37] !== undefined && r[37] !== null && String(r[37]).trim() !== "";
    return hasRev || hasDir || hasStart || hasRech;
  };
  const rowHasAnySlotData = (idx0) => {
    const r = allRows[idx0] || [];
    const invEndCol = targetTab === "Confirmed" ? 61 : 59;
    for (let c = 41; c <= invEndCol; c++) {
      if (r[c] !== undefined && r[c] !== null && String(r[c]).trim() !== "") return true;
    }
    for (let c = 75; c <= 95; c++) {
      if (r[c] !== undefined && r[c] !== null && String(r[c]).trim() !== "") return true;
    }
    return false;
  };

  let parentIdx0 = minSeedRowNum - 1;
  const seedRow = allRows[parentIdx0] || [];
  const seedClient = norm(seedRow[0]);
  const seedJob = norm(seedRow[1]);

  // Walk upward if minSeedRowNum is a child row
  while (parentIdx0 > 1 && !isParentRowAt(parentIdx0)) {
    const prevRow = allRows[parentIdx0 - 1] || [];
    const prevClient = norm(prevRow[0]);
    const prevJob = norm(prevRow[1]);
    const sameIdentity =
      (!seedClient && !seedJob) ||
      (prevClient === seedClient && prevJob === seedJob);
    if (!sameIdentity) break;
    parentIdx0--;
  }

  const parentRow = allRows[parentIdx0] || [];
  const parentClient = norm(parentRow[0]) || seedClient;
  const parentJob = norm(parentRow[1]) || seedJob;
  const allRowNums = [parentIdx0 + 1];

  // Walk downward to collect all contiguous child rows belonging to this parent job
  let nextIdx0 = parentIdx0 + 1;
  while (nextIdx0 < allRows.length) {
    const r = allRows[nextIdx0] || [];
    const rClient = norm(r[0]);
    const rJob = norm(r[1]);
    const hasIdentity = Boolean(rClient || rJob);
    const matchesParentIdentity =
      (rClient === parentClient && rJob === parentJob) ||
      (!hasIdentity && rowHasAnySlotData(nextIdx0));

    if (!matchesParentIdentity) break;
    if (isParentRowAt(nextIdx0)) break; // Next independent job with same client/job name

    allRowNums.push(nextIdx0 + 1);
    nextIdx0++;
  }

  // If the job group reached the edge of the fetched window, fall back to a full-tab fetch
  const hitTopWindowBound = usedWindowFetch && windowStartRow > 2 && parentIdx0 <= windowStartRow - 1 && !isParentRowAt(parentIdx0);
  const hitBottomWindowBound = usedWindowFetch && nextIdx0 >= windowEndRow;
  if (hitTopWindowBound || hitBottomWindowBound) {
    const fullResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: `${targetTab}!A1:CR5000`,
        valueRenderOption: "UNFORMATTED_VALUE"
      })
    );
    return resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, validSeeds, fullResp.data.values || []);
  }

  // Also include any explicitly passed seed rows that weren't contiguous
  for (const sNum of validSeeds) {
    if (!allRowNums.includes(sNum) && sNum - 1 < allRows.length) {
      allRowNums.push(sNum);
    }
  }
  allRowNums.sort((a, b) => a - b);

  if (!cachedAllRows) {
    const overlayEntries = await getPendingJobFieldOverlay_(sheetIdClean);
    for (const e of overlayEntries) {
      if (e.tabName === targetTab && e.rowNum >= 1) {
        if (!allRows[e.rowNum - 1]) allRows[e.rowNum - 1] = [];
        allRows[e.rowNum - 1][e.colIdx0] = e.value;
      }
    }
  }

  return {
    parentRowNum: parentIdx0 + 1,
    lastRowNum: allRowNums[allRowNums.length - 1],
    allRowNums,
    parentRow: allRows[parentIdx0] || parentRow,
    allRows
  };
}

/**
 * Live slot resolver for placing a real invoice onto a job.
 * Priority Order:
 *  1. Existing slot with the same invoice reference (idempotent update in-place)
 *  2. Manual placeholder (amt > 0, blank ref) matching within max(£5, 1%)
 *  3. Automatic placeholder (PLACE-INV-...)
 *  4. Remaining Manual placeholder (amt > 0, blank ref) outside max(£5, 1%)
 *  5. Completely Empty slot (amt === 0, blank ref)
 *  6. Overflow: insert new child row at end of job group
 */
export async function resolveLiveInvoiceSlot_(sheets, sheetIdClean, targetTab, seedRowNums, requestedRowNum, requestedSlotNum, invoice, options = {}) {
  const {
    preferRequestedIfValid = false,
    allowReplaceBlankStatusRequestedSlot = false,
    skipManualPlaceholders = false,
    cachedAllRows = null,
    jobClient = "",
    jobName = "",
    inMemoryOnly = false,
  } = options;
  const group = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, seedRowNums, cachedAllRows);
  if (!group) {
    return { rowNum: requestedRowNum, slotNum: requestedSlotNum || 1, createdNewRow: false, allRowNums: seedRowNums };
  }
  const explicitClientRowNums = group.allRowNums.filter(
    r => r === group.parentRowNum || String(group.allRows?.[r - 1]?.[0] || "").trim() !== ""
  );
  const parentClient = String(group.parentRow?.[0] || "").trim();
  const isMultiRowFixedRetainer = isFixedScheduleRetainer(group.parentRow) && group.allRowNums.length > 1;
  const toYm_ = (val) => {
    const d = val ? parseSheetDate(val) : null;
    return d ? d.getFullYear() * 12 + d.getMonth() : null;
  };
  const incomingYm = toYm_(invoice?.sentDate || invoice?.sendDate);

  const invAmt = parseFloat(String(invoice?.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
  const isCreditNoteInv = invAmt < -0.005 || Boolean(invoice?.isCreditNote);
  const rawAllocNums = Array.isArray(invoice?.allocatedInvoiceNumbers)
    ? invoice.allocatedInvoiceNumbers
    : (Array.isArray(options?.allocatedInvoiceNumbers) ? options.allocatedInvoiceNumbers : []);
  const allocRefVariants = isCreditNoteInv ? buildAllocatedInvoiceRefVariants(rawAllocNums) : new Set();
  const invRefClean = String(invoice?.invoiceNo || "").replace(/^#/, "").trim().toLowerCase();
  const isIncomingPlaceholder = !invRefClean || isAutoInvoicePlaceholderRef_(invRefClean) || String(invoice?.status || "").trim().toLowerCase() === "placeholder";

  if (!isIncomingPlaceholder && invRefClean && requestedRowNum && requestedSlotNum) {
    const reqRow = Number(requestedRowNum);
    const reqSlot = Number(requestedSlotNum);
    if (group.allRowNums.includes(reqRow) && reqSlot >= 1 && reqSlot <= 3) {
      const reqArr = group.allRows[reqRow - 1] || [];
      const reqBaseCol = reqSlot === 1 ? 41 : reqSlot === 2 ? 48 : 55;
      const reqRefNorm = String(reqArr[reqBaseCol + 1] || "").replace(/^#/, "").trim().toLowerCase();
      if (reqRefNorm === invRefClean) {
        return { rowNum: reqRow, slotNum: reqSlot, createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, explicitClientRowNums, parentClient, group };
      }
    }
  }

  const slotCandidates = [];
  for (const rNum of group.allRowNums) {
    const rowArr = group.allRows[rNum - 1] || [];
    let rowFallbackYm = null;
    if (isMultiRowFixedRetainer) {
      for (let sCheck = 1; sCheck <= 3; sCheck++) {
        const bc = sCheck === 1 ? 41 : sCheck === 2 ? 48 : 55;
        const rowDtYm = toYm_(rowArr[bc + 2]);
        if (rowDtYm !== null) {
          rowFallbackYm = rowDtYm;
          break;
        }
      }
    }
    let rowMatchesAllocatedInvoice = false;
    if (isMultiRowFixedRetainer && isCreditNoteInv && allocRefVariants.size > 0) {
      for (let sCheck = 1; sCheck <= 3; sCheck++) {
        const bc = sCheck === 1 ? 41 : sCheck === 2 ? 48 : 55;
        const slotRef = String(rowArr[bc + 1] || "").trim();
        if (slotRef && matchesAllocatedInvoiceRef(slotRef, allocRefVariants)) {
          rowMatchesAllocatedInvoice = true;
          break;
        }
      }
    }
    for (let s = 1; s <= 3; s++) {
      const baseCol = s === 1 ? 41 : s === 2 ? 48 : 55; // AP=41, AW=48, BD=55
      const amt = parseFloat(String(rowArr[baseCol] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const ref = String(rowArr[baseCol + 1] || "").trim();
      const sentRaw = rowArr[baseCol + 2];
      const st = String(rowArr[baseCol + 4] || "").trim();

      // Exact same invoice ref already placed on this job -> update in place
      if (!isIncomingPlaceholder && invRefClean && ref.replace(/^#/, "").toLowerCase() === invRefClean) {
        return { rowNum: rNum, slotNum: s, createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, explicitClientRowNums, parentClient, group };
      }

      // Multi-row fixed retainers never hold invoices on the parent row; slots 2/3 on child rows are only allowed for negative credit notes
      if (isMultiRowFixedRetainer && (rNum === group.parentRowNum || (!isCreditNoteInv && s !== 1))) {
        continue;
      }

      const isEmpty = !ref && Math.abs(amt) < 0.005;
      const isAuto = isAutoInvoicePlaceholderRef_(ref);
      const isManualPlaceholder = !ref && Math.abs(amt) >= 0.005;
      const isRealOccupied = Boolean(ref && !isAuto);
      const slotYm = toYm_(sentRaw) ?? rowFallbackYm;
      const monthMatches = incomingYm !== null && slotYm !== null && slotYm === incomingYm;

      slotCandidates.push({
        rowNum: rNum,
        slotNum: s,
        amt,
        ref,
        st,
        isEmpty,
        isAuto,
        isManualPlaceholder,
        isRealOccupied,
        monthMatches,
        allocatedInvoiceMatch: Boolean(isCreditNoteInv && rowMatchesAllocatedInvoice),
        amtDiff: Math.abs(amt - invAmt),
        isRequested: rNum === Number(requestedRowNum) && s === Number(requestedSlotNum)
      });
    }
  }

  // If editing a placeholder directly from JobDetailModal, keep the requested slot (unless it violates retainer parent/slot rules)
  const reqAllowedForRetainer = !isMultiRowFixedRetainer || (Number(requestedRowNum) !== Number(group.parentRowNum) && Number(requestedSlotNum) === 1);
  if (isIncomingPlaceholder && requestedRowNum && requestedSlotNum && reqAllowedForRetainer) {
    return { rowNum: Number(requestedRowNum), slotNum: Number(requestedSlotNum), createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, explicitClientRowNums, parentClient, group };
  }

  // If caller explicitly chose a slot in the UI (not Triage) and that slot is not occupied by another confirmed real invoice, respect it
  if (preferRequestedIfValid) {
    const reqCand = slotCandidates.find(c => c.isRequested);
    const canOverwriteRequested =
      reqCand &&
      (!reqCand.isRealOccupied || (allowReplaceBlankStatusRequestedSlot && !reqCand.st && !reqCand.isAuto));
    if (canOverwriteRequested) {
      return { rowNum: reqCand.rowNum, slotNum: reqCand.slotNum, createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, explicitClientRowNums, parentClient, group };
    }
  }

  const sortInvCandidates = (byAmtDiff) => (a, b) => {
    if (a.isRequested !== b.isRequested) return a.isRequested ? -1 : 1;
    if (isCreditNoteInv && a.allocatedInvoiceMatch !== b.allocatedInvoiceMatch) return a.allocatedInvoiceMatch ? -1 : 1;
    if (isMultiRowFixedRetainer && a.monthMatches !== b.monthMatches) return a.monthMatches ? -1 : 1;
    if (byAmtDiff && a.amtDiff !== b.amtDiff) return a.amtDiff - b.amtDiff;
    return a.rowNum - b.rowNum || a.slotNum - b.slotNum;
  };

  const invTol = Math.max(5.001, Math.abs(invAmt) * 0.01 + 0.001);
  const pickInvCandidate_ = (pool) => {
    if (isCreditNoteInv) {
      const pEmpty = pool.filter(c => c.isEmpty).sort(sortInvCandidates(false));
      if (pEmpty.length > 0) return pEmpty[0];
      return null;
    }
    // Priority 1: Manual placeholder (amt > 0, blank ref) matching within max(£5.00, 1%)
    if (!skipManualPlaceholders) {
      const p1 = pool.filter(c => c.isManualPlaceholder && c.amtDiff <= invTol).sort(sortInvCandidates(true));
      if (p1.length > 0) return p1[0];
    }
    // Priority 2: Automatic placeholder (PLACE-INV-...) buffer
    const p2 = pool.filter(c => c.isAuto).sort(sortInvCandidates(false));
    if (p2.length > 0) return p2[0];
    // Priority 3: Any remaining Manual placeholder (amt > 0, blank ref) outside max(£5.00, 1%) — use up before empty slots
    if (!skipManualPlaceholders) {
      const p3 = pool.filter(c => c.isManualPlaceholder).sort(sortInvCandidates(true));
      if (p3.length > 0) return p3[0];
    }
    // Priority 4: Completely Empty slot (amt === 0, blank ref)
    const p4 = pool.filter(c => c.isEmpty).sort(sortInvCandidates(false));
    if (p4.length > 0) return p4[0];
    return null;
  };

  // Multi-row fixed retainers: prioritize allocated-invoice row (for credit notes), then matching-month child row, before falling back to other child rows
  const chosenInv =
    (isMultiRowFixedRetainer && isCreditNoteInv && allocRefVariants.size > 0
      ? pickInvCandidate_(slotCandidates.filter(c => c.allocatedInvoiceMatch))
      : null) ||
    (isMultiRowFixedRetainer && incomingYm !== null ? pickInvCandidate_(slotCandidates.filter(c => c.monthMatches)) : null) ||
    pickInvCandidate_(slotCandidates);
  if (chosenInv) {
    return { rowNum: chosenInv.rowNum, slotNum: chosenInv.slotNum, createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, explicitClientRowNums, parentClient, group };
  }

  // Priority 5: All existing slots across parent + child rows are occupied by real invoices -> insert new child row
  const resolvedClient = jobClient || parentClient;
  const resolvedJob = jobName || String(group.parentRow[1] || "").trim();
  const newRowNum = await insertChildJobRow_(sheets, sheetIdClean, group.lastRowNum, resolvedClient, resolvedJob, {
    cachedAllRows: group.allRows,
    tabName: targetTab,
    inMemoryOnly,
  });
  const updatedRowNums = [...group.allRowNums, newRowNum];
  return { rowNum: newRowNum, slotNum: 1, createdNewRow: true, allRowNums: updatedRowNums, parentRowNum: group.parentRowNum, explicitClientRowNums: [...explicitClientRowNums, newRowNum], parentClient, group: null };
}

/**
 * Live slot resolver for placing a real expense onto a job.
 * Priority Order:
 *  1. Existing slot with the same expense App ID (idempotent update in-place)
 *  2. Manual placeholder (amt > 0, blank ID) matching within £5
 *  3. Automatic placeholder (PLACE-EXP-...)
 *  4. Remaining Manual placeholder (amt > 0, blank ID) outside £5
 *  5. Completely Empty slot (amt === 0, blank ID & blank desc)
 *  6. Overflow: insert new child row at end of job group
 */
export async function resolveLiveExpenseSlot_(sheets, sheetIdClean, targetTab, seedRowNums, requestedRowNum, requestedSlotNum, expense, options = {}) {
  const { preferRequestedIfValid = false, allowReplaceBlankStatusRequestedSlot = false, cachedAllRows = null, jobClient = "", jobName = "", inMemoryOnly = false } = options;
  const group = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, seedRowNums, cachedAllRows);
  if (!group) {
    return { rowNum: requestedRowNum, slotNum: requestedSlotNum || 1, createdNewRow: false, allRowNums: seedRowNums };
  }

  const isMultiRowFixedRetainer = isFixedScheduleRetainer(group.parentRow) && group.allRowNums.length > 1;
  const toYm_ = (val) => {
    const d = val ? parseSheetDate(val) : null;
    return d ? d.getFullYear() * 12 + d.getMonth() : null;
  };
  const incomingYm = toYm_(expense?.date || expense?.recDate);

  const expAmt = parseFloat(String(expense?.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
  const expIdClean = String(expense?.appId || expense?.transactionId || "").trim();
  const expDescClean = String(expense?.description || expense?.contactName || "").trim().toLowerCase();
  const isIncomingPlaceholder = isAutoExpensePlaceholderId_(expIdClean) || expDescClean.startsWith("placeholder") || String(expense?.status || "").trim().toLowerCase() === "placeholder";

  const slotCandidates = [];
  for (const rNum of group.allRowNums) {
    const rowArr = group.allRows[rNum - 1] || [];
    const childInvYm = toYm_(rowArr[43]); // AR = Slot 1 invoice send date
    for (let s = 1; s <= 3; s++) {
      const baseCol = s === 1 ? 75 : s === 2 ? 82 : 89; // BX=75, CE=82, CL=89
      const desc = String(rowArr[baseCol] || "").trim();
      const amt = parseFloat(String(rowArr[baseCol + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const recRaw = rowArr[baseCol + 3];
      const st = String(rowArr[baseCol + 5] || "").trim();
      const id = String(rowArr[baseCol + 6] || "").trim();

      if (!isIncomingPlaceholder && expIdClean && id === expIdClean) {
        return { rowNum: rNum, slotNum: s, createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, group };
      }

      // Multi-row fixed retainers must NEVER place direct costs onto the parent row
      if (isMultiRowFixedRetainer && rNum === group.parentRowNum) {
        continue;
      }

      const isEmpty = !desc && !id && Math.abs(amt) < 0.005;
      const isAuto = isAutoExpensePlaceholderId_(id) || (!id && /^placeholder/i.test(desc));
      const isManualPlaceholder = !id && !isAuto && Math.abs(amt) >= 0.005;
      const isRealOccupied = Boolean(id && !isAuto);

      const descMatches = Boolean(desc && expDescClean && (desc.toLowerCase().includes(expDescClean) || expDescClean.includes(desc.toLowerCase())));
      const rowYm = childInvYm !== null ? childInvYm : toYm_(recRaw);
      const monthMatches = incomingYm !== null && rowYm !== null && rowYm === incomingYm;
      const monthDist = (incomingYm !== null && rowYm !== null) ? Math.abs(rowYm - incomingYm) : Infinity;

      slotCandidates.push({
        rowNum: rNum,
        slotNum: s,
        desc,
        amt,
        st,
        id,
        isEmpty,
        isAuto,
        isManualPlaceholder,
        isRealOccupied,
        descMatches,
        monthMatches,
        monthDist,
        amtDiff: Math.abs(amt - expAmt),
        isRequested: rNum === Number(requestedRowNum) && s === Number(requestedSlotNum)
      });
    }
  }

  const reqAllowedForRetainer = !isMultiRowFixedRetainer || Number(requestedRowNum) !== Number(group.parentRowNum);
  if (isIncomingPlaceholder && requestedRowNum && requestedSlotNum && reqAllowedForRetainer) {
    return { rowNum: Number(requestedRowNum), slotNum: Number(requestedSlotNum), createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, group };
  }

  if (preferRequestedIfValid) {
    const reqCand = slotCandidates.find(c => c.isRequested);
    if (reqCand && (!reqCand.isRealOccupied || (allowReplaceBlankStatusRequestedSlot && !reqCand.st && !reqCand.isAuto))) {
      return { rowNum: reqCand.rowNum, slotNum: reqCand.slotNum, createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, group };
    }
  }

  const sortExpCandidates = (byAmtDiff, checkDesc) => (a, b) => {
    if (checkDesc && a.descMatches !== b.descMatches) return a.descMatches ? -1 : 1;
    if (a.isRequested !== b.isRequested) return a.isRequested ? -1 : 1;
    if (isMultiRowFixedRetainer && incomingYm !== null) {
      if (a.monthMatches !== b.monthMatches) return a.monthMatches ? -1 : 1;
      if (a.monthDist !== b.monthDist) return a.monthDist - b.monthDist;
    }
    if (byAmtDiff && a.amtDiff !== b.amtDiff) return a.amtDiff - b.amtDiff;
    return a.rowNum - b.rowNum || a.slotNum - b.slotNum;
  };

  const pickExpCandidate_ = (pool) => {
    // Priority 1: Manual placeholder (amt > 0, blank ID) matching within £5.00
    const p1 = pool.filter(c => c.isManualPlaceholder && c.amtDiff <= 5.001).sort(sortExpCandidates(true, true));
    if (p1.length > 0) return p1[0];
    // Priority 2: Automatic placeholder (PLACE-EXP-...) buffer
    const p2 = pool.filter(c => c.isAuto).sort(sortExpCandidates(false, false));
    if (p2.length > 0) return p2[0];
    // Priority 3: Any remaining Manual placeholder (amt > 0, blank ID) outside £5 — use up before empty slots
    const p3 = pool.filter(c => c.isManualPlaceholder).sort(sortExpCandidates(true, false));
    if (p3.length > 0) return p3[0];
    // Priority 4: Completely Empty slot (amt === 0, blank ID)
    const p4 = pool.filter(c => c.isEmpty).sort(sortExpCandidates(false, false));
    if (p4.length > 0) return p4[0];
    return null;
  };

  // Multi-row fixed retainers: prioritize matching-month child row before falling back to other child rows
  const chosenExp =
    (isMultiRowFixedRetainer && incomingYm !== null ? pickExpCandidate_(slotCandidates.filter(c => c.monthMatches)) : null) ||
    pickExpCandidate_(slotCandidates);
  if (chosenExp) {
    return { rowNum: chosenExp.rowNum, slotNum: chosenExp.slotNum, createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, group };
  }

  // Priority 5: All existing slots across parent + child rows are occupied by real expenses -> insert new child row
  const resolvedClient = jobClient || String(group.parentRow[0] || "").trim();
  const resolvedJob = jobName || String(group.parentRow[1] || "").trim();
  const newRowNum = await insertChildJobRow_(sheets, sheetIdClean, group.lastRowNum, resolvedClient, resolvedJob, {
    cachedAllRows: group.allRows,
    tabName: targetTab,
    inMemoryOnly,
  });
  const updatedRowNums = [...group.allRowNums, newRowNum];
  return { rowNum: newRowNum, slotNum: 1, createdNewRow: true, allRowNums: updatedRowNums, parentRowNum: group.parentRowNum, group: null };
}

function getSlotColumnLayout_(kind, isConfTab) {
  if (kind === "invoice") {
    return {
      1: { base: 41, start: "AP", end: isConfTab ? "AV" : "AT" },
      2: { base: 48, start: "AW", end: isConfTab ? "BC" : "BA" },
      3: { base: 55, start: "BD", end: isConfTab ? "BJ" : "BH" },
    };
  }
  return {
    1: { base: 75, start: "BX", end: "CD" },
    2: { base: 82, start: "CE", end: "CK" },
    3: { base: 89, start: "CL", end: "CR" },
  };
}

function classifySlotValues_(vals, kind, isConfTab) {
  if (kind === "invoice") {
    const amt = parseFloat(String(vals[0] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
    const ref = String(vals[1] ?? "").trim();
    const sent = String(vals[2] ?? "").trim();
    const st = String(vals[4] ?? "").trim();
    const rech = isConfTab ? (parseFloat(String(vals[5] ?? "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
    const isEmpty = !ref && Math.abs(amt) < 0.005 && Math.abs(rech) < 0.005 && !sent && !st;
    const isAuto = isAutoInvoicePlaceholderRef_(ref);
    const isReal = Boolean(ref && !isAuto);
    const tier = isReal ? 0 : (!isEmpty && !isAuto ? 1 : (isAuto ? 2 : 3));
    return { tier, isEmpty, isAuto, isReal };
  }
  const desc = String(vals[0] ?? "").trim();
  const amt = parseFloat(String(vals[1] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
  const rec = String(vals[3] ?? "").trim();
  const st = String(vals[5] ?? "").trim();
  const id = String(vals[6] ?? "").trim();
  const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st.toLowerCase());
  const isEmpty = !desc && !id && Math.abs(amt) < 0.005 && !rec && !st;
  const isAuto = !isPaid && (isAutoExpensePlaceholderId_(id) || (!id && /^placeholder/i.test(desc)));
  const isReal = Boolean((id && !isAuto) || isPaid);
  const tier = isReal ? 0 : (!isEmpty && !isAuto ? 1 : (isAuto ? 2 : 3));
  return { tier, isEmpty, isAuto, isReal };
}

function formatRelocatedSlotValues_(vals, kind, isConfTab, isEmpty) {
  const width = kind === "invoice" ? (isConfTab ? 7 : 5) : 7;
  if (isEmpty) return new Array(width).fill("");
  const out = new Array(width).fill("");
  for (let k = 0; k < width; k++) {
    const raw = vals[k];
    out[k] = raw === undefined || raw === null ? "" : raw;
  }
  if (kind === "invoice") {
    out[1] = out[1] !== "" ? formatInvoiceRefForSheet(String(out[1])) : "";
    if (typeof out[2] === "number" && out[2] > 20000 && out[2] < 80000) {
      out[2] = toSheetDateFormat(out[2]) || out[2];
    }
    if (typeof out[4] === "string" && out[4]) out[4] = formatTextForSheetUserEntered(out[4]);
    if (isConfTab && typeof out[6] === "string" && out[6]) out[6] = sanitizeFormulaInput(out[6]);
  } else {
    if (out[0] !== "") out[0] = formatTextForSheetUserEntered(String(out[0]));
    if (out[2] !== "") out[2] = formatTextForSheetUserEntered(String(out[2]));
    if (typeof out[3] === "number" && out[3] > 20000 && out[3] < 80000) {
      out[3] = toSheetDateFormat(out[3]) || out[3];
    }
    if (out[5] !== "") out[5] = formatTextForSheetUserEntered(String(out[5]));
    if (out[6] !== "") out[6] = formatTextForSheetUserEntered(String(out[6]));
  }
  return out;
}

function unescapeRelocatedSlotValuesForMemoryAndUi_(sheetVals, kind) {
  const clean = [...sheetVals];
  if (kind === "invoice") {
    clean[1] = stripSheetTextEscape(clean[1]);
    clean[4] = stripSheetTextEscape(clean[4]);
  } else {
    clean[0] = stripSheetTextEscape(clean[0]);
    clean[2] = stripSheetTextEscape(clean[2]);
    clean[5] = stripSheetTextEscape(clean[5]);
    clean[6] = stripSheetTextEscape(clean[6]);
  }
  return clean;
}

function buildSlotUpdateObject_(rowNum, slotNum, vals, kind, isConfTab) {
  const str = (v) => (v === undefined || v === null ? "" : String(v));
  if (kind === "invoice") {
    const dt = (typeof vals[2] === "number" && vals[2] > 20000 && vals[2] < 80000)
      ? (toSheetDateFormat(vals[2]) || str(vals[2]))
      : str(vals[2]);
    return {
      rowNum,
      slotNum,
      amount: str(vals[0]),
      ref: str(vals[1]),
      sentDate: dt,
      daysToPay: str(vals[3]),
      status: str(vals[4]),
      ...(isConfTab ? { ofWhichRechgd: str(vals[5]), costMonth: str(vals[6]) } : {})
    };
  }
  const dt = (typeof vals[3] === "number" && vals[3] > 20000 && vals[3] < 80000)
    ? (toSheetDateFormat(vals[3]) || str(vals[3]))
    : str(vals[3]);
  return {
    rowNum,
    slotNum,
    description: str(vals[0]),
    amount: str(vals[1]),
    vat: str(vals[2]),
    date: dt,
    daysToPay: str(vals[4]),
    status: str(vals[5]),
    transactionId: str(vals[6])
  };
}

/**
 * Canonical slot normalisation for Confirmed / Pipeline invoice and expense slots.
 * Enforces [Real -> Manual placeholder -> Auto placeholder -> Empty] ordering.
 * Projects compact across parent + all child rows; multi-row retainers compact per row only.
 */
export function normalizeJobSlotsInMemory_(group, targetTab, kind) {
  if (!group || !Array.isArray(group.allRowNums) || group.allRowNums.length === 0 || !Array.isArray(group.allRows)) {
    return { changed: false, batchData: [], relocations: [], slotUpdates: [] };
  }
  const isConfTab = targetTab === "Confirmed";
  const parentRow = group.parentRow || group.allRows[group.parentRowNum - 1] || [];
  const isRetainer = isFixedScheduleRetainer(parentRow);
  const slotCols = getSlotColumnLayout_(kind, isConfTab);
  const width = kind === "invoice" ? (isConfTab ? 7 : 5) : 7;

  const buckets = (isRetainer && group.allRowNums.length > 1)
    ? group.allRowNums.map(r => [r])
    : [group.allRowNums];

  const batchData = [];
  const relocations = [];
  const slotUpdates = [];
  let changed = false;

  for (const rowBucket of buckets) {
    const entries = [];
    for (const rNum of rowBucket) {
      const rowArr = group.allRows[rNum - 1] || [];
      for (let s = 1; s <= 3; s++) {
        const { base } = slotCols[s];
        const vals = [];
        for (let k = 0; k < width; k++) {
          vals.push(rowArr[base + k] ?? "");
        }
        const cls = classifySlotValues_(vals, kind, isConfTab);
        entries.push({
          origRowNum: rNum,
          origSlotNum: s,
          origIdx: entries.length,
          vals,
          ...cls
        });
      }
    }

    const sorted = [...entries].sort((a, b) => (a.tier - b.tier) || (a.origIdx - b.origIdx));

    for (let idx = 0; idx < entries.length; idx++) {
      const destMeta = entries[idx];
      const srcEntry = sorted[idx];
      if (srcEntry.origRowNum === destMeta.origRowNum && srcEntry.origSlotNum === destMeta.origSlotNum) {
        continue;
      }
      if (srcEntry.isEmpty && destMeta.isEmpty) {
        continue;
      }
      changed = true;
      const destRowNum = destMeta.origRowNum;
      const destSlotNum = destMeta.origSlotNum;
      const cols = slotCols[destSlotNum];
      const outVals = formatRelocatedSlotValues_(srcEntry.vals, kind, isConfTab, srcEntry.isEmpty);
      const cleanVals = unescapeRelocatedSlotValuesForMemoryAndUi_(outVals, kind);

      if (!group.allRows[destRowNum - 1]) group.allRows[destRowNum - 1] = [];
      for (let k = 0; k < width; k++) {
        group.allRows[destRowNum - 1][cols.base + k] = cleanVals[k];
      }

      batchData.push({
        range: `${targetTab}!${cols.start}${destRowNum}:${cols.end}${destRowNum}`,
        values: [outVals]
      });
      relocations.push({
        fromRow: srcEntry.isEmpty ? null : srcEntry.origRowNum,
        fromSlot: srcEntry.isEmpty ? null : srcEntry.origSlotNum,
        toRow: destRowNum,
        toSlot: destSlotNum,
        tier: srcEntry.tier,
        isEmpty: srcEntry.isEmpty
      });
      slotUpdates.push(buildSlotUpdateObject_(destRowNum, destSlotNum, cleanVals, kind, isConfTab));
    }
  }

  return { changed, batchData, relocations, slotUpdates };
}

export function composeSlotRelocations_(pass1Relocations = [], pass2Relocations = []) {
  const byDest = new Map();
  for (const r of pass1Relocations) {
    byDest.set(`${r.toRow}:${r.toSlot}`, { ...r });
  }
  for (const r2 of pass2Relocations) {
    const destKey = `${r2.toRow}:${r2.toSlot}`;
    if (r2.isEmpty || !r2.fromRow || !r2.fromSlot) {
      byDest.set(destKey, { ...r2, fromRow: null, fromSlot: null, isEmpty: true });
      continue;
    }
    const prev = byDest.get(`${r2.fromRow}:${r2.fromSlot}`);
    if (prev) {
      byDest.set(destKey, {
        fromRow: prev.isEmpty ? null : prev.fromRow,
        fromSlot: prev.isEmpty ? null : prev.fromSlot,
        toRow: r2.toRow,
        toSlot: r2.toSlot,
        tier: r2.tier,
        isEmpty: prev.isEmpty
      });
    } else {
      byDest.set(destKey, { ...r2 });
    }
  }
  return Array.from(byDest.values());
}

export async function applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, group, kind, relocations) {
  if (!Array.isArray(relocations) || relocations.length === 0) return;
  try {
    const gid = await getSheetGid(sheets, sheetIdClean, targetTab);
    if (gid === null || gid === undefined) return;

    const isConfTab = targetTab === "Confirmed";
    const slotCols = getSlotColumnLayout_(kind, isConfTab);
    const width = kind === "invoice" ? (isConfTab ? 7 : 5) : 7;

    const rowSet = new Set(Array.isArray(group?.allRowNums) ? group.allRowNums : []);
    for (const r of relocations) {
      if (r.fromRow) rowSet.add(r.fromRow);
      if (r.toRow) rowSet.add(r.toRow);
    }
    const rowNums = Array.from(rowSet).filter(n => n >= 2);
    if (rowNums.length === 0) return;
    const minRow = Math.min(...rowNums);
    const maxRow = Math.max(...rowNums);

    const existingNotes = new Map();
    try {
      const notesResp = await withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: sheetIdClean,
          ranges: [`${targetTab}!A${minRow}:CL${maxRow}`],
          fields: "sheets(properties.title,data(startRow,rowData.values.note))",
        })
      );
      const gridData = notesResp?.data?.sheets?.[0]?.data?.[0];
      const startRow0 = gridData?.startRow ?? (minRow - 1);
      const anchorCols = kind === "invoice" ? [41, 48, 55] : [75, 82, 89];
      (gridData?.rowData || []).forEach((rowObj, idx) => {
        const rNum = startRow0 + idx + 1;
        const cells = rowObj?.values || [];
        for (const cIdx of anchorCols) {
          const noteVal = cells[cIdx]?.note || "";
          if (noteVal) existingNotes.set(`${rNum}:${cIdx}`, noteVal);
        }
      });
    } catch (noteReadErr) {
      console.warn(`[applySlotNoteAndFormattingRelocations_] Note read skipped on ${targetTab}:`, noteReadErr.message);
    }

    /** @type {any[]} */
    const requests = [];
    for (const rel of relocations) {
      const destCols = slotCols[rel.toSlot];
      if (!destCols) continue;
      const destRowIdx0 = rel.toRow - 1;
      const destBase = destCols.base;
      const oldDestNote = existingNotes.get(`${rel.toRow}:${destBase}`) || "";
      let newDestNote = "";
      if (!rel.isEmpty && rel.fromRow && rel.fromSlot) {
        const srcBase = slotCols[rel.fromSlot]?.base;
        if (srcBase !== undefined) {
          newDestNote = existingNotes.get(`${rel.fromRow}:${srcBase}`) || "";
        }
      }
      if (newDestNote !== oldDestNote) {
        requests.push({
          updateCells: {
            range: {
              sheetId: gid,
              startRowIndex: destRowIdx0,
              endRowIndex: destRowIdx0 + 1,
              startColumnIndex: destBase,
              endColumnIndex: destBase + 1,
            },
            rows: [{ values: [{ note: newDestNote }] }],
            fields: "note",
          },
        });
      }

      const isAutoPh = rel.tier === 2;
      requests.push({
        repeatCell: {
          range: {
            sheetId: gid,
            startRowIndex: destRowIdx0,
            endRowIndex: destRowIdx0 + 1,
            startColumnIndex: destBase,
            endColumnIndex: destBase + width,
          },
          cell: {
            userEnteredFormat: {
              textFormat: { bold: isAutoPh, underline: isAutoPh, italic: false, strikethrough: false },
            },
          },
          fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.underline,userEnteredFormat.textFormat.italic,userEnteredFormat.textFormat.strikethrough",
        },
      });

      const dateColOffset = kind === "invoice" ? 2 : 3;
      requests.push({
        repeatCell: {
          range: {
            sheetId: gid,
            startRowIndex: destRowIdx0,
            endRowIndex: destRowIdx0 + 1,
            startColumnIndex: destBase + dateColOffset,
            endColumnIndex: destBase + dateColOffset + 1,
          },
          cell: {
            userEnteredFormat: { numberFormat: { type: "DATE", pattern: "d-mmm-yy" } },
          },
          fields: "userEnteredFormat.numberFormat",
        },
      });

      if (kind === "invoice") {
        requests.push({
          repeatCell: {
            range: {
              sheetId: gid,
              startRowIndex: destRowIdx0,
              endRowIndex: destRowIdx0 + 1,
              startColumnIndex: destBase + 1,
              endColumnIndex: destBase + 2,
            },
            cell: {
              userEnteredFormat: { numberFormat: { type: "TEXT" } },
            },
            fields: "userEnteredFormat.numberFormat",
          },
        });
        if (isConfTab) {
          requests.push(
            {
              repeatCell: {
                range: {
                  sheetId: gid,
                  startRowIndex: destRowIdx0,
                  endRowIndex: destRowIdx0 + 1,
                  startColumnIndex: destBase + 5,
                  endColumnIndex: destBase + 6,
                },
                cell: {
                  userEnteredFormat: { numberFormat: { type: "CURRENCY", pattern: "[$£]#,##0.00" } },
                },
                fields: "userEnteredFormat.numberFormat",
              },
            },
            {
              repeatCell: {
                range: {
                  sheetId: gid,
                  startRowIndex: destRowIdx0,
                  endRowIndex: destRowIdx0 + 1,
                  startColumnIndex: destBase + 6,
                  endColumnIndex: destBase + 7,
                },
                cell: {
                  userEnteredFormat: { wrapStrategy: "CLIP" },
                },
                fields: "userEnteredFormat.wrapStrategy",
              },
            }
          );
        }
      }
    }

    if (requests.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests },
          _skipFormulaRecompute: true,
        })
      );
    }
  } catch (err) {
    console.warn(`[applySlotNoteAndFormattingRelocations_] Failed on ${targetTab}:`, err.message);
  }
}

export function mergeSlotBatchWrites_(...writeLists) {
  const byRange = new Map();
  const coveredCellKeys = new Set();
  const orderedEntries = [];

  for (const list of writeLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !item.range) continue;
      orderedEntries.push(item);
    }
  }

  // Track which single-cell writes are superseded by a later multi-column slot write on the same tab/row
  const slotRangeBounds = (rangeStr) => {
    const m = String(rangeStr).match(/^([^!]+)!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i);
    if (!m) return null;
    const tab = m[1].toUpperCase();
    const c1 = colLetterToNum(m[2].toUpperCase());
    const r1 = parseInt(m[3], 10);
    const c2 = m[4] ? colLetterToNum(m[4].toUpperCase()) : c1;
    const r2 = m[5] ? parseInt(m[5], 10) : r1;
    return { tab, c1, r1, c2, r2, isSingleCell: !m[4] || (c1 === c2 && r1 === r2) };
  };

  for (let i = orderedEntries.length - 1; i >= 0; i--) {
    const item = orderedEntries[i];
    const key = String(item.range).trim().toUpperCase();
    const bounds = slotRangeBounds(item.range);
    if (bounds?.isSingleCell && coveredCellKeys.has(`${bounds.tab}!${bounds.r1}:${bounds.c1}`)) {
      continue;
    }
    if (!byRange.has(key)) {
      byRange.set(key, item);
      if (bounds && !bounds.isSingleCell && bounds.r1 === bounds.r2) {
        for (let c = bounds.c1; c <= bounds.c2; c++) {
          coveredCellKeys.add(`${bounds.tab}!${bounds.r1}:${c}`);
        }
      }
    }
  }

  return Array.from(byRange.values()).reverse();
}

export function mergeSlotUpdates_(...slotUpdateLists) {
  const bySlot = new Map();
  for (const list of slotUpdateLists) {
    if (!Array.isArray(list)) continue;
    for (const u of list) {
      if (!u || !u.rowNum || !u.slotNum) continue;
      bySlot.set(`${u.rowNum}_${u.slotNum}`, u);
    }
  }
  return Array.from(bySlot.values());
}

export async function runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, group, kind, options = {}) {
  const {
    jobBudgetOrRevenue = undefined,
    masterSheetId = "",
    preloadedTolerances = null,
    skipUngroup = false,
    inMemoryOnly = false,
  } = options;
  if (!group || !Array.isArray(group.allRowNums) || group.allRowNums.length === 0 || !Array.isArray(group.allRows)) {
    return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [], clearedEmptyChildRows: [] };
  }

  const effectiveSkipUngroup = Boolean(skipUngroup || inMemoryOnly);
  const normBefore = normalizeJobSlotsInMemory_(group, targetTab, kind);

  let placeholderAdjustment = null;
  try {
    if (kind === "invoice") {
      placeholderAdjustment = await adjustJobInvoicePlaceholders_(
        sheets,
        sheetIdClean,
        targetTab,
        group.allRowNums,
        jobBudgetOrRevenue,
        masterSheetId,
        group.allRows,
        { preloadedGroup: group, preloadedTolerances, returnBatchDataOnly: true, inMemoryOnly }
      );
    } else {
      placeholderAdjustment = await adjustJobExpensePlaceholders_(
        sheets,
        sheetIdClean,
        targetTab,
        group.allRowNums,
        jobBudgetOrRevenue,
        masterSheetId,
        group.allRows,
        { preloadedGroup: group, preloadedTolerances, returnBatchDataOnly: true, inMemoryOnly }
      );
    }
  } catch (adjErr) {
    console.warn(`[runAdjustAndNormalizeJobSlots_] ${kind} placeholder adjustment failed (non-fatal):`, adjErr.message);
  }

  const normAfter = normalizeJobSlotsInMemory_(group, targetTab, kind);
  const { trailingEmptyChildRows: clearedEmptyChildRows, clearWrites: emptyChildClearWrites } =
    buildEmptyProjectChildRowClearWrites_(group, targetTab);

  if (clearedEmptyChildRows.length > 0 && !effectiveSkipUngroup) {
    await ungroupClearedProjectRowsIfNeeded_(sheets, sheetIdClean, targetTab, clearedEmptyChildRows);
  }

  const batchData = mergeSlotBatchWrites_(
    normBefore.batchData,
    placeholderAdjustment?.batchData,
    normAfter.batchData,
    emptyChildClearWrites
  );
  const isConfTab = targetTab === "Confirmed";
  const slotCols = getSlotColumnLayout_(kind, isConfTab);
  const width = kind === "invoice" ? (isConfTab ? 7 : 5) : 7;
  const relocations = composeSlotRelocations_(normBefore.relocations, normAfter.relocations);
  const seenDestKeys = new Set();
  for (const rel of relocations) {
    seenDestKeys.add(`${rel.toRow}:${rel.toSlot}`);
    const cols = slotCols[rel.toSlot];
    if (!cols) continue;
    const rowArr = group.allRows[rel.toRow - 1] || [];
    const finalVals = [];
    for (let k = 0; k < width; k++) {
      finalVals.push(rowArr[cols.base + k] ?? "");
    }
    const finalCls = classifySlotValues_(finalVals, kind, isConfTab);
    rel.tier = finalCls.tier;
    rel.isEmpty = finalCls.isEmpty;
  }
  for (const u of placeholderAdjustment?.slotUpdates || []) {
    if (!u?.rowNum || !u?.slotNum) continue;
    const destKey = `${u.rowNum}:${u.slotNum}`;
    if (seenDestKeys.has(destKey)) continue;
    const cols = slotCols[u.slotNum];
    if (!cols) continue;
    const rowArr = group.allRows[u.rowNum - 1] || [];
    const finalVals = [];
    for (let k = 0; k < width; k++) {
      finalVals.push(rowArr[cols.base + k] ?? "");
    }
    const finalCls = classifySlotValues_(finalVals, kind, isConfTab);
    if (finalCls.tier === 2) {
      relocations.push({
        fromRow: u.rowNum,
        fromSlot: u.slotNum,
        toRow: u.rowNum,
        toSlot: u.slotNum,
        tier: 2,
        isEmpty: false,
      });
      seenDestKeys.add(destKey);
    }
  }
  const normalizedSlots = mergeSlotUpdates_(
    normBefore.slotUpdates,
    placeholderAdjustment?.slotUpdates,
    normAfter.slotUpdates
  );

  return {
    placeholderAdjustment,
    batchData,
    relocations,
    normalizedSlots,
    clearedEmptyChildRows,
    changed: Boolean(normBefore.changed || normAfter.changed || (placeholderAdjustment?.batchData?.length > 0) || emptyChildClearWrites.length > 0)
  };
}

export async function adjustJobInvoicePlaceholders_(sheets, sheetIdClean, targetTab, rowNums, jobRevenue, passedMasterSheetId, cachedAllRows = null, options = {}) {
  const resolvedOptions =
    !Array.isArray(cachedAllRows) && cachedAllRows && typeof cachedAllRows === "object"
      ? { ...cachedAllRows, ...options }
      : options || {};
  const effectiveCachedRows = Array.isArray(cachedAllRows) ? cachedAllRows : null;
  const { preloadedGroup = null, preloadedTolerances = null, returnBatchDataOnly = false, inMemoryOnly = false } = resolvedOptions;
  try {
    const group =
      preloadedGroup || (await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, rowNums, effectiveCachedRows));
    if (!group || group.allRowNums.length === 0) return null;

    const { parentRowNum, allRowNums, parentRow, allRows } = group;
    const isRetainer = isFixedScheduleRetainer(parentRow); // AJ = 35 (fixed-schedule retainers only; variable retainers use single-period slot rules)
    const isConfTab = targetTab === "Confirmed";

    const slotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    };

    let effectiveRev = typeof jobRevenue === "number" ? jobRevenue : parseFloat(String(jobRevenue ?? "").replace(/[£$€,\s]/g, ""));
    if (effectiveRev === undefined || effectiveRev === null || isNaN(effectiveRev)) {
      effectiveRev = parseFloat(String(parentRow[32] || "0").replace(/[£$€,\s]/g, "")) || 0; // AG = 32
    }
    const parentRechgd = isConfTab ? (parseFloat(String(parentRow[17] || "0").replace(/[£$€,\s]/g, "")) || 0) : 0; // R = 17
    const effectiveBillable = Math.round(((effectiveRev || 0) + parentRechgd) * 100) / 100;

    if (isConfTab && isRetainer) {
      const hasExplicitRevenue =
        jobRevenue !== undefined && jobRevenue !== null && String(jobRevenue).trim() !== "";
      if (!hasExplicitRevenue) {
        return null;
      }
      if (effectiveRev > 0) {
        const childDates = allRowNums
          .slice(1)
          .map((rn) => parseSheetDate(allRows[rn - 1]?.[43]))
          .filter(Boolean);
        const intervalMonths = retDetectIntervalMonths(childDates, parentRow[35]) || 1;
        const batchData = [];
        const slotUpdates = [];
        for (const rNum of allRowNums) {
          const rowArr = allRows[rNum - 1] || [];
          const amt = parseFloat(String(rowArr[41] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
          const ref = String(rowArr[42] ?? "").trim();
          const sent = String(rowArr[43] ?? "").trim();
          const days = String(rowArr[44] ?? "").trim();
          const st = String(rowArr[45] ?? "").trim();
          const rech1 = parseFloat(String(rowArr[46] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
          const cm1 = String(rowArr[47] ?? "").trim();
          const targetGross = Math.round((effectiveRev * intervalMonths + rech1) * 100) / 100;
          const isPlaceholderRow = !ref || isPlaceholderInvoice(ref, st);
          const isSentOrPaid = ["sent", "paid"].includes(st.toLowerCase());
          if (isPlaceholderRow && !isSentOrPaid && (amt > 0 || sent) && Math.abs(amt - targetGross) > 0.005) {
            if (allRows[rNum - 1]) allRows[rNum - 1][41] = targetGross;
            batchData.push({
              range: `${targetTab}!AP${rNum}`,
              values: [[targetGross]]
            });
            slotUpdates.push({
              rowNum: rNum,
              slotNum: 1,
              amount: String(targetGross),
              ref,
              sentDate: sent,
              daysToPay: days,
              status: st,
              ofWhichRechgd: rech1 > 0 ? String(rech1) : "",
              costMonth: cm1
            });
          }
        }
        if (batchData.length > 0) {
          if (!returnBatchDataOnly) {
            await withRetry(() =>
              sheets.spreadsheets.values.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: { valueInputOption: "RAW", data: batchData }
              })
            );
          }
          return { rowNum: slotUpdates[0].rowNum, slotNum: 1, amount: effectiveRev, cleared: false, slotUpdates, batchData };
        }
      }
      return null;
    }

    if (!isConfTab && isRetainer) {
      const slotInfos = [];
      const autoPlaceholders = [];
      let nonAutoCount = 0;
      for (let s = 1; s <= 3; s++) {
        const base = s === 1 ? 41 : s === 2 ? 48 : 55;
        const amt = parseFloat(String(parentRow[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
        const ref = String(parentRow[base + 1] || "").trim();
        const sent = String(parentRow[base + 2] || "").trim();
        const days = String(parentRow[base + 3] || "").trim();
        const st = String(parentRow[base + 4] || "").trim();
        const isEmpty = !ref && Math.abs(amt) < 0.005;
        const isAuto = isAutoInvoicePlaceholderRef_(ref);
        if (!isEmpty && !isAuto) nonAutoCount++;
        const info = { rowNum: parentRowNum, slotNum: s, base, amt, ref, sent, days, st, isEmpty, isAuto };
        slotInfos.push(info);
        if (isAuto) autoPlaceholders.push(info);
      }

      const batchData = [];
      const slotUpdates = [];
      const clearPipeRetainerAutoSlot_ = (sl) => {
        const cols = slotCols[sl.slotNum];
        if (!allRows[sl.rowNum - 1]) allRows[sl.rowNum - 1] = [];
        for (let colOff = 0; colOff < 5; colOff++) allRows[sl.rowNum - 1][sl.base + colOff] = "";
        batchData.push({
          range: `${targetTab}!${cols.a}${sl.rowNum}:${cols.st}${sl.rowNum}`,
          values: [["", "", "", "", ""]]
        });
        slotUpdates.push({
          rowNum: sl.rowNum,
          slotNum: sl.slotNum,
          amount: "",
          ref: "",
          sentDate: "",
          daysToPay: "",
          status: ""
        });
      };

      if (nonAutoCount > 0 || effectiveRev <= 0.01) {
        for (const p of autoPlaceholders) clearPipeRetainerAutoSlot_(p);
        if (batchData.length > 0) {
          if (!returnBatchDataOnly) {
            await withRetry(() =>
              sheets.spreadsheets.values.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: { valueInputOption: "RAW", data: batchData }
              })
            );
          }
          return { rowNum: autoPlaceholders[0].rowNum, slotNum: autoPlaceholders[0].slotNum, amount: 0, cleared: true, slotUpdates, batchData };
        }
        return null;
      }

      let tols = preloadedTolerances;
      if (!tols) {
        const masterId = passedMasterSheetId || await resolveMasterSheetIdForClient_(sheets, sheetIdClean);
        tols = masterId ? await getToleranceValues(sheets, masterId) : {
          retainerInvoiceDay: 28,
          defaultDaysToPay: 30
        };
      }
      const parsedRetDay = parseInt(tols?.retainerInvoiceDay, 10);
      const retDay = !isNaN(parsedRetDay) && parsedRetDay > 0 ? parsedRetDay : 28;
      const parsedDefDays = parseInt(String(tols?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
      const defDays = !isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;

      const rawStartDate = parentRow[37];
      const startDate = rawStartDate ? parseSheetDate(rawStartDate) : new Date();
      const slot1 = slotInfos[0];
      const parsedInvSend = slot1.sent ? parseSheetDate(slot1.sent) : null;
      const isValidInvSend = parsedInvSend instanceof Date && !isNaN(parsedInvSend.getTime());
      const startYm = startDate instanceof Date && !isNaN(startDate.getTime())
        ? startDate.getFullYear() * 12 + startDate.getMonth()
        : -1;
      const sendYm = isValidInvSend ? parsedInvSend.getFullYear() * 12 + parsedInvSend.getMonth() : -1;

      let anchorDate;
      if (isValidInvSend && (!slot1.isAuto || (startYm !== -1 && sendYm >= startYm))) {
        anchorDate = new Date(parsedInvSend.getTime());
      } else {
        const baseDate = startDate instanceof Date && !isNaN(startDate.getTime()) ? startDate : new Date();
        const maxDaysInMonth = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 0).getDate();
        anchorDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), Math.min(retDay, maxDaysInMonth));
      }
      const now = new Date();
      const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      if (anchorDate < currentMonthStart) {
        anchorDate = new Date(now.getFullYear(), now.getMonth(), 5);
      }

      const targetAmt = Math.round(effectiveRev * 100) / 100;
      const targetRef = slot1.isAuto && slot1.ref ? slot1.ref : generateAutoPlaceholderRef_("PLACE-INV");
      const targetSent = toSheetDateFormat(anchorDate);
      const parsedSlotDays = parseInt(String(slot1.days || "").replace(/[^\d-]/g, ""), 10);
      const targetDays = !isNaN(parsedSlotDays) && parsedSlotDays > 0 && parsedSlotDays <= 365 ? parsedSlotDays : defDays;
      const currentSentNorm = slot1.sent ? toSheetDateFormat(slot1.sent) : "";

      const slot1Changed =
        Math.abs(slot1.amt - targetAmt) > 0.01 ||
        slot1.ref !== targetRef ||
        currentSentNorm !== targetSent ||
        String(slot1.days) !== String(targetDays) ||
        slot1.st !== "";

      if (slot1Changed) {
        const cols1 = slotCols[1];
        const rowVals = [targetAmt, targetRef, targetSent, targetDays, ""];
        if (!allRows[parentRowNum - 1]) allRows[parentRowNum - 1] = [];
        for (let colOff = 0; colOff < rowVals.length; colOff++) {
          allRows[parentRowNum - 1][41 + colOff] = rowVals[colOff];
        }
        batchData.push({
          range: `${targetTab}!${cols1.a}${parentRowNum}:${cols1.st}${parentRowNum}`,
          values: [rowVals]
        });
        slotUpdates.push({
          rowNum: parentRowNum,
          slotNum: 1,
          amount: String(targetAmt),
          ref: targetRef,
          sentDate: targetSent,
          daysToPay: String(targetDays),
          status: ""
        });
      }

      for (let idx = 1; idx < slotInfos.length; idx++) {
        if (slotInfos[idx].isAuto) {
          clearPipeRetainerAutoSlot_(slotInfos[idx]);
        }
      }

      if (batchData.length > 0) {
        if (!returnBatchDataOnly) {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: { valueInputOption: "RAW", data: batchData }
            })
          );
        }
        return { rowNum: parentRowNum, slotNum: 1, amount: targetAmt, cleared: false, slotUpdates, batchData };
      }
      return null;
    }

    let realInvoicedTotal = 0;
    let realCount = 0;
    let manualPlaceholdersTotal = 0;
    let manualCount = 0;
    let latestRealDate = null;
    let allocatedRechgdOnNonAuto = 0;
    const autoPlaceholders = [];
    const emptySlots = [];
    let parentEmptyCount = 0;

    for (const rNum of allRowNums) {
      const rowArr = allRows[rNum - 1] || [];
      for (let s = 1; s <= 3; s++) {
        const base = s === 1 ? 41 : s === 2 ? 48 : 55; // AP=41, AW=48, BD=55
        const amt = parseFloat(String(rowArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
        const ref = String(rowArr[base + 1] || "").trim();
        const sent = String(rowArr[base + 2] || "").trim();
        const days = String(rowArr[base + 3] || "").trim();
        const st = String(rowArr[base + 4] || "").trim();
        const rech = isConfTab ? (parseFloat(String(rowArr[base + 5] || "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
        const cm = isConfTab ? String(rowArr[base + 6] || "").trim() : "";

        const isEmpty = !ref && Math.abs(amt) < 0.005 && Math.abs(rech) < 0.005;
        const isAuto = isAutoInvoicePlaceholderRef_(ref);
        const isManualPlaceholder = !ref && (Math.abs(amt) >= 0.005 || Math.abs(rech) >= 0.005);

        if (isEmpty) {
          emptySlots.push({ rowNum: rNum, slotNum: s, currentAmount: 0, isAuto: false, currentRef: "", currentSent: sent, currentDays: days, currentCostMonth: "" });
          if (rNum === parentRowNum) parentEmptyCount++;
        } else if (isAuto) {
          const slotObj = { rowNum: rNum, slotNum: s, currentAmount: amt, isAuto: true, currentRef: ref, currentSent: sent, currentDays: days, currentCostMonth: cm };
          autoPlaceholders.push(slotObj);
        } else if (isManualPlaceholder) {
          // Manual placeholders (amt > 0, blank Ref) are preserved untouched; their amounts and slot count reduce the remaining automatic gap
          manualPlaceholdersTotal += amt;
          allocatedRechgdOnNonAuto += rech;
          manualCount++;
          const slotDate = sent ? parseSheetDate(sent) : null;
          if (slotDate instanceof Date && !isNaN(slotDate.getTime()) && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
            latestRealDate = slotDate;
          }
        } else {
          realInvoicedTotal += amt;
          allocatedRechgdOnNonAuto += rech;
          realCount++;
          const slotDate = sent ? parseSheetDate(sent) : null;
          if (slotDate instanceof Date && !isNaN(slotDate.getTime()) && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
            latestRealDate = slotDate;
          }
        }
      }
    }

    // Order available slots by physical sheet position (earliest row & slot first) so holes are always filled before trailing slots
    const availableSlots = [...autoPlaceholders, ...emptySlots].sort(
      (a, b) => (a.rowNum - b.rowNum) || (a.slotNum - b.slotNum)
    );

    if (effectiveBillable > 0) {
      const remainingToInvoice = Math.max(0, Math.round((effectiveBillable - realInvoicedTotal - manualPlaceholdersTotal) * 100) / 100);

      if (remainingToInvoice > 0.01) {
        let tols = preloadedTolerances;
        if (!tols) {
          const masterId = passedMasterSheetId || await resolveMasterSheetIdForClient_(sheets, sheetIdClean);
          tols = masterId ? await getToleranceValues(sheets, masterId) : {
            invoiceLogicMode: "50-50",
            retainerInvoiceDay: 28,
            defaultDaysToPay: 30
          };
        }

        const rawStartDate = parentRow[37]; // AL = 37
        const rawEndDate = parentRow[38];   // AM = 38
        const startDate = rawStartDate ? parseSheetDate(rawStartDate) : new Date();
        const endDate = rawEndDate ? parseSheetDate(rawEndDate) : startDate;

        const remainingRechgdToAllocate = isConfTab
          ? Math.max(0, Math.min(remainingToInvoice, Math.round((parentRechgd - allocatedRechgdOnNonAuto) * 100) / 100))
          : 0;
        const remainingNonRechgd = Math.max(0, Math.round((remainingToInvoice - remainingRechgdToAllocate) * 100) / 100);

        const occupiedNonAutoCount = realCount + manualCount;
        const allocations = remainingNonRechgd > 0
          ? calculateRevenueSplit(
            remainingNonRechgd,
            tols.invoiceLogicMode || "50-50",
            startDate,
            endDate,
            tols.retainerInvoiceDay || 28,
            occupiedNonAutoCount,
            latestRealDate
          )
          : [{ date: endDate || startDate, amt: 0 }];

        if (remainingRechgdToAllocate > 0 && allocations.length > 0) {
          allocations[allocations.length - 1].amt =
            Math.round(((allocations[allocations.length - 1].amt || 0) + remainingRechgdToAllocate) * 100) / 100;
        }

        // Bump past calculated placeholder dates to the 5th of the current month to match GAS runInvoiceSheetAudit_
        const now = new Date();
        const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const targetFifth = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations.forEach(alloc => {
          if (alloc.date instanceof Date && !isNaN(alloc.date.getTime()) && alloc.date < currentMonthStart) {
            alloc.date = targetFifth;
          }
        });

        const daysToPayVal = resolveZeroSafeDaysToPay(tols.defaultDaysToPay, 30);
        let newChildRowCreated = false;
        let newChildRowNum = null;
        const batchData = [];

        // If we need more slots than available and all 3 parent slots are occupied, create a new child row just like GAS
        if (allocations.length > availableSlots.length && parentEmptyCount === 0 && isConfTab) {
          try {
            const childResult = await insertChildJobRow_(
              sheets,
              sheetIdClean,
              group.lastRowNum,
              String(parentRow[0] || "").trim(),
              String(parentRow[1] || "").trim(),
              { cachedAllRows: allRows, deferValueWrites: true, tabName: targetTab, inMemoryOnly }
            );
            newChildRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
            if (typeof childResult === "object" && Array.isArray(childResult.valueUpdates)) {
              batchData.push(...childResult.valueUpdates);
            }
            newChildRowCreated = true;
            if (!group.allRowNums.includes(newChildRowNum)) group.allRowNums.push(newChildRowNum);
            if (!allRows[newChildRowNum - 1]) {
              allRows[newChildRowNum - 1] = [String(parentRow[0] || "").trim(), String(parentRow[1] || "").trim()];
            }
            for (let s = 1; s <= 3; s++) {
              availableSlots.push({ rowNum: newChildRowNum, slotNum: s, currentAmount: 0, isAuto: false, currentRef: "", currentSent: "", currentDays: "", currentCostMonth: "" });
            }
          } catch (childErr) {
            console.warn("adjustJobInvoicePlaceholders_ child row creation skipped:", childErr.message);
          }
        }

        const slotsToUse = Math.min(allocations.length, availableSlots.length);
        const slotUpdates = [];
        const keptAutoRefs = new Set(
          availableSlots.slice(0, slotsToUse).filter(t => t.isAuto && t.currentRef).map(t => t.currentRef)
        );
        const spareAutoRefs = autoPlaceholders.map(p => p.currentRef).filter(r => r && !keptAutoRefs.has(r));

        for (let k = 0; k < slotsToUse; k++) {
          const target = availableSlots[k];
          const cols = slotCols[target.slotNum];
          let amountToWrite = allocations[k].amt;
          if (k === slotsToUse - 1 && allocations.length > slotsToUse) {
            for (let j = k + 1; j < allocations.length; j++) amountToWrite += allocations[j].amt;
            amountToWrite = Math.round(amountToWrite * 100) / 100;
          }
          // Preserve existing PLACE-INV reference when updating in-place or shifting into an earlier empty slot
          const autoRef = (target.isAuto && target.currentRef)
            ? target.currentRef
            : (spareAutoRefs.shift() || generateAutoPlaceholderRef_("PLACE-INV"));
          const sentDate = toSheetDateFormat(allocations[k].date);
          const parsedExistingDays = parseInt(String(target.currentDays || "").replace(/[^\d-]/g, ""), 10);
          const effectiveDays = (!isNaN(parsedExistingDays) && parsedExistingDays > 0 && parsedExistingDays <= 365) ? parsedExistingDays : daysToPayVal;
          const isFinalPlaceholder = k === slotsToUse - 1;
          const rechVal = (isConfTab && isFinalPlaceholder && remainingRechgdToAllocate > 0) ? remainingRechgdToAllocate : "";
          const cmVal = (isConfTab && isFinalPlaceholder && remainingRechgdToAllocate > 0 && target.isAuto) ? (target.currentCostMonth || "") : "";
          const rowVals = isConfTab
            ? [amountToWrite, autoRef, sentDate, effectiveDays, "", rechVal, cmVal]
            : [amountToWrite, autoRef, sentDate, effectiveDays, ""];

          if (!allRows[target.rowNum - 1]) allRows[target.rowNum - 1] = [];
          const targetBase = target.slotNum === 1 ? 41 : target.slotNum === 2 ? 48 : 55;
          for (let colOff = 0; colOff < rowVals.length; colOff++) {
            allRows[target.rowNum - 1][targetBase + colOff] = rowVals[colOff];
          }

          batchData.push({
            range: isConfTab
              ? `${targetTab}!${cols.a}${target.rowNum}:${cols.cm}${target.rowNum}`
              : `${targetTab}!${cols.a}${target.rowNum}:${cols.st}${target.rowNum}`,
            values: [rowVals]
          });
          slotUpdates.push({
            rowNum: target.rowNum,
            slotNum: target.slotNum,
            amount: String(amountToWrite),
            ref: autoRef,
            sentDate,
            daysToPay: String(effectiveDays),
            status: "",
            ...(isConfTab ? { ofWhichRechgd: rechVal !== "" ? String(rechVal) : "", costMonth: cmVal } : {})
          });
        }

        // Clear any surplus auto placeholders beyond slotsToUse
        for (let k = slotsToUse; k < availableSlots.length; k++) {
          const extra = availableSlots[k];
          if (extra.isAuto) {
            const extraCols = slotCols[extra.slotNum];
            const emptyVals = isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""];
            if (!allRows[extra.rowNum - 1]) allRows[extra.rowNum - 1] = [];
            const extraBase = extra.slotNum === 1 ? 41 : extra.slotNum === 2 ? 48 : 55;
            for (let colOff = 0; colOff < emptyVals.length; colOff++) {
              allRows[extra.rowNum - 1][extraBase + colOff] = "";
            }
            batchData.push({
              range: isConfTab
                ? `${targetTab}!${extraCols.a}${extra.rowNum}:${extraCols.cm}${extra.rowNum}`
                : `${targetTab}!${extraCols.a}${extra.rowNum}:${extraCols.st}${extra.rowNum}`,
              values: [emptyVals]
            });
            slotUpdates.push({
              rowNum: extra.rowNum,
              slotNum: extra.slotNum,
              amount: "",
              ref: "",
              sentDate: "",
              daysToPay: "",
              status: "",
              ...(isConfTab ? { ofWhichRechgd: "", costMonth: "" } : {})
            });
          }
        }

        if (batchData.length > 0 && !returnBatchDataOnly) {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: { valueInputOption: "RAW", data: batchData }
            })
          );
        }

        if (availableSlots.length > 0) {
          return {
            rowNum: availableSlots[0].rowNum,
            slotNum: availableSlots[0].slotNum,
            amount: allocations[0]?.amt || remainingToInvoice,
            cleared: false,
            slotUpdates,
            batchData,
            newChildRowCreated,
            newChildRow: newChildRowNum
          };
        }
      } else {
        // Clear all auto placeholders when remaining gap is 0
        const batchData = [];
        const slotUpdates = [];
        for (const p of autoPlaceholders) {
          const cols = slotCols[p.slotNum];
          const emptyVals = isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""];
          if (!allRows[p.rowNum - 1]) allRows[p.rowNum - 1] = [];
          const pBase = p.slotNum === 1 ? 41 : p.slotNum === 2 ? 48 : 55;
          for (let colOff = 0; colOff < emptyVals.length; colOff++) {
            allRows[p.rowNum - 1][pBase + colOff] = "";
          }
          batchData.push({
            range: isConfTab
              ? `${targetTab}!${cols.a}${p.rowNum}:${cols.cm}${p.rowNum}`
              : `${targetTab}!${cols.a}${p.rowNum}:${cols.st}${p.rowNum}`,
            values: [emptyVals]
          });
          slotUpdates.push({
            rowNum: p.rowNum,
            slotNum: p.slotNum,
            amount: "",
            ref: "",
            sentDate: "",
            daysToPay: "",
            status: "",
            ...(isConfTab ? { ofWhichRechgd: "", costMonth: "" } : {})
          });
        }
        if (batchData.length > 0) {
          if (!returnBatchDataOnly) {
            await withRetry(() =>
              sheets.spreadsheets.values.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: { valueInputOption: "RAW", data: batchData }
              })
            );
          }
          return { rowNum: autoPlaceholders[0].rowNum, slotNum: autoPlaceholders[0].slotNum, amount: 0, cleared: true, slotUpdates, batchData };
        }
      }
    }
  } catch (err) {
    console.warn("adjustJobInvoicePlaceholders_ error (non-fatal):", err.message);
  }
  return null;
}

export async function adjustJobExpensePlaceholders_(sheets, sheetIdClean, targetTab, rowNums, jobBudget, passedMasterSheetId, cachedAllRows = null, options = {}) {
  const resolvedOptions =
    !Array.isArray(cachedAllRows) && cachedAllRows && typeof cachedAllRows === "object"
      ? { ...cachedAllRows, ...options }
      : options || {};
  const effectiveCachedRows = Array.isArray(cachedAllRows) ? cachedAllRows : null;
  const { preloadedGroup = null, preloadedTolerances = null, returnBatchDataOnly = false, inMemoryOnly = false } = resolvedOptions;
  try {
    const group =
      preloadedGroup || (await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, rowNums, effectiveCachedRows));
    if (!group || group.allRowNums.length === 0) return null;

    const { parentRowNum, allRowNums, parentRow, allRows } = group;
    const isRetainer = isFixedScheduleRetainer(parentRow); // AJ = 35 (variable retainers aggregate parent + overflow children)

    const slotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
    };

    let effectiveBudget = jobBudget;
    if (effectiveBudget === undefined || effectiveBudget === null || isNaN(effectiveBudget)) {
      effectiveBudget = parseFloat(String(parentRow[33] || "0").replace(/[£$€,\s]/g, "")) || 0; // AH = 33
    }
    const parentVat = String(parentRow[34] || "").trim() || "No"; // AI = 34

    if (targetTab === "Confirmed" && isRetainer) {
      const batchData = [];
      const slotUpdates = [];
      let confirmedRetTols = preloadedTolerances;
      const startDateParent = parentRow[37] ? parseSheetDate(parentRow[37]) : new Date();
      for (const rNum of allRowNums) {
        if (rNum === parentRowNum) continue;
        const rowArr = allRows[rNum - 1] || [];
        let rowRealAndManual = 0;
        const rowAutos = [];
        const rowEmptySlots = [];
        for (let s = 1; s <= 3; s++) {
          const base = s === 1 ? 75 : s === 2 ? 82 : 89;
          const desc = String(rowArr[base] || "").trim();
          const amt = parseFloat(String(rowArr[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
          const vatVal = String(rowArr[base + 2] || "").trim();
          const dtVal = String(rowArr[base + 3] || "").trim();
          const dpVal = String(rowArr[base + 4] || "").trim();
          const st = String(rowArr[base + 5] || "").trim();
          const id = String(rowArr[base + 6] || "").trim();
          const isEmpty = !desc && !id && Math.abs(amt) < 0.005;
          const isAuto = isAutoExpensePlaceholderId_(id) || (!id && /^placeholder/i.test(desc));
          if (isAuto) {
            rowAutos.push({ rowNum: rNum, slotNum: s, desc, amt, vatVal, dtVal, dpVal, st, id });
          } else if (isEmpty) {
            rowEmptySlots.push({ rowNum: rNum, slotNum: s, vatVal, dpVal });
          } else if (Math.abs(amt) >= 0.005) {
            rowRealAndManual += amt;
          }
        }
        const rowGap = Math.max(0, Math.round((effectiveBudget - rowRealAndManual) * 100) / 100);
        if (rowAutos.length === 0) {
          const rowInvAmt = parseFloat(String(rowArr[41] || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (effectiveBudget > 0 && rowInvAmt > 0 && rowGap > 0.01 && rowEmptySlots.length > 0) {
            if (!confirmedRetTols) {
              const masterId = passedMasterSheetId || await resolveMasterSheetIdForClient_(sheets, sheetIdClean);
              confirmedRetTols = masterId ? await getToleranceValues(sheets, masterId) : {
                retainerExpenseDay: 28,
                defaultDaysToPay: 30,
              };
            }
            const parsedExpDay = parseInt(confirmedRetTols?.retainerExpenseDay, 10);
            const expDay = !isNaN(parsedExpDay) && parsedExpDay > 0 ? parsedExpDay : 28;
            const parsedDefDays = parseInt(String(confirmedRetTols?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
            const defDays = !isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;

            const rawInv1Send = rowArr[43];
            const parsedInv1Send = rawInv1Send ? parseSheetDate(rawInv1Send) : null;
            const isValidInv1Send = parsedInv1Send instanceof Date && !isNaN(parsedInv1Send.getTime());
            const startYm = startDateParent instanceof Date && !isNaN(startDateParent.getTime())
              ? startDateParent.getFullYear() * 12 + startDateParent.getMonth()
              : -1;
            const sendYm = isValidInv1Send ? parsedInv1Send.getFullYear() * 12 + parsedInv1Send.getMonth() : -1;

            let invDateSource;
            if (isValidInv1Send && (startYm === -1 || sendYm >= startYm)) {
              invDateSource = new Date(parsedInv1Send.getTime());
            } else {
              const baseDate = startDateParent instanceof Date && !isNaN(startDateParent.getTime()) ? startDateParent : new Date();
              invDateSource = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
            }
            const maxDaysInMonth = new Date(invDateSource.getFullYear(), invDateSource.getMonth() + 1, 0).getDate();
            invDateSource.setDate(Math.min(expDay, maxDaysInMonth));

            const now = new Date();
            const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
            if (invDateSource < currentMonthStart) {
              invDateSource = new Date(now.getFullYear(), now.getMonth(), 5);
            }

            const target = rowEmptySlots[0];
            const cols = slotCols[target.slotNum];
            const rowVat = String(rowArr[34] || "").trim() || parentVat;
            const targetVat =
              target.vatVal === "Yes" || target.vatVal === "No"
                ? target.vatVal
                : resolveDirectCostPlaceholderVat({
                    defaultDirectCostVat: confirmedRetTols?.defaultDirectCostVat,
                    jobVat: rowVat,
                  });
            const targetDt = toSheetDateFormat(invDateSource);
            const parsedExistingDp = parseInt(String(target.dpVal || "").replace(/[^\d-]/g, ""), 10);
            const targetDp = !isNaN(parsedExistingDp) && parsedExistingDp > 0 && parsedExistingDp <= 365 ? parsedExistingDp : defDays;
            const targetId = generateAutoPlaceholderRef_("PLACE-EXP");
            const targetDesc = "Placeholder Entry - Retainer Direct Cost";
            const rowVals = [targetDesc, rowGap, targetVat, targetDt, targetDp, "", targetId];
            const expBase = target.slotNum === 1 ? 75 : target.slotNum === 2 ? 82 : 89;
            if (!allRows[rNum - 1]) allRows[rNum - 1] = [];
            for (let colOff = 0; colOff < rowVals.length; colOff++) {
              allRows[rNum - 1][expBase + colOff] = rowVals[colOff];
            }
            batchData.push({
              range: `${targetTab}!${cols.d}${rNum}:${cols.id}${rNum}`,
              values: [rowVals],
            });
            slotUpdates.push({
              rowNum: rNum,
              slotNum: target.slotNum,
              description: targetDesc,
              amount: String(rowGap),
              vat: targetVat,
              date: targetDt,
              daysToPay: String(targetDp),
              status: "",
              transactionId: targetId,
            });
          }
          continue;
        }
        for (let idx = 0; idx < rowAutos.length; idx++) {
          const autoSlot = rowAutos[idx];
          const cols = slotCols[autoSlot.slotNum];
          if (idx === 0 && rowGap > 0.01) {
            if (Math.abs(autoSlot.amt - rowGap) > 0.01) {
              const expBase = autoSlot.slotNum === 1 ? 75 : autoSlot.slotNum === 2 ? 82 : 89;
              if (allRows[rNum - 1]) allRows[rNum - 1][expBase + 1] = rowGap;
              batchData.push({
                range: `${targetTab}!${cols.a}${rNum}`,
                values: [[rowGap]]
              });
              slotUpdates.push({
                rowNum: rNum,
                slotNum: autoSlot.slotNum,
                description: autoSlot.desc,
                amount: String(rowGap),
                vat: autoSlot.vatVal,
                date: autoSlot.dtVal,
                daysToPay: autoSlot.dpVal,
                status: autoSlot.st,
                transactionId: autoSlot.id
              });
            }
          } else {
            const expBase = autoSlot.slotNum === 1 ? 75 : autoSlot.slotNum === 2 ? 82 : 89;
            if (!allRows[rNum - 1]) allRows[rNum - 1] = [];
            for (let colOff = 0; colOff < 7; colOff++) allRows[rNum - 1][expBase + colOff] = "";
            batchData.push({
              range: `${targetTab}!${cols.d}${rNum}:${cols.id}${rNum}`,
              values: [["", "", "", "", "", "", ""]]
            });
            slotUpdates.push({
              rowNum: rNum,
              slotNum: autoSlot.slotNum,
              description: "",
              amount: "",
              vat: "",
              date: "",
              daysToPay: "",
              status: "",
              transactionId: ""
            });
          }
        }
      }
      if (batchData.length > 0) {
        if (!returnBatchDataOnly) {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: { valueInputOption: "RAW", data: batchData }
            })
          );
        }
        return {
          rowNum: slotUpdates[0].rowNum,
          slotNum: slotUpdates[0].slotNum,
          amount: parseFloat(slotUpdates[0].amount) || 0,
          cleared: !slotUpdates[0].amount,
          slotUpdates,
          batchData
        };
      }
      return null;
    }

    if (targetTab === "Pipeline" && isRetainer) {
      const slotInfos = [];
      const autoPlaceholders = [];
      let nonAutoTotal = 0;
      for (let s = 1; s <= 3; s++) {
        const base = s === 1 ? 75 : s === 2 ? 82 : 89;
        const desc = String(parentRow[base] || "").trim();
        const amt = parseFloat(String(parentRow[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
        const vatVal = String(parentRow[base + 2] || "").trim();
        const dtVal = String(parentRow[base + 3] || "").trim();
        const dpVal = String(parentRow[base + 4] || "").trim();
        const st = String(parentRow[base + 5] || "").trim();
        const id = String(parentRow[base + 6] || "").trim();
        const isEmpty = !desc && !id && Math.abs(amt) < 0.005;
        const isAuto = isAutoExpensePlaceholderId_(id) || (!id && /^placeholder/i.test(desc));
        if (!isEmpty && !isAuto && Math.abs(amt) >= 0.005) {
          nonAutoTotal += amt;
        }
        const info = { rowNum: parentRowNum, slotNum: s, base, desc, amt, vatVal, dtVal, dpVal, st, id, isEmpty, isAuto };
        slotInfos.push(info);
        if (isAuto) autoPlaceholders.push(info);
      }

      const batchData = [];
      const slotUpdates = [];
      const clearPipeRetainerExpAutoSlot_ = (sl) => {
        const cols = slotCols[sl.slotNum];
        if (!allRows[sl.rowNum - 1]) allRows[sl.rowNum - 1] = [];
        for (let colOff = 0; colOff < 7; colOff++) allRows[sl.rowNum - 1][sl.base + colOff] = "";
        batchData.push({
          range: `${targetTab}!${cols.d}${sl.rowNum}:${cols.id}${sl.rowNum}`,
          values: [["", "", "", "", "", "", ""]]
        });
        slotUpdates.push({
          rowNum: sl.rowNum,
          slotNum: sl.slotNum,
          description: "",
          amount: "",
          vat: "",
          date: "",
          daysToPay: "",
          status: "",
          transactionId: ""
        });
      };

      const gapNeeded = Math.max(0, Math.round((effectiveBudget - nonAutoTotal) * 100) / 100);
      if (gapNeeded <= 0.01) {
        for (const p of autoPlaceholders) clearPipeRetainerExpAutoSlot_(p);
        if (batchData.length > 0) {
          if (!returnBatchDataOnly) {
            await withRetry(() =>
              sheets.spreadsheets.values.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: { valueInputOption: "RAW", data: batchData }
              })
            );
          }
          return { rowNum: autoPlaceholders[0].rowNum, slotNum: autoPlaceholders[0].slotNum, amount: 0, cleared: true, slotUpdates, batchData };
        }
        return null;
      }

      const target = slotInfos.find((s) => s.isAuto) || slotInfos.find((s) => s.isEmpty);
      if (!target) return null;

      let tols = preloadedTolerances;
      if (!tols) {
        const masterId = passedMasterSheetId || await resolveMasterSheetIdForClient_(sheets, sheetIdClean);
        tols = masterId ? await getToleranceValues(sheets, masterId) : {
          retainerExpenseDay: 28,
          defaultDaysToPay: 30
        };
      }
      const parsedExpDay = parseInt(tols?.retainerExpenseDay, 10);
      const expDay = !isNaN(parsedExpDay) && parsedExpDay > 0 ? parsedExpDay : 28;
      const parsedDefDays = parseInt(String(tols?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
      const defDays = !isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;

      const rawStartDate = parentRow[37];
      const startDate = rawStartDate ? parseSheetDate(rawStartDate) : new Date();
      const rawInv1Send = parentRow[43];
      const parsedInv1Send = rawInv1Send ? parseSheetDate(rawInv1Send) : null;
      const isValidInv1Send = parsedInv1Send instanceof Date && !isNaN(parsedInv1Send.getTime());
      const startYm = startDate instanceof Date && !isNaN(startDate.getTime())
        ? startDate.getFullYear() * 12 + startDate.getMonth()
        : -1;
      const sendYm = isValidInv1Send ? parsedInv1Send.getFullYear() * 12 + parsedInv1Send.getMonth() : -1;

      let invDateSource;
      if (isValidInv1Send && (startYm === -1 || sendYm >= startYm)) {
        invDateSource = new Date(parsedInv1Send.getTime());
      } else {
        const baseDate = startDate instanceof Date && !isNaN(startDate.getTime()) ? startDate : new Date();
        invDateSource = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
      }
      const maxDaysInMonth = new Date(invDateSource.getFullYear(), invDateSource.getMonth() + 1, 0).getDate();
      invDateSource.setDate(Math.min(expDay, maxDaysInMonth));

      const now = new Date();
      const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      if (invDateSource < currentMonthStart) {
        invDateSource = new Date(now.getFullYear(), now.getMonth(), 5);
      }

      const targetDesc = "Placeholder Entry - Retainer Direct Cost";
      const targetAmt = gapNeeded;
      const targetVat =
        target.vatVal === "Yes" || target.vatVal === "No"
          ? target.vatVal
          : resolveDirectCostPlaceholderVat({
              defaultDirectCostVat: tols?.defaultDirectCostVat,
              jobVat: parentVat,
            });
      const targetDt = toSheetDateFormat(invDateSource);
      const parsedExistingDp = parseInt(String(target.dpVal || "").replace(/[^\d-]/g, ""), 10);
      const targetDp = !isNaN(parsedExistingDp) && parsedExistingDp > 0 && parsedExistingDp <= 365 ? parsedExistingDp : defDays;
      const targetId = target.isAuto && target.id && isAutoExpensePlaceholderId_(target.id)
        ? target.id
        : generateAutoPlaceholderRef_("PLACE-EXP");
      const currentDtNorm = target.dtVal ? toSheetDateFormat(target.dtVal) : "";

      const targetChanged =
        target.desc !== targetDesc ||
        Math.abs(target.amt - targetAmt) > 0.01 ||
        target.vatVal !== targetVat ||
        currentDtNorm !== targetDt ||
        String(target.dpVal) !== String(targetDp) ||
        target.st !== "" ||
        target.id !== targetId;

      if (targetChanged) {
        const cols = slotCols[target.slotNum];
        const rowVals = [targetDesc, targetAmt, targetVat, targetDt, targetDp, "", targetId];
        if (!allRows[parentRowNum - 1]) allRows[parentRowNum - 1] = [];
        for (let colOff = 0; colOff < rowVals.length; colOff++) {
          allRows[parentRowNum - 1][target.base + colOff] = rowVals[colOff];
        }
        batchData.push({
          range: `${targetTab}!${cols.d}${parentRowNum}:${cols.id}${parentRowNum}`,
          values: [rowVals]
        });
        slotUpdates.push({
          rowNum: parentRowNum,
          slotNum: target.slotNum,
          description: targetDesc,
          amount: String(targetAmt),
          vat: targetVat,
          date: targetDt,
          daysToPay: String(targetDp),
          status: "",
          transactionId: targetId
        });
      }

      for (const s of slotInfos) {
        if (s !== target && s.isAuto) {
          clearPipeRetainerExpAutoSlot_(s);
        }
      }

      if (batchData.length > 0) {
        if (!returnBatchDataOnly) {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: { valueInputOption: "RAW", data: batchData }
            })
          );
        }
        return {
          rowNum: parentRowNum,
          slotNum: target.slotNum,
          amount: targetAmt,
          cleared: false,
          slotUpdates,
          batchData
        };
      }
      return null;
    }

    let realExpensesTotal = 0;
    let realCount = 0;
    let manualExpensesTotal = 0;
    let manualCount = 0;
    let latestRealDate = null;
    const autoPlaceholders = [];
    const emptySlots = [];
    let parentEmptyCount = 0;

    for (const rNum of allRowNums) {
      const rowArr = allRows[rNum - 1] || [];
      for (let s = 1; s <= 3; s++) {
        const base = s === 1 ? 75 : s === 2 ? 82 : 89; // BX=75, CE=82, CL=89
        const desc = String(rowArr[base] || "").trim();
        const amt = parseFloat(String(rowArr[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
        const vatVal = String(rowArr[base + 2] || "").trim();
        const dtVal = String(rowArr[base + 3] || "").trim();
        const dpVal = String(rowArr[base + 4] || "").trim();
        const st = String(rowArr[base + 5] || "").trim();
        const id = String(rowArr[base + 6] || "").trim();

        const isEmpty = !desc && !id && Math.abs(amt) < 0.005;
        const isAuto = isAutoExpensePlaceholderId_(id) || (!id && /^placeholder/i.test(desc));
        const isManualPlaceholder = !id && !isAuto && Math.abs(amt) >= 0.005;

        if (isEmpty) {
          emptySlots.push({ rowNum: rNum, slotNum: s, currentAmount: 0, isAuto: false, currentId: "", currentVat: vatVal, currentDays: dpVal });
          if (rNum === parentRowNum) parentEmptyCount++;
        } else if (isAuto) {
          autoPlaceholders.push({ rowNum: rNum, slotNum: s, currentAmount: amt, isAuto: true, currentId: id, currentVat: vatVal, currentDays: dpVal });
        } else if (isManualPlaceholder) {
          // Manual placeholders (amt > 0, blank App ID) are preserved untouched; their amounts and count reduce the remaining automatic gap
          manualExpensesTotal += amt;
          manualCount++;
          const slotDate = dtVal ? parseSheetDate(dtVal) : null;
          if (slotDate instanceof Date && !isNaN(slotDate.getTime()) && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
            latestRealDate = slotDate;
          }
        } else if ((id || desc) && Math.abs(amt) >= 0.005) {
          realExpensesTotal += amt;
          realCount++;
          const slotDate = dtVal ? parseSheetDate(dtVal) : null;
          if (slotDate instanceof Date && !isNaN(slotDate.getTime()) && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
            latestRealDate = slotDate;
          }
        }
      }
    }

    // Order available slots by physical sheet position (earliest row & slot first) so holes are always filled before trailing slots
    const availableSlots = [...autoPlaceholders, ...emptySlots].sort(
      (a, b) => (a.rowNum - b.rowNum) || (a.slotNum - b.slotNum)
    );

    if (effectiveBudget > 0) {
      const remainingDC = Math.max(0, Math.round((effectiveBudget - realExpensesTotal - manualExpensesTotal) * 100) / 100);

      if (remainingDC > 0.01) {
        let tols = preloadedTolerances;
        if (!tols) {
          const masterId = passedMasterSheetId || await resolveMasterSheetIdForClient_(sheets, sheetIdClean);
          tols = masterId ? await getToleranceValues(sheets, masterId) : {
            expenseLogicMode: "100 at start",
            retainerExpenseDay: 28,
            defaultDaysToPay: 30
          };
        }

        const rawStartDate = parentRow[37]; // AL = 37
        const rawEndDate = parentRow[38];   // AM = 38
        const startDate = rawStartDate ? parseSheetDate(rawStartDate) : new Date();
        const endDate = rawEndDate ? parseSheetDate(rawEndDate) : startDate;

        const occupiedNonAutoCount = realCount + manualCount;
        const allocations = calculateRevenueSplit(
          remainingDC,
          tols.expenseLogicMode || "100 at start",
          startDate,
          endDate,
          tols.retainerExpenseDay || 28,
          occupiedNonAutoCount,
          latestRealDate
        );

        // Bump past calculated placeholder dates to the 5th of the current month to match GAS runSheetAudit
        const now = new Date();
        const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const targetFifth = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations.forEach(alloc => {
          if (alloc.date instanceof Date && !isNaN(alloc.date.getTime()) && alloc.date < currentMonthStart) {
            alloc.date = targetFifth;
          }
        });

        const daysToPayVal = resolveZeroSafeDaysToPay(tols.defaultDaysToPay, 30);
        const batchData = [];
        const slotUpdates = [];
        let newChildRowCreated = false;
        let newChildRow = null;

        if (allocations.length > availableSlots.length && parentEmptyCount === 0 && targetTab === "Confirmed") {
          try {
            const inserted = await insertChildJobRow_(
              sheets,
              sheetIdClean,
              group.lastRowNum,
              String(parentRow[0] || "").trim(),
              String(parentRow[1] || "").trim(),
              { cachedAllRows: allRows, deferValueWrites: true, tabName: targetTab, inMemoryOnly }
            );
            newChildRow = typeof inserted === "object" ? inserted.targetRowNum : inserted;
            newChildRowCreated = Boolean(newChildRow);
            if (Array.isArray(inserted?.valueUpdates)) {
              batchData.push(...inserted.valueUpdates);
            }
            if (!group.allRowNums.includes(newChildRow)) group.allRowNums.push(newChildRow);
            if (!allRows[newChildRow - 1]) {
              allRows[newChildRow - 1] = [String(parentRow[0] || "").trim(), String(parentRow[1] || "").trim()];
            }
            for (let s = 1; s <= 3; s++) {
              availableSlots.push({ rowNum: newChildRow, slotNum: s, currentAmount: 0, isAuto: false, currentId: "", currentVat: parentVat, currentDays: "" });
            }
          } catch (childErr) {
            console.warn("adjustJobExpensePlaceholders_ child row creation skipped:", childErr.message);
          }
        }

        const slotsToUse = Math.min(allocations.length, availableSlots.length);
        const keptAutoIds = new Set(
          availableSlots.slice(0, slotsToUse).filter(t => t.isAuto && t.currentId).map(t => t.currentId)
        );
        const spareAutoIds = autoPlaceholders.map(p => p.currentId).filter(id => id && !keptAutoIds.has(id));

        for (let k = 0; k < slotsToUse; k++) {
          const target = availableSlots[k];
          const cols = slotCols[target.slotNum];
          let amountToWrite = allocations[k].amt;
          if (k === slotsToUse - 1 && allocations.length > slotsToUse) {
            for (let j = k + 1; j < allocations.length; j++) amountToWrite += allocations[j].amt;
            amountToWrite = Math.round(amountToWrite * 100) / 100;
          }
          const autoId = (target.isAuto && target.currentId)
            ? target.currentId
            : (spareAutoIds.shift() || generateAutoPlaceholderRef_("PLACE-EXP"));
          const dt = toSheetDateFormat(allocations[k].date);
          const parsedExistingDays = parseInt(String(target.currentDays || "").replace(/[^\d-]/g, ""), 10);
          const effectiveDays = (!isNaN(parsedExistingDays) && parsedExistingDays > 0 && parsedExistingDays <= 365) ? parsedExistingDays : daysToPayVal;
          const effectiveVat =
            target.currentVat === "Yes" || target.currentVat === "No"
              ? target.currentVat
              : resolveDirectCostPlaceholderVat({
                  defaultDirectCostVat: tols?.defaultDirectCostVat,
                  jobVat: parentVat,
                });
          const rowVals = ["Placeholder Entry - Project Direct Cost", amountToWrite, effectiveVat, dt, effectiveDays, "", autoId];

          if (!allRows[target.rowNum - 1]) allRows[target.rowNum - 1] = [];
          const targetBase = target.slotNum === 1 ? 75 : target.slotNum === 2 ? 82 : 89;
          for (let colOff = 0; colOff < rowVals.length; colOff++) {
            allRows[target.rowNum - 1][targetBase + colOff] = rowVals[colOff];
          }

          batchData.push({
            range: `${targetTab}!${cols.d}${target.rowNum}:${cols.id}${target.rowNum}`,
            values: [rowVals]
          });
          slotUpdates.push({
            rowNum: target.rowNum,
            slotNum: target.slotNum,
            description: "Placeholder Entry - Project Direct Cost",
            amount: String(amountToWrite),
            vat: effectiveVat,
            date: dt,
            daysToPay: String(effectiveDays),
            status: "",
            transactionId: autoId
          });
        }

        // Clear any surplus auto placeholders beyond slotsToUse
        for (let k = slotsToUse; k < availableSlots.length; k++) {
          const extra = availableSlots[k];
          if (extra.isAuto) {
            const extraCols = slotCols[extra.slotNum];
            if (!allRows[extra.rowNum - 1]) allRows[extra.rowNum - 1] = [];
            const extraBase = extra.slotNum === 1 ? 75 : extra.slotNum === 2 ? 82 : 89;
            for (let colOff = 0; colOff < 7; colOff++) {
              allRows[extra.rowNum - 1][extraBase + colOff] = "";
            }
            batchData.push({
              range: `${targetTab}!${extraCols.d}${extra.rowNum}:${extraCols.id}${extra.rowNum}`,
              values: [["", "", "", "", "", "", ""]]
            });
            slotUpdates.push({
              rowNum: extra.rowNum,
              slotNum: extra.slotNum,
              description: "",
              amount: "",
              vat: "",
              date: "",
              daysToPay: "",
              status: "",
              transactionId: ""
            });
          }
        }

        if (batchData.length > 0 && !returnBatchDataOnly) {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: { valueInputOption: "RAW", data: batchData }
            })
          );
        }

        if (availableSlots.length > 0) {
          return {
            rowNum: availableSlots[0].rowNum,
            slotNum: availableSlots[0].slotNum,
            amount: allocations[0]?.amt || remainingDC,
            cleared: false,
            slotUpdates,
            batchData,
            newChildRowCreated,
            newChildRow
          };
        }
      } else {
        const batchData = [];
        const slotUpdates = [];
        for (const p of autoPlaceholders) {
          const cols = slotCols[p.slotNum];
          if (!allRows[p.rowNum - 1]) allRows[p.rowNum - 1] = [];
          const pBase = p.slotNum === 1 ? 75 : p.slotNum === 2 ? 82 : 89;
          for (let colOff = 0; colOff < 7; colOff++) {
            allRows[p.rowNum - 1][pBase + colOff] = "";
          }
          batchData.push({
            range: `${targetTab}!${cols.d}${p.rowNum}:${cols.id}${p.rowNum}`,
            values: [["", "", "", "", "", "", ""]]
          });
          slotUpdates.push({
            rowNum: p.rowNum,
            slotNum: p.slotNum,
            description: "",
            amount: "",
            vat: "",
            date: "",
            daysToPay: "",
            status: "",
            transactionId: ""
          });
        }
        if (batchData.length > 0) {
          if (!returnBatchDataOnly) {
            await withRetry(() =>
              sheets.spreadsheets.values.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: { valueInputOption: "RAW", data: batchData }
              })
            );
          }
          return { rowNum: autoPlaceholders[0].rowNum, slotNum: autoPlaceholders[0].slotNum, amount: 0, cleared: true, slotUpdates, batchData };
        }
      }
    }
  } catch (err) {
    console.warn("adjustJobExpensePlaceholders_ error (non-fatal):", err.message);
  }
  return null;
}

/**
 * Identifies trailing child rows on a multi-row project job whose invoice and expense slots
 * are all empty after slot compaction (never returns the parent row or retainer child rows).
 */
export function findTrailingEmptyProjectChildRows_(group, targetTab) {
  if (!group || !Array.isArray(group.allRowNums) || group.allRowNums.length <= 1 || !Array.isArray(group.allRows)) {
    return [];
  }
  const parentRow = group.parentRow || group.allRows[group.parentRowNum - 1] || [];
  const isRetainer = isFixedScheduleRetainer(parentRow);
  if (isRetainer) return [];

  const isConfTab = targetTab === "Confirmed";
  const invSlotCols = getSlotColumnLayout_("invoice", isConfTab);
  const invWidth = isConfTab ? 7 : 5;
  const expSlotCols = getSlotColumnLayout_("expense", isConfTab);
  const expWidth = 7;

  const sortedRows = [...group.allRowNums].map(Number).sort((a, b) => a - b);
  const trailingEmpty = [];

  const isJC = isJobCostingStyle({ headers: group.allRows[0] || [] });
  for (let i = sortedRows.length - 1; i >= 0; i--) {
    const rNum = sortedRows[i];
    if (rNum === group.parentRowNum) break;
    const rowArr = group.allRows[rNum - 1] || [];

    if (
      String(rowArr[2] ?? "").trim() !== "" ||
      String(rowArr[35] ?? "").trim() !== "" ||
      String(rowArr[37] ?? "").trim() !== "" ||
      String(rowArr[38] ?? "").trim() !== "" ||
      hasNonZeroMoney_(rowArr[32]) ||
      hasNonZeroMoney_(rowArr[33]) ||
      (isConfTab && hasNonZeroMoney_(rowArr[17])) ||
      (isJC && (
        hasNonZeroMoney_(rowArr[8]) ||
        hasNonZeroMoney_(rowArr[10]) ||
        String(rowArr[5] ?? "").trim() !== "" ||
        String(rowArr[6] ?? "").trim() !== ""
      ))
    ) {
      break;
    }

    let rowHasSlotData = false;
    for (let s = 1; s <= 3; s++) {
      const invCols = invSlotCols[s];
      const invVals = [];
      for (let k = 0; k < invWidth; k++) invVals.push(rowArr[invCols.base + k] ?? "");
      if (!classifySlotValues_(invVals, "invoice", isConfTab).isEmpty) {
        rowHasSlotData = true;
        break;
      }

      const expCols = expSlotCols[s];
      const expVals = [];
      for (let k = 0; k < expWidth; k++) expVals.push(rowArr[expCols.base + k] ?? "");
      if (!classifySlotValues_(expVals, "expense", isConfTab).isEmpty) {
        rowHasSlotData = true;
        break;
      }
    }
    if (rowHasSlotData) break;

    trailingEmpty.push(rNum);
  }

  return trailingEmpty.sort((a, b) => a - b);
}

/**
 * Builds A:B, AI, and invoice/expense slot clear writes for trailing empty Project child rows,
 * updates group.allRows and prunes cleared rows from group.allRowNums in-place.
 */
export function buildEmptyProjectChildRowClearWrites_(group, targetTab) {
  const trailingEmptyChildRows = findTrailingEmptyProjectChildRows_(group, targetTab);
  if (trailingEmptyChildRows.length === 0) {
    return { trailingEmptyChildRows: [], clearWrites: [] };
  }

  const isConfTab = targetTab === "Confirmed";
  const invSlotCols = getSlotColumnLayout_("invoice", isConfTab);
  const expSlotCols = getSlotColumnLayout_("expense", isConfTab);
  const invWidth = isConfTab ? 7 : 5;
  const expWidth = 7;

  const clearWrites = [];
  const clearedSet = new Set(trailingEmptyChildRows);
  for (const rNum of trailingEmptyChildRows) {
    const rowArr = group.allRows[rNum - 1] || [];
    if (String(rowArr[0] ?? "").trim() !== "" || String(rowArr[1] ?? "").trim() !== "") {
      clearWrites.push({ range: `${targetTab}!A${rNum}:B${rNum}`, values: [["", ""]] });
      rowArr[0] = "";
      rowArr[1] = "";
    }
    if (String(rowArr[34] ?? "").trim() !== "") {
      clearWrites.push({ range: `${targetTab}!AI${rNum}`, values: [[""]] });
      rowArr[34] = "";
    }
    // Always clear invoice & expense slot ranges (even if values are blank) so stray slot formulas like =AG46 are wiped
    for (let s = 1; s <= 3; s++) {
      const invCols = invSlotCols[s];
      clearWrites.push({
        range: `${targetTab}!${invCols.start}${rNum}:${invCols.end}${rNum}`,
        values: [new Array(invWidth).fill("")],
      });
      for (let k = 0; k < invWidth; k++) rowArr[invCols.base + k] = "";

      const expCols = expSlotCols[s];
      clearWrites.push({
        range: `${targetTab}!${expCols.start}${rNum}:${expCols.end}${rNum}`,
        values: [new Array(expWidth).fill("")],
      });
      for (let k = 0; k < expWidth; k++) rowArr[expCols.base + k] = "";
    }
  }
  group.allRowNums = group.allRowNums.filter((n) => !clearedSet.has(Number(n)));
  group.lastRowNum = group.allRowNums.length > 0 ? Math.max(...group.allRowNums) : group.parentRowNum;

  return { trailingEmptyChildRows, clearWrites };
}

/**
 * Ungroups freed trailing empty project child rows on either legacy Google Sheets
 * directly or the backing Google Sheet when running in Supabase live-bridge mode.
 */
export async function ungroupClearedProjectRowsIfNeeded_(sheets, sheetIdClean, targetTab, trailingEmptyChildRows) {
  if (!Array.isArray(trailingEmptyChildRows) || trailingEmptyChildRows.length === 0) return;
  try {
    // Always route through the sheets proxy (virtual engine in supabase mode stages cosmetic
    // row-group updates & clears under bridge locks instead of mutating rawSheets out-of-band).
    await ungroupTrailingEmptyProjectRows_(sheets, sheetIdClean, targetTab, trailingEmptyChildRows);
  } catch (err) {
    console.warn("⚠️ ungroupClearedProjectRowsIfNeeded_ warning:", err.message);
  }
}

/**
 * Ungroups freed trailing empty project child rows (shrinking or removing covering row groups)
 * and ensures those rows are unhidden in a single low-overhead batchUpdate call.
 */
export async function ungroupTrailingEmptyProjectRows_(targetSheetsClient, targetSpreadsheetId, targetTab, trailingRowNums) {
  if (!targetSheetsClient || !targetSpreadsheetId || !Array.isArray(trailingRowNums) || trailingRowNums.length === 0) {
    return;
  }
  try {
    const metaResp = await withRetry(() =>
      targetSheetsClient.spreadsheets.get({
        spreadsheetId: targetSpreadsheetId,
        fields: "sheets(properties.sheetId,properties.title,rowGroups)",
      })
    );
    const sheetObj = (metaResp.data?.sheets || []).find((s) => s.properties?.title === targetTab);
    const gridSheetId = sheetObj?.properties?.sheetId;
    if (gridSheetId === undefined || gridSheetId === null) return;

    const trimmedIdxSet = new Set(trailingRowNums.map((r) => Number(r) - 1));
    const intersectingGroups = (sheetObj.rowGroups || [])
      .filter((g) => {
        if (!g?.range || !Number.isInteger(g.range.startIndex) || !Number.isInteger(g.range.endIndex)) return false;
        for (let idx = g.range.startIndex; idx < g.range.endIndex; idx++) {
          if (trimmedIdxSet.has(idx)) return true;
        }
        return false;
      })
      .sort((a, b) => (b.depth || 1) - (a.depth || 1));

    /** @type {any[]} */
    const requests = [];
    for (const g of intersectingGroups) {
      requests.push({
        deleteDimensionGroup: {
          range: {
            sheetId: gridSheetId,
            dimension: "ROWS",
            startIndex: g.range.startIndex,
            endIndex: g.range.endIndex,
          },
        },
      });

      const segments = [];
      let segStart = null;
      for (let idx = g.range.startIndex; idx < g.range.endIndex; idx++) {
        if (!trimmedIdxSet.has(idx)) {
          if (segStart === null) segStart = idx;
        } else if (segStart !== null) {
          segments.push([segStart, idx]);
          segStart = null;
        }
      }
      if (segStart !== null) {
        segments.push([segStart, g.range.endIndex]);
      }

      for (const [sStart, sEnd] of segments) {
        requests.push({
          addDimensionGroup: {
            range: {
              sheetId: gridSheetId,
              dimension: "ROWS",
              startIndex: sStart,
              endIndex: sEnd,
            },
          },
        });
        if (g.collapsed) {
          requests.push(
            {
              updateDimensionGroup: {
                dimensionGroup: {
                  range: {
                    sheetId: gridSheetId,
                    dimension: "ROWS",
                    startIndex: sStart,
                    endIndex: sEnd,
                  },
                  depth: g.depth || 1,
                  collapsed: true,
                },
                fields: "collapsed",
              },
            },
            {
              updateDimensionProperties: {
                range: {
                  sheetId: gridSheetId,
                  dimension: "ROWS",
                  startIndex: sStart,
                  endIndex: sEnd,
                },
                properties: { hiddenByUser: true },
                fields: "hiddenByUser",
              },
            }
          );
        }
      }
    }

    for (const rNum of trailingRowNums) {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId: gridSheetId,
            dimension: "ROWS",
            startIndex: rNum - 1,
            endIndex: rNum,
          },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
    }

    if (requests.length > 0) {
      await withRetry(() =>
        targetSheetsClient.spreadsheets.batchUpdate({
          spreadsheetId: targetSpreadsheetId,
          requestBody: { requests },
          _skipFormulaRecompute: true,
        })
      );
    }
  } catch (err) {
    console.warn("⚠️ ungroupTrailingEmptyProjectRows_ warning:", err.message);
  }
}
