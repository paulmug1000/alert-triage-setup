import { waitUntil } from "@vercel/functions";
import { getSheetsClient, getPrimaryRawGoogleClients, withRetry, extractSheetIdFromUrl, colLetterToNum, colIndexToLetter, getSheetGid, getSheetId, applySheetFontFormat } from "./sheetsClient.js";
import { setMasterSwitch, checkAllGASLocks, fetchJobRowsForDisplay, getToleranceValues, buildInvFromAppMetaMap, lookupInvFromAppMeta, findInvoiceDetailInInvFromApp, normalizeAccountingInvoiceDbRow, matchInvoiceRowByNumberAndRule } from "./sharedHelpers.js";
import {
  isPlaceholderInvoice,
  isDraftInvoice,
  isPlaceholderExpense,
  formatInvoiceRefForSheet,
  toSheetDateFormat,
  parseSheetDate,
  validateDateRange,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  formatJobEndDateDisplay,
  classifyExpenseCategory,
  isJobCostingStyle,
  isJobCostingColJLikelihoodFormula,
  getJobCostingRowFormulasMap,
  getJobCostingRowFormulasLetterMap,
  buildJobRowClearAndRestorePlan,
  formatLikelihood,
  normalizeLikelihoodInput,
  postGasWebAppLocked,
  sanitizeSpreadsheetTerms,
  isVariableRetainerRow,
  isFixedScheduleRetainer,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  resolveEditableJobSheetMeta,
  escapeIlikeExact,
  computeInclusiveRetainerMonths,
} from "../utils/helpers.js";
import { isUserAuthorizedForClient, matchesClientName, sanitizeFormulaInput, getClientManagerClientMap, DEFAULT_AC_SHEET_ID, verifyUserAuthorizedForSheet, resolveClientNameBySheetId, resolveClientSheetIdByClientName, resolveMasterSheetIdByClientName, assertSetupClientSheetBinding, unwrapSheetId, canViewSalariesAndDividends } from "./userPermissions.js";
export { DEFAULT_AC_SHEET_ID, resolveClientNameBySheetId };
import { logPmaActivity } from "./pmaLogger.js";
import { getSessionUser } from "./authService.js";
import { getSettingsRedisKey } from "./clientSettingsService.js";
import { redisClient, scanRedisKeys } from "./redisClient.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId, flushImmediateAndScheduleBackgroundClientRecomputes, invalidateMasterEngineCache } from "./masterEngineService.js";
import {
  getClientRelationalJobsLookup,
  resolveAuthoritativeJobAnchor,
  resolveAuthoritativeSlotItemAnchor,
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
} from "./relationalJobsService.js";
import {
  getClientRelationalInputsLookup,
  resolveAuthoritativeInputAnchor,
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  buildRelationalSheetRowData,
} from "./relationalInputsService.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import { getExternalSheetLinksMapForClient, getJobExternalSheetLinks } from "./externalSheetLinksService.js";
import {
  createOutgoingsVendorDirect,
  updateOutgoingsVendorDirect,
  setMakingUpCosZeroDirect,
  setMakingUpCosTargetDirect,
  markPipelineCopiedDirect,
  updateJobFieldDirect,
  updateJobFieldsDirect,
  addNewJobDirect,
  updateInvoiceSlotDirect,
  updateExpenseSlotDirect,
  deleteJobDirect,
  updateOutgoingNoteDirect,
  updateOutgoingNotesBatchDirect,
  verifyInvoiceSlotDirect,
  verifyExpenseInPulseDirect,
  assignInvoiceToJobDirect,
  assignExpenseToJobDirect,
  moveInvoiceToJobDirect,
  createJobFromInvoiceDirect,
  markPipelineAlreadyConfirmedDirect,
} from "./relationalWorkspaceService.js";
import { recomputeClientComparisonsInSupabase } from "./masterSyncEngine.js";
import { memoryCache, get2TierCache, set2TierCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { resolveAssignedAlertsInMemoryAndCache, reopenUnassignedInvoiceAlertsInMemory } from "./alertState.js";
import {
  provisionRetainerChildRows_,
  provisionRetainerScheduleInBackground,
  buildRetainerChildRowsWritePlan,
  groupAndCollapseRetainerChildRows_,
  executeChangeRetainerEndDate,
  executeChangeRetainerStartDate,
  buildRetainerChildPlaceholderSlot,
  createVariableRetainerSeries_,
  retDetectIntervalMonths,
} from "./retainers.js";
import { createFixedRetainerJobDirect } from "./relationalRetainersService.js";

let _allClientsMemoryCache = null;
let _allClientsCachedAt = 0;
let _assignedExpensesMemoryCache = null;
let _assignedExpensesCachedAt = 0;

export function clearAllClientsMemoryCache() {
  _allClientsMemoryCache = null;
  _allClientsCachedAt = 0;
  memoryCache.del("pulse:portal:allClients:*");
}

export let assignedExpensesTabVerified = false;

export async function ensureAssignedExpensesTab_(sheets, spreadsheetId) {
  return;
}

export async function getClientWebAppUrl(sheets, clientName, acId = DEFAULT_AC_SHEET_ID) {
  if (!clientName) return "";
  const now = Date.now();
  if (_allClientsMemoryCache && (now - _allClientsCachedAt < 600000)) {
    const obj = _allClientsMemoryCache.clientsObj?.[clientName];
    if (obj?.webAppUrl) return obj.webAppUrl;
  }
  if (redisClient?.isOpen) {
    try {
      const cacheKey = `pulse:all_clients:${acId || DEFAULT_AC_SHEET_ID}`;
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        const obj = parsed.clientsObj?.[clientName];
        if (obj?.webAppUrl) return obj.webAppUrl;
      }
    } catch (e) { }
  }
  if (await isSupabaseControlPlaneActive()) {
    try {
      const sb = getSupabaseAdmin();
      const { data: row, error } = await sb
        .from("clients")
        .select("master_deployment_url, web_app_url")
        .eq("client_name", clientName)
        .maybeSingle();
      if (!error && (row?.master_deployment_url || row?.web_app_url)) {
        return String(row.master_deployment_url || row.web_app_url).trim();
      }
    } catch (_) { }
  }
  try {
    const resp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: acId || DEFAULT_AC_SHEET_ID,
        range: "AutoUpdates!A2:N500"
      })
    );
    const rows = resp.data.values || [];
    const clientRow = rows.find(r => String(r[0] || "").trim() === clientName);
    return String(clientRow?.[13] || "").trim();
  } catch (err) {
    console.warn("⚠️ Error getting client webAppUrl:", err.message);
    return "";
  }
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

  if (!effectiveBypass && _allClientsMemoryCache && (now - _allClientsCachedAt < 600000)) {
    clientsArray = _allClientsMemoryCache.clientsArray;
    clientsObj = _allClientsMemoryCache.clientsObj;
    servedFromMemoryCache = true;
  } else if (!effectiveBypass && redisClient?.isOpen) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        clientsArray = parsed.clientsArray;
        clientsObj = parsed.clientsObj;
        _allClientsMemoryCache = { clientsArray, clientsObj };
        _allClientsCachedAt = now;
      }
    } catch (e) {
      console.warn("⚠️ Redis get all clients cache error:", e.message);
    }
  }

  if (!clientsArray || !clientsObj) {
    if (await isSupabaseControlPlaneActive()) {
      try {
        const sb = getSupabaseAdmin();
        const [{ data: sbClients, error: sbErr }, { data: kiRows }, { data: finCfgRows }, cmMap] = await Promise.all([
          sb.from("clients").select("*").order("client_name", { ascending: true }),
          sb
            .from("tenant_key_info")
            .select("client_name, normalized_key, revenue_or_income_mode, direct_costs_mode, accounting_tool, crm_tool, crm_drives, invoice_method")
            .then((r) => r)
            .catch(() => ({ data: [] })),
          sb
            .from("pulse_financial_configs")
            .select("client_name, client_key_info_grid")
            .then((r) => r)
            .catch(() => ({ data: [] })),
          getClientManagerClientMap(sheets, acId),
        ]);
        const finCfgSet = new Set((finCfgRows || []).map((r) => String(r.client_name || "").trim().toLowerCase()).filter(Boolean));
        const missingKiClients = (sbClients || [])
          .filter((c) => c.client_mode === "supabase" && !finCfgSet.has(String(c.client_name || "").trim().toLowerCase()))
          .map((c) => c.client_name);
        const kiGridRows = missingKiClients.length > 0
          ? (await sb.from("master_sheet_grids").select("client_name, values_grid").eq("tab_name", "KeyInfo").eq("sheet_role", "client").in("client_name", missingKiClients).then((r) => r).catch(() => ({ data: [] })))?.data || []
          : [];
        if (!sbErr && Array.isArray(sbClients) && sbClients.length > 0) {
          const kiByNorm = new Map();
          const kiByName = new Map();
          for (const k of kiRows || []) {
            if (k.normalized_key) kiByNorm.set(String(k.normalized_key).trim().toLowerCase(), k);
            if (k.client_name) kiByName.set(String(k.client_name).trim().toLowerCase(), k);
          }
          const kiGridD16ByName = new Map();
          for (const g of kiGridRows || []) {
            if (g.client_name && Array.isArray(g.values_grid)) {
              const rawD16 = g.values_grid?.[15]?.[3];
              if (rawD16 !== undefined && rawD16 !== null && String(rawD16).trim() !== "") {
                kiGridD16ByName.set(String(g.client_name).trim().toLowerCase(), String(rawD16).trim());
              }
            }
          }
          const finCfgD16ByName = new Map();
          for (const g of finCfgRows || []) {
            if (g.client_name && Array.isArray(g.client_key_info_grid)) {
              const rawD16 = g.client_key_info_grid?.[15]?.[3];
              if (rawD16 !== undefined && rawD16 !== null && String(rawD16).trim() !== "") {
                finCfgD16ByName.set(String(g.client_name).trim().toLowerCase(), String(rawD16).trim());
              }
            }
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
              (c.client_mode === "supabase" && normKey ? `sb-client-${normKey}` : "");
            const masterSheetId =
              String(c.master_sheet_id || "").trim() ||
              (c.master_mode === "supabase" && normKey ? `sb-master-${normKey}` : "");
            if (!clientName || (!clientSheetId && c.client_mode !== "supabase")) continue;
            const reconSheetUrl = String(c.recon_sheet_url || "").trim();
            const reconSheetId =
              String(c.recon_sheet_id || "").trim() ||
              ((c.metadata?.reconMode === "supabase" || c.master_mode === "supabase") && normKey
                ? `sb-recon-${normKey}`
                : "");
            const scriptId = String(c.client_script_id || "").trim();
            const webAppUrl = String(c.master_deployment_url || c.web_app_url || c.metadata?.webAppUrl || "").trim();
            const hasWebAppUrl = Boolean(webAppUrl) || c.master_mode === "supabase";
            const invMethod = String(ki?.invoice_method || c.metadata?.invoiceMethod || "").trim();
            const d16Val =
              (c.financials_read_mode === "relational" || c.client_compute_mode === "native"
                ? finCfgD16ByName.get(clientName.toLowerCase())
                : undefined) ?? kiGridD16ByName.get(clientName.toLowerCase());
            const splitEnabled = d16Val !== undefined
              ? d16Val.toLowerCase() === "yes"
              : Boolean(c.metadata?.splitEnabled || invMethod.toLowerCase().includes("split"));
            const hasClientManager = cmMap.hasManager(clientName);
            const accountingTool = c.metadata?.accountingTool || ki?.accounting_tool || "None";
            const crmTool = c.metadata?.crmTool || ki?.crm_tool || "None";
            const crmDrives = c.metadata?.crmDrives || ki?.crm_drives || "NA";
            const revFocus = String(ki?.revenue_or_income_mode || c.metadata?.revenueFocus || "Revenue").trim();
            const rawDcMode = String(ki?.direct_costs_mode || c.metadata?.directCostsMode || "Contractors").trim();
            const directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
            const hasAccountingIntegration = ["xero", "quickbooks", "qb"].some(t => String(accountingTool).toLowerCase().includes(t));
            const item = {
              clientName,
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
              hasAccountingIntegration,
              clientMode: c.client_mode || "sheet",
              masterMode: c.master_mode || "sheet",
              sheetBridgeMode: c.sheet_bridge_mode || "off",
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
        await redisClient.set(cacheKey, JSON.stringify({ clientsArray, clientsObj }), { EX: 86400 * 7 });
      } catch (e) {
        console.warn("⚠️ Redis set all clients cache error:", e.message);
      }
    }
    _allClientsMemoryCache = { clientsArray, clientsObj };
    _allClientsCachedAt = now;
  }

  // Enrich clientsArray and clientsObj with accountingTool, directCostsMode, and hasAccountingIntegration from Redis setup config
  if (!servedFromMemoryCache && redisClient?.isOpen && clientsArray && clientsArray.length > 0) {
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
            c.hasAccountingIntegration = ["xero", "quickbooks", "qb"].some(t => String(c.accountingTool).toLowerCase().includes(t));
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
      if (anyConfigChanged) {
        redisClient.set(cacheKey, JSON.stringify({ clientsArray, clientsObj }), { EX: 86400 * 7 }).catch(() => { });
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

export async function handleGetAllClients(req, res, sheets) {
  const automationCommanderSheetId = process.env.AUTOMATION_COMMANDER_SHEET_ID || DEFAULT_AC_SHEET_ID;
  const { bypassCache } = req.body || {};

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  try {
    const { clientsArray, clientsObj } = await getAllClients(sheets, sessionUser, bypassCache, automationCommanderSheetId);
    return res.status(200).json({ success: true, clients: clientsArray, clientsMap: clientsObj });
  } catch (err) {
    console.error("❌ get_all_clients error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

const ASSIGNED_EXPENSES_STATE_KEY = "assigned_expenses_state";
const ASSIGNED_EXPENSES_REDIS_KEY = "pulse:assigned_expenses:state";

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
    await sb.from("system_config").upsert({
      key: ASSIGNED_EXPENSES_STATE_KEY,
      value: state,
      description: "Assigned expense tracking migrated from AssignedExpenses tab",
      updated_by: "System (Migration Seed)",
    });
  }
  return state;
}

async function saveAssignedExpensesState_(sb, entries, seededAt) {
  if (!sb) return;
  await sb.from("system_config").upsert({
    key: ASSIGNED_EXPENSES_STATE_KEY,
    value: {
      entries: Array.isArray(entries) ? entries : [],
      seededAt: seededAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    description: "Assigned expense tracking migrated from AssignedExpenses tab",
    updated_by: "System (Workspaces)",
  });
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

    if (!bypassCache && _assignedExpensesMemoryCache && (now - _assignedExpensesCachedAt < 60000)) {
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

    const state = await getOrSeedAssignedExpensesState_(sheets, aeAcId);
    const assignedByClient = buildAssignedByClientMap_(state.entries || []);

    if (redisClient?.isOpen) {
      try {
        await redisClient.set(ASSIGNED_EXPENSES_REDIS_KEY, JSON.stringify(assignedByClient), { EX: 300 });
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
      redisClient.del(ASSIGNED_EXPENSES_REDIS_KEY).catch(() => { });
      if (aeAcId) redisClient.del(`pulse:assigned_expenses:${aeAcId}`).catch(() => { });
    }

    const clientClean = String(aeClientName).trim();
    const appIdClean = String(aeAppId).trim();
    const assignedAt = new Date().toISOString();

    if (sb) {
      const state = await getOrSeedAssignedExpensesState_(sheets, aeAcId);
      const entries = [...(state.entries || [])];
      if (!entries.some((e) => e.clientName === clientClean && e.appId === appIdClean)) {
        entries.push({ clientName: clientClean, appId: appIdClean, assignedAt });
        await saveAssignedExpensesState_(sb, entries, state.seededAt);
      }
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
    const validSet = new Set(validAppIds.map((id) => String(id).trim()));
    let removed = 0;

    if (sb) {
      const state = await getOrSeedAssignedExpensesState_(sheets, aeAcId);
      const entries = state.entries || [];
      const keptEntries = entries.filter((e) => e.clientName !== clientClean || validSet.has(e.appId));
      removed = entries.length - keptEntries.length;
      if (removed > 0) {
        await saveAssignedExpensesState_(sb, keptEntries, state.seededAt);
        _assignedExpensesMemoryCache = null;
        _assignedExpensesCachedAt = 0;
        if (redisClient?.isOpen) {
          redisClient.del(ASSIGNED_EXPENSES_REDIS_KEY).catch(() => { });
          if (aeAcId) redisClient.del(`pulse:assigned_expenses:${aeAcId}`).catch(() => { });
        }
      }
    }

    const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
    if (!supaControlPlane && aeAcId && sheets) {
      await ensureAssignedExpensesTab_(sheets, aeAcId);
      const resp = await sheets.spreadsheets.values.get({ spreadsheetId: aeAcId, range: "AssignedExpenses!A2:C50000" });
      const rows = resp.data.values || [];
      const keptRows = rows.filter(r => !(r[0] === clientClean) || validSet.has(String(r[1] || "").trim()));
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
        const contactName = String(row[11] || "").trim();

        if (!appId) continue;
        const { flagType, expenseCategoryType } = classifyExpenseCategory(accountName, contractorsList, passThroughList, directCostsMode);
        inbox.push({ appId, amount, date, description, reference, accountName, status, datePaid, vatAmount, contactName, expenseCategoryType, flagType });
      }
      return { success: true, inbox, directCostsMode };
    };

    // Fast Path: Supabase-native master compute / Phase 7A relational discrepancies
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const [cfgRes, dirDisc] = await Promise.all([
            supabase
              .from("pulse_master_sync_configs")
              .select("data_chg_alert_grid, master_key_info_grid")
              .eq("client_id", sbCtx.clientId)
              .maybeSingle(),
            loadRelationalDiscrepancies(sbCtx, { domain: "dir", side: "app_vs_pulse", onlyFlagged: true }),
          ]);

          const cachedLockRow = cfgRes?.data?.data_chg_alert_grid?.[3]?.slice(1, 9) || [];
          const allLocks = await checkAllGASLocks(sheets, sheetIdClean, [cachedLockRow]);
          if (allLocks.expense.locked) {
            return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Expense automation is currently running - try again in a moment" });
          }

          const keyInfoGrid = cfgRes?.data?.master_key_info_grid;
          if (Array.isArray(keyInfoGrid) && keyInfoGrid.length > 0) {
            const revFocus = String(keyInfoGrid[14]?.[1] || "Revenue").trim();
            const rawDcMode = String(keyInfoGrid[7]?.[3] || "Contractors").trim();
            const directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
            const contractorsList = keyInfoGrid.slice(3, 22).map(r => String(r?.[45] || "").trim()).filter(Boolean);
            const passThroughList = keyInfoGrid.slice(23, 40).map(r => String(r?.[45] || "").trim()).filter(Boolean);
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
              const contactName = String(snap.contactName || "").trim();
              const { flagType, expenseCategoryType } = classifyExpenseCategory(accountName, contractorsList, passThroughList, directCostsMode);
              inbox.push({ appId, amount, date, description, reference, accountName, status, datePaid, vatAmount, contactName, expenseCategoryType, flagType });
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
          const [cfgRes, dirCompGrid] = await Promise.all([
            supabase
              .from("pulse_master_sync_configs")
              .select("data_chg_alert_grid, master_key_info_grid")
              .eq("client_id", sbCtx.clientId)
              .maybeSingle(),
            loadPersistedOrEvaluateMasterComparisonTab(sbCtx, "DirComp"),
          ]);

          const cachedLockRow = cfgRes?.data?.data_chg_alert_grid?.[3]?.slice(1, 9) || [];
          const allLocks = await checkAllGASLocks(sheets, sheetIdClean, [cachedLockRow]);
          if (allLocks.expense.locked) {
            return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Expense automation is currently running - try again in a moment" });
          }

          const keyInfoGrid = cfgRes?.data?.master_key_info_grid;
          if (Array.isArray(dirCompGrid) && dirCompGrid.length > 0 && Array.isArray(keyInfoGrid) && keyInfoGrid.length > 0) {
            const revFocus = String(keyInfoGrid[14]?.[1] || "Revenue").trim();
            const rawDcMode = String(keyInfoGrid[7]?.[3] || "Contractors").trim();
            const contractorsList = keyInfoGrid.slice(3, 22).map(r => String(r?.[45] || "").trim()).filter(Boolean);
            const passThroughList = keyInfoGrid.slice(23, 40).map(r => String(r?.[45] || "").trim()).filter(Boolean);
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

      return {
        invoiceNo, client, job, currency, sentDate, dueDate, fullyPaidOn, status,
        amount: totalExclVAT !== 0 ? totalExclVAT : invoiceAmt,
        grossAmount: invoiceAmt, vatAmount: vatIncluded,
        isMissing,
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
          const [cfgRes, invDisc, dbInvRes] = await Promise.all([
            supabase
              .from("pulse_master_sync_configs")
              .select("data_chg_alert_grid, inv_app_list_meta")
              .eq("client_id", sbCtx.clientId)
              .maybeSingle(),
            loadRelationalDiscrepancies(sbCtx, { domain: "inv", side: "app_vs_pulse", onlyFlagged: true }),
            (async () => {
              const rows = [];
              const PAGE_SIZE = 1000;
              for (let from = 0; ; from += PAGE_SIZE) {
                const { data, error } = await supabase
                  .from("accounting_invoices")
                  .select("invoice_number, currency_code, currency_rate, recharged_amount, line_items")
                  .eq("client_id", sbCtx.clientId)
                  .eq("record_kind", "invoice")
                  .order("id", { ascending: true })
                  .range(from, from + PAGE_SIZE - 1);
                if (error) return { data: rows, error };
                if (Array.isArray(data) && data.length > 0) rows.push(...data);
                if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
              }
              return { data: rows, error: null };
            })(),
          ]);

          const cachedLockRow = cfgRes?.data?.data_chg_alert_grid?.[3]?.slice(1, 9) || [];
          const allLocks = await checkAllGASLocks(sheets, sheetIdClean, [cachedLockRow]);
          if (allLocks.invoice.locked) {
            return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Invoice automation is currently running - try again in a moment" });
          }

          if (!dbInvRes?.error) {
            const dbInvRows = dbInvRes.data || [];
            const invFormatRule = String(cfgRes?.data?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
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
              const detail = normalizeAccountingInvoiceDbRow(matched);
              return detail ? { rechargedAmountGbp: detail.rechargedAmountGbp || 0, lineItems: detail.lineItems || [] } : null;
            };

            const inbox = [];
            for (const dRow of invDisc?.rows || []) {
              if (!dRow?.discrepancy_flags?.missing) continue;
              const snap = dRow.app_snapshot || {};
              const invoiceNo = String(snap.invNo || dRow.entity_key || "").trim();
              if (!invoiceNo) continue;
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
              inbox.push({
                invoiceNo, client, job, currency, sentDate, dueDate, fullyPaidOn, status,
                amount: totalExclVAT !== 0 ? totalExclVAT : invoiceAmt,
                grossAmount: invoiceAmt, vatAmount: vatIncluded,
                isMissing: true,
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
          const [cfgRes, invCompGrid, dbInvRes] = await Promise.all([
            supabase
              .from("pulse_master_sync_configs")
              .select("data_chg_alert_grid, inv_app_list_meta")
              .eq("client_id", sbCtx.clientId)
              .maybeSingle(),
            loadPersistedOrEvaluateMasterComparisonTab(sbCtx, "InvComp"),
            (async () => {
              const rows = [];
              const PAGE_SIZE = 1000;
              for (let from = 0; ; from += PAGE_SIZE) {
                const { data, error } = await supabase
                  .from("accounting_invoices")
                  .select("invoice_number, currency_code, currency_rate, recharged_amount, line_items")
                  .eq("client_id", sbCtx.clientId)
                  .eq("record_kind", "invoice")
                  .order("id", { ascending: true })
                  .range(from, from + PAGE_SIZE - 1);
                if (error) return { data: rows, error };
                if (Array.isArray(data) && data.length > 0) rows.push(...data);
                if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
              }
              return { data: rows, error: null };
            })(),
          ]);

          const cachedLockRow = cfgRes?.data?.data_chg_alert_grid?.[3]?.slice(1, 9) || [];
          const allLocks = await checkAllGASLocks(sheets, sheetIdClean, [cachedLockRow]);
          if (allLocks.invoice.locked) {
            return res.status(200).json({ success: true, inbox: [], locked: true, lockMessage: "Invoice automation is currently running - try again in a moment" });
          }

          if (Array.isArray(invCompGrid) && invCompGrid.length > 0 && !dbInvRes?.error) {
            const dbInvRows = dbInvRes.data || [];
            const invFormatRule = String(cfgRes?.data?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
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
              const detail = normalizeAccountingInvoiceDbRow(matched);
              return detail ? { rechargedAmountGbp: detail.rechargedAmountGbp || 0, lineItems: detail.lineItems || [] } : null;
            };

            const nativeRows = invCompGrid.slice(5, 1000);
            const inbox = [];
            for (const row of nativeRows) {
              if (!row || row.length === 0) continue;
              const entry = buildInboxEntry(row, lookupNativeMeta);
              if (entry) inbox.push(entry);
            }

            const payload = { success: true, inbox };
            await set2TierCache(cacheKey, payload, 60);
            return res.status(200).json(payload);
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

export async function fetchInvoiceDetailsForClient({
  sheets,
  masterSheetId = "",
  clientSheetId = "",
  clientName = "",
  invoiceNo = "",
  bypassCache = false,
}) {
  const cleanInvNo = String(invoiceNo || "").replace(/^#/, "").trim();
  if (!cleanInvNo || cleanInvNo.length > 120) {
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
  const cacheKey = cacheTargetId ? `pulse:pma:invoice_detail:${cacheTargetId}:${cleanInvNo.toLowerCase()}` : "";
  if (cacheKey && !bypassCache && bypassCache !== "true") {
    const cached = await get2TierCache(cacheKey);
    if (cached && cached.success) {
      return cached;
    }
  }

  // Fast Path: Query relational accounting_invoices table directly by indexed (client_id, invoice_number)
  if (sbCtx?.clientId && sbCtx.masterReadMode === "relational") {
    try {
      const supabase = getSupabaseAdmin();
      if (supabase) {
        const selectCols =
          "external_id, invoice_number, contact_name, reference, description, invoice_type, issue_date, due_date, fully_paid_date, sent_to_contact, status, sub_total, tax_total, total, amount_paid, amount_due, currency_code, currency_rate, recharged_amount, line_items";

        const { data: exactRows, error: exactErr } = await supabase
          .from("accounting_invoices")
          .select(selectCols)
          .eq("client_id", sbCtx.clientId)
          .eq("record_kind", "invoice")
          .ilike("invoice_number", escapeIlikeExact(cleanInvNo))
          .limit(5);

        if (!exactErr) {
          let matchedRow = Array.isArray(exactRows) && exactRows.length > 0 ? exactRows[0] : null;

          if (!matchedRow) {
            const cleanNoZeros = cleanInvNo.replace(/^0+(?=\d)/, "") || cleanInvNo;
            const [suffixRes, cfgRes] = await Promise.all([
              supabase
                .from("accounting_invoices")
                .select(selectCols)
                .eq("client_id", sbCtx.clientId)
                .eq("record_kind", "invoice")
                .ilike("invoice_number", `%${escapeIlikeExact(cleanNoZeros)}`)
                .limit(25),
              supabase
                .from("pulse_master_sync_configs")
                .select("inv_app_list_meta")
                .eq("client_id", sbCtx.clientId)
                .maybeSingle(),
            ]);
            if (!suffixRes.error && Array.isArray(suffixRes.data) && suffixRes.data.length > 0) {
              const invFormatRule = String(cfgRes?.data?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
              matchedRow = matchInvoiceRowByNumberAndRule(suffixRes.data, invFormatRule, cleanInvNo);
            }
          }

          if (matchedRow) {
            const detail = normalizeAccountingInvoiceDbRow(matchedRow);
            const payload = {
              success: true,
              foundInAccounting: Boolean(detail),
              detail: detail || null,
            };
            if (cacheKey) await set2TierCache(cacheKey, payload, 60);
            return payload;
          }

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
  const { masterSheetId, clientSheetId, clientName, invoiceNo, bypassCache } = input;
  const cleanInvNo = String(invoiceNo || "").replace(/^#/, "").trim();
  if (!cleanInvNo || cleanInvNo.length > 120) {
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

export async function handleCreateOutgoingsVendor(req, res, sheets) {
  const { clientSheetId, masterSheetId, vendorName, vatFlag, invTiming, payTiming, deliveryPct } = req.body;
  if (!clientSheetId || !vendorName) return res.status(400).json({ success: false, error: "Missing clientSheetId or vendorName" });
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const cleanVendorName = String(vendorName || "").trim();

    const directVendorRes = await createOutgoingsVendorDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      vendorName: cleanVendorName,
      vatFlag,
      invTiming,
      payTiming,
      deliveryPct,
    });
    if (directVendorRes?.handled) {
      if (directVendorRes.alreadyExisted) {
        return res.status(200).json({
          success: true,
          sheetRow: directVendorRes.sheetRow,
          vendor: directVendorRes.vendor,
          alreadyExisted: true,
        });
      }
      const cleanMasterId = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
      await invalidatePmaClientCache(sheetIdClean, cleanMasterId, ["outgoings"]).catch(e => console.warn("Cache invalidate failed:", e.message));
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directVendorRes.tenantClient,
        category: "EXPENSES",
        action: "Vendor Created",
        summary: `Created new contractor/vendor '${cleanVendorName}' for ${directVendorRes.tenantClient || "Client"} (Row ${directVendorRes.sheetRow})`,
        details: {
          vendorName: cleanVendorName,
          vatFlag: vatFlag || "Yes",
          invTiming: invTiming || "Next",
          payTiming: payTiming || "Next",
          deliveryPct: directVendorRes.vendor.deliveryPct,
          row: directVendorRes.sheetRow,
          clientName: directVendorRes.tenantClient,
        },
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, sheetRow: directVendorRes.sheetRow, vendor: directVendorRes.vendor });
    }

    const checkResp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Outgoings!A13:E110",
    });
    const rows = checkResp.data.values || [];

    const pctNum = parseFloat(String(deliveryPct !== undefined && deliveryPct !== "" ? deliveryPct : "100").replace(/%/g, ""));
    const pctString = `${Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 100}%`;

    // 1. Check if vendor already exists in Outgoings
    for (let i = 0; i < rows.length; i++) {
      const existingName = String(rows[i]?.[0] || "").trim();
      if (existingName && existingName.toLowerCase() === cleanVendorName.toLowerCase()) {
        const existingRow = 13 + i;
        const existingVendorObj = {
          sheetRow: existingRow,
          name: existingName,
          vatFlag: String(rows[i]?.[1] || vatFlag || "Yes").trim(),
          invTiming: String(rows[i]?.[2] || invTiming || "Next").trim(),
          payTiming: String(rows[i]?.[3] || payTiming || "Next").trim(),
          deliveryPct: String(rows[i]?.[4] || pctString).trim(),
          cells: {},
        };
        return res.status(200).json({
          success: true,
          sheetRow: existingRow,
          vendor: existingVendorObj,
          alreadyExisted: true,
        });
      }
    }

    // 2. Find next available row in contractors section (rows 13 to 110)
    let lastPopulatedRow = 12;
    for (let i = rows.length - 1; i >= 0; i--) {
      const val = String(rows[i]?.[0] || "").trim();
      if (val && !val.startsWith("=") && val.toLowerCase() !== "contractors") {
        lastPopulatedRow = 13 + i;
        break;
      }
    }
    const newRow = lastPopulatedRow + 1;
    if (newRow > 110) return res.status(400).json({ success: false, error: "Contractors section is full (max row 110)" });

    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Outgoings!A${newRow}:E${newRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[sanitizeFormulaInput(cleanVendorName), sanitizeFormulaInput(String(vatFlag || "Yes")), sanitizeFormulaInput(String(invTiming || "Next")), sanitizeFormulaInput(String(payTiming || "Next")), pctString]] },
    });

    await applySheetFontFormat(sheets, sheetIdClean, "Outgoings", newRow - 1, newRow, 0, 50, "Arial", 9);

    // Invalidate server-side caches immediately across L1/L2
    const cleanMasterId = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
    await invalidatePmaClientCache(sheetIdClean, cleanMasterId, ["outgoings"]).catch(e => console.warn("Cache invalidate failed:", e.message));

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "EXPENSES",
      action: "Vendor Created",
      summary: `Created new contractor/vendor '${cleanVendorName}' for ${tenantClient || "Client"} (Row ${newRow})`,
      details: {
        vendorName: cleanVendorName,
        vatFlag: vatFlag || "Yes",
        invTiming: invTiming || "Next",
        payTiming: payTiming || "Next",
        deliveryPct: pctString,
        row: newRow,
        clientName: tenantClient
      }
    }).catch(e => console.error("PMA log failed:", e));

    const newVendorObj = {
      sheetRow: newRow,
      name: cleanVendorName,
      vatFlag: vatFlag || "Yes",
      invTiming: invTiming || "Next",
      payTiming: payTiming || "Next",
      deliveryPct: pctString,
      cells: {},
    };

    return res.status(200).json({ success: true, sheetRow: newRow, vendor: newVendorObj });
  } catch (err) {
    console.error("❌ create_outgoings_vendor error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleUpdateOutgoingsVendor(req, res, sheets) {
  const { clientSheetId, masterSheetId, sheetRow, outgoingItemUuid, vendorName, vatFlag, invTiming, payTiming, deliveryPct } = req.body;
  if (!clientSheetId || (!sheetRow && !outgoingItemUuid)) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or sheetRow" });
  }

  let rowNum = parseInt(sheetRow, 10);
  if (outgoingItemUuid) {
    try {
      const anchor = await resolveAuthoritativeInputAnchor({
        spreadsheetId: clientSheetId,
        clientName: req.body?.clientName || "",
        entityType: "outgoing_item",
        entityUuid: outgoingItemUuid,
        expectedSection: "contractor",
        fallbackRowNum: rowNum,
      });
      if (anchor.rowNum) rowNum = anchor.rowNum;
    } catch (anchorErr) {
      return res.status(anchorErr.statusCode || 409).json({ success: false, error: anchorErr.message });
    }
  }
  if (isNaN(rowNum) || rowNum < 13 || rowNum > 110) {
    return res.status(400).json({ success: false, error: "Invalid row for Outgoings contractor" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directVendorUpd = await updateOutgoingsVendorDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body?.clientName || "",
      sheetRow: rowNum,
      outgoingItemUuid,
      vendorName,
      vatFlag,
      invTiming,
      payTiming,
      deliveryPct,
    });
    if (directVendorUpd?.handled) {
      const cleanMasterId = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
      await invalidatePmaClientCache(sheetIdClean, cleanMasterId, ["outgoings"]).catch(e => console.warn("Cache invalidate failed:", e.message));
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directVendorUpd.tenantClient,
        category: "EXPENSES",
        action: "Vendor Updated",
        summary: `Updated contractor '${directVendorUpd.vendor.name}' in Outgoings (Row ${directVendorUpd.sheetRow})`,
        details: {
          vendorName: directVendorUpd.vendor.name,
          vatFlag: directVendorUpd.vendor.vatFlag,
          invTiming: directVendorUpd.vendor.invTiming,
          payTiming: directVendorUpd.vendor.payTiming,
          deliveryPct: directVendorUpd.vendor.deliveryPct,
          row: directVendorUpd.sheetRow,
          clientName: directVendorUpd.tenantClient,
        },
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, sheetRow: directVendorUpd.sheetRow, vendor: directVendorUpd.vendor });
    }

    const cleanVendorName = String(vendorName || "").trim();
    if (!cleanVendorName) {
      return res.status(400).json({ success: false, error: "Contractor name cannot be blank" });
    }

    const pctNum = parseFloat(String(deliveryPct !== undefined && deliveryPct !== "" ? deliveryPct : "100").replace(/%/g, ""));
    const pctString = `${Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 100}%`;

    const cleanVat = String(vatFlag || "Yes").trim().toLowerCase().startsWith("n") ? "No" : "Yes";
    const cleanInvTiming = String(invTiming || "Next").trim().toLowerCase().startsWith("cur") ? "Curr" : "Next";
    const cleanPayTiming = String(payTiming || "Next").trim().toLowerCase().startsWith("cur") ? "Curr" : "Next";

    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Outgoings!A${rowNum}:E${rowNum}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [[
          sanitizeFormulaInput(cleanVendorName),
          sanitizeFormulaInput(cleanVat),
          sanitizeFormulaInput(cleanInvTiming),
          sanitizeFormulaInput(cleanPayTiming),
          pctString
        ]]
      },
    });

    await applySheetFontFormat(sheets, sheetIdClean, "Outgoings", rowNum - 1, rowNum, 0, 5, "Arial", 9);

    // Invalidate server-side caches immediately across L1/L2
    const cleanMasterId = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
    await invalidatePmaClientCache(sheetIdClean, cleanMasterId, ["outgoings"]).catch(e => console.warn("Cache invalidate failed:", e.message));

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "EXPENSES",
      action: "Vendor Updated",
      summary: `Updated contractor '${cleanVendorName}' in Outgoings (Row ${rowNum})`,
      details: {
        vendorName: cleanVendorName,
        vatFlag: cleanVat,
        invTiming: cleanInvTiming,
        payTiming: cleanPayTiming,
        deliveryPct: pctString,
        row: rowNum,
        clientName: tenantClient
      }
    }).catch(e => console.error("PMA log failed:", e));

    const updatedVendorObj = {
      sheetRow: rowNum,
      name: cleanVendorName,
      vatFlag: cleanVat,
      invTiming: cleanInvTiming,
      payTiming: cleanPayTiming,
      deliveryPct: pctString,
    };

    return res.status(200).json({ success: true, sheetRow: rowNum, vendor: updatedVendorObj });
  } catch (err) {
    console.error("❌ update_outgoings_vendor error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export function parseOutgoingsMonthHeaders_(headerCells) {
  const SHEET_EPOCH = new Date(1899, 11, 30);
  const months = [];
  for (let i = 6; i < (headerCells || []).length; i++) {
    const cell = headerCells[i];
    if (!cell) continue;
    const fv = cell.formattedValue || "";
    const ev = cell.effectiveValue;
    if (fv.toLowerCase().includes("total") || fv.toLowerCase().includes("fy")) continue;

    let dateObj = null;
    if (ev?.numberValue) {
      const d = new Date(SHEET_EPOCH.getTime() + ev.numberValue * 86400000);
      if (!isNaN(d.getTime()) && d.getFullYear() > 2020) dateObj = d;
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
  const firstBlockIdx = note.indexOf("{App ID:");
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
  const rawBlocks = blockText.split(/(?=\{App ID:)/).map((s) => s.trim()).filter(Boolean);
  for (const raw of rawBlocks) {
    if (!raw.includes("{App ID:")) continue;
    const getTag = (key) => {
      const m = raw.match(new RegExp(`\\{${key}:\\s*([^}]*)\\}`, "i"));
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
  return { topNote, blocks };
}

export async function handleGetOutgoings(req, res, sheets) {
  const { clientSheetId, bypassCache, _forceInputsReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const cacheKey = `pulse:pma:outgoings:${sheetIdClean}`;
    const forceMode =
      _forceInputsReadMode === "grid" || _forceInputsReadMode === "relational"
        ? _forceInputsReadMode
        : null;

    const fetchFreshFn = async () => {
      const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
      const useRelReads = forceMode
        ? forceMode === "relational"
        : Boolean(sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational" && sbCtx?.clientId);

      let headerCells = [];
      let contractorRows = [];
      let extraRows = [];
      let keyInfoResp = null;
      let relLookup = null;
      let usedRelReads = false;

      if (useRelReads && sbCtx?.clientId) {
        const [relBundle, kiResp] = await Promise.all([
          preloadClientRelationalInputsBundle(sbCtx, { includeOutgoings: true }).catch(() => null),
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: ["KeyInfo!B15", "KeyInfo!D8"],
          }).catch(() => null),
        ]);
        keyInfoResp = kiResp;
        if (relBundle?.rollups?._outgoingsRollups) {
          usedRelReads = true;
          const outState = reconstructRelationalTabFromBundle(relBundle, "Outgoings");
          headerCells = buildRelationalSheetRowData(outState, "Outgoings", { startRow0: 0, endRow0: 0, startCol0: 0, endCol0: 58, notesOnly: false })?.[0]?.values || [];
          contractorRows = buildRelationalSheetRowData(outState, "Outgoings", { startRow0: 12, endRow0: 109, startCol0: 0, endCol0: 58, notesOnly: false });
          extraRows = buildRelationalSheetRowData(outState, "Outgoings", { startRow0: 110, endRow0: 249, startCol0: 0, endCol0: 58, notesOnly: false });
          relLookup = relBundle.relLookup;
        }
      }

      if (!usedRelReads) {
        const [gridResp, kiResp, fetchedLookup] = await Promise.all([
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges: ["Outgoings!A1:BG1", "Outgoings!A13:BG110", "Outgoings!A111:BG250"],
            includeGridData: true,
            fields: "sheets.data.rowData.values(formattedValue,note,effectiveValue)",
          }),
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: ["KeyInfo!B15", "KeyInfo!D8"],
          }).catch(() => null),
          sbCtx?.inputsMode === "relational"
            ? getClientRelationalInputsLookup(sbCtx, { includeEmployees: false, includeOutgoing: true }).catch(() => null)
            : Promise.resolve(null),
        ]);
        keyInfoResp = kiResp;
        relLookup = fetchedLookup;
        const sheetGrids = gridResp.data.sheets?.[0]?.data || [];
        headerCells = sheetGrids[0]?.rowData?.[0]?.values || [];
        contractorRows = sheetGrids[1]?.rowData || [];
        extraRows = sheetGrids[2]?.rowData || [];
      }

      const kiRanges = keyInfoResp?.data?.valueRanges || [];
      const revFocus = String(kiRanges[0]?.values?.[0]?.[0] || "Revenue").trim();
      const rawDcMode = String(kiRanges[1]?.values?.[0]?.[0] || "Contractors").trim();
      const directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");

      const months = parseOutgoingsMonthHeaders_(headerCells);
      const parseNoteParts = parseOutgoingsNoteParts_;

      const contractors = [];
      for (let r = 0; r < contractorRows.length; r++) {
        const rowCells = contractorRows[r]?.values || [];
        const name = String(rowCells[0]?.formattedValue || "").trim();
        if (!name) continue;
        if (name.toLowerCase() === "contractors" || name.startsWith("Total") || name.startsWith("=")) continue;

        const vatFlag = String(rowCells[1]?.formattedValue || "").trim();
        const invTiming = String(rowCells[2]?.formattedValue || "").trim();
        const payTiming = String(rowCells[3]?.formattedValue || "").trim();
        const deliveryPct = String(rowCells[4]?.formattedValue || "").trim();

        const cells = {};
        for (const month of months) {
          const cellData = rowCells[month.colIndex];
          const note = cellData?.note || "";
          const value = cellData?.formattedValue || "";
          const { topNote, blocks } = parseNoteParts(note);
          cells[month.colLetter] = { value, note, topNote, blocks };
        }

        const relOut = relLookup?.outgoingsByRow?.get(13 + r) || null;
        contractors.push({
          sheetRow: 13 + r,
          outgoingItemUuid: relOut?.id || null,
          name,
          vatFlag,
          invTiming,
          payTiming,
          deliveryPct,
          cells,
        });
      }

      const extraOutgoingsRows = [];
      for (let r = 0; r < extraRows.length; r++) {
        const rowCells = extraRows[r]?.values || [];
        const name = String(rowCells[0]?.formattedValue || "").trim();
        if (!name || name.startsWith("Total") || name.startsWith("=")) continue;

        const vatFlag = String(rowCells[1]?.formattedValue || "").trim();
        const invTiming = String(rowCells[2]?.formattedValue || "").trim();
        const payTiming = String(rowCells[3]?.formattedValue || "").trim();
        const deliveryPct = String(rowCells[4]?.formattedValue || "").trim();

        const cells = {};
        let hasAnyNoteOrValue = false;
        for (const month of months) {
          const cellData = rowCells[month.colIndex];
          const note = cellData?.note || "";
          const value = cellData?.formattedValue || "";
          if (note || value) hasAnyNoteOrValue = true;
          const { topNote, blocks } = parseNoteParts(note);
          cells[month.colLetter] = { value, note, topNote, blocks };
        }

        if (hasAnyNoteOrValue || r === 0) {
          extraOutgoingsRows.push({ sheetRow: 111 + r, name, vatFlag, invTiming, payTiming, deliveryPct, cells });
        }
      }

      // Row 111 is "Making up CoS" formula row; Row 112 is the "Zero" override row
      const row111Values = extraRows[0]?.values || [];
      const row112Values = extraRows[1]?.values || [];
      const cosRawName = String(row111Values[0]?.formattedValue || "").trim();
      const cosPct = String(row112Values[0]?.formattedValue || "").trim();

      const makingUpCosCells = {};
      for (const month of months) {
        const cell111 = row111Values[month.colIndex];
        const cell112 = row112Values[month.colIndex];

        const val111Str = cell111?.formattedValue || "";
        const val111Num = typeof cell111?.effectiveValue?.numberValue === "number"
          ? cell111.effectiveValue.numberValue
          : parseFloat(String(val111Str).replace(/[^0-9.-]/g, "")) || 0;

        const raw112 = String(cell112?.formattedValue || cell112?.effectiveValue?.stringValue || "").trim();
        const isZero = raw112.toUpperCase() === "ZERO";

        makingUpCosCells[month.colLetter] = {
          amount: val111Num,
          formatted: val111Str || (val111Num ? `£${val111Num.toLocaleString("en-GB")}` : "£0"),
          isZero,
          overrideValue: raw112,
          note: cell111?.note || "",
        };
      }

      const makingUpCos = {
        name: cosRawName || "Making up Cos",
        pct: cosPct || "",
        cells: makingUpCosCells,
      };

      return {
        success: true,
        contractors,
        extraOutgoingsRows,
        months,
        directCostsMode,
        makingUpCos,
        inputsReadMode: usedRelReads ? "relational" : "grid",
      };
    };

    const payload = forceMode
      ? await fetchFreshFn()
      : (
        await resolvePortalCache({
          cacheKey,
          bypassCache: Boolean(bypassCache),
          l1TtlSecs: 120,
          redisTtlSecs: 86400,
          isValidPayload: (c) =>
            c &&
            Array.isArray(c.contractors) &&
            c.directCostsMode !== undefined &&
            c.makingUpCos !== undefined &&
            (c.contractors.length === 0 || c.contractors[0]?.deliveryPct !== undefined),
          fetchFreshFn,
        })
      ).data;

    const callerUser = getSessionUser(req);
    let responsePayload = payload;
    if (responsePayload && callerUser && !canViewSalariesAndDividends(callerUser)) {
      const RESTRICTED_OUTGOINGS_RE = /salar|divid|payroll|wages|director|remuneration|net pay|pension|paye|\bnic\b/i;
      const filteredExtra = Array.isArray(responsePayload.extraOutgoingsRows)
        ? responsePayload.extraOutgoingsRows.filter((row) => {
          const sr = Number(row?.sheetRow);
          if ((sr >= 115 && sr <= 124) || (sr >= 230 && sr <= 239)) return false;
          return !RESTRICTED_OUTGOINGS_RE.test(String(row?.name || ""));
        })
        : responsePayload.extraOutgoingsRows;
      responsePayload = {
        ...responsePayload,
        extraOutgoingsRows: filteredExtra,
      };
    }

    return res.status(200).json(responsePayload);
  } catch (err) {
    console.error("❌ get_outgoings error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

const _inFlightSharedJobsRaw = new Map();

/**
 * Shared raw Confirmed (+ optional Pipeline) and KeyInfo loader for PMA endpoints.
 * Deduplicates Confirmed!A1:DD and KeyInfo reads in L1 memory across Jobs, Invoices, Direct Costs, and Retainers.
 * Stored strictly in L1 memoryCache (never remote Redis) to avoid saturating the Redis TCP socket.
 */
export async function getSharedClientConfirmedAndKeyInfo(
  sheets,
  rawSheetId,
  { includePipeline = false, bypassCache = false, keyInfoOnly = false } = {}
) {
  const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(rawSheetId) || rawSheetId);
  const sharedKey = keyInfoOnly
    ? `pulse:pma:shared_jobs_keyinfo:${sheetIdClean}`
    : `pulse:pma:shared_jobs_raw:${sheetIdClean}`;

  if (!bypassCache) {
    const cached = memoryCache.get(sharedKey);
    if (keyInfoOnly) {
      if (cached && cached.accountingTool !== undefined && cached.externalSheetLinkingEnabled !== undefined) return cached;
    } else if (cached && Array.isArray(cached.confRows) && cached.externalSheetLinkingEnabled !== undefined && (!includePipeline || cached.hasPipeline)) {
      return cached;
    }
  }

  const inFlightAll = !keyInfoOnly ? _inFlightSharedJobsRaw.get(`${sheetIdClean}:all`) : null;
  if (inFlightAll && !bypassCache) {
    return inFlightAll;
  }
  const inFlightKey = `${sheetIdClean}:${keyInfoOnly ? "ki" : (includePipeline ? "all" : "conf")}`;
  if (_inFlightSharedJobsRaw.has(inFlightKey) && !bypassCache) {
    return _inFlightSharedJobsRaw.get(inFlightKey);
  }

  const fetchPromise = (async () => {
    const targetConfMaxRow = 2500;
    const targetPipeMaxRow = 1000;

    const ranges = [
      ...(keyInfoOnly ? [] : [`Confirmed!A1:DD${targetConfMaxRow}`]),
      ...(!keyInfoOnly && includePipeline ? [`Pipeline!A1:DD${targetPipeMaxRow}`] : []),
      "KeyInfo!B15",
      "KeyInfo!D8",
      "KeyInfo!C23:C26",
      "KeyInfo!G32:G75",
      "KeyInfo!Q4",
      "KeyInfo!Q8:Q9",
      "KeyInfo!D18",
      "KeyInfo!D11:D13",
      "KeyInfo!D15:D16",
      "KeyInfo!F18",
      "KeyInfo!I3",
    ];

    let confRows = [];
    let pipeRows = [];
    let revFocus = "Revenue";
    let rawDcMode = "Contractors";
    let productLines = [];
    let leadSources = [];
    let accountingTool = "None";
    let crmTool = "None";
    let crmDrives = "NA";
    let noEndDateRetainerMonths = 18;
    let jobCostingStyle = "Standard";
    let standardChargeOutRate = 0;
    let contractorDayRate = 0;
    let splitMethod = "EvenByMonth";
    let splitEnabled = false;
    let retainerDur = "Raw date rounding";
    let externalSheetLinkingEnabled = false;

    const offset = keyInfoOnly ? 0 : (includePipeline ? 2 : 1);

    try {
      const batchResp = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetIdClean,
        ranges,
        valueRenderOption: "FORMATTED_VALUE",
      });
      const vRanges = batchResp.data.valueRanges || [];
      confRows = keyInfoOnly ? [] : (vRanges[0]?.values || []);
      pipeRows = !keyInfoOnly && includePipeline ? vRanges[1]?.values || [] : [];
      revFocus = String(vRanges[offset]?.values?.[0]?.[0] || "Revenue").trim();
      rawDcMode = String(vRanges[offset + 1]?.values?.[0]?.[0] || "Contractors").trim();
      productLines = (vRanges[offset + 2]?.values || []).flat().map((v) => String(v || "").trim()).filter(Boolean);
      leadSources = (vRanges[offset + 3]?.values || []).flat().map((v) => String(v || "").trim()).filter(Boolean);
      if (vRanges[offset + 4]?.values?.[0]?.[0]) accountingTool = String(vRanges[offset + 4].values[0][0]).trim();
      if (vRanges[offset + 5]?.values?.[0]?.[0]) crmTool = String(vRanges[offset + 5].values[0][0]).trim();
      if (vRanges[offset + 5]?.values?.[1]?.[0]) crmDrives = String(vRanges[offset + 5].values[1][0]).trim();
      const parsedD18 = parseInt(String(vRanges[offset + 6]?.values?.[0]?.[0] || "").trim(), 10);
      if (!isNaN(parsedD18) && parsedD18 > 0) noEndDateRetainerMonths = parsedD18;
      const d11Data = vRanges[offset + 7]?.values || [];
      if (d11Data?.[0]?.[0]) jobCostingStyle = String(d11Data[0][0]).trim();
      if (d11Data?.[1]?.[0] !== undefined) standardChargeOutRate = parseFloat(String(d11Data[1][0]).replace(/[£$€,\s]/g, "")) || 0;
      if (d11Data?.[2]?.[0] !== undefined) contractorDayRate = parseFloat(String(d11Data[2][0]).replace(/[£$€,\s]/g, "")) || 0;
      const d15Data = vRanges[offset + 8]?.values || [];
      if (d15Data?.[0]?.[0]) splitMethod = String(d15Data[0][0]).trim();
      splitEnabled = String(d15Data?.[1]?.[0] || "").trim().toLowerCase() === "yes";
      if (vRanges[offset + 9]?.values?.[0]?.[0]) retainerDur = String(vRanges[offset + 9].values[0][0]).trim();
      externalSheetLinkingEnabled = String(vRanges[offset + 10]?.values?.[0]?.[0] || "").trim().toLowerCase() === "yes";
    } catch (_) {
      if (!keyInfoOnly) {
        try {
          const cResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!A1:DD${targetConfMaxRow}`,
            valueRenderOption: "FORMATTED_VALUE",
          });
          confRows = cResp.data.values || [];
        } catch (_) { }
        if (includePipeline) {
          try {
            const pResp = await sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: `Pipeline!A1:DD${targetPipeMaxRow}`,
              valueRenderOption: "FORMATTED_VALUE",
            });
            pipeRows = pResp.data.values || [];
          } catch (_) { }
        }
      }
    }

    // Automatic overflow check for Confirmed (2501..5000)
    if (
      !keyInfoOnly &&
      confRows.length >= targetConfMaxRow &&
      Boolean(confRows[targetConfMaxRow - 1]?.[0] || confRows[targetConfMaxRow - 1]?.[1])
    ) {
      try {
        const r = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Confirmed!A${targetConfMaxRow + 1}:DD5000`,
          valueRenderOption: "FORMATTED_VALUE",
        });
        if (r.data?.values?.length) confRows = [...confRows, ...r.data.values];
      } catch (_) { }
    }

    if ((accountingTool === "None" || !accountingTool) && redisClient?.isOpen) {
      try {
        const sbCtxFallback = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
        const clientNameMatch = sbCtxFallback?.clientName || confRows[1]?.[0] || pipeRows[1]?.[0] || "";
        if (clientNameMatch) {
          const normKey = String(clientNameMatch).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
          const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
          if (rawCfg) {
            const parsedCfg = JSON.parse(rawCfg);
            if (parsedCfg?.accountingTool) accountingTool = parsedCfg.accountingTool;
          }
        }
      } catch (_) { }
    }

    const directCostsMode =
      revFocus.toLowerCase() === "income"
        ? "Pass-through"
        : rawDcMode === "Pass-through"
          ? "Pass-through"
          : "Contractors";

    const existing = memoryCache.get(sharedKey);
    const finalPipeRows = includePipeline ? pipeRows : existing?.pipeRows || [];
    const hasPipeline = Boolean(includePipeline || existing?.hasPipeline);

    const sharedPayload = {
      confRows,
      pipeRows: finalPipeRows,
      hasPipeline,
      revFocus,
      directCostsMode,
      productLines,
      leadSources,
      accountingTool,
      crmTool,
      crmDrives,
      noEndDateRetainerMonths,
      jobCostingStyle,
      standardChargeOutRate,
      contractorDayRate,
      splitMethod,
      splitEnabled,
      retainerDur,
      externalSheetLinkingEnabled,
    };

    memoryCache.set(sharedKey, sharedPayload, 120);
    return sharedPayload;
  })();

  _inFlightSharedJobsRaw.set(inFlightKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    _inFlightSharedJobsRaw.delete(inFlightKey);
  }
}

function enrichJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum) {
  if (!relJob || !Array.isArray(jobRows)) return;
  for (const r of jobRows) {
    const rowOffset = Number(r.rowNum) - parentRowNum;
    if (r.isParent) {
      r.jobUuid = relJob.id;
      r.retainerSeriesId = relJob.retainer_series_id || null;
    } else if (rowOffset > 0 && relLookup?.retainerPeriodsByJobOffset) {
      const pRec = relLookup.retainerPeriodsByJobOffset.get(`${relJob.id}:${rowOffset}`);
      if (pRec?.id) r.retainerPeriodId = pRec.id;
    }
    if (Array.isArray(r.invoiceSlots)) {
      r.invoiceSlots = r.invoiceSlots.map((slot) => {
        const relInv = relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:${rowOffset}:${Number(slot.slotNum) - 1}`);
        return relInv
          ? { ...slot, invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null }
          : slot;
      });
    }
    if (Array.isArray(r.expenseSlots)) {
      r.expenseSlots = r.expenseSlots.map((slot) => {
        const relExp = relLookup.expensesByJobRowSlot?.get(`${relJob.id}:${rowOffset}:${Number(slot.slotNum) - 1}`);
        return relExp
          ? { ...slot, expenseUuid: relExp.id, accountingDirectCostId: relExp.accounting_direct_cost_id || null }
          : slot;
      });
    }
  }
}

export function sortAssignmentJobsByRelevance_(jobs = [], parseDateFn = parseSheetDate) {
  const now = new Date();
  const endOfCurrentMonthMs = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999).getTime();
  return [...jobs].sort((a, b) => {
    const da = parseDateFn(a.rows?.[0]?.startDate || a.startDate);
    const db = parseDateFn(b.rows?.[0]?.startDate || b.startDate);
    if (!da && !db) return 0;
    if (!da) return 1;
    if (!db) return -1;
    const ta = da.getTime();
    const tb = db.getTime();
    const aFuture = ta > endOfCurrentMonthMs;
    const bFuture = tb > endOfCurrentMonthMs;
    if (aFuture !== bFuture) return aFuture ? 1 : -1;
    // Active / past jobs: most recent first; future forecast jobs: nearest future first
    return aFuture ? (ta - tb) : (tb - ta);
  });
}

export async function handleGetDirectCostsJobs(req, res, sheets) {
  const { clientSheetId, showAll, bypassCache, _forceJobsReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    const useRelationalReads =
      _forceJobsReadMode === "relational"
        ? true
        : _forceJobsReadMode === "grid"
          ? false
          : (sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational");
    const cacheKey = _forceJobsReadMode
      ? `pulse:pma:direct_costs_jobs:${sheetIdClean}:probe:${_forceJobsReadMode}:${showAll ? "all" : "active"}`
      : `pulse:pma:direct_costs_jobs:${sheetIdClean}:${showAll ? "all" : "active"}`;

    const result = await resolvePortalCache({
      cacheKey,
      bypassCache: Boolean(bypassCache || _forceJobsReadMode),
      l1TtlSecs: 120,
      redisTtlSecs: _forceJobsReadMode ? 10 : 86400,
      isValidPayload: (c) => c && Array.isArray(c.jobs) && c.directCostsMode !== undefined && c.schemaV === 2,
      fetchFreshFn: async () => {
        let rows = [];
        let directCostsMode = "Contractors";
        let relLookup = null;
        const extLinksPromise = sbCtx?.clientId
          ? getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} }))
          : Promise.resolve({ byJobId: {}, byTabRow: {} });

        if (useRelationalReads && sbCtx?.clientId) {
          const [sharedKi, relBundle] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
              keyInfoOnly: true,
            }),
            preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }),
          ]);
          if (relBundle?.tabHeaders?.Confirmed) {
            directCostsMode = sharedKi.directCostsMode || "Contractors";
            rows = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 }).rows;
            relLookup = relBundle.relLookup || null;
          } else {
            const shared = await getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
            });
            rows = shared.confRows || [];
            directCostsMode = shared.directCostsMode || "Contractors";
          }
        } else {
          const [shared, fetchedLookup] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
            }),
            sbCtx?.jobsMode === "relational" ? getClientRelationalJobsLookup(sbCtx).catch(() => null) : Promise.resolve(null),
          ]);
          rows = shared.confRows || [];
          directCostsMode = shared.directCostsMode || "Contractors";
          relLookup = fetchedLookup;
        }
        const extLinksMap = await extLinksPromise.catch(() => ({ byJobId: {}, byTabRow: {} }));

        const parseSheetDateLocal = (d) => {
          if (!d) return null;
          const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
          if (!m) return null;
          const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
          const mIdx = months[m[2].toLowerCase()];
          if (mIdx === undefined) return null;
          const yr = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
          return new Date(yr, mIdx, parseInt(m[1]));
        };
        const sixMonthsAgo = new Date();
        sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

        const colVal = (row, idx) => row[idx] !== undefined ? row[idx] : "";
        const buildRowData = (rowNum, row, isParent) => ({
          rowNum, isParent,
          client: colVal(row, 0), jobName: colVal(row, 1), projectCode: colVal(row, 2),
          rechargedExpenses: colVal(row, 17),
          splitStr: colVal(row, 30),
          revenue: colVal(row, 32), directCosts: colVal(row, 33), vat: colVal(row, 34),
          projectRetainer: colVal(row, 35), startDate: colVal(row, 37), endDate: colVal(row, 38),
          leftToInvoice: colVal(row, 74),
          likelihood: null, copiedToConf: null,
          invoiceSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 41 : n === 2 ? 48 : 55;
            return {
              slotNum: n, amount: colVal(row, base), ref: colVal(row, base + 1), sentDate: colVal(row, base + 2),
              daysToPay: colVal(row, base + 3), status: canonicalizeInvoiceStatus(colVal(row, base + 4)),
              ofWhichRechgd: colVal(row, base + 5), costMonth: colVal(row, base + 6), highlighted: false
            };
          }),
          expenseSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 75 : n === 2 ? 82 : 89;
            return {
              slotNum: n, description: colVal(row, base), amount: colVal(row, base + 1), vat: colVal(row, base + 2),
              date: colVal(row, base + 3), daysToPay: colVal(row, base + 4), status: canonicalizeExpenseStatus(colVal(row, base + 5)),
              transactionId: colVal(row, base + 6), highlighted: false
            };
          }),
        });

        const jobs = [];
        let ri = 1;
        while (ri < rows.length) {
          const row = rows[ri] || [];
          const client = String(row[0] || "").trim();
          const jobName = String(row[1] || "").trim();
          const budgetNum = parseFloat(String(row[33] || "").replace(/[£$€,\s]/g, "")) || 0;
          if (!client && !jobName) { ri++; continue; }

          const parentRowNum = ri + 1;
          const jobRows = [buildRowData(parentRowNum, row, true)];
          let cj = ri + 1;
          while (cj < rows.length) {
            const next = rows[cj] || [];
            const nc = String(next[0] || "").trim();
            const nj = String(next[1] || "").trim();
            const nRevenue = String(next[32] || "").trim();
            const nBudget = parseFloat(String(next[33] || "").replace(/[£$€,\s]/g, "")) || 0;
            const nStart = String(next[37] || "").trim();
            if (nc === client && nj === jobName && !nRevenue && !nBudget && !nStart) {
              jobRows.push(buildRowData(cj + 1, next, false));
              cj++;
            } else {
              break;
            }
          }
          ri = cj;

          let realCostsTotal = 0;
          let hasAnyExpenses = false;
          for (const jr of jobRows) {
            for (const slot of jr.expenseSlots) {
              const isReal = (slot.transactionId || slot.description) && !isPlaceholderExpense(slot);
              if (isReal) {
                realCostsTotal += parseFloat(String(slot.amount || "").replace(/[£$€,\s]/g, "")) || 0;
                hasAnyExpenses = true;
              } else if (slot.amount || slot.description || slot.transactionId) {
                hasAnyExpenses = true;
              }
            }
          }
          const unreceivedCosts = budgetNum - realCostsTotal;

          const hasDirectCosts = budgetNum > 0 || hasAnyExpenses;
          const parentStart = parseSheetDateLocal(row[37]);
          const parentEnd = parseSheetDateLocal(row[38]);
          let hasRecentDate = (parentStart && parentStart >= sixMonthsAgo) || (parentEnd && parentEnd >= sixMonthsAgo);
          if (!hasRecentDate) {
            for (const jr of jobRows) {
              const rStart = parseSheetDateLocal(jr.startDate);
              const rEnd = parseSheetDateLocal(jr.endDate);
              if ((rStart && rStart >= sixMonthsAgo) || (rEnd && rEnd >= sixMonthsAgo)) {
                hasRecentDate = true;
                break;
              }
              for (const slot of jr.expenseSlots) {
                const sDate = parseSheetDateLocal(slot.date);
                if (sDate && sDate >= sixMonthsAgo) {
                  hasRecentDate = true;
                  break;
                }
              }
              if (hasRecentDate) break;
            }
          }

          const passesFilter = showAll ? true : (hasDirectCosts && hasRecentDate);
          if (passesFilter) {
            const vrMeta = parseVariableRetainerTag(colVal(row, 30));
            const isVarRet = String(colVal(row, 35) || "").toLowerCase().includes("retainer") && Boolean(vrMeta);
            const relJob = relLookup?.jobsByTabAndRow?.get(`confirmed:${parentRowNum}`) || null;
            const extLinks = (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) || extLinksMap?.byTabRow?.[`Confirmed:${parentRowNum}`] || null;
            if (relJob) enrichJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum);
            if (extLinks && jobRows[0]) jobRows[0].externalSheetLinks = extLinks;
            if (isVarRet && jobRows[0]) {
              jobRows[0].isVariableRetainer = true;
              if (vrMeta) jobRows[0].varRetainerMeta = vrMeta;
            }
            jobs.push({
              client,
              jobName,
              projectCode: row[2] || "",
              ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || null } : {}),
              isVariableRetainer: isVarRet,
              ...(vrMeta ? { varRetainerMeta: vrMeta } : {}),
              ...(extLinks ? { externalSheetLinks: extLinks } : {}),
              rows: jobRows,
              unreceivedCosts,
            });
          }
        }

        const sortedJobs = sortAssignmentJobsByRelevance_(jobs, parseSheetDateLocal);

        return { success: true, schemaV: 2, jobs: sortedJobs, directCostsMode };
      },
    });

    return res.status(200).json(result.data);
  } catch (err) {
    console.error("❌ get_direct_costs_jobs error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetInvoiceJobs(req, res, sheets) {
  const { clientSheetId, showAll, bypassCache, _forceJobsReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    const useRelationalReads =
      _forceJobsReadMode === "relational"
        ? true
        : _forceJobsReadMode === "grid"
          ? false
          : (sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational");
    const cacheKey = _forceJobsReadMode
      ? `pulse:pma:invoice_jobs:${sheetIdClean}:probe:${_forceJobsReadMode}:${showAll ? "all" : "active"}`
      : `pulse:pma:invoice_jobs:${sheetIdClean}:${showAll ? "all" : "active"}`;

    const result = await resolvePortalCache({
      cacheKey,
      bypassCache: Boolean(bypassCache || _forceJobsReadMode),
      l1TtlSecs: 120,
      redisTtlSecs: _forceJobsReadMode ? 10 : 86400,
      isValidPayload: (c) => c && Array.isArray(c.jobs) && c.hasAccountingIntegration !== undefined && c.schemaV === 2,
      fetchFreshFn: async () => {
        let shared = null;
        let rows = [];
        let relLookup = null;
        const extLinksPromise = sbCtx?.clientId
          ? getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} }))
          : Promise.resolve({ byJobId: {}, byTabRow: {} });

        if (useRelationalReads && sbCtx?.clientId) {
          const [sharedKi, relBundle] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
              keyInfoOnly: true,
            }),
            preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }),
          ]);
          if (relBundle?.tabHeaders?.Confirmed) {
            shared = sharedKi;
            rows = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 }).rows;
            relLookup = relBundle.relLookup || null;
          } else {
            shared = await getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
            });
            rows = shared.confRows || [];
          }
        } else {
          const [sharedRaw, fetchedLookup] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
            }),
            sbCtx?.jobsMode === "relational" ? getClientRelationalJobsLookup(sbCtx).catch(() => null) : Promise.resolve(null),
          ]);
          shared = sharedRaw;
          rows = shared.confRows || [];
          relLookup = fetchedLookup;
        }
        const extLinksMap = await extLinksPromise.catch(() => ({ byJobId: {}, byTabRow: {} }));

        const accountingTool = shared.accountingTool || "None";
        const crmTool = shared.crmTool || "None";
        const crmDrives = shared.crmDrives || "NA";
        const hasAccountingIntegration = ["xero", "quickbooks", "qb"].some(t => accountingTool.toLowerCase().includes(t));

        const parseSheetDateLocal = (d) => {
          if (!d) return null;
          const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
          if (!m) return null;
          const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
          const mIdx = months[m[2].toLowerCase()];
          if (mIdx === undefined) return null;
          const yr = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
          return new Date(yr, mIdx, parseInt(m[1]));
        };

        const colVal = (row, idx) => row[idx] !== undefined ? row[idx] : "";
        const buildRowData = (rowNum, row, isParent) => ({
          rowNum, isParent,
          client: colVal(row, 0), jobName: colVal(row, 1), projectCode: colVal(row, 2),
          rechargedExpenses: colVal(row, 17),
          splitStr: colVal(row, 30),
          revenue: colVal(row, 32), directCosts: colVal(row, 33), vat: colVal(row, 34),
          projectRetainer: colVal(row, 35), startDate: colVal(row, 37), endDate: colVal(row, 38),
          leftToInvoice: colVal(row, 74),
          likelihood: null, copiedToConf: null,
          invoiceSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 41 : n === 2 ? 48 : 55;
            return {
              slotNum: n, amount: colVal(row, base), ref: colVal(row, base + 1), sentDate: colVal(row, base + 2),
              daysToPay: colVal(row, base + 3), status: canonicalizeInvoiceStatus(colVal(row, base + 4)),
              ofWhichRechgd: colVal(row, base + 5), costMonth: colVal(row, base + 6), highlighted: false
            };
          }),
          expenseSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 75 : n === 2 ? 82 : 89;
            return {
              slotNum: n, description: colVal(row, base), amount: colVal(row, base + 1), vat: colVal(row, base + 2),
              date: colVal(row, base + 3), daysToPay: colVal(row, base + 4), status: canonicalizeExpenseStatus(colVal(row, base + 5)),
              transactionId: colVal(row, base + 6), highlighted: false
            };
          }),
        });

        const jobs = [];
        let ri = 1;
        while (ri < rows.length) {
          const row = rows[ri] || [];
          const client = String(row[0] || "").trim();
          const jobName = String(row[1] || "").trim();
          const rechargedNum = parseFloat(String(row[17] || "").replace(/[£$€,\s]/g, "")) || 0;
          const revenueNum = parseFloat(String(row[32] || "").replace(/[£$€,\s]/g, "")) || 0;
          if (!client && !jobName) { ri++; continue; }

          const parentRowNum = ri + 1;
          const jobRows = [buildRowData(parentRowNum, row, true)];
          let cj = ri + 1;
          while (cj < rows.length) {
            const next = rows[cj] || [];
            const nc = String(next[0] || "").trim();
            const nj = String(next[1] || "").trim();
            const nRecharged = parseFloat(String(next[17] || "").replace(/[£$€,\s]/g, "")) || 0;
            const nRevenue = String(next[32] || "").trim();
            const nBudget = parseFloat(String(next[33] || "").replace(/[£$€,\s]/g, "")) || 0;
            const nStart = String(next[37] || "").trim();
            if (nc === client && nj === jobName && !nRevenue && !nBudget && !nRecharged && !nStart) {
              jobRows.push(buildRowData(cj + 1, next, false));
              cj++;
            } else {
              break;
            }
          }
          ri = cj;

          let realInvoicedTotal = 0;
          for (const jr of jobRows) {
            for (const slot of jr.invoiceSlots) {
              const ref = String(slot.ref || "").trim();
              const isReal = ref && !isPlaceholderInvoice(ref, slot.status) && !isDraftInvoice(ref, slot.status);
              if (isReal) realInvoicedTotal += parseFloat(String(slot.amount || "").replace(/[£$€,\s]/g, "")) || 0;
            }
          }
          const uninvoicedAmount = (revenueNum + rechargedNum) - realInvoicedTotal;
          const passesFilter = showAll || uninvoicedAmount > 0;
          if (passesFilter) {
            const vrMeta = parseVariableRetainerTag(colVal(row, 30));
            const isVarRet = String(colVal(row, 35) || "").toLowerCase().includes("retainer") && Boolean(vrMeta);
            const relJob = relLookup?.jobsByTabAndRow?.get(`confirmed:${parentRowNum}`) || null;
            const extLinks = (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) || extLinksMap?.byTabRow?.[`Confirmed:${parentRowNum}`] || null;
            if (relJob) enrichJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum);
            if (extLinks && jobRows[0]) jobRows[0].externalSheetLinks = extLinks;
            if (isVarRet && jobRows[0]) {
              jobRows[0].isVariableRetainer = true;
              if (vrMeta) jobRows[0].varRetainerMeta = vrMeta;
            }
            jobs.push({
              client,
              jobName,
              projectCode: row[2] || "",
              ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || null } : {}),
              isVariableRetainer: isVarRet,
              ...(vrMeta ? { varRetainerMeta: vrMeta } : {}),
              ...(extLinks ? { externalSheetLinks: extLinks } : {}),
              rows: jobRows,
              uninvoicedAmount,
            });
          }
        }

        const sortedJobs = sortAssignmentJobsByRelevance_(jobs, parseSheetDateLocal);

        return { success: true, schemaV: 2, jobs: sortedJobs, accountingTool, crmTool, crmDrives, hasAccountingIntegration };
      },
    });

    return res.status(200).json(result.data);
  } catch (err) {
    console.error("❌ get_invoice_jobs error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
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

async function getPendingJobFieldOverlay_(sheetIdClean) {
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

async function recordPendingJobFieldOverlay_(sheetIdClean, batchData) {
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

async function clearPendingJobFieldOverlay_(sheetIdClean, batchId) {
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

function applyPendingJobFieldOverlayToJobs_(jobs, overlayEntries) {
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

export async function handleGetAllClientJobs(req, res, sheets) {
  const { clientSheetId, tabName = "All", bypassCache, _forceJobsReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  if (tabName && tabName !== "All" && tabName !== "Confirmed" && tabName !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName. Must be All, Confirmed, or Pipeline." });
  }
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    const useRelationalReads =
      _forceJobsReadMode === "relational"
        ? true
        : _forceJobsReadMode === "grid"
          ? false
          : (sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational");
    const cacheKey = _forceJobsReadMode
      ? `pulse:pma:jobs:${sheetIdClean}:probe:${_forceJobsReadMode}:${tabName || "All"}`
      : `pulse:pma:jobs:${sheetIdClean}:${tabName || "All"}`;

    if (bypassCache && !_forceJobsReadMode && sbCtx?.clientName) {
      invalidateMasterEngineCache(sbCtx.clientName, "client", tabName === "All" ? ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs", "Outgoings"] : [tabName]);
      await invalidatePmaClientCache(sheetIdClean, sbCtx?.masterSheetId || null, ["jobs"]).catch(() => { });
    }

    const result = await resolvePortalCache({
      cacheKey,
      bypassCache: Boolean(bypassCache || _forceJobsReadMode),
      l1TtlSecs: 120,
      redisTtlSecs: _forceJobsReadMode ? 10 : 1800,
      isValidPayload: (c) => c && Array.isArray(c.jobs) && c.hasAccountingIntegration !== undefined && c.splitEnabled !== undefined && c.externalSheetLinkingEnabled !== undefined,
      fetchFreshFn: async () => {
        const NOTE_COL_INDICES = [0, 41, 48, 55, 75, 82, 89];
        const notesMap = { Confirmed: {}, Pipeline: {} };

        const populateNotesFromResp = (notesResp) => {
          (notesResp?.data?.sheets || []).forEach((s) => {
            const title = s.properties?.title;
            if (!title || !notesMap[title]) return;
            for (const blk of s.data || []) {
              const startR = blk?.startRow || 0;
              const rData = blk?.rowData || [];
              for (let rIdx = 0; rIdx < rData.length; rIdx++) {
                const rCells = rData[rIdx]?.values;
                if (!rCells || !rCells.length) continue;
                for (const cIdx of NOTE_COL_INDICES) {
                  const noteVal = rCells[cIdx]?.note;
                  if (noteVal) {
                    notesMap[title][`${startR + rIdx + 1}:${cIdx}`] = noteVal;
                  }
                }
              }
            }
          });
        };

        let shared = null;
        let relLookup = null;
        let confRows = [];
        let pipeRows = [];
        const initialConfNoteCap = 600;
        const initialPipeNoteCap = 300;
        let usedRelationalReadPath = false;

        const extLinksPromise = sbCtx?.clientId
          ? getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} }))
          : Promise.resolve({ byJobId: {}, byTabRow: {} });

        if (useRelationalReads && sbCtx?.clientId) {
          const [sharedKi, relBundle] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: tabName !== "Confirmed",
              bypassCache: Boolean(bypassCache),
              keyInfoOnly: true,
            }),
            preloadClientRelationalJobsBundle(sbCtx, {
              includeConfirmed: tabName !== "Pipeline",
              includePipeline: tabName !== "Confirmed",
            }),
          ]);
          shared = sharedKi;
          const hasRequiredTabHeaders = Boolean(
            relBundle &&
            (tabName === "Pipeline" || Boolean(relBundle.tabHeaders?.Confirmed)) &&
            (tabName === "Confirmed" || Boolean(relBundle.tabHeaders?.Pipeline))
          );
          if (hasRequiredTabHeaders) {
            usedRelationalReadPath = true;
            relLookup = relBundle.relLookup;
            if (tabName !== "Pipeline") {
              const builtConf = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 });
              confRows = builtConf.rows;
              notesMap.Confirmed = builtConf.notesByRowCol;
            }
            if (tabName !== "Confirmed") {
              const builtPipe = buildRelationalFormattedTabRowsFromBundle(relBundle, "Pipeline", { maxColLimit: 107 });
              pipeRows = builtPipe.rows;
              notesMap.Pipeline = builtPipe.notesByRowCol;
            }
          }
        }

        if (!usedRelationalReadPath) {
          const initialNotesRanges = [];
          if (tabName === "All" || !tabName || tabName === "Confirmed") {
            initialNotesRanges.push(`Confirmed!A1:CL${initialConfNoteCap}`);
          }
          if (tabName === "All" || !tabName || tabName === "Pipeline") {
            initialNotesRanges.push(`Pipeline!A1:CL${initialPipeNoteCap}`);
          }

          const [sharedRaw, fetchedRelLookup] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: tabName !== "Confirmed",
              bypassCache: Boolean(bypassCache),
            }),
            sbCtx?.jobsMode === "relational"
              ? getClientRelationalJobsLookup(sbCtx).catch(async () => {
                await new Promise((r) => setTimeout(r, 250));
                return getClientRelationalJobsLookup(sbCtx).catch(() => null);
              })
              : Promise.resolve(null),
            initialNotesRanges.length > 0
              ? sheets.spreadsheets
                .get({
                  spreadsheetId: sheetIdClean,
                  ranges: initialNotesRanges,
                  fields: "sheets(properties.title,data(startRow,rowData.values.note))",
                })
                .then(populateNotesFromResp)
                .catch((err) => {
                  console.warn("⚠️ get_all_client_jobs: could not fetch cell notes:", err?.message);
                })
              : Promise.resolve(),
          ]);

          shared = sharedRaw;
          relLookup = fetchedRelLookup;
          confRows = tabName === "Pipeline" ? [] : (shared.confRows || []);
          pipeRows = tabName === "Confirmed" ? [] : (shared.pipeRows || []);
        }

        let extLinksMap = { byJobId: {}, byTabRow: {} };
        try {
          extLinksMap = await extLinksPromise;
        } catch (_) { }

        let productLines = [...(shared.productLines || [])];
        let leadSources = [...(shared.leadSources || [])];
        const accountingTool = shared.accountingTool || "None";
        const crmTool = shared.crmTool || "None";
        const crmDrives = shared.crmDrives || "NA";
        const noEndDateRetainerMonths = shared.noEndDateRetainerMonths || 18;
        const jobCostingStyle = shared.jobCostingStyle || "Standard";
        const standardChargeOutRate = shared.standardChargeOutRate || 0;
        const contractorDayRate = shared.contractorDayRate || 0;
        const splitEnabled = Boolean(shared.splitEnabled);
        const splitMethod = shared.splitMethod || "EvenByMonth";

        if (!usedRelationalReadPath) {
          // If active job rows exceed initial note cap, fetch only the remaining tail note rows
          const getLastActiveRowCount = (rowsArr) => {
            if (!Array.isArray(rowsArr)) return 0;
            for (let i = rowsArr.length - 1; i >= 0; i--) {
              const r = rowsArr[i];
              if (r && (r[0] || r[1] || r[32] || r[41] || r[42] || r[48] || r[55] || r[75] || r[82] || r[89])) {
                return i + 1;
              }
            }
            return 0;
          };
          const confNoteMaxRow = Math.min(getLastActiveRowCount(confRows) + 5, 2500);
          const pipeNoteMaxRow = Math.min(getLastActiveRowCount(pipeRows) + 5, 1000);
          const overflowNotesRanges = [];
          if ((tabName === "All" || !tabName || tabName === "Confirmed") && confNoteMaxRow > initialConfNoteCap) {
            overflowNotesRanges.push(`Confirmed!A${initialConfNoteCap + 1}:CL${confNoteMaxRow}`);
          }
          if ((tabName === "All" || !tabName || tabName === "Pipeline") && pipeNoteMaxRow > initialPipeNoteCap) {
            overflowNotesRanges.push(`Pipeline!A${initialPipeNoteCap + 1}:CL${pipeNoteMaxRow}`);
          }
          if (overflowNotesRanges.length > 0) {
            try {
              const overflowNotesResp = await sheets.spreadsheets.get({
                spreadsheetId: sheetIdClean,
                ranges: overflowNotesRanges,
                fields: "sheets(properties.title,data(startRow,rowData.values.note))",
              });
              populateNotesFromResp(overflowNotesResp);
            } catch (_) { }
          }
        }

        const colVal = (row, idx) => row[idx] !== undefined ? row[idx] : "";

        const getNote = (sheetTitle, rowNum, colIdx) => {
          return notesMap[sheetTitle]?.[`${rowNum}:${colIdx}`] || "";
        };

        // Dynamically locate "Copied to confirmed tab?" column in Pipeline headers, fallback to 107 (Column DD)
        let pipelineCopiedColIdx = 107;
        if (pipeRows && pipeRows.length > 0) {
          for (let r = 0; r < Math.min(pipeRows.length, 5); r++) {
            const hRow = pipeRows[r] || [];
            const found = hRow.findIndex((h) => {
              const s = String(h || "").trim().toLowerCase();
              return s.includes("copied") || s.includes("conf?");
            });
            if (found !== -1) {
              pipelineCopiedColIdx = found;
              break;
            }
          }
        }

        const isJobCosting = isJobCostingStyle({
          d11Val: jobCostingStyle,
          headers: confRows?.[0] || pipeRows?.[0] || []
        });

        const buildRowData = (rowNum, row, isParent, currentTab) => ({
          rowNum, isParent, tabName: currentTab,
          isJobCosting,
          note: getNote(currentTab, rowNum, 0),
          client: colVal(row, 0), jobName: colVal(row, 1), projectCode: colVal(row, 2),
          dateConf: colVal(row, 3),
          leadSrc: colVal(row, 4),
          unevenSplit: colVal(row, 30),
          revenue: colVal(row, 32), directCosts: colVal(row, 33), vat: colVal(row, 34),
          projectRetainer: colVal(row, 35), prodLine: colVal(row, 36),
          startDate: colVal(row, 37), endDate: colVal(row, 38),
          rechargedExpenses: currentTab === "Confirmed" ? colVal(row, 17) : "",
          ...(isJobCosting ? {
            fixedVariable: colVal(row, 7),
            jobRevenue: colVal(row, 8),
            contractorCosts: colVal(row, 10),
            equivDays: colVal(row, 12),
            equivContractorCosts: colVal(row, 13),
            contractorCostsCheck: colVal(row, 14),
            externalCosts: colVal(row, 16),
            propSuccFeePct: colVal(row, 19),
            propSuccFeeAmt: colVal(row, 20),
            propSuccFeeRec: colVal(row, 21),
            invNo: colVal(row, 27),
          } : {}),
          likelihood: currentTab === "Pipeline" ? formatLikelihood(colVal(row, 39)) : (formatLikelihood(colVal(row, 39)) || "100%"),
          copiedToConf: currentTab === "Pipeline" ? colVal(row, pipelineCopiedColIdx) : null,
          leftToInvoice: colVal(row, 74),
          costsOutstanding: colVal(row, 106),
          invoiceSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 41 : n === 2 ? 48 : 55;
            return {
              slotNum: n,
              amount: colVal(row, base),
              ref: colVal(row, base + 1),
              sentDate: colVal(row, base + 2),
              daysToPay: colVal(row, base + 3),
              status: canonicalizeInvoiceStatus(colVal(row, base + 4)),
              ofWhichRechgd: currentTab === "Confirmed" ? colVal(row, base + 5) : "",
              costMonth: currentTab === "Confirmed" ? colVal(row, base + 6) : "",
              highlighted: false,
              note: getNote(currentTab, rowNum, base)
            };
          }),
          expenseSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 75 : n === 2 ? 82 : 89;
            return {
              slotNum: n,
              description: colVal(row, base),
              amount: colVal(row, base + 1),
              vat: colVal(row, base + 2),
              date: colVal(row, base + 3),
              daysToPay: colVal(row, base + 4),
              status: canonicalizeExpenseStatus(colVal(row, base + 5)),
              transactionId: colVal(row, base + 6),
              highlighted: false,
              note: getNote(currentTab, rowNum, base)
            };
          }),
        });

        const deletedConfEntries = new Set(memoryCache.get(`deleted_job_rows:${sheetIdClean}:confirmed`) || []);
        const deletedPipeEntries = new Set(memoryCache.get(`deleted_job_rows:${sheetIdClean}:pipeline`) || []);

        const parseTabJobs = (rows, currentTab) => {
          const deletedEntriesSet = currentTab === "Pipeline" ? deletedPipeEntries : deletedConfEntries;
          const tabJobs = [];
          let ri = currentTab === "Pipeline" ? 5 : 1;
          while (ri < rows.length) {
            const row = rows[ri] || [];
            const parentRowNum = ri + 1;

            const client = String(row[0] || "").trim();
            const jobName = String(row[1] || "").trim();
            if (!client && !jobName) { ri++; continue; }

            const rowSig = `${parentRowNum}:${client.toLowerCase()}:${jobName.toLowerCase()}`;
            if (deletedEntriesSet.has(rowSig)) { ri++; continue; }

            const jobRows = [buildRowData(parentRowNum, row, true, currentTab)];
            let cj = ri + 1;
            while (cj < rows.length) {
              const next = rows[cj] || [];
              const nc = String(next[0] || "").trim();
              const nj = String(next[1] || "").trim();
              const nRecharged = currentTab === "Confirmed" ? String(next[17] || "").trim() : "";
              const nRevenue = String(next[32] || "").trim();
              const nStart = String(next[37] || "").trim();
              const nEnd = String(next[38] || "").trim();

              const hasParentIndicators = (nStart !== "" || nEnd !== "") || (nRevenue !== "" && parseFloat(String(nRevenue).replace(/[^0-9.-]/g, "")) > 0) || (nRecharged !== "" && parseFloat(String(nRecharged).replace(/[^0-9.-]/g, "")) > 0);
              if (hasParentIndicators) {
                break;
              }

              const clientMatches = !nc || nc.toLowerCase() === client.toLowerCase();
              const jobMatches = (nj && nj.toLowerCase() === jobName.toLowerCase()) || (!nj && (next[41] || next[42] || (currentTab === "Confirmed" && (next[46] || next[47])) || next[75] || next[76]));

              if (clientMatches && jobMatches) {
                jobRows.push(buildRowData(cj + 1, next, false, currentTab));
                cj++;
              } else {
                break;
              }
            }
            ri = cj;

            // Skip pipeline jobs that have been copied to confirmed tab (Column DD == "Yes")
            if (currentTab === "Pipeline") {
              const parentCopiedVal = String(colVal(row, pipelineCopiedColIdx) || "").trim().toLowerCase();
              if (parentCopiedVal === "yes" || parentCopiedVal === "y") {
                continue;
              }
            }

            const vrMeta = parseVariableRetainerTag(colVal(row, 30));
            const isVarRet = String(colVal(row, 35) || "").toLowerCase().includes("retainer") && Boolean(vrMeta);
            const relJob = relLookup?.jobsByTabAndRow?.get(`${currentTab.toLowerCase()}:${parentRowNum}`) || null;
            const extLinks = (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) || extLinksMap?.byTabRow?.[`${currentTab}:${parentRowNum}`] || null;
            if (relJob) {
              enrichJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum);
              if (extLinks && jobRows[0]) jobRows[0].externalSheetLinks = extLinks;
            } else if (extLinks) {
              jobRows.forEach((r) => {
                if (r.isParent) r.externalSheetLinks = extLinks;
              });
            }
            tabJobs.push({
              id: `${currentTab.toLowerCase()}_${parentRowNum}`,
              jobUuid: relJob?.id || null,
              retainerSeriesId: relJob?.retainer_series_id || null,
              tabName: currentTab,
              status: currentTab,
              client,
              jobName,
              projectCode: row[2] || "",
              copiedToConf: currentTab === "Pipeline" ? colVal(row, pipelineCopiedColIdx) : null,
              note: getNote(currentTab, parentRowNum, 0),
              isVariableRetainer: isVarRet,
              ...(vrMeta ? { varRetainerMeta: vrMeta } : {}),
              ...(extLinks ? { externalSheetLinks: extLinks } : {}),
              rows: jobRows
            });
          }
          return tabJobs;
        };

        let jobs = [];
        if (tabName === "All" || !tabName) {
          const confJobs = parseTabJobs(confRows, "Confirmed");
          const pipeJobs = parseTabJobs(pipeRows, "Pipeline");
          jobs = [...confJobs, ...pipeJobs];
        } else if (tabName === "Confirmed") {
          jobs = parseTabJobs(confRows, "Confirmed");
        } else {
          jobs = parseTabJobs(pipeRows, "Pipeline");
        }

        const parseSheetDate = (d) => {
          if (!d) return null;
          const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
          if (!m) return null;
          const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
          const mIdx = months[m[2].toLowerCase()];
          if (mIdx === undefined) return null;
          const yr = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
          return new Date(yr, mIdx, parseInt(m[1]));
        };

        jobs.sort((a, b) => {
          const da = parseSheetDate(a.rows[0]?.startDate);
          const db = parseSheetDate(b.rows[0]?.startDate);
          if (!da && !db) return 0;
          if (!da) return 1;
          if (!db) return -1;
          return db - da;
        });

        const distinctPl = new Set(productLines);
        const distinctLs = new Set(leadSources);
        const distinctClients = new Set();
        jobs.forEach(j => {
          if (j.client) distinctClients.add(String(j.client).trim());
          j.rows?.forEach(r => {
            if (r.client) distinctClients.add(String(r.client).trim());
            if (r.prodLine) distinctPl.add(String(r.prodLine).trim());
            if (r.leadSrc) distinctLs.add(String(r.leadSrc).trim());
          });
        });
        productLines = Array.from(distinctPl).filter(Boolean).sort();
        leadSources = Array.from(distinctLs).filter(Boolean).sort();
        const existingClients = Array.from(distinctClients).filter(Boolean).sort();
        const hasAccountingIntegration = ["xero", "quickbooks", "qb"].some(t => accountingTool.toLowerCase().includes(t));
        return {
          success: true,
          jobs,
          productLines,
          leadSources,
          existingClients,
          accountingTool,
          crmTool,
          crmDrives,
          clientMode: sbCtx?.clientMode || "sheet",
          jobsMode: sbCtx?.jobsMode || "grid",
          jobsReadMode: usedRelationalReadPath ? "relational" : "grid",
          fetchedAt: new Date().toISOString(),
          hasAccountingIntegration,
          noEndDateRetainerMonths,
          isJobCosting,
          jobCostingStyle: isJobCosting ? "JobCosting" : "Standard",
          standardChargeOutRate,
          contractorDayRate,
          splitEnabled,
          splitMethod,
          externalSheetLinkingEnabled: Boolean(shared?.externalSheetLinkingEnabled),
        };
      },
    });

    const overlayEntries = await getPendingJobFieldOverlay_(sheetIdClean);
    const overlaidJobs = overlayEntries.length > 0
      ? applyPendingJobFieldOverlayToJobs_(result.data?.jobs, overlayEntries)
      : result.data?.jobs;

    return res.status(200).json({
      ...result.data,
      ...(overlaidJobs !== undefined ? { jobs: overlaidJobs } : {}),
      clientMode: sbCtx?.clientMode || result.data?.clientMode || "sheet",
      jobsMode: sbCtx?.jobsMode || result.data?.jobsMode || "grid",
    });
  } catch (err) {
    console.error("❌ get_all_client_jobs error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

const JOB_COSTING_EDITABLE_COLS_ = new Set([5, 6, 7, 8, 9, 10, 11, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 28, 29]);

function isProtectedJobColumn_(tabName, colIdx0) {
  if (!Number.isInteger(colIdx0) || colIdx0 < 0 || colIdx0 > 130) return true;
  const invProtectedStart = tabName === "Confirmed" ? 62 : 60;
  return (
    (colIdx0 >= 5 && colIdx0 <= 29 && !JOB_COSTING_EDITABLE_COLS_.has(colIdx0)) ||
    colIdx0 === 31 ||
    colIdx0 === 40 ||
    (colIdx0 >= invProtectedStart && colIdx0 <= 74) ||
    (colIdx0 >= 96 && colIdx0 <= 106)
  );
}

function resolveValidatedJobEditCoord_(tabName, { cellRef, colLetter, rowNum, fallbackRowNum } = {}) {
  let colLetters = "";
  let resolvedRowNum = NaN;

  const hasCellRef = cellRef !== undefined && cellRef !== null && String(cellRef).trim() !== "";
  if (hasCellRef) {
    const cleanCellRef = String(cellRef).trim().toUpperCase();
    if (!/^[A-Z]{1,2}\d{1,4}$/.test(cleanCellRef)) {
      return { ok: false, error: `Invalid cell reference: ${cleanCellRef}` };
    }
    colLetters = cleanCellRef.replace(/[0-9]/g, "");
    resolvedRowNum = parseInt(cleanCellRef.replace(/[^0-9]/g, ""), 10);

    if (colLetter !== undefined && colLetter !== null && String(colLetter).trim() !== "") {
      if (String(colLetter).trim().toUpperCase() !== colLetters) {
        return { ok: false, error: "Mismatched colLetter and cellRef." };
      }
    }
    if (rowNum !== undefined && rowNum !== null && String(rowNum).trim() !== "") {
      const explicitRow = parseInt(String(rowNum), 10);
      if (explicitRow !== resolvedRowNum) {
        return { ok: false, error: "Mismatched rowNum and cellRef." };
      }
    }
  } else {
    colLetters = String(colLetter || "").trim().toUpperCase();
    if (!/^[A-Z]{1,2}$/.test(colLetters)) {
      return { ok: false, error: "Invalid colLetter format." };
    }
    const rawRow = rowNum !== undefined && rowNum !== null && String(rowNum).trim() !== "" ? rowNum : fallbackRowNum;
    resolvedRowNum = parseInt(String(rawRow || ""), 10);
  }

  if (!Number.isInteger(resolvedRowNum) || resolvedRowNum < 2 || resolvedRowNum > 5000) {
    return { ok: false, error: "Row number must be between 2 and 5000." };
  }

  const colIdx0 = colLetters.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
  if (isProtectedJobColumn_(tabName, colIdx0)) {
    return { ok: false, error: `Cannot overwrite protected formula column: ${colLetters}${resolvedRowNum}` };
  }

  return {
    ok: true,
    colLetters,
    rowNum: resolvedRowNum,
    cellRef: `${colLetters}${resolvedRowNum}`,
    colIdx0,
  };
}

async function isClientUnevenSplitEnabled_(sheets, sheetIdClean) {
  try {
    const resp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "KeyInfo!D16",
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    return String(resp.data?.values?.[0]?.[0] || "").trim().toLowerCase() === "yes";
  } catch {
    return false;
  }
}

export async function handleUpdateJobField(req, res, sheets) {
  const { clientSheetId, tabName, cellRef, value, colLetter, rowNum, fieldName, endClientName, jobName, jobUuid, rowOffset = 0 } = req.body;
  if (!clientSheetId || !tabName || (!cellRef && !colLetter)) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  if (tabName !== "Confirmed" && tabName !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName. Must be Confirmed or Pipeline." });
  }
  const coord = resolveValidatedJobEditCoord_(tabName, { cellRef, colLetter, rowNum });
  if (!coord.ok) {
    return res.status(400).json({ success: false, error: coord.error });
  }
  const colIdx0 = coord.colIdx0;
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const targetCol = coord.colLetters;
    let targetRow = coord.rowNum;
    let validatedCellRef = coord.cellRef;
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: tabName,
        fallbackRowNum: coord.rowNum,
      });
      if (anchor?.resolved && anchor.rowNum) {
        const off = Math.max(0, parseInt(rowOffset, 10) || 0);
        targetRow = anchor.rowNum + off;
        validatedCellRef = `${targetCol}${targetRow}`;
      }
    }
    const normalizedVal = ((targetCol === "AM" || targetCol === "G") && isNoEndDateSentinel(value))
      ? NO_END_DATE_SHEET_VALUE
      : (targetCol === "AN" ? normalizeLikelihoodInput(value) : value);
    const safeValue = sanitizeFormulaInput(normalizedVal);

    const directFieldRes = await updateJobFieldDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: req.body.masterSheetId || "",
      clientName: req.body.clientName || "",
      tabName,
      targetCol,
      targetRow,
      jobUuid,
      safeValue,
      endClientName: endClientName || "",
      jobName: jobName || "",
    });
    if (directFieldRes?.handled) {
      if (!directFieldRes.success) {
        return res.status(directFieldRes.statusCode || 400).json({
          success: false,
          error: directFieldRes.error || "Failed updating job field.",
        });
      }
      const FIELD_NAMES = {
        A: "Client",
        B: "Job Name",
        C: "Project Code",
        D: "Date Confirmed",
        E: "Lead Source",
        F: "Start Date",
        G: "End Date",
        I: "Revenue",
        K: "Direct Costs",
        R: "Recharged Expenses",
        AE: "Revenue Split",
        AG: "Revenue",
        AH: "Direct Costs",
        AI: "VAT",
        AJ: "Type",
        AK: "Product Line",
        AL: "Start Date",
        AM: "End Date",
        AN: "Likelihood",
        DD: "Copied to Confirmed",
      };
      const resolvedFieldName = fieldName || FIELD_NAMES[targetCol] || `Field ${targetCol}`;
      const resolvedClient = directFieldRes.resolvedClient || req.body.clientName || "";
      const resolvedEndClient = targetCol === "A" && value ? value : (endClientName || directFieldRes.resolvedEndClient || "");
      const resolvedJobName = targetCol === "B" && value ? value : (jobName || directFieldRes.resolvedJobName || "");
      const jobIdentifier = (resolvedEndClient && resolvedJobName)
        ? `"${resolvedEndClient} - ${resolvedJobName}"`
        : `"${resolvedJobName || resolvedEndClient || `Row ${targetRow}`}"`;
      const displayLogVal = targetCol === "AM" || targetCol === "G"
        ? formatJobEndDateDisplay(directFieldRes.normalizedVal, "")
        : directFieldRes.normalizedVal;
      const valStr = displayLogVal !== "" && displayLogVal !== null && displayLogVal !== undefined
        ? ` to "${displayLogVal}"`
        : " (cleared)";
      await invalidatePmaClientCache(sheetIdClean, req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(() => { });
      waitUntil(
        logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: resolvedClient,
          category: "JOB",
          action: `Job ${resolvedFieldName} Updated`,
          summary: `Updated ${resolvedFieldName} for ${jobIdentifier}${valStr}`,
          details: {
            tabName,
            cellRef: validatedCellRef,
            field: resolvedFieldName,
            endClient: resolvedEndClient,
            jobName: resolvedJobName,
            newValue: value,
            clientName: resolvedClient,
          },
        }).catch(e => console.error("PMA log failed:", e))
      );
      return res.status(200).json({
        success: true,
        backgroundProvisioning: Boolean(directFieldRes.backgroundProvisioning),
        invoiceSlotUpdates: directFieldRes.invoiceSlotUpdates ?? null,
        expenseSlotUpdates: directFieldRes.expenseSlotUpdates ?? null,
      });
    }

    const isFormulaDateStr_Fallback = (v) => typeof v === "string" && v.trim().startsWith("=");
    if (["AL", "AM", "F", "G"].includes(targetCol) && targetRow && !isFormulaDateStr_Fallback(safeValue)) {
      let existingStart = "";
      let existingEnd = "";
      try {
        const dateResp = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: [`${tabName}!F${targetRow}:G${targetRow}`, `${tabName}!AL${targetRow}:AM${targetRow}`],
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        );
        const fgRow = dateResp.data?.valueRanges?.[0]?.values?.[0] || [];
        const alAmRow = dateResp.data?.valueRanges?.[1]?.values?.[0] || [];
        existingStart = alAmRow[0] !== undefined && alAmRow[0] !== "" ? alAmRow[0] : (fgRow[0] ?? "");
        existingEnd = alAmRow[1] !== undefined && alAmRow[1] !== "" ? alAmRow[1] : (fgRow[1] ?? "");
      } catch (_) { }
      const effStart = (targetCol === "AL" || targetCol === "F") ? safeValue : existingStart;
      const effEnd = (targetCol === "AM" || targetCol === "G") ? safeValue : existingEnd;
      if (!isFormulaDateStr_Fallback(effStart) && !isFormulaDateStr_Fallback(effEnd)) {
        const dateCheck = validateDateRange(effStart, effEnd, {
          allowNoEndDate: isNoEndDateSentinel(effEnd),
          requireStart: false,
          requireEnd: false,
        });
        if (!dateCheck.valid) {
          return res.status(400).json({
            success: false,
            error: dateCheck.error || "End date cannot be earlier than start date.",
          });
        }
      }
    }

    // If Revenue (AG/I), Direct Costs (AH/K), Dates (AL/F, AM/G), or Type (AJ) change, synchronize placeholders or provision retainer rows
    let backgroundProvisioning = false;
    let invoiceSlotUpdates = [];
    let expenseSlotUpdates = [];
    const isProvisioningRetainer =
      tabName === "Confirmed" && targetRow && targetCol === "AJ" && String(safeValue || "").trim().toLowerCase() === "retainer";
    const needsPlaceholderAdjust =
      (tabName === "Confirmed" || tabName === "Pipeline") &&
      targetRow &&
      (["AG", "AH", "AL", "AM", "I", "K", "F", "G"].includes(targetCol) || (tabName === "Confirmed" && targetCol === "R"));

    if (isProvisioningRetainer) {
      let existingAeVal = "";
      try {
        const aeResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `${tabName}!AE${targetRow}`,
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        );
        existingAeVal = String(aeResp.data?.values?.[0]?.[0] || "");
      } catch (_) { }
      await sheets.spreadsheets.values.update({
        spreadsheetId: sheetIdClean,
        range: `${tabName}!${validatedCellRef}`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [[safeValue]] },
        _skipFormulaRecompute: true,
      });
      if (!parseVariableRetainerTag(existingAeVal)) {
        await provisionRetainerChildRows_(sheets, {
          clientSheetId: sheetIdClean,
          masterSheetId: req.body.masterSheetId,
          clientName: req.body.clientName || "",
          parentRowNum: targetRow,
          client: endClientName || "",
          jobName: jobName || "",
        });
      }
    } else if (needsPlaceholderAdjust) {
      const masterIdForTols = req.body.masterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean));
      const [preloadedGroup, preloadedTolerances] = await Promise.all([
        resolveFullJobRowGroup_(sheets, sheetIdClean, tabName, [targetRow]),
        masterIdForTols ? getToleranceValues(sheets, masterIdForTols) : Promise.resolve(null),
      ]);
      const isJobCosting = isJobCostingStyle({ headers: preloadedGroup?.allRows?.[0] || [] });
      let writeCol = targetCol;
      if (isJobCosting) {
        if (targetCol === "AL") writeCol = "F";
        else if (targetCol === "AM") writeCol = "G";
        else if (targetCol === "AG") writeCol = "I";
        else if (targetCol === "AH") writeCol = "K";
      }
      const writeColIdx0 = writeCol.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
      if (preloadedGroup) {
        if (!preloadedGroup.allRows[targetRow - 1]) preloadedGroup.allRows[targetRow - 1] = [];
        preloadedGroup.allRows[targetRow - 1][writeColIdx0] = safeValue;
        if (writeCol !== targetCol) {
          preloadedGroup.allRows[targetRow - 1][colIdx0] = safeValue;
        }
        if (targetRow === preloadedGroup.parentRowNum && preloadedGroup.parentRow) {
          preloadedGroup.parentRow[writeColIdx0] = safeValue;
          if (writeCol !== targetCol) preloadedGroup.parentRow[colIdx0] = safeValue;
        }
      }
      const combinedBatchData = [
        {
          range: `${tabName}!${writeCol}${targetRow}`,
          values: [[safeValue]],
        },
      ];
      if (isJobCosting) {
        const jcFormulas = getJobCostingRowFormulasLetterMap(tabName, targetRow, {
          hasExplicitContractorCosts: writeCol === "K" && String(safeValue || "").trim() !== ""
        });
        for (const [fCol, fStr] of Object.entries(jcFormulas)) {
          if (fCol === writeCol) continue;
          if (["AG", "AH", "AL", "AM", "M", "N", "O", "U", "AO"].includes(fCol)) {
            combinedBatchData.push({ range: `${tabName}!${fCol}${targetRow}`, values: [[fStr]] });
          }
        }
      }
      const adjustOpts = { preloadedGroup, preloadedTolerances, returnBatchDataOnly: true };

      if (targetCol === "AG" || targetCol === "I" || (tabName === "Confirmed" && targetCol === "R")) {
        const revNum = (targetCol === "AG" || targetCol === "I")
          ? (parseFloat(String(safeValue || "").replace(/[£$€,\s]/g, "")) || 0)
          : (parseFloat(String(preloadedGroup?.parentRow?.[32] || "0").replace(/[£$€,\s]/g, "")) || 0);
        const invAdj = await adjustJobInvoicePlaceholders_(sheets, sheetIdClean, tabName, [targetRow], revNum, masterIdForTols, null, adjustOpts).catch(e => {
          console.warn("Job revenue placeholder adjust failed:", e.message);
          return null;
        });
        if (invAdj?.slotUpdates) invoiceSlotUpdates = invAdj.slotUpdates;
        if (invAdj?.batchData?.length) combinedBatchData.push(...invAdj.batchData);
      } else if (targetCol === "AH" || targetCol === "K") {
        const costNum = parseFloat(String(safeValue || "").replace(/[£$€,\s]/g, "")) || 0;
        const expAdj = await adjustJobExpensePlaceholders_(sheets, sheetIdClean, tabName, [targetRow], costNum, masterIdForTols, null, adjustOpts).catch(e => {
          console.warn("Job expense placeholder adjust failed:", e.message);
          return null;
        });
        if (expAdj?.slotUpdates) expenseSlotUpdates = expAdj.slotUpdates;
        if (expAdj?.batchData?.length) combinedBatchData.push(...expAdj.batchData);
      } else if (targetCol === "AL" || targetCol === "AM" || targetCol === "F" || targetCol === "G") {
        const [invAdj, expAdj] = await Promise.all([
          adjustJobInvoicePlaceholders_(sheets, sheetIdClean, tabName, [targetRow], undefined, masterIdForTols, null, adjustOpts).catch(e => {
            console.warn("Job date invoice placeholder adjust failed:", e.message);
            return null;
          }),
          adjustJobExpensePlaceholders_(sheets, sheetIdClean, tabName, [targetRow], undefined, masterIdForTols, null, adjustOpts).catch(e => {
            console.warn("Job date expense placeholder adjust failed:", e.message);
            return null;
          }),
        ]);
        if (invAdj?.slotUpdates) invoiceSlotUpdates = invAdj.slotUpdates;
        if (invAdj?.batchData?.length) combinedBatchData.push(...invAdj.batchData);
        if (expAdj?.slotUpdates) expenseSlotUpdates = expAdj.slotUpdates;
        if (expAdj?.batchData?.length) combinedBatchData.push(...expAdj.batchData);
      }

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: combinedBatchData,
        },
        _skipFormulaRecompute: true,
      });
    } else {
      let writeCellRef = validatedCellRef;
      if (tabName === "Pipeline" && targetCol === "AN") {
        try {
          const anResp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: `Pipeline!AN${targetRow}`,
              valueRenderOption: "FORMULA",
            })
          );
          if (isJobCostingColJLikelihoodFormula(anResp.data?.values?.[0]?.[0])) {
            writeCellRef = `J${targetRow}`;
          }
        } catch (_) { }
      }
      let wroteVatGroup = false;
      if (targetCol === "AI" && targetRow) {
        const vatGroup = await resolveFullJobRowGroup_(sheets, sheetIdClean, tabName, [targetRow]).catch(() => null);
        if (vatGroup && vatGroup.parentRowNum === targetRow && Array.isArray(vatGroup.allRowNums) && vatGroup.allRowNums.length > 1) {
          await sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: {
              valueInputOption: "USER_ENTERED",
              data: vatGroup.allRowNums.map((rn) => ({
                range: `${tabName}!AI${rn}`,
                values: [[safeValue]],
              })),
            },
            _skipFormulaRecompute: true,
          });
          wroteVatGroup = true;
        }
      }
      if (!wroteVatGroup) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean,
          range: `${tabName}!${writeCellRef}`,
          valueInputOption: "USER_ENTERED",
          requestBody: { values: [[safeValue]] },
          _skipFormulaRecompute: true,
        });
      }
    }

    const FIELD_NAMES = {
      A: "Client",
      B: "Job Name",
      C: "Project Code",
      D: "Date Confirmed",
      E: "Lead Source",
      AE: "Revenue Split",
      AG: "Revenue",
      AH: "Direct Costs",
      AI: "VAT",
      AJ: "Type",
      AK: "Product Line",
      AL: "Start Date",
      AM: "End Date",
      AN: "Likelihood",
      DD: "Copied to Confirmed"
    };
    const resolvedFieldName = fieldName || FIELD_NAMES[targetCol] || `Field ${targetCol}`;

    // Resolve clientName (the Pulse tenant, e.g. "Ayefour Design")
    let resolvedClient = req.body.clientName || "";
    if (!resolvedClient) {
      resolvedClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }

    // Resolve endClient and jobName
    let resolvedEndClient = endClientName || "";
    let resolvedJobName = jobName || "";

    if ((!resolvedEndClient || !resolvedJobName) && targetRow) {
      try {
        const nameResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `${tabName}!A${targetRow}:B${targetRow}`,
            valueRenderOption: "FORMATTED_VALUE"
          })
        );
        const rowVals = nameResp.data.values?.[0] || [];
        if (!resolvedEndClient && rowVals[0]) resolvedEndClient = String(rowVals[0]).trim();
        if (!resolvedJobName && rowVals[1]) resolvedJobName = String(rowVals[1]).trim();
      } catch (nameErr) {
        console.warn("⚠️ Could not read job row identity:", nameErr.message);
      }
    }

    // If the edit itself changed column A (End Client) or B (Job Name), reflect the new value
    if (targetCol === "A" && value) resolvedEndClient = value;
    if (targetCol === "B" && value) resolvedJobName = value;

    let jobIdentifier = "";
    if (resolvedEndClient && resolvedJobName) {
      jobIdentifier = `"${resolvedEndClient} - ${resolvedJobName}"`;
    } else if (resolvedJobName) {
      jobIdentifier = `"${resolvedJobName}"`;
    } else if (resolvedEndClient) {
      jobIdentifier = `"${resolvedEndClient}"`;
    } else {
      jobIdentifier = `Row ${targetRow || cellRef}`;
    }

    const displayLogVal = targetCol === "AM" ? formatJobEndDateDisplay(normalizedVal, "") : normalizedVal;
    const valStr = displayLogVal !== "" && displayLogVal !== null && displayLogVal !== undefined ? ` to "${displayLogVal}"` : " (cleared)";
    const summary = `Updated ${resolvedFieldName} for ${jobIdentifier}${valStr}`;

    await Promise.all([
      flushImmediateAndScheduleBackgroundClientRecomputes(sheets, resolvedClient).catch(e =>
        console.warn("Immediate client recompute failed in update_job_field:", e.message)
      ),
      invalidatePmaClientCache(sheetIdClean, req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(() => { }),
    ]);

    waitUntil(
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: resolvedClient,
        category: "JOB",
        action: `Job ${resolvedFieldName} Updated`,
        summary,
        details: {
          tabName,
          cellRef,
          field: resolvedFieldName,
          endClient: resolvedEndClient,
          jobName: resolvedJobName,
          newValue: value,
          clientName: resolvedClient
        }
      }).catch(e => console.error("PMA log failed:", e))
    );

    return res.status(200).json({ success: true, backgroundProvisioning, invoiceSlotUpdates, expenseSlotUpdates });
  } catch (err) {
    console.error("❌ update_job_field error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleUpdateJobFields(req, res, sheets) {
  const { clientSheetId, tabName, rowNum, updates = [], endClientName, jobName, invoices, jobUuid } = req.body;
  const hasInvoices = Array.isArray(invoices);
  const safeUpdates = Array.isArray(updates) ? updates : [];
  if (!clientSheetId || !tabName || (!hasInvoices && safeUpdates.length === 0)) {
    return res.status(400).json({ success: false, error: "Missing required fields or empty updates" });
  }
  if (tabName !== "Confirmed" && tabName !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName. Must be Confirmed or Pipeline." });
  }

  let targetRowNum = null;
  if (rowNum !== undefined && rowNum !== null && String(rowNum).trim() !== "") {
    targetRowNum = parseInt(String(rowNum), 10);
    if (!Number.isInteger(targetRowNum) || targetRowNum < 2 || targetRowNum > 5000) {
      return res.status(400).json({ success: false, error: "Invalid rowNum parameter (must be between 2 and 5000)." });
    }
  }

  let normalizedUpdates = [];
  for (const u of safeUpdates) {
    const coord = resolveValidatedJobEditCoord_(tabName, {
      cellRef: u?.cellRef,
      colLetter: u?.colLetter,
      rowNum: u?.rowNum,
      fallbackRowNum: targetRowNum,
    });
    if (!coord.ok) {
      return res.status(400).json({ success: false, error: coord.error });
    }
    normalizedUpdates.push({ ...u, _coord: coord });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const hasSplitWrite = normalizedUpdates.some(
      (u) => u._coord.colLetters === "AE" && String(u.value || "").trim().toLowerCase().startsWith("[split]")
    );
    const touchesRevOrDc = normalizedUpdates.some((u) => u._coord.colLetters === "AG" || u._coord.colLetters === "AH");
    if (touchesRevOrDc || hasSplitWrite) {
      const sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
      }).catch(() => null);
      if (sbCtx?.clientId) {
        const checkRow = targetRowNum || normalizedUpdates[0]?._coord?.rowNum || null;
        const extLinks = await getJobExternalSheetLinks({
          clientId: sbCtx.clientId,
          jobUuid: jobUuid || null,
          tabName,
          rowNum: checkRow,
        }).catch(() => null);
        if (extLinks) {
          if (extLinks.revenue && normalizedUpdates.some((u) => u._coord.colLetters === "AG")) {
            return res.status(400).json({
              success: false,
              error: "Revenue is synced with a Google Sheet. Update or remove the link to edit it manually.",
            });
          }
          if (extLinks.directCosts && normalizedUpdates.some((u) => u._coord.colLetters === "AH")) {
            return res.status(400).json({
              success: false,
              error: "Direct costs is synced with a Google Sheet. Update or remove the link to edit it manually.",
            });
          }
          if (hasSplitWrite && (extLinks.revenue || extLinks.directCosts)) {
            return res.status(400).json({
              success: false,
              error: "Remove external Google Sheet links before enabling an uneven revenue split.",
            });
          }
        }
      }
    }
    if (hasSplitWrite) {
      const splitAllowed = await isClientUnevenSplitEnabled_(sheets, sheetIdClean);
      if (!splitAllowed) {
        return res.status(400).json({
          success: false,
          error: "Uneven revenue splits are not enabled for this client.",
        });
      }
    }

    const isSysAdmin = Boolean(!req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"));
    const directFieldsRes = await updateJobFieldsDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: req.body.masterSheetId || "",
      clientName: req.body.clientName || "",
      tabName,
      rowNum: targetRowNum,
      jobUuid,
      normalizedUpdates,
      hasInvoices,
      invoices: hasInvoices ? invoices : [],
      isRetainer: req.body.isRetainer,
      endClientName: endClientName || "",
      jobName: jobName || "",
      isSysAdmin,
    });
    if (directFieldsRes?.handled) {
      if (directFieldsRes.noOp) {
        return res.status(200).json({
          success: true,
          noOp: true,
          invoiceSlotUpdates: [],
          expenseSlotUpdates: [],
          trimmed: 0,
          grown: 0,
          trimmedRowNums: [],
          addedChildRows: [],
          isRetainer: Boolean(directFieldsRes.isRetainer),
        });
      }
      if (!directFieldsRes.success) {
        return res.status(directFieldsRes.statusCode || 400).json({
          success: false,
          ...(directFieldsRes.blocked ? { blocked: true } : {}),
          error: directFieldsRes.error || "Failed updating job fields.",
        });
      }
      const resolvedClient = directFieldsRes.resolvedClient || req.body.clientName || "";
      const resolvedEndClient = directFieldsRes.effectiveClient || endClientName || "";
      const resolvedJobName = directFieldsRes.effectiveJobName || jobName || "";
      const jobIdentifier = resolvedEndClient && resolvedJobName ? `"${resolvedEndClient} - ${resolvedJobName}"` : `Row ${rowNum}`;
      const fieldSummary = updates.map(u => u.fieldName || u.colLetter).join(", ");
      await invalidatePmaClientCache(sheetIdClean, req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(() => { });
      waitUntil(
        logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: resolvedClient,
          category: "JOB",
          action: "Job Fields Updated",
          summary: `Updated ${fieldSummary} for ${jobIdentifier}`,
          details: {
            tabName,
            rowNum,
            updates,
            endClient: resolvedEndClient,
            jobName: resolvedJobName,
            clientName: resolvedClient,
            isRetainer: Boolean(directFieldsRes.isRetainer),
            trimmed: directFieldsRes.trimmed ?? false,
            grown: directFieldsRes.grown ?? false,
          },
        }).catch(e => console.error("PMA log failed:", e))
      );
      return res.status(200).json({
        success: true,
        deferredSheetWrite: false,
        backgroundProvisioning: false,
        invoiceSlotUpdates: directFieldsRes.invoiceSlotUpdates ?? null,
        expenseSlotUpdates: directFieldsRes.expenseSlotUpdates ?? null,
        trimmed: directFieldsRes.trimmed ?? false,
        grown: directFieldsRes.grown ?? false,
        trimmedRowNums: directFieldsRes.trimmedRowNums || [],
        addedChildRows: directFieldsRes.addedChildRows ?? 0,
        shiftedExistingRows: Boolean(directFieldsRes.shiftedExistingRows),
        isRetainer: Boolean(directFieldsRes.isRetainer),
      });
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: tabName,
        fallbackRowNum: targetRowNum,
      });
      if (anchor?.resolved && anchor.rowNum) {
        const rowDelta = targetRowNum ? anchor.rowNum - targetRowNum : 0;
        targetRowNum = anchor.rowNum;
        if (rowDelta !== 0) {
          for (const u of normalizedUpdates) {
            const shiftedRow = u._coord.rowNum + rowDelta;
            u._coord.rowNum = shiftedRow;
            u._coord.cellRef = `${u._coord.colLetters}${shiftedRow}`;
            u.rowNum = shiftedRow;
            u.cellRef = u._coord.cellRef;
          }
          if (hasInvoices) {
            for (const inv of invoices) {
              if (inv && Number.isInteger(Number(inv.rowNum))) {
                inv.rowNum = Number(inv.rowNum) + rowDelta;
              }
            }
          }
        }
      }
    }

    const findUpdateByCol = (cols) => normalizedUpdates.find(u => cols.includes(u._coord.colLetters));
    const typeUpdate = findUpdateByCol(["AJ"]);
    const revUpdate = findUpdateByCol(["AG", "I"]);
    const rechUpdate = tabName === "Confirmed" ? findUpdateByCol(["R"]) : null;
    const costUpdate = findUpdateByCol(["AH", "K"]);
    let startDateUpdate = findUpdateByCol(["AL", "F"]);
    let endDateUpdate = findUpdateByCol(["AM", "G"]);
    let dateUpdate = startDateUpdate || endDateUpdate;
    const isPureConfirmedRetainerDateEdit =
      tabName === "Confirmed" &&
      Boolean(targetRowNum) &&
      Boolean(req.body.isRetainer) &&
      Boolean(dateUpdate) &&
      !hasInvoices &&
      !revUpdate &&
      !rechUpdate &&
      !costUpdate &&
      !typeUpdate;

    const needsGroupPreload =
      (tabName === "Confirmed" || tabName === "Pipeline") &&
      targetRowNum &&
      !isPureConfirmedRetainerDateEdit &&
      (hasInvoices || revUpdate || rechUpdate || costUpdate || dateUpdate);
    const needsTolerancesPreload =
      (tabName === "Confirmed" || tabName === "Pipeline") && targetRowNum && (hasInvoices || revUpdate || rechUpdate || costUpdate || dateUpdate);

    let preloadedGroup = null;
    let preloadedTolerances = null;
    let resolvedMasterSheetId = req.body.masterSheetId || "";

    if (needsGroupPreload || needsTolerancesPreload) {
      [preloadedGroup, preloadedTolerances] = await Promise.all([
        needsGroupPreload ? resolveFullJobRowGroup_(sheets, sheetIdClean, tabName, [targetRowNum]) : Promise.resolve(null),
        needsTolerancesPreload
          ? (async () => {
            if (!resolvedMasterSheetId) {
              resolvedMasterSheetId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean);
            }
            return resolvedMasterSheetId ? getToleranceValues(sheets, resolvedMasterSheetId) : null;
          })()
          : Promise.resolve(null),
      ]);
    }
    const isJobCosting = isJobCostingStyle({ headers: preloadedGroup?.allRows?.[0] || [] });

    let isRetainerJob = false;
    if (tabName === "Confirmed" && targetRowNum) {
      if (req.body.isRetainer !== undefined) {
        isRetainerJob = Boolean(req.body.isRetainer);
      } else if (typeUpdate) {
        isRetainerJob = String(typeUpdate.value || "").trim().toLowerCase() === "retainer";
      } else if (preloadedGroup?.parentRow) {
        isRetainerJob = String(preloadedGroup.parentRow[35] || "").trim().toLowerCase().includes("retainer");
      }
    }

    const isVarRetainerRow = isVariableRetainerRow(preloadedGroup?.parentRow);
    const isFixedRetainerJob = isRetainerJob && !isVarRetainerRow;
    const isChangingToRetainer = tabName === "Confirmed" && typeUpdate && String(typeUpdate.value || "").trim().toLowerCase() === "retainer" && !isVarRetainerRow;
    const isExistingRetainer = isFixedRetainerJob && !isChangingToRetainer;

    if (startDateUpdate || endDateUpdate) {
      const isFormulaDateStr_ = (v) => typeof v === "string" && v.trim().startsWith("=");
      const pickDateVal_ = (primary, fallback) => {
        if (primary !== undefined && primary !== null && primary !== "" && !isFormulaDateStr_(primary)) return primary;
        if (fallback !== undefined && fallback !== null && fallback !== "" && !isFormulaDateStr_(fallback)) return fallback;
        return primary !== undefined && primary !== null && primary !== "" ? primary : (fallback ?? "");
      };
      const pRow = preloadedGroup?.parentRow || null;
      let existingStart = pRow ? pickDateVal_(pRow[37], pRow[5]) : "";
      let existingEnd = pRow ? pickDateVal_(pRow[38], pRow[6]) : "";
      if ((!pRow || isFormulaDateStr_(existingStart) || isFormulaDateStr_(existingEnd)) && targetRowNum) {
        try {
          const dateResp = await withRetry(() =>
            sheets.spreadsheets.values.batchGet({
              spreadsheetId: sheetIdClean,
              ranges: [`${tabName}!F${targetRowNum}:G${targetRowNum}`, `${tabName}!AL${targetRowNum}:AM${targetRowNum}`],
              valueRenderOption: "UNFORMATTED_VALUE",
            })
          );
          const fgRow = dateResp.data?.valueRanges?.[0]?.values?.[0] || [];
          const alAmRow = dateResp.data?.valueRanges?.[1]?.values?.[0] || [];
          if (!pRow || isFormulaDateStr_(existingStart)) {
            existingStart = alAmRow[0] !== undefined && alAmRow[0] !== "" ? alAmRow[0] : (fgRow[0] ?? "");
          }
          if (!pRow || isFormulaDateStr_(existingEnd)) {
            existingEnd = alAmRow[1] !== undefined && alAmRow[1] !== "" ? alAmRow[1] : (fgRow[1] ?? "");
          }
        } catch (_) { }
      }
      if (startDateUpdate && !isFormulaDateStr_(startDateUpdate.value) && !isFormulaDateStr_(existingStart)) {
        const dNewStart = parseSheetDate(startDateUpdate.value);
        const dOldStart = parseSheetDate(existingStart);
        if (dNewStart && dOldStart && dNewStart.getTime() === dOldStart.getTime()) {
          normalizedUpdates = normalizedUpdates.filter(u => u !== startDateUpdate);
          startDateUpdate = null;
        }
      }
      if (endDateUpdate && !isFormulaDateStr_(endDateUpdate.value) && !isFormulaDateStr_(existingEnd)) {
        const nextNoEnd = isNoEndDateSentinel(endDateUpdate.value);
        const prevNoEnd = isNoEndDateSentinel(existingEnd);
        const dNewEnd = nextNoEnd ? null : parseSheetDate(endDateUpdate.value);
        const dOldEnd = prevNoEnd ? null : parseSheetDate(existingEnd);
        if ((nextNoEnd && prevNoEnd) || (!nextNoEnd && !prevNoEnd && dNewEnd && dOldEnd && dNewEnd.getTime() === dOldEnd.getTime())) {
          normalizedUpdates = normalizedUpdates.filter(u => u !== endDateUpdate);
          endDateUpdate = null;
        }
      }
      dateUpdate = startDateUpdate || endDateUpdate;
      if (normalizedUpdates.length === 0 && !hasInvoices) {
        return res.status(200).json({
          success: true,
          noOp: true,
          invoiceSlotUpdates: [],
          expenseSlotUpdates: [],
          trimmed: 0,
          grown: 0,
          trimmedRowNums: [],
          addedChildRows: [],
          isRetainer: isRetainerJob,
        });
      }
      const effStart = startDateUpdate ? startDateUpdate.value : existingStart;
      const effEnd = endDateUpdate ? endDateUpdate.value : existingEnd;
      const isRetainerForDate =
        isRetainerJob ||
        String(typeUpdate?.value || pRow?.[35] || "").trim().toLowerCase().includes("retainer");
      if (!isFormulaDateStr_(effStart) && !isFormulaDateStr_(effEnd)) {
        const dateCheck = validateDateRange(effStart, effEnd, {
          allowNoEndDate: isRetainerForDate && isNoEndDateSentinel(effEnd),
          requireStart: false,
          requireEnd: false,
        });
        if (!dateCheck.valid) {
          return res.status(400).json({
            success: false,
            error: dateCheck.error || "End date cannot be earlier than start date.",
          });
        }
      }
    }

    const isSettingRetainer = normalizedUpdates.some(
      u => u._coord.colLetters === "AJ" && String(u.value || "").trim().toLowerCase() === "retainer"
    ) && !isVarRetainerRow;

    // If it's an existing retainer on Confirmed and start/end dates changed, exclude those date columns from initial write
    // so executeChangeRetainerStartDate / executeChangeRetainerEndDate can inspect current sheet values and handle row manipulation safely.
    const initialUpdates = normalizedUpdates.filter(u => {
      const colUp = u._coord.colLetters;
      if (isExistingRetainer) {
        if (startDateUpdate && (colUp === "AL" || colUp === "AM" || colUp === "F" || colUp === "G")) return false;
        if (endDateUpdate && (colUp === "AM" || colUp === "G")) return false;
      }
      return true;
    });

    const anRedirectRows = new Set();
    if (tabName === "Pipeline") {
      const anRowsToCheck = [...new Set(
        initialUpdates
          .filter(u => u._coord.colLetters === "AN" && Number.isInteger(u._coord.rowNum))
          .map(u => u._coord.rowNum)
      )];
      if (anRowsToCheck.length > 0) {
        try {
          const anBatch = await withRetry(() =>
            sheets.spreadsheets.values.batchGet({
              spreadsheetId: sheetIdClean,
              ranges: anRowsToCheck.map(r => `Pipeline!AN${r}`),
              valueRenderOption: "FORMULA",
            })
          );
          const vRanges = anBatch.data?.valueRanges || [];
          anRowsToCheck.forEach((r, idx) => {
            if (isJobCostingColJLikelihoodFormula(vRanges[idx]?.values?.[0]?.[0])) {
              anRedirectRows.add(r);
            }
          });
        } catch (_) { }
      }
    }

    const initialBatchData = initialUpdates.map(u => {
      const colUp = u._coord.colLetters;
      const uRowNum = u._coord.rowNum;
      let v = u.value;
      if ((colUp === "AM" || colUp === "G") && (isNoEndDateSentinel(v) || (isSettingRetainer && !String(v || "").trim()))) {
        v = NO_END_DATE_SHEET_VALUE;
      } else if (colUp === "AN") {
        v = normalizeLikelihoodInput(v);
      }
      let writeCol = colUp;
      if (isJobCosting) {
        if (colUp === "AL") writeCol = "F";
        else if (colUp === "AM") writeCol = "G";
        else if (colUp === "AG") writeCol = "I";
        else if (colUp === "AH") writeCol = "K";
      }
      if (tabName === "Pipeline" && colUp === "AN" && anRedirectRows.has(uRowNum)) {
        writeCol = "J";
      }
      const writeColIdx0 = writeCol.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
      if (isProtectedJobColumn_(tabName, writeColIdx0)) {
        throw new Error(`Cannot overwrite protected formula column: ${writeCol}${uRowNum}`);
      }
      const targetCellRef = `${writeCol}${uRowNum}`;
      const safeVal = sanitizeFormulaInput(v);
      if (preloadedGroup) {
        const origColIdx0 = u._coord.colIdx0;
        if (Number.isFinite(uRowNum) && uRowNum >= 1 && writeColIdx0 >= 0) {
          if (!preloadedGroup.allRows[uRowNum - 1]) preloadedGroup.allRows[uRowNum - 1] = [];
          preloadedGroup.allRows[uRowNum - 1][writeColIdx0] = safeVal;
          if (origColIdx0 !== writeColIdx0 && origColIdx0 >= 0) preloadedGroup.allRows[uRowNum - 1][origColIdx0] = safeVal;
          if (uRowNum === preloadedGroup.parentRowNum && preloadedGroup.parentRow) {
            preloadedGroup.parentRow[writeColIdx0] = safeVal;
            if (origColIdx0 !== writeColIdx0 && origColIdx0 >= 0) preloadedGroup.parentRow[origColIdx0] = safeVal;
          }
        }
      }
      return {
        range: `${tabName}!${targetCellRef}`,
        values: [[safeVal]]
      };
    });
    if (isJobCosting && targetRowNum) {
      const jcFormulas = getJobCostingRowFormulasLetterMap(tabName, targetRowNum, {
        hasExplicitContractorCosts: Boolean(costUpdate && String(costUpdate.value || "").trim() !== "")
      });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        if (["AG", "AH", "AL", "AM", "M", "N", "O", "U", "AO"].includes(fCol)) {
          initialBatchData.push({ range: `${tabName}!${fCol}${targetRowNum}`, values: [[fStr]] });
        }
      }
    }

    // If Revenue (AG), Direct Costs (AH), Dates (AL, AM), or Type (AJ) change, synchronize placeholders or provision retainer rows
    let backgroundProvisioning = false;
    let invoiceSlotUpdates = [];
    let expenseSlotUpdates = [];
    let retainerTrimmed = 0;
    let retainerGrown = 0;
    let retainerTrimmedRowNums = [];
    let retainerAddedChildRows = [];
    let retainerShiftedExistingRows = false;

    let resolvedClient = req.body.clientName || "";
    if (!resolvedClient) {
      resolvedClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }
    const clientUpdate = findUpdateByCol(["A"]);
    const jobNameUpdate = findUpdateByCol(["B"]);
    const effectiveClient = clientUpdate ? String(clientUpdate.value || "") : (endClientName || "");
    const effectiveJobName = jobNameUpdate ? String(jobNameUpdate.value || "") : (jobName || "");

    const isRetainerStructuralOp =
      (tabName === "Confirmed" || tabName === "Pipeline") &&
      targetRowNum &&
      (isChangingToRetainer || (isExistingRetainer && (startDateUpdate || endDateUpdate)));

    let deferredSheetWrite = false;
    let pendingBatchDataToWrite = null;

    if (isRetainerStructuralOp) {
      if (initialBatchData.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: initialBatchData
          },
          _skipFormulaRecompute: true
        });
      }

      if (isChangingToRetainer) {
        await provisionRetainerChildRows_(sheets, {
          clientSheetId: sheetIdClean,
          masterSheetId: resolvedMasterSheetId || req.body.masterSheetId,
          clientName: resolvedClient,
          parentRowNum: targetRowNum,
          client: effectiveClient,
          jobName: effectiveJobName,
        });
      } else if (startDateUpdate) {
        const retStartResult = await executeChangeRetainerStartDate(sheets, {
          clientSheetId: sheetIdClean,
          masterSheetId: resolvedMasterSheetId || req.body.masterSheetId,
          client: effectiveClient,
          jobName: effectiveJobName,
          parentRowNum: targetRowNum,
          newStartDate: startDateUpdate.value,
          newEndDate: endDateUpdate ? endDateUpdate.value : undefined,
          noEndDate: endDateUpdate ? isNoEndDateSentinel(endDateUpdate.value) : undefined,
          newMonthlyAmount: revUpdate ? revUpdate.value : undefined,
          clientName: resolvedClient,
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          preloadedTolerances,
          isAdmin: isSysAdmin,
        });
        if (retStartResult && !retStartResult.success) {
          return res.status(200).json(retStartResult);
        }
        retainerTrimmed = retStartResult?.trimmed || 0;
        retainerGrown = retStartResult?.grown || 0;
        retainerShiftedExistingRows = Boolean(retStartResult?.shiftedExistingRows);
        if (Array.isArray(retStartResult?.trimmedRowNums)) retainerTrimmedRowNums = retStartResult.trimmedRowNums;
        if (Array.isArray(retStartResult?.addedChildRows)) retainerAddedChildRows = retStartResult.addedChildRows;
        if (Array.isArray(retStartResult?.updatedChildSlots)) {
          invoiceSlotUpdates.push(...retStartResult.updatedChildSlots);
        }
      } else if (endDateUpdate) {
        const retEndResult = await executeChangeRetainerEndDate(sheets, {
          clientSheetId: sheetIdClean,
          masterSheetId: resolvedMasterSheetId || req.body.masterSheetId,
          client: effectiveClient,
          jobName: effectiveJobName,
          parentRowNum: targetRowNum,
          newEndDate: endDateUpdate.value,
          noEndDate: isNoEndDateSentinel(endDateUpdate.value),
          clientName: resolvedClient,
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          preloadedTolerances,
          isAdmin: isSysAdmin,
        });
        if (retEndResult && !retEndResult.success) {
          return res.status(200).json(retEndResult);
        }
        retainerTrimmed = retEndResult?.trimmed || 0;
        retainerGrown = retEndResult?.grown || 0;
        if (Array.isArray(retEndResult?.trimmedRowNums)) retainerTrimmedRowNums = retEndResult.trimmedRowNums;
        if (Array.isArray(retEndResult?.addedChildRows)) retainerAddedChildRows = retEndResult.addedChildRows;
      }
    } else {
      const combinedBatchData = [...initialBatchData];

      // BATCH INVOICES & AUTOMATIC PLACEHOLDER SYNC
      if (hasInvoices && targetRowNum) {
        const parseMoneyField = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
        const activeInvoices = invoices.filter(inv =>
          !inv.isDeleted && (
            (inv.amount !== "" && parseMoneyField(inv.amount) > 0) ||
            (inv.ofWhichRechgd !== "" && parseMoneyField(inv.ofWhichRechgd) > 0) ||
            (inv.ref && String(inv.ref).trim() !== "") ||
            inv.sentDate
          )
        );

        const effectiveRev = revUpdate
          ? parseMoneyField(revUpdate.value)
          : parseMoneyField(preloadedGroup?.parentRow?.[32]);
        const effectiveRechgd = tabName === "Confirmed"
          ? (rechUpdate ? parseMoneyField(rechUpdate.value) : parseMoneyField(preloadedGroup?.parentRow?.[17]))
          : 0;
        const effectiveBillable = Math.round((effectiveRev + effectiveRechgd) * 100) / 100;

        const totalInvoiced = activeInvoices.reduce((sum, inv) => sum + parseMoneyField(inv.amount), 0);
        const remainingUninvoiced = Math.max(0, Math.round((effectiveBillable - totalInvoiced) * 100) / 100);
        const needsAutoPlaceholder = !isExistingRetainer && remainingUninvoiced > 0.01 && effectiveBillable > 0;
        const totalManualRechgd = activeInvoices.reduce((sum, inv) => sum + parseMoneyField(inv.ofWhichRechgd), 0);
        const remainingRechgd = tabName === "Confirmed"
          ? Math.max(0, Math.min(remainingUninvoiced, Math.round((effectiveRechgd - totalManualRechgd) * 100) / 100))
          : 0;

        const totalSlotsNeeded = activeInvoices.length + (needsAutoPlaceholder ? 1 : 0);
        const rowsNeeded = Math.max(1, Math.ceil(totalSlotsNeeded / 3));

        let allJobRowNums = preloadedGroup?.allRowNums ? [...preloadedGroup.allRowNums] : [targetRowNum];
        if (allJobRowNums.length === 0) allJobRowNums = [targetRowNum];

        // If more rows needed than currently exist, create child rows
        if (rowsNeeded > allJobRowNums.length && !isExistingRetainer) {
          for (let r = allJobRowNums.length; r < rowsNeeded; r++) {
            const lastRowNum = allJobRowNums[allJobRowNums.length - 1];
            const childResult = await insertChildJobRow_(
              sheets,
              sheetIdClean,
              lastRowNum,
              effectiveClient,
              effectiveJobName,
              { cachedAllRows: preloadedGroup?.allRows, deferValueWrites: true, tabName }
            );
            const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
            if (childResult?.valueUpdates) combinedBatchData.push(...childResult.valueUpdates);
            if (Array.isArray(preloadedGroup?.allRows) && Number.isInteger(newRowNum) && newRowNum >= 1) {
              preloadedGroup.allRows.splice(newRowNum - 1, 0, [effectiveClient || "", effectiveJobName || ""]);
            }
            allJobRowNums.push(newRowNum);
          }
        }

        const isConfTab = tabName === "Confirmed";
        const slotCols = {
          1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
          2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
          3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" }
        };

        const daysToPayDefault = preloadedTolerances?.defaultDaysToPay || 30;
        const jobStartDate = preloadedGroup?.parentRow?.[37] ? parseSheetDate(preloadedGroup.parentRow[37]) : new Date();

        allJobRowNums.forEach((rNum, rowIdx) => {
          for (let s = 1; s <= 3; s++) {
            const slotGlobalIdx = rowIdx * 3 + (s - 1);
            const cols = slotCols[s];
            const writeRange = isConfTab
              ? `${tabName}!${cols.a}${rNum}:${cols.cm}${rNum}`
              : `${tabName}!${cols.a}${rNum}:${cols.st}${rNum}`;
            if (slotGlobalIdx < activeInvoices.length) {
              const inv = activeInvoices[slotGlobalIdx];
              const amt = parseMoneyField(inv.amount);
              // Manual invoices MUST have blank ref ("")!
              const ref = formatInvoiceRefForSheet(inv.ref || "");
              const sent = toSheetDateFormat(inv.sentDate) || "";
              const days = parseInt(inv.daysToPay, 10) || daysToPayDefault;
              const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status) || "");
              if (isConfTab) {
                const rechAmtNum = Math.round(parseMoneyField(inv.ofWhichRechgd) * 100) / 100;
                const rechVal = rechAmtNum > 0 ? rechAmtNum : "";
                const cmVal = rechAmtNum > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
                combinedBatchData.push({
                  range: writeRange,
                  values: [[amt, ref, sent, days, st, rechVal, cmVal]]
                });
              } else {
                combinedBatchData.push({
                  range: writeRange,
                  values: [[amt, ref, sent, days, st]]
                });
              }
            } else if (needsAutoPlaceholder && slotGlobalIdx === activeInvoices.length) {
              // Write ONE automatic placeholder for the remaining gap
              const autoRef = generateAutoPlaceholderRef_("PLACE-INV");
              const sent = toSheetDateFormat(jobStartDate || new Date());
              if (isConfTab) {
                const rechVal = remainingRechgd > 0 ? remainingRechgd : "";
                combinedBatchData.push({
                  range: writeRange,
                  values: [[remainingUninvoiced, autoRef, sent, daysToPayDefault, "", rechVal, ""]]
                });
              } else {
                combinedBatchData.push({
                  range: writeRange,
                  values: [[remainingUninvoiced, autoRef, sent, daysToPayDefault, ""]]
                });
              }
            } else {
              // Clear unused slot
              combinedBatchData.push({
                range: writeRange,
                values: [isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""]]
              });
            }
          }
        });
      }

      if ((tabName === "Confirmed" || tabName === "Pipeline") && targetRowNum) {
        const adjustOpts = { preloadedGroup, preloadedTolerances, returnBatchDataOnly: true };
        if ((revUpdate || rechUpdate) && !hasInvoices) {
          const revNum = revUpdate
            ? parseFloat(String(revUpdate.value || "").replace(/[£$€,\s]/g, "")) || 0
            : (parseFloat(String(preloadedGroup?.parentRow?.[32] || "0").replace(/[£$€,\s]/g, "")) || 0);
          const invAdj = await adjustJobInvoicePlaceholders_(sheets, sheetIdClean, tabName, [targetRowNum], revNum, resolvedMasterSheetId, null, adjustOpts).catch(e => {
            console.warn("Job fields revenue placeholder adjust failed:", e.message);
            return null;
          });
          if (invAdj?.slotUpdates) invoiceSlotUpdates = invAdj.slotUpdates;
          if (invAdj?.batchData?.length) combinedBatchData.push(...invAdj.batchData);
        } else if (!isExistingRetainer && dateUpdate && !hasInvoices) {
          const invAdj = await adjustJobInvoicePlaceholders_(sheets, sheetIdClean, tabName, [targetRowNum], undefined, resolvedMasterSheetId, null, adjustOpts).catch(e => {
            console.warn("Job fields date invoice placeholder adjust failed:", e.message);
            return null;
          });
          if (invAdj?.slotUpdates) invoiceSlotUpdates = invAdj.slotUpdates;
          if (invAdj?.batchData?.length) combinedBatchData.push(...invAdj.batchData);
        }

        if (costUpdate) {
          const costNum = parseFloat(String(costUpdate.value || "").replace(/[£$€,\s]/g, "")) || 0;
          const expAdj = await adjustJobExpensePlaceholders_(sheets, sheetIdClean, tabName, [targetRowNum], costNum, resolvedMasterSheetId, null, adjustOpts).catch(e => {
            console.warn("Job fields expense placeholder adjust failed:", e.message);
            return null;
          });
          if (expAdj?.slotUpdates) expenseSlotUpdates = expAdj.slotUpdates;
          if (expAdj?.batchData?.length) combinedBatchData.push(...expAdj.batchData);
        } else if (!isExistingRetainer && dateUpdate) {
          const expAdj = await adjustJobExpensePlaceholders_(sheets, sheetIdClean, tabName, [targetRowNum], undefined, resolvedMasterSheetId, null, adjustOpts).catch(e => {
            console.warn("Job fields date expense placeholder adjust failed:", e.message);
            return null;
          });
          if (expAdj?.slotUpdates) expenseSlotUpdates = expAdj.slotUpdates;
          if (expAdj?.batchData?.length) combinedBatchData.push(...expAdj.batchData);
        }
      }

      if (combinedBatchData.length > 0) {
        const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
        const canDeferGoogleSheetWrite =
          Boolean(req.body.deferSheetWrite) &&
          sbCtx?.clientMode !== "supabase" &&
          !hasInvoices;

        if (canDeferGoogleSheetWrite) {
          deferredSheetWrite = true;
          pendingBatchDataToWrite = combinedBatchData;
        } else {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: {
                valueInputOption: "USER_ENTERED",
                data: combinedBatchData
              },
              _skipFormulaRecompute: true
            })
          );
        }
      }
    }

    const resolvedEndClient = effectiveClient || endClientName || "";
    const resolvedJobName = effectiveJobName || jobName || "";
    const jobIdentifier = resolvedEndClient && resolvedJobName ? `"${resolvedEndClient} - ${resolvedJobName}"` : `Row ${rowNum}`;
    const fieldSummary = updates.map(u => u.fieldName || u.colLetter).join(", ");
    const activityLogPayload = {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: resolvedClient,
      category: "JOB",
      action: "Job Fields Updated",
      summary: `Updated ${fieldSummary} for ${jobIdentifier}`,
      details: {
        tabName,
        rowNum,
        updates,
        endClient: resolvedEndClient,
        jobName: resolvedJobName,
        clientName: resolvedClient,
        isRetainer: isRetainerJob,
        trimmed: retainerTrimmed,
        grown: retainerGrown
      }
    };

    if (deferredSheetWrite && pendingBatchDataToWrite) {
      const pendingBatchId = await recordPendingJobFieldOverlay_(sheetIdClean, pendingBatchDataToWrite);
      waitUntil(
        (async () => {
          try {
            await withRetry(() =>
              sheets.spreadsheets.values.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: {
                  valueInputOption: "USER_ENTERED",
                  data: pendingBatchDataToWrite
                },
                _skipFormulaRecompute: true
              })
            );
          } catch (writeErr) {
            console.error("❌ Deferred update_job_fields Google Sheet write failed:", writeErr);
          } finally {
            await clearPendingJobFieldOverlay_(sheetIdClean, pendingBatchId).catch(() => { });
          }
          await Promise.all([
            invalidatePmaClientCache(sheetIdClean, resolvedMasterSheetId || req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(e =>
              console.warn("Cache invalidate failed in update_job_fields:", e.message)
            ),
            logPmaActivity(sheets, activityLogPayload).catch(e => console.error("PMA log failed:", e))
          ]);
        })()
      );
    } else {
      await Promise.all([
        flushImmediateAndScheduleBackgroundClientRecomputes(sheets, resolvedClient).catch(e =>
          console.warn("Immediate client recompute failed in update_job_fields:", e.message)
        ),
        invalidatePmaClientCache(sheetIdClean, resolvedMasterSheetId || req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(e =>
          console.warn("Cache invalidate failed in update_job_fields:", e.message)
        ),
      ]);
      waitUntil(
        logPmaActivity(sheets, activityLogPayload).catch(e => console.error("PMA log failed:", e))
      );
    }

    return res.status(200).json({
      success: true,
      deferredSheetWrite,
      backgroundProvisioning,
      invoiceSlotUpdates,
      expenseSlotUpdates,
      trimmed: retainerTrimmed,
      grown: retainerGrown,
      trimmedRowNums: retainerTrimmedRowNums,
      addedChildRows: retainerAddedChildRows,
      shiftedExistingRows: retainerShiftedExistingRows,
      isRetainer: isRetainerJob
    });
  } catch (err) {
    console.error("❌ update_job_fields error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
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

function hasNonZeroMoney_(val) {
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
  const invRefClean = String(invoice?.invoiceNo || "").trim().toLowerCase();
  const isIncomingPlaceholder = !invRefClean || isAutoInvoicePlaceholderRef_(invRefClean) || String(invoice?.status || "").trim().toLowerCase() === "placeholder";

  const slotCandidates = [];
  for (const rNum of group.allRowNums) {
    const rowArr = group.allRows[rNum - 1] || [];
    for (let s = 1; s <= 3; s++) {
      const baseCol = s === 1 ? 41 : s === 2 ? 48 : 55; // AP=41, AW=48, BD=55
      const amt = parseFloat(String(rowArr[baseCol] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const ref = String(rowArr[baseCol + 1] || "").trim();
      const sentRaw = rowArr[baseCol + 2];
      const st = String(rowArr[baseCol + 4] || "").trim();

      // Exact same invoice ref already placed on this job -> update in place
      if (!isIncomingPlaceholder && invRefClean && ref.toLowerCase() === invRefClean) {
        return { rowNum: rNum, slotNum: s, createdNewRow: false, allRowNums: group.allRowNums, parentRowNum: group.parentRowNum, explicitClientRowNums, parentClient, group };
      }

      // Multi-row fixed retainers never hold invoices on the parent row or in slots 2/3
      if (isMultiRowFixedRetainer && (rNum === group.parentRowNum || s !== 1)) {
        continue;
      }

      const isEmpty = !ref && Math.abs(amt) < 0.005;
      const isAuto = isAutoInvoicePlaceholderRef_(ref);
      const isManualPlaceholder = !ref && Math.abs(amt) >= 0.005;
      const isRealOccupied = Boolean(ref && !isAuto);
      const slotYm = toYm_(sentRaw);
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
    if (isMultiRowFixedRetainer && a.monthMatches !== b.monthMatches) return a.monthMatches ? -1 : 1;
    if (byAmtDiff && a.amtDiff !== b.amtDiff) return a.amtDiff - b.amtDiff;
    return a.rowNum - b.rowNum || a.slotNum - b.slotNum;
  };

  const invTol = Math.max(5.001, Math.abs(invAmt) * 0.01 + 0.001);
  const pickInvCandidate_ = (pool) => {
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

  // Multi-row fixed retainers: prioritize matching-month child row before falling back to other child rows
  const chosenInv =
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
  const { preferRequestedIfValid = false, cachedAllRows = null, jobClient = "", jobName = "", inMemoryOnly = false } = options;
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
    if (reqCand && !reqCand.isRealOccupied) {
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
    if (typeof out[4] === "string" && out[4]) out[4] = sanitizeFormulaInput(out[4]);
    if (isConfTab && typeof out[6] === "string" && out[6]) out[6] = sanitizeFormulaInput(out[6]);
  } else {
    if (typeof out[0] === "string" && out[0]) out[0] = sanitizeFormulaInput(out[0]);
    if (typeof out[2] === "string" && out[2]) out[2] = sanitizeFormulaInput(out[2]);
    if (typeof out[3] === "number" && out[3] > 20000 && out[3] < 80000) {
      out[3] = toSheetDateFormat(out[3]) || out[3];
    }
    if (typeof out[5] === "string" && out[5]) out[5] = sanitizeFormulaInput(out[5]);
    if (typeof out[6] === "string" && out[6]) out[6] = sanitizeFormulaInput(out[6]);
  }
  return out;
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

      if (!group.allRows[destRowNum - 1]) group.allRows[destRowNum - 1] = [];
      for (let k = 0; k < width; k++) {
        group.allRows[destRowNum - 1][cols.base + k] = outVals[k];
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
      slotUpdates.push(buildSlotUpdateObject_(destRowNum, destSlotNum, outVals, kind, isConfTab));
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

        const daysToPayVal = tols.defaultDaysToPay || 30;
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
            const targetVat = (target.vatVal === "Yes" || target.vatVal === "No") ? target.vatVal : rowVat;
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
      const targetVat = (target.vatVal === "Yes" || target.vatVal === "No") ? target.vatVal : parentVat;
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

        const daysToPayVal = tols.defaultDaysToPay || 30;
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
          const effectiveVat = (target.currentVat === "Yes" || target.currentVat === "No") ? target.currentVat : parentVat;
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

export async function handleAssignExpenseToJob(req, res, sheets) {
  let { clientSheetId, masterSheetId, rowNum, slotNum, expense, expenses, createNewRow, jobLastRow, jobClient, jobName, jobRows, jobUuid, expenseUuid } = req.body;
  const expenseList = Array.isArray(expenses) && expenses.length > 0 ? expenses : (expense ? [expense] : []);
  if (!clientSheetId || expenseList.length === 0) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or expense" });
  }
  if (!createNewRow && !jobUuid && !expenseUuid && (!rowNum || !slotNum)) {
    return res.status(400).json({ success: false, error: "Missing rowNum or slotNum" });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    if (expenseUuid) {
      const slotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_expense",
        itemUuid: expenseUuid,
        expectedTabName: "Confirmed",
        fallbackRowNum: rowNum,
        fallbackSlotNum: slotNum,
      });
      if (slotAnchor?.resolved) {
        if (slotAnchor.rowNum) rowNum = slotAnchor.rowNum;
        if (slotAnchor.slotNum) slotNum = slotAnchor.slotNum;
        if (slotAnchor.jobUuid && !jobUuid) jobUuid = slotAnchor.jobUuid;
      }
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: "Confirmed",
        fallbackRowNum: rowNum,
      });
      if (anchor?.resolved) {
        if (!rowNum && anchor.parentRowNum) rowNum = anchor.parentRowNum;
        if (!slotNum) slotNum = 1;
        jobLastRow = anchor.lastRowNum || jobLastRow || rowNum;
        if ((!Array.isArray(jobRows) || jobRows.length === 0) && Array.isArray(anchor.rowNums)) {
          jobRows = anchor.rowNums;
        }
      }
    }
    if (!createNewRow && (!rowNum || !slotNum)) {
      return res.status(400).json({ success: false, error: "Missing rowNum or slotNum" });
    }

    const directAssignExp = await assignExpenseToJobDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      masterSheetId: masterSheetId || "",
      rowNum,
      slotNum,
      expense,
      expenses: expenseList,
      createNewRow: Boolean(createNewRow),
      jobClient: jobClient || "",
      jobName: jobName || "",
      jobUuid: jobUuid || null,
      expenseUuid: expenseUuid || null,
      jobBudget: req.body.jobBudget,
    });
    if (directAssignExp?.handled) {
      const placed = directAssignExp.placed || [];
      const firstPlaced = placed[0] || { rowNum: directAssignExp.targetRowNum, slotNum: directAssignExp.targetSlotNum, amt: 0 };
      const effectiveClient = directAssignExp.endClient || jobClient || "";
      const effectiveJob = directAssignExp.jobName || jobName || "";
      const jobIdentifier = (effectiveClient && effectiveJob) ? `"${effectiveClient} - ${effectiveJob}"` : `"${effectiveJob || effectiveClient || "Job"}"`;
      const summaryStr = placed.length === 1
        ? `Placed expense '${expenseList[0]?.description || ""}' (£${firstPlaced.amt || 0}) into ${jobIdentifier} (Row ${firstPlaced.rowNum}, Slot ${firstPlaced.slotNum})`
        : `Placed ${placed.length} expenses into ${jobIdentifier} sequentially starting at Row ${firstPlaced.rowNum}, Slot ${firstPlaced.slotNum}`;
      const assignedExpenseIds = placed.map((p) => p.appId).filter(Boolean);
      const tenantClient = directAssignExp.clientName || req.body.clientName || "";
      if (assignedExpenseIds.length > 0) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          expenseIds: assignedExpenseIds,
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }
      const bgExpAssign = (async () => {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId || directAssignExp.masterSheetId, ["outgoings", "jobs"]).catch(() => { });
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "EXPENSES",
          action: createNewRow ? "Expense Placed (New Row)" : (placed.length > 1 ? "Expenses Placed (Sequential)" : "Expense Placed"),
          summary: summaryStr,
          details: {
            count: placed.length,
            endClient: effectiveClient,
            jobName: effectiveJob,
            clientName: tenantClient,
            placed,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgExpAssign); } catch (_) { }
      return res.status(200).json({
        success: true,
        placed,
        newRowNum: createNewRow ? directAssignExp.targetRowNum : undefined,
        newRowsCreated: Boolean(directAssignExp.firstNewRowNum),
        placeholderAdjustment: directAssignExp.placeholderAdjustment,
        normalizedSlots: directAssignExp.normalizedSlots,
        ...(directAssignExp.updatedDirectCosts !== undefined ? { updatedDirectCosts: directAssignExp.updatedDirectCosts } : {}),
      });
    }

    const slotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
    };

    const getExpenseDescription = (exp) => {
      let rawVendor = String(exp?.contactName || "").trim();
      let rawDesc = String(exp?.description || "").trim();
      const rawAccount = String(exp?.accountName || "").trim();
      const bracketRegex = /^([^(]+?)\s*[\(\[]([^)\]]+)[\)\]]$/;

      let vendor = "";
      let description = "";

      if (rawVendor) {
        const vMatch = rawVendor.match(bracketRegex);
        if (vMatch) {
          vendor = vMatch[1].trim();
          description = vMatch[2].trim();
        } else {
          vendor = rawVendor;
        }
      }

      if (rawDesc) {
        const dMatch = rawDesc.match(bracketRegex);
        if (dMatch) {
          if (!vendor) vendor = dMatch[1].trim();
          if (!description || description === rawDesc) description = dMatch[2].trim();
        } else if (!description) {
          if (!vendor || rawDesc.toLowerCase() !== vendor.toLowerCase()) {
            description = rawDesc;
          }
        }
      }

      if (!vendor) {
        vendor = rawDesc || rawAccount || "Expense";
        if (vendor === description) description = "";
      }

      if (description && vendor && description.toLowerCase() === vendor.toLowerCase()) {
        description = "";
      }

      if (vendor && description) return `${vendor} (${description})`;
      return vendor || description || exp?.accountName || "";
    };

    let currRowNum = rowNum;
    let currSlotNum = slotNum;
    let dynamicJobLastRow = jobLastRow || rowNum;

    // Track known rows for this job so multi-item sequential placement can spill across rows
    let knownJobRows = Array.isArray(jobRows) ? jobRows.map(r => typeof r === "object" ? r.rowNum : r) : [rowNum].filter(Boolean);

    if (createNewRow) {
      if (!jobLastRow) return res.status(400).json({ success: false, error: "Missing jobLastRow for createNewRow" });
      const newRowNum = await insertChildJobRow_(sheets, sheetIdClean, jobLastRow, jobClient, jobName);
      currRowNum = newRowNum;
      currSlotNum = 1;
      dynamicJobLastRow = newRowNum;
      knownJobRows.push(newRowNum);
    }

    const valueUpdates = [];
    const dateUpdates = [];
    const placed = [];

    // Live-resolve job rows and slot availability before writing (in parallel with tolerance values lookup)
    const seedRows = knownJobRows.length > 0 ? knownJobRows : [currRowNum].filter(Boolean);
    let [liveGroup, preloadedTolerances] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, "Confirmed", seedRows).catch(() => null),
      masterSheetId
        ? getToleranceValues(sheets, masterSheetId).catch(() => null)
        : Promise.resolve(null)
    ]);
    if (liveGroup && liveGroup.allRowNums.length > 0) {
      for (const rNum of liveGroup.allRowNums) {
        if (!knownJobRows.includes(rNum)) knownJobRows.push(rNum);
      }
      knownJobRows.sort((a, b) => a - b);
      liveGroup.allRowNums = [...knownJobRows];
      dynamicJobLastRow = Math.max(liveGroup.lastRowNum, ...knownJobRows);
    }

    for (const exp of expenseList) {
      if (!createNewRow && liveGroup) {
        const resolved = await resolveLiveExpenseSlot_(
          sheets,
          sheetIdClean,
          "Confirmed",
          knownJobRows,
          currRowNum,
          currSlotNum,
          exp,
          {
            preferRequestedIfValid: Boolean(!req.body.fromTriage && expenseList.length === 1),
            cachedAllRows: liveGroup.allRows,
            jobClient,
            jobName
          }
        );
        currRowNum = resolved.rowNum;
        currSlotNum = resolved.slotNum;
        if (resolved.createdNewRow) {
          dynamicJobLastRow = currRowNum;
          if (!knownJobRows.includes(currRowNum)) knownJobRows.push(currRowNum);
          liveGroup.allRows.splice(currRowNum - 1, 0, [jobClient || "", jobName || ""]);
        }
        // Mark slot as occupied in cachedAllRows so subsequent expenses in a multi-item batch pick the next priority slot
        const baseCol = currSlotNum === 1 ? 75 : currSlotNum === 2 ? 82 : 89;
        if (!liveGroup.allRows[currRowNum - 1]) liveGroup.allRows[currRowNum - 1] = [];
        liveGroup.allRows[currRowNum - 1][baseCol] = exp.description || exp.contactName || "Expense";
        liveGroup.allRows[currRowNum - 1][baseCol + 1] = exp.amount || 0;
        liveGroup.allRows[currRowNum - 1][baseCol + 6] = exp.appId || "ASSIGNED";
      } else if (currSlotNum > 3) {
        // If current slot exceeds 3, spill over to the next row of this job or create a new child row
        const nextKnownRow = knownJobRows.find(r => r > currRowNum);
        if (nextKnownRow) {
          currRowNum = nextKnownRow;
          currSlotNum = 1;
        } else {
          const newRowNum = await insertChildJobRow_(sheets, sheetIdClean, dynamicJobLastRow, jobClient, jobName);
          currRowNum = newRowNum;
          currSlotNum = 1;
          dynamicJobLastRow = newRowNum;
          knownJobRows.push(newRowNum);
          if (Array.isArray(liveGroup?.allRows) && Number.isInteger(newRowNum) && newRowNum >= 1) {
            liveGroup.allRows.splice(newRowNum - 1, 0, [jobClient || "", jobName || ""]);
          }
        }
      }

      const slotColsForSlot = slotCols[currSlotNum];
      if (!slotColsForSlot) break;

      const vatAmountRaw = parseFloat(String(exp.vatAmount || "0").replace(/[£$€,]/g, "")) || 0;
      const vatYesNo = vatAmountRaw > 0 ? "Yes" : "No";
      const descToSave = getExpenseDescription(exp);
      const cleanExpStatus = String(exp.status || "").trim().toLowerCase() === "placeholder" ? "" : (exp.status || "");
      const dateStrToWrite = exp.date ? (toSheetDateFormat(exp.date) || exp.date) : "";

      if (liveGroup && liveGroup.allRows) {
        const baseCol = currSlotNum === 1 ? 75 : currSlotNum === 2 ? 82 : 89;
        if (!liveGroup.allRows[currRowNum - 1]) liveGroup.allRows[currRowNum - 1] = [];
        liveGroup.allRows[currRowNum - 1][baseCol] = descToSave;
        liveGroup.allRows[currRowNum - 1][baseCol + 1] = exp.amount || 0;
        liveGroup.allRows[currRowNum - 1][baseCol + 2] = vatYesNo;
        liveGroup.allRows[currRowNum - 1][baseCol + 3] = dateStrToWrite;
        liveGroup.allRows[currRowNum - 1][baseCol + 4] = 30;
        liveGroup.allRows[currRowNum - 1][baseCol + 5] = cleanExpStatus;
        liveGroup.allRows[currRowNum - 1][baseCol + 6] = exp.appId || "";
      }

      valueUpdates.push({
        range: `Confirmed!${slotColsForSlot.d}${currRowNum}:${slotColsForSlot.id}${currRowNum}`,
        values: [[
          sanitizeFormulaInput(descToSave),
          exp.amount || 0,
          vatYesNo,
          dateStrToWrite,
          30,
          sanitizeFormulaInput(cleanExpStatus),
          sanitizeFormulaInput(exp.appId || "")
        ]]
      });

      placed.push({
        rowNum: currRowNum,
        slotNum: currSlotNum,
        description: descToSave,
        amount: exp.amount || 0,
        vat: vatYesNo,
        date: dateStrToWrite,
        status: cleanExpStatus,
        transactionId: exp.appId || "",
        appId: exp.appId || ""
      });

      currSlotNum++;
    }

    // Compute slot normalization & placeholder adjustments BEFORE flushing valueUpdates so that any child row insertion
    // happens first and all value writes (placed expenses + new child row A/B/AJ + auto-placeholders + compaction)
    // are executed in a SINGLE values.batchUpdate call!
    let effectiveJobBudget = req.body.jobBudget;
    let varRetAutoBumpedDc = null;
    if (liveGroup && isVariableRetainerRow(liveGroup.parentRow)) {
      let realBillsTotal = 0;
      for (const rNum of liveGroup.allRowNums || []) {
        const rArr = liveGroup.allRows?.[rNum - 1] || [];
        for (let s = 1; s <= 3; s++) {
          const base = s === 1 ? 75 : s === 2 ? 82 : 89;
          const desc = String(rArr[base] || "").trim();
          const amt = parseFloat(String(rArr[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
          const id = String(rArr[base + 6] || "").trim();
          if (amt > 0 && !isAutoExpensePlaceholderId_(id) && !isPlaceholderExpense(id, desc)) {
            realBillsTotal += amt;
          }
        }
      }
      realBillsTotal = Math.round(realBillsTotal * 100) / 100;
      const curAH = parseFloat(String(liveGroup.parentRow?.[33] || "0").replace(/[£$€,\s]/g, "")) || 0;
      if (realBillsTotal > curAH + 0.01) {
        try {
          const fResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!A${liveGroup.parentRowNum}:AM${liveGroup.parentRowNum}`,
            valueRenderOption: "FORMULA",
          });
          const fRow = fResp.data?.values?.[0] || [];
          const isJC = isJobCostingStyle({ headers: liveGroup.allRows?.[0] || [] });
          const dcColIdx = isJC ? 10 : 33;
          const dcColLetter = isJC ? "K" : "AH";
          const dcFormula = String(fRow[dcColIdx] ?? "").trim();
          if (!dcFormula.startsWith("=")) {
            valueUpdates.push({ range: `Confirmed!${dcColLetter}${liveGroup.parentRowNum}`, values: [[realBillsTotal]] });
            if (liveGroup.parentRow) liveGroup.parentRow[33] = realBillsTotal;
            if (liveGroup.allRows?.[liveGroup.parentRowNum - 1]) liveGroup.allRows[liveGroup.parentRowNum - 1][33] = realBillsTotal;
            effectiveJobBudget = realBillsTotal;
            varRetAutoBumpedDc = realBillsTotal;
          }
        } catch (fErr) {
          console.warn("Variable retainer AH formula check warning:", fErr.message);
        }
      }
    }

    let placeholderAdjustment = null;
    let normalizedSlots = [];
    let slotRelocations = [];
    let mergedValueUpdates = valueUpdates;
    try {
      if (liveGroup) {
        const normRes = await runAdjustAndNormalizeJobSlots_(
          sheets,
          sheetIdClean,
          "Confirmed",
          liveGroup,
          "expense",
          { jobBudgetOrRevenue: effectiveJobBudget, masterSheetId, preloadedTolerances }
        );
        placeholderAdjustment = normRes.placeholderAdjustment;
        normalizedSlots = normRes.normalizedSlots;
        slotRelocations = normRes.relocations;
        knownJobRows = [...liveGroup.allRowNums];
        mergedValueUpdates = mergeSlotBatchWrites_(valueUpdates, normRes.batchData);
        if (slotRelocations.length > 0) {
          for (const p of placed) {
            const rel = slotRelocations.find(r => !r.isEmpty && r.fromRow === p.rowNum && r.fromSlot === p.slotNum);
            if (rel) {
              p.rowNum = rel.toRow;
              p.slotNum = rel.toSlot;
            }
          }
        }
      } else {
        placeholderAdjustment = await adjustJobExpensePlaceholders_(
          sheets,
          sheetIdClean,
          "Confirmed",
          knownJobRows,
          req.body.jobBudget,
          masterSheetId,
          null,
          { preloadedTolerances, returnBatchDataOnly: true }
        );
        if (placeholderAdjustment?.newChildRow && !knownJobRows.includes(placeholderAdjustment.newChildRow)) {
          knownJobRows.push(placeholderAdjustment.newChildRow);
        }
        if (Array.isArray(placeholderAdjustment?.batchData) && placeholderAdjustment.batchData.length > 0) {
          mergedValueUpdates = mergeSlotBatchWrites_(valueUpdates, placeholderAdjustment.batchData);
        }
      }
    } catch (pErr) {
      console.warn("handleAssignExpenseToJob placeholder/normalization adjustment failed (non-fatal):", pErr.message);
    }

    if (mergedValueUpdates.length > 0) {
      for (const p of placed) {
        await resetExpenseSlotFormatting_(sheets, sheetIdClean, "Confirmed", p.rowNum, p.slotNum);
      }
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: mergedValueUpdates,
        },
      });
    }

    const jobIdentifier = (jobClient && jobName) ? `"${jobClient} - ${jobName}"` : `"${jobName || jobClient || "Job"}"`;

    const summaryStr = placed.length === 1
      ? `Placed expense '${placed[0].description}' (£${placed[0].amount}) into ${jobIdentifier} (Row ${placed[0].rowNum}, Slot ${placed[0].slotNum})`
      : `Placed ${placed.length} expenses into ${jobIdentifier} sequentially starting at Row ${placed[0].rowNum}, Slot ${placed[0].slotNum}`;

    const assignedExpenseIds = placed.map(p => p.appId || p.transactionId).filter(Boolean);
    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    if (assignedExpenseIds.length > 0) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        expenseIds: assignedExpenseIds,
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const bgTasks = (async () => {
      if (liveGroup && slotRelocations.length > 0) {
        await applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, "Confirmed", liveGroup, "expense", slotRelocations);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["outgoings", "jobs"]);
      } catch (cErr) { }
      try {
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "EXPENSES",
          action: createNewRow ? "Expense Placed (New Row)" : (placed.length > 1 ? "Expenses Placed (Sequential)" : "Expense Placed"),
          summary: summaryStr,
          details: {
            count: placed.length,
            endClient: jobClient,
            jobName,
            clientName: tenantClient,
            placed
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      placed,
      newRowNum: createNewRow ? currRowNum : undefined,
      newRowsCreated: Boolean(
        knownJobRows.length > (Array.isArray(jobRows) ? jobRows.length : 1) ||
        placeholderAdjustment?.newChildRowCreated
      ),
      placeholderAdjustment,
      normalizedSlots,
      ...(varRetAutoBumpedDc !== null ? { updatedDirectCosts: varRetAutoBumpedDc } : {})
    });
  } catch (err) {
    console.error("❌ assign_expense_to_job error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleUpdateExpenseSlot(req, res, sheets) {
  let { clientSheetId, masterSheetId, rowNum, slotNum, expense, deleteSlot, tabName, jobClient, jobName, createNewRow, jobUuid, expenseUuid } = req.body;
  if (!clientSheetId || (!expenseUuid && !jobUuid && (!rowNum || (!slotNum && !createNewRow)))) return res.status(400).json({ success: false, error: "Missing clientSheetId, rowNum, or slotNum" });
  if (!deleteSlot && !expense) return res.status(400).json({ success: false, error: "Missing expense (or set deleteSlot: true)" });
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    let targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }

    let resolvedAnchorRowNums = null;
    if (expenseUuid) {
      const slotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_expense",
        itemUuid: expenseUuid,
        expectedTabName: targetTab,
        fallbackRowNum: rowNum,
        fallbackSlotNum: slotNum,
      });
      if (slotAnchor?.resolved) {
        if (slotAnchor.rowNum) rowNum = slotAnchor.rowNum;
        if (slotAnchor.slotNum) slotNum = slotAnchor.slotNum;
        if (slotAnchor.jobUuid && !jobUuid) jobUuid = slotAnchor.jobUuid;
        if (slotAnchor.tabName) targetTab = slotAnchor.tabName;
      }
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: rowNum,
      });
      if (anchor?.resolved) {
        if (createNewRow) {
          rowNum = anchor.lastRowNum || rowNum || anchor.parentRowNum;
        } else if (!rowNum && anchor.parentRowNum) {
          rowNum = anchor.parentRowNum;
        }
        if (Array.isArray(anchor.rowNums) && anchor.rowNums.length > 0) {
          resolvedAnchorRowNums = anchor.rowNums;
        }
        if (anchor.tabName && !tabName) targetTab = anchor.tabName;
      }
    }

    let actualRowNum = parseInt(rowNum, 10);
    if (isNaN(actualRowNum) || actualRowNum < 2) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }
    let actualSlotNum = parseInt(slotNum, 10);

    const directExpRes = await updateExpenseSlotDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      targetTab,
      rowNum: actualRowNum,
      slotNum: actualSlotNum,
      jobUuid: jobUuid || null,
      expenseUuid: expenseUuid || null,
      expense,
      deleteSlot: Boolean(deleteSlot),
      createNewRow: Boolean(createNewRow),
      jobClient: jobClient || "",
      jobName: jobName || "",
      jobBudget: req.body.jobBudget,
      masterSheetId: masterSheetId || "",
    });
    if (directExpRes?.handled) {
      const bgExpLog = (async () => {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId || directExpRes.masterSheetId, ["outgoings", "jobs"]).catch(() => { });
        const endClient = req.body.endClientName || directExpRes.endClient || "";
        const job = req.body.jobName || directExpRes.jobName || "";
        const jobIdentifier = (endClient && job) ? `"${endClient} - ${job}"` : `"${job || endClient || `Row ${directExpRes.rowNum}`}"`;
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: directExpRes.clientName || req.body.clientName || "",
          category: "EXPENSES",
          action: deleteSlot ? "Expense Slot Cleared" : "Expense Slot Updated",
          summary: deleteSlot
            ? `Cleared expense slot #${directExpRes.slotNum} on ${targetTab} Row ${directExpRes.rowNum} for ${jobIdentifier}`
            : `Updated expense slot #${directExpRes.slotNum} on ${targetTab} Row ${directExpRes.rowNum} for ${jobIdentifier} (${expense?.description || "Expense"}, £${expense?.amount || 0})`,
          details: {
            slotNum: directExpRes.slotNum,
            rowNum: directExpRes.rowNum,
            endClient,
            jobName: job,
            clientName: directExpRes.clientName || req.body.clientName || "",
            deleteSlot: Boolean(deleteSlot),
            description: expense?.description,
            amount: expense?.amount,
            status: expense?.status,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgExpLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        rowNum: directExpRes.rowNum,
        slotNum: directExpRes.slotNum,
        jobUuid: directExpRes.jobUuid || jobUuid || null,
        expenseUuid: directExpRes.expenseUuid || expenseUuid || null,
        placeholderAdjustment: directExpRes.placeholderAdjustment || null,
        normalizedSlots: directExpRes.normalizedSlots || [],
        ...(directExpRes.updatedDirectCosts !== undefined ? { updatedDirectCosts: directExpRes.updatedDirectCosts } : {}),
      });
    }

    let resolvedExpenseJobRows = Array.isArray(req.body.jobRowNums) && req.body.jobRowNums.length > 0
      ? req.body.jobRowNums
      : (resolvedAnchorRowNums || [actualRowNum]);

    const [liveGroup, preloadedTolerances] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, resolvedExpenseJobRows).catch(() => null),
      masterSheetId
        ? getToleranceValues(sheets, masterSheetId).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (liveGroup && liveGroup.allRowNums.length > 0) {
      resolvedExpenseJobRows = [...liveGroup.allRowNums];
    }

    let deferredChildRowWrites = [];
    if (createNewRow) {
      const childResult = await insertChildJobRow_(sheets, sheetIdClean, actualRowNum, jobClient || "", jobName || "", {
        deferValueWrites: true,
        tabName: targetTab,
      });
      const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
      if (childResult?.valueUpdates) deferredChildRowWrites = childResult.valueUpdates;
      actualRowNum = newRowNum;
      actualSlotNum = 1;
      if (!resolvedExpenseJobRows.includes(newRowNum)) resolvedExpenseJobRows.push(newRowNum);
      if (liveGroup) {
        if (!liveGroup.allRowNums.includes(newRowNum)) liveGroup.allRowNums.push(newRowNum);
        liveGroup.allRowNums.sort((a, b) => a - b);
        liveGroup.lastRowNum = Math.max(liveGroup.lastRowNum, newRowNum);
        if (Array.isArray(liveGroup.allRows)) {
          liveGroup.allRows.splice(newRowNum - 1, 0, [jobClient || "", jobName || ""]);
        }
      }
    } else if (!deleteSlot && expense) {
      try {
        const liveResolved = await resolveLiveExpenseSlot_(
          sheets,
          sheetIdClean,
          targetTab,
          resolvedExpenseJobRows,
          actualRowNum,
          actualSlotNum,
          expense,
          {
            preferRequestedIfValid: !req.body.fromTriage,
            cachedAllRows: liveGroup?.allRows || null,
            jobClient: jobClient || req.body.endClientName || "",
            jobName: jobName || ""
          }
        );
        if (liveResolved?.rowNum && liveResolved?.slotNum) {
          actualRowNum = liveResolved.rowNum;
          actualSlotNum = liveResolved.slotNum;
          if (Array.isArray(liveResolved.allRowNums) && liveResolved.allRowNums.length > 0) {
            resolvedExpenseJobRows = liveResolved.allRowNums;
          }
        }
      } catch (liveErr) {
        console.warn("Live expense slot verification skipped:", liveErr.message);
      }
    }

    const slotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
    }[actualSlotNum];
    if (!slotCols) return res.status(400).json({ success: false, error: "Invalid slotNum" });

    const isExpPlaceholder = !deleteSlot && expense && (
      isPlaceholderExpense(expense.transactionId, expense.description, expense.status) ||
      (!String(expense.transactionId || "").trim() && String(expense.status || "").trim().toLowerCase() === "placeholder")
    );
    const sanitizedExpStatus = (!deleteSlot && expense)
      ? (isExpPlaceholder || String(expense.status || "").trim().toLowerCase() === "placeholder" ? "" : (expense.status || ""))
      : "";

    const formattedDate = (!deleteSlot && expense?.date) ? (toSheetDateFormat(expense.date) || expense.date) : "";
    const values = deleteSlot
      ? ["", "", "", "", "", "", ""]
      : [
        sanitizeFormulaInput(expense.description || ""),
        expense.amount || 0,
        expense.vat || "No",
        formattedDate,
        expense.daysToPay || 30,
        sanitizeFormulaInput(sanitizedExpStatus),
        sanitizeFormulaInput(expense.transactionId || ""),
      ];

    // Update cachedAllRows in-place so adjustJobExpensePlaceholders_ needs zero additional reads
    if (liveGroup?.allRows) {
      const baseCol = actualSlotNum === 1 ? 75 : actualSlotNum === 2 ? 82 : 89;
      if (!liveGroup.allRows[actualRowNum - 1]) liveGroup.allRows[actualRowNum - 1] = [];
      for (let k = 0; k < 7; k++) {
        liveGroup.allRows[actualRowNum - 1][baseCol + k] = values[k];
      }
    }

    let allWriteData = [
      ...deferredChildRowWrites,
      {
        range: `${targetTab}!${slotCols.d}${actualRowNum}:${slotCols.id}${actualRowNum}`,
        values: [values],
      },
    ];

    let varRetAutoBumpedDc = null;
    if (
      targetTab === "Confirmed" &&
      !deleteSlot &&
      !isExpPlaceholder &&
      liveGroup?.parentRow &&
      isVariableRetainerRow(liveGroup.parentRow)
    ) {
      const pRowNum = liveGroup.parentRowNum || actualRowNum;
      const pRowArr = liveGroup.allRows?.[pRowNum - 1] || liveGroup.parentRow;
      let realBillsTotal = 0;
      for (const rn of (liveGroup.allRowNums || [pRowNum])) {
        const rArr = liveGroup.allRows?.[rn - 1] || [];
        for (const baseCol of [75, 82, 89]) {
          const dStr = String(rArr[baseCol] ?? "").trim();
          const aNum = parseFloat(String(rArr[baseCol + 1] ?? "").replace(/[£$€,\s]/g, "")) || 0;
          const stStr = String(rArr[baseCol + 5] ?? "").trim().toLowerCase();
          const idStr = String(rArr[baseCol + 6] ?? "").trim();
          if (aNum > 0 && ((!isPlaceholderExpense(idStr, dStr, stStr)) || stStr === "paid" || stStr === "received")) {
            realBillsTotal += aNum;
          }
        }
      }
      realBillsTotal = Math.round(realBillsTotal * 100) / 100;
      const curDC = parseFloat(String(pRowArr[33] ?? "").replace(/[£$€,\s]/g, "")) || 0;
      if (realBillsTotal > curDC + 0.01) {
        const isJC = isJobCostingStyle({ headers: liveGroup.allRows?.[0] || [] });
        const fResp = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Confirmed!${isJC ? "K" : "AH"}${pRowNum}`,
          valueRenderOption: "FORMULA",
        }).catch(() => null);
        const existingF = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
        if (!existingF.startsWith("=")) {
          varRetAutoBumpedDc = realBillsTotal;
          allWriteData.push({ range: `Confirmed!${isJC ? "K" : "AH"}${pRowNum}`, values: [[varRetAutoBumpedDc]] });
          pRowArr[isJC ? 10 : 33] = varRetAutoBumpedDc;
          pRowArr[33] = varRetAutoBumpedDc;
        }
      }
    }

    let placeholderAdjustment = null;
    let normalizedSlots = [];
    let slotRelocations = [];
    try {
      const effectiveBudgetArg = varRetAutoBumpedDc !== null ? varRetAutoBumpedDc : req.body.jobBudget;
      if (liveGroup) {
        const normRes = await runAdjustAndNormalizeJobSlots_(
          sheets,
          sheetIdClean,
          targetTab,
          liveGroup,
          "expense",
          { jobBudgetOrRevenue: effectiveBudgetArg, masterSheetId, preloadedTolerances }
        );
        placeholderAdjustment = normRes.placeholderAdjustment;
        normalizedSlots = normRes.normalizedSlots;
        slotRelocations = normRes.relocations;
        allWriteData = mergeSlotBatchWrites_(allWriteData, normRes.batchData);
      } else {
        placeholderAdjustment = await adjustJobExpensePlaceholders_(
          sheets,
          sheetIdClean,
          targetTab,
          resolvedExpenseJobRows,
          req.body.jobBudget,
          masterSheetId,
          null,
          { preloadedTolerances, returnBatchDataOnly: true }
        );
        if (Array.isArray(placeholderAdjustment?.batchData) && placeholderAdjustment.batchData.length > 0) {
          allWriteData = mergeSlotBatchWrites_(allWriteData, placeholderAdjustment.batchData);
        }
      }
    } catch (pErr) {
      console.warn("handleUpdateExpenseSlot placeholder/normalization adjustment failed (non-fatal):", pErr.message);
    }

    if (!deleteSlot && !isExpPlaceholder) {
      await resetExpenseSlotFormatting_(sheets, sheetIdClean, targetTab, actualRowNum, actualSlotNum);
    }

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: allWriteData,
      },
    });

    const bgTasks = (async () => {
      if (liveGroup && slotRelocations.length > 0) {
        await applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, liveGroup, "expense", slotRelocations);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["outgoings", "jobs"]);
      } catch (_) { }
      try {
        let tenantClient = req.body.clientName || "";
        if (!tenantClient) {
          tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
        }
        let endClient = req.body.endClientName || String(liveGroup?.parentRow?.[0] || "").trim() || "";
        let job = req.body.jobName || String(liveGroup?.parentRow?.[1] || "").trim() || "";
        const jobIdentifier = (endClient && job) ? `"${endClient} - ${job}"` : `"${job || endClient || `Row ${rowNum}`}"`;

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "EXPENSES",
          action: deleteSlot ? "Expense Slot Cleared" : "Expense Slot Updated",
          summary: deleteSlot
            ? `Cleared expense slot #${slotNum} on ${targetTab} Row ${rowNum} for ${jobIdentifier}`
            : `Updated expense slot #${slotNum} on ${targetTab} Row ${rowNum} for ${jobIdentifier} (${expense?.description || "Expense"}, £${expense?.amount || 0})`,
          details: {
            slotNum,
            rowNum,
            endClient,
            jobName: job,
            clientName: tenantClient,
            deleteSlot: !!deleteSlot,
            description: expense?.description,
            amount: expense?.amount,
            status: expense?.status
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      rowNum: actualRowNum,
      slotNum: actualSlotNum,
      placeholderAdjustment,
      normalizedSlots,
      ...(varRetAutoBumpedDc !== null ? { updatedDirectCosts: varRetAutoBumpedDc } : {})
    });
  } catch (err) {
    console.error("❌ update_expense_slot error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleAssignInvoiceToJob(req, res, sheets) {
  let {
    clientSheetId, masterSheetId, rowNum, slotNum, invoice, invoices, createNewRow,
    jobLastRow, jobClient, jobName, updateClientName, newClientName, jobRowNums,
    updateJobName, newJobName, isRetainerMonth, jobUuid, invoiceUuid
  } = req.body;
  const invoiceList = Array.isArray(invoices) && invoices.length > 0
    ? invoices
    : (invoice ? [invoice] : []);
  const primaryInvoice = invoiceList[0] || null;

  console.log(`ℹ PMA handleAssignInvoiceToJob: client="${req.body.clientName}", job="${jobName}", count=${invoiceList.length}, invoiceNo="${primaryInvoice?.invoiceNo}", createNewRow=${createNewRow}, rowNum=${rowNum}, slotNum=${slotNum}`);
  if (!clientSheetId || invoiceList.length === 0) {
    console.error(`❌ PMA handleAssignInvoiceToJob: Missing clientSheetId (${clientSheetId}) or invoice (${invoiceList.length})`);
    return res.status(400).json({ success: false, error: "Missing clientSheetId or invoice" });
  }
  if (invoiceList.length > 50) {
    return res.status(400).json({ success: false, error: "Too many invoices in a single placement request (max 50)." });
  }
  if (!createNewRow && !jobUuid && !invoiceUuid && (!rowNum || !slotNum)) {
    console.error(`❌ PMA handleAssignInvoiceToJob: Missing rowNum (${rowNum}) or slotNum (${slotNum})`);
    return res.status(400).json({ success: false, error: "Missing rowNum or slotNum" });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    if (invoiceUuid) {
      const slotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_invoice",
        itemUuid: invoiceUuid,
        expectedTabName: "Confirmed",
        fallbackRowNum: rowNum,
        fallbackSlotNum: slotNum,
      });
      if (slotAnchor?.resolved) {
        if (slotAnchor.rowNum) rowNum = slotAnchor.rowNum;
        if (slotAnchor.slotNum) slotNum = slotAnchor.slotNum;
        if (slotAnchor.jobUuid && !jobUuid) jobUuid = slotAnchor.jobUuid;
      }
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: "Confirmed",
        fallbackRowNum: rowNum,
      });
      if (anchor?.resolved) {
        if (!rowNum && anchor.parentRowNum) rowNum = anchor.parentRowNum;
        if (!slotNum) slotNum = 1;
        jobLastRow = anchor.lastRowNum || jobLastRow || rowNum;
        if ((!Array.isArray(jobRowNums) || jobRowNums.length === 0) && Array.isArray(anchor.rowNums)) {
          jobRowNums = anchor.rowNums;
        }
      }
    }
    if (!createNewRow && (!rowNum || !slotNum)) {
      console.error(`❌ PMA handleAssignInvoiceToJob: Missing rowNum (${rowNum}) or slotNum (${slotNum}) after UUID lookup`);
      return res.status(400).json({ success: false, error: "Missing rowNum or slotNum" });
    }

    const directAssignInv = await assignInvoiceToJobDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      masterSheetId: masterSheetId || "",
      rowNum,
      slotNum,
      invoice,
      invoices: invoiceList,
      createNewRow: Boolean(createNewRow),
      jobClient: jobClient || "",
      jobName: jobName || "",
      updateClientName: Boolean(updateClientName),
      newClientName: newClientName || "",
      updateJobName: Boolean(updateJobName),
      newJobName: newJobName || "",
      updateJobRevenue: Boolean(req.body.updateJobRevenue),
      newJobRevenue: req.body.newJobRevenue,
      keepJobRevenue: Boolean(req.body.keepJobRevenue),
      unlinkExternalRevenue: Boolean(req.body.unlinkExternalRevenue),
      updateJobRecharged: Boolean(req.body.updateJobRecharged),
      newJobRecharged: req.body.newJobRecharged,
      explicitSlotSelection: Boolean(req.body.explicitSlotSelection),
      keepManualPlaceholders: req.body.keepManualPlaceholders !== undefined ? Boolean(req.body.keepManualPlaceholders) : undefined,
      allowReplaceBlankStatusRef: Boolean(req.body.allowReplaceBlankStatusRef),
      jobUuid: jobUuid || null,
      invoiceUuid: invoiceUuid || null,
    });
    if (directAssignInv?.handled) {
      await invalidatePmaClientCache(
        sheetIdClean,
        masterSheetId || directAssignInv.masterSheetId,
        ["invoices", "jobs", "retainers", "cash"]
      ).catch(() => { });
      const endClient = directAssignInv.endClient || jobClient || "";
      const effectiveJob = directAssignInv.jobName || jobName || "";
      const jobIdentifier = (endClient && effectiveJob) ? `"${endClient} - ${effectiveJob}"` : `"${effectiveJob || endClient || "Job"}"`;
      const placedInvoiceNos = invoiceList.map((i) => i?.invoiceNo).filter(Boolean);
      const tenantClient = directAssignInv.clientName || req.body.clientName || "";
      if (placedInvoiceNos.length > 0) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          invoiceNos: placedInvoiceNos,
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }
      const bgInvAssign = (async () => {
        const totalPlacedAmt = invoiceList.reduce((s, i) => s + (parseFloat(i?.amount) || 0), 0);
        const logSummary = invoiceList.length === 1
          ? `Placed invoice #${primaryInvoice.invoiceNo} (£${primaryInvoice.amount || 0}) into ${jobIdentifier} (Row ${directAssignInv.targetRowNum}, Slot ${directAssignInv.targetSlotNum})`
          : `Placed ${invoiceList.length} invoices (${placedInvoiceNos.map((n) => `#${n}`).join(", ")}, total £${totalPlacedAmt.toFixed(2)}) into ${jobIdentifier}`;
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: invoiceList.length > 1
            ? "Multiple Invoices Placed"
            : (createNewRow ? "Invoice Placed (New Row)" : "Invoice Placed"),
          summary: logSummary,
          details: {
            invoiceNumber: primaryInvoice.invoiceNo,
            invoiceNumbers: placedInvoiceNos,
            amount: invoiceList.length === 1 ? primaryInvoice.amount : totalPlacedAmt,
            jobName: effectiveJob,
            endClient,
            clientName: tenantClient,
            slot: directAssignInv.targetSlotNum,
            row: directAssignInv.targetRowNum,
            isNewRow: Boolean(createNewRow),
            placedCount: (directAssignInv.placed || []).length,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgInvAssign); } catch (_) { }
      return res.status(200).json({
        success: true,
        newRowNum: directAssignInv.newRowNum,
        targetRowNum: directAssignInv.targetRowNum,
        rowShifted: directAssignInv.targetRowNum !== rowNum,
        placed: directAssignInv.placed,
        placeholderAdjustment: directAssignInv.placeholderAdjustment,
        normalizedSlots: directAssignInv.normalizedSlots,
        updatedRevenue: directAssignInv.updatedRevenue,
        updatedRechargedExpenses: directAssignInv.updatedRechargedExpenses,
        unlinkedExternalRevenue: Boolean(directAssignInv.unlinkedExternalRevenue),
      });
    }
    const slotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    };

    const effectiveClientName = (updateClientName && newClientName) ? newClientName : (jobClient || "");
    const effectiveJobName = (updateJobName && newJobName) ? newJobName : (jobName || "");

    const norm = (s) => String(s || "").trim().toLowerCase();
    const targetClient = norm(jobClient);
    const targetJobName = norm(jobName);

    let currentMaxRows = 5000;
    let gridSheetId = null;
    let existingRowGroups = [];
    let allRows = [];
    let preloadedTolerances = null;

    const findMatchingRowsIn = (rowsArr) => {
      const indices = [];
      for (let i = 1; i < rowsArr.length; i++) {
        const r = rowsArr[i];
        if (!r) continue;
        const c = norm(r[0]);
        const j = norm(r[1]);
        if (targetClient && targetJobName && c === targetClient && j === targetJobName) {
          indices.push(i + 1);
        }
      }
      if (indices.length === 0 && targetJobName) {
        for (let i = 1; i < rowsArr.length; i++) {
          const r = rowsArr[i];
          if (!r) continue;
          const j = norm(r[1]);
          if (j === targetJobName) {
            indices.push(i + 1);
          }
        }
      }
      return indices;
    };

    if (createNewRow || invoiceList.length > 1) {
      const [metaResp, fullResp, tols] = await Promise.all([
        createNewRow
          ? sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
          })
          : Promise.resolve(null),
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:CR5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        }),
        masterSheetId ? getToleranceValues(sheets, masterSheetId).catch(() => null) : Promise.resolve(null),
      ]);
      preloadedTolerances = tols;
      if (createNewRow) {
        const confirmedSheet = metaResp.data.sheets.find(s => s.properties.title === "Confirmed");
        if (!confirmedSheet) return res.status(400).json({ success: false, error: "Confirmed tab not found" });
        gridSheetId = confirmedSheet.properties.sheetId;
        currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
        existingRowGroups = confirmedSheet.rowGroups || [];
      }
      allRows = fullResp.data.values || [];
    } else {
      const seedCandidates = (Array.isArray(jobRowNums) && jobRowNums.length > 0 ? jobRowNums : [rowNum])
        .map(n => parseInt(n, 10))
        .filter(n => !isNaN(n) && n >= 2);
      const minSeed = seedCandidates.length > 0 ? Math.min(...seedCandidates) : (parseInt(rowNum, 10) || 2);
      const maxSeed = seedCandidates.length > 0 ? Math.max(...seedCandidates) : (parseInt(rowNum, 10) || 2);
      const winStart = Math.max(1, minSeed - 40);
      const winEnd = maxSeed + 60;

      const [winResp, tols] = await Promise.all([
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Confirmed!A${winStart}:BJ${winEnd}`,
          valueRenderOption: "UNFORMATTED_VALUE",
        }).catch(() => null),
        masterSheetId ? getToleranceValues(sheets, masterSheetId).catch(() => null) : Promise.resolve(null),
      ]);
      preloadedTolerances = tols;

      let windowResolved = false;
      if (winResp?.data?.values) {
        const fetched = winResp.data.values;
        const sparseRows = [];
        for (let i = 0; i < fetched.length; i++) {
          sparseRows[winStart - 1 + i] = fetched[i];
        }
        const winMatches = findMatchingRowsIn(sparseRows);
        const hitsBoundary = winMatches.length > 0 && (
          (winStart > 2 && winMatches[0] <= winStart + 1) ||
          winMatches[winMatches.length - 1] >= winEnd - 1
        );
        const directRowMatch = winMatches.length === 0 && targetJobName && norm(sparseRows[rowNum - 1]?.[1]) === targetJobName;
        if ((winMatches.length > 0 && !hitsBoundary) || directRowMatch) {
          allRows = sparseRows;
          windowResolved = true;
        }
      }

      if (!windowResolved) {
        const fullResp = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:BJ5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        });
        allRows = fullResp.data.values || [];
      }
    }

    const matchingRowIndices = findMatchingRowsIn(allRows);
    const seedRowIdx0 = ((rowNum || matchingRowIndices[0] || 2) - 1);
    const isTargetRetainerRow =
      Boolean(isRetainerMonth) ||
      String(allRows[seedRowIdx0]?.[35] || "").trim().toLowerCase().includes("retainer");

    let targetRowNum = rowNum;
    let targetSlotNum = slotNum;
    const allWriteData = [];
    const touchedSlots = [];
    const placed = [];
    let firstNewRowNum = undefined;
    let lastResolvedGroup = null;

    const initialSeedRows =
      !createNewRow && isTargetRetainerRow && rowNum
        ? [rowNum]
        : (matchingRowIndices.length > 0 ? matchingRowIndices : [rowNum].filter(Boolean));
    const jobRowNumsSet = new Set(initialSeedRows.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 2));

    for (let idx = 0; idx < invoiceList.length; idx++) {
      const inv = invoiceList[idx];
      let invRowNum = targetRowNum;
      let invSlotNum = targetSlotNum;
      let invWasNewRow = false;

      if (idx === 0 && createNewRow) {
        const actualJobLastRow = matchingRowIndices.length > 0
          ? matchingRowIndices[matchingRowIndices.length - 1]
          : jobLastRow;
        if (!actualJobLastRow) return res.status(400).json({ success: false, error: "Missing jobLastRow for createNewRow" });

        let trueLastRow = 0;
        for (let r = allRows.length - 1; r >= 0; r--) {
          const row = allRows[r] || [];
          const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
          const hasRech = hasNonZeroMoney_(row[17]);
          const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
          const z3 = row.slice(41, 62).some(c => c !== "" && c != null);
          const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
          if (z1 || z2 || z3 || z4 || hasRech) { trueLastRow = r + 1; break; }
        }

        const jobVAT = allRows[actualJobLastRow - 1]?.[34] ?? "";
        const vatAmountVal = parseFloat(String(inv.vatAmount || inv.vatIncluded || 0)) || 0;
        const vatVal = vatAmountVal > 0 ? "Yes" : (inv.vatYesNo || jobVAT || "No");

        const structuralRequests = [];
        if (currentMaxRows - (trueLastRow + 1) < 1) {
          structuralRequests.push({
            insertDimension: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + 5 },
              inheritFromBefore: true,
            },
          });
          currentMaxRows += 5;
        }

        const sourceRowIndex0 = trueLastRow;
        const destRowIndex0 = actualJobLastRow;

        if (sourceRowIndex0 > destRowIndex0) {
          structuralRequests.push({
            moveDimension: {
              source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: sourceRowIndex0, endIndex: sourceRowIndex0 + 1 },
              destinationIndex: destRowIndex0,
            },
          });
        }

        invRowNum = actualJobLastRow + 1;
        invSlotNum = 1;
        invWasNewRow = true;
        firstNewRowNum = invRowNum;

        const destRowIndex1based0 = actualJobLastRow;
        const coveringGroup = existingRowGroups.find(g =>
          g.range?.startIndex <= destRowIndex1based0 - 1 && g.range?.endIndex >= destRowIndex1based0
        );
        if (coveringGroup) {
          const groupEndIdx = coveringGroup.range.endIndex + 1;
          structuralRequests.push(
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
            structuralRequests.push(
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
            structuralRequests.push({
              updateDimensionProperties: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
        } else {
          structuralRequests.push(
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
            }
          );
        }

        // Execute all structural & grouping operations in a single batchUpdate call
        if (structuralRequests.length > 0) {
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: { requests: structuralRequests },
            _skipFormulaRecompute: true,
          });
        }

        allWriteData.push(
          { range: `Confirmed!A${invRowNum}`, values: [[sanitizeFormulaInput(effectiveClientName)]] },
          { range: `Confirmed!B${invRowNum}`, values: [[sanitizeFormulaInput(effectiveJobName)]] },
          { range: `Confirmed!AI${invRowNum}`, values: [[vatVal]] },
        );

        // Reflect the newly inserted child row in allRows (shifting subsequent rows down to match moveDimension)
        const newRowArr = [];
        newRowArr[0] = effectiveClientName;
        newRowArr[1] = effectiveJobName;
        newRowArr[34] = vatVal;
        if (invRowNum - 1 < allRows.length) {
          allRows.splice(invRowNum - 1, 0, newRowArr);
        } else {
          allRows[invRowNum - 1] = newRowArr;
        }
        jobRowNumsSet.add(invRowNum);
        targetRowNum = invRowNum;
        targetSlotNum = invSlotNum;
      } else {
        // Existing row slot placement (or overflow for multi-invoice)
        if (idx === 0 && !matchingRowIndices.includes(rowNum)) {
          if (matchingRowIndices.length > 0) {
            const origJobRows = Array.isArray(jobRowNums) ? jobRowNums : [rowNum];
            const relIdx = origJobRows.indexOf(rowNum);
            if (relIdx >= 0 && matchingRowIndices[relIdx]) {
              invRowNum = matchingRowIndices[relIdx];
            } else {
              const slotBaseCol = invSlotNum === 1 ? 41 : invSlotNum === 2 ? 48 : 55;
              const foundRow = matchingRowIndices.find(rNum => {
                const r = allRows[rNum - 1] || [];
                const amt = String(r[slotBaseCol] || "").trim();
                const ref = String(r[slotBaseCol + 1] || "").trim();
                return !ref || isPlaceholderInvoice(ref) || !amt;
              });
              invRowNum = foundRow || matchingRowIndices[0];
            }
            if (!isTargetRetainerRow) {
              jobRowNumsSet.clear();
              matchingRowIndices.forEach(n => jobRowNumsSet.add(n));
            } else {
              jobRowNumsSet.clear();
              jobRowNumsSet.add(invRowNum);
            }
            console.log(`ℹ Reconciled shifted row from ${rowNum} to ${invRowNum} for job "${jobName}"`);
          } else {
            const candJob = norm(allRows[rowNum - 1]?.[1]);
            if (targetJobName && candJob === targetJobName) {
              invRowNum = rowNum;
            } else {
              return res.status(400).json({
                success: false,
                error: `Could not verify job "${jobName}" on Confirmed sheet (expected row ${rowNum}). Rows may have been moved or deleted. Please refresh the page.`
              });
            }
          }
        }

        // Live-resolve best slot across the job's parent + child rows using the 5-step priority order
        try {
          const seedRowsForJob = Array.from(jobRowNumsSet);
          if (seedRowsForJob.length === 0 && invRowNum) seedRowsForJob.push(invRowNum);
          const liveResolved = await resolveLiveInvoiceSlot_(
            sheets,
            sheetIdClean,
            "Confirmed",
            seedRowsForJob,
            invRowNum,
            invSlotNum,
            inv,
            {
              preferRequestedIfValid: Boolean(!req.body.fromTriage && req.body.explicitSlotSelection && idx === 0),
              allowReplaceBlankStatusRequestedSlot: Boolean(!req.body.fromTriage && req.body.explicitSlotSelection && req.body.allowReplaceBlankStatusRef && idx === 0),
              skipManualPlaceholders: Boolean(!req.body.fromTriage && req.body.keepManualPlaceholders),
              cachedAllRows: allRows,
              jobClient: effectiveClientName,
              jobName: effectiveJobName
            }
          );
          if (liveResolved?.rowNum && liveResolved?.slotNum) {
            invRowNum = liveResolved.rowNum;
            invSlotNum = liveResolved.slotNum;
            invWasNewRow = Boolean(liveResolved.createdNewRow);
            if (invWasNewRow) {
              if (firstNewRowNum === undefined) firstNewRowNum = invRowNum;
              const newChildArr = [];
              newChildArr[0] = effectiveClientName;
              newChildArr[1] = effectiveJobName;
              if (invRowNum - 1 < allRows.length) {
                allRows.splice(invRowNum - 1, 0, newChildArr);
              } else {
                allRows[invRowNum - 1] = newChildArr;
              }
            }
            if (liveResolved.group) {
              lastResolvedGroup = liveResolved.group;
            }
            if (Array.isArray(liveResolved.allRowNums)) {
              for (const rNum of liveResolved.allRowNums) {
                jobRowNumsSet.add(rNum);
              }
            }
            jobRowNumsSet.add(invRowNum);
          }
        } catch (liveErr) {
          console.warn("handleAssignInvoiceToJob live slot resolution skipped:", liveErr.message);
        }

        if (idx === 0) {
          targetRowNum = invRowNum;
          targetSlotNum = invSlotNum;
        }
      }

      const slotColsForSlot = slotCols[invSlotNum];
      if (!slotColsForSlot) return res.status(400).json({ success: false, error: "Invalid slotNum" });

      let daysToPay = 30;
      if (inv.sentDate && inv.dueDate) {
        const sent = parseSheetDate(inv.sentDate);
        const due = parseSheetDate(inv.dueDate);
        if (sent && due) {
          const diff = Math.round((due.getTime() - sent.getTime()) / 86400000);
          if (!isNaN(diff)) daysToPay = diff;
        }
      }

      const formattedSentStr = inv.sentDate ? (toSheetDateFormat(inv.sentDate) || "") : "";
      const formattedRefStr = formatInvoiceRefForSheet(inv.invoiceNo || inv.ref || "");
      const hasAssignRech = inv.ofWhichRechgd !== undefined;
      const assignRechVal = hasAssignRech ? ((parseFloat(String(inv.ofWhichRechgd || "").replace(/[£$€,\s]/g, "")) || 0) > 0 ? Math.round((parseFloat(String(inv.ofWhichRechgd || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100 : "") : undefined;
      const assignCmVal = inv.costMonth !== undefined ? (assignRechVal > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "") : undefined;

      allWriteData.push(
        { range: `Confirmed!${slotColsForSlot.a}${invRowNum}`, values: [[inv.amount || 0]] },
        { range: `Confirmed!${slotColsForSlot.ref}${invRowNum}`, values: [[formattedRefStr]] },
        { range: `Confirmed!${slotColsForSlot.days}${invRowNum}`, values: [[daysToPay]] },
        { range: `Confirmed!${slotColsForSlot.st}${invRowNum}`, values: [[sanitizeFormulaInput(inv.status || "")]] },
      );
      if (hasAssignRech) {
        allWriteData.push({ range: `Confirmed!${slotColsForSlot.rech}${invRowNum}`, values: [[assignRechVal]] });
      }
      if (assignCmVal !== undefined) {
        allWriteData.push({ range: `Confirmed!${slotColsForSlot.cm}${invRowNum}`, values: [[assignCmVal]] });
      }
      if (formattedSentStr) {
        allWriteData.push({
          range: `Confirmed!${slotColsForSlot.sent}${invRowNum}`,
          values: [[formattedSentStr]],
        });
      }

      // Update in-memory allRows for invRowNum immediately so subsequent invoices in a batch & placeholder adjustments see this slot!
      if (allRows) {
        if (!allRows[invRowNum - 1]) allRows[invRowNum - 1] = [];
        const baseCol = invSlotNum === 1 ? 41 : invSlotNum === 2 ? 48 : 55;
        allRows[invRowNum - 1][baseCol] = inv.amount || 0;
        allRows[invRowNum - 1][baseCol + 1] = inv.invoiceNo || "";
        allRows[invRowNum - 1][baseCol + 2] = formattedSentStr;
        allRows[invRowNum - 1][baseCol + 3] = daysToPay;
        allRows[invRowNum - 1][baseCol + 4] = inv.status || "";
        if (hasAssignRech) allRows[invRowNum - 1][baseCol + 5] = assignRechVal;
        if (assignCmVal !== undefined) allRows[invRowNum - 1][baseCol + 6] = assignCmVal;
      }

      touchedSlots.push({ rowNum: invRowNum, slotNum: invSlotNum });
      placed.push({
        rowNum: invRowNum,
        slotNum: invSlotNum,
        invoiceNo: inv.invoiceNo || "",
        amount: inv.amount || 0,
        sentDate: formattedSentStr || inv.sentDate || "",
        daysToPay,
        status: inv.status || "",
        ...(hasAssignRech ? { ofWhichRechgd: assignRechVal } : {}),
        ...(assignCmVal !== undefined ? { costMonth: assignCmVal } : {}),
        isNewRow: invWasNewRow,
      });
    }

    if (updateClientName && newClientName) {
      const rowsToUpdate = new Set(matchingRowIndices.length > 0 ? matchingRowIndices : (Array.isArray(jobRowNums) ? jobRowNums : []));
      jobRowNumsSet.forEach(r => rowsToUpdate.add(r));
      if (rowNum) rowsToUpdate.add(rowNum);
      if (targetRowNum) rowsToUpdate.add(targetRowNum);

      for (const r of rowsToUpdate) {
        allWriteData.push({
          range: `Confirmed!A${r}`,
          values: [[sanitizeFormulaInput(newClientName)]]
        });
        if (allRows[r - 1]) allRows[r - 1][0] = newClientName;
      }
    }

    if (updateJobName && newJobName) {
      const rowsToUpdate = new Set(matchingRowIndices.length > 0 ? matchingRowIndices : (Array.isArray(jobRowNums) ? jobRowNums : []));
      jobRowNumsSet.forEach(r => rowsToUpdate.add(r));
      if (rowNum) rowsToUpdate.add(rowNum);
      if (targetRowNum) rowsToUpdate.add(targetRowNum);

      for (const r of rowsToUpdate) {
        allWriteData.push({
          range: `Confirmed!B${r}`,
          values: [[sanitizeFormulaInput(newJobName)]]
        });
        if (allRows[r - 1]) allRows[r - 1][1] = newJobName;
      }
    }

    // Update recharged expenses (Col R) if requested before revenue/placeholder calculations
    const sortedJobRowNums = Array.from(jobRowNumsSet).filter(n => n >= 2).sort((a, b) => a - b);
    const parentRowIndex =
      lastResolvedGroup?.parentRowNum ||
      (isTargetRetainerRow && !createNewRow && rowNum ? rowNum : null) ||
      (sortedJobRowNums.length > 0 ? sortedJobRowNums[0] : (createNewRow ? targetRowNum : rowNum));

    let effectiveRecharged = undefined;
    if (req.body.updateJobRecharged && req.body.newJobRecharged !== undefined) {
      const newRechNum = Math.max(0, Math.round((parseFloat(req.body.newJobRecharged) || 0) * 100) / 100);
      const rechCellVal = newRechNum > 0 ? newRechNum : "";
      allWriteData.push({
        range: `Confirmed!R${parentRowIndex}`,
        values: [[rechCellVal]],
      });
      if (allRows[parentRowIndex - 1]) allRows[parentRowIndex - 1][17] = rechCellVal;
      effectiveRecharged = rechCellVal;
    }

    // Update revenue if user chose to increase job revenue to match total invoiced
    let effectiveRevenue = undefined;
    if (req.body.updateJobRevenue && req.body.newJobRevenue !== undefined) {
      const requestedBillable = parseFloat(req.body.newJobRevenue) || 0;
      const isJobCosting = isJobCostingStyle({ headers: allRows?.[0] || [] });
      const rechargedExp = parseFloat(String(allRows?.[parentRowIndex - 1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const pureFeeRevenue = Math.max(0, Math.round((requestedBillable - rechargedExp) * 100) / 100);
      if (isJobCosting) {
        allWriteData.push(
          { range: `Confirmed!I${parentRowIndex}`, values: [[pureFeeRevenue]] },
          { range: `Confirmed!AG${parentRowIndex}`, values: [[`=if(I${parentRowIndex}=0,"",I${parentRowIndex})`]] }
        );
      } else {
        allWriteData.push({
          range: `Confirmed!AG${parentRowIndex}`,
          values: [[pureFeeRevenue]]
        });
      }
      if (allRows[parentRowIndex - 1]) allRows[parentRowIndex - 1][32] = pureFeeRevenue;
      effectiveRevenue = pureFeeRevenue;
    }

    // Compute slot normalization & placeholder adjustments BEFORE flushing allWriteData so all cell updates happen in a SINGLE batchUpdate!
    const allJobRowsToCheck = sortedJobRowNums.length > 0 ? [...sortedJobRowNums] : [targetRowNum];
    if (createNewRow && !allJobRowsToCheck.includes(targetRowNum)) {
      allJobRowsToCheck.push(targetRowNum);
    }
    const invRowNums = [...new Set(allJobRowsToCheck)].filter(n => n >= 2).sort((a, b) => a - b);
    const invParentRowNum = parentRowIndex || invRowNums[0] || targetRowNum;
    const invGroup = {
      parentRowNum: invParentRowNum,
      lastRowNum: invRowNums[invRowNums.length - 1] || targetRowNum,
      allRowNums: invRowNums,
      parentRow: allRows[invParentRowNum - 1] || [],
      allRows,
    };

    // For Variable Retainers: auto-update monthly revenue (AG) to the sum of real fee invoices
    // on this month row (unless AG holds a custom sheet formula or updateJobRevenue was already set).
    let varRetUpdatedRev = undefined;
    if (isVariableRetainerRow(invGroup.parentRow) && effectiveRevenue === undefined && !req.body.keepJobRevenue) {
      let realFeeTotal = 0;
      let realInvCount = 0;
      for (const rNum of invGroup.allRowNums) {
        const rArr = invGroup.allRows[rNum - 1] || [];
        for (let s = 1; s <= 3; s++) {
          const base = s === 1 ? 41 : s === 2 ? 48 : 55;
          const amt = parseFloat(String(rArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
          const ref = String(rArr[base + 1] || "").trim();
          const rech = parseFloat(String(rArr[base + 5] || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (ref && !isAutoInvoicePlaceholderRef_(ref) && !isPlaceholderInvoice(ref)) {
            realFeeTotal += Math.max(0, amt - rech);
            realInvCount++;
          }
        }
      }
      realFeeTotal = Math.round(realFeeTotal * 100) / 100;
      if (realInvCount > 0) {
        try {
          const fResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!A${invParentRowNum}:AM${invParentRowNum}`,
            valueRenderOption: "FORMULA",
          });
          const fRow = fResp.data?.values?.[0] || [];
          const isJC = isJobCostingStyle({ headers: allRows?.[0] || [] });
          const revColIdx = isJC ? 8 : 32;
          const revFormula = String(fRow[revColIdx] ?? "").trim();
          if (!revFormula.startsWith("=")) {
            if (isJC) {
              allWriteData.push(
                { range: `Confirmed!I${invParentRowNum}`, values: [[realFeeTotal]] },
                { range: `Confirmed!AG${invParentRowNum}`, values: [[`=if(I${invParentRowNum}=0,"",I${invParentRowNum})`]] }
              );
            } else {
              allWriteData.push({ range: `Confirmed!AG${invParentRowNum}`, values: [[realFeeTotal]] });
            }
            if (allRows[invParentRowNum - 1]) allRows[invParentRowNum - 1][32] = realFeeTotal;
            effectiveRevenue = realFeeTotal;
            varRetUpdatedRev = realFeeTotal;
          }
        } catch (fErr) {
          console.warn("Variable retainer AG formula check warning:", fErr.message);
        }
      }
    }

    let placeholderAdjustment = null;
    let normalizedSlots = [];
    let invRelocations = [];
    let mergedWriteData = allWriteData;
    try {
      const normRes = await runAdjustAndNormalizeJobSlots_(
        sheets,
        sheetIdClean,
        "Confirmed",
        invGroup,
        "invoice",
        { jobBudgetOrRevenue: effectiveRevenue, masterSheetId, preloadedTolerances }
      );
      placeholderAdjustment = normRes.placeholderAdjustment;
      normalizedSlots = normRes.normalizedSlots;
      invRelocations = normRes.relocations;
      mergedWriteData = mergeSlotBatchWrites_(allWriteData, normRes.batchData);
      if (invRelocations.length > 0) {
        const rel = invRelocations.find(r => !r.isEmpty && r.fromRow === targetRowNum && r.fromSlot === targetSlotNum);
        if (rel) {
          targetRowNum = rel.toRow;
          targetSlotNum = rel.toSlot;
        }
        for (const pItem of placed) {
          const pRel = invRelocations.find(r => !r.isEmpty && r.fromRow === pItem.rowNum && r.fromSlot === pItem.slotNum);
          if (pRel) {
            pItem.rowNum = pRel.toRow;
            pItem.slotNum = pRel.toSlot;
          }
        }
        for (const ts of touchedSlots) {
          const tRel = invRelocations.find(r => !r.isEmpty && r.fromRow === ts.rowNum && r.fromSlot === ts.slotNum);
          if (tRel) {
            ts.rowNum = tRel.toRow;
            ts.slotNum = tRel.toSlot;
          }
        }
      }
    } catch (pErr) {
      console.warn("handleAssignInvoiceToJob placeholder/normalization adjustment failed (non-fatal):", pErr.message);
    }

    if (mergedWriteData.length > 0) {
      const uniqueSlots = new Map();
      for (const ts of touchedSlots) {
        uniqueSlots.set(`${ts.rowNum}_${ts.slotNum}`, ts);
      }
      if (uniqueSlots.size === 0 && targetRowNum && targetSlotNum) {
        uniqueSlots.set(`${targetRowNum}_${targetSlotNum}`, { rowNum: targetRowNum, slotNum: targetSlotNum });
      }
      await Promise.all(
        Array.from(uniqueSlots.values()).map((ts) =>
          resetInvoiceSlotFormatting_(sheets, sheetIdClean, "Confirmed", ts.rowNum, ts.slotNum)
        )
      );
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: mergedWriteData,
        },
      });
    }

    try {
      await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["invoices", "jobs", "retainers", "cash"]);
    } catch (_) { }

    const endClient = effectiveClientName || jobClient || "";
    const jobIdentifier = (endClient && jobName) ? `"${endClient} - ${jobName}"` : `"${jobName || endClient || "Job"}"`;
    const placedInvoiceNos = invoiceList.map(i => i?.invoiceNo).filter(Boolean);
    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    if (placedInvoiceNos.length > 0) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        invoiceNos: placedInvoiceNos,
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const bgInvoiceTasks = (async () => {
      if (mergedWriteData.length > 0 && invRelocations.length > 0) {
        await applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, "Confirmed", invGroup, "invoice", invRelocations);
      }
      try {
        const totalPlacedAmt = invoiceList.reduce((s, i) => s + (parseFloat(i?.amount) || 0), 0);
        const logSummary = invoiceList.length === 1
          ? `Placed invoice #${primaryInvoice.invoiceNo} (£${primaryInvoice.amount || 0}) into ${jobIdentifier} (Row ${targetRowNum}, Slot ${targetSlotNum})`
          : `Placed ${invoiceList.length} invoices (${placedInvoiceNos.map(n => `#${n}`).join(", ")}, total £${totalPlacedAmt.toFixed(2)}) into ${jobIdentifier}`;
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: invoiceList.length > 1
            ? "Multiple Invoices Placed"
            : (createNewRow ? "Invoice Placed (New Row)" : "Invoice Placed"),
          summary: logSummary,
          details: {
            invoiceNumber: primaryInvoice.invoiceNo,
            invoiceNumbers: placedInvoiceNos,
            amount: invoiceList.length === 1 ? primaryInvoice.amount : totalPlacedAmt,
            jobName,
            endClient,
            clientName: tenantClient,
            slot: targetSlotNum,
            row: targetRowNum,
            isNewRow: !!createNewRow,
            placedCount: placed.length,
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgInvoiceTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      newRowNum: createNewRow ? (firstNewRowNum ?? targetRowNum) : firstNewRowNum,
      targetRowNum,
      rowShifted: targetRowNum !== rowNum,
      placed,
      placeholderAdjustment,
      normalizedSlots,
      updatedRevenue: (req.body.updateJobRevenue || varRetUpdatedRev !== undefined) ? effectiveRevenue : undefined,
      updatedRechargedExpenses: req.body.updateJobRecharged ? effectiveRecharged : undefined
    });
  } catch (err) {
    console.error("❌ assign_invoice_to_job error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleMoveInvoiceToJob(req, res, sheets) {
  let {
    clientSheetId, masterSheetId, tabName,
    sourceRowNum, sourceSlotNum, sourceJobClient, sourceJobName, invoiceRef,
    targetJobClient, targetJobName, targetRowNum, targetSlotNum, createNewRow, targetJobLastRow,
    updateTargetRevenue, newTargetRevenue,
    invoice,
    sourceJobUuid, sourceInvoiceUuid, targetJobUuid, targetInvoiceUuid
  } = req.body;

  if (!clientSheetId || !invoice) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or invoice" });
  }
  if (!sourceInvoiceUuid && (!sourceRowNum || !sourceSlotNum)) {
    return res.status(400).json({ success: false, error: "Missing sourceRowNum or sourceSlotNum" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    let targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }

    if (sourceInvoiceUuid) {
      const sAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_invoice",
        itemUuid: sourceInvoiceUuid,
        expectedTabName: targetTab,
        fallbackRowNum: sourceRowNum,
        fallbackSlotNum: sourceSlotNum,
      });
      if (sAnchor?.resolved) {
        if (sAnchor.rowNum) sourceRowNum = sAnchor.rowNum;
        if (sAnchor.slotNum) sourceSlotNum = sAnchor.slotNum;
        if (sAnchor.jobUuid && !sourceJobUuid) sourceJobUuid = sAnchor.jobUuid;
        if (sAnchor.tabName && !tabName) targetTab = sAnchor.tabName;
      }
    } else if (sourceJobUuid && sourceRowNum) {
      const sjAnchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid: sourceJobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: sourceRowNum,
      });
      if (sjAnchor?.resolved && sjAnchor.parentRowNum && !sourceRowNum) {
        sourceRowNum = sjAnchor.parentRowNum;
      }
    }
    if (!sourceRowNum || !sourceSlotNum) {
      return res.status(400).json({ success: false, error: "Missing sourceRowNum or sourceSlotNum" });
    }

    if (targetInvoiceUuid) {
      const tSlotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_invoice",
        itemUuid: targetInvoiceUuid,
        expectedTabName: targetTab,
        fallbackRowNum: targetRowNum,
        fallbackSlotNum: targetSlotNum,
      });
      if (tSlotAnchor?.resolved) {
        if (tSlotAnchor.rowNum) targetRowNum = tSlotAnchor.rowNum;
        if (tSlotAnchor.slotNum) targetSlotNum = tSlotAnchor.slotNum;
        if (tSlotAnchor.jobUuid && !targetJobUuid) targetJobUuid = tSlotAnchor.jobUuid;
      }
    }
    if (targetJobUuid) {
      const tAnchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid: targetJobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: targetRowNum,
      });
      if (tAnchor?.resolved) {
        if (!targetRowNum && tAnchor.parentRowNum) targetRowNum = tAnchor.parentRowNum;
        targetJobLastRow = tAnchor.lastRowNum || targetJobLastRow || targetRowNum;
        if (!targetSlotNum) targetSlotNum = 1;
      }
    }

    const isConfTab = targetTab === "Confirmed";
    const slotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    };

    const sSlotCols = slotCols[sourceSlotNum];
    if (!sSlotCols) return res.status(400).json({ success: false, error: "Invalid sourceSlotNum" });

    const directMoveRes = await moveInvoiceToJobDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      masterSheetId: masterSheetId || "",
      tabName: targetTab,
      sourceRowNum,
      sourceSlotNum,
      sourceJobClient,
      sourceJobName,
      targetJobClient,
      targetJobName,
      targetRowNum,
      targetSlotNum,
      createNewRow: Boolean(createNewRow),
      updateTargetRevenue: Boolean(updateTargetRevenue),
      newTargetRevenue,
      invoice,
      sourceJobUuid: sourceJobUuid || null,
      sourceInvoiceUuid: sourceInvoiceUuid || null,
      targetJobUuid: targetJobUuid || null,
      targetInvoiceUuid: targetInvoiceUuid || null,
    });
    if (directMoveRes?.handled) {
      const invAmt = parseFloat(invoice.amount) || 0;
      const invRef = formatInvoiceRefForSheet(invoice.invoiceNo || invoice.ref || "");
      const bgMoveLog = (async () => {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId || directMoveRes.masterSheetId, ["invoices", "jobs", "retainers", "cash"]).catch(() => { });
        const tenantClient = directMoveRes.clientName || req.body.clientName || "";
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Invoice Moved",
          summary: `Moved invoice #${invRef} (£${invAmt}) from "${sourceJobName || directMoveRes.sourceJobName || ""}" to "${targetJobName || directMoveRes.targetJobName || ""}"`,
          details: {
            invoiceNumber: invRef,
            amount: invAmt,
            sourceJobName: sourceJobName || directMoveRes.sourceJobName || "",
            targetJobName: targetJobName || directMoveRes.targetJobName || "",
            sourceRowNum,
            targetRowNum: directMoveRes.targetRowNum,
            targetSlotNum: directMoveRes.targetSlotNum,
            clientName: tenantClient,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgMoveLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        targetRowNum: directMoveRes.targetRowNum,
        targetSlotNum: directMoveRes.targetSlotNum,
        isNewRow: directMoveRes.isNewRow,
        restoredSourceSlot: directMoveRes.restoredSourceSlot,
        sourcePlaceholderAdjustment: directMoveRes.sourcePlaceholderAdjustment,
        targetPlaceholderAdjustment: directMoveRes.targetPlaceholderAdjustment,
        sourceNormalizedSlots: directMoveRes.sourceNormalizedSlots,
        targetNormalizedSlots: directMoveRes.targetNormalizedSlots,
        updatedTargetRevenue: directMoveRes.updatedTargetRevenue,
      });
    }

    let actualTargetRowNum = targetRowNum;
    let actualTargetSlotNum = targetSlotNum;

    const [sourceGroup, rawTargetGroup, preloadedTolerances] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [sourceRowNum]).catch(() => null),
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [targetRowNum || targetJobLastRow].filter(Boolean)).catch(() => null),
      masterSheetId
        ? getToleranceValues(sheets, masterSheetId).catch(() => null)
        : Promise.resolve(null),
    ]);
    let targetGroup = rawTargetGroup;
    const isSameJobMove = Boolean(
      sourceGroup?.parentRowNum &&
      targetGroup?.parentRowNum &&
      sourceGroup.parentRowNum === targetGroup.parentRowNum
    );
    if (isSameJobMove) {
      targetGroup = sourceGroup;
    }

    let deferredChildRowWrites = [];
    if (createNewRow) {
      const childResult = await insertChildJobRow_(
        sheets,
        sheetIdClean,
        targetJobLastRow || targetRowNum,
        targetJobClient,
        targetJobName,
        { deferValueWrites: true, tabName: targetTab }
      );
      const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
      if (childResult?.valueUpdates) deferredChildRowWrites = childResult.valueUpdates;
      actualTargetRowNum = newRowNum;
      actualTargetSlotNum = 1;
      if (targetGroup) {
        if (!targetGroup.allRowNums.includes(newRowNum)) targetGroup.allRowNums.push(newRowNum);
        targetGroup.allRowNums.sort((a, b) => a - b);
        targetGroup.lastRowNum = Math.max(targetGroup.lastRowNum, newRowNum);
        if (Array.isArray(targetGroup.allRows)) {
          targetGroup.allRows.splice(newRowNum - 1, 0, [targetJobClient || "", targetJobName || ""]);
        }
      }
    }

    const tSlotCols = slotCols[actualTargetSlotNum];
    if (!tSlotCols) return res.status(400).json({ success: false, error: "Invalid targetSlotNum" });

    const daysToPay = parseInt(invoice.daysToPay, 10) || 30;
    const invAmt = parseFloat(invoice.amount) || 0;
    const invRef = formatInvoiceRefForSheet(invoice.invoiceNo || invoice.ref || "");
    const invStatus = sanitizeFormulaInput(invoice.status ? canonicalizeInvoiceStatus(invoice.status) : "Sent");
    const formattedSentDate = invoice.sentDate ? (toSheetDateFormat(invoice.sentDate) || invoice.sentDate) : "";

    const sBaseCol = sourceSlotNum === 1 ? 41 : sourceSlotNum === 2 ? 48 : 55;
    const srcRowBefore = sourceGroup?.allRows?.[sourceRowNum - 1] || [];
    const rawMovedRech = isConfTab
      ? (invoice.ofWhichRechgd !== undefined ? invoice.ofWhichRechgd : srcRowBefore[sBaseCol + 5])
      : "";
    const movedRechNum = isConfTab
      ? Math.round((parseFloat(String(rawMovedRech || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
      : 0;
    const movedRechVal = movedRechNum > 0 ? movedRechNum : "";
    const movedCostMonth = (isConfTab && movedRechNum > 0)
      ? sanitizeFormulaInput(String(invoice.costMonth !== undefined ? invoice.costMonth : (srcRowBefore[sBaseCol + 6] ?? "")).trim())
      : "";

    let effectiveTargetRevenue = undefined;
    const sourceSlotWrite = {
      range: isConfTab
        ? `${targetTab}!${sSlotCols.a}${sourceRowNum}:${sSlotCols.cm}${sourceRowNum}`
        : `${targetTab}!${sSlotCols.a}${sourceRowNum}:${sSlotCols.st}${sourceRowNum}`,
      values: [isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""]],
    };
    const allWriteData = [
      ...deferredChildRowWrites,
      // Clear source slot (or restore retainer placeholder if Slot 1 on emptied retainer child row)
      sourceSlotWrite,
      // Write target slot
      {
        range: isConfTab
          ? `${targetTab}!${tSlotCols.a}${actualTargetRowNum}:${tSlotCols.cm}${actualTargetRowNum}`
          : `${targetTab}!${tSlotCols.a}${actualTargetRowNum}:${tSlotCols.st}${actualTargetRowNum}`,
        values: [isConfTab
          ? [invAmt, invRef, formattedSentDate, daysToPay, invStatus, movedRechVal, movedCostMonth]
          : [invAmt, invRef, formattedSentDate, daysToPay, invStatus]],
      },
    ];

    if (updateTargetRevenue && newTargetRevenue !== undefined) {
      const requestedTargetBillable = parseFloat(newTargetRevenue) || 0;
      const revTargetRow = targetGroup?.parentRowNum || actualTargetRowNum;
      const isJobCosting = isJobCostingStyle({ headers: targetGroup?.allRows?.[0] || [] });
      const rechargedExp = isConfTab
        ? (parseFloat(String(targetGroup?.allRows?.[revTargetRow - 1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0)
        : 0;
      const pureFeeRevenue = Math.max(0, Math.round((requestedTargetBillable - rechargedExp) * 100) / 100);
      if (isJobCosting) {
        allWriteData.push(
          { range: `${targetTab}!I${revTargetRow}`, values: [[pureFeeRevenue]] },
          { range: `${targetTab}!AG${revTargetRow}`, values: [[isConfTab ? `=if(I${revTargetRow}=0,"",I${revTargetRow})` : `=I${revTargetRow}`]] }
        );
      } else {
        allWriteData.push({
          range: `${targetTab}!AG${revTargetRow}`,
          values: [[pureFeeRevenue]],
        });
      }
      effectiveTargetRevenue = pureFeeRevenue;
    }

    const sourceRowSnapshot = sourceGroup?.allRows?.[sourceRowNum - 1]
      ? [...sourceGroup.allRows[sourceRowNum - 1]]
      : null;

    // Update preloaded groups in-place so adjustJobInvoicePlaceholders_ computes in-memory and any structural
    // child-row insertions inside adjustJobInvoicePlaceholders_ run BEFORE values.batchUpdate!
    if (sourceGroup?.allRows?.[sourceRowNum - 1]) {
      const clearLen = isConfTab ? 7 : 5;
      for (let k = 0; k < clearLen; k++) sourceGroup.allRows[sourceRowNum - 1][sBaseCol + k] = "";
    }

    let restoredSourceSlot = null;
    if (
      targetTab === "Confirmed" &&
      sourceGroup?.allRows?.[sourceRowNum - 1] &&
      !(targetGroup?.parentRowNum && sourceGroup?.parentRowNum && targetGroup.parentRowNum === sourceGroup.parentRowNum && Number(actualTargetRowNum) === Number(sourceRowNum))
    ) {
      const srcParentRow = sourceGroup.parentRow || sourceGroup.allRows[sourceGroup.parentRowNum - 1] || [];
      const isSourceRetainer = String(srcParentRow[35] ?? "").trim().toLowerCase().includes("retainer");
      const srcRowAfterClear = sourceGroup.allRows[sourceRowNum - 1];
      const srcStillHasInvoice = [41, 48, 55].some((col) => {
        const a = parseFloat(String(srcRowAfterClear[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const rf = String(srcRowAfterClear[col + 1] ?? "").trim();
        const snt = String(srcRowAfterClear[col + 2] ?? "").trim();
        const st = String(srcRowAfterClear[col + 4] ?? "").trim();
        return a > 0 || rf !== "" || snt !== "" || st !== "";
      });
      if (isSourceRetainer && sourceGroup.parentRowNum && Number(sourceRowNum) !== Number(sourceGroup.parentRowNum) && !srcStillHasInvoice) {
        let srcTolerances = preloadedTolerances;
        if (!srcTolerances) {
          const resolvedSrcMaster = masterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean).catch(() => ""));
          if (resolvedSrcMaster) {
            srcTolerances = await getToleranceValues(sheets, resolvedSrcMaster).catch(() => null);
          }
        }
        const srcChildRows = (sourceGroup.allRowNums || [])
          .filter((rNum) => rNum !== sourceGroup.parentRowNum)
          .map((rNum) => ({ rowNum: rNum, row: sourceGroup.allRows[rNum - 1] || [] }));
        const restored = buildRetainerChildPlaceholderSlot({
          parentRow: srcParentRow,
          childRows: srcChildRows,
          targetRowNum: Number(sourceRowNum),
          deletedRowSnapshot: sourceRowSnapshot,
          tolerance: srcTolerances,
        });
        if (restored) {
          restoredSourceSlot = { rowNum: Number(sourceRowNum), ...restored.slot };
          if (Number(sourceSlotNum) === 1) {
            sourceSlotWrite.values = [[...restored.values, "", ""]];
          } else {
            allWriteData.push({
              range: `${targetTab}!AP${sourceRowNum}:AT${sourceRowNum}`,
              values: [restored.values],
            });
          }
          for (let k = 0; k < 5; k++) {
            sourceGroup.allRows[sourceRowNum - 1][41 + k] = restored.values[k];
          }
        }
      }
    }
    if (targetGroup?.allRows) {
      if (!targetGroup.allRows[actualTargetRowNum - 1]) targetGroup.allRows[actualTargetRowNum - 1] = [];
      const tBaseCol = actualTargetSlotNum === 1 ? 41 : actualTargetSlotNum === 2 ? 48 : 55;
      const tVals = isConfTab
        ? [invAmt, invRef, formattedSentDate, daysToPay, invStatus, movedRechVal, movedCostMonth]
        : [invAmt, invRef, formattedSentDate, daysToPay, invStatus];
      for (let k = 0; k < tVals.length; k++) targetGroup.allRows[actualTargetRowNum - 1][tBaseCol + k] = tVals[k];
      if (effectiveTargetRevenue !== undefined && targetGroup.allRows[targetGroup.parentRowNum - 1]) {
        targetGroup.allRows[targetGroup.parentRowNum - 1][32] = effectiveTargetRevenue;
      }
    }

    let sourcePlaceholderAdjustment = null;
    let targetPlaceholderAdjustment = null;
    let sourceNormalizedSlots = [];
    let targetNormalizedSlots = [];
    let sourceRelocations = [];
    let targetRelocations = [];
    let mergedMoveWrites = allWriteData;

    if (isSameJobMove && sourceGroup) {
      const sameNorm = await runAdjustAndNormalizeJobSlots_(
        sheets,
        sheetIdClean,
        targetTab,
        sourceGroup,
        "invoice",
        { jobBudgetOrRevenue: effectiveTargetRevenue, masterSheetId, preloadedTolerances }
      ).catch(err => {
        console.warn("Same-job move slot normalization failed:", err.message);
        return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
      });
      sourcePlaceholderAdjustment = sameNorm.placeholderAdjustment;
      targetPlaceholderAdjustment = sameNorm.placeholderAdjustment;
      sourceNormalizedSlots = sameNorm.normalizedSlots;
      targetNormalizedSlots = sameNorm.normalizedSlots;
      sourceRelocations = sameNorm.relocations;
      mergedMoveWrites = mergeSlotBatchWrites_(allWriteData, sameNorm.batchData);
    } else {
      const [srcNorm, tgtNorm] = await Promise.all([
        sourceGroup
          ? runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, sourceGroup, "invoice", { preloadedTolerances })
            .catch(sErr => {
              console.warn("Source job placeholder/normalization check failed:", sErr.message);
              return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
            })
          : Promise.resolve({ placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] }),
        targetGroup
          ? runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, targetGroup, "invoice", { jobBudgetOrRevenue: effectiveTargetRevenue, masterSheetId, preloadedTolerances })
            .catch(tErr => {
              console.warn("Target job placeholder/normalization check failed:", tErr.message);
              return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
            })
          : Promise.resolve({ placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] }),
      ]);
      sourcePlaceholderAdjustment = srcNorm.placeholderAdjustment;
      targetPlaceholderAdjustment = tgtNorm.placeholderAdjustment;
      sourceNormalizedSlots = srcNorm.normalizedSlots;
      targetNormalizedSlots = tgtNorm.normalizedSlots;
      sourceRelocations = srcNorm.relocations;
      targetRelocations = tgtNorm.relocations;
      mergedMoveWrites = mergeSlotBatchWrites_(allWriteData, srcNorm.batchData, tgtNorm.batchData);
    }

    await Promise.all([
      resetInvoiceSlotFormatting_(sheets, sheetIdClean, targetTab, sourceRowNum, sourceSlotNum),
      resetInvoiceSlotFormatting_(sheets, sheetIdClean, targetTab, actualTargetRowNum, actualTargetSlotNum),
    ]);

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: mergedMoveWrites,
        },
      })
    );

    const bgTasks = (async () => {
      if ((sourceGroup && sourceRelocations.length > 0) || (!isSameJobMove && targetGroup && targetRelocations.length > 0)) {
        await Promise.all([
          sourceGroup && sourceRelocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, sourceGroup, "invoice", sourceRelocations)
            : Promise.resolve(),
          !isSameJobMove && targetGroup && targetRelocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, targetGroup, "invoice", targetRelocations)
            : Promise.resolve(),
        ]);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["invoices", "jobs", "retainers", "cash"]);
      } catch (_) { }
      try {
        let tenantClient = req.body.clientName || "";
        if (!tenantClient) {
          tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
        }

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Invoice Moved",
          summary: `Moved invoice #${invRef} (£${invAmt}) from "${sourceJobName}" to "${targetJobName}"`,
          details: {
            invoiceNumber: invRef,
            amount: invAmt,
            sourceJobName,
            targetJobName,
            sourceRowNum,
            targetRowNum: actualTargetRowNum,
            targetSlotNum: actualTargetSlotNum,
            clientName: tenantClient
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      targetRowNum: actualTargetRowNum,
      targetSlotNum: actualTargetSlotNum,
      isNewRow: !!createNewRow,
      restoredSourceSlot,
      sourcePlaceholderAdjustment,
      targetPlaceholderAdjustment,
      sourceNormalizedSlots,
      targetNormalizedSlots,
      updatedTargetRevenue: updateTargetRevenue ? effectiveTargetRevenue : undefined
    });
  } catch (err) {
    console.error("❌ handleMoveInvoiceToJob error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleVerifyInvoiceSlot(req, res, sheets) {
  const { clientSheetId, rowNum, slotNum, invoiceRef, tabName } = req.body;
  if (!clientSheetId || !invoiceRef) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or invoiceRef" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directVerifyInv = await verifyInvoiceSlotDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body?.clientName || "",
      rowNum,
      jobUuid: req.body?.jobUuid || null,
      invoiceUuid: req.body?.invoiceUuid || null,
      invoiceRef,
      tabName: tabName || "Confirmed",
    }).catch(() => ({ handled: false }));
    if (directVerifyInv?.handled && directVerifyInv.payload) {
      return res.status(200).json(directVerifyInv.payload);
    }

    const targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }
    const cleanTargetRef = String(invoiceRef).trim().toLowerCase();
    const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;

    const isConfTab = targetTab === "Confirmed";
    const extractSlotMatchFromRow = (rowVals, liveRowNum) => {
      if (!rowVals) return null;
      const slots = [
        { slotNum: 1, base: 41, ref: String(rowVals[42] || "").trim(), amt: rowVals[41], sent: rowVals[43], status: rowVals[45] },
        { slotNum: 2, base: 48, ref: String(rowVals[49] || "").trim(), amt: rowVals[48], sent: rowVals[50], status: rowVals[52] },
        { slotNum: 3, base: 55, ref: String(rowVals[56] || "").trim(), amt: rowVals[55], sent: rowVals[57], status: rowVals[59] },
      ];
      const match = slots.find(s => s.ref.toLowerCase() === cleanTargetRef);
      if (!match) return null;
      return {
        success: true,
        found: true,
        liveRowNum,
        liveSlotNum: match.slotNum,
        liveClient: String(rowVals[0] || "").trim(),
        liveJobName: String(rowVals[1] || "").trim(),
        liveProjectCode: String(rowVals[2] || "").trim(),
        liveAmount: match.amt || "",
        liveSentDate: match.sent || "",
        liveStatus: canonicalizeInvoiceStatus(match.status) || "",
        liveOfWhichRechgd: isConfTab ? (rowVals[match.base + 5] || "") : "",
        liveCostMonth: isConfTab ? String(rowVals[match.base + 6] || "").trim() : "",
        rowShifted: parsedRowNum ? liveRowNum !== parsedRowNum : false
      };
    };

    // 1. If rowNum provided as hint, check a local window (+/- 35 rows) first to avoid downloading 5,000 rows
    const invEndLetter = isConfTab ? "BJ" : "BH";
    if (parsedRowNum && parsedRowNum > 0) {
      const winStart = Math.max(2, parsedRowNum - 35);
      const winEnd = parsedRowNum + 35;
      try {
        const checkResp = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A${winStart}:${invEndLetter}${winEnd}`,
          valueRenderOption: "FORMATTED_VALUE"
        });
        const winRows = checkResp.data.values || [];
        // Check exact rowNum first
        const exactOffset = parsedRowNum - winStart;
        if (exactOffset >= 0 && exactOffset < winRows.length) {
          const exactHit = extractSlotMatchFromRow(winRows[exactOffset], parsedRowNum);
          if (exactHit) return res.status(200).json(exactHit);
        }
        // Check neighboring rows in the local window
        for (let i = 0; i < winRows.length; i++) {
          if (i === exactOffset) continue;
          const neighborHit = extractSlotMatchFromRow(winRows[i], winStart + i);
          if (neighborHit) return res.status(200).json(neighborHit);
        }
      } catch (rowErr) {
        console.warn(`handleVerifyInvoiceSlot window check failed around row ${parsedRowNum}:`, rowErr.message);
      }
    }

    // 2. Fallback: scan the tab if not found in the local window
    const scanResp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: `${targetTab}!A1:${invEndLetter}5000`,
      valueRenderOption: "FORMATTED_VALUE"
    });
    const allRows = scanResp.data.values || [];

    for (let r = 0; r < allRows.length; r++) {
      const hit = extractSlotMatchFromRow(allRows[r], r + 1);
      if (hit) return res.status(200).json(hit);
    }

    // 3. Not found anywhere on the tab
    return res.status(200).json({
      success: true,
      found: false,
      message: `Invoice reference "${invoiceRef}" was not found on ${targetTab}.`
    });
  } catch (err) {
    console.error("❌ handleVerifyInvoiceSlot error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleVerifyExpenseInPulse(req, res, sheets) {
  const { clientSheetId, expRef, rowNum, endClientName, jobName } = req.body;
  if (!clientSheetId || !expRef) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or expRef" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directVerifyExp = await verifyExpenseInPulseDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body?.clientName || "",
      expRef,
      rowNum,
      endClientName,
      jobName,
    }).catch(() => ({ handled: false }));
    if (directVerifyExp?.handled && directVerifyExp.payload) {
      return res.status(200).json(directVerifyExp.payload);
    }

    const cleanTargetRef = String(expRef).trim().toLowerCase();
    const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;
    const expectOutgoingsOnly = String(endClientName || "").trim().toLowerCase() === "outgoings" && !parsedRowNum;

    const extractConfirmedExpenseMatch = (rowsArr, idxOffset, liveRowNum, rowVals) => {
      if (!rowVals) return null;
      const slots = [
        { slotNum: 1, desc: rowVals[75], amt: rowVals[76], dt: rowVals[78], st: rowVals[80], ref: String(rowVals[81] || "").trim() },
        { slotNum: 2, desc: rowVals[82], amt: rowVals[83], dt: rowVals[85], st: rowVals[87], ref: String(rowVals[88] || "").trim() },
        { slotNum: 3, desc: rowVals[89], amt: rowVals[90], dt: rowVals[92], st: rowVals[94], ref: String(rowVals[95] || "").trim() },
      ];
      const match = slots.find(s => s.ref.toLowerCase() === cleanTargetRef);
      if (!match) return null;

      let liveClient = String(rowVals[0] || "").trim();
      let liveJob = String(rowVals[1] || "").trim();
      let liveCode = String(rowVals[2] || "").trim();
      if (!liveClient && !liveJob && Array.isArray(rowsArr)) {
        for (let back = idxOffset - 1; back >= 0; back--) {
          const prev = rowsArr[back] || [];
          const pc = String(prev[0] || "").trim();
          const pj = String(prev[1] || "").trim();
          if (pc || pj) {
            liveClient = pc;
            liveJob = pj;
            if (!liveCode) liveCode = String(prev[2] || "").trim();
            break;
          }
          if (!prev.some(c => String(c || "").trim() !== "")) break;
        }
      }

      return {
        success: true,
        found: true,
        locationType: "confirmed",
        liveRowNum,
        liveSlotNum: match.slotNum,
        liveClient: liveClient || String(endClientName || "").trim(),
        liveJobName: liveJob || String(jobName || "").trim(),
        liveProjectCode: liveCode,
        liveDescription: String(match.desc || "").trim(),
        liveAmount: match.amt || "",
        liveDate: String(match.dt || "").trim(),
        liveStatus: String(match.st || "").trim(),
        rowShifted: parsedRowNum ? liveRowNum !== parsedRowNum : false,
      };
    };

    // Step A: Scan Confirmed direct-cost slots (window first, then full tab)
    if (!expectOutgoingsOnly) {
      if (parsedRowNum && parsedRowNum > 0) {
        const winStart = Math.max(2, parsedRowNum - 35);
        const winEnd = parsedRowNum + 35;
        try {
          const winResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!A${winStart}:CR${winEnd}`,
            valueRenderOption: "FORMATTED_VALUE",
          });
          const winRows = winResp.data.values || [];
          const exactOffset = parsedRowNum - winStart;
          if (exactOffset >= 0 && exactOffset < winRows.length) {
            const exactHit = extractConfirmedExpenseMatch(winRows, exactOffset, parsedRowNum, winRows[exactOffset]);
            if (exactHit) return res.status(200).json(exactHit);
          }
          for (let i = 0; i < winRows.length; i++) {
            if (i === exactOffset) continue;
            const neighborHit = extractConfirmedExpenseMatch(winRows, i, winStart + i, winRows[i]);
            if (neighborHit) return res.status(200).json(neighborHit);
          }
        } catch (rowErr) {
          console.warn(`handleVerifyExpenseInPulse Confirmed window check skipped around row ${parsedRowNum}:`, rowErr.message);
        }
      }

      const confResp = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "FORMATTED_VALUE",
      });
      const confRows = confResp.data.values || [];
      for (let r = 1; r < confRows.length; r++) {
        const hit = extractConfirmedExpenseMatch(confRows, r, r + 1, confRows[r]);
        if (hit) return res.status(200).json(hit);
      }
    }

    // Step B: Scan Outgoings cell notes (rows 13..111 and 124..229 to exclude salary rows)
    const ogResp = await withRetry(() =>
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        ranges: ["Outgoings!A1:AV1", "Outgoings!A13:AV111", "Outgoings!A124:AV229"],
        includeGridData: true,
        fields: "sheets.data.rowData.values(formattedValue,note,effectiveValue)",
      })
    );
    const sheetGrids = ogResp.data?.sheets?.[0]?.data || [];
    const headerCells = sheetGrids[0]?.rowData?.[0]?.values || [];
    const months = parseOutgoingsMonthHeaders_(headerCells);
    const monthByColIndex = new Map(months.map(m => [m.colIndex, m]));

    const rowSections = [
      { startRow: 13, rows: sheetGrids[1]?.rowData || [] },
      { startRow: 124, rows: sheetGrids[2]?.rowData || [] },
    ];

    for (const section of rowSections) {
      for (let r = 0; r < section.rows.length; r++) {
        const sheetRow = section.startRow + r;
        const rowCells = section.rows[r]?.values || [];
        const categoryName = String(rowCells[0]?.formattedValue || rowCells[1]?.formattedValue || jobName || "").trim();
        for (let colIdx = 6; colIdx < rowCells.length; colIdx++) {
          const note = rowCells[colIdx]?.note || "";
          if (!note || !note.includes("{App ID:")) continue;
          const parts = parseOutgoingsNoteParts_(note);
          const matchedBlock = parts.blocks.find(b => String(b.appId || "").trim().toLowerCase() === cleanTargetRef);
          if (matchedBlock) {
            const remainingBlocks = parts.blocks.filter(b => String(b.appId || "").trim().toLowerCase() !== cleanTargetRef);
            const colLetter = colIndexToLetter(colIdx + 1);
            const monthInfo = monthByColIndex.get(colIdx);
            return res.status(200).json({
              success: true,
              found: true,
              locationType: "outgoings",
              sheetRow,
              colLetter,
              categoryName: categoryName || String(jobName || "Overheads").trim(),
              monthLabel: monthInfo?.label || colLetter,
              topNote: parts.topNote || "",
              remainingBlocks,
              removedBlock: matchedBlock,
            });
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      found: false,
      message: `Expense reference "${expRef}" was not found in Pulse.`,
    });
  } catch (err) {
    console.error("❌ handleVerifyExpenseInPulse error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleUpdateInvoiceSlot(req, res, sheets) {
  let { clientSheetId, masterSheetId, rowNum, slotNum, invoice, deleteSlot, jobClient, jobName, tabName, createNewRow, updateClientName, newClientName, jobUuid, invoiceUuid } = req.body;
  const cleanNewClientName = String(newClientName || "").trim();
  const childRowClientName = (updateClientName && cleanNewClientName) ? cleanNewClientName : (jobClient || "");
  if (!clientSheetId || (!invoiceUuid && !jobUuid && (!rowNum || (!slotNum && !createNewRow)))) return res.status(400).json({ success: false, error: "Missing clientSheetId, rowNum, or slotNum" });
  if (!deleteSlot && !invoice) return res.status(400).json({ success: false, error: "Missing invoice (or set deleteSlot: true)" });
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    let targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }

    let resolvedAnchorRowNums = null;
    if (invoiceUuid) {
      const slotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_invoice",
        itemUuid: invoiceUuid,
        expectedTabName: targetTab,
        fallbackRowNum: rowNum,
        fallbackSlotNum: slotNum,
      });
      if (slotAnchor?.resolved) {
        if (slotAnchor.rowNum) rowNum = slotAnchor.rowNum;
        if (slotAnchor.slotNum) slotNum = slotAnchor.slotNum;
        if (slotAnchor.jobUuid && !jobUuid) jobUuid = slotAnchor.jobUuid;
        if (slotAnchor.tabName) targetTab = slotAnchor.tabName;
      }
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: rowNum,
      });
      if (anchor?.resolved) {
        if (createNewRow) {
          rowNum = anchor.lastRowNum || rowNum || anchor.parentRowNum;
        } else if (!rowNum && anchor.parentRowNum) {
          rowNum = anchor.parentRowNum;
        }
        if (Array.isArray(anchor.rowNums) && anchor.rowNums.length > 0) {
          resolvedAnchorRowNums = anchor.rowNums;
        }
        if (anchor.tabName && !tabName) targetTab = anchor.tabName;
      }
    }

    let actualRowNum = parseInt(rowNum, 10);
    if (isNaN(actualRowNum) || actualRowNum < 2) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }
    let actualSlotNum = parseInt(slotNum, 10);

    const directInvRes = await updateInvoiceSlotDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      targetTab,
      rowNum: actualRowNum,
      slotNum: actualSlotNum,
      jobUuid: jobUuid || null,
      invoiceUuid: invoiceUuid || null,
      invoice,
      deleteSlot: Boolean(deleteSlot),
      createNewRow: Boolean(createNewRow),
      updateJobRevenue: Boolean(req.body.updateJobRevenue),
      newJobRevenue: req.body.newJobRevenue,
      keepJobRevenue: Boolean(req.body.keepJobRevenue),
      unlinkExternalRevenue: Boolean(req.body.unlinkExternalRevenue),
      updateJobRecharged: Boolean(req.body.updateJobRecharged),
      newJobRecharged: req.body.newJobRecharged,
      updateClientName: Boolean(req.body.updateClientName),
      newClientName: req.body.newClientName || "",
      invoiceRef: req.body.invoiceRef || "",
      jobClient: jobClient || req.body.endClientName || "",
      jobName: jobName || "",
      fromTriage: Boolean(req.body.fromTriage),
      masterSheetId: masterSheetId || "",
    });
    if (directInvRes?.handled) {
      if (directInvRes.alreadyDeleted) {
        return res.status(200).json({
          success: true,
          alreadyDeleted: true,
          message: directInvRes.message || "Invoice reference was not found on the Confirmed tab. It appears to have already been removed.",
        });
      }
      await invalidatePmaClientCache(
        sheetIdClean,
        masterSheetId || directInvRes.masterSheetId,
        ["jobs", "invoices", "retainers", "cash"]
      ).catch(() => { });
      const tenantClient = directInvRes.clientName || req.body.clientName || "";
      if (deleteSlot && targetTab === "Confirmed" && directInvRes.deletedSlotRef && !isPlaceholderInvoice(directInvRes.deletedSlotRef)) {
        await reopenUnassignedInvoiceAlertsInMemory(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          clientSheetId: sheetIdClean,
          invoiceNos: [directInvRes.deletedSlotRef],
        }).catch(() => { });
      }
      if (!deleteSlot && targetTab === "Confirmed" && invoice?.invoiceNo && !isPlaceholderInvoice(invoice.invoiceNo, invoice.status)) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          invoiceNos: [invoice.invoiceNo],
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }
      const bgInvLog = (async () => {
        const endClient = req.body.endClientName || directInvRes.endClient || "";
        const job = req.body.jobName || directInvRes.jobName || "";
        const jobIdentifier = (endClient && job) ? `"${endClient} - ${job}"` : `"${job || endClient || `Row ${directInvRes.rowNum}`}"`;
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: deleteSlot ? "Invoice Slot Cleared" : "Invoice Slot Updated",
          summary: deleteSlot
            ? `Cleared invoice slot #${directInvRes.slotNum} on ${targetTab} Row ${directInvRes.rowNum} for ${jobIdentifier}`
            : `Updated invoice slot #${directInvRes.slotNum} on ${targetTab} Row ${directInvRes.rowNum} for ${jobIdentifier} (Inv #${invoice?.invoiceNo || ""}, £${invoice?.amount || 0})`,
          details: {
            slotNum: directInvRes.slotNum,
            rowNum: directInvRes.rowNum,
            endClient,
            jobName: job,
            clientName: tenantClient,
            deleteSlot: Boolean(deleteSlot),
            restoredPlaceholderSlot: directInvRes.restoredPlaceholderSlot || undefined,
            invoiceNumber: invoice?.invoiceNo || directInvRes.deletedSlotRef || undefined,
            amount: invoice?.amount,
            status: invoice?.status,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgInvLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        rowNum: directInvRes.rowNum,
        slotNum: directInvRes.slotNum,
        jobUuid: directInvRes.jobUuid || jobUuid || null,
        invoiceUuid: directInvRes.invoiceUuid || invoiceUuid || null,
        restoredPlaceholderSlot: directInvRes.restoredPlaceholderSlot || null,
        placeholderAdjustment: directInvRes.placeholderAdjustment || null,
        normalizedSlots: directInvRes.normalizedSlots || [],
        updatedRevenue: directInvRes.updatedRevenue,
        updatedRechargedExpenses: directInvRes.updatedRechargedExpenses,
        unlinkedExternalRevenue: Boolean(directInvRes.unlinkedExternalRevenue),
      });
    }

    let resolvedInvoiceJobRows = Array.isArray(req.body.jobRowNums) && req.body.jobRowNums.length > 0
      ? req.body.jobRowNums.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 2)
      : (resolvedAnchorRowNums || [actualRowNum]);
    if (resolvedInvoiceJobRows.length === 0) resolvedInvoiceJobRows = [actualRowNum];

    // Fetch local job window (A:CR) and tolerance values in parallel so we have client/job names,
    // all 3 invoice slots, and revenue in memory from a SINGLE read!
    const [liveGroup, preloadedTolerances] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, resolvedInvoiceJobRows).catch(() => null),
      masterSheetId
        ? getToleranceValues(sheets, masterSheetId).catch(() => null)
        : Promise.resolve(null),
    ]);

    let cachedAllRows = liveGroup?.allRows || null;
    if (liveGroup && liveGroup.allRowNums.length > 0) {
      resolvedInvoiceJobRows = [...liveGroup.allRowNums];
    }
    let resolvedParentRowNum = liveGroup?.parentRowNum || actualRowNum;

    let deferredChildRowWrites = [];
    if (createNewRow) {
      const childResult = await insertChildJobRow_(sheets, sheetIdClean, actualRowNum, childRowClientName, jobName || "", {
        deferValueWrites: true,
        tabName: targetTab,
      });
      const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
      if (childResult?.valueUpdates) deferredChildRowWrites = childResult.valueUpdates;
      actualRowNum = newRowNum;
      actualSlotNum = 1;
      if (!resolvedInvoiceJobRows.includes(newRowNum)) resolvedInvoiceJobRows.push(newRowNum);
      if (liveGroup) {
        if (!liveGroup.allRowNums.includes(newRowNum)) liveGroup.allRowNums.push(newRowNum);
        liveGroup.allRowNums.sort((a, b) => a - b);
        liveGroup.lastRowNum = Math.max(liveGroup.lastRowNum, newRowNum);
        if (Array.isArray(liveGroup.allRows)) {
          liveGroup.allRows.splice(newRowNum - 1, 0, [childRowClientName || "", jobName || ""]);
        }
      }
    }

    let verifiedClient = jobClient || req.body.endClientName || String(liveGroup?.parentRow?.[0] || "").trim() || "";
    let verifiedJob = jobName || req.body.jobName || String(liveGroup?.parentRow?.[1] || "").trim() || "";
    let invoiceRefFound = false;

    const norm = (s) => String(s || "").trim().toLowerCase();

    if (!createNewRow && (jobClient || jobName)) {
      const targetClient = norm(jobClient);
      const targetJobName = norm(jobName);
      const currentVals = cachedAllRows?.[actualRowNum - 1] || [];
      const curClient = norm(currentVals[0]);
      const curJob = norm(currentVals[1]);
      if (currentVals[0]) verifiedClient = String(currentVals[0]).trim();
      if (currentVals[1]) verifiedJob = String(currentVals[1]).trim();

      if ((targetClient && curClient !== targetClient) || (targetJobName && curJob !== targetJobName)) {
        // First search within cachedAllRows window
        const matches = [];
        if (cachedAllRows) {
          for (let i = 1; i < cachedAllRows.length; i++) {
            const r = cachedAllRows[i];
            if (!r) continue;
            if (norm(r[0]) === targetClient && norm(r[1]) === targetJobName) {
              matches.push(i + 1);
            }
          }
        }
        if (matches.length === 0) {
          try {
            const searchResp = await sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: `${targetTab}!A1:B5000`,
              valueRenderOption: "UNFORMATTED_VALUE"
            });
            const searchRows = searchResp.data.values || [];
            for (let i = 1; i < searchRows.length; i++) {
              const r = searchRows[i] || [];
              if (norm(r[0]) === targetClient && norm(r[1]) === targetJobName) {
                matches.push(i + 1);
              }
            }
          } catch (checkErr) {
            console.warn(`Row verification check failed in update_invoice_slot on ${targetTab}:`, checkErr.message);
          }
        }
        if (matches.length > 0 && !matches.includes(actualRowNum)) {
          actualRowNum = matches[0];
          resolvedInvoiceJobRows = matches;
          resolvedParentRowNum = matches[0];
          console.log(`ℹ Reconciled update_invoice_slot row from ${rowNum} to ${actualRowNum} on ${targetTab} for job "${jobName}"`);
        }
      }
    }

    if (req.body.invoiceRef) {
      const cleanTargetRef = norm(req.body.invoiceRef);
      const checkRowForRef = (rowArr) => {
        if (!rowArr) return 0;
        if (norm(rowArr[42]) === cleanTargetRef) return 1;
        if (norm(rowArr[49]) === cleanTargetRef) return 2;
        if (norm(rowArr[56]) === cleanTargetRef) return 3;
        return 0;
      };

      // 1. Check actualRowNum in memory first
      const directSlot = checkRowForRef(cachedAllRows?.[actualRowNum - 1]);
      if (directSlot > 0) {
        actualSlotNum = directSlot;
        invoiceRefFound = true;
      } else if (cachedAllRows) {
        // 2. Check all other rows in the fetched window in memory
        for (let r = 0; r < cachedAllRows.length; r++) {
          const s = checkRowForRef(cachedAllRows[r]);
          if (s > 0) {
            actualRowNum = r + 1;
            actualSlotNum = s;
            invoiceRefFound = true;
            break;
          }
        }
      }

      // 3. Only if not found in local window, fall back to scanning AQ1:BE5000
      if (!invoiceRefFound) {
        try {
          const scanResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `${targetTab}!AQ1:BE5000`,
            valueRenderOption: "UNFORMATTED_VALUE"
          });
          const allScanRows = scanResp.data.values || [];
          for (let r = 0; r < allScanRows.length; r++) {
            const rowArr = allScanRows[r] || [];
            const r1 = norm(rowArr[0]);
            const r2 = norm(rowArr[7]);
            const r3 = norm(rowArr[14]);
            if (r1 === cleanTargetRef) { actualRowNum = r + 1; actualSlotNum = 1; invoiceRefFound = true; break; }
            if (r2 === cleanTargetRef) { actualRowNum = r + 1; actualSlotNum = 2; invoiceRefFound = true; break; }
            if (r3 === cleanTargetRef) { actualRowNum = r + 1; actualSlotNum = 3; invoiceRefFound = true; break; }
          }
          if (invoiceRefFound && !resolvedInvoiceJobRows.includes(actualRowNum)) {
            resolvedInvoiceJobRows = [actualRowNum];
            cachedAllRows = null;
          }
        } catch (scanErr) {
          console.warn("Invoice slot ref verification check skipped:", scanErr.message);
        }
      }

      // If deleteSlot is true and the invoiceRef was not found anywhere, do not write to arbitrary row
      if (deleteSlot && !invoiceRefFound) {
        console.log(`ℹ Invoice "${req.body.invoiceRef}" is no longer on ${targetTab}; already deleted.`);
        return res.status(200).json({
          success: true,
          alreadyDeleted: true,
          message: "Invoice reference was not found on the Confirmed tab. It appears to have already been removed."
        });
      }
    }

    if (!deleteSlot && !createNewRow && invoice && !invoiceRefFound) {
      try {
        const liveResolved = await resolveLiveInvoiceSlot_(
          sheets,
          sheetIdClean,
          targetTab,
          resolvedInvoiceJobRows,
          actualRowNum,
          actualSlotNum,
          invoice,
          {
            preferRequestedIfValid: !req.body.fromTriage,
            cachedAllRows,
            jobClient: jobClient || req.body.endClientName || "",
            jobName: jobName || ""
          }
        );
        if (liveResolved?.rowNum && liveResolved?.slotNum) {
          actualRowNum = liveResolved.rowNum;
          actualSlotNum = liveResolved.slotNum;
          if (Array.isArray(liveResolved.allRowNums) && liveResolved.allRowNums.length > 0) {
            resolvedInvoiceJobRows = liveResolved.allRowNums;
          }
          if (liveResolved.parentRowNum) {
            resolvedParentRowNum = liveResolved.parentRowNum;
          }
        }
      } catch (liveErr) {
        console.warn("Live invoice slot verification skipped:", liveErr.message);
      }
    }

    const isConfTab = targetTab === "Confirmed";
    const slotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    }[actualSlotNum];
    if (!slotCols) return res.status(400).json({ success: false, error: "Invalid slotNum" });

    const isInvPlaceholder = !deleteSlot && invoice && (
      isPlaceholderInvoice(invoice.invoiceNo, invoice.status) ||
      !String(invoice.invoiceNo || "").trim()
    );
    const sanitizedInvStatus = (!deleteSlot && invoice)
      ? (isInvPlaceholder || String(invoice.status || "").trim().toLowerCase() === "placeholder"
        ? ""
        : (invoice.status ? canonicalizeInvoiceStatus(invoice.status) : ""))
      : "";

    const formattedSentDate = (!deleteSlot && invoice?.sentDate)
      ? (toSheetDateFormat(invoice.sentDate) || invoice.sentDate)
      : "";

    const hasRechFieldsUpdate = isConfTab && !deleteSlot && invoice && (invoice.ofWhichRechgd !== undefined || invoice.costMonth !== undefined);
    const writeFull7Cols = isConfTab && (deleteSlot || hasRechFieldsUpdate);
    const parsedRechNum = (!deleteSlot && hasRechFieldsUpdate)
      ? Math.round((parseFloat(String(invoice.ofWhichRechgd || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
      : 0;
    const rechCellVal = parsedRechNum > 0 ? parsedRechNum : "";
    const cmCellVal = (hasRechFieldsUpdate && parsedRechNum > 0 && invoice.costMonth !== undefined)
      ? sanitizeFormulaInput(String(invoice.costMonth || "").trim())
      : (hasRechFieldsUpdate && parsedRechNum > 0 && invoice.costMonth === undefined
        ? (cachedAllRows?.[actualRowNum - 1]?.[(actualSlotNum === 1 ? 41 : actualSlotNum === 2 ? 48 : 55) + 6] ?? "")
        : "");

    const values = deleteSlot
      ? (isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""])
      : [
        invoice.amount || 0,
        formatInvoiceRefForSheet(invoice.invoiceNo || ""),
        formattedSentDate,
        invoice.daysToPay || 30,
        sanitizeFormulaInput(sanitizedInvStatus),
        ...(writeFull7Cols ? [rechCellVal, cmCellVal] : []),
      ];

    if (
      deleteSlot &&
      targetTab === "Confirmed" &&
      (!cachedAllRows || !cachedAllRows[actualRowNum - 1] || !cachedAllRows[resolvedParentRowNum - 1])
    ) {
      const refreshedGroup = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [actualRowNum]).catch(() => null);
      if (refreshedGroup) {
        cachedAllRows = refreshedGroup.allRows;
        resolvedParentRowNum = refreshedGroup.parentRowNum;
        if (Array.isArray(refreshedGroup.allRowNums) && refreshedGroup.allRowNums.length > 0) {
          resolvedInvoiceJobRows = [...refreshedGroup.allRowNums];
        }
      }
    }

    const deletedRowSnapshot = cachedAllRows?.[actualRowNum - 1]
      ? [...cachedAllRows[actualRowNum - 1]]
      : null;

    const deletedSlotBaseCol = actualSlotNum === 1 ? 41 : actualSlotNum === 2 ? 48 : 55;
    const deletedSlotRef = deleteSlot && deletedRowSnapshot
      ? String(deletedRowSnapshot[deletedSlotBaseCol + 1] ?? "").trim()
      : "";

    // Update cachedAllRows in-place so adjustJobInvoicePlaceholders_ requires zero additional reads
    if (cachedAllRows) {
      const baseCol = actualSlotNum === 1 ? 41 : actualSlotNum === 2 ? 48 : 55;
      if (!cachedAllRows[actualRowNum - 1]) cachedAllRows[actualRowNum - 1] = [];
      for (let k = 0; k < values.length; k++) {
        cachedAllRows[actualRowNum - 1][baseCol + k] = values[k];
      }
    }

    const primarySlotWrite = {
      range: writeFull7Cols
        ? `${targetTab}!${slotCols.a}${actualRowNum}:${slotCols.cm}${actualRowNum}`
        : `${targetTab}!${slotCols.a}${actualRowNum}:${slotCols.st}${actualRowNum}`,
      values: [values],
    };
    const allWriteData = [
      ...deferredChildRowWrites,
      primarySlotWrite,
    ];

    if (!deleteSlot && updateClientName && cleanNewClientName) {
      const rowsForClientSync = new Set(resolvedInvoiceJobRows);
      if (resolvedParentRowNum) rowsForClientSync.add(resolvedParentRowNum);
      if (actualRowNum) rowsForClientSync.add(actualRowNum);
      for (const r of rowsForClientSync) {
        const existingA = cachedAllRows ? String(cachedAllRows?.[r - 1]?.[0] || "").trim() : "";
        const shouldWriteRowA = r === resolvedParentRowNum || (createNewRow && r === actualRowNum) || existingA !== "" || !cachedAllRows;
        if (shouldWriteRowA) {
          allWriteData.push({
            range: `${targetTab}!A${r}`,
            values: [[sanitizeFormulaInput(cleanNewClientName)]],
          });
          if (cachedAllRows?.[r - 1]) {
            cachedAllRows[r - 1][0] = cleanNewClientName;
          }
        }
      }
      verifiedClient = cleanNewClientName;
    }

    // Update recharged expenses (Col R) if requested before revenue/placeholder calculations
    let effectiveRecharged = undefined;
    if (isConfTab && req.body.updateJobRecharged && req.body.newJobRecharged !== undefined) {
      const rechTargetRow = resolvedParentRowNum || actualRowNum;
      const newRechNum = Math.max(0, Math.round((parseFloat(req.body.newJobRecharged) || 0) * 100) / 100);
      const rechCellVal = newRechNum > 0 ? newRechNum : "";
      allWriteData.push({
        range: `Confirmed!R${rechTargetRow}`,
        values: [[rechCellVal]],
      });
      if (cachedAllRows?.[rechTargetRow - 1]) {
        cachedAllRows[rechTargetRow - 1][17] = rechCellVal;
      }
      effectiveRecharged = rechCellVal;
    }

    // Update revenue if requested
    let effectiveRevenue = undefined;
    if (req.body.updateJobRevenue && req.body.newJobRevenue !== undefined) {
      const requestedBillable = parseFloat(req.body.newJobRevenue) || 0;
      const revTargetRow = resolvedParentRowNum || actualRowNum;
      const isJobCosting = isJobCostingStyle({ headers: cachedAllRows?.[0] || [] });
      const rechargedExp = isConfTab
        ? (parseFloat(String(cachedAllRows?.[revTargetRow - 1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0)
        : 0;
      const pureFeeRevenue = Math.max(0, Math.round((requestedBillable - rechargedExp) * 100) / 100);
      if (isJobCosting) {
        allWriteData.push(
          { range: `${targetTab}!I${revTargetRow}`, values: [[pureFeeRevenue]] },
          { range: `${targetTab}!AG${revTargetRow}`, values: [[isConfTab ? `=if(I${revTargetRow}=0,"",I${revTargetRow})` : `=I${revTargetRow}`]] }
        );
      } else {
        allWriteData.push({
          range: `${targetTab}!AG${revTargetRow}`,
          values: [[pureFeeRevenue]],
        });
      }
      if (cachedAllRows?.[revTargetRow - 1]) {
        cachedAllRows[revTargetRow - 1][32] = pureFeeRevenue;
      }
      effectiveRevenue = pureFeeRevenue;
    }

    // Compute placeholder adjustments BEFORE flushing allWriteData so all writes execute in a SINGLE batchUpdate!
    let restoredPlaceholderSlot = null;
    if (
      deleteSlot &&
      targetTab === "Confirmed" &&
      cachedAllRows &&
      resolvedParentRowNum &&
      Number(actualRowNum) !== Number(resolvedParentRowNum)
    ) {
      const parentRow = cachedAllRows[resolvedParentRowNum - 1] || [];
      const isRetainerParent = isFixedScheduleRetainer(parentRow);
      const rowAfterDelete = cachedAllRows[actualRowNum - 1] || [];
      const rowStillHasInvoice = [41, 48, 55].some((col) => {
        const a = parseFloat(String(rowAfterDelete[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const rf = String(rowAfterDelete[col + 1] ?? "").trim();
        const snt = String(rowAfterDelete[col + 2] ?? "").trim();
        const st = String(rowAfterDelete[col + 4] ?? "").trim();
        return a > 0 || rf !== "" || snt !== "" || st !== "";
      });
      if (isRetainerParent && !rowStillHasInvoice) {
        let effectiveTolerances = preloadedTolerances;
        if (!effectiveTolerances) {
          const resolvedMaster = masterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean).catch(() => ""));
          if (resolvedMaster) {
            effectiveTolerances = await getToleranceValues(sheets, resolvedMaster).catch(() => null);
          }
        }
        const retChildRows = resolvedInvoiceJobRows
          .filter((rNum) => Number(rNum) !== Number(resolvedParentRowNum))
          .map((rNum) => ({ rowNum: rNum, row: cachedAllRows[rNum - 1] || [] }));
        const restored = buildRetainerChildPlaceholderSlot({
          parentRow,
          childRows: retChildRows,
          targetRowNum: Number(actualRowNum),
          deletedRowSnapshot,
          tolerance: effectiveTolerances,
          overrideMonthlyRevenue: effectiveRevenue,
        });
        if (restored) {
          restoredPlaceholderSlot = { rowNum: Number(actualRowNum), ...restored.slot };
          if (Number(actualSlotNum) === 1) {
            primarySlotWrite.values = [[...restored.values, "", ""]];
          } else {
            allWriteData.push({
              range: `${targetTab}!AP${actualRowNum}:AT${actualRowNum}`,
              values: [restored.values],
            });
          }
          if (!cachedAllRows[actualRowNum - 1]) cachedAllRows[actualRowNum - 1] = [];
          for (let k = 0; k < 5; k++) {
            cachedAllRows[actualRowNum - 1][41 + k] = restored.values[k];
          }
        }
      }
    }

    let varRetUpdatedRev = undefined;
    if (
      isConfTab &&
      !deleteSlot &&
      !isInvPlaceholder &&
      !req.body.updateJobRevenue &&
      !req.body.keepJobRevenue &&
      cachedAllRows &&
      (resolvedParentRowNum || actualRowNum)
    ) {
      const pRowNum = resolvedParentRowNum || actualRowNum;
      const pRowArr = cachedAllRows[pRowNum - 1] || [];
      if (isVariableRetainerRow(pRowArr)) {
        let realFeeTotal = 0;
        for (const rn of resolvedInvoiceJobRows) {
          const rArr = cachedAllRows[rn - 1] || [];
          for (const baseCol of [41, 48, 55]) {
            const amt = parseFloat(String(rArr[baseCol] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            const refStr = String(rArr[baseCol + 1] ?? "").trim();
            const stStr = String(rArr[baseCol + 4] ?? "").trim().toLowerCase();
            const rechAmt = parseFloat(String(rArr[baseCol + 5] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            if (amt !== 0 && !isPlaceholderInvoice(refStr, stStr) && stStr !== "draft") {
              realFeeTotal += Math.max(0, amt - rechAmt);
            }
          }
        }
        realFeeTotal = Math.round(realFeeTotal * 100) / 100;
        const curRev = parseFloat(String(pRowArr[32] ?? "").replace(/[£$€,\s]/g, "")) || 0;
        if (realFeeTotal > 0 && Math.abs(realFeeTotal - curRev) > 0.01) {
          const isJC = isJobCostingStyle({ headers: cachedAllRows[0] || [] });
          const fResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!${isJC ? "I" : "AG"}${pRowNum}`,
            valueRenderOption: "FORMULA",
          }).catch(() => null);
          const existingF = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
          if (!existingF.startsWith("=")) {
            varRetUpdatedRev = realFeeTotal;
            effectiveRevenue = realFeeTotal;
            allWriteData.push({ range: `Confirmed!${isJC ? "I" : "AG"}${pRowNum}`, values: [[realFeeTotal]] });
            pRowArr[isJC ? 8 : 32] = realFeeTotal;
            pRowArr[32] = realFeeTotal;
          }
        }
      }
    }

    let placeholderAdjustment = null;
    let normalizedSlots = [];
    let invRelocations = [];
    let mergedWriteData = allWriteData;
    try {
      let groupForNorm = liveGroup && cachedAllRows
        ? {
          parentRowNum: resolvedParentRowNum || liveGroup.parentRowNum,
          lastRowNum: Math.max(...resolvedInvoiceJobRows),
          allRowNums: [...resolvedInvoiceJobRows].sort((a, b) => a - b),
          parentRow: cachedAllRows[(resolvedParentRowNum || liveGroup.parentRowNum) - 1] || liveGroup.parentRow || [],
          allRows: cachedAllRows,
        }
        : null;
      if (!groupForNorm) {
        groupForNorm = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, resolvedInvoiceJobRows).catch(() => null);
        if (groupForNorm?.allRows) {
          const baseCol = actualSlotNum === 1 ? 41 : actualSlotNum === 2 ? 48 : 55;
          if (!groupForNorm.allRows[actualRowNum - 1]) groupForNorm.allRows[actualRowNum - 1] = [];
          for (let k = 0; k < values.length; k++) {
            groupForNorm.allRows[actualRowNum - 1][baseCol + k] = values[k];
          }
        }
      }
      if (groupForNorm) {
        const normRes = await runAdjustAndNormalizeJobSlots_(
          sheets,
          sheetIdClean,
          targetTab,
          groupForNorm,
          "invoice",
          { jobBudgetOrRevenue: effectiveRevenue, masterSheetId, preloadedTolerances }
        );
        placeholderAdjustment = normRes.placeholderAdjustment;
        normalizedSlots = normRes.normalizedSlots;
        invRelocations = normRes.relocations;
        if (liveGroup && Array.isArray(normRes.clearedEmptyChildRows) && normRes.clearedEmptyChildRows.length > 0) {
          const clearedSet = new Set(normRes.clearedEmptyChildRows);
          liveGroup.allRowNums = liveGroup.allRowNums.filter(n => !clearedSet.has(n));
          liveGroup.lastRowNum = liveGroup.allRowNums.length > 0 ? Math.max(...liveGroup.allRowNums) : liveGroup.parentRowNum;
          resolvedInvoiceJobRows = [...liveGroup.allRowNums];
        }
        mergedWriteData = mergeSlotBatchWrites_(allWriteData, normRes.batchData);
      } else {
        placeholderAdjustment = await adjustJobInvoicePlaceholders_(
          sheets,
          sheetIdClean,
          targetTab,
          resolvedInvoiceJobRows,
          effectiveRevenue,
          masterSheetId,
          cachedAllRows,
          { preloadedTolerances, returnBatchDataOnly: true }
        );
        if (Array.isArray(placeholderAdjustment?.batchData) && placeholderAdjustment.batchData.length > 0) {
          mergedWriteData = mergeSlotBatchWrites_(allWriteData, placeholderAdjustment.batchData);
        }
      }
    } catch (pErr) {
      console.warn("handleUpdateInvoiceSlot placeholder/normalization adjustment failed (non-fatal):", pErr.message);
    }

    if (!deleteSlot && !isInvPlaceholder) {
      await resetInvoiceSlotFormatting_(sheets, sheetIdClean, targetTab, actualRowNum, actualSlotNum);
    }

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: mergedWriteData,
      },
    });

    try {
      await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["invoices", "jobs", "retainers", "cash"]);
    } catch (_) { }

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    if (deleteSlot && isConfTab && deletedSlotRef && !isPlaceholderInvoice(deletedSlotRef)) {
      await reopenUnassignedInvoiceAlertsInMemory(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        clientSheetId: sheetIdClean,
        invoiceNos: [deletedSlotRef],
        confirmedRows: cachedAllRows,
      }).catch(() => { });
    } else if (!deleteSlot && isConfTab && invoice?.invoiceNo && !isInvPlaceholder) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        invoiceNos: [invoice.invoiceNo],
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const bgTasks = (async () => {
      if (invRelocations.length > 0) {
        const relocGroup = liveGroup || { allRowNums: resolvedInvoiceJobRows };
        await applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, relocGroup, "invoice", invRelocations);
      }
      try {
        let endClient = req.body.endClientName || verifiedClient || "";
        let job = req.body.jobName || verifiedJob || "";
        const jobIdentifier = (endClient && job) ? `"${endClient} - ${job}"` : `"${job || endClient || `Row ${rowNum}`}"`;

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: restoredPlaceholderSlot
            ? "Invoice Cleared & Retainer Placeholder Restored"
            : (deleteSlot ? "Invoice Slot Cleared" : "Invoice Slot Updated"),
          summary: restoredPlaceholderSlot
            ? `Cleared invoice slot #${actualSlotNum} on ${targetTab} Row ${actualRowNum} for ${jobIdentifier} and restored manual retainer placeholder`
            : (deleteSlot
              ? `Cleared invoice slot #${actualSlotNum} on ${targetTab} Row ${actualRowNum} for ${jobIdentifier}`
              : `Updated invoice slot #${actualSlotNum} on ${targetTab} Row ${actualRowNum} for ${jobIdentifier} (Inv #${invoice?.invoiceNo || ""}, £${invoice?.amount || 0})`),
          details: {
            slotNum: actualSlotNum,
            rowNum: actualRowNum,
            endClient,
            jobName: job,
            clientName: tenantClient,
            deleteSlot: !!deleteSlot,
            restoredPlaceholderSlot: restoredPlaceholderSlot || undefined,
            invoiceNumber: invoice?.invoiceNo || deletedSlotRef || undefined,
            amount: invoice?.amount,
            status: invoice?.status
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      rowNum: actualRowNum,
      slotNum: actualSlotNum,
      restoredPlaceholderSlot,
      placeholderAdjustment,
      normalizedSlots,
      updatedRevenue: (req.body.updateJobRevenue || varRetUpdatedRev !== undefined) ? effectiveRevenue : undefined,
      updatedRechargedExpenses: req.body.updateJobRecharged ? effectiveRecharged : undefined
    });
  } catch (err) {
    console.error("❌ update_invoice_slot error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleCreateJobFromInvoice(req, res, sheets) {
  const { clientSheetId, jobName, projectCode, revenue, directCosts, vatYesNo, projectType, startDate, endDate, invoice } = req.body;
  if (!clientSheetId || !invoice) return res.status(400).json({ success: false, error: "Missing clientSheetId or invoice" });
  const createFromInvDateCheck = validateDateRange(startDate, endDate, {
    allowNoEndDate: Boolean(String(projectType || "").trim().toLowerCase() === "retainer" && isNoEndDateSentinel(endDate)),
    requireStart: false,
    requireEnd: false,
  });
  if (!createFromInvDateCheck.valid) {
    return res.status(400).json({
      success: false,
      error: createFromInvDateCheck.error || "End date cannot be earlier than start date.",
    });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const startRow = 2;

    // Scan Confirmed tab across full width A1:CR5000 to find the true next available row
    const isRetainerReq = String(projectType || "").trim().toLowerCase() === "retainer";
    let targetMasterId = (req.body.masterSheetId || invoice.masterSheetId)
      ? (extractSheetIdFromUrl(req.body.masterSheetId || invoice.masterSheetId) || req.body.masterSheetId || invoice.masterSheetId)
      : null;

    if (!isRetainerReq) {
      const directCreateRes = await createJobFromInvoiceDirect({
        clientSheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        masterSheetId: targetMasterId || "",
        jobName,
        projectCode,
        revenue,
        directCosts,
        vatYesNo,
        projectType,
        startDate,
        endDate,
        daysToPay: req.body.daysToPay,
        rechargedExpenses: req.body.rechargedExpenses,
        invoice,
      });
      if (directCreateRes?.handled) {
        const endClient = invoice?.client || "";
        const createdJob = jobName || invoice?.job || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directCreateRes.clientName || req.body.clientName || "";
        if (invoice?.invoiceNo) {
          await resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            invoiceNos: [invoice.invoiceNo],
            sessionId: req.body.sessionId || null,
          }).catch(() => { });
        }
        const logPromise = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Job Created from Invoice",
          summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${directCreateRes.newRowNum})`,
          details: {
            jobName: createdJob,
            endClient,
            clientName: tenantClient,
            invoiceNumber: invoice?.invoiceNo,
            amount: invoice?.amount,
            projectCode,
            revenue,
            row: directCreateRes.newRowNum,
          },
        }).catch(e => console.error("PMA log failed:", e));
        if (typeof waitUntil === "function") {
          try { waitUntil(logPromise); } catch (_) { }
        }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directCreateRes.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          newRowNum: directCreateRes.newRowNum,
          jobUuid: directCreateRes.jobUuid,
          backgroundProvisioning: false,
        });
      }
    } else {
      const formatSheetDatePre = (dStr) => toSheetDateFormat(dStr);
      const rawInvRech = Math.round((parseFloat(invoice.ofWhichRechgd ?? 0) || 0) * 100) / 100;
      const rawJobRech = Math.round((parseFloat(req.body.rechargedExpenses ?? invoice.ofWhichRechgd) || 0) * 100) / 100;
      const parsedRevPre = (revenue !== undefined && revenue !== null && String(revenue).trim() !== "")
        ? (parseFloat(revenue) || 0)
        : Math.max(0, Math.round(((parseFloat(invoice.amount) || 0) - rawInvRech) * 100) / 100);
      const directFixedCreate = await createFixedRetainerJobDirect({
        clientSheetId: sheetIdClean,
        masterSheetId: targetMasterId || "",
        clientName: req.body.clientName || "",
        client: invoice.client || "",
        jobName: jobName || invoice.job || "",
        projectCode: projectCode || "",
        monthlyRevenue: parsedRevPre,
        monthlyDirectCosts: parseFloat(directCosts) || 0,
        rechargedExpenses: rawJobRech,
        vat: vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"),
        startDate: formatSheetDatePre(startDate || invoice.sentDate),
        endDate: (endDate && !req.body.noEndDate && !isNoEndDateSentinel(endDate))
          ? formatSheetDatePre(endDate)
          : NO_END_DATE_SHEET_VALUE,
        noEndDate: Boolean(!endDate || req.body.noEndDate || isNoEndDateSentinel(endDate)),
        invoiceSendDay: undefined,
        initialInvoices: [
          {
            amount: parseFloat(invoice.amount) || 0,
            ref: invoice.invoiceNo || "",
            sentDate: formatSheetDatePre(invoice.sentDate),
            daysToPay: req.body.daysToPay !== undefined ? req.body.daysToPay : invoice.daysToPay,
            status: canonicalizeInvoiceStatus(invoice.status) || "",
            ofWhichRechgd: rawInvRech > 0 ? rawInvRech : "",
            costMonth: rawInvRech > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "",
          },
        ],
        useJobCostingCols: true,
      });
      if (directFixedCreate?.handled) {
        if (!directFixedCreate.success) {
          return res.status(directFixedCreate.statusCode || 400).json({ success: false, error: directFixedCreate.error || "Failed creating retainer job from invoice" });
        }
        const endClient = invoice?.client || "";
        const createdJob = jobName || invoice?.job || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directFixedCreate.clientName || req.body.clientName || "";
        if (invoice?.invoiceNo) {
          await resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            invoiceNos: [invoice.invoiceNo],
            sessionId: req.body.sessionId || null,
          }).catch(() => { });
        }
        const logPromise = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Job Created from Invoice",
          summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${directFixedCreate.parentRowNum})`,
          details: {
            jobName: createdJob,
            endClient,
            clientName: tenantClient,
            invoiceNumber: invoice?.invoiceNo,
            amount: invoice?.amount,
            projectCode,
            revenue,
            row: directFixedCreate.parentRowNum,
          },
        }).catch(e => console.error("PMA log failed:", e));
        if (typeof waitUntil === "function") {
          try { waitUntil(logPromise); } catch (_) { }
        }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directFixedCreate.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          newRowNum: directFixedCreate.parentRowNum,
          jobUuid: directFixedCreate.jobUuid || null,
          backgroundProvisioning: false,
        });
      }
    }

    const [resp, metaResp, tols] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:BJ5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      isRetainerReq
        ? sheets.spreadsheets
          .get(
            {
              spreadsheetId: sheetIdClean,
              fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
            },
            { timeout: 8000, retry: false }
          )
          .catch(() => null)
        : getSheetGid(sheets, sheetIdClean, "Confirmed").catch(() => null),
      (async () => {
        try {
          if (!targetMasterId && sheetIdClean) {
            targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName);
          }
          return await getToleranceValues(sheets, targetMasterId || sheetIdClean);
        } catch (e) {
          return null;
        }
      })(),
    ]);
    const allRows = resp.data.values || [];
    const confirmedSheetMeta = resolveEditableJobSheetMeta(metaResp?.data?.sheets || [], "confirmed");

    // Step 1: Find the last row with active job data
    let lastJobRow = startRow - 1;
    for (let i = startRow - 1; i < allRows.length; i++) {
      const row = allRows[i] || [];
      const hasA = row[0] !== undefined && String(row[0]).trim() !== "";
      const hasB = row[1] !== undefined && String(row[1]).trim() !== "";
      const hasRev = row[32] !== undefined && String(row[32]).trim() !== "";
      const hasRech = hasNonZeroMoney_(row[17]);
      const hasDates = (row[37] !== undefined && String(row[37]).trim() !== "") || (row[38] !== undefined && String(row[38]).trim() !== "");

      let hasSlotData = false;
      for (let c = 41; c <= 61; c++) {
        if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
      }
      if (!hasSlotData) {
        for (let c = 75; c <= 95; c++) {
          if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
        }
      }

      if (hasA || hasB || hasRev || hasDates || hasSlotData || hasRech) {
        lastJobRow = i + 1; // 1-indexed
      }
    }

    // Step 2: Find the FIRST blank row beneath all existing jobs
    let newRow = Math.max(startRow, lastJobRow + 1);
    for (let r = lastJobRow; r < allRows.length; r++) {
      const row = allRows[r] || [];
      const isBlank = [0, 1, 2, 3, 4, 17, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 46, 47, 48, 55, 75, 82, 89].every(idx => {
        const v = row[idx];
        if (idx === 17) return !hasNonZeroMoney_(v);
        return v === undefined || v === null || String(v).trim() === "";
      });
      if (isBlank) {
        newRow = r + 1; // 1-indexed
        break;
      }
    }

    // Read client's default days to pay from DataChgAlert!B52 (Master Sheet)
    let clientDefaultDays = 30;
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    if (!isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
      clientDefaultDays = b52Val;
    }

    // Days to pay calculation and sanitisation:
    // MUST strictly be an integer number of days (defaulting to DataChgAlert!B52), NEVER a date string.
    let finalDaysToPay = clientDefaultDays;
    const explicitDays = req.body.daysToPay !== undefined ? req.body.daysToPay : invoice.daysToPay;

    const looksLikeDate = (val) => {
      if (!val) return false;
      const s = String(val).trim();
      return /^[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}/.test(s) || // ISO YYYY-MM-DD
        /^[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}/.test(s) || // 15-Oct-26
        /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s) || // 15/10/2026
        /[A-Za-z]{3,9}/.test(s); // contains month text
    };

    if (explicitDays !== undefined && explicitDays !== null && explicitDays !== "" && !looksLikeDate(explicitDays)) {
      const parsedDays = parseInt(String(explicitDays).replace(/[^\d-]/g, ""), 10);
      if (!isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365) {
        finalDaysToPay = parsedDays;
      }
    } else if (invoice.sentDate && invoice.dueDate) {
      const sent = parseSheetDate(invoice.sentDate);
      const due = parseSheetDate(invoice.dueDate);
      if (sent && due) {
        const diff = Math.round((due.getTime() - sent.getTime()) / 86400000);
        if (!isNaN(diff)) {
          finalDaysToPay = diff > 0 ? diff : (invoice.status?.toLowerCase() === "paid" ? 0 : clientDefaultDays);
        }
      }
    }

    finalDaysToPay = typeof finalDaysToPay === "number" && !isNaN(finalDaysToPay) ? Math.min(365, Math.max(0, finalDaysToPay)) : clientDefaultDays;

    const formatSheetDate = (dStr) => toSheetDateFormat(dStr);
    const todayFormatted = formatSheetDate(new Date());
    const isRetainer = String(projectType || "").trim().toLowerCase() === "retainer";
    const resolvedRetainerEndDate = (endDate && !req.body.noEndDate && !isNoEndDateSentinel(endDate))
      ? formatSheetDate(endDate)
      : NO_END_DATE_SHEET_VALUE;

    const isJobCosting = isJobCostingStyle({ headers: allRows?.[0] || [] });
    const rawRechgd = req.body.rechargedExpenses ?? invoice.ofWhichRechgd;
    const parsedRechgd = Math.round((parseFloat(rawRechgd) || 0) * 100) / 100;
    const invRechgd = Math.round((parseFloat(invoice.ofWhichRechgd ?? 0) || 0) * 100) / 100;
    const parsedRev = (revenue !== undefined && revenue !== null && String(revenue).trim() !== "")
      ? (parseFloat(revenue) || 0)
      : Math.max(0, Math.round(((parseFloat(invoice.amount) || 0) - invRechgd) * 100) / 100);
    const parsedDir = parseFloat(directCosts) || 0;
    const resolvedStartStr = formatSheetDate(startDate || invoice.sentDate);
    const resolvedEndStr = isRetainer ? resolvedRetainerEndDate : formatSheetDate(endDate || invoice.dueDate);

    const updateData = [
      { range: `Confirmed!A${newRow}`, values: [[sanitizeFormulaInput(invoice.client || "")]] },
      { range: `Confirmed!B${newRow}`, values: [[sanitizeFormulaInput(jobName || invoice.job || "")]] },
      { range: `Confirmed!C${newRow}`, values: [[sanitizeFormulaInput(projectCode || "")]] },
      { range: `Confirmed!D${newRow}`, values: [[todayFormatted]] },
      { range: `Confirmed!AI${newRow}`, values: [[sanitizeFormulaInput(vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"))]] },
      { range: `Confirmed!AJ${newRow}`, values: [[sanitizeFormulaInput(projectType || "Project")]] },
    ];
    if (parsedRechgd > 0) {
      updateData.push({ range: `Confirmed!R${newRow}`, values: [[parsedRechgd]] });
    }

    if (isJobCosting) {
      updateData.push(
        { range: `Confirmed!F${newRow}`, values: [[resolvedStartStr]] },
        { range: `Confirmed!G${newRow}`, values: [[resolvedEndStr]] },
        { range: `Confirmed!I${newRow}`, values: [[parsedRev]] },
      );
      if (parsedDir > 0) {
        updateData.push({ range: `Confirmed!K${newRow}`, values: [[parsedDir]] });
      }
      const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newRow, { hasExplicitContractorCosts: parsedDir > 0 });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        updateData.push({ range: `Confirmed!${fCol}${newRow}`, values: [[fStr]] });
      }
    } else {
      updateData.push(
        { range: `Confirmed!AG${newRow}`, values: [[parsedRev]] },
        { range: `Confirmed!AH${newRow}`, values: [[parsedDir]] },
        { range: `Confirmed!AL${newRow}`, values: [[resolvedStartStr]] },
        { range: `Confirmed!AM${newRow}`, values: [[resolvedEndStr]] },
      );
    }

    let retainerPlan = null;
    if (isRetainer) {
      retainerPlan = buildRetainerChildRowsWritePlan({
        parentRowNum: newRow,
        client: invoice.client || "",
        jobName: jobName || invoice.job || "",
        monthlyRevenue: parsedRev,
        vat: vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"),
        startDate: formatSheetDate(startDate || invoice.sentDate),
        endDate: resolvedRetainerEndDate,
        b51TargetDay: tols?.retainerInvoiceDay || 28,
        defaultDaysToPay: clientDefaultDays,
        retainerDurationMode: tols?.retainerDurationMode || "Raw date rounding",
        initialInvoices: [
          {
            amount: parseFloat(invoice.amount) || 0,
            ref: invoice.invoiceNo || "",
            sentDate: formatSheetDate(invoice.sentDate),
            daysToPay: finalDaysToPay,
            status: canonicalizeInvoiceStatus(invoice.status) || "",
            ofWhichRechgd: invRechgd > 0 ? invRechgd : "",
            costMonth: invRechgd > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "",
          },
        ],
        confirmedTabTitle: "Confirmed",
      });
      if (retainerPlan.writeData.length > 0) {
        updateData.push(...retainerPlan.writeData);
      }
    } else {
      updateData.push(
        { range: `Confirmed!AP${newRow}`, values: [[parseFloat(invoice.amount) || 0]] },
        { range: `Confirmed!AQ${newRow}`, values: [[formatInvoiceRefForSheet(invoice.invoiceNo || "")]] },
        { range: `Confirmed!AR${newRow}`, values: [[formatSheetDate(invoice.sentDate)]] },
        { range: `Confirmed!AS${newRow}`, values: [[finalDaysToPay]] },
        { range: `Confirmed!AT${newRow}`, values: [[sanitizeFormulaInput(canonicalizeInvoiceStatus(invoice.status) || "")]] },
        ...(invRechgd > 0 ? [
          { range: `Confirmed!AU${newRow}`, values: [[invRechgd]] },
          { range: `Confirmed!AV${newRow}`, values: [[sanitizeFormulaInput(String(invoice.costMonth || "").trim())]] },
        ] : []),
      );
    }

    // Format / group FIRST while sheet is idle (<1s), then write cell values SECOND so formatting never waits behind formula recalculation
    if (retainerPlan?.rowsToCreate > 0) {
      await groupAndCollapseRetainerChildRows_(
        sheets,
        sheetIdClean,
        retainerPlan.startWriteRow,
        retainerPlan.endWriteRow,
        confirmedSheetMeta
      );
    }
    if (!isRetainer) {
      await resetInvoiceSlotFormatting_(sheets, sheetIdClean, "Confirmed", newRow, 1);
    }
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updateData,
        },
      })
    );

    const endClient = invoice?.client || "";
    const createdJob = jobName || invoice?.job || "Job";
    const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    if (invoice?.invoiceNo) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        invoiceNos: [invoice.invoiceNo],
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const logPromise = logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "INVOICES",
      action: "Job Created from Invoice",
      summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${newRow})`,
      details: {
        jobName: createdJob,
        endClient,
        clientName: tenantClient,
        invoiceNumber: invoice?.invoiceNo,
        amount: invoice?.amount,
        projectCode,
        revenue,
        row: newRow
      }
    }).catch(e => console.error("PMA log failed:", e));
    if (typeof waitUntil === "function") {
      try { waitUntil(logPromise); } catch (_) { }
    }

    memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);

    return res.status(200).json({ success: true, newRowNum: newRow, backgroundProvisioning: isRetainer });
  } catch (err) {
    console.error("❌ create_job_from_invoice error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleAddNewJob(req, res, sheets) {
  const { clientSheetId, tabName, jobData } = req.body;
  if (!clientSheetId || !jobData || !jobData.jobName) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or required job data" });
  }
  const addJobDateCheck = validateDateRange(jobData.startDate, jobData.endDate, {
    allowNoEndDate: Boolean(
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer" &&
      (jobData.noEndDate || isNoEndDateSentinel(jobData.endDate))
    ),
    requireStart: false,
    requireEnd: false,
  });
  if (!addJobDateCheck.valid) {
    return res.status(400).json({
      success: false,
      error: addJobDateCheck.error || "End date cannot be earlier than start date.",
    });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const targetTab = (jobData.status || tabName || "Confirmed") === "Pipeline" ? "Pipeline" : "Confirmed";
    const startRow = 2;

    const isConfirmedRetainer =
      targetTab === "Confirmed" &&
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer";
    const parsedVarTag = parseVariableRetainerTag(jobData.unevenSplit || jobData.splitStr);
    const isVarRetainerMode = Boolean(
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer" &&
      (jobData.isVariableRetainer || String(jobData.retainerMode || "").toLowerCase() === "variable" || parsedVarTag)
    );

    if (isConfirmedRetainer && isVarRetainerMode) {
      const varRes = await createVariableRetainerSeries_(sheets, {
        clientSheetId: sheetIdClean,
        masterSheetId: jobData.masterSheetId || req.body.masterSheetId,
        clientName: req.body.clientName || "",
        client: jobData.client || "",
        jobName: parsedVarTag?.seriesName || jobData.jobName || "",
        projectCode: jobData.projectCode || "",
        leadSource: jobData.leadSource || "",
        productLine: jobData.productLine || "",
        baseRevenue: parsedVarTag?.baseRev ?? (parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0),
        baseDirectCosts: parsedVarTag?.baseDC ?? (parseFloat(jobData.directCosts) || 0),
        vat: jobData.vat || "Yes",
        startDate: jobData.startDate,
        endDate: jobData.endDate,
        noEndDate: Boolean(jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        invoiceSendDay: jobData.invoiceSendDay ?? parsedVarTag?.sendDay ?? null,
        setDateConf: true,
      });
      if (!varRes.success) {
        return res.status(400).json({ success: false, error: varRes.error || "Failed to create variable retainer" });
      }
      const firstUi = varRes.createdRowsForUi?.[0] || {};
      return res.status(200).json({
        success: true,
        targetRow: varRes.firstRowNum,
        targetTab: "Confirmed",
        isVariableRetainer: true,
        childRowCount: varRes.monthCount,
        backgroundProvisioning: false,
        newJob: {
          id: `confirmed_${varRes.firstRowNum}`,
          tabName: "Confirmed",
          status: "Confirmed",
          client: jobData.client || "",
          jobName: firstUi.jobName || varRes.seriesName,
          projectCode: jobData.projectCode || "",
          copiedToConf: null,
          note: "",
          isVariableRetainer: true,
          varRetainerMeta: parseVariableRetainerTag(firstUi.unevenSplit),
          rows: [firstUi],
        },
        createdRows: varRes.createdRowsForUi,
      });
    }

    if (!isConfirmedRetainer && isVarRetainerMode && !parsedVarTag) {
      jobData.unevenSplit = formatVariableRetainerTag({
        seriesName: jobData.jobName || "",
        baseRev: parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0,
        baseDC: parseFloat(jobData.directCosts) || 0,
        endDate: jobData.endDate,
        noEndDate: Boolean(jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        sendDay: jobData.invoiceSendDay || 28,
      });
    }

    let targetMasterId = (jobData.masterSheetId || req.body.masterSheetId)
      ? (extractSheetIdFromUrl(jobData.masterSheetId || req.body.masterSheetId) || jobData.masterSheetId || req.body.masterSheetId)
      : null;

    if (!isConfirmedRetainer) {
      let fastTols = null;
      try {
        if (!targetMasterId && sheetIdClean) {
          targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName || jobData.client);
        }
        fastTols = await getToleranceValues(sheets, targetMasterId || sheetIdClean);
      } catch { }
      const directNewJob = await addNewJobDirect({
        clientSheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        targetTab,
        jobData,
        defaultDaysToPay: parseInt(fastTols?.defaultDaysToPay, 10) || 30,
        tolerances: fastTols,
      });
      if (directNewJob?.handled) {
        const endClient = jobData.client || "";
        const createdJob = jobData.jobName || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const summaryAdditions = [];
        if (jobData.unevenSplit || jobData.splitStr) summaryAdditions.push("custom revenue split");
        if (directNewJob.writtenInvoicesCount > 0) summaryAdditions.push(`${directNewJob.writtenInvoicesCount} invoice(s)`);
        if (directNewJob.writtenExpensesCount > 0) summaryAdditions.push(`${directNewJob.writtenExpensesCount} expense(s)`);
        const detailsExtra = summaryAdditions.length > 0 ? ` with ${summaryAdditions.join(" and ")}` : "";
        const bgNewJobLog = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: directNewJob.clientName || req.body.clientName || "",
          category: "JOB",
          action: "Job Created",
          summary: `Created new ${targetTab} job ${jobIdentifier} (£${parseFloat(jobData.revenue) || 0})${detailsExtra} (Row ${directNewJob.targetRow})`,
          details: {
            tabName: targetTab,
            row: directNewJob.targetRow,
            client: endClient,
            jobName: createdJob,
            projectCode: jobData.projectCode,
            revenue: jobData.revenue,
            directCosts: jobData.directCosts,
            vat: jobData.vat,
            projectRetainer: jobData.projectRetainer,
            productLine: jobData.productLine,
            leadSource: jobData.leadSource,
            startDate: jobData.startDate,
            endDate: jobData.endDate,
            likelihood: jobData.likelihood,
            invoicesCount: directNewJob.writtenInvoicesCount,
            expensesCount: directNewJob.writtenExpensesCount,
            clientName: directNewJob.clientName || req.body.clientName || "",
          },
        }).catch(e => console.error("PMA log failed:", e));
        try { waitUntil(bgNewJobLog); } catch (_) { }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`);
        invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directNewJob.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          targetRow: directNewJob.targetRow,
          targetTab: directNewJob.targetTab,
          childRowCount: directNewJob.childRowCount || 0,
          jobUuid: directNewJob.jobUuid || null,
          backgroundProvisioning: false,
          newJob: directNewJob.newJob,
        });
      }
    } else if (isConfirmedRetainer && !isVarRetainerMode) {
      const revPre = parseFloat(jobData.revenue) || 0;
      const dcPre = parseFloat(jobData.directCosts) || 0;
      const directFixedNew = await createFixedRetainerJobDirect({
        clientSheetId: sheetIdClean,
        masterSheetId: targetMasterId || "",
        clientName: req.body.clientName || "",
        client: jobData.client || "",
        jobName: jobData.jobName || "",
        projectCode: jobData.projectCode || "",
        leadSource: jobData.leadSource || "",
        productLine: jobData.productLine || "",
        dateConfirmed: jobData.dateConfirmed || new Date(),
        monthlyRevenue: revPre,
        monthlyDirectCosts: dcPre,
        rechargedExpenses: parseFloat(jobData.rechargedExpenses) || 0,
        vat: jobData.vat || "Yes",
        startDate: toSheetDateFormat(jobData.startDate),
        endDate: (jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate))
          ? toSheetDateFormat(jobData.endDate)
          : NO_END_DATE_SHEET_VALUE,
        noEndDate: Boolean(!jobData.endDate || jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        invoiceSendDay: jobData.invoiceSendDay ?? null,
        initialInvoices: Array.isArray(jobData.invoices) ? jobData.invoices : [],
        initialExpenses: Array.isArray(jobData.directExpenses) ? jobData.directExpenses : [],
        useJobCostingCols: true,
      });
      if (directFixedNew?.handled) {
        if (!directFixedNew.success) {
          return res.status(directFixedNew.statusCode || 400).json({ success: false, error: directFixedNew.error || "Failed creating retainer job" });
        }
        const endClient = jobData.client || "";
        const createdJob = jobData.jobName || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directFixedNew.clientName || req.body.clientName || "";
        const bgNewJobLog = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "JOB",
          action: "Job Created",
          summary: `Created new Confirmed job ${jobIdentifier} (£${revPre}) (Row ${directFixedNew.parentRowNum})`,
          details: {
            tabName: "Confirmed",
            row: directFixedNew.parentRowNum,
            client: endClient,
            jobName: createdJob,
            projectCode: jobData.projectCode,
            revenue: jobData.revenue,
            directCosts: jobData.directCosts,
            vat: jobData.vat,
            projectRetainer: jobData.projectRetainer,
            productLine: jobData.productLine,
            leadSource: jobData.leadSource,
            startDate: jobData.startDate,
            endDate: jobData.endDate,
            likelihood: "100%",
            clientName: tenantClient,
          },
        }).catch(e => console.error("PMA log failed:", e));
        try { waitUntil(bgNewJobLog); } catch (_) { }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directFixedNew.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        const parentUiRow = {
          rowNum: directFixedNew.parentRowNum,
          isParent: true,
          tabName: "Confirmed",
          note: "",
          client: sanitizeFormulaInput(jobData.client || ""),
          jobName: sanitizeFormulaInput(jobData.jobName || ""),
          projectCode: sanitizeFormulaInput(jobData.projectCode || ""),
          dateConf: toSheetDateFormat(jobData.dateConfirmed || new Date()),
          leadSrc: sanitizeFormulaInput(jobData.leadSource || ""),
          unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
          revenue: `£${revPre.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          directCosts: `£${dcPre.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          vat: sanitizeFormulaInput(jobData.vat || "Yes"),
          projectRetainer: "Retainer",
          prodLine: sanitizeFormulaInput(jobData.productLine || ""),
          startDate: toSheetDateFormat(jobData.startDate),
          endDate: (jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate))
            ? toSheetDateFormat(jobData.endDate)
            : NO_END_DATE_SHEET_VALUE,
          likelihood: "100%",
          copiedToConf: null,
          leftToInvoice: "",
          costsOutstanding: "",
          invoiceSlots: [1, 2, 3].map(n => ({ slotNum: n, amount: "", ref: "", sentDate: "", daysToPay: "", status: "", highlighted: false, note: "" })),
          expenseSlots: [1, 2, 3].map(n => ({ slotNum: n, description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: "", highlighted: false, note: "" })),
        };
        return res.status(200).json({
          success: true,
          targetRow: directFixedNew.parentRowNum,
          targetTab: "Confirmed",
          childRowCount: directFixedNew.childRowCount || 0,
          jobUuid: directFixedNew.jobUuid || null,
          backgroundProvisioning: false,
          newJob: {
            id: `confirmed_${directFixedNew.parentRowNum}`,
            jobUuid: directFixedNew.jobUuid || null,
            tabName: "Confirmed",
            status: "Confirmed",
            client: parentUiRow.client,
            jobName: parentUiRow.jobName,
            projectCode: parentUiRow.projectCode,
            copiedToConf: null,
            note: "",
            rows: [parentUiRow, ...(directFixedNew.childRowsForUi || [])],
          },
        });
      }
    }

    const [resp, metaResp, tols] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A1:CR5000`,
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      isConfirmedRetainer
        ? sheets.spreadsheets
          .get(
            {
              spreadsheetId: sheetIdClean,
              fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
            },
            { timeout: 8000, retry: false }
          )
          .catch(() => null)
        : Promise.resolve(null),
      (async () => {
        try {
          if (!targetMasterId && sheetIdClean) {
            targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName || jobData.client);
          }
          return await getToleranceValues(sheets, targetMasterId || sheetIdClean);
        } catch (e) {
          return null;
        }
      })(),
    ]);
    const allRows = resp.data.values || [];
    const confirmedSheetMeta = (metaResp?.data?.sheets || []).find(
      s => s.properties?.title === targetTab || s.properties?.title === "Confirmed"
    ) || null;

    const isConfTarget = targetTab === "Confirmed";
    // Step 1: Find the last row with active job data
    let lastJobRow = startRow - 1;
    for (let i = startRow - 1; i < allRows.length; i++) {
      const row = allRows[i] || [];
      const hasA = row[0] !== undefined && String(row[0]).trim() !== "";
      const hasB = row[1] !== undefined && String(row[1]).trim() !== "";
      const hasRech = isConfTarget && hasNonZeroMoney_(row[17]);
      const hasRev = row[32] !== undefined && String(row[32]).trim() !== "";
      const hasDates = (row[37] !== undefined && String(row[37]).trim() !== "") || (row[38] !== undefined && String(row[38]).trim() !== "");

      let hasSlotData = false;
      const maxInvCol = isConfTarget ? 61 : 59;
      for (let c = 41; c <= maxInvCol; c++) {
        if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
      }
      if (!hasSlotData) {
        for (let c = 75; c <= 95; c++) {
          if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
        }
      }

      if (hasA || hasB || hasRev || hasDates || hasSlotData || hasRech) {
        lastJobRow = i + 1; // 1-indexed
      }
    }

    // Step 2: Find the FIRST blank row beneath all existing jobs
    let targetRow = Math.max(startRow, lastJobRow + 1);
    const blankCheckCols = isConfTarget
      ? [0, 1, 2, 3, 4, 17, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 46, 47, 48, 55, 75, 82, 89]
      : [0, 1, 2, 3, 4, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 48, 55, 75, 82, 89];
    for (let r = lastJobRow; r < allRows.length; r++) {
      const row = allRows[r] || [];
      const isBlank = blankCheckCols.every(idx => {
        const v = row[idx];
        if (idx === 17) return !hasNonZeroMoney_(v);
        return v === undefined || v === null || String(v).trim() === "";
      });
      if (isBlank) {
        targetRow = r + 1; // 1-indexed
        break;
      }
    }

    const formatSheetDate = (dStr) => toSheetDateFormat(dStr);
    const isRetainerJob = String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer";
    const resolvedEndDate = isRetainerJob
      ? ((jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate)) ? formatSheetDate(jobData.endDate) : NO_END_DATE_SHEET_VALUE)
      : (isNoEndDateSentinel(jobData.endDate) ? NO_END_DATE_SHEET_VALUE : formatSheetDate(jobData.endDate));

    const isJobCosting = isJobCostingStyle({ headers: allRows?.[0] || [] });
    const parsedRev = parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0;
    const parsedDir = parseFloat(jobData.directCosts) || 0;
    const resolvedStartStr = formatSheetDate(jobData.startDate);

    const updateData = [
      { range: `${targetTab}!A${targetRow}`, values: [[sanitizeFormulaInput(jobData.client || "")]] },
      { range: `${targetTab}!B${targetRow}`, values: [[sanitizeFormulaInput(jobData.jobName || "")]] },
      { range: `${targetTab}!C${targetRow}`, values: [[sanitizeFormulaInput(jobData.projectCode || "")]] },
      { range: `${targetTab}!D${targetRow}`, values: [[formatSheetDate(jobData.dateConfirmed || jobData.dateAdded || new Date())]] },
      { range: `${targetTab}!E${targetRow}`, values: [[sanitizeFormulaInput(jobData.leadSource || "")]] },
      { range: `${targetTab}!AI${targetRow}`, values: [[sanitizeFormulaInput(jobData.vat || "Yes")]] },
      { range: `${targetTab}!AJ${targetRow}`, values: [[sanitizeFormulaInput(jobData.projectRetainer || "Project")]] },
      { range: `${targetTab}!AK${targetRow}`, values: [[sanitizeFormulaInput(jobData.productLine || "")]] },
    ];

    const parsedRechgd = isConfTarget ? (Math.round((parseFloat(jobData.rechargedExpenses) || 0) * 100) / 100) : 0;
    if (isConfTarget && jobData.rechargedExpenses !== undefined && String(jobData.rechargedExpenses).trim() !== "") {
      updateData.push({ range: `${targetTab}!R${targetRow}`, values: [[parsedRechgd]] });
    }

    if (isJobCosting) {
      updateData.push(
        { range: `${targetTab}!F${targetRow}`, values: [[resolvedStartStr]] },
        { range: `${targetTab}!G${targetRow}`, values: [[resolvedEndDate]] },
        { range: `${targetTab}!I${targetRow}`, values: [[parsedRev]] },
      );
      if (jobData.fixedVariable !== undefined) {
        updateData.push({ range: `${targetTab}!H${targetRow}`, values: [[sanitizeFormulaInput(jobData.fixedVariable || "")]] });
      }
      const hasExplicitContractor =
        (jobData.contractorCosts !== undefined && String(jobData.contractorCosts).trim() !== "") ||
        (jobData.contractorCosts === undefined && parsedDir > 0);
      if (hasExplicitContractor) {
        const cVal = jobData.contractorCosts !== undefined ? (parseFloat(jobData.contractorCosts) || 0) : parsedDir;
        updateData.push({ range: `${targetTab}!K${targetRow}`, values: [[cVal]] });
      }
      if (jobData.externalCosts !== undefined && String(jobData.externalCosts).trim() !== "") {
        updateData.push({ range: `${targetTab}!Q${targetRow}`, values: [[parseFloat(jobData.externalCosts) || 0]] });
      }
      if (jobData.propSuccFeePct !== undefined && String(jobData.propSuccFeePct).trim() !== "") {
        let rVal = parseFloat(String(jobData.propSuccFeeRec).replace(/%/g, ""));
        if (!isNaN(rVal)) {
          if (rVal > 1) rVal = rVal / 100;
          updateData.push({ range: `${targetTab}!V${targetRow}`, values: [[rVal]] });
        }
      }
      if (jobData.invNo !== undefined) {
        updateData.push({ range: `${targetTab}!AB${targetRow}`, values: [[sanitizeFormulaInput(jobData.invNo || "")]] });
      }
      const jcFormulas = getJobCostingRowFormulasLetterMap(targetTab, targetRow, { hasExplicitContractorCosts: hasExplicitContractor });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        updateData.push({ range: `${targetTab}!${fCol}${targetRow}`, values: [[fStr]] });
      }
    } else {
      updateData.push(
        { range: `${targetTab}!AG${targetRow}`, values: [[parseFloat(jobData.revenue) || 0]] },
        { range: `${targetTab}!AH${targetRow}`, values: [[parsedDir]] },
        { range: `${targetTab}!AL${targetRow}`, values: [[resolvedStartStr]] },
        { range: `${targetTab}!AM${targetRow}`, values: [[resolvedEndDate]] },
      );
    }

    if (jobData.unevenSplit || jobData.splitStr) {
      const splitVal = sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || "");
      if (splitVal) {
        if (String(splitVal).trim().toLowerCase().startsWith("[split]")) {
          const splitAllowed = await isClientUnevenSplitEnabled_(sheets, sheetIdClean);
          if (!splitAllowed) {
            return res.status(400).json({
              success: false,
              error: "Uneven revenue splits are not enabled for this client.",
            });
          }
        }
        updateData.push({ range: `${targetTab}!AE${targetRow}`, values: [[splitVal]] });
      }
    }

    if (targetTab === "Pipeline" && jobData.likelihood !== undefined && jobData.likelihood !== null && jobData.likelihood !== "") {
      const normalizedL = normalizeLikelihoodInput(jobData.likelihood);
      if (normalizedL) {
        updateData.push({ range: `${targetTab}!AN${targetRow}`, values: [[normalizedL]] });
      }
    }

    // Read client's default days to pay from DataChgAlert!B52 (Master Sheet)
    let clientDefaultDays = 30;
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    if (!isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
      clientDefaultDays = b52Val;
    }

    // Invoice Slots - skipped on parent row for Confirmed Retainers (handled on child rows in background)
    const invoiceSlotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    };
    const finalInvoicesList = [];
    let writtenInvoicesCount = 0;
    if (!isConfirmedRetainer && jobData.invoices && Array.isArray(jobData.invoices)) {
      jobData.invoices.forEach((inv, idx) => {
        const amt = parseFloat(inv.amount) || 0;
        const rechAmt = isConfTarget ? (Math.round((parseFloat(inv.ofWhichRechgd) || 0) * 100) / 100) : 0;
        const costMonth = (isConfTarget && rechAmt > 0) ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
        const ref = formatInvoiceRefForSheet(inv.invoiceNo || "");
        const sent = formatSheetDate(inv.sentDate);
        let days = clientDefaultDays;
        if (inv.daysToPay !== undefined && inv.daysToPay !== null && inv.daysToPay !== "") {
          const sDays = String(inv.daysToPay).trim();
          if (!/^[0-9]{4}[-/]/.test(sDays) && !/[A-Za-z]{3}/.test(sDays)) {
            const p = parseInt(sDays.replace(/[^\d-]/g, ""), 10);
            if (!isNaN(p) && p >= 0 && p <= 365) days = p;
          }
        }
        const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status) || "");
        if (amt > 0 || rechAmt > 0 || ref || sent || st) {
          writtenInvoicesCount++;
          const rowOffset = inv.rowOffset !== undefined ? inv.rowOffset : Math.floor(idx / 3);
          const slotNum = inv.slotNum || ((idx % 3) + 1);
          finalInvoicesList.push({ rowOffset, slotNum, amt, ref, sent, days, st, ofWhichRechgd: rechAmt, costMonth });
        }
      });
    }

    const isPipelineFixedRetainer =
      !isConfTarget &&
      isRetainerJob &&
      !parseVariableRetainerTag(jobData.unevenSplit || jobData.splitStr);

    const billableRev = Math.round(((parseFloat(jobData.revenue ?? jobData.jobRevenue) || 0) + parsedRechgd) * 100) / 100;
    if (!isConfirmedRetainer && writtenInvoicesCount === 0 && billableRev > 0) {
      const feeRev = parseFloat(jobData.revenue ?? jobData.jobRevenue) || 0;
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      if (isPipelineFixedRetainer) {
        const retInvDay = parseInt(tols?.retainerInvoiceDay, 10) > 0 ? parseInt(tols.retainerInvoiceDay, 10) : 28;
        const baseD = startDate instanceof Date && !isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let invDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retInvDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (invDate < curMonthStart) invDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: invDate, amt: feeRev }];
      } else {
        allocations = feeRev > 0
          ? calculateRevenueSplit(feeRev, tols?.invoiceLogicMode || "50-50", startDate, endDate, tols?.retainerInvoiceDay || 28, 0)
          : [{ date: endDate || startDate, amt: 0 }];
      }
      if (parsedRechgd > 0 && allocations.length > 0) {
        allocations[allocations.length - 1].amt = Math.round(((allocations[allocations.length - 1].amt || 0) + parsedRechgd) * 100) / 100;
      }

      allocations.forEach((alloc, idx) => {
        writtenInvoicesCount++;
        const autoRef = generateAutoPlaceholderRef_("PLACE-INV");
        const sent = toSheetDateFormat(alloc.date);
        const rowOffset = Math.floor(idx / 3);
        const slotNum = (idx % 3) + 1;
        const isLast = idx === allocations.length - 1;
        finalInvoicesList.push({
          rowOffset,
          slotNum,
          amt: alloc.amt,
          ref: autoRef,
          sent,
          days: clientDefaultDays,
          st: "",
          ofWhichRechgd: (isConfTarget && isLast && parsedRechgd > 0) ? parsedRechgd : 0,
          costMonth: "",
        });
      });
    }

    // Expense / Direct Cost Slots
    const expenseSlotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
    };
    const finalExpensesList = [];
    let writtenExpensesCount = 0;
    if (jobData.expenses && Array.isArray(jobData.expenses)) {
      jobData.expenses.forEach((exp, idx) => {
        const desc = sanitizeFormulaInput(exp.description || "");
        const amt = parseFloat(exp.amount) || 0;
        const vatVal = sanitizeFormulaInput(exp.vat || "No");
        const dt = formatSheetDate(exp.date);
        let dp = clientDefaultDays;
        if (exp.daysToPay !== undefined && exp.daysToPay !== null && exp.daysToPay !== "") {
          const sDp = String(exp.daysToPay).trim();
          if (!/^[0-9]{4}[-/]/.test(sDp) && !/[A-Za-z]{3}/.test(sDp)) {
            const p = parseInt(sDp.replace(/[^\d-]/g, ""), 10);
            if (!isNaN(p) && p >= 0 && p <= 365) dp = p;
          }
        }
        const st = sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status) || "");
        const txId = sanitizeFormulaInput(exp.transactionId || "");
        if (amt > 0 || desc || dt || txId) {
          writtenExpensesCount++;
          const rowOffset = exp.rowOffset !== undefined ? exp.rowOffset : Math.floor(idx / 3);
          const slotNum = exp.slotNum || ((idx % 3) + 1);
          finalExpensesList.push({ rowOffset, slotNum, desc, amt, vatVal, dt, dp, st, txId });
        }
      });
    }

    if (!isConfirmedRetainer && writtenExpensesCount === 0 && (parseFloat(jobData.directCosts) || 0) > 0) {
      const dc = parseFloat(jobData.directCosts) || 0;
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      let placeholderDesc = "Placeholder - Direct cost";
      if (isPipelineFixedRetainer) {
        const retExpDay = parseInt(tols?.retainerExpenseDay, 10) > 0 ? parseInt(tols.retainerExpenseDay, 10) : 28;
        const baseD = startDate instanceof Date && !isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let expDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retExpDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (expDate < curMonthStart) expDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: expDate, amt: dc }];
        placeholderDesc = "Placeholder Entry - Retainer Direct Cost";
      } else {
        allocations = calculateRevenueSplit(dc, tols?.expenseLogicMode || "100 at start", startDate, endDate, tols?.retainerExpenseDay || 28, 0);
      }

      allocations.forEach((alloc, idx) => {
        writtenExpensesCount++;
        const autoId = generateAutoPlaceholderRef_("PLACE-EXP");
        const dt = toSheetDateFormat(alloc.date);
        const rowOffset = Math.floor(idx / 3);
        const slotNum = (idx % 3) + 1;
        finalExpensesList.push({ rowOffset, slotNum, desc: placeholderDesc, amt: alloc.amt, vatVal: sanitizeFormulaInput(jobData.vat || "Yes"), dt, dp: clientDefaultDays, st: "", txId: autoId });
      });
    }

    // Determine child rows needed for overflow invoices/expenses (more than 3 of either)
    const maxInvRowOffset = finalInvoicesList.reduce((max, i) => Math.max(max, i.rowOffset), 0);
    const maxExpRowOffset = finalExpensesList.reduce((max, e) => Math.max(max, e.rowOffset), 0);
    const nonRetainerChildRowsCount = isConfirmedRetainer ? 0 : Math.max(maxInvRowOffset, maxExpRowOffset, 0);

    if (nonRetainerChildRowsCount > 0) {
      for (let c = 1; c <= nonRetainerChildRowsCount; c++) {
        const cRow = targetRow + c;
        updateData.push(
          { range: `${targetTab}!A${cRow}`, values: [[sanitizeFormulaInput(jobData.client || "")]] },
          { range: `${targetTab}!B${cRow}`, values: [[sanitizeFormulaInput(jobData.jobName || "")]] },
          { range: `${targetTab}!AI${cRow}`, values: [[sanitizeFormulaInput(jobData.vat || "Yes")]] }
        );
      }
    }

    for (const inv of finalInvoicesList) {
      const rNum = targetRow + inv.rowOffset;
      const sCols = invoiceSlotCols[inv.slotNum];
      if (sCols) {
        updateData.push(
          { range: `${targetTab}!${sCols.a}${rNum}`, values: [[inv.amt]] },
          { range: `${targetTab}!${sCols.ref}${rNum}`, values: [[inv.ref]] },
          { range: `${targetTab}!${sCols.sent}${rNum}`, values: [[inv.sent]] },
          { range: `${targetTab}!${sCols.days}${rNum}`, values: [[inv.days]] },
          { range: `${targetTab}!${sCols.st}${rNum}`, values: [[inv.st]] },
          ...(isConfTarget && inv.ofWhichRechgd > 0 ? [
            { range: `${targetTab}!${sCols.rech}${rNum}`, values: [[inv.ofWhichRechgd]] },
            { range: `${targetTab}!${sCols.cm}${rNum}`, values: [[inv.costMonth || ""]] },
          ] : []),
        );
      }
    }

    for (const exp of finalExpensesList) {
      const rNum = targetRow + exp.rowOffset;
      const eCols = expenseSlotCols[exp.slotNum];
      if (eCols) {
        updateData.push(
          { range: `${targetTab}!${eCols.d}${rNum}`, values: [[exp.desc]] },
          { range: `${targetTab}!${eCols.a}${rNum}`, values: [[exp.amt]] },
          { range: `${targetTab}!${eCols.v}${rNum}`, values: [[exp.vatVal]] },
          { range: `${targetTab}!${eCols.dt}${rNum}`, values: [[exp.dt]] },
          { range: `${targetTab}!${eCols.dp}${rNum}`, values: [[exp.dp]] },
          { range: `${targetTab}!${eCols.st}${rNum}`, values: [[exp.st]] },
          { range: `${targetTab}!${eCols.id}${rNum}`, values: [[exp.txId]] }
        );
      }
    }

    let retainerPlan = null;
    if (isConfirmedRetainer) {
      retainerPlan = buildRetainerChildRowsWritePlan({
        parentRowNum: targetRow,
        client: jobData.client || "",
        jobName: jobData.jobName || "",
        monthlyRevenue: parseFloat(jobData.revenue) || 0,
        vat: jobData.vat || "Yes",
        startDate: formatSheetDate(jobData.startDate),
        endDate: resolvedEndDate,
        b51TargetDay: tols?.retainerInvoiceDay || 28,
        defaultDaysToPay: clientDefaultDays,
        retainerDurationMode: tols?.retainerDurationMode || "Raw date rounding",
        initialInvoices: Array.isArray(jobData.invoices) ? jobData.invoices : [],
        confirmedTabTitle: targetTab,
      });
      if (retainerPlan.writeData.length > 0) {
        updateData.push(...retainerPlan.writeData);
      }
    }

    // Group FIRST while sheet is idle (<1s), then write cell values SECOND so grouping never waits behind formula recalculation
    if (retainerPlan?.rowsToCreate > 0) {
      await groupAndCollapseRetainerChildRows_(
        sheets,
        sheetIdClean,
        retainerPlan.startWriteRow,
        retainerPlan.endWriteRow,
        confirmedSheetMeta
      );
    } else if (nonRetainerChildRowsCount > 0) {
      try {
        await groupAndCollapseRetainerChildRows_(
          sheets,
          sheetIdClean,
          targetRow + 1,
          targetRow + nonRetainerChildRowsCount,
          confirmedSheetMeta
        );
      } catch (gErr) {
        console.warn("Non-retainer child row grouping warning:", gErr.message);
      }
    }
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updateData,
        },
      })
    );

    const endClient = jobData.client || "";
    const createdJob = jobData.jobName || "Job";
    const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;

    const summaryAdditions = [];
    if (jobData.unevenSplit || jobData.splitStr) summaryAdditions.push("custom revenue split");
    if (writtenInvoicesCount > 0) summaryAdditions.push(`${writtenInvoicesCount} invoice(s)`);
    if (writtenExpensesCount > 0) summaryAdditions.push(`${writtenExpensesCount} expense(s)`);
    const detailsExtra = summaryAdditions.length > 0 ? ` with ${summaryAdditions.join(" and ")}` : "";

    const logPromise = (async () => {
      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "JOB",
        action: "Job Created",
        summary: `Created new ${targetTab} job ${jobIdentifier} (£${parseFloat(jobData.revenue) || 0})${detailsExtra} (Row ${targetRow})`,
        details: {
          tabName: targetTab,
          row: targetRow,
          client: endClient,
          jobName: createdJob,
          projectCode: jobData.projectCode,
          revenue: jobData.revenue,
          directCosts: jobData.directCosts,
          vat: jobData.vat,
          projectRetainer: jobData.projectRetainer,
          productLine: jobData.productLine,
          leadSource: jobData.leadSource,
          startDate: jobData.startDate,
          endDate: jobData.endDate,
          likelihood: jobData.likelihood,
          invoicesCount: writtenInvoicesCount,
          expensesCount: writtenExpensesCount,
          clientName: tenantClient
        }
      });
    })().catch(e => console.error("PMA log failed:", e));
    if (typeof waitUntil === "function") {
      try { waitUntil(logPromise); } catch (_) { }
    }

    // Clear any deleted_job_rows tombstones and invalidate PMA job caches immediately so the new job is visible right away
    memoryCache.del(`deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`);
    invalidatePmaClientCache(sheetIdClean, targetMasterId, ["jobs", "invoices", "retainers", "cash"]).catch(() => { });

    const formattedDateConf = formatSheetDate(jobData.dateConfirmed || jobData.dateAdded || new Date());
    const formattedStartDate = formatSheetDate(jobData.startDate);
    const formattedRev = parseFloat(jobData.revenue) || 0;
    const formattedDc = parseFloat(jobData.directCosts) || 0;
    const formattedVat = sanitizeFormulaInput(jobData.vat || "Yes");
    const formattedType = sanitizeFormulaInput(jobData.projectRetainer || "Project");
    const formattedProdLine = sanitizeFormulaInput(jobData.productLine || "");
    const formattedLeadSrc = sanitizeFormulaInput(jobData.leadSource || "");
    const formattedCode = sanitizeFormulaInput(jobData.projectCode || "");
    const formattedClient = sanitizeFormulaInput(jobData.client || "");
    const formattedJobName = sanitizeFormulaInput(jobData.jobName || "");
    const formattedLikelihood = targetTab === "Pipeline"
      ? (normalizeLikelihoodInput(jobData.likelihood) || "50%")
      : "100%";

    const totalInvoicedAmt = finalInvoicesList.reduce((sum, i) => sum + (parseFloat(i.amt) || 0), 0);
    const totalExpensesAmt = finalExpensesList.reduce((sum, e) => sum + (parseFloat(e.amt) || 0), 0);

    const nonRetainerRows = [];
    for (let rIdx = 0; rIdx <= nonRetainerChildRowsCount; rIdx++) {
      const thisRowNum = targetRow + rIdx;
      const isParent = rIdx === 0;

      const rowInvoices = finalInvoicesList.filter(i => i.rowOffset === rIdx);
      const rowExpenses = finalExpensesList.filter(e => e.rowOffset === rIdx);

      const invoiceSlots = [1, 2, 3].map(n => {
        const inv = rowInvoices.find(i => i.slotNum === n);
        return {
          slotNum: n,
          amount: inv?.amt ? `£${parseFloat(inv.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          ref: inv?.ref || "",
          sentDate: inv?.sent || "",
          daysToPay: inv?.days !== undefined ? String(inv.days) : "",
          status: inv?.st ? canonicalizeInvoiceStatus(inv.st) : "",
          ofWhichRechgd: isConfTarget && inv?.ofWhichRechgd > 0 ? `£${parseFloat(inv.ofWhichRechgd).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          costMonth: isConfTarget && inv?.ofWhichRechgd > 0 ? (inv?.costMonth || "") : "",
          highlighted: false,
          note: ""
        };
      });

      const expenseSlots = [1, 2, 3].map(n => {
        const exp = rowExpenses.find(e => e.slotNum === n);
        return {
          slotNum: n,
          description: exp?.desc || "",
          amount: exp?.amt ? `£${parseFloat(exp.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          vat: exp?.vatVal || "",
          date: exp?.dt || "",
          daysToPay: exp?.dp !== undefined ? String(exp.dp) : "",
          status: exp?.st ? canonicalizeExpenseStatus(exp.st) : "",
          transactionId: exp?.txId || "",
          highlighted: false,
          note: ""
        };
      });

      if (isParent) {
        nonRetainerRows.push({
          rowNum: thisRowNum,
          isParent: true,
          tabName: targetTab,
          note: "",
          client: formattedClient,
          jobName: formattedJobName,
          projectCode: formattedCode,
          dateConf: formattedDateConf,
          leadSrc: formattedLeadSrc,
          unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
          rechargedExpenses: isConfTarget && parsedRechgd > 0 ? `£${parsedRechgd.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          revenue: `£${formattedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          directCosts: `£${formattedDc.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          vat: formattedVat,
          projectRetainer: formattedType,
          prodLine: formattedProdLine,
          startDate: formattedStartDate,
          endDate: resolvedEndDate,
          likelihood: formattedLikelihood,
          copiedToConf: targetTab === "Pipeline" ? "" : null,
          leftToInvoice: `£${Math.max(0, (formattedRev + parsedRechgd) - totalInvoicedAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          costsOutstanding: `£${Math.max(0, formattedDc - totalExpensesAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          invoiceSlots,
          expenseSlots,
        });
      } else {
        nonRetainerRows.push({
          rowNum: thisRowNum,
          isParent: false,
          tabName: targetTab,
          note: "",
          client: formattedClient,
          jobName: formattedJobName,
          projectCode: formattedCode,
          vat: formattedVat,
          invoiceSlots,
          expenseSlots,
        });
      }
    }

    const newJob = {
      id: `${targetTab.toLowerCase()}_${targetRow}`,
      tabName: targetTab,
      status: targetTab,
      client: formattedClient,
      jobName: formattedJobName,
      projectCode: formattedCode,
      copiedToConf: targetTab === "Pipeline" ? "" : null,
      note: "",
      rows: isConfirmedRetainer
        ? [
          {
            rowNum: targetRow,
            isParent: true,
            tabName: targetTab,
            note: "",
            client: formattedClient,
            jobName: formattedJobName,
            projectCode: formattedCode,
            dateConf: formattedDateConf,
            leadSrc: formattedLeadSrc,
            unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
            revenue: `£${formattedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            directCosts: `£${formattedDc.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            vat: formattedVat,
            projectRetainer: formattedType,
            prodLine: formattedProdLine,
            startDate: formattedStartDate,
            endDate: resolvedEndDate,
            likelihood: formattedLikelihood,
            copiedToConf: targetTab === "Pipeline" ? "" : null,
            leftToInvoice: "",
            costsOutstanding: "",
            invoiceSlots: [1, 2, 3].map(n => ({
              slotNum: n,
              amount: "",
              ref: "",
              sentDate: "",
              daysToPay: "",
              status: "",
              highlighted: false,
              note: ""
            })),
            expenseSlots: [1, 2, 3].map(n => ({
              slotNum: n,
              description: "",
              amount: "",
              vat: "",
              date: "",
              daysToPay: "",
              status: "",
              transactionId: "",
              highlighted: false,
              note: ""
            })),
          },
          ...(retainerPlan?.childRowsForUi || []),
        ]
        : nonRetainerRows
    };

    return res.status(200).json({
      success: true,
      targetRow,
      targetTab,
      childRowCount: retainerPlan?.rowsToCreate || 0,
      backgroundProvisioning: false,
      newJob,
    });
  } catch (err) {
    console.error("❌ add_new_job error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export function computeOutgoingsDefaultDates_(headerStr, recTimingStr, payTimingStr) {
  const mNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mMatch = String(headerStr || "").trim().match(/([A-Za-z]{3})[\s\-]*(\d{2,4})/);
  if (!mMatch) return { rec: "", pay: "", monthTag: "" };
  const mIdx = mNames.findIndex(m => m.toLowerCase() === mMatch[1].toLowerCase());
  let yr = parseInt(mMatch[2], 10);
  if (yr < 100) yr += 2000;
  if (mIdx === -1 || isNaN(yr)) return { rec: "", pay: "", monthTag: "" };
  const baseDate = new Date(yr, mIdx, 1);
  const today = new Date();
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

  const recDate = new Date(yr, mIdx, 1);
  if (String(recTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    recDate.setMonth(recDate.getMonth() + 1);
  }
  recDate.setDate(5);
  if (recDate < currentMonthStart) {
    recDate.setFullYear(today.getFullYear(), today.getMonth(), 5);
  }

  const payDate = new Date(yr, mIdx, 1);
  if (String(payTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    payDate.setMonth(payDate.getMonth() + 1);
  }
  payDate.setDate(28);
  if (payDate < currentMonthStart) {
    const targetPayMonth = today.getDate() > 20 ? today.getMonth() + 1 : today.getMonth();
    payDate.setFullYear(today.getFullYear(), targetPayMonth, 28);
  }

  const fmt = (d) => `${d.getDate()}-${mNames[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  return {
    rec: fmt(recDate),
    pay: fmt(payDate),
    monthTag: `${mNames[baseDate.getMonth()]}-${String(baseDate.getFullYear()).slice(-2)}`
  };
}

export function sanitizeOutgNotesVal_(val) {
  return typeof val === "string" && /^[\s'’]*[=+\-@]/.test(val)
    ? "'" + val.replace(/^[\s'’]+/, "")
    : String(val || "");
}

export function buildUpdatedCosNote_(cosCell, hCellStr, cosInvTiming, cosPayTiming, colLetter) {
  if (!cosCell) return null;
  const cosVal = typeof cosCell.effectiveValue?.numberValue === "number"
    ? cosCell.effectiveValue.numberValue
    : parseFloat(String(cosCell.formattedValue || "").replace(/[^0-9.-]/g, "")) || 0;
  const existingCosNote = cosCell.note || "";
  const cosEst = computeOutgoingsDefaultDates_(hCellStr, cosInvTiming, cosPayTiming);
  if (Math.abs(cosVal) <= 0.001) {
    return existingCosNote ? "" : null;
  }
  if (existingCosNote.includes("{Amt:")) {
    let updated = existingCosNote.replace(/\{Amt:\s*[^}]*\}/, `{Amt: ${cosVal.toFixed(2)}}`);
    if (cosEst.rec) updated = updated.replace(/\{Rec date:\s*\}/g, `{Rec date: ${cosEst.rec}}`);
    if (cosEst.pay) updated = updated.replace(/\{Pay date:\s*\}/g, `{Pay date: ${cosEst.pay}}`);
    return updated;
  }
  const cosPrefix = cosEst.monthTag ? `PLACE-EXP-${cosEst.monthTag}-Makin-` : `PLACE-EXP-${colLetter}-Makin-`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `{App ID: ${cosPrefix}${rand}}{Amt: ${cosVal.toFixed(2)}}{Status: }{Rec date: ${cosEst.rec}}{Pay date: ${cosEst.pay}}{Description: Placeholder Entry - Making up CoS}`;
}

export async function resolveMasterIdForOutgoings_(sheets, sheetIdClean, tenantClient, explicitMasterSheetId) {
  let targetMasterId = explicitMasterSheetId ? (extractSheetIdFromUrl(explicitMasterSheetId) || explicitMasterSheetId) : null;
  if (!targetMasterId) {
    try {
      const { clientsArray } = await getAllClients(sheets);
      const clients = clientsArray || [];
      const found = clients.find(c =>
        (tenantClient && c.clientName && c.clientName.toLowerCase() === tenantClient.toLowerCase()) ||
        extractSheetIdFromUrl(c.clientSheetId) === sheetIdClean ||
        extractSheetIdFromUrl(c.masterSheetId) === sheetIdClean
      );
      if (found?.masterSheetId) {
        targetMasterId = extractSheetIdFromUrl(found.masterSheetId) || found.masterSheetId;
      }
    } catch (lookupErr) {
      console.warn("Could not resolve masterSheetId in outgoings note update:", lookupErr.message);
    }
  }
  return targetMasterId;
}

export async function syncOutgNotesAndTriggerRefresh_(sheets, { sheetIdClean, targetMasterId, tenantClient, outgNotesData }) {
  const supaCtxPromise = targetMasterId
    ? resolveSupabaseSheetContext({ clientName: tenantClient, spreadsheetId: targetMasterId }).catch(() => null)
    : Promise.resolve(null);

  const clientOutgNotesWrite = sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: sheetIdClean,
    _skipFormulaRecompute: true,
    _deferBackgroundRecompute: true,
    requestBody: {
      valueInputOption: "RAW",
      data: outgNotesData,
    },
  }).catch(() => { });

  const [supaCtx] = await Promise.all([supaCtxPromise, clientOutgNotesWrite]);
  const isNativeMaster = Boolean(
    supaCtx &&
    supaCtx.masterMode === "supabase" &&
    supaCtx.masterComputeMode === "native"
  );

  // In native master mode, OutgNotes is read directly from relational Contractor/Outgoings tables
  // and DirComp is refreshed at the end of the background client formula cascade, so writing a legacy
  // Master OutgNotes grid or kicking off a duplicate full 11-tab comparison run is redundant.
  if (targetMasterId && !isNativeMaster) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: targetMasterId,
      requestBody: {
        valueInputOption: "RAW",
        data: outgNotesData,
      },
    }).catch((e) => console.warn("Failed to write to Master OutgNotes:", e.message));

    const refreshPromise = (supaCtx && supaCtx.masterMode === "supabase")
      ? recomputeClientComparisonsInSupabase(sheets, supaCtx.clientName || tenantClient).catch((e) =>
        console.warn("Background refreshOutgoings call failed:", e.message)
      )
      : (() => {
        const cronSecret = process.env.CRON_SECRET || process.env.AGENT_TRIGGER_SECRET || "";
        const acWebAppUrl = (
          process.env.AUTOMATION_COMMANDER_WEBAPP_URL ||
          "https://script.google.com/macros/s/AKfycbzVvLSDtqWj3aHcn0UV9VPCybNm82sBNWynMo1-bMpvs3NzerPZXWkrpPJvVHaqDwwy/exec"
        ).trim();
        if (cronSecret && acWebAppUrl) {
          return postGasWebAppLocked(acWebAppUrl, {
            action: "refreshOutgoings",
            clientSheetId: sheetIdClean,
            masterSheetId: targetMasterId,
            secret: cronSecret,
          }).catch((e) => console.warn("Background refreshOutgoings call failed:", e.message));
        }
        return Promise.resolve();
      })();
    try {
      waitUntil(refreshPromise);
    } catch (_) { }
  }
}

export function cleanNoteBlockField_(val) {
  return String(val == null ? "" : val).replace(/[{}\r\n]/g, " ").trim();
}

function isEditableOutgoingsNoteRow_(r, user, allowMakingUpCos = false) {
  if (allowMakingUpCos && r === 111) return true;
  if (r >= 13 && r <= 110) return true;
  if (r >= 126 && r <= 224) return true;
  if ((r === 117 || r === 118 || r === 119) && canViewSalariesAndDividends(user)) {
    return true;
  }
  return false;
}

export async function handleUpdateOutgoingNote(req, res, sheets) {
  const { clientSheetId, sheetRow, colLetter, blocks, topNote } = req.body;
  if (!clientSheetId || !sheetRow || !colLetter) return res.status(400).json({ success: false, error: "Missing required fields" });
  const parsedRow = parseInt(sheetRow, 10);
  const cleanColLetter = String(colLetter).trim().toUpperCase();
  if (isNaN(parsedRow) || parsedRow < 13 || parsedRow > 238 || !/^[E-Z]$|^A[A-Z]$/.test(cleanColLetter)) {
    return res.status(400).json({ success: false, error: "Invalid entry row or column" });
  }
  const colIdx0 = colLetterToNum(cleanColLetter) - 1;
  const isMonthlyCol = (colIdx0 >= 6 && colIdx0 <= 17) || (colIdx0 >= 21 && colIdx0 <= 32) || (colIdx0 >= 36 && colIdx0 <= 47);
  if (!isMonthlyCol) {
    return res.status(400).json({ success: false, error: "Invalid monthly column" });
  }
  const sessionUser = getSessionUser(req);
  if (!canViewSalariesAndDividends(sessionUser) && ((parsedRow >= 115 && parsedRow <= 123) || (parsedRow >= 230 && parsedRow <= 238))) {
    return res.status(403).json({ success: false, error: "Forbidden: Access to salary and dividend rows is restricted." });
  }
  if (!isEditableOutgoingsNoteRow_(parsedRow, sessionUser, true)) {
    return res.status(400).json({ success: false, error: "Selected row is not editable." });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directOut = await updateOutgoingNoteDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      contractorName: req.body.contractorName || "",
      sheetRow: parsedRow,
      outgoingItemUuid: req.body.outgoingItemUuid || req.body.outgoingItemId || null,
      colLetter: cleanColLetter,
      periodYm: req.body.periodYm || req.body.monthKey || "",
      blocks,
      topNote,
      isAdmin: Boolean(sessionUser?.isAdmin),
    });
    if (directOut?.handled) {
      const contractorIdentifier = directOut.contractorName
        ? `"${directOut.contractorName}" (${directOut.cellRef})`
        : directOut.cellRef;
      const noteAssignedAppIds = (blocks || []).map((b) => b?.appId || b?.transactionId).filter(Boolean);
      const bgDirectNoteLog = logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directOut.clientName,
        category: "EXPENSES",
        action: "Outgoing Note Updated",
        summary: `Updated outgoings note for ${contractorIdentifier} (${directOut.blockCount} item${directOut.blockCount !== 1 ? "s" : ""}, Total: £${Number(directOut.cellTotal || 0).toFixed(2)})`,
        details: {
          vendor: directOut.contractorName,
          cellRef: directOut.cellRef,
          sheetRow: directOut.sheetRow,
          colLetter: directOut.colLetter,
          itemCount: directOut.blockCount,
          total: directOut.cellTotal,
          clientName: directOut.clientName,
        },
      }).catch((e) => console.error("PMA log failed:", e));
      try { waitUntil(bgDirectNoteLog); } catch (_) { }

      await Promise.all([
        noteAssignedAppIds.length > 0
          ? resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: directOut.clientName,
            expenseIds: noteAssignedAppIds,
            sessionId: req.body.sessionId || null,
          }).catch(() => { })
          : Promise.resolve(),
        invalidatePmaClientCache(
          sheetIdClean,
          req.body.masterSheetId || directOut.masterSheetId || null,
          ["outgoings", "views", "cash"]
        ).catch(() => { }),
      ]);

      return res.status(200).json({
        success: true,
        ...(sessionUser?.isAdmin ? { cellRef: directOut.cellRef } : {}),
        blockCount: directOut.blockCount,
        cellTotal: directOut.cellTotal,
        ...(directOut.updatedCosCell ? { updatedCosCell: directOut.updatedCosCell } : {}),
      });
    }

    let finalTopNote = typeof topNote === "string" ? topNote.trim() : "";
    if (topNote === undefined) {
      try {
        const existingNoteResp = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges: [`Outgoings!${colLetter}${sheetRow}`],
            includeGridData: true,
            fields: "sheets.data.rowData.values.note",
          })
        );
        const curNote = existingNoteResp.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0]?.note || "";
        const firstIdx = curNote.indexOf("{App ID:");
        if (firstIdx !== -1) {
          finalTopNote = curNote.substring(0, firstIdx).trim();
        } else if (!curNote.includes("{")) {
          finalTopNote = curNote.trim();
        }
      } catch (e) { }
    }

    let resolvedBlocks = blocks || [];
    const hasBlankPlaceholderDates = resolvedBlocks.some(b => {
      const idUpper = String(b.appId || "").toUpperCase();
      const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
      return isPl && (!b.recDate || !b.payDate);
    });
    if (hasBlankPlaceholderDates) {
      try {
        const metaResp = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: [`Outgoings!${colLetter}1`, `Outgoings!C${sheetRow}:D${sheetRow}`],
            valueRenderOption: "FORMATTED_VALUE"
          })
        );
        const hStr = metaResp.data.valueRanges?.[0]?.values?.[0]?.[0] || "";
        const rowTimings = metaResp.data.valueRanges?.[1]?.values?.[0] || [];
        const est = computeOutgoingsDefaultDates_(hStr, rowTimings[0] || "Curr", rowTimings[1] || "Curr");
        if (est.rec || est.pay) {
          resolvedBlocks = resolvedBlocks.map(b => {
            const idUpper = String(b.appId || "").toUpperCase();
            const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
            if (!isPl) return b;
            return {
              ...b,
              recDate: b.recDate || est.rec,
              payDate: b.payDate || est.pay
            };
          });
        }
      } catch (e) { }
    }

    const blockStr = resolvedBlocks.map(b => {
      const safeId = cleanNoteBlockField_(b.appId);
      const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanNoteBlockField_(b.amount);
      const safeStatus = cleanNoteBlockField_(b.status);
      const safeRec = cleanNoteBlockField_(b.recDate ? toSheetDateFormat(b.recDate) : "");
      const safePay = cleanNoteBlockField_(b.payDate ? toSheetDateFormat(b.payDate) : "");
      const safeDesc = cleanNoteBlockField_(b.description);
      return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
    }).join("\n");

    const noteStr = finalTopNote
      ? (finalTopNote + (blockStr ? "\n" + blockStr : ""))
      : blockStr;

    const cellTotal = resolvedBlocks
      .filter(b => !b.appId.startsWith("UNRECON-GAP"))
      .reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);

    const cellRef = `Outgoings!${colLetter}${sheetRow}`;
    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }

    if (blocks !== undefined) {
      if (parsedRow === 111) {
        // Row 111 ("Making up CoS") is a formula row; Row 112 is the manual override row ("ZERO" clears Making up CoS)
        if (resolvedBlocks.length === 0) {
          await sheets.spreadsheets.values.update({
            spreadsheetId: sheetIdClean,
            range: `Outgoings!${colLetter}112`,
            valueInputOption: "USER_ENTERED",
            _deferBackgroundRecompute: true,
            requestBody: { values: [["ZERO"]] },
          });
        }
      } else {
        await sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean,
          range: cellRef,
          valueInputOption: "USER_ENTERED",
          _deferBackgroundRecompute: true,
          requestBody: { values: [[cellTotal || ""]] },
        });
      }
    }

    const colIndex = colLetterToNum(colLetter) - 1;
    const rowIndex = sheetRow - 1;
    const outgoingsGid = await getSheetGid(sheets, sheetIdClean, "Outgoings");

    let newCosNote = null;
    let updatedCosCell = null;
    if (sheetRow >= 12 && sheetRow <= 110) {
      try {
        const cosCellResp = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges: [`Outgoings!${colLetter}1`, `Outgoings!C111:D111`, `Outgoings!${colLetter}111`],
            includeGridData: true,
            fields: "sheets.data.rowData.values(effectiveValue,formattedValue,note)",
          })
        );
        const gridArr = cosCellResp.data.sheets?.[0]?.data || [];
        const hCellStr = gridArr[0]?.rowData?.[0]?.values?.[0]?.formattedValue || "";
        const cosTimingsRow = gridArr[1]?.rowData?.[0]?.values || [];
        const cosInvTiming = cosTimingsRow[0]?.formattedValue || "Curr";
        const cosPayTiming = cosTimingsRow[1]?.formattedValue || "Curr";
        const cosCell = gridArr[2]?.rowData?.[0]?.values?.[0];
        if (cosCell) {
          const cosVal = typeof cosCell.effectiveValue?.numberValue === "number"
            ? cosCell.effectiveValue.numberValue
            : parseFloat(String(cosCell.formattedValue || "").replace(/[^0-9.-]/g, "")) || 0;
          updatedCosCell = {
            amount: cosVal,
            formatted: cosCell.formattedValue || (cosVal ? `£${cosVal.toLocaleString("en-GB")}` : "£0"),
          };
        }
        newCosNote = buildUpdatedCosNote_(cosCell, hCellStr, cosInvTiming, cosPayTiming, colLetter);
      } catch (cosErr) {
        console.warn("Could not inspect Row 111 Making up CoS:", cosErr.message);
      }
    }

    const noteRequests = [{
      updateCells: {
        range: {
          sheetId: outgoingsGid,
          startRowIndex: rowIndex,
          endRowIndex: rowIndex + 1,
          startColumnIndex: colIndex,
          endColumnIndex: colIndex + 1,
        },
        rows: [{ values: [{ note: noteStr }] }],
        fields: "note",
      },
    }];

    if (newCosNote !== null) {
      noteRequests.push({
        updateCells: {
          range: {
            sheetId: outgoingsGid,
            startRowIndex: 110,
            endRowIndex: 111,
            startColumnIndex: colIndex,
            endColumnIndex: colIndex + 1,
          },
          rows: [{ values: [{ note: newCosNote }] }],
          fields: "note",
        },
      });
    }

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetIdClean,
      _skipFormulaRecompute: true,
      requestBody: { requests: noteRequests },
    });

    console.log(`  ✅ Outgoings note updated: ${cellRef}${newCosNote !== null ? " (and Row 111 Making up CoS)" : ""}`);

    const targetMasterId = await resolveMasterIdForOutgoings_(sheets, sheetIdClean, tenantClient, req.body.masterSheetId);

    const outgNotesData = [];
    if (parsedRow >= 13 && parsedRow <= 111) {
      outgNotesData.push({ range: `OutgNotes!${colLetter}${sheetRow}`, values: [[sanitizeOutgNotesVal_(noteStr)]] });
    }
    if (newCosNote !== null) {
      outgNotesData.push({ range: `OutgNotes!${colLetter}111`, values: [[sanitizeOutgNotesVal_(newCosNote)]] });
    }

    if (outgNotesData.length > 0) {
      await syncOutgNotesAndTriggerRefresh_(sheets, { sheetIdClean, targetMasterId, tenantClient, outgNotesData });
    }

    let contractor = req.body.contractorName || "";
    if (!contractor && sheetRow) {
      try {
        const vResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Outgoings!A${sheetRow}`,
            valueRenderOption: "FORMATTED_VALUE"
          })
        );
        contractor = String(vResp.data.values?.[0]?.[0] || "").trim();
      } catch (e) { }
    }
    const contractorIdentifier = contractor ? `"${contractor}" (${cellRef})` : cellRef;

    const noteAssignedAppIds = (blocks || []).map(b => b?.appId || b?.transactionId).filter(Boolean);
    const bgNoteTasks = logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "EXPENSES",
      action: "Outgoing Note Updated",
      summary: `Updated outgoings note for ${contractorIdentifier} (${(blocks || []).length} item${(blocks || []).length !== 1 ? "s" : ""}, Total: £${cellTotal.toFixed(2)})`,
      details: {
        vendor: contractor,
        cellRef,
        sheetRow,
        colLetter,
        itemCount: (blocks || []).length,
        total: cellTotal,
        clientName: tenantClient
      }
    }).catch(e => console.error("PMA log failed:", e));
    try { waitUntil(bgNoteTasks); } catch (_) { }

    await Promise.all([
      noteAssignedAppIds.length > 0
        ? resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          expenseIds: noteAssignedAppIds,
          sessionId: req.body.sessionId || null,
        }).catch(() => { })
        : Promise.resolve(),
      tenantClient
        ? flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { })
        : Promise.resolve(),
      invalidatePmaClientCache(sheetIdClean, targetMasterId || null, ["outgoings", "views", "cash"]).catch(() => { }),
    ]);

    return res.status(200).json({
      success: true,
      ...(sessionUser?.isAdmin ? { cellRef } : {}),
      blockCount: (blocks || []).length,
      cellTotal,
      ...(updatedCosCell ? { updatedCosCell } : {}),
    });
  } catch (err) {
    console.error("❌ update_outgoing_note error:", err);
    return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

export async function handleUpdateOutgoingNotesBatch(req, res, sheets) {
  const { clientSheetId, updates = [], clientName, masterSheetId, automationCommanderSheetId } = req.body || {};
  if (!clientSheetId || !Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ success: false, error: "Missing required fields: clientSheetId and updates" });
  }
  if (updates.length > 500) {
    return res.status(400).json({ success: false, error: "Too many updates in batch (maximum 500)." });
  }

  const sessionUser = getSessionUser(req);
  const deduped = new Map();

  for (const item of updates) {
    const parsedRow = parseInt(item?.sheetRow, 10);
    const cleanColLetter = String(item?.colLetter || "").trim().toUpperCase();
    if (isNaN(parsedRow) || !/^[E-Z]$|^A[A-Z]$/.test(cleanColLetter)) continue;
    const colIdx0 = colLetterToNum(cleanColLetter) - 1;
    const isMonthlyCol = (colIdx0 >= 6 && colIdx0 <= 17) || (colIdx0 >= 21 && colIdx0 <= 32) || (colIdx0 >= 36 && colIdx0 <= 47);
    if (!isMonthlyCol) continue;

    if (!canViewSalariesAndDividends(sessionUser) && ((parsedRow >= 115 && parsedRow <= 123) || (parsedRow >= 230 && parsedRow <= 238))) {
      return res.status(403).json({ success: false, error: "Forbidden: Access to salary and dividend rows is restricted." });
    }
    if (!isEditableOutgoingsNoteRow_(parsedRow, sessionUser, false)) continue;

    deduped.set(`${parsedRow}_${cleanColLetter}`, {
      sheetRow: parsedRow,
      colLetter: cleanColLetter,
      colIdx0,
      outgoingItemUuid: item?.outgoingItemUuid || item?.outgoingItemId || null,
      periodYm: item?.periodYm || item?.monthKey || "",
      contractorName: String(item?.contractorName || "").trim(),
      blocks: Array.isArray(item?.blocks) ? item.blocks : [],
      topNote: typeof item?.topNote === "string" ? item.topNote.trim() : "",
    });
  }

  const validUpdates = Array.from(deduped.values());
  if (validUpdates.length === 0) {
    return res.status(200).json({ success: true, updatedCount: 0, updatedCosCells: {} });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directBatchOut = await updateOutgoingNotesBatchDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      validUpdates,
    });
    if (directBatchOut?.handled) {
      const bgBatchTasks = logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: directBatchOut.clientName,
        category: "EXPENSES",
        action: "Outgoing Notes Batch Updated",
        summary: `Batch updated ${directBatchOut.updatedCount} contractor cell${directBatchOut.updatedCount !== 1 ? "s" : ""}`,
        details: {
          updatedCount: directBatchOut.updatedCount,
          clientName: directBatchOut.clientName,
        },
      }).catch((e) => console.error("PMA log failed:", e));
      try { waitUntil(bgBatchTasks); } catch (_) { }

      await invalidatePmaClientCache(
        sheetIdClean,
        masterSheetId || directBatchOut.masterSheetId || null,
        ["outgoings", "views", "cash"]
      ).catch(() => { });

      return res.status(200).json({
        success: true,
        updatedCount: directBatchOut.updatedCount,
        updatedCosCells: directBatchOut.updatedCosCells || {},
      });
    }

    // Resolve default placeholder dates in a single read if any block is missing dates
    const needsDateBackfill = validUpdates.some((u) =>
      u.blocks.some((b) => {
        const idUpper = String(b.appId || "").toUpperCase();
        const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
        return isPl && (!b.recDate || !b.payDate);
      })
    );

    let headerRow = [];
    let timingsByRow = new Map();
    if (needsDateBackfill) {
      try {
        const rowNums = validUpdates.map((u) => u.sheetRow);
        const minRow = Math.min(...rowNums);
        const maxRow = Math.max(...rowNums);
        const metaResp = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: ["Outgoings!A1:BG1", `Outgoings!C${minRow}:D${maxRow}`],
            valueRenderOption: "FORMATTED_VALUE",
          })
        );
        headerRow = metaResp.data.valueRanges?.[0]?.values?.[0] || [];
        const timingRows = metaResp.data.valueRanges?.[1]?.values || [];
        for (let r = minRow; r <= maxRow; r++) {
          const vals = timingRows[r - minRow] || [];
          timingsByRow.set(r, { rec: vals[0] || "Curr", pay: vals[1] || "Curr" });
        }
      } catch (e) { }
    }

    const outgoingsGid = await getSheetGid(sheets, sheetIdClean, "Outgoings");
    const valuesBatchData = [];
    const noteRequests = [];
    const outgNotesData = [];
    const touchedCosCols = new Set();

    for (const u of validUpdates) {
      let resolvedBlocks = u.blocks;
      if (needsDateBackfill) {
        const hStr = headerRow[u.colIdx0] || "";
        const rowT = timingsByRow.get(u.sheetRow) || { rec: "Curr", pay: "Curr" };
        const est = computeOutgoingsDefaultDates_(hStr, rowT.rec, rowT.pay);
        if (est.rec || est.pay) {
          resolvedBlocks = resolvedBlocks.map((b) => {
            const idUpper = String(b.appId || "").toUpperCase();
            const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
            if (!isPl) return b;
            return {
              ...b,
              recDate: b.recDate || est.rec,
              payDate: b.payDate || est.pay,
            };
          });
        }
      }

      const blockStr = resolvedBlocks.map((b) => {
        const safeId = cleanNoteBlockField_(b.appId);
        const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanNoteBlockField_(b.amount);
        const safeStatus = cleanNoteBlockField_(b.status);
        const safeRec = cleanNoteBlockField_(b.recDate ? toSheetDateFormat(b.recDate) : "");
        const safePay = cleanNoteBlockField_(b.payDate ? toSheetDateFormat(b.payDate) : "");
        const safeDesc = cleanNoteBlockField_(b.description);
        return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
      }).join("\n");

      const noteStr = u.topNote
        ? (u.topNote + (blockStr ? "\n" + blockStr : ""))
        : blockStr;

      const cellTotal = resolvedBlocks
        .filter((b) => !String(b.appId || "").startsWith("UNRECON-GAP"))
        .reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);

      valuesBatchData.push({
        range: `Outgoings!${u.colLetter}${u.sheetRow}`,
        values: [[cellTotal || ""]],
      });

      noteRequests.push({
        updateCells: {
          range: {
            sheetId: outgoingsGid,
            startRowIndex: u.sheetRow - 1,
            endRowIndex: u.sheetRow,
            startColumnIndex: u.colIdx0,
            endColumnIndex: u.colIdx0 + 1,
          },
          rows: [{ values: [{ note: noteStr }] }],
          fields: "note",
        },
      });

      if (u.sheetRow >= 13 && u.sheetRow <= 111) {
        outgNotesData.push({
          range: `OutgNotes!${u.colLetter}${u.sheetRow}`,
          values: [[sanitizeOutgNotesVal_(noteStr)]],
        });
      }

      if (u.sheetRow >= 12 && u.sheetRow <= 110) {
        touchedCosCols.add(u.colLetter);
      }
    }

    let tenantClient = clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId);
    }

    // 1. Write cell totals first so Row 111 Making up CoS formulas reflect updated totals
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: valuesBatchData,
        },
      })
    );

    // 2. Inspect Row 111 Making up CoS for each affected column in a single batch read
    const updatedCosCells = {};
    if (touchedCosCols.size > 0) {
      try {
        const cosColsArr = Array.from(touchedCosCols);
        const ranges = ["Outgoings!C111:D111"];
        cosColsArr.forEach((col) => {
          ranges.push(`Outgoings!${col}1`, `Outgoings!${col}111`);
        });
        const cosResp = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges,
            includeGridData: true,
            fields: "sheets.data.rowData.values(effectiveValue,formattedValue,note)",
          })
        );
        const gridArr = cosResp.data.sheets?.[0]?.data || [];
        const cosTimingsRow = gridArr[0]?.rowData?.[0]?.values || [];
        const cosInvTiming = cosTimingsRow[0]?.formattedValue || "Curr";
        const cosPayTiming = cosTimingsRow[1]?.formattedValue || "Curr";

        cosColsArr.forEach((col, i) => {
          const hCellStr = gridArr[1 + i * 2]?.rowData?.[0]?.values?.[0]?.formattedValue || "";
          const cosCell = gridArr[2 + i * 2]?.rowData?.[0]?.values?.[0];
          if (cosCell) {
            const cosVal = typeof cosCell.effectiveValue?.numberValue === "number"
              ? cosCell.effectiveValue.numberValue
              : parseFloat(String(cosCell.formattedValue || "").replace(/[^0-9.-]/g, "")) || 0;
            updatedCosCells[col] = {
              amount: cosVal,
              formatted: cosCell.formattedValue || (cosVal ? `£${cosVal.toLocaleString("en-GB")}` : "£0"),
            };
          }
          const newCosNote = buildUpdatedCosNote_(cosCell, hCellStr, cosInvTiming, cosPayTiming, col);
          if (newCosNote !== null) {
            const colIdx0 = colLetterToNum(col) - 1;
            noteRequests.push({
              updateCells: {
                range: {
                  sheetId: outgoingsGid,
                  startRowIndex: 110,
                  endRowIndex: 111,
                  startColumnIndex: colIdx0,
                  endColumnIndex: colIdx0 + 1,
                },
                rows: [{ values: [{ note: newCosNote }] }],
                fields: "note",
              },
            });
            outgNotesData.push({
              range: `OutgNotes!${col}111`,
              values: [[sanitizeOutgNotesVal_(newCosNote)]],
            });
          }
        });
      } catch (cosErr) {
        console.warn("Could not batch-inspect Row 111 Making up CoS:", cosErr.message);
      }
    }

    // 3. Apply all cell notes in one batchUpdate
    if (noteRequests.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { requests: noteRequests },
        })
      );
    }

    const targetMasterId = await resolveMasterIdForOutgoings_(sheets, sheetIdClean, tenantClient, masterSheetId);
    if (outgNotesData.length > 0) {
      await syncOutgNotesAndTriggerRefresh_(sheets, { sheetIdClean, targetMasterId, tenantClient, outgNotesData });
    }

    const bgTasks = logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: tenantClient,
      category: "EXPENSES",
      action: "Outgoing Notes Batch Updated",
      summary: `Batch updated ${validUpdates.length} contractor cell${validUpdates.length !== 1 ? "s" : ""}`,
      details: {
        updatedCount: validUpdates.length,
        clientName: tenantClient,
      },
    }).catch((e) => console.error("PMA log failed:", e));
    try { waitUntil(bgTasks); } catch (_) { }

    if (tenantClient) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
    }
    await invalidatePmaClientCache(sheetIdClean, targetMasterId || null, ["outgoings", "views", "cash"]).catch(() => { });

    return res.status(200).json({
      success: true,
      updatedCount: validUpdates.length,
      updatedCosCells,
    });
  } catch (err) {
    console.error("❌ update_outgoing_notes_batch error:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message),
    });
  }
}

export async function handleSetMakingUpCosZero(req, res, sheets) {
  const { clientSheetId, colLetter, zero, clientName, automationCommanderSheetId } = req.body;
  if (!clientSheetId || !colLetter) {
    return res.status(400).json({ success: false, error: "Missing required fields: clientSheetId, colLetter" });
  }
  const cleanColLetter = String(colLetter).trim().toUpperCase();
  if (!/^[E-Z]$|^A[A-Z]$/.test(cleanColLetter)) {
    return res.status(400).json({ success: false, error: "Invalid Outgoings monthly column" });
  }

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, sheetIdClean, clientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client." });
    }
  }

  try {
    const directCosZero = await setMakingUpCosZeroDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      colLetter: cleanColLetter,
      zero: Boolean(zero),
    });
    if (directCosZero?.handled) {
      await invalidatePmaClientCache(sheetIdClean, null, ["outgoings", "views", "cash"]).catch(() => { });
      const bgZeroLog = logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: directCosZero.clientName || clientName || "",
        category: "EXPENSES",
        action: zero ? "Making up CoS zeroed" : "Making up CoS restored",
        summary: zero
          ? `Zeroed Making up CoS for ${directCosZero.colLetter} (row 112)`
          : `Restored Making up CoS for ${directCosZero.colLetter} (cleared row 112)`,
        details: {
          cellRef: `Outgoings!${directCosZero.colLetter}112`,
          colLetter: directCosZero.colLetter,
          zero: directCosZero.isZero,
          amount: directCosZero.amount,
        },
        user: sessionUser?.email || "Unknown user",
      }).catch(e => console.error("PMA log failed:", e));
      try { waitUntil(bgZeroLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        colLetter: directCosZero.colLetter,
        isZero: directCosZero.isZero,
        overrideValue: directCosZero.overrideValue,
        amount: directCosZero.amount,
        formatted: directCosZero.formatted,
      });
    }

    const cellRange = `Outgoings!${cleanColLetter}112`;
    const writeValue = zero ? "Zero" : "";

    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: sheetIdClean,
        range: cellRange,
        valueInputOption: "USER_ENTERED",
        _deferBackgroundRecompute: true,
        requestBody: { values: [[writeValue]] },
      })
    );
    const flushClientZero = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId));

    // Read back row 111 in that column to get recalculated value (evaluated immediately in Step 1)
    let recalculatedAmount = 0;
    let recalculatedFormatted = "£0";
    try {
      const readResp = await withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: sheetIdClean,
          ranges: [`Outgoings!${cleanColLetter}111`],
          includeGridData: true,
          fields: "sheets.data.rowData.values(effectiveValue,formattedValue)",
        })
      );
      const cell111 = readResp.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0];
      if (cell111) {
        recalculatedFormatted = cell111.formattedValue || "";
        recalculatedAmount = typeof cell111.effectiveValue?.numberValue === "number"
          ? cell111.effectiveValue.numberValue
          : parseFloat(String(cell111.formattedValue || "").replace(/[^0-9.-]/g, "")) || 0;
      }
    } catch (e) {
      console.warn("Could not read back recalculated row 111:", e.message);
    }
    if (flushClientZero) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, flushClientZero).catch(() => { });
    }

    // Invalidate caches
    await invalidatePmaClientCache(sheetIdClean, null, ["outgoings", "views", "cash"]).catch(() => { });

    const bgLog = logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: clientName || "",
      category: "EXPENSES",
      action: zero ? "Making up CoS zeroed" : "Making up CoS restored",
      summary: zero
        ? `Zeroed Making up CoS for ${cleanColLetter} (row 112)`
        : `Restored Making up CoS for ${cleanColLetter} (cleared row 112)`,
      details: {
        cellRef: cellRange,
        colLetter: cleanColLetter,
        zero: !!zero,
        amount: recalculatedAmount,
      },
      user: sessionUser?.email || "Unknown user",
    }).catch(e => console.error("PMA log failed:", e));
    try { waitUntil(bgLog); } catch (_) { }

    return res.status(200).json({
      success: true,
      colLetter: cleanColLetter,
      isZero: !!zero,
      overrideValue: writeValue,
      amount: recalculatedAmount,
      formatted: recalculatedFormatted || (recalculatedAmount ? `£${recalculatedAmount.toLocaleString("en-GB")}` : "£0"),
    });
  } catch (err) {
    console.error("❌ set_making_up_cos_zero error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleSetMakingUpCosTarget(req, res, sheets) {
  const { clientSheetId, targetPct, clientName, automationCommanderSheetId } = req.body;
  if (!clientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required field: clientSheetId" });
  }

  const cleanNum = Math.min(100, Math.max(0, parseInt(String(targetPct).replace(/[^0-9]/g, ""), 10) || 0));
  const formattedPct = `${cleanNum}%`;

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, sheetIdClean, clientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client." });
    }
  }

  try {
    const directCosTarget = await setMakingUpCosTargetDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      targetPct: formattedPct,
    });
    if (directCosTarget?.handled) {
      if (redisClient?.isOpen) {
        try {
          const effName = directCosTarget.clientName || clientName;
          if (effName) await redisClient.del(getSettingsRedisKey(effName));
          await redisClient.del(`pulse:client_settings:${sheetIdClean}`);
          const outgoingsCacheKey = `pulse:pma:outgoings:${sheetIdClean}`;
          const cachedRaw = await redisClient.get(outgoingsCacheKey);
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw);
            parsed.makingUpCos = directCosTarget.makingUpCos;
            await redisClient.set(outgoingsCacheKey, JSON.stringify(parsed), { EX: 120 });
          } else {
            await redisClient.del(outgoingsCacheKey);
          }
        } catch { }
      }
      await invalidatePmaClientCache(sheetIdClean, null, ["views"]).catch(() => { });
      const bgTargetLog = logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: directCosTarget.clientName || clientName || "",
        category: "EXPENSES",
        action: "Making up Cos target updated",
        summary: `Updated Making up Cos target to ${directCosTarget.targetPct} in Outgoings!A112`,
        details: {
          cellRef: "Outgoings!A112",
          targetPct: directCosTarget.targetPct,
        },
        user: sessionUser?.email || "Unknown user",
      }).catch(e => console.error("PMA log failed:", e));
      try { waitUntil(bgTargetLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        targetPct: directCosTarget.targetPct,
        makingUpCos: directCosTarget.makingUpCos,
      });
    }

    // 1. Update Outgoings!A112 in Client Sheet
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: sheetIdClean,
        range: "Outgoings!A112",
        valueInputOption: "USER_ENTERED",
        _deferBackgroundRecompute: true,
        requestBody: { values: [[formattedPct]] },
      })
    );
    const flushClientTarget = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId));

    // 2. Invalidate Client Settings cache in Redis so Client Settings immediately reflects the change
    if (redisClient?.isOpen) {
      try {
        if (clientName) {
          const settingsKey = getSettingsRedisKey(clientName);
          await redisClient.del(settingsKey);
        }
        await redisClient.del(`pulse:client_settings:${sheetIdClean}`);
      } catch (e) {
        console.warn("Could not invalidate client settings cache:", e.message);
      }
    }

    // 3. Read back header (months) and row 111 & 112 to get freshly recalculated figures across all months
    const gridResp = await withRetry(() =>
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        ranges: ["Outgoings!A1:BG1", "Outgoings!A111:BG112"],
        includeGridData: true,
        fields: "sheets.data.rowData.values(formattedValue,effectiveValue,note)",
      })
    );
    if (flushClientTarget) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, flushClientTarget).catch(() => { });
    }

    const sheetGrids = gridResp.data.sheets?.[0]?.data || [];
    const headerCells = sheetGrids[0]?.rowData?.[0]?.values || [];
    const row111Values = sheetGrids[1]?.rowData?.[0]?.values || [];
    const row112Values = sheetGrids[1]?.rowData?.[1]?.values || [];

    const SHEET_EPOCH = new Date(1899, 11, 30);
    const months = [];
    for (let i = 6; i < headerCells.length; i++) {
      const cell = headerCells[i];
      if (!cell) continue;
      const fv = cell.formattedValue || "";
      const ev = cell.effectiveValue;

      if (fv.toLowerCase().includes("total") || fv.toLowerCase().includes("fy")) continue;

      let dateObj = null;
      if (ev?.numberValue) {
        const d = new Date(SHEET_EPOCH.getTime() + ev.numberValue * 86400000);
        if (!isNaN(d.getTime()) && d.getFullYear() > 2020) dateObj = d;
      }
      if (!dateObj && fv) {
        const d = new Date(fv);
        if (!isNaN(d.getTime()) && d.getFullYear() > 2020) dateObj = d;
      }

      if (dateObj) {
        const label = dateObj.toLocaleString("en-GB", { month: "short", year: "2-digit" });
        const isoMonth = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}`;
        months.push({ colIndex: i, colLetter: colIndexToLetter(i + 1), label, isoMonth });
      }
    }

    const cosRawName = String(row111Values[0]?.formattedValue || "").trim();
    const cosPct = String(row112Values[0]?.formattedValue || formattedPct).trim();

    const makingUpCosCells = {};
    for (const month of months) {
      const cell111 = row111Values[month.colIndex];
      const cell112 = row112Values[month.colIndex];

      const val111Str = cell111?.formattedValue || "";
      const val111Num = typeof cell111?.effectiveValue?.numberValue === "number"
        ? cell111.effectiveValue.numberValue
        : parseFloat(String(val111Str).replace(/[^0-9.-]/g, "")) || 0;

      const raw112 = String(cell112?.formattedValue || cell112?.effectiveValue?.stringValue || "").trim();
      const isZero = raw112.toUpperCase() === "ZERO";

      makingUpCosCells[month.colLetter] = {
        amount: val111Num,
        formatted: val111Str || (val111Num ? `£${val111Num.toLocaleString("en-GB")}` : "£0"),
        isZero,
        overrideValue: raw112,
        note: cell111?.note || "",
      };
    }

    const makingUpCos = {
      name: cosRawName || "Making up Cos",
      pct: cosPct || formattedPct,
      cells: makingUpCosCells,
    };

    // 4. Update outgoings cache with new makingUpCos
    const outgoingsCacheKey = `pulse:pma:outgoings:${sheetIdClean}`;
    if (redisClient?.isOpen) {
      try {
        const cachedRaw = await redisClient.get(outgoingsCacheKey);
        if (cachedRaw) {
          const parsed = JSON.parse(cachedRaw);
          parsed.makingUpCos = makingUpCos;
          await redisClient.set(outgoingsCacheKey, JSON.stringify(parsed), { EX: 120 });
        } else {
          await redisClient.del(outgoingsCacheKey);
        }
      } catch (e) { }
    }

    // Invalidate PMA cache for views
    await invalidatePmaClientCache(sheetIdClean, null, ["views"]).catch(() => { });

    // 5. Activity log
    const bgLog = logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: clientName || "",
      category: "EXPENSES",
      action: "Making up Cos target updated",
      summary: `Updated Making up Cos target to ${formattedPct} in Outgoings!A112`,
      details: {
        cellRef: "Outgoings!A112",
        targetPct: formattedPct,
      },
      user: sessionUser?.email || "Unknown user",
    }).catch(e => console.error("PMA log failed:", e));
    try { waitUntil(bgLog); } catch (_) { }

    return res.status(200).json({
      success: true,
      targetPct: formattedPct,
      makingUpCos,
    });
  } catch (err) {
    console.error("❌ set_making_up_cos_target error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleFireOutgoingsPull(req, res, sheets) {
  const { clientSheetId: pullClientSheetId, masterSheetId: pullMasterSheetId, clientName } = req.body;
  if (!pullClientSheetId || !pullMasterSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId or masterSheetId" });
  try {
    const pullClientIdClean = extractSheetIdFromUrl(pullClientSheetId) || pullClientSheetId;
    const pullMasterIdClean = extractSheetIdFromUrl(pullMasterSheetId) || pullMasterSheetId;

    const sessionUser = getSessionUser(req);
    if (sessionUser && !sessionUser.isAdmin) {
      const clientAuth = await verifyUserAuthorizedForSheet(sessionUser, pullClientIdClean, clientName, sheets);
      if (!clientAuth.authorized) {
        return res.status(clientAuth.status || 403).json({ success: false, error: clientAuth.error || "Access denied to this client." });
      }
      const masterAuth = await verifyUserAuthorizedForSheet(sessionUser, pullMasterIdClean, clientAuth.clientName, sheets);
      if (!masterAuth.authorized) {
        return res.status(masterAuth.status || 403).json({ success: false, error: masterAuth.error || "Access denied to this master sheet." });
      }
    }

    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: pullMasterIdClean });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      await recomputeClientComparisonsInSupabase(sheets, supaCtx.clientName || clientName);
      return res.status(200).json({ success: true, engine: "supabase" });
    }

    const cronSecret = process.env.CRON_SECRET || process.env.AGENT_TRIGGER_SECRET || "";
    const acWebAppUrl = (
      process.env.AUTOMATION_COMMANDER_WEBAPP_URL ||
      "https://script.google.com/macros/s/AKfycbzVvLSDtqWj3aHcn0UV9VPCybNm82sBNWynMo1-bMpvs3NzerPZXWkrpPJvVHaqDwwy/exec"
    ).trim();
    if (!cronSecret || !acWebAppUrl) {
      return res.status(500).json({ success: false, error: "Server CRON_SECRET is not configured." });
    }
    const gasResp = await postGasWebAppLocked(acWebAppUrl, {
      action: "refreshOutgoings",
      clientSheetId: pullClientIdClean,
      masterSheetId: pullMasterIdClean,
      secret: cronSecret,
    });
    const gasData = await gasResp.json().catch(() => ({}));
    console.log(`  📋 fire_outgoings_pull GAS call: ${gasData.success ? "OK" : gasData.error || "no response"}`);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.log(`  ⚠ fire_outgoings_pull GAS call failed (non-fatal): ${err.message}`);
    return res.status(200).json({ success: false, error: err.message });
  }
}

export async function handleMarkPipelineCopied(req, res, sheets) {
  const { clientSheetId: pipeClientSheetId, pipelineRow, jobUuid } = req.body;
  let parsedPipeRow = parseInt(pipelineRow, 10);
  if (!pipeClientSheetId || (!jobUuid && (!pipelineRow || isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 5000))) {
    return res.status(400).json({ success: false, error: "Missing or invalid clientSheetId or pipelineRow" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(pipeClientSheetId) || pipeClientSheetId;
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body?.clientName || "",
        jobUuid,
        expectedTabName: "Pipeline",
        fallbackRowNum: pipelineRow,
      });
      if (anchor?.resolved && anchor.parentRowNum) {
        parsedPipeRow = anchor.parentRowNum;
      }
    }
    if (!parsedPipeRow || isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 5000) {
      return res.status(400).json({ success: false, error: "Missing or invalid clientSheetId or pipelineRow" });
    }

    const directPipeRes = await markPipelineCopiedDirect({
      clientSheetId: sheetIdClean,
      pipelineRow: parsedPipeRow,
      jobUuid: jobUuid || null,
      clientName: req.body?.clientName || "",
      endClientName: req.body?.endClientName || "",
      jobName: req.body?.jobName || "",
      projectCode: req.body?.projectCode || "",
    });
    if (directPipeRes?.handled) {
      await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "cash"]);
      return res.status(200).json({ success: true });
    }

    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Pipeline!DD${parsedPipeRow}`,
      valueInputOption: "RAW",
      requestBody: { values: [["Yes"]] },
    });

    await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "cash"]);

    console.log(`  ✅ mark_pipeline_copied: wrote Yes to Pipeline!DD${parsedPipeRow}`);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ mark_pipeline_copied error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleDeleteDirectJob(req, res, sheets) {
  const { clientSheetId, tabName, rowNums, clientName, jobName, endClientName, jobUuid } = req.body;
  if (!clientSheetId || (!jobUuid && (!rowNums || !Array.isArray(rowNums) || rowNums.length === 0))) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNums" });
  }

  const targetTab = tabName ? String(tabName).trim() : "Confirmed";
  if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName" });
  }
  const minJobRow = 2;
  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;

  try {
    const directDel = await deleteJobDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      targetTab,
      jobUuid: jobUuid || null,
      rowNum: Array.isArray(rowNums) && rowNums.length > 0 ? rowNums[0] : null,
      checkCrmGuard: false,
      expectedEndClientName: endClientName || "",
      expectedJobName: jobName || "",
    });
    if (directDel?.handled) {
      const delCacheKey = `deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`;
      const prevDel = memoryCache.get(delCacheKey) || [];
      const delClientLower = String(directDel.endClient || endClientName || "").trim().toLowerCase();
      const delJobLower = String(directDel.jobName || jobName || "").trim().toLowerCase();
      const newSigs = (directDel.rowsToClear || []).map((r) => `${Number(r)}:${delClientLower}:${delJobLower}`);
      memoryCache.set(delCacheKey, Array.from(new Set([...prevDel, ...newSigs])), 15);

      await invalidatePmaClientCache(
        sheetIdClean,
        directDel.masterSheetId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      if (targetTab === "Confirmed" && (directDel.clientName || clientName)) {
        try {
          waitUntil(
            recomputeClientComparisonsInSupabase(sheets, directDel.clientName || clientName).catch(() => { })
          );
        } catch (_) { }
      }

      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directDel.clientName || clientName || "",
        category: "JOBS",
        action: "JOB_DELETED",
        summary: `Deleted job "${(directDel.endClient || endClientName) ? `${directDel.endClient || endClientName} - ` : ""}${directDel.jobName || jobName || "Job"}" from ${targetTab} (cleared ${directDel.clearedRowsCount} row${directDel.clearedRowsCount === 1 ? "" : "s"}: ${(directDel.rowsToClear || []).join(", ")})`,
        details: {
          jobName: directDel.jobName || jobName,
          endClientName: directDel.endClient || endClientName,
          tabName: targetTab,
          clearedRows: directDel.rowsToClear,
          jobUuid: directDel.jobUuid,
        },
      }).catch((e) => console.error("PMA log failed:", e));

      return res.status(200).json({ success: true, unassignedInvoices: directDel.unassignedInvoices });
    }

    const anchor = jobUuid
      ? await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: clientName || "",
        jobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: Array.isArray(rowNums) ? rowNums[0] : null,
      })
      : null;
    const effectiveRowNums =
      anchor?.resolved && Array.isArray(anchor.rowNums) && anchor.rowNums.length > 0
        ? anchor.rowNums
        : (Array.isArray(rowNums) ? rowNums : []);
    if (effectiveRowNums.length === 0) {
      return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNums" });
    }
    const unassignedInvoices = [];
    const validScanRows = effectiveRowNums.map(Number).filter(n => n >= minJobRow);
    const minR = validScanRows.length > 0 ? Math.min(...validScanRows) : minJobRow;
    const maxR = validScanRows.length > 0 ? Math.max(...validScanRows) : minJobRow;

    const [scanResp, metaResp] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: sheetIdClean,
          ranges: [`${targetTab}!AP${minR}:${targetTab === "Confirmed" ? "BJ" : "BH"}${maxR}`, `${targetTab}!A1:M1`],
          valueRenderOption: "UNFORMATTED_VALUE"
        })
      ).catch((e) => {
        console.warn("Pre-delete scan for real invoices failed (non-fatal):", e.message);
        return null;
      }),
      rowNums.length > 0
        ? withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            fields: "sheets(properties,rowGroups)",
          })
        ).catch(() => null)
        : Promise.resolve(null),
    ]);

    const scanData = scanResp?.data?.valueRanges?.[0]?.values || scanResp?.data?.values || [];
    const headerRow = scanResp?.data?.valueRanges?.[1]?.values?.[0] || [];
    const isJobCosting = isJobCostingStyle({ headers: headerRow });
    for (const rNum of validScanRows) {
      const rIdx = Number(rNum) - minR;
      const rowVals = scanData[rIdx] || [];
      for (let s = 1; s <= 3; s++) {
        const base = s === 1 ? 0 : s === 2 ? 7 : 14;
        const a = rowVals[base];
        const ref = String(rowVals[base + 1] || "").trim();
        const sent = rowVals[base + 2];
        const st = String(rowVals[base + 4] || "").trim();
        if (ref && !isPlaceholderInvoice(ref, st)) {
          unassignedInvoices.push({
            invoiceNo: ref,
            amount: parseFloat(a) || 0,
            sentDate: sent || "",
            status: st || "",
            slotNum: s,
            rowNum: rNum
          });
        }
      }
    }

    // 1. Clean up dimension groups and unhide rows FIRST while the sheet is idle (<1s),
    // before values.batchClear triggers formula recalculation.
    if (rowNums.length > 0 && metaResp) {
      try {
        const sheetMetaList = metaResp.data?.sheets || [];
        const sheetObj = sheetMetaList.find(s => s.properties?.title === targetTab);
        if (sheetObj && sheetObj.properties?.sheetId !== undefined) {
          const sortedRows = [...rowNums].map(Number).sort((a, b) => a - b);
          const cleanupRequests = [];
          if (sortedRows.length > 1 && sheetObj.rowGroups) {
            const childStartIndex = sortedRows[1] - 1;
            const childEndIndex = sortedRows[sortedRows.length - 1];
            const matchingGroup = (sheetObj.rowGroups || []).find(
              g => g.range?.startIndex <= childStartIndex && g.range?.endIndex >= childEndIndex
            );
            if (matchingGroup) {
              cleanupRequests.push(
                {
                  deleteDimensionGroup: {
                    range: {
                      sheetId: sheetObj.properties.sheetId,
                      dimension: "ROWS",
                      startIndex: matchingGroup.range.startIndex,
                      endIndex: matchingGroup.range.endIndex,
                    },
                  },
                },
                {
                  updateDimensionProperties: {
                    range: {
                      sheetId: sheetObj.properties.sheetId,
                      dimension: "ROWS",
                      startIndex: matchingGroup.range.startIndex,
                      endIndex: matchingGroup.range.endIndex,
                    },
                    properties: { hiddenByUser: false },
                    fields: "hiddenByUser",
                  },
                }
              );
            }
          }
          for (const rNum of sortedRows) {
            cleanupRequests.push({
              updateDimensionProperties: {
                range: {
                  sheetId: sheetObj.properties.sheetId,
                  dimension: "ROWS",
                  startIndex: rNum - 1,
                  endIndex: rNum,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
          if (cleanupRequests.length > 0) {
            await withRetry(() =>
              sheets.spreadsheets.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: { requests: cleanupRequests },
                _skipFormulaRecompute: true,
              })
            );
          }
        }
      } catch (groupErr) {
        console.warn("⚠️ Group cleanup non-fatal warning in delete job:", groupErr.message);
      }
    }

    // 2. Clear cell data SECOND while preserving all formula columns (and restoring JobCosting row formulas when applicable)
    const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
      sheetName: targetTab,
      rowNums: validScanRows,
      isJobCosting,
      includeCopiedCol: true,
    });

    if (clearRanges.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: sheetIdClean,
          requestBody: { ranges: clearRanges },
        })
      );
    }
    if (restoreData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: restoreData,
          },
        })
      );
    }

    // Invalidate caches & record deleted row signatures briefly (15s) to avoid stale Sheets API read replicas
    // Scoped by row + client + jobName so a new job immediately created on the same blanked row is never suppressed
    const delCacheKey = `deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`;
    const prevDel = memoryCache.get(delCacheKey) || [];
    const delClientLower = String(endClientName || "").trim().toLowerCase();
    const delJobLower = String(jobName || "").trim().toLowerCase();
    const newSigs = validScanRows.map(r => `${Number(r)}:${delClientLower}:${delJobLower}`);
    const updatedDel = Array.from(new Set([...prevDel, ...newSigs]));
    memoryCache.set(delCacheKey, updatedDel, 15); // 15s TTL

    const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId));
    const sbCtx = tenantClient
      ? await resolveSupabaseSheetContext({ clientName: tenantClient, spreadsheetId: sheetIdClean }).catch(() => null)
      : null;
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
    await invalidatePmaClientCache(sheetIdClean, sbCtx?.masterSheetId || null, ["jobs", "invoices", "retainers", "cash"]);

    // Log activity
    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "JOBS",
      action: "JOB_DELETED",
      summary: `Deleted job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" from ${targetTab} (cleared ${validScanRows.length} row${validScanRows.length === 1 ? "" : "s"}: ${validScanRows.join(", ")})`,
      details: {
        jobName,
        endClientName,
        tabName: targetTab,
        clearedRows: validScanRows,
      }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, unassignedInvoices });
  } catch (err) {
    console.error("❌ handleDeleteDirectJob error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleMarkPipelineAlreadyConfirmed(req, res, sheets) {
  const { clientSheetId, rowNum, clientName, jobName, endClientName, updates, jobUuid } = req.body;
  if (!clientSheetId || (!rowNum && !jobUuid)) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNum" });
  }

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const parsedPRow = rowNum ? parseInt(rowNum, 10) : NaN;
  if (!jobUuid && (isNaN(parsedPRow) || parsedPRow < 2)) {
    return res.status(400).json({ success: false, error: "Invalid rowNum" });
  }

  try {
    const anchor = jobUuid
      ? await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: clientName || "",
        jobUuid,
        expectedTabName: "Pipeline",
        fallbackRowNum: !isNaN(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      })
      : null;
    const pRow = anchor?.resolved && anchor.rowNum ? anchor.rowNum : parsedPRow;
    if (isNaN(pRow) || pRow < 2) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }

    const directMarkConfRes = await markPipelineAlreadyConfirmedDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      rowNum: pRow,
      jobUuid: jobUuid || null,
      endClientName: endClientName || "",
      jobName: jobName || "",
      updates,
    });
    if (directMarkConfRes?.handled) {
      const tenantClient = directMarkConfRes.clientName || clientName || "";
      await invalidatePmaClientCache(
        sheetIdClean,
        directMarkConfRes.masterSheetId || null,
        ["jobs", "retainers", "invoices", "cash"]
      ).catch(() => { });
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "JOBS",
        action: "JOB_MARKED_ALREADY_CONFIRMED",
        summary: `Marked job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" as already confirmed (Pipeline Row ${directMarkConfRes.rowNum}: Likelihood = 100%, Copied = Yes)`,
        details: {
          jobName,
          endClientName,
          rowNum: directMarkConfRes.rowNum,
        },
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, rowNum: directMarkConfRes.rowNum, jobUuid: directMarkConfRes.jobUuid });
    }
    const rowDelta = !isNaN(parsedPRow) && parsedPRow >= 2 ? pRow - parsedPRow : 0;
    // Guard: Prevent manual promotion of CRM-originated pipeline deals
    try {
      const codeResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Pipeline!C${pRow}`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const parentProjectCode = (codeResp.data?.values?.[0]?.[0] || "").trim();
      if (parentProjectCode) {
        let crmTool = "None";
        let crmDrives = "NA";
        try {
          const kiResp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: "KeyInfo!Q8:Q9",
              valueRenderOption: "FORMATTED_VALUE",
            })
          );
          const kiRows = kiResp.data?.values || [];
          if (kiRows[0]?.[0]) crmTool = String(kiRows[0][0]).trim();
          if (kiRows[1]?.[0]) crmDrives = String(kiRows[1][0]).trim();
        } catch (kiErr) {
          if (redisClient?.isOpen && clientName) {
            try {
              const normKey = String(clientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
              const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
              if (rawCfg) {
                const parsed = JSON.parse(rawCfg);
                if (parsed.crmTool) crmTool = parsed.crmTool;
                if (parsed.crmDrives) crmDrives = parsed.crmDrives;
              }
            } catch (e) { }
          }
        }

        if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)) {
          return res.status(400).json({
            success: false,
            error: `Cannot manually confirm a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
          });
        }
      }
    } catch (crmCheckErr) {
      console.warn("⚠️ CRM check warning in handleMarkPipelineAlreadyConfirmed:", crmCheckErr.message);
    }

    let likelihoodCol = "AN";
    let copiedStatusCol = "DD";
    let isJobCosting = false;
    try {
      const pHeaderResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Pipeline!1:1",
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const rows = pHeaderResp.data?.values || [];
      isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
      const headerRow = rows[0] || [];
      const lIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s === "% likel." || s === "% likelihood" || s === "% likely" || s === "likelihood";
      });
      if (lIdx !== -1) likelihoodCol = colIndexToLetter(lIdx + 1);
      const cIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s.includes("copied") || s.includes("conf?");
      });
      if (cIdx !== -1) copiedStatusCol = colIndexToLetter(cIdx + 1);
    } catch (e) {
      console.warn("⚠️ Failed to detect pipeline header columns, falling back to AN & DD:", e.message);
    }

    const batchData = [
      {
        range: `Pipeline!${likelihoodCol}${pRow}`,
        values: [["100%"]],
      },
      {
        range: `Pipeline!${copiedStatusCol}${pRow}`,
        values: [["Yes"]],
      },
    ];

    if (Array.isArray(updates) && updates.length > 0) {
      const ALLOWED_UPDATE_COLS = new Set(["A", "B", "C", "D", "E", "F", "G", "H", "I", "K", "Q", "R", "T", "V", "AB", "AE", "AG", "AH", "AI", "AJ", "AK", "AL", "AM", "AN", "DD"]);
      for (const u of updates) {
        const match = String(u?.cellRef || "").trim().toUpperCase().match(/^([A-Z]{1,2})(\d{1,4})$/);
        const shiftedMatchRow = match ? parseInt(match[2], 10) + rowDelta : NaN;
        if (match && ALLOWED_UPDATE_COLS.has(match[1]) && shiftedMatchRow === pRow && u.value !== undefined) {
          let targetCol = match[1];
          if (isJobCosting) {
            if (targetCol === "AL") targetCol = "F";
            else if (targetCol === "AM") targetCol = "G";
            else if (targetCol === "AG") targetCol = "I";
            else if (targetCol === "AH") targetCol = "K";
          }
          const safeVal = typeof u.value === "number" ? u.value : sanitizeFormulaInput(String(u.value));
          batchData.push({
            range: `Pipeline!${targetCol}${pRow}`,
            values: [[safeVal]],
          });
        }
      }
    }

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: batchData,
        },
      })
    );

    const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId));
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });

    // Invalidate caches after recomputes flush
    await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "invoices", "cash"]).catch(() => { });

    // Log activity
    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "JOBS",
      action: "JOB_MARKED_ALREADY_CONFIRMED",
      summary: `Marked job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" as already confirmed (Pipeline Row ${pRow}: Likelihood = 100%, Copied = Yes)`,
      details: {
        jobName,
        endClientName,
        rowNum: pRow,
      }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ handleMarkPipelineAlreadyConfirmed error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleGetDefaultDaysToPay(req, res, sheets) {
  const { clientSheetId, masterSheetId, clientName } = req.body || {};
  let sheetIdClean = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : null;
  let masterIdClean = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;

  if (!masterIdClean && (sheetIdClean || clientName)) {
    try {
      const { clientsArray } = await getAllClients(sheets, { isAdmin: true }, false);
      const found = clientsArray?.find(c =>
        (sheetIdClean && (extractSheetIdFromUrl(c.clientSheetId) === sheetIdClean || extractSheetIdFromUrl(c.masterSheetId) === sheetIdClean)) ||
        (clientName && c.clientName?.toLowerCase() === clientName.toLowerCase())
      );
      if (found?.masterSheetId) {
        masterIdClean = extractSheetIdFromUrl(found.masterSheetId) || found.masterSheetId;
      }
    } catch (lookupErr) {
      console.warn("Could not resolve masterSheetId in handleGetDefaultDaysToPay:", lookupErr.message);
    }
  }

  try {
    const tols = await getToleranceValues(sheets, masterIdClean || sheetIdClean);
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    const defaultDays = !isNaN(b52Val) && b52Val >= 0 && b52Val <= 365 ? b52Val : 30;
    return res.status(200).json({ success: true, defaultDaysToPay: defaultDays });
  } catch (err) {
    return res.status(200).json({ success: true, defaultDaysToPay: 30 });
  }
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
 * Builds A:B and AI clear writes for trailing empty Project child rows,
 * updates group.allRows and prunes cleared rows from group.allRowNums in-place.
 */
export function buildEmptyProjectChildRowClearWrites_(group, targetTab) {
  const trailingEmptyChildRows = findTrailingEmptyProjectChildRows_(group, targetTab);
  if (trailingEmptyChildRows.length === 0) {
    return { trailingEmptyChildRows: [], clearWrites: [] };
  }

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

export async function handleTidyJobLayout(req, res, sheets) {
  const {
    clientSheetId,
    masterSheetId,
    clientName,
    tabName = "Confirmed",
    confirmedRow,
    endClientName,
    jobName,
    automationCommanderSheetId,
  } = req.body || {};

  const rawClientSheetId = clientSheetId ? unwrapSheetId(clientSheetId) : "";
  const rawMasterSheetId = masterSheetId ? unwrapSheetId(masterSheetId) : "";
  if (
    rawClientSheetId === "__INVALID_WS_TOKEN__" ||
    rawClientSheetId === "__RAW_SHEET_ID_FORBIDDEN__" ||
    rawMasterSheetId === "__INVALID_WS_TOKEN__" ||
    rawMasterSheetId === "__RAW_SHEET_ID_FORBIDDEN__"
  ) {
    return res.status(403).json({ success: false, error: "Forbidden: Invalid or unauthorized workspace reference" });
  }

  let resolvedClientSheetId = (extractSheetIdFromUrl(rawClientSheetId) || rawClientSheetId || "").trim();
  let resolvedMasterSheetId = (extractSheetIdFromUrl(rawMasterSheetId) || rawMasterSheetId || "").trim();

  if (!resolvedClientSheetId && clientName) {
    resolvedClientSheetId = (await resolveClientSheetIdByClientName(sheets, clientName).catch(() => "")) || "";
    if (!resolvedClientSheetId) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      resolvedClientSheetId = supaCtx?.clientSheetId || "";
      if (!resolvedMasterSheetId && supaCtx?.masterSheetId) {
        resolvedMasterSheetId = supaCtx.masterSheetId;
      }
    }
  }
  if (!resolvedMasterSheetId && clientName) {
    resolvedMasterSheetId = (await resolveMasterSheetIdByClientName(sheets, clientName).catch(() => "")) || "";
    if (!resolvedMasterSheetId) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      if (supaCtx?.masterSheetId) {
        resolvedMasterSheetId = supaCtx.masterSheetId;
      }
    }
  }

  if (!resolvedClientSheetId) {
    return res.status(400).json({ success: false, error: "Could not find client spreadsheet ID for this job." });
  }

  const sessionUser = req._liveSessionUser || getSessionUser(req);
  if (!req.isSystemAuthorized && !sessionUser?.isAdmin) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Admin privileges required for this action.",
    });
  }
  if (!req.isSystemAuthorized) {
    const binding = await assertSetupClientSheetBinding(sessionUser, {
      clientName: clientName || "",
      masterSheetId: resolvedMasterSheetId,
      clientSheetId: resolvedClientSheetId,
      sheets,
    });
    if (!binding.authorized) {
      return res.status(binding.status || 403).json({
        success: false,
        error: binding.error || "Forbidden",
      });
    }
  }

  const targetTab = String(tabName || "Confirmed").trim();
  if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName" });
  }

  try {
    const sheetIdClean = resolvedClientSheetId;
    const norm = (s) => String(s || "").trim().toLowerCase();
    const targetClient = norm(endClientName);
    const targetJob = norm(jobName);

    let seedRow = parseInt(confirmedRow, 10);
    if (isNaN(seedRow) || seedRow < 2) seedRow = 0;

    const tidySbCtx = await resolveSupabaseSheetContext({
      clientSheetId: sheetIdClean,
      masterSheetId: resolvedMasterSheetId,
      clientName: clientName || "",
    }).catch(() => null);

    if (
      tidySbCtx?.clientId &&
      tidySbCtx.clientMode === "supabase" &&
      tidySbCtx.jobsMode === "relational" &&
      tidySbCtx.jobsReadMode === "relational"
    ) {
      if (tidySbCtx.sheetBridgeMode === "off") {
        return res.status(200).json({
          success: true,
          skippedBridgeOff: true,
          changed: false,
          message: "Sheet layout tidy skipped — Google Sheet Bridge is off for this client.",
        });
      }
      const [{ repackClientBridgeLayoutMap }, { pushSupabaseClientToSheet }, { getSupabaseAdmin }] =
        await Promise.all([
          import("./phase8BridgeLayoutService.js"),
          import("./clientSheetBridgeService.js"),
          import("./supabaseClient.js"),
        ]);
      const supabase = getSupabaseAdmin();
      const tabType = targetTab === "Pipeline" ? "pipeline" : "confirmed";
      const { data: tabJobs, error: jobsErr } = await supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, customer_name, job_name")
        .eq("client_id", tidySbCtx.clientId)
        .eq("tab_type", tabType);
      if (jobsErr) throw new Error(`Failed loading ${targetTab} jobs: ${jobsErr.message}`);

      const reqJobUuid = String(req.body?.jobUuid || "").trim();
      let matchedJob = reqJobUuid ? (tabJobs || []).find((j) => j.id === reqJobUuid) : null;
      if (!matchedJob && seedRow > 0) {
        const atSeed = (tabJobs || []).find((j) => Number(j.sheet_row_num) === seedRow);
        if (
          atSeed &&
          (!targetJob || norm(atSeed.job_name) === targetJob) &&
          (!targetClient || norm(atSeed.customer_name) === targetClient)
        ) {
          matchedJob = atSeed;
        }
      }
      if (!matchedJob && targetClient && targetJob) {
        matchedJob = (tabJobs || []).find(
          (j) => norm(j.customer_name) === targetClient && norm(j.job_name) === targetJob
        );
      }
      if (!matchedJob && targetJob) {
        matchedJob = (tabJobs || []).find((j) => norm(j.job_name) === targetJob);
      }
      if (!matchedJob) {
        return res.status(404).json({ success: false, error: "Could not locate this job in Pulse." });
      }

      const repackRes = await repackClientBridgeLayoutMap(tidySbCtx, {
        tabNames: [targetTab],
        targetJobId: matchedJob.id,
        recompute: true,
      });
      const changed = Number(repackRes?.repackedJobs || 0) > 0;
      if (tidySbCtx.sheetBridgeMode === "live" && changed) {
        await pushSupabaseClientToSheet(tidySbCtx.clientName);
      }

      const resolvedJobLabel = `${String(matchedJob.customer_name || endClientName || "").trim()} - ${String(matchedJob.job_name || jobName || "").trim()}`.replace(/^ - | - $/g, "");
      const summary = changed
        ? `Tidied sheet layout for "${resolvedJobLabel || "Job"}"`
        : `Sheet layout for "${resolvedJobLabel || "Job"}" is already tidy`;

      await invalidatePmaClientCache(
        sheetIdClean,
        resolvedMasterSheetId || tidySbCtx.masterSheetId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      if (changed) {
        logPmaActivity(sheets, {
          automationCommanderSheetId,
          clientName: tidySbCtx.clientName || clientName || "",
          category: "JOBS",
          action: "Sheet layout tidied",
          summary,
          details: {
            endClient: matchedJob.customer_name || endClientName || "",
            jobName: matchedJob.job_name || jobName || "",
            tabName: targetTab,
            jobUuid: matchedJob.id,
            sheetBridgePushed: tidySbCtx.sheetBridgeMode === "live",
          },
        }).catch((logErr) => console.error("PMA log failed:", logErr));
      }

      return res.status(200).json({
        success: true,
        changed,
        summary,
        normalizedInvoiceSlots: [],
        normalizedExpenseSlots: [],
        clearedEmptyChildRows: [],
      });
    }

    let group = seedRow
      ? await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [seedRow]).catch(() => null)
      : null;

    const groupClient = norm(group?.parentRow?.[0]);
    const groupJob = norm(group?.parentRow?.[1]);
    const matchesIdentity = Boolean(
      group &&
      (!targetJob || groupJob === targetJob) &&
      (!targetClient || groupClient === targetClient)
    );

    if (!matchesIdentity && (targetJob || targetClient)) {
      const scanResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A2:B5000`,
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      );
      const rows = scanResp.data?.values || [];
      let foundRow = 0;
      for (let i = 0; i < rows.length; i++) {
        const c = norm(rows[i]?.[0]);
        const j = norm(rows[i]?.[1]);
        if (targetClient && targetJob && c === targetClient && j === targetJob) {
          foundRow = i + 2;
          break;
        }
        if (!foundRow && targetJob && j === targetJob) {
          foundRow = i + 2;
        }
      }
      if (foundRow) {
        group = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [foundRow]).catch(() => null);
      }
    }

    if (!group || !Array.isArray(group.allRowNums) || group.allRowNums.length === 0) {
      return res.status(404).json({ success: false, error: "Could not locate this job in Pulse." });
    }

    const resolvedMasterId = resolvedMasterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, clientName).catch(() => ""));
    const preloadedTolerances = resolvedMasterId
      ? await getToleranceValues(sheets, resolvedMasterId).catch(() => null)
      : null;

    const invNorm = await runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, group, "invoice", {
      masterSheetId: resolvedMasterId,
      preloadedTolerances,
      skipUngroup: true,
    });
    const expNorm = await runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, group, "expense", {
      masterSheetId: resolvedMasterId,
      preloadedTolerances,
      skipUngroup: true,
    });

    const trailingEmptyChildRows = Array.from(
      new Set([...(invNorm.clearedEmptyChildRows || []), ...(expNorm.clearedEmptyChildRows || [])])
    ).sort((a, b) => a - b);

    const allWriteData = mergeSlotBatchWrites_(invNorm.batchData, expNorm.batchData);
    const hasTrailingRowCleanup = trailingEmptyChildRows.length > 0;
    const changed = Boolean(allWriteData.length > 0 || invNorm.changed || expNorm.changed);

    const supaCtx = hasTrailingRowCleanup
      ? await resolveSupabaseSheetContext({ clientSheetId: sheetIdClean }).catch(() => null)
      : null;
    const isSupabaseClient = supaCtx?.clientMode === "supabase";

    if (hasTrailingRowCleanup && !isSupabaseClient) {
      await ungroupTrailingEmptyProjectRows_(sheets, sheetIdClean, targetTab, trailingEmptyChildRows);
    }

    if (allWriteData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: allWriteData,
          },
        })
      );
    }

    const resolvedJobLabel = `${String(group.parentRow?.[0] || endClientName || "").trim()} - ${String(group.parentRow?.[1] || jobName || "").trim()}`.replace(/^ - | - $/g, "");
    const summary = changed
      ? `Tidied job layout for "${resolvedJobLabel || "Job"}"`
      : `Job layout for "${resolvedJobLabel || "Job"}" is already tidy`;

    const bgTasks = (async () => {
      if (hasTrailingRowCleanup && isSupabaseClient) {
        await ungroupClearedProjectRowsIfNeeded_(sheets, sheetIdClean, targetTab, trailingEmptyChildRows);
      }
      if (invNorm.relocations.length > 0 || expNorm.relocations.length > 0) {
        await Promise.all([
          invNorm.relocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, group, "invoice", invNorm.relocations)
            : Promise.resolve(),
          expNorm.relocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, group, "expense", expNorm.relocations)
            : Promise.resolve(),
        ]);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, resolvedMasterId, ["jobs", "invoices", "outgoings", "retainers", "cash"]);
      } catch (_) { }
      if (changed) {
        try {
          const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId));
          await logPmaActivity(sheets, {
            automationCommanderSheetId,
            clientName: tenantClient,
            category: "JOBS",
            action: "Job layout tidied",
            summary,
            details: {
              endClient: group.parentRow?.[0] || endClientName || "",
              jobName: group.parentRow?.[1] || jobName || "",
              tabName: targetTab,
              invoiceRelocations: invNorm.relocations.length,
              expenseRelocations: expNorm.relocations.length,
              ...(trailingEmptyChildRows.length > 0 ? { clearedEmptyChildRows: trailingEmptyChildRows } : {}),
            },
          });
        } catch (logErr) {
          console.error("PMA log failed:", logErr);
        }
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      changed,
      summary,
      normalizedInvoiceSlots: invNorm.normalizedSlots,
      normalizedExpenseSlots: expNorm.normalizedSlots,
      clearedEmptyChildRows: trailingEmptyChildRows,
    });
  } catch (err) {
    console.error("❌ handleTidyJobLayout error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}