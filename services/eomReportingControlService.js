import { getSheetsClient, getDriveClient, withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { patchSystemConfigJsonb, mutateSystemConfigJsonbWithLock } from "./systemConfigAtomicService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSessionUser } from "./authService.js";
import { assertSetupClientSheetBinding, sanitizeFormulaInput, getCanonicalAcSheetId, verifyUserAuthorizedForSheet } from "./userPermissions.js";
import { getAllClients, DEFAULT_AC_SHEET_ID } from "./workspaces.js";
import { postGasWebAppLocked } from "../utils/helpers.js";
import { evaluateSafeArithmetic } from "../utils/helpersJobsAndAlerts.js";
import { resolveSupabaseSheetContext, resolveClientSheetIdFromMaster } from "./masterEngineService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { addZeroBudgetCategoriesDirect } from "./relationalViewsService.js";
import { syncVirtualMgmtRepGridNative } from "./masterSyncEngine.js";
import {
  computeNativeMgmtRepForClient,
  invalidateMgmtRepCache,
  buildNativeStyledTables,
  updateGoogleSlidesPresentationNative,
  loadMgmtRepTemplateStyles,
  formatSerialDateIfNumeric,
  parseA1RangeCoords,
  normalizeOverheadCategoryKey,
  buildOverheadCategoryAnchorKey,
  parseAndNormalizeOverheadAnchorKey,
} from "./mgmtRepEngine.js";
import {
  buildJoinedTemplatesMap_,
  eomErrorMsg_,
  getEomSupabaseState_,
  isValidGoogleScriptUrl,
  mirrorEomStatusSheetUpdate_,
  monthStrToEomKey_,
  mutateEomClientMonthStatuses_,
  parseOutgoingsHeaderMonthKey_,
  resolveClientRoutingRow_,
  syncEomTaskStatusToSupabase_,
} from "./eomToolsCore.js";

// ============================================================================
// EOM REPORTING CONTROL (Management Reports & Month-End Email Drafting)
// ============================================================================

export const REPORTING_CONTROL_SHEET_ID = "1uAJS6ZWn0o-GPU9Ea3DIVU9nzQoRnXrMfmBcQYHNJ_s";
export const CLIENT_VERSION_TRACKER_SHEET_ID = "1tx4rRD55-W53-B9Z_kMAJjXMf0nrIE9CCczYXFR84co";
export const DEFAULT_REPORTING_WEBAPP_URL = "";

function parseHeaderToMonthKey_(headerStr) {
  if (!headerStr) return "";
  const s = String(headerStr).trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
  const match = s.match(/^([a-zA-Z]+)[\s-]*(\d{2,4})$/);
  if (match) {
    const m = months[match[1].toLowerCase().slice(0, 3)];
    let y = match[2];
    if (y.length === 2) y = "20" + y;
    if (m && y) return `${y}-${m}`;
  }
  return s;
}

export function resolveAcSheetId_(providedId) {
  if (providedId && String(providedId).trim() !== REPORTING_CONTROL_SHEET_ID) {
    return String(providedId).trim();
  }
  return process.env.AUTOMATION_COMMANDER_SHEET_ID || DEFAULT_AC_SHEET_ID;
}

export const DEFAULT_CHART_REFS = [
  { code: "[MonthSnapshot]", range: "C31:J47", label: "Month snapshot" },
  { code: "[BusinessPerformance]", range: "U106:AA137", label: "Business performance" },
  { code: "[QuarterOutcome]", range: "U202:AA224", label: "Quarter outcome" },
  { code: "[QuarterSnapshot]", range: "C231:J243", label: "Quarter snapshot" },
  { code: "[Overheads20]", range: "AB371:AG391", label: "Overheads 20" },
  { code: "[Overheads30]", range: "AB371:AG401", label: "Overheads 30" },
  { code: "[Overheads40]", range: "AB371:AG411", label: "Overheads 40" },
  { code: "[Overheads60]", range: "AB371:AG431", label: "Overheads 60" },
  { code: "[CurrMonth]", range: "U502:AA533", label: "Current month" },
  { code: "[PerfYTD]", range: "A544:T574", label: "Performance YTD" },
  { code: "[FYForecast]", range: "A643:T674", label: "FY forecast" },
  { code: "[NextFYForecast]", range: "AH643:AV674", label: "Next FY forecast" },
  { code: "[Targets]", range: "A789:M797", label: "Targets" },
  { code: "[Cashflow]", range: "A831:H843", label: "Cashflow" },
  { code: "[Bookings3]", range: "A1016:C1016", label: "Bookings 3m" },
  { code: "[Bookings6]", range: "A983:B983", label: "Bookings 6m" },
  { code: "[Bookings12]", range: "A954:C954", label: "Bookings 12m" },
  { code: "[Pipeline3]", range: "A1143:D1143", label: "Pipeline 3m" },
  { code: "[Pipeline6]", range: "A1112:D1112", label: "Pipeline 6m" },
  { code: "[Pipeline12]", range: "A1081:D1081", label: "Pipeline 12m" },
  { code: "[Util10]", range: "A1223:J1234", label: "Utilisation 10" },
  { code: "[Util15]", range: "A1223:J1239", label: "Utilisation 15" },
  { code: "[Util20]", range: "A1223:J1244", label: "Utilisation 20" }
];

const EOM_REPORTING_STATE_KEY = "eom_reporting_control_state";

function extractDriveResourceIdLocal_(urlOrId) {
  if (!urlOrId) return "";
  const s = String(urlOrId).trim();
  if (/^sb-(?:master|client|recon)-[a-z0-9_-]+$/i.test(s)) return s;
  const folderMatch = s.match(/\/folders\/([a-zA-Z0-9-_]+)/);
  if (folderMatch) return folderMatch[1];
  const fileMatch = s.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (fileMatch) return fileMatch[1];
  const idMatch = s.match(/([a-zA-Z0-9-_]{25,})/);
  return idMatch ? idMatch[1] : "";
}

/**
 * Loads the unified EoM Reporting Control state from Supabase `public.system_config`
 * (`key = 'eom_reporting_control_state'`). Control-plane Google Sheet seed fallbacks were retired in Phase 11 Stage 1.
 */
export async function getEomReportingControlState(_sheets) {
  const sb = getSupabaseAdmin();
  if (sb) {
    try {
      const { data: cfgRow, error } = await sb
        .from("system_config")
        .select("value")
        .eq("key", EOM_REPORTING_STATE_KEY)
        .maybeSingle();
      if (!error && cfgRow?.value && typeof cfgRow.value === "object" && cfgRow.value.seededAt) {
        return cfgRow.value;
      }
    } catch (err) {
      console.warn("[getEomReportingControlState] Supabase read note:", err.message);
    }
  }

  const state = {
    seededAt: new Date().toISOString(),
    systemWebAppUrl: process.env.REPORTING_WEBAPP_URL || DEFAULT_REPORTING_WEBAPP_URL,
    configsByClient: {},
    chartRefs: [...DEFAULT_CHART_REFS],
    reportsLogByClient: {},
    narrativeDrafts: {},
  };

  await saveEomReportingControlState(state).catch((err) => {
    console.warn("[getEomReportingControlState] Lazy seed write note:", err?.message || err);
  });
  return state;
}

export async function saveEomReportingControlState(state) {
  const sb = getSupabaseAdmin();
  if (!sb || !state) return false;
  const { error } = await sb.from("system_config").upsert(
    {
      key: EOM_REPORTING_STATE_KEY,
      value: {
        ...state,
        seededAt: state.seededAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      updated_at: new Date().toISOString(),
    },
    { onConflict: "key" }
  );
  if (error) {
    throw new Error(`Failed saving EOM reporting control state: ${error.message}`);
  }
  return true;
}

function findClientKeyCaseInsensitive_(objMap, clientName) {
  const cleaned = String(clientName || "").trim();
  if (!cleaned || FORBIDDEN_ALLOWLIST_KEYS.has(cleaned.toLowerCase())) return "";
  if (!objMap || typeof objMap !== "object") return cleaned;
  const target = cleaned.toLowerCase();
  const found = Object.keys(objMap).find(
    (k) =>
      Object.prototype.hasOwnProperty.call(objMap, k) &&
      !FORBIDDEN_ALLOWLIST_KEYS.has(k.toLowerCase()) &&
      k.trim().toLowerCase() === target
  );
  return found || cleaned;
}

/**
 * Legacy compatibility no-op (state now lives in Supabase system_config)
 */
export async function ensureEomReportingTabs_(sheets, spreadsheetId = REPORTING_CONTROL_SHEET_ID) {
  return;
}

/**
 * Loads all reporting control clients, configuration, chart references, and latest presentations
 * directly from Supabase (`eom_reporting_control_state` + `clients`).
 */
export async function handleEomGetReportingData(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { eomMonthKey, reportMonthKey } = req.body;
  const targetReportMonth = reportMonthKey || eomMonthKey;

  try {
    const [clientsData, state] = await Promise.all([
      getAllClients(sheets, { isAdmin: true }, false),
      getEomReportingControlState(sheets),
    ]);
    const clientsArray = clientsData.clientsArray || [];
    const configMap = state.configsByClient || {};
    const logsByClient = state.reportsLogByClient || {};
    const systemWebAppUrl = state.systemWebAppUrl || process.env.REPORTING_WEBAPP_URL || DEFAULT_REPORTING_WEBAPP_URL;
    const chartRefs = Array.isArray(state.chartRefs) && state.chartRefs.length > 0 ? state.chartRefs : DEFAULT_CHART_REFS;

    const clients = clientsArray.map((c) => {
      const name = c.clientName;
      const confKey = findClientKeyCaseInsensitive_(configMap, name);
      const logKey = findClientKeyCaseInsensitive_(logsByClient, name);
      const conf = configMap[confKey] || {};
      const folderUrl = conf.folderUrl || c.mgmtReportsFolderUrl || "";
      const history = logsByClient[logKey] || [];
      const monthReport = history.find((h) => h.month === targetReportMonth) || null;
      const latestReport = monthReport || history[0] || null;

      const overheadFinalisedByMonth = conf.overheadFinalisedByMonth || {};
      const overheadFinalisedAt = targetReportMonth ? overheadFinalisedByMonth[targetReportMonth] || null : null;
      const narrativeStatusByMonth = conf.narrativeStatusByMonth || {};
      const narrativeStatusForMonth = targetReportMonth ? narrativeStatusByMonth[targetReportMonth] || null : null;

      const normKey = String(
        c.normalizedKey || String(name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")
      ).trim();
      const synthesizedClientId =
        c.clientSheetId ||
        (c.clientMode === "supabase" && normKey ? `sb-client-${normKey}` : "");
      const synthesizedMasterId =
        c.masterSheetId ||
        (c.masterMode === "supabase" && normKey ? `sb-master-${normKey}` : "");

      return {
        clientId: c.clientId || c.id || "",
        clientName: name,
        clientSheetId: synthesizedClientId,
        masterSheetId: synthesizedMasterId,
        reconSheetId: conf.reconSheetId || c.reconSheetId || "",
        masterSheetUrl: synthesizedMasterId && !String(synthesizedMasterId).startsWith("sb-") ? `https://docs.google.com/spreadsheets/d/${synthesizedMasterId}/edit` : "",
        clientSheetUrl: synthesizedClientId && !String(synthesizedClientId).startsWith("sb-") ? `https://docs.google.com/spreadsheets/d/${synthesizedClientId}/edit` : "",
        folderUrl,
        hasDeckConfigured: !!folderUrl,
        emailTo: conf.emailTo || "",
        emailSubj: conf.emailSubj || "End of month queries",
        emailBody: conf.emailBody || "",
        webAppUrl: conf.webAppUrl || systemWebAppUrl || "",
        latestReport,
        reportHistory: history,
        overheadFinalisedByMonth,
        overheadFinalisedAt,
        isOverheadFinalised: Boolean(overheadFinalisedAt),
        narrativeStatusByMonth,
        narrativeStatusForMonth,
      };
    });

    return res.status(200).json({
      success: true,
      clients,
      systemWebAppUrl,
      chartRefs,
    });
  } catch (err) {
    console.error("❌ handleEomGetReportingData error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export const FORBIDDEN_ALLOWLIST_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normalizeClientAllowlistKey_(name) {
  const key = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!key || FORBIDDEN_ALLOWLIST_KEYS.has(key)) return "";
  return key;
}

export function extractRealDriveId_(urlOrId) {
  const id = extractDriveResourceIdLocal_(urlOrId);
  if (!id || /^sb-/i.test(id)) return "";
  return id;
}

function addEmailsToSet_(rawEmails, targetSet) {
  if (!rawEmails) return;
  String(rawEmails)
    .split(/[,;\n]/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))
    .forEach((email) => targetSet.add(email));
}

/**
 * Returns authoritative per-client reporting allowlists from Supabase (`clients` + `eom_reporting_control_state`)
 * for the Reporting Control Apps Script Web App (`EMAIL`, `COPY_DECK`, `APPLY_NARRATIVE`, `GENERATE`, `UPDATE`).
 */
export async function handleEomGetReportingAllowlists(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!req.isReportingAuthorized && !req.isCronAuthorized && !sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Forbidden." });
  }

  try {
    const [clientsData, state] = await Promise.all([
      getAllClients(sheets, { isAdmin: true }, false),
      getEomReportingControlState(sheets),
    ]);

    const byClient = Object.create(null);
    const getOrCreate_ = (clientName) => {
      const key = normalizeClientAllowlistKey_(clientName);
      if (!key) return null;
      if (!byClient[key]) {
        byClient[key] = {
          masterIds: new Set(),
          reconIds: new Set(),
          folderIds: new Set(),
          presentationIds: new Set(),
          allowedEmails: new Set(),
        };
      }
      return byClient[key];
    };

    for (const c of clientsData?.clientsArray || []) {
      const entry = getOrCreate_(c?.clientName);
      if (!entry) continue;
      const mId = extractRealDriveId_(c.masterSheetId);
      if (mId) entry.masterIds.add(mId);
      const rId = extractRealDriveId_(c.reconSheetId);
      if (rId) entry.reconIds.add(rId);
      const fId = extractRealDriveId_(c.mgmtReportsFolderUrl);
      if (fId) entry.folderIds.add(fId);
    }

    for (const [cName, conf] of Object.entries(state?.configsByClient || {})) {
      if (cName === "__SYSTEM__" || !conf || typeof conf !== "object") continue;
      const entry = getOrCreate_(cName);
      if (!entry) continue;
      addEmailsToSet_(conf.emailTo, entry.allowedEmails);
      const fId = extractRealDriveId_(conf.folderUrl);
      if (fId) entry.folderIds.add(fId);
      const rId = extractRealDriveId_(conf.reconSheetId);
      if (rId) entry.reconIds.add(rId);
    }

    for (const [cName, history] of Object.entries(state?.reportsLogByClient || {})) {
      const entry = getOrCreate_(cName);
      if (!entry) continue;
      for (const item of Array.isArray(history) ? history : []) {
        const pId = extractRealDriveId_(item?.reportUrl);
        if (pId) entry.presentationIds.add(pId);
      }
    }

    for (const draft of Object.values(state?.narrativeDrafts || {})) {
      if (!draft?.clientName) continue;
      const entry = getOrCreate_(draft.clientName);
      if (!entry) continue;
      const pId = extractRealDriveId_(draft.presentationId);
      if (pId) entry.presentationIds.add(pId);
    }

    const serialized = Object.create(null);
    for (const key of Object.keys(byClient)) {
      if (FORBIDDEN_ALLOWLIST_KEYS.has(key)) continue;
      const e = byClient[key];
      serialized[key] = {
        masterIds: Array.from(e.masterIds),
        reconIds: Array.from(e.reconIds),
        folderIds: Array.from(e.folderIds),
        presentationIds: Array.from(e.presentationIds),
        allowedEmails: Array.from(e.allowedEmails),
      };
    }

    return res.status(200).json({ success: true, byClient: serialized });
  } catch (err) {
    console.error("❌ handleEomGetReportingAllowlists error:", err);
    return res.status(500).json({ success: false, error: "Failed to load reporting allowlists." });
  }
}

/**
 * Verifies a Google Slides presentation ID belongs to the target client via
 * reportsLog / narrativeDrafts allowlists or Drive folder parent verification.
 * Fails closed if the presentation cannot be proven to belong to `clientName`.
 */
export async function assertPresentationOwnedByClient_({
  sheets = null,
  drive = null,
  clientName = "",
  presentationId = "",
  preloadedState = null,
  preloadedClientsData = null,
} = {}) {
  const cleanPresId = extractRealDriveId_(presentationId);
  if (!cleanPresId || !/^[a-zA-Z0-9_-]{15,128}$/.test(cleanPresId)) {
    return { ok: false, error: "Invalid presentation ID." };
  }
  const cleanClient = normalizeClientAllowlistKey_(clientName);
  if (!cleanClient) {
    return { ok: false, error: "Invalid client name." };
  }

  const [state, clientsData] = await Promise.all([
    preloadedState ? Promise.resolve(preloadedState) : getEomReportingControlState(sheets),
    preloadedClientsData ? Promise.resolve(preloadedClientsData) : getAllClients(sheets, { isAdmin: true }, false),
  ]);

  const allowedPresentationIds = new Set();
  const allowedFolderIds = new Set();

  for (const c of clientsData?.clientsArray || []) {
    if (normalizeClientAllowlistKey_(c?.clientName) !== cleanClient) continue;
    const fId = extractRealDriveId_(c.mgmtReportsFolderUrl);
    if (fId) allowedFolderIds.add(fId);
  }

  for (const [cName, conf] of Object.entries(state?.configsByClient || {})) {
    if (cName === "__SYSTEM__" || !conf || typeof conf !== "object") continue;
    if (normalizeClientAllowlistKey_(cName) !== cleanClient) continue;
    const fId = extractRealDriveId_(conf.folderUrl);
    if (fId) allowedFolderIds.add(fId);
  }

  for (const [cName, history] of Object.entries(state?.reportsLogByClient || {})) {
    if (normalizeClientAllowlistKey_(cName) !== cleanClient) continue;
    for (const item of Array.isArray(history) ? history : []) {
      const pId = extractRealDriveId_(item?.reportUrl);
      if (pId) allowedPresentationIds.add(pId);
    }
  }

  for (const draft of Object.values(state?.narrativeDrafts || {})) {
    if (!draft?.clientName || normalizeClientAllowlistKey_(draft.clientName) !== cleanClient) continue;
    const pId = extractRealDriveId_(draft.presentationId);
    if (pId) allowedPresentationIds.add(pId);
  }

  if (allowedPresentationIds.has(cleanPresId)) {
    return { ok: true, presentationId: cleanPresId, verifiedBy: "allowlist" };
  }

  if (allowedFolderIds.size > 0) {
    try {
      const driveClient = drive || (await getDriveClient());
      const fileMeta = await withRetry(() =>
        driveClient.files.get({
          fileId: cleanPresId,
          fields: "id,parents,trashed",
          supportsAllDrives: true,
        })
      );
      if (!fileMeta?.data?.id || fileMeta.data.trashed) {
        return { ok: false, error: "Forbidden: presentation is missing or trashed." };
      }
      const parents = Array.isArray(fileMeta.data.parents) ? fileMeta.data.parents : [];
      if (parents.some((p) => allowedFolderIds.has(p))) {
        return { ok: true, presentationId: cleanPresId, verifiedBy: "drive_folder" };
      }
      // Check 1 ancestor parent hop for nested month/archive subfolders inside the client folder
      for (const pId of parents) {
        if (!/^[a-zA-Z0-9_-]{10,128}$/.test(String(pId || ""))) continue;
        const parentMeta = await withRetry(() =>
          driveClient.files.get({
            fileId: pId,
            fields: "id,parents,trashed",
            supportsAllDrives: true,
          })
        ).catch(() => null);
        const grandParents = Array.isArray(parentMeta?.data?.parents) ? parentMeta.data.parents : [];
        if (parentMeta?.data?.id && !parentMeta.data.trashed && grandParents.some((gp) => allowedFolderIds.has(gp))) {
          return { ok: true, presentationId: cleanPresId, verifiedBy: "drive_subfolder" };
        }
      }
    } catch (driveErr) {
      console.warn(`[assertPresentationOwnedByClient_] Drive check note for ${cleanPresId}:`, driveErr?.message || driveErr);
    }
  }

  return { ok: false, error: "Forbidden: presentation is not authorized for this client." };
}

/**
 * Saves reporting email template, folder, or system web app URL to Supabase `eom_reporting_control_state`
 */
export async function handleEomSaveReportingConfig(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { clientName, emailTo, emailSubj, emailBody, folderUrl, webAppUrl } = req.body;
  const cleanClientName = String(clientName || "").trim();
  if (!cleanClientName || FORBIDDEN_ALLOWLIST_KEYS.has(cleanClientName.toLowerCase())) {
    return res.status(400).json({ success: false, error: "Missing or invalid clientName." });
  }

  try {
    const state = await getEomReportingControlState(sheets);
    const now = new Date().toISOString();

    if (cleanClientName === "__SYSTEM__") {
      if (webAppUrl !== undefined) {
        const lockedUrl = resolveLockedReportingWebAppUrl(webAppUrl);
        if (!lockedUrl) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: System Reporting Web App URL must strictly match the server-configured REPORTING_WEBAPP_URL.",
          });
        }
        const patchRes = await patchSystemConfigJsonb({
          key: EOM_REPORTING_STATE_KEY,
          topPatch: { systemWebAppUrl: lockedUrl, updatedAt: now, seededAt: state.seededAt || now },
        });
        if (!patchRes.ok) throw new Error(patchRes.error?.message || "Failed saving system reporting config.");
      }
    } else {
      const cleanedWebAppUrl = webAppUrl !== undefined ? String(webAppUrl).trim() : undefined;
      let nextWebAppUrl = cleanedWebAppUrl;
      if (cleanedWebAppUrl !== undefined && cleanedWebAppUrl !== "") {
        const lockedUrl = resolveLockedReportingWebAppUrl(cleanedWebAppUrl);
        if (!lockedUrl) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: Client Reporting Web App URL must strictly match the server-configured REPORTING_WEBAPP_URL.",
          });
        }
        nextWebAppUrl = lockedUrl;
      }
      if (!state.configsByClient || typeof state.configsByClient !== "object") {
        state.configsByClient = Object.create(null);
      }
      const confKey = findClientKeyCaseInsensitive_(state.configsByClient, cleanClientName);
      if (!confKey || FORBIDDEN_ALLOWLIST_KEYS.has(confKey.toLowerCase())) {
        return res.status(400).json({ success: false, error: "Invalid clientName." });
      }
      const prev = Object.prototype.hasOwnProperty.call(state.configsByClient, confKey)
        ? state.configsByClient[confKey] || {}
        : {};
      const nextConf = {
        ...prev,
        emailTo: emailTo !== undefined ? emailTo : prev.emailTo || "",
        emailSubj: emailSubj !== undefined ? emailSubj : prev.emailSubj || "",
        emailBody: emailBody !== undefined ? emailBody : prev.emailBody || "",
        folderUrl: folderUrl !== undefined ? folderUrl : prev.folderUrl || "",
        webAppUrl: nextWebAppUrl !== undefined ? nextWebAppUrl : prev.webAppUrl || "",
        updatedAt: now,
      };
      const patchRes = await patchSystemConfigJsonb({
        key: EOM_REPORTING_STATE_KEY,
        topPatch: { updatedAt: now, seededAt: state.seededAt || now },
        nestedPatches: { configsByClient: { [confKey]: nextConf } },
      });
      if (!patchRes.ok) throw new Error(patchRes.error?.message || "Failed saving client reporting config.");
    }

    return res.status(200).json({ success: true, clientName: cleanClientName });
  } catch (err) {
    console.error("❌ handleEomSaveReportingConfig error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * Saves (creates or updates) a chart and table reference in Supabase `eom_reporting_control_state`
 */
export async function handleEomSaveChartRef(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { code, range, label, originalCode } = req.body;
  if (!code || !range) {
    return res.status(400).json({ success: false, error: "Both code and range are required." });
  }

  const rawCode = String(code).trim();
  const cleanCode = rawCode.startsWith("[") && rawCode.endsWith("]") ? rawCode : `[${rawCode.replace(/^\[+|\]+$/g, "")}]`;
  const cleanRange = String(range).trim();
  const parsedRange = /^(?:MgmtRep!)?[A-Z]{1,3}\d{1,5}:[A-Z]{1,3}\d{1,5}$/i.test(cleanRange)
    ? parseA1RangeCoords(cleanRange)
    : null;
  if (!parsedRange || parsedRange.endRow0 < parsedRange.startRow0 || parsedRange.endCol0 < parsedRange.startCol0) {
    return res.status(400).json({ success: false, error: "Range must be a valid MgmtRep A1 cell range (e.g. C31:J47)." });
  }
  const cleanLabel = String(label || "").trim() || cleanCode.replace(/^\[|\]$/g, "");

  try {
    await getEomReportingControlState(sheets);
    const lookupCode = originalCode || cleanCode;
    const newItem = { code: cleanCode, range: cleanRange, label: cleanLabel };
    const mutRes = await mutateSystemConfigJsonbWithLock({
      key: EOM_REPORTING_STATE_KEY,
      mutatorFn: (curState) => {
        const refs = Array.isArray(curState.chartRefs) ? [...curState.chartRefs] : [...DEFAULT_CHART_REFS];
        const existingIdx = refs.findIndex((r) => String(r.code || "").trim() === lookupCode);
        if (existingIdx !== -1) refs[existingIdx] = newItem;
        else refs.push(newItem);
        const now = new Date().toISOString();
        return {
          ...curState,
          chartRefs: refs,
          seededAt: curState.seededAt || now,
          updatedAt: now,
        };
      },
    });
    if (!mutRes.ok) throw new Error(mutRes.error?.message || "Failed saving chart reference.");

    return res.status(200).json({
      success: true,
      message: `Reference ${cleanCode} saved successfully.`,
      chartRef: newItem,
    });
  } catch (err) {
    console.error("❌ handleEomSaveChartRef error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * Deletes a chart and table reference from Supabase `eom_reporting_control_state`
 */
export async function handleEomDeleteChartRef(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { code } = req.body;
  if (!code) {
    return res.status(400).json({ success: false, error: "Missing code to delete." });
  }

  try {
    await getEomReportingControlState(sheets);
    const mutRes = await mutateSystemConfigJsonbWithLock({
      key: EOM_REPORTING_STATE_KEY,
      mutatorFn: (curState) => {
        const refs = Array.isArray(curState.chartRefs) ? [...curState.chartRefs] : [...DEFAULT_CHART_REFS];
        const targetIdx = refs.findIndex((r) => String(r.code || "").trim() === code);
        if (targetIdx === -1) {
          return { __abort: true, result: { notFound: true } };
        }
        refs.splice(targetIdx, 1);
        const now = new Date().toISOString();
        return {
          ...curState,
          chartRefs: refs,
          seededAt: curState.seededAt || now,
          updatedAt: now,
        };
      },
    });
    if (mutRes.aborted && mutRes.result?.notFound) {
      return res.status(404).json({ success: false, error: `Reference ${code} not found.` });
    }
    if (!mutRes.ok) throw new Error(mutRes.error?.message || "Failed deleting chart reference.");

    return res.status(200).json({ success: true, message: `Reference ${code} deleted successfully.` });
  } catch (err) {
    console.error("❌ handleEomDeleteChartRef error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}


/**
 * Resolves the canonical Reporting Web App URL from server environment configuration.
 * Rejects any caller-supplied override that does not strictly match the canonical URL.
 */
export function resolveLockedReportingWebAppUrl(requestedUrl = "") {
  const canonical = String(process.env.REPORTING_WEBAPP_URL || DEFAULT_REPORTING_WEBAPP_URL || "").trim();
  if (!canonical || !isValidGoogleScriptUrl(canonical)) return "";
  const requested = String(requestedUrl || "").trim();
  if (requested && requested !== canonical) {
    return "";
  }
  return canonical;
}

/**
 * Posts JSON to a locked Google Apps Script Web App URL with redirect:"manual".
 * Only follows GAS ContentService GET echoes on script.googleusercontent.com without secrets.
 */
export async function postGasWebAppLocked_(targetUrl, payload) {
  return await postGasWebAppLocked(targetUrl, payload);
}

/**
 * Proxies a PING test to the GAS Reporting Web App from the backend to prevent browser CORS blocks
 */
export async function handleEomTestReportingWebApp(req, res) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { webAppUrl } = req.body || {};
  const cleanUrl = String(webAppUrl || "").trim();
  if (!cleanUrl) {
    return res.status(400).json({ success: false, error: "Missing Web App URL to test." });
  }

  if (!isValidGoogleScriptUrl(cleanUrl)) {
    return res.status(400).json({
      success: false,
      error: "Invalid Web App URL: Target URL must strictly be a Google Apps Script Web App ending with /exec."
    });
  }

  const lockedUrl = resolveLockedReportingWebAppUrl(cleanUrl);
  if (!lockedUrl) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Reporting Web App URL does not match the server-configured canonical endpoint."
    });
  }

  try {
    const candidateSecrets = [
      (process.env.REPORTING_WEBAPP_SECRET || "").trim(),
    ].filter(Boolean);
    if (candidateSecrets.length === 0) {
      return res.status(500).json({
        success: false,
        error: "Reporting Web App secret is not configured on the server."
      });
    }
    let gasResp = null;
    let gasText = "";
    let gasData = null;
    for (const secret of candidateSecrets) {
      gasResp = await postGasWebAppLocked_(lockedUrl, { action: "PING", secret });
      gasText = await gasResp.text();
      gasData = null;
      try { gasData = JSON.parse(gasText); } catch (e) { }
      if (!gasData || gasData.success || !String(gasData.error || "").includes("Invalid secret token")) {
        break;
      }
    }

    if (!gasData) {
      return res.status(200).json({
        success: false,
        error: `Server returned HTTP ${gasResp.status} (${gasText.slice(0, 100).replace(/<[^>]*>/g, '').trim() || 'non-JSON response'}).`
      });
    }

    if (!gasData.success) {
      return res.status(200).json({
        success: false,
        error: gasData.error || "Web App returned failure."
      });
    }

    return res.status(200).json({
      success: true,
      message: gasData.message || "Connection successful!"
    });
  } catch (err) {
    return res.status(200).json({
      success: false,
      error: `Connection error: ${err.message}`
    });
  }
}

function colIdxToLetter_(idx) {
  let letter = "";
  let n = idx;
  while (n >= 0) {
    letter = String.fromCharCode((n % 26) + 65) + letter;
    n = Math.floor(n / 26) - 1;
  }
  return letter;
}

function formatMonthKeyShort_(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || "";
  const [y, m] = monthKey.split("-").map(Number);
  const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mStr = shortMonths[m - 1] || "Jan";
  const yStr = String(y).slice(-2);
  return `${mStr} ${yStr}`;
}

/**
 * Updates the ReportsLog history in Supabase `eom_reporting_control_state`
 */
async function updateReportsLogMatrix_(sheets, rcId, clientName, reportUrl, effectiveReportMonth) {
  if (!clientName || !reportUrl || !effectiveReportMonth) return;
  try {
    const state = await getEomReportingControlState(sheets);
    if (!state.reportsLogByClient || typeof state.reportsLogByClient !== "object") {
      state.reportsLogByClient = Object.create(null);
    }
    const logKey = findClientKeyCaseInsensitive_(state.reportsLogByClient, clientName);
    if (!logKey || FORBIDDEN_ALLOWLIST_KEYS.has(logKey.toLowerCase())) return;
    const existingList = Object.prototype.hasOwnProperty.call(state.reportsLogByClient, logKey)
      ? state.reportsLogByClient[logKey]
      : [];
    const list = Array.isArray(existingList) ? [...existingList] : [];
    const shortHeader = formatMonthKeyShort_(effectiveReportMonth);
    const entry = {
      month: effectiveReportMonth,
      reportUrl,
      reportName: `${clientName} Management Report (${shortHeader || effectiveReportMonth})`,
      createdAt: new Date().toISOString(),
    };
    const existingIdx = list.findIndex((item) => item.month === effectiveReportMonth);
    if (existingIdx !== -1) {
      list[existingIdx] = entry;
    } else {
      list.unshift(entry);
    }
    list.sort((a, b) => String(b.month || "").localeCompare(String(a.month || "")));
    const now = new Date().toISOString();
    const patchRes = await patchSystemConfigJsonb({
      key: EOM_REPORTING_STATE_KEY,
      topPatch: { updatedAt: now, seededAt: state.seededAt || now },
      nestedPatches: { reportsLogByClient: { [logKey]: list } },
    });
    if (!patchRes.ok) {
      console.warn(`[updateReportsLogMatrix_] Note for ${clientName}:`, patchRes.error?.message || "unknown error");
    }
  } catch (err) {
    console.warn(`[updateReportsLogMatrix_] Note for ${clientName}:`, err.message);
  }
}

/**
 * Native replacement for `updateReconTab` in `reporting-control/Code.gs`:
 * Ensures the `yyMM` tab exists on the client's Recon Sheet by duplicating `Template`,
 * moving it to index 1, setting A1 to `${reportMonthKey}-01`, and formatting A1 as `mmm yy`.
 */
export async function updateReconTabNative_(sheets, reconSheetId, reportMonthKey, clientName = "") {
  const cleanReconId = extractDriveResourceIdLocal_(reconSheetId);
  if ((!cleanReconId && !clientName) || !reportMonthKey || !/^\d{4}-\d{2}$/.test(reportMonthKey)) return;
  try {
    const [yStr, mStr] = reportMonthKey.split("-");
    const targetTabName = `${yStr.slice(-2)}${mStr}`;
    const rawDate = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, 1));
    const { ensureReconTabExistsDirect } = await import("./relationalReconService.js");
    const directRes = await ensureReconTabExistsDirect({
      reconSheetId: cleanReconId,
      targetCode: targetTabName,
      rawDate,
      clientName: clientName || "Client",
    });
    if (directRes?.handled) {
      return;
    }

    const supaCtx = await resolveSupabaseSheetContext({
      clientName,
      spreadsheetId: cleanReconId,
    }).catch(() => null);
    if (!cleanReconId || /^sb-/i.test(cleanReconId) || supaCtx?.gridStorageRetired) {
      return;
    }

    const activeSheets = sheets || (await getSheetsClient());
    const meta = await withRetry(() =>
      activeSheets.spreadsheets.get({
        spreadsheetId: cleanReconId,
        fields: "sheets.properties(sheetId,title,index)",
      })
    );
    const allSheets = meta.data.sheets || [];
    if (allSheets.some((s) => s.properties?.title === targetTabName)) {
      return; // Tab already exists
    }
    const templateSheet = allSheets.find((s) => s.properties?.title === "Template");
    if (!templateSheet) return;

    const copyResp = await withRetry(() =>
      activeSheets.spreadsheets.sheets.copyTo({
        spreadsheetId: cleanReconId,
        sheetId: templateSheet.properties.sheetId,
        requestBody: { destinationSpreadsheetId: cleanReconId },
      })
    );
    const newSheetId = copyResp.data.sheetId;

    await withRetry(() =>
      activeSheets.spreadsheets.batchUpdate({
        spreadsheetId: cleanReconId,
        requestBody: {
          requests: [
            {
              updateSheetProperties: {
                properties: {
                  sheetId: newSheetId,
                  title: targetTabName,
                  index: 0,
                },
                fields: "title,index",
              },
            },
            {
              repeatCell: {
                range: {
                  sheetId: newSheetId,
                  startRowIndex: 0,
                  endRowIndex: 1,
                  startColumnIndex: 0,
                  endColumnIndex: 1,
                },
                cell: {
                  userEnteredFormat: {
                    numberFormat: { type: "DATE", pattern: "mmm yy" },
                  },
                },
                fields: "userEnteredFormat.numberFormat",
              },
            },
          ],
        },
      })
    );

    await withRetry(() =>
      activeSheets.spreadsheets.values.update({
        spreadsheetId: cleanReconId,
        range: `'${targetTabName}'!A1`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [[`${reportMonthKey}-01`]] },
      })
    );
  } catch (err) {
    console.warn(`[updateReconTabNative_] Note for ${cleanReconId || clientName}:`, err.message);
  }
}

/**
 * Resolves the target Google Slides presentation for UPDATE or creates it from the previous
 * month's presentation for GENERATE (trying Drive API `files.copy` first and falling back
 * to the lightweight sheetless GAS `COPY_DECK` helper when personal My Drive quota applies).
 */
async function resolveOrCreateClientPresentation_({
  drive,
  clientName,
  folderUrl,
  reportMonthKey,
  mode,
  isFirstBatch,
  state,
  targetWebAppUrl,
  candidateSecrets,
}) {
  const folderId = extractRealDriveId_(folderUrl);
  if (!folderId) {
    throw new Error(`Missing Management Reports folder URL for ${clientName}.`);
  }

  const nowUtc = new Date();
  const fallbackYm = `${nowUtc.getUTCFullYear()}-${String(nowUtc.getUTCMonth() + 1).padStart(2, "0")}`;
  const validMonthKey = /^\d{4}-\d{2}$/.test(String(reportMonthKey || "")) ? String(reportMonthKey) : fallbackYm;
  const [yNum, mNum] = validMonthKey.split("-").map(Number);
  const prevY = mNum === 1 ? yNum - 1 : yNum;
  const prevM = mNum === 1 ? 12 : mNum - 1;
  const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const targetCode = `${String(yNum).slice(-2)}${String(mNum).padStart(2, "0")}`;
  const templateCode = `${String(prevY).slice(-2)}${String(prevM).padStart(2, "0")}`;
  const targetFileStr = `${shortMonths[mNum - 1]} ${String(yNum).slice(-2)}`;
  const templateFileStr = `${shortMonths[prevM - 1]} ${String(prevY).slice(-2)}`;
  const targetCompactStr = `${shortMonths[mNum - 1]}${String(yNum).slice(-2)}`;
  const templateCompactStr = `${shortMonths[prevM - 1]}${String(prevY).slice(-2)}`;

  const listResp = await withRetry(() =>
    drive.files.list({
      q: `'${folderId}' in parents and mimeType = 'application/vnd.google-apps.presentation' and trashed = false`,
      fields: "files(id, name, webViewLink, modifiedTime)",
      orderBy: "name desc, modifiedTime desc",
      pageSize: 50,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    })
  );
  const files = listResp.data.files || [];

  const existingTargetFile = files.find((f) => String(f.name || "").includes(targetCode));

  if (mode === "UPDATE" || !isFirstBatch) {
    if (existingTargetFile) {
      return {
        presentationId: existingTargetFile.id,
        reportUrl: existingTargetFile.webViewLink || `https://docs.google.com/presentation/d/${existingTargetFile.id}/edit`,
        reportName: existingTargetFile.name,
      };
    }
    const logKey = findClientKeyCaseInsensitive_(state?.reportsLogByClient, clientName);
    const logHit = (state?.reportsLogByClient?.[logKey] || []).find((h) => h.month === reportMonthKey);
    const logPresId = extractRealDriveId_(logHit?.reportUrl);
    if (logPresId) {
      return {
        presentationId: logPresId,
        reportUrl: logHit.reportUrl,
        reportName: logHit.reportName || `${clientName} Management Report (${targetFileStr})`,
      };
    }
    throw new Error(`No existing presentation containing "${targetCode}" found in folder for ${clientName}.`);
  }

  // mode === "GENERATE" on first batch:
  if (existingTargetFile) {
    return {
      presentationId: existingTargetFile.id,
      reportUrl: existingTargetFile.webViewLink || `https://docs.google.com/presentation/d/${existingTargetFile.id}/edit`,
      reportName: existingTargetFile.name,
    };
  }

  let templateFile = files.find((f) => String(f.name || "").includes(templateCode));
  if (!templateFile) {
    templateFile = files.find((f) => /\b2\d(0[1-9]|1[0-2])\b/.test(String(f.name || ""))) || files[0];
  }
  if (!templateFile) {
    throw new Error(`No template presentation (${templateCode}) found in folder for ${clientName}.`);
  }

  const rawTplName = String(templateFile.name || `${clientName} ${targetCode} Management Report ${targetCompactStr}`);
  const actualCodeMatch = rawTplName.match(/\b(2\d(?:0[1-9]|1[0-2]))\b/);
  let sourceCode = templateCode;
  let sourceFileStr = templateFileStr;
  let sourceCompactStr = templateCompactStr;
  if (actualCodeMatch && actualCodeMatch[1] !== templateCode) {
    sourceCode = actualCodeMatch[1];
    const srcM = Number(sourceCode.slice(2, 4));
    const srcY2 = sourceCode.slice(0, 2);
    if (srcM >= 1 && srcM <= 12) {
      sourceFileStr = `${shortMonths[srcM - 1]} ${srcY2}`;
      sourceCompactStr = `${shortMonths[srcM - 1]}${srcY2}`;
    }
  }
  const sourceYm = /^\d{4}$/.test(sourceCode) ? `20${sourceCode.slice(0, 2)}-${sourceCode.slice(2, 4)}` : "";
  const newName = rawTplName
    .replace(sourceCode, targetCode)
    .replace(sourceFileStr, targetFileStr)
    .replace(sourceCompactStr, targetCompactStr);

  // 1. Try direct Google Drive API copy first
  try {
    const copyRes = await drive.files.copy({
      fileId: templateFile.id,
      requestBody: {
        name: newName,
        parents: [folderId],
      },
      fields: "id, name, webViewLink",
      supportsAllDrives: true,
    });
    if (copyRes?.data?.id) {
      return {
        presentationId: copyRes.data.id,
        reportUrl: copyRes.data.webViewLink || `https://docs.google.com/presentation/d/${copyRes.data.id}/edit`,
        reportName: copyRes.data.name || newName,
        sourceYm,
      };
    }
  } catch (driveCopyErr) {
    // 2. Fallback to sheetless GAS COPY_DECK action if personal My Drive quota applies
    const lockedWebAppUrl = resolveLockedReportingWebAppUrl(targetWebAppUrl);
    if (lockedWebAppUrl && candidateSecrets?.length > 0) {
      for (const secret of candidateSecrets) {
        try {
          const gasResp = await postGasWebAppLocked_(lockedWebAppUrl, {
            action: "COPY_DECK",
            secret,
            clientName,
            folderId,
            templateFileId: templateFile.id,
            newName,
          });
          const gasData = await gasResp.json();
          if (gasData?.success && gasData.presentationId) {
            return {
              presentationId: gasData.presentationId,
              reportUrl: gasData.reportUrl || `https://docs.google.com/presentation/d/${gasData.presentationId}/edit`,
              reportName: gasData.reportName || newName,
              sourceYm,
            };
          }
          if (gasData && !String(gasData.error || "").includes("Invalid secret token")) {
            break;
          }
        } catch (_) { }
      }
    }
    throw new Error(`Could not duplicate presentation ${templateFile.name}: ${driveCopyErr.message}`);
  }

  throw new Error(`Could not create presentation for ${clientName}.`);
}

/**
 * Executes a reporting action (GENERATE, UPDATE, EMAIL) across target clients.
 * For GENERATE and UPDATE, executes 100% natively via `computeNativeMgmtRepForClient`
 * and `updateGoogleSlidesPresentationNative` without requiring `Reporting Control` or a Google Master Sheet.
 */
export async function handleEomRunReportingAction(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const {
    mode, // "GENERATE" | "UPDATE" | "EMAIL"
    step, // Optional: "PREPARE_MASTER" | "SLIDES_BATCH" | "FINALIZE"
    clients = [],
    eomMonthKey,
    reportMonthKey,
    webAppUrlOverride,
    automationCommanderSheetId,
    chartMapOverride,
    batchIndex = 0,
    clientResults: incomingClientResults,
  } = req.body;

  const acId = resolveAcSheetId_(automationCommanderSheetId);

  if (!mode || !["GENERATE", "UPDATE", "EMAIL"].includes(mode)) {
    return res.status(400).json({ success: false, error: "Invalid action mode. Expected GENERATE, UPDATE, or EMAIL." });
  }

  if (!Array.isArray(clients) || clients.length === 0) {
    return res.status(400).json({ success: false, error: "No clients selected to process." });
  }
  if (clients.length > 100) {
    return res.status(400).json({ success: false, error: "Too many clients in a single request (max 100)." });
  }

  const effectiveReportMonth = reportMonthKey || eomMonthKey;
  const effectiveWorkMonth = eomMonthKey || reportMonthKey;

  try {
    let rawTargetDate = null;
    if (effectiveReportMonth && /^\d{4}-\d{2}$/.test(effectiveReportMonth)) {
      const [y, m] = effectiveReportMonth.split("-").map(Number);
      rawTargetDate = new Date(Date.UTC(y, m - 1, 1));
    } else {
      const now = new Date();
      rawTargetDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    }
    const targetDateFormatted = rawTargetDate.toISOString().slice(0, 10);

    const [state, allClientsData] = await Promise.all([
      getEomReportingControlState(sheets),
      getAllClients(sheets, { isAdmin: true }, false),
    ]);
    const chartRefsList = Array.isArray(state.chartRefs) && state.chartRefs.length > 0 ? state.chartRefs : [...DEFAULT_CHART_REFS];

    // ── STAGE 1: PREPARE_MASTER ────────────────────────────────────────────────
    if (step === "PREPARE_MASTER") {
      const clientGrids = [];
      for (let i = 0; i < clients.length; i++) {
        const c = clients[i];
        const computed = await computeNativeMgmtRepForClient({
          sheets,
          clientName: c.clientName,
          clientSheetId: c.clientSheetId,
          masterSheetId: c.masterSheetId,
          reportMonthKey: effectiveReportMonth,
          persistToSupabase: true,
        });
        if (computed?.mgmtGrid) {
          clientGrids.push(computed.mgmtGrid);
        }
      }

      let activeChartRefs = chartRefsList;
      if (clientGrids.length > 0 && chartRefsList.length > 0) {
        const templateStyles = await loadMgmtRepTemplateStyles();
        const mergedByCode = new Map();
        for (const grid of clientGrids) {
          const styledTables = buildNativeStyledTables(grid, chartRefsList, templateStyles);
          for (const tbl of styledTables) {
            const hasContent = tbl.rows.some((r) => r.some((cell) => String(cell.text || "").trim() !== ""));
            if (hasContent && !mergedByCode.has(tbl.code)) {
              mergedByCode.set(tbl.code, {
                code: tbl.code,
                range: tbl.rangeA1,
                label: tbl.label,
                rowCount: tbl.rowCount,
                colCount: tbl.colCount,
              });
            }
          }
        }
        const filtered = chartRefsList
          .map((ref) => mergedByCode.get(ref.code))
          .filter(Boolean);
        if (filtered.length > 0) {
          activeChartRefs = filtered;
        }
      }

      return res.status(200).json({
        success: true,
        step: "PREPARE_MASTER",
        targetDateFormatted,
        totalRefsCount: chartRefsList.length,
        activeChartRefs,
      });
    }

    // ── STAGE 3: FINALIZE ──────────────────────────────────────────────────────
    if (step === "FINALIZE") {
      const resultsToProcess = Array.isArray(incomingClientResults) ? incomingClientResults.slice(0, 100) : [];
      let tasksCompletedCount = 0;

      for (const resItem of resultsToProcess) {
        const cName = resItem.clientName;
        if (resItem.success) {
          if ((mode === "GENERATE" || mode === "UPDATE") && resItem.reportUrl) {
            const ownCheck = await assertPresentationOwnedByClient_({
              sheets,
              clientName: cName,
              presentationId: resItem.reportUrl,
              preloadedState: state,
              preloadedClientsData: allClientsData,
            });
            if (ownCheck.ok) {
              await updateReportsLogMatrix_(sheets, REPORTING_CONTROL_SHEET_ID, cName, resItem.reportUrl, effectiveReportMonth);
            }
          } else if (mode === "EMAIL") {
            try {
              const done = await autoCompleteTaskByKeyword_(sheets, acId, cName, effectiveWorkMonth, "data request email");
              if (done) tasksCompletedCount++;
            } catch (tErr) {
              console.warn(`Task auto-completion note for ${cName}:`, tErr.message);
            }
          }
        }
      }

      logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        category: "REPORTING",
        action: mode === "GENERATE" ? "Generated management reports" : mode === "UPDATE" ? "Updated management decks" : "Sent management report email",
        summary: `${mode === "GENERATE" ? "Generated reports" : mode === "UPDATE" ? "Updated decks" : "Drafted emails"} for ${clients.map((c) => c.clientName).join(", ")} (Report: ${effectiveReportMonth}, Cycle: ${effectiveWorkMonth})`,
        details: { mode, reportMonthKey: effectiveReportMonth, eomMonthKey: effectiveWorkMonth, clients: clients.map((c) => c.clientName), clientResults: resultsToProcess },
      }).catch((e) => console.error("PMA log failed:", e));

      return res.status(200).json({
        success: true,
        step: "FINALIZE",
        tasksCompletedCount,
      });
    }

    if (webAppUrlOverride && !resolveLockedReportingWebAppUrl(webAppUrlOverride)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Reporting Web App URL override must match the server-configured REPORTING_WEBAPP_URL.",
      });
    }
    const targetWebAppUrl = resolveLockedReportingWebAppUrl(webAppUrlOverride);

    const candidateSecrets = [
      (process.env.REPORTING_WEBAPP_SECRET || "").trim(),
    ].filter(Boolean);

    // ── EMAIL MODE (delegates to GAS GmailApp.createDraft) ─────────────────────
    if (mode === "EMAIL") {
      if (candidateSecrets.length === 0) {
        return res.status(500).json({
          success: false,
          error: "Reporting Web App secret is not configured on the server.",
        });
      }
      if (!targetWebAppUrl || !isValidGoogleScriptUrl(targetWebAppUrl)) {
        return res.status(400).json({
          success: false,
          error: "Valid Reporting Web App URL is required to draft emails in Gmail.",
        });
      }

      const baseGasPayload = {
        action: "EMAIL",
        targetMonth: effectiveReportMonth,
        clients: clients.map((c) => ({
          clientName: c.clientName,
          emailTo: c.emailTo || "",
          emailSubj: c.emailSubj || "End of month queries",
          emailBody: c.emailBody || "",
        })),
      };

      let gasResp = null;
      let gasText = "";
      let gasData = null;
      for (const secret of candidateSecrets) {
        gasResp = await postGasWebAppLocked_(targetWebAppUrl, { ...baseGasPayload, secret });
        gasText = await gasResp.text();
        gasData = null;
        try {
          gasData = JSON.parse(gasText);
        } catch (_) { }
        if (!gasData || gasData.success || !String(gasData.error || "").includes("Invalid secret token")) {
          break;
        }
      }

      if (!gasData) {
        return res.status(502).json({
          success: false,
          error: `Reporting Web App returned HTTP ${gasResp?.status}.`,
        });
      }
      if (!gasData.success) {
        return res.status(200).json({ success: false, error: gasData.error || "Email drafting failed", results: gasData.results || [] });
      }

      const clientResults = gasData.results || [];
      for (const resItem of clientResults) {
        if (resItem.success) {
          try {
            await autoCompleteTaskByKeyword_(sheets, acId, resItem.clientName, effectiveWorkMonth, "data request email");
          } catch (_) { }
        }
      }

      logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        category: "REPORTING",
        action: "Sent management report email",
        summary: `Drafted emails for ${clients.map((c) => c.clientName).join(", ")} (Report: ${effectiveReportMonth}, Cycle: ${effectiveWorkMonth})`,
        details: { mode: "EMAIL", reportMonthKey: effectiveReportMonth, eomMonthKey: effectiveWorkMonth, clients: clients.map((c) => c.clientName), clientResults },
      }).catch((e) => console.error("PMA log failed:", e));

      return res.status(200).json({
        success: true,
        message: `Successfully drafted ${clientResults.filter((r) => r.success).length} email(s) in Gmail.`,
        results: clientResults,
      });
    }

    // ── NATIVE SLIDES EXECUTION (GENERATE / UPDATE) ────────────────────────────
    const drive = await getDriveClient();
    const isFirstBatch = !step || batchIndex === 0;
    const skipChartRefresh = Boolean(step === "SLIDES_BATCH" && batchIndex > 0);

    let batchRefsList = chartRefsList;
    if (chartMapOverride && typeof chartMapOverride === "object") {
      batchRefsList = Object.entries(chartMapOverride).map(([code, range]) => ({
        code,
        range,
        label: code.replace(/^\[|\]$/g, ""),
      }));
    }

    const clientResults = [];
    const sb = getSupabaseAdmin();

    for (const c of clients) {
      const cName = c.clientName;
      try {
        const confKey = findClientKeyCaseInsensitive_(state.configsByClient, cName);
        const clientConf = Object.prototype.hasOwnProperty.call(state.configsByClient || {}, confKey)
          ? state.configsByClient[confKey] || {}
          : {};
        const matchedClientRecord = (allClientsData?.clientsArray || []).find(
          (row) => normalizeClientAllowlistKey_(row?.clientName) === normalizeClientAllowlistKey_(cName)
        );
        const folderUrl = clientConf.folderUrl || matchedClientRecord?.mgmtReportsFolderUrl || "";
        const reconSheetId = clientConf.reconSheetId || matchedClientRecord?.reconSheetId || "";

        // 1. Compute live MgmtRep grid purely from relational SQL tables
        const computed = await computeNativeMgmtRepForClient({
          sheets,
          clientName: cName,
          clientSheetId: c.clientSheetId,
          masterSheetId: c.masterSheetId,
          reportMonthKey: effectiveReportMonth,
          persistToSupabase: false,
        });
        const mgmtGrid = computed.mgmtGrid;

        // 2. Update Recon Sheet tab (creating YYMM period in relational bank_recon_periods or Google Recon Sheet)
        if (mode === "GENERATE" && isFirstBatch) {
          await updateReconTabNative_(sheets, reconSheetId, effectiveReportMonth, cName);
        }

        // 3. Resolve or create target presentation
        const presInfo = await resolveOrCreateClientPresentation_({
          drive,
          clientName: cName,
          folderUrl,
          reportMonthKey: effectiveReportMonth,
          mode,
          isFirstBatch,
          state,
          targetWebAppUrl,
          candidateSecrets,
        });

        // 4. Update charts + tables natively via Google Slides API
        const slideRes = await updateGoogleSlidesPresentationNative({
          presentationId: presInfo.presentationId,
          mgmtGrid,
          chartRefsList: batchRefsList,
          targetMonthKey: effectiveReportMonth,
          sourceMonthKey: presInfo.sourceYm || "",
          mode: mode === "GENERATE" && isFirstBatch ? "GENERATE" : "UPDATE",
          skipChartRefresh,
          bookingReductionsByWindow: computed?.mgmtRepEntities?.bookingReductionsByWindow || null,
          currencySymbol: computed?.mgmtRepEntities?.currencySymbol || "£",
        });

        if (step === "SLIDES_BATCH" && presInfo.reportUrl) {
          await updateReportsLogMatrix_(sheets, REPORTING_CONTROL_SHEET_ID, cName, presInfo.reportUrl, effectiveReportMonth);
        }

        clientResults.push({
          clientName: cName,
          success: true,
          presentationId: presInfo.presentationId,
          reportUrl: presInfo.reportUrl,
          reportName: presInfo.reportName || slideRes.reportName,
          tablesUpdated: slideRes.tablesUpdated,
          chartsUpdated: slideRes.chartsUpdated,
          unmatchedCharts: Array.isArray(slideRes.unmatchedCharts) ? slideRes.unmatchedCharts : [],
          message: mode === "GENERATE" ? "Report generated successfully" : "Deck updated successfully",
        });
      } catch (clientErr) {
        console.error(`❌ Native reporting error for ${cName}:`, clientErr);
        clientResults.push({
          clientName: cName,
          success: false,
          error: clientErr.message || "Report execution failed",
        });
      }
    }

    if (step === "SLIDES_BATCH") {
      return res.status(200).json({
        success: true,
        step: "SLIDES_BATCH",
        batchIndex,
        results: clientResults,
      });
    }

    // Full single-step execution post-processing
    for (const resItem of clientResults) {
      const cName = resItem.clientName;
      if (resItem.success && resItem.reportUrl) {
        await updateReportsLogMatrix_(sheets, REPORTING_CONTROL_SHEET_ID, cName, resItem.reportUrl, effectiveReportMonth);
      }
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      category: "REPORTING",
      action: mode === "GENERATE" ? "Generated management reports" : "Updated management decks",
      summary: `${mode === "GENERATE" ? "Generated reports" : "Updated decks"} for ${clients.map((c) => c.clientName).join(", ")} (Report: ${effectiveReportMonth}, Cycle: ${effectiveWorkMonth})`,
      details: { mode, reportMonthKey: effectiveReportMonth, eomMonthKey: effectiveWorkMonth, clients: clients.map((c) => c.clientName), clientResults },
    }).catch((e) => console.error("PMA log failed:", e));

    if (res.writableEnded || req.closed) return;
    return res.status(200).json({
      success: true,
      message:
        mode === "GENERATE"
          ? `Successfully generated ${clientResults.filter((r) => r.success).length} report(s).`
          : `Successfully updated ${clientResults.filter((r) => r.success).length} deck(s).`,
      results: clientResults,
    });
  } catch (err) {
    console.error("❌ handleEomRunReportingAction error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * Auto-completes an EoM task matching a keyword in its task name
 */
export async function autoCompleteTaskByKeyword_(sheets, automationCommanderSheetId, clientName, workMonthKey, keyword) {
  try {
    if (!workMonthKey || !automationCommanderSheetId || !keyword) return false;
    const kwLower = String(keyword).toLowerCase();
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [workMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const clientList = sbState.definitionsByClient[clientName] || [];
      const matchedTask = clientList.find((t) => {
        if (!t?.taskId || t.active === false) return false;
        const resolvedName = (t.templateId ? templateById[t.templateId]?.name : "") || t.taskName || t.name || "";
        return String(resolvedName).toLowerCase().includes(kwLower) || String(t.taskName || "").toLowerCase().includes(kwLower);
      });
      if (!matchedTask) return false;
      const nowDoneIso = new Date().toISOString();
      await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, workMonthKey, clientName, (statuses) => {
        statuses[matchedTask.taskId] = {
          ...(statuses[matchedTask.taskId] || {}),
          status: "done",
          completedAt: nowDoneIso,
        };
        return statuses;
      });
      mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, matchedTask.taskId, workMonthKey, "done", nowDoneIso);
      return true;
    }

    const clientTasksR = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomClientTasks!A2:H5000"
    }));
    const clientTasks = clientTasksR.data.values || [];
    const matchedTask = clientTasks.find(r =>
      r[0] && r[1] === clientName && String(r[3] || "").toLowerCase().includes(kwLower) && (r[5] !== "FALSE" && r[5] !== false)
    );
    if (!matchedTask) return false;

    const taskId = matchedTask[0];
    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomMonthlyStatus!A2:E200000"
    }));
    const statusRows = statusResp.data.values || [];
    const existingIdx = statusRows.findIndex(r => r[0] === clientName && r[1] === taskId && r[2] === workMonthKey);
    const now = new Date().toISOString();
    await syncEomTaskStatusToSupabase_(clientName, workMonthKey, taskId, "done", now);

    if (existingIdx === -1) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId,
        range: "EomMonthlyStatus!A:E",
        valueInputOption: "RAW",
        requestBody: { values: [[clientName, taskId, workMonthKey, "done", now]] },
      }));
    } else {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId,
        range: `EomMonthlyStatus!D${existingIdx + 2}:E${existingIdx + 2}`,
        valueInputOption: "RAW",
        requestBody: { values: [["done", now]] },
      }));
    }
    return true;
  } catch (e) {
    return false;
  }
}

// ============================================================================
// OVERHEAD EXPENSES MANAGEMENT (MgmtRep!A371:F493 & AB371:AG493 + Budget!A150:AV250)
// ============================================================================

const ALIGNED_MGMTREP_B372_FORMULA = "=FILTER(INDEX(Outgoings!A125:BC228,0,G2),LEN(Outgoings!A125:A228)>0)";

async function loadSavedOverheadCheckedSet_(clientName) {
  const cleanName = String(clientName || "").trim();
  if (!cleanName || FORBIDDEN_ALLOWLIST_KEYS.has(cleanName.toLowerCase())) return null;
  const sb = getSupabaseAdmin();
  if (!sb) return null;
  try {
    const { data: cfgRow, error } = await sb
      .from("system_config")
      .select("value")
      .eq("key", EOM_REPORTING_STATE_KEY)
      .maybeSingle();
    if (error || !cfgRow?.value?.configsByClient) return null;
    const confKey = findClientKeyCaseInsensitive_(cfgRow.value.configsByClient, cleanName);
    if (!confKey || FORBIDDEN_ALLOWLIST_KEYS.has(confKey.toLowerCase())) return null;
    const conf = cfgRow.value.configsByClient[confKey];
    if (!conf || !Array.isArray(conf.overheadCheckedCategories)) return null;
    return new Set(
      conf.overheadCheckedCategories
        .map(parseAndNormalizeOverheadAnchorKey)
        .filter(Boolean)
    );
  } catch (err) {
    console.warn("[loadSavedOverheadCheckedSet_] Supabase read warning:", err?.message || err);
    return null;
  }
}

function extractCategoryOverrideMap_(checkedCategoriesByName, checkboxOverrides) {
  const map = new Map();
  if (checkboxOverrides && typeof checkboxOverrides === "object" && !Array.isArray(checkboxOverrides)) {
    for (const [k, v] of Object.entries(checkboxOverrides)) {
      if (FORBIDDEN_ALLOWLIST_KEYS.has(k) || FORBIDDEN_ALLOWLIST_KEYS.has(String(k).toLowerCase())) continue;
      if (/^\d+$/.test(String(k).trim())) continue;
      const anchor = parseAndNormalizeOverheadAnchorKey(k);
      if (anchor) map.set(anchor, Boolean(v));
    }
  }
  if (checkedCategoriesByName && typeof checkedCategoriesByName === "object" && !Array.isArray(checkedCategoriesByName)) {
    for (const [k, v] of Object.entries(checkedCategoriesByName)) {
      if (FORBIDDEN_ALLOWLIST_KEYS.has(k) || FORBIDDEN_ALLOWLIST_KEYS.has(String(k).toLowerCase())) continue;
      const anchor = parseAndNormalizeOverheadAnchorKey(k);
      if (anchor) map.set(anchor, Boolean(v));
    }
  }
  return map;
}

function roundCommercial_(n) {
  return n < 0 ? -Math.round(Math.abs(n)) : Math.round(n);
}

function formatCurrencyGBP_(num) {
  if (num === null || num === undefined || num === "" || isNaN(Number(num))) return "£0";
  const rounded = roundCommercial_(Number(num));
  if (rounded < 0) {
    return `-£${Math.abs(rounded).toLocaleString("en-GB")}`;
  }
  return `£${rounded.toLocaleString("en-GB")}`;
}

function formatDiffGBP_(num) {
  const n = Number(num) || 0;
  const abs = Math.abs(n);
  if (abs >= 0.005 && abs < 0.5) {
    const sign = n < 0 ? "-" : "";
    return `${sign}£${abs.toFixed(2)}`;
  }
  return formatCurrencyGBP_(n);
}

function parseDeliveryPctInfo_(fmtVal, unfmtVal) {
  const rawFmt = String(fmtVal ?? "").trim();
  if (rawFmt.includes("%")) {
    const pctNum = parseNumericValue_(rawFmt.replace(/%/g, ""));
    if (pctNum !== null) {
      const clamped = Math.max(0, Math.min(100, pctNum));
      return {
        deliveryPct: `${Math.round(clamped)}%`,
        isDelivery: clamped > 0
      };
    }
  }
  if (typeof unfmtVal === "number" && Number.isFinite(unfmtVal)) {
    const pct = Math.abs(unfmtVal) <= 1 ? unfmtVal * 100 : unfmtVal;
    const clamped = Math.max(0, Math.min(100, pct));
    return {
      deliveryPct: `${Math.round(clamped)}%`,
      isDelivery: clamped > 0
    };
  }
  const parsed = parseNumericValue_(rawFmt);
  if (parsed !== null) {
    const pct = Math.abs(parsed) <= 1 && !rawFmt.includes("%") && parsed > 0 ? parsed * 100 : parsed;
    const clamped = Math.max(0, Math.min(100, pct));
    return {
      deliveryPct: `${Math.round(clamped)}%`,
      isDelivery: clamped > 0
    };
  }
  return { deliveryPct: "0%", isDelivery: false };
}


function parseNumericValue_(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") return isNaN(val) ? null : val;
  const s = String(val).trim();
  if (!s) return null;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  if (!cleaned) return null;
  const num = parseFloat(cleaned);
  if (isNaN(num)) return null;
  return isNeg ? -Math.abs(num) : num;
}

/**
 * Ensures MgmtRep!B1 is set to targetDateFormatted, MgmtRep!B372 uses the 1-to-1 aligned
 * FILTER(INDEX(...)) formula, and Outgoings!A227 IMPORTRANGE is not blocked by stray cells.
 */
async function ensureOverheadAlignmentAndMonth_(sheets, masterSheetId, reportMonthKey, isoDateOverride = null, clientName = "") {
  const cleanMasterId = unwrapSheetId(masterSheetId || "");
  if (!cleanMasterId && !clientName) return;
  try {
    let expectedLabel = null;
    let isoDateToWrite = isoDateOverride;
    if (reportMonthKey && /^\d{4}-\d{2}$/.test(reportMonthKey)) {
      const [yStr, mStr] = reportMonthKey.split("-");
      const monthNamesShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const mIdx = parseInt(mStr, 10) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        expectedLabel = `${monthNamesShort[mIdx]} ${yStr}`;
        if (!isoDateToWrite) isoDateToWrite = `${yStr}-${mStr}-01`;
      }
    }

    const supaCtx = await resolveSupabaseSheetContext({
      clientName: clientName || undefined,
      spreadsheetId: cleanMasterId || undefined,
    });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      await syncVirtualMgmtRepGridNative(sheets, supaCtx.clientName, reportMonthKey, isoDateToWrite);
      return;
    }
    if (/^sb-/i.test(String(cleanMasterId || "")) || supaCtx?.gridStorageRetired) {
      return;
    }

    const activeSheets = sheets || (await getSheetsClient());
    const [checkRes, currentB1Resp] = await Promise.all([
      withRetry(() => activeSheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanMasterId,
        ranges: ["MgmtRep!B372", "Outgoings!A227:AZ250"],
        valueRenderOption: "FORMULA"
      })),
      withRetry(() => activeSheets.spreadsheets.values.get({
        spreadsheetId: cleanMasterId,
        range: "MgmtRep!B1",
        valueRenderOption: "FORMATTED_VALUE"
      }))
    ]);

    const currentB1Formatted = String(currentB1Resp.data.values?.[0]?.[0] || "").trim();
    const b372Formula = String(checkRes.data.valueRanges?.[0]?.values?.[0]?.[0] || "").trim();
    const outBlock = checkRes.data.valueRanges?.[1]?.values || [];
    const a227Formula = String(outBlock[0]?.[0] || "").trim();

    const updates = [];
    if (isoDateToWrite && (!expectedLabel || currentB1Formatted.toLowerCase() !== expectedLabel.toLowerCase())) {
      updates.push({
        range: "MgmtRep!B1",
        values: [[isoDateToWrite]]
      });
    }
    if (b372Formula !== ALIGNED_MGMTREP_B372_FORMULA) {
      updates.push({
        range: "MgmtRep!B372",
        values: [[ALIGNED_MGMTREP_B372_FORMULA]]
      });
    }
    if (updates.length > 0) {
      await withRetry(() => activeSheets.spreadsheets.values.batchUpdate({
        spreadsheetId: cleanMasterId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updates
        }
      }));
    }

    const hasBlockingOutgoingsCells = a227Formula.toLowerCase().startsWith("=importrange") && (
      (outBlock[0] || []).slice(1).some(c => c !== "" && c !== undefined) ||
      outBlock.slice(1).some(r => (r || []).some(c => c !== "" && c !== undefined))
    );
    if (hasBlockingOutgoingsCells) {
      await withRetry(() => activeSheets.spreadsheets.values.batchClear({
        spreadsheetId: cleanMasterId,
        requestBody: {
          ranges: ["Outgoings!B227:AZ227", "Outgoings!A228:AZ250"]
        }
      }));
    }
  } catch (err) {
    console.warn(`ensureOverheadAlignmentAndMonth_ warning for ${cleanMasterId || clientName}:`, err.message);
  }
}

/**
 * Subset-sum helper to suggest which unchecked/checked rows account for a difference.
 */
export function findSubsetMatchingSum_(candidates, targetAmount) {
  const target = Math.abs(Number(targetAmount) || 0);
  if (target < 0.01 || !Array.isArray(candidates) || candidates.length === 0) return [];

  const minItemAmount = target < 0.5 ? 0.01 : 0.5;
  const matchTolerance = target < 0.5 ? 0.02 : 0.75;

  // Filter to candidates with positive/meaningful actual amounts
  const valid = candidates
    .filter(c => Math.abs(Number(c.actualNum) || 0) >= minItemAmount)
    .sort((a, b) => {
      // Prioritize delivery rows first when unchecking excess, deprioritize depreciation slightly
      const aDel = a.isDelivery ? 0 : 1;
      const bDel = b.isDelivery ? 0 : 1;
      if (aDel !== bDel) return aDel - bDel;
      const aDep = /depreciation/i.test(a.category) ? 1 : 0;
      const bDep = /depreciation/i.test(b.category) ? 1 : 0;
      if (aDep !== bDep) return aDep - bDep;
      return Math.abs(b.actualNum) - Math.abs(a.actualNum);
    });

  // 1. Check single-item exact match first, then rounded match
  const boundedValid = valid.slice(0, 40);
  for (const item of boundedValid) {
    if (Math.abs(item.actualNum - target) < 0.02) {
      return [item];
    }
  }
  if (matchTolerance > 0.02) {
    for (const item of boundedValid) {
      if (Math.abs(item.actualNum - target) < matchTolerance) {
        return [item];
      }
    }
  }

  // 2. Check combinations of size 2..6 via bounded backtracking (exact match first, then rounded fallback)
  const MAX_STEPS = 25000;
  let steps = 0;
  const maxItems = Math.min(6, boundedValid.length);
  const tolerancesToTry = matchTolerance > 0.02 ? [0.02, matchTolerance] : [0.02];
  for (const tol of tolerancesToTry) {
    for (let size = 2; size <= maxItems; size++) {
      let found = null;
      const search = (startIdx, chosen, currentSum) => {
        if (found || steps >= MAX_STEPS) return;
        steps++;
        if (chosen.length === size) {
          if (Math.abs(currentSum - target) < tol) {
            found = [...chosen];
          }
          return;
        }
        for (let i = startIdx; i < boundedValid.length; i++) {
          if (steps >= MAX_STEPS) return;
          const nextSum = currentSum + boundedValid[i].actualNum;
          if (nextSum - target > 2 && boundedValid[i].actualNum > 0) continue;
          chosen.push(boundedValid[i]);
          search(i + 1, chosen, nextSum);
          chosen.pop();
          if (found || steps >= MAX_STEPS) return;
        }
      };
      search(0, [], 0);
      if (found) return found;
      if (steps >= MAX_STEPS) return [];
    }
  }

  return [];
}

/**
 * Computes the right-hand table (MgmtRep!AB371:AG493) and reconciliation analysis
 * from the left-hand rows and their checked states.
 * Only non-delivery (0% delivery) expenses are compared against "Total other expenses - non-del".
 */
export function computeOverheadRightTableAndAnalysis_(leftRows = []) {
  const checkedRows = leftRows.filter(r => Boolean(r.checked) && !r.isTotalRow);
  const checkedDeliveryRows = checkedRows.filter(r => Boolean(r.isDelivery));

  const rightRows = checkedRows.map(r => {
    const actualNum = Number(r.actualNum) || 0;
    const hasBudget = r.budgetNum !== null && r.budgetNum !== undefined && r.budgetNum !== "";
    const budgetNum = hasBudget ? Number(r.budgetNum) : null;
    const varNum = (budgetNum ?? 0) - actualNum;

    // Mirrors Google Sheets formula in MgmtRep!AG372:AG493:
    // =if(AB372="","", if(AND(AC372=0,AD372=0),0,if(AD372=0,"!!!",AF372/AD372)))
    // When AD is "" (budgetNum === null), AD=0 is FALSE in Google Sheets, so AF/AD divides by 0 -> #DIV/0!
    let pctFormatted = "";
    let hasDivZeroError = false;
    if (!hasBudget) {
      pctFormatted = "#DIV/0!";
      hasDivZeroError = true;
    } else if (Math.abs(actualNum) < 0.005 && Math.abs(budgetNum) < 0.005) {
      pctFormatted = "0%";
    } else if (Math.abs(budgetNum) < 0.005) {
      pctFormatted = "!!!";
    } else {
      pctFormatted = `${roundCommercial_((varNum / budgetNum) * 100)}%`;
    }

    return {
      sheetRow: r.sheetRow,
      ...(r.outgoingItemUuid ? { outgoingItemUuid: r.outgoingItemUuid } : {}),
      categoryAnchorKey: r.categoryAnchorKey || parseAndNormalizeOverheadAnchorKey(r.category),
      category: r.category,
      isDelivery: Boolean(r.isDelivery),
      deliveryPct: r.deliveryPct || (r.isDelivery ? "100%" : "0%"),
      actualNum,
      actualFormatted: r.actualFormatted || formatCurrencyGBP_(actualNum),
      budgetNum,
      budgetFormatted: hasBudget ? (r.budgetFormatted || formatCurrencyGBP_(budgetNum)) : "",
      varNum,
      varFormatted: formatCurrencyGBP_(varNum),
      pctFormatted,
      hasDivZeroError
    };
  });

  const totalActualNum = rightRows.reduce((sum, r) => sum + (Number(r.actualNum) || 0), 0);
  const totalBudgetNum = rightRows.reduce((sum, r) => sum + (r.budgetNum !== null ? Number(r.budgetNum) : 0), 0);
  const totalVarNum = totalBudgetNum - totalActualNum;
  let totalPctFormatted = "0%";
  if (Math.abs(totalActualNum) < 0.005 && Math.abs(totalBudgetNum) < 0.005) {
    totalPctFormatted = "0%";
  } else if (Math.abs(totalBudgetNum) < 0.005) {
    totalPctFormatted = "!!!";
  } else {
    totalPctFormatted = `${roundCommercial_((totalVarNum / totalBudgetNum) * 100)}%`;
  }

  const rightTotal = {
    category: "Total",
    actualNum: totalActualNum,
    actualFormatted: formatCurrencyGBP_(totalActualNum),
    budgetNum: totalBudgetNum,
    budgetFormatted: formatCurrencyGBP_(totalBudgetNum),
    varNum: totalVarNum,
    varFormatted: formatCurrencyGBP_(totalVarNum),
    pctFormatted: totalPctFormatted
  };

  // Reconciliation against "Total other expenses - non-del" in left-hand non-delivery table
  const nonDelRow = leftRows.find(r => r.isNonDelTotalRow);
  const targetNonDelActualNum = nonDelRow ? (Number(nonDelRow.actualNum) || 0) : null;
  const targetNonDelFormatted = nonDelRow
    ? (nonDelRow.actualFormatted || formatCurrencyGBP_(targetNonDelActualNum))
    : "£0";

  const differenceNum = targetNonDelActualNum !== null ? (targetNonDelActualNum - totalActualNum) : 0;
  const targetRounded = targetNonDelActualNum !== null ? roundCommercial_(targetNonDelActualNum) : null;
  const rightRounded = roundCommercial_(totalActualNum);
  const isMatched = targetNonDelActualNum !== null && (
    Math.abs(differenceNum) < 0.005 ||
    (Math.abs(differenceNum) < 0.5 && targetRounded === rightRounded)
  );

  let suggestedItems = [];
  let suggestionDirection = null; // "check" | "uncheck"
  let fallbackCandidates = [];

  if (!isMatched && targetNonDelActualNum !== null) {
    if (differenceNum > 0) {
      suggestionDirection = "check";
      // Only non-delivery (0% delivery) unchecked items should be suggested to match non-delivery total
      const uncheckedCandidates = leftRows.filter(
        r => !r.checked && !r.isTotalRow && !r.isDelivery && Math.abs(Number(r.actualNum) || 0) >= 0.01
      );
      suggestedItems = findSubsetMatchingSum_(uncheckedCandidates, differenceNum).map(r => ({
        sheetRow: r.sheetRow,
        ...(r.outgoingItemUuid ? { outgoingItemUuid: r.outgoingItemUuid } : {}),
        categoryAnchorKey: r.categoryAnchorKey || parseAndNormalizeOverheadAnchorKey(r.category),
        category: r.category,
        actualNum: r.actualNum,
        actualFormatted: r.actualFormatted || formatCurrencyGBP_(r.actualNum)
      }));
      if (suggestedItems.length === 0) {
        fallbackCandidates = uncheckedCandidates
          .filter(r => Math.abs(Number(r.actualNum) || 0) >= 0.5)
          .map(r => ({
            sheetRow: r.sheetRow,
            ...(r.outgoingItemUuid ? { outgoingItemUuid: r.outgoingItemUuid } : {}),
            categoryAnchorKey: r.categoryAnchorKey || parseAndNormalizeOverheadAnchorKey(r.category),
            category: r.category,
            actualNum: r.actualNum,
            actualFormatted: r.actualFormatted || formatCurrencyGBP_(r.actualNum)
          }));
      }
    } else if (differenceNum < 0) {
      suggestionDirection = "uncheck";
      const checkedCandidates = leftRows.filter(
        r => r.checked && !r.isTotalRow && Math.abs(Number(r.actualNum) || 0) >= 0.01
      );
      suggestedItems = findSubsetMatchingSum_(checkedCandidates, Math.abs(differenceNum)).map(r => ({
        sheetRow: r.sheetRow,
        ...(r.outgoingItemUuid ? { outgoingItemUuid: r.outgoingItemUuid } : {}),
        categoryAnchorKey: r.categoryAnchorKey || parseAndNormalizeOverheadAnchorKey(r.category),
        category: r.category,
        actualNum: r.actualNum,
        actualFormatted: r.actualFormatted || formatCurrencyGBP_(r.actualNum)
      }));
    }
  }

  const divZeroCategories = rightRows.filter(r => r.hasDivZeroError).map(r => r.category);

  return {
    rightRows,
    rightTotal,
    analysis: {
      hasNonDelTarget: nonDelRow !== undefined,
      nonDelLabel: nonDelRow?.category || "Total other expenses - non-del",
      targetNonDelActualNum,
      targetNonDelFormatted,
      rightTotalActualNum: totalActualNum,
      rightTotalActualFormatted: formatCurrencyGBP_(totalActualNum),
      differenceNum,
      differenceFormatted: formatDiffGBP_(differenceNum),
      absDifferenceFormatted: formatDiffGBP_(Math.abs(differenceNum)),
      isMatched,
      suggestionDirection,
      suggestedItems,
      fallbackCandidates,
      divZeroCategories,
      checkedDeliveryCount: checkedDeliveryRows.length,
      checkedDeliveryItems: checkedDeliveryRows.map(r => ({
        sheetRow: r.sheetRow,
        ...(r.outgoingItemUuid ? { outgoingItemUuid: r.outgoingItemUuid } : {}),
        categoryAnchorKey: r.categoryAnchorKey || parseAndNormalizeOverheadAnchorKey(r.category),
        category: r.category,
        actualNum: r.actualNum,
        actualFormatted: r.actualFormatted || formatCurrencyGBP_(r.actualNum),
        budgetFormatted: r.budgetFormatted || ""
      }))
    }
  };
}

/**
 * Reads MgmtRep!A371:F493 from the Master Sheet (and unrounded Actual/Budget/Delivery%
 * from Client Sheet Outgoings & Budget) and builds leftRows + rightRows + analysis.
 */
async function readAndParseOverheadExpenses_(sheets, masterSheetId, checkboxOverrides = null, clientName = "", explicitClientSheetId = "", reportMonthKey = null, checkedCategoriesByName = null) {
  const cleanMasterId = unwrapSheetId(masterSheetId || "");
  const cleanExplicitClientId = unwrapSheetId(explicitClientSheetId || "");
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: cleanMasterId }).catch(() => null);
  const isPureRelMaster = Boolean(
    supaCtx?.masterMode === "supabase" &&
    (supaCtx?.phase9CalcMode === "pure_relational" || supaCtx?.gridStorageRetired)
  );

  let currentMonthFormatted = "";
  let fmtRows = [];
  let rawG2 = null;
  let unfmtRows = [];

  // Resolve Client Sheet ID to fetch unrounded Outgoings actuals, delivery % (Col E), and unrounded Budget
  let clientSheetId = extractSheetIdFromUrl(cleanExplicitClientId) || cleanExplicitClientId || "";
  if (!clientSheetId && supaCtx?.clientSheetId) {
    clientSheetId = unwrapSheetId(supaCtx.clientSheetId);
  }
  if (!clientSheetId && cleanMasterId && !isPureRelMaster) {
    clientSheetId = await resolveClientSheetIdFromMaster({ clientName, masterSheetId: cleanMasterId }).catch(() => "");
  }

  let outgoingsEntries = [];
  const outgoingsQueuesByCat = new Map();
  const budgetByCatLower = new Map();
  let hasUnroundedBudget = false;

  if (isPureRelMaster) {
    const computed = await computeNativeMgmtRepForClient({
      sheets: null,
      clientName: supaCtx.clientName || clientName,
      clientSheetId: supaCtx.clientSheetId || clientSheetId,
      masterSheetId: supaCtx.masterSheetId || masterSheetId,
      reportMonthKey,
      persistToSupabase: false,
    });
    const mgmtGrid = computed?.mgmtGrid || [];
    const rawB1 = mgmtGrid?.[0]?.[1];
    currentMonthFormatted = typeof rawB1 === "number" ? formatSerialDateIfNumeric(rawB1) : String(rawB1 || "").trim();
    rawG2 = mgmtGrid?.[1]?.[6];
    const uncappedOvhRows = Array.isArray(computed?.mgmtRepEntities?.overheadTableRows) && computed.mgmtRepEntities.overheadTableRows.length > 0
      ? computed.mgmtRepEntities.overheadTableRows
      : null;
    const slicedBlock = uncappedOvhRows
      ? [(mgmtGrid[370] || []).slice(0, 6), ...uncappedOvhRows]
      : Array.from({ length: 123 }, (_, i) => (mgmtGrid[370 + i] || []).slice(0, 6));
    fmtRows = slicedBlock;
    unfmtRows = slicedBlock;

    if (supaCtx?.clientId) {
      const [{ preloadClientRelationalInputsBundle }, { loadTenantKeyInfo }] = await Promise.all([
        import("./relationalInputsService.js"),
        import("./tenantKeyInfoService.js"),
      ]);
      const [inputsBundle, tki] = await Promise.all([
        preloadClientRelationalInputsBundle(supaCtx, { includeOutgoings: true, includeBudget: true }).catch((e) => {
          console.warn(`readAndParseOverheadExpenses_ relational inputs warning for ${supaCtx.clientName}:`, e.message);
          return null;
        }),
        loadTenantKeyInfo(supaCtx.clientId).catch(() => null),
      ]);
      const fyMonths = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
      const targetYm =
        (reportMonthKey && /^\d{4}-\d{2}$/.test(String(reportMonthKey)) ? String(reportMonthKey) : null) ||
        parseOutgoingsHeaderMonthKey_(currentMonthFormatted) ||
        "";
      let g2Col1 = Number.isFinite(Number(rawG2)) && Number(rawG2) >= 1 ? Math.round(Number(rawG2)) : -1;
      let resolvedPeriodYm = targetYm;
      if (g2Col1 <= 0 && targetYm && fyMonths.length > 0) {
        const mIdx = fyMonths.findIndex((m) => String(m?.ym || "").slice(0, 7) === targetYm);
        if (mIdx >= 0) {
          g2Col1 = 6 + Math.floor(mIdx / 12) * 15 + (mIdx % 12) + 1;
        }
      }
      if (!resolvedPeriodYm && g2Col1 > 0 && fyMonths.length > 0) {
        const col0 = g2Col1 - 1;
        const mIdx =
          col0 >= 6 && col0 <= 17 ? col0 - 6 :
          col0 >= 21 && col0 <= 32 ? 12 + (col0 - 21) :
          col0 >= 36 && col0 <= 47 ? 24 + (col0 - 36) : -1;
        if (mIdx >= 0 && fyMonths[mIdx]?.ym) resolvedPeriodYm = String(fyMonths[mIdx].ym).slice(0, 7);
      }
      const g2Col0 = g2Col1 - 1;

      if (inputsBundle && (resolvedPeriodYm || g2Col0 >= 0)) {
        const expItems = (inputsBundle.outgoingItems || [])
          .filter((it) => String(it?.section || "").trim().toLowerCase() === "expense")
          .sort((a, b) => {
            const sa = a.sheet_row_num != null ? Number(a.sheet_row_num) : (10000 + (Number(a.sort_order) || 0));
            const sb = b.sheet_row_num != null ? Number(b.sheet_row_num) : (10000 + (Number(b.sort_order) || 0));
            return sa - sb;
          });
        for (const it of expItems) {
          const rawCat = String(it?.name ?? "").trim();
          if (!rawCat) continue;
          const isTotal = /^total other expenses/i.test(rawCat);
          const isNonDelTotal = /total other expenses\s*-\s*non-del/i.test(rawCat) || /^total other expenses$/i.test(rawCat);
          const isDelTotal = /total other expenses\s*-\s*delivery/i.test(rawCat);
          let delInfo;
          if (isDelTotal) delInfo = { deliveryPct: "100%", isDelivery: true };
          else if (isNonDelTotal || isTotal) delInfo = { deliveryPct: "0%", isDelivery: false };
          else if (/^recharged expenses/i.test(rawCat) && (it.delivery_pct === null || it.delivery_pct === undefined || it.delivery_pct === "")) {
            delInfo = { deliveryPct: "100%", isDelivery: true };
          } else {
            const dVal = it.delivery_pct !== null && it.delivery_pct !== undefined && it.delivery_pct !== "" ? Number(it.delivery_pct) : null;
            delInfo = parseDeliveryPctInfo_(dVal, dVal);
          }
          const evalCellOrParse_ = (v) => {
            if (v === "" || v === undefined || v === null) return 0;
            if (typeof v === "string" && v.trim().startsWith("=")) {
              try {
                const ev = evaluateSafeArithmetic(v.trim());
                if (typeof ev === "number" && Number.isFinite(ev)) return ev;
              } catch {}
            }
            return parseNumericValue_(v) ?? 0;
          };
          const rawActCell =
            resolvedPeriodYm && it.monthly_ym_amounts && Object.prototype.hasOwnProperty.call(it.monthly_ym_amounts, resolvedPeriodYm)
              ? it.monthly_ym_amounts[resolvedPeriodYm]
              : (g2Col0 >= 0 && it.monthly_amounts ? it.monthly_amounts[String(g2Col0)] : undefined);
          const unroundedActual = evalCellOrParse_(rawActCell);
          const entry = {
            category: rawCat,
            categoryLower: rawCat.toLowerCase(),
            unroundedActual,
            deliveryPct: delInfo.deliveryPct,
            isDelivery: delInfo.isDelivery,
          };
          outgoingsEntries.push(entry);
          if (!outgoingsQueuesByCat.has(entry.categoryLower)) outgoingsQueuesByCat.set(entry.categoryLower, []);
          outgoingsQueuesByCat.get(entry.categoryLower).push(entry);
        }
        const rollRows = inputsBundle?.nbRecord?.outgoings_rollups?.rows || {};
        const sumEntriesDel = outgoingsEntries.reduce((s, e) => s + (e.isDelivery ? e.unroundedActual : 0), 0);
        const sumEntriesNonDel = outgoingsEntries.reduce((s, e) => s + (!e.isDelivery ? e.unroundedActual : 0), 0);
        for (const r0 of [224, 225, 226, 227]) {
          const rObj = rollRows[String(r0)];
          if (!rObj || typeof rObj !== "object") continue;
          const rawCat = String(rObj["0"] ?? "").trim();
          if (!rawCat) continue;
          const isDelTotal = /total other expenses\s*-\s*delivery/i.test(rawCat);
          const isNonDelTotal = /total other expenses\s*-\s*non-del/i.test(rawCat);
          const rawActCell = g2Col0 >= 0 && g2Col0 <= 47 ? rObj[String(g2Col0)] : undefined;
          let unroundedActual;
          if (rawActCell !== undefined && rawActCell !== null && rawActCell !== "") {
            if (typeof rawActCell === "string" && rawActCell.trim().startsWith("=")) {
              try {
                const ev = evaluateSafeArithmetic(rawActCell.trim());
                unroundedActual = typeof ev === "number" && Number.isFinite(ev) ? ev : (parseNumericValue_(rawActCell) ?? 0);
              } catch {
                unroundedActual = parseNumericValue_(rawActCell) ?? 0;
              }
            } else {
              unroundedActual = parseNumericValue_(rawActCell) ?? 0;
            }
          } else {
            unroundedActual = isDelTotal ? sumEntriesDel : isNonDelTotal ? sumEntriesNonDel : (sumEntriesDel + sumEntriesNonDel);
          }
          const entry = {
            category: rawCat,
            categoryLower: rawCat.toLowerCase(),
            unroundedActual,
            deliveryPct: isDelTotal ? "100%" : "0%",
            isDelivery: isDelTotal,
          };
          outgoingsEntries.push(entry);
          if (!outgoingsQueuesByCat.has(entry.categoryLower)) outgoingsQueuesByCat.set(entry.categoryLower, []);
          outgoingsQueuesByCat.get(entry.categoryLower).push(entry);
        }
        hasUnroundedBudget = true;
        for (const bIt of inputsBundle.budgetItems || []) {
          const bSec = String(bIt?.section || "").trim().toLowerCase();
          if (bSec !== "expense" && bSec !== "expenses") continue;
          const bCat = String(bIt?.name ?? "").trim();
          if (!bCat) continue;
          const bKey = bCat.toLowerCase();
          if (budgetByCatLower.has(bKey)) continue;
          const rawBudVal =
            resolvedPeriodYm && bIt.monthly_ym_values && Object.prototype.hasOwnProperty.call(bIt.monthly_ym_values, resolvedPeriodYm)
              ? bIt.monthly_ym_values[resolvedPeriodYm]
              : (g2Col0 >= 0 && bIt.monthly_values ? bIt.monthly_values[String(g2Col0)] : undefined);
          budgetByCatLower.set(bKey, rawBudVal);
        }
      }
    }
  } else {
    const [fmtResp, unfmtResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanMasterId,
        ranges: ["MgmtRep!B1", "MgmtRep!A371:F493"],
        valueRenderOption: "FORMATTED_VALUE"
      })),
      withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanMasterId,
        ranges: ["MgmtRep!G2", "MgmtRep!A371:F493"],
        valueRenderOption: "UNFORMATTED_VALUE"
      }))
    ]);

    currentMonthFormatted = String(fmtResp.data.valueRanges?.[0]?.values?.[0]?.[0] || "").trim();
    fmtRows = fmtResp.data.valueRanges?.[1]?.values || [];
    rawG2 = unfmtResp.data.valueRanges?.[0]?.values?.[0]?.[0];
    unfmtRows = unfmtResp.data.valueRanges?.[1]?.values || [];

    if (clientSheetId) {
      try {
        const [outFmtResp, outUnfmtResp] = await Promise.all([
          withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: clientSheetId,
            ranges: ["Outgoings!A1:BC1", "Outgoings!A125:BC228"],
            valueRenderOption: "FORMATTED_VALUE"
          })),
          withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: clientSheetId,
            ranges: ["Outgoings!A1:BC1", "Outgoings!A125:BC228", "Budget!A149:BO253"],
            valueRenderOption: "UNFORMATTED_VALUE"
          }))
        ]);

        const outHdrFmt = outFmtResp.data.valueRanges?.[0]?.values?.[0] || [];
        const outRowsFmt = outFmtResp.data.valueRanges?.[1]?.values || [];
        const outHdrUnfmt = outUnfmtResp.data.valueRanges?.[0]?.values?.[0] || [];
        const outRowsUnfmt = outUnfmtResp.data.valueRanges?.[1]?.values || [];
        const budgetRowsUnfmt = outUnfmtResp.data.valueRanges?.[2]?.values || [];

        let g2Col1 = Number.isFinite(Number(rawG2)) && Number(rawG2) >= 1 ? Math.round(Number(rawG2)) : -1;
        if (g2Col1 <= 0 && currentMonthFormatted) {
          const targetKey = parseOutgoingsHeaderMonthKey_(currentMonthFormatted);
          if (targetKey) {
            const maxCols = Math.max(outHdrFmt.length, outHdrUnfmt.length);
            for (let c = 0; c < maxCols; c++) {
              const k = parseOutgoingsHeaderMonthKey_(outHdrFmt[c]) || parseOutgoingsHeaderMonthKey_(outHdrUnfmt[c]);
              if (k === targetKey) {
                g2Col1 = c + 1;
                break;
              }
            }
          }
        }

        if (g2Col1 > 0) {
          for (let r = 0; r < Math.max(outRowsFmt.length, outRowsUnfmt.length); r++) {
            const fR = outRowsFmt[r] || [];
            const uR = outRowsUnfmt[r] || [];
            const rawCat = String(fR[0] ?? uR[0] ?? "").trim();
            if (!rawCat) continue;

            const isTotal = /^total other expenses/i.test(rawCat);
            const isNonDelTotal = /total other expenses\s*-\s*non-del/i.test(rawCat) || /^total other expenses$/i.test(rawCat);
            const isDelTotal = /total other expenses\s*-\s*delivery/i.test(rawCat);

            let delInfo;
            if (isDelTotal) {
              delInfo = { deliveryPct: "100%", isDelivery: true };
            } else if (isNonDelTotal || isTotal) {
              delInfo = { deliveryPct: "0%", isDelivery: false };
            } else if (/^recharged expenses/i.test(rawCat) && String(fR[4] ?? "").trim() === "" && (uR[4] === "" || uR[4] === undefined || uR[4] === null)) {
              delInfo = { deliveryPct: "100%", isDelivery: true };
            } else {
              delInfo = parseDeliveryPctInfo_(fR[4], uR[4]);
            }

            const rawActCell = uR[g2Col1 - 1];
            const unroundedActual = (rawActCell === "" || rawActCell === undefined || rawActCell === null)
              ? 0
              : (parseNumericValue_(rawActCell) ?? 0);

            const entry = {
              category: rawCat,
              categoryLower: rawCat.toLowerCase(),
              unroundedActual,
              deliveryPct: delInfo.deliveryPct,
              isDelivery: delInfo.isDelivery
            };
            outgoingsEntries.push(entry);
            if (!outgoingsQueuesByCat.has(entry.categoryLower)) {
              outgoingsQueuesByCat.set(entry.categoryLower, []);
            }
            outgoingsQueuesByCat.get(entry.categoryLower).push(entry);
          }

          hasUnroundedBudget = true;
          for (let r = 0; r < budgetRowsUnfmt.length; r++) {
            const bRow = budgetRowsUnfmt[r] || [];
            const bCat = String(bRow[0] ?? "").trim();
            if (!bCat) continue;
            const bKey = bCat.toLowerCase();
            if (!budgetByCatLower.has(bKey)) {
              budgetByCatLower.set(bKey, bRow[g2Col1 - 1]);
            }
          }
        }
      } catch (outErr) {
        console.warn(`readAndParseOverheadExpenses_ client sheet Outgoings/Budget warning for ${clientSheetId}:`, outErr.message);
      }
    }
  }

  const savedCheckedSet = !isPureRelMaster
    ? await loadSavedOverheadCheckedSet_(supaCtx?.clientName || clientName)
    : null;
  const overrideByAnchor = extractCategoryOverrideMap_(checkedCategoriesByName, checkboxOverrides);
  const curOccByNorm = new Map();

  const leftHeaders = fmtRows[0] || ["", "Actual", "Budget", "Variance", "%"];
  const leftRows = [];

  for (let i = 1; i < Math.max(fmtRows.length, unfmtRows.length); i++) {
    const sheetRow = 371 + i; // i=1 -> Row 372
    const fRow = fmtRows[i] || [];
    const uRow = unfmtRows[i] || [];
    const category = String(fRow[0] ?? uRow[0] ?? "").trim();

    // Only include rows with actual category data in them
    if (!category) continue;

    const isTotalRow = /^total other expenses/i.test(category);
    const isNonDelTotalRow = /total other expenses\s*-\s*non-del/i.test(category) || /^total other expenses$/i.test(category);
    const isDeliveryTotalRow = /total other expenses\s*-\s*delivery/i.test(category);

    const catLower = category.toLowerCase();
    const catNorm = normalizeOverheadCategoryKey(category);
    const occ = (!isTotalRow && catNorm) ? (curOccByNorm.get(catNorm) || 0) + 1 : 1;
    if (!isTotalRow && catNorm) curOccByNorm.set(catNorm, occ);
    const categoryAnchorKey = isTotalRow ? "" : buildOverheadCategoryAnchorKey(category, occ);
    const posEntry = outgoingsEntries[leftRows.length];
    let matchedOutEntry = null;
    if (posEntry && posEntry.categoryLower === catLower) {
      matchedOutEntry = posEntry;
    } else if (outgoingsQueuesByCat.has(catLower) && outgoingsQueuesByCat.get(catLower).length > 0) {
      matchedOutEntry = outgoingsQueuesByCat.get(catLower).shift();
    }

    const actualNum = matchedOutEntry
      ? matchedOutEntry.unroundedActual
      : (parseNumericValue_(uRow[1]) ?? 0);

    let budgetNum = null;
    if (hasUnroundedBudget && budgetByCatLower.has(catLower)) {
      const rawB = budgetByCatLower.get(catLower);
      budgetNum = (rawB === "" || rawB === undefined || rawB === null) ? null : parseNumericValue_(rawB);
    } else {
      const rawBudgetCell = uRow[2];
      budgetNum = (rawBudgetCell === "" || rawBudgetCell === undefined || rawBudgetCell === null)
        ? null
        : parseNumericValue_(rawBudgetCell);
    }

    const varianceNum = (matchedOutEntry || hasUnroundedBudget)
      ? ((budgetNum ?? 0) - actualNum)
      : (parseNumericValue_(uRow[3]) ?? ((budgetNum ?? 0) - actualNum));

    const isDelivery = isDeliveryTotalRow
      ? true
      : (isNonDelTotalRow
        ? false
        : (matchedOutEntry ? matchedOutEntry.isDelivery : /^cos\s*[-–—:]/i.test(category)));
    const deliveryPct = matchedOutEntry
      ? matchedOutEntry.deliveryPct
      : (isDelivery ? "100%" : "0%");

    const gridChecked = Boolean(uRow[5] === true || String(fRow[5] || "").toUpperCase() === "TRUE");
    const sheetChecked = isTotalRow
      ? false
      : (!isPureRelMaster && savedCheckedSet !== null
        ? savedCheckedSet.has(categoryAnchorKey)
        : gridChecked);
    let checked = false;
    if (isTotalRow) {
      checked = false;
    } else if (overrideByAnchor.has(categoryAnchorKey)) {
      checked = Boolean(overrideByAnchor.get(categoryAnchorKey));
    } else if (checkboxOverrides && Object.prototype.hasOwnProperty.call(checkboxOverrides, sheetRow)) {
      checked = Boolean(checkboxOverrides[sheetRow]);
    } else {
      checked = sheetChecked;
    }

    leftRows.push({
      sheetRow,
      categoryAnchorKey,
      category,
      deliveryPct,
      isDelivery,
      actualNum,
      actualFormatted: String(fRow[1] || "").trim() || formatCurrencyGBP_(actualNum),
      budgetNum,
      budgetFormatted: budgetNum !== null ? (String(fRow[2] || "").trim() || formatCurrencyGBP_(budgetNum)) : "",
      varianceNum,
      varianceFormatted: String(fRow[3] || "").trim() || formatCurrencyGBP_(varianceNum),
      pctFormatted: String(fRow[4] || "").trim(),
      sheetChecked,
      checked,
      isTotalRow,
      isNonDelTotalRow,
      isDeliveryTotalRow
    });
  }

  const computed = computeOverheadRightTableAndAnalysis_(leftRows);
  return {
    currentMonthFormatted,
    leftHeaders: [
      leftHeaders[0] || "Category",
      leftHeaders[1] || "Actual",
      leftHeaders[2] || "Budget",
      leftHeaders[3] || "Variance",
      leftHeaders[4] || "%"
    ],
    leftRows,
    ...computed
  };
}

/**
 * POST /api/triage { action: "eom_get_overhead_expenses", masterSheetId, clientName, reportMonthKey }
 */
export async function handleEomGetOverheadExpenses(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }
  try {
    const { masterSheetId, clientName, reportMonthKey } = req.body || {};
    let mId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId || "");
    if (!mId && clientName) {
      const routing = await resolveClientRoutingRow_(sheets, getCanonicalAcSheetId(), clientName);
      mId = unwrapSheetId(routing?.masterSheetId || "");
    }
    if (!mId) {
      return res.status(400).json({ success: false, error: "Master Sheet ID is required." });
    }
    const ohGetBind = await assertSetupClientSheetBinding(sessionUser, {
      clientName: clientName || "",
      masterSheetId: mId,
      sheets,
    });
    if (!ohGetBind.authorized) {
      return res.status(ohGetBind.status || 403).json({ success: false, error: ohGetBind.error || "Forbidden." });
    }

    await ensureOverheadAlignmentAndMonth_(sheets, mId, reportMonthKey, null, clientName);
    const data = await readAndParseOverheadExpenses_(sheets, mId, null, clientName, "", reportMonthKey || null);

    return res.status(200).json({
      success: true,
      clientName,
      masterSheetId: mId,
      ...data
    });
  } catch (err) {
    console.error("❌ handleEomGetOverheadExpenses error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * POST /api/triage { action: "eom_preview_overhead_expenses", leftRows }
 * Recalculates the right-hand table (AB371:AG493) and difference suggestions on the server.
 */
export async function handleEomPreviewOverheadExpenses(req, res) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }
  try {
    const { leftRows } = req.body || {};
    if (!Array.isArray(leftRows)) {
      return res.status(400).json({ success: false, error: "leftRows array is required." });
    }
    if (leftRows.length > 250) {
      return res.status(400).json({ success: false, error: "Too many leftRows (max 250)." });
    }
    const computed = computeOverheadRightTableAndAnalysis_(leftRows);
    return res.status(200).json({
      success: true,
      ...computed
    });
  } catch (err) {
    console.error("❌ handleEomPreviewOverheadExpenses error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * POST /api/triage { action: "eom_add_zero_budget_category", masterSheetId, clientName, categories, checkboxOverrides }
 * Adds £0 budget category(s) to the first blank row AFTER all populated rows in Budget!A150:A250,
 * assigning £0 across all 3 financial years (G:R, V:AG, AK:AV).
 */
export async function handleEomAddZeroBudgetCategory(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }
  try {
    const { masterSheetId, clientSheetId, clientName, reportMonthKey = null, category, categories, checkboxOverrides, checkedCategoriesByName, automationCommanderSheetId } = req.body || {};
    if (checkedCategoriesByName !== undefined && checkedCategoriesByName !== null) {
      if (typeof checkedCategoriesByName !== "object" || Array.isArray(checkedCategoriesByName)) {
        return res.status(400).json({ success: false, error: "checkedCategoriesByName must be an object map." });
      }
      if (Object.keys(checkedCategoriesByName).length > 250) {
        return res.status(400).json({ success: false, error: "Too many checkedCategoriesByName entries (max 250)." });
      }
    }
    const mId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId || "");
    if (!mId) {
      return res.status(400).json({ success: false, error: "Master Sheet ID is required." });
    }

    let targetBudgetSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId || "");
    if (!targetBudgetSheetId) {
      targetBudgetSheetId = unwrapSheetId(await resolveClientSheetIdFromMaster({ clientName, masterSheetId: mId }).catch(() => ""));
    }
    if (!targetBudgetSheetId) {
      return res.status(400).json({ success: false, error: "Client workspace sheet ID could not be resolved." });
    }
    if (sessionUser) {
      const mAuth = await verifyUserAuthorizedForSheet(sessionUser, mId, clientName, sheets);
      if (!mAuth.authorized) {
        return res.status(mAuth.status || 403).json({ success: false, error: mAuth.error || "Forbidden: Not authorized for this client." });
      }
      const cAuth = await verifyUserAuthorizedForSheet(sessionUser, targetBudgetSheetId, clientName || mAuth.clientName, sheets);
      if (!cAuth.authorized) {
        return res.status(cAuth.status || 403).json({ success: false, error: cAuth.error || "Forbidden: Not authorized for this client." });
      }
    }

    const catsToAdd = Array.isArray(categories)
      ? categories.map(c => String(c || "").trim()).filter(Boolean)
      : (category ? [String(category).trim()] : []);

    if (catsToAdd.length === 0) {
      return res.status(400).json({ success: false, error: "At least one category name is required." });
    }
    if (catsToAdd.length > 100) {
      return res.status(400).json({ success: false, error: "Too many categories in one request (max 100)." });
    }

    let addedRowsInfo = [];
    const directRes = await addZeroBudgetCategoriesDirect({
      clientSheetId: targetBudgetSheetId,
      clientName: clientName || "",
      categories: catsToAdd,
    });

    if (directRes?.handled) {
      if (directRes.statusCode && directRes.error) {
        return res.status(directRes.statusCode).json({ success: false, error: directRes.error });
      }
      addedRowsInfo = directRes.addedRowsInfo || [];
    } else {
      // Read Budget!A150:AV250 from Client Sheet with FORMULA render option so existing formulas are preserved
      const budgetResp = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: targetBudgetSheetId,
        range: "Budget!A150:AV250",
        valueRenderOption: "FORMULA"
      }));
      const budgetRows = budgetResp.data.values || [];

      const isMonthColIdx = (cIdx) =>
        (cIdx >= 6 && cIdx <= 17) ||
        (cIdx >= 21 && cIdx <= 32) ||
        (cIdx >= 36 && cIdx <= 47);

      let lastPopulatedSheetRow = 149; // So if completely empty, first blank row is 150
      const existingCategoryRowMap = new Map(); // lowercase category -> first matching sheetRow in 150..250

      for (let i = 0; i <= 100; i++) {
        const sRow = 150 + i;
        const r = budgetRows[i] || [];
        const catCell = String(r[0] ?? "").trim();
        if (catCell && !existingCategoryRowMap.has(catCell.toLowerCase())) {
          existingCategoryRowMap.set(catCell.toLowerCase(), sRow);
        }

        let hasMonthData = false;
        for (let c = 6; c <= 47; c++) {
          if (!isMonthColIdx(c)) continue;
          if (r[c] !== "" && r[c] !== undefined && r[c] !== null) {
            hasMonthData = true;
            break;
          }
        }

        if (catCell !== "" || hasMonthData) {
          lastPopulatedSheetRow = sRow;
        }
      }

      let nextTargetRow = lastPopulatedSheetRow + 1;
      const zeroTwelve = new Array(12).fill(0);
      const batchData = [];

      for (const catName of catsToAdd) {
        const existingRow = existingCategoryRowMap.get(catName.toLowerCase());
        let targetRow = existingRow;

        if (!targetRow) {
          if (nextTargetRow > 250) {
            return res.status(400).json({
              success: false,
              error: "The budget category list is full — no blank slots remain."
            });
          }
          targetRow = nextTargetRow;
          nextTargetRow++;

          batchData.push(
            { range: `Budget!A${targetRow}`, values: [[sanitizeFormulaInput(catName)]] },
            { range: `Budget!E${targetRow}`, values: [[0]] },
            { range: `Budget!G${targetRow}:R${targetRow}`, values: [zeroTwelve] },
            { range: `Budget!V${targetRow}:AG${targetRow}`, values: [zeroTwelve] },
            { range: `Budget!AK${targetRow}:AV${targetRow}`, values: [zeroTwelve] }
          );
          addedRowsInfo.push({ category: catName, sheetRow: targetRow, mode: "inserted_after_all" });
        } else {
          // Category already exists in Budget!A150:A250 -> populate ONLY blank month cells with £0 (preserving existing values/formulas untouched)
          const r = budgetRows[targetRow - 150] || [];
          // bridge-36m-only: writes £0 defaults to 3-FY Google Sheet Budget!G:R, V:AG, AK:AV ranges
          for (const startIdx of [6, 21, 36]) {
            for (let k = 0; k < 12; k++) {
              const cIdx = startIdx + k;
              const cur = r[cIdx];
              if (cur === "" || cur === undefined || cur === null) {
                batchData.push({
                  range: `Budget!${colIdxToLetter_(cIdx)}${targetRow}`,
                  values: [[0]],
                });
              }
            }
          }
          addedRowsInfo.push({ category: catName, sheetRow: targetRow, mode: "filled_existing_blank_months" });
        }
      }

      if (batchData.length > 0) {
        await withRetry(() => sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: targetBudgetSheetId,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: batchData
          }
        }));
      }
    }

    // Re-read MgmtRep!A371:F493 so VLOOKUP in Col C picks up the new £0 budget categories
    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: mId });
    await invalidatePmaClientCache(
      targetBudgetSheetId || supaCtx?.clientSheetId || "",
      mId || supaCtx?.masterSheetId || "",
      ["budget", "expenses", "views", "dashboard"]
    ).catch(() => { });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      await syncVirtualMgmtRepGridNative(sheets, supaCtx.clientName, reportMonthKey || null, null);
    }
    const refreshed = await readAndParseOverheadExpenses_(
      sheets,
      mId,
      checkboxOverrides || null,
      clientName,
      targetBudgetSheetId,
      reportMonthKey || null,
      checkedCategoriesByName || null
    );

    logPmaActivity(sheets, {
      automationCommanderSheetId: automationCommanderSheetId || DEFAULT_AC_SHEET_ID,
      category: "REPORTING",
      action: "Added £0 budget category",
      summary: `Added £0 budget category (${catsToAdd.join(", ")}) for ${clientName || mId}`,
      details: { clientName, masterSheetId: mId, addedRowsInfo }
    }).catch(() => { });

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      addedRowsInfo: isAdmin ? addedRowsInfo : addedRowsInfo.map(({ category: c, mode }) => ({ category: c, mode })),
      message: addedRowsInfo.length === 1
        ? (isAdmin
          ? `Added "${addedRowsInfo[0].category}" to Budget row ${addedRowsInfo[0].sheetRow} with £0 across all 3 financial years.`
          : `Added "${addedRowsInfo[0].category}" to budget with £0 across all 3 financial years.`)
        : (isAdmin
          ? `Added ${addedRowsInfo.length} £0 budget categories to the Budget tab (${addedRowsInfo.map(a => `${a.category} [row ${a.sheetRow}]`).join(", ")}).`
          : `Added ${addedRowsInfo.length} £0 budget categories (${addedRowsInfo.map(a => a.category).join(", ")}).`),
      ...refreshed
    });
  } catch (err) {
    console.error("❌ handleEomAddZeroBudgetCategory error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * POST /api/triage { action: "eom_confirm_overhead_expenses", masterSheetId, clientName, checkboxOverrides }
 * Commits the checked boxes from the modal to column F (MgmtRep!F372:F493) in the client's Master Sheet.
 */
export async function handleEomConfirmOverheadExpenses(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }
  try {
    const { masterSheetId, clientName, reportMonthKey, checkboxOverrides, checkedCategoriesByName, automationCommanderSheetId } = req.body || {};
    let mId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId || "");
    if (!mId && clientName) {
      const routing = await resolveClientRoutingRow_(sheets, automationCommanderSheetId || getCanonicalAcSheetId(), clientName);
      mId = unwrapSheetId(routing?.masterSheetId || "");
    }
    if (!mId) {
      return res.status(400).json({ success: false, error: "Master Sheet ID is required." });
    }
    const ohConfirmBind = await assertSetupClientSheetBinding(sessionUser, {
      clientName: clientName || "",
      masterSheetId: mId,
      sheets,
    });
    if (!ohConfirmBind.authorized) {
      return res.status(ohConfirmBind.status || 403).json({ success: false, error: ohConfirmBind.error || "Forbidden." });
    }
    const hasCatMap = Boolean(checkedCategoriesByName && typeof checkedCategoriesByName === "object" && !Array.isArray(checkedCategoriesByName));
    const hasRowMap = Boolean(checkboxOverrides && typeof checkboxOverrides === "object" && !Array.isArray(checkboxOverrides));
    if (!hasCatMap && !hasRowMap) {
      return res.status(400).json({ success: false, error: "checkedCategoriesByName or checkboxOverrides map is required." });
    }
    if (hasCatMap && Object.keys(checkedCategoriesByName).length > 250) {
      return res.status(400).json({ success: false, error: "Too many checkedCategoriesByName entries (max 250)." });
    }
    if (hasRowMap && Object.keys(checkboxOverrides).length > 250) {
      return res.status(400).json({ success: false, error: "Too many checkboxOverrides entries (max 250)." });
    }

    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: mId }).catch(() => null);
    const isPureRelMaster = Boolean(
      supaCtx?.masterMode === "supabase" &&
      (supaCtx?.phase9CalcMode === "pure_relational" || supaCtx?.gridStorageRetired)
    );

    let rawRows = [];
    if (isPureRelMaster) {
      const computed = await computeNativeMgmtRepForClient({
        sheets: null,
        clientName: supaCtx.clientName || clientName,
        clientSheetId: supaCtx.clientSheetId || "",
        masterSheetId: supaCtx.masterSheetId || mId,
        reportMonthKey,
        persistToSupabase: false,
      });
      const mgmtGrid = computed?.mgmtGrid || [];
      rawRows = Array.isArray(computed?.mgmtRepEntities?.overheadTableRows) && computed.mgmtRepEntities.overheadTableRows.length > 0
        ? computed.mgmtRepEntities.overheadTableRows
        : mgmtGrid.slice(371, 493).map((r) => (Array.isArray(r) ? r.slice(0, 6) : []));
    } else {
      const sheetsApi = sheets || (await getSheetsClient());
      // Read MgmtRep!A372:F493 (from Supabase virtual grid or Google Sheet) to build the exact 122-row boolean column
      const currentResp = await withRetry(() => sheetsApi.spreadsheets.values.get({
        spreadsheetId: mId,
        range: "MgmtRep!A372:F493",
        valueRenderOption: "UNFORMATTED_VALUE"
      }));
      rawRows = currentResp.data.values || [];
    }

    const overrideByAnchor = extractCategoryOverrideMap_(checkedCategoriesByName, checkboxOverrides);
    const curOccByNorm = new Map();
    const presentAnchorKeys = new Set();
    const colFValues = [];
    const checkedCategoriesMap = Object.create(null);
    const checkedDisplayByAnchor = new Map();

    const loopCount = Math.max(122, rawRows.length);
    for (let i = 0; i < loopCount; i++) {
      const sheetRow = 372 + i;
      const r = rawRows[i] || [];
      const cat = String(r[0] ?? "").trim();
      const isTotal = /^total other expenses/i.test(cat);

      if (!cat || isTotal) {
        if (i < 122) colFValues.push([false]);
        continue;
      }

      const catNorm = normalizeOverheadCategoryKey(cat);
      const occ = catNorm ? (curOccByNorm.get(catNorm) || 0) + 1 : 1;
      if (catNorm) curOccByNorm.set(catNorm, occ);
      const anchorKey = buildOverheadCategoryAnchorKey(cat, occ);
      const displayEntry = occ > 1 ? `${cat}::${occ}` : cat;
      presentAnchorKeys.add(anchorKey);

      let val = false;
      if (overrideByAnchor.has(anchorKey)) {
        val = Boolean(overrideByAnchor.get(anchorKey));
      } else if (hasRowMap && Object.prototype.hasOwnProperty.call(checkboxOverrides, sheetRow)) {
        val = Boolean(checkboxOverrides[sheetRow]);
      } else {
        val = Boolean(r[5] === true || String(r[5] || "").toUpperCase() === "TRUE");
      }

      if (i < 122) colFValues.push([val]);
      if (!FORBIDDEN_ALLOWLIST_KEYS.has(anchorKey)) {
        checkedCategoriesMap[anchorKey] = val;
      }
      if (val && anchorKey) {
        checkedDisplayByAnchor.set(anchorKey, displayEntry);
      }
    }

    // Also include any categories passed via checkedCategoriesByName that were not in cached rawRows
    // (e.g., concurrently added to Outgoings while the modal was open)
    if (hasCatMap) {
      for (const [rawKey, v] of Object.entries(checkedCategoriesByName)) {
        if (FORBIDDEN_ALLOWLIST_KEYS.has(rawKey) || FORBIDDEN_ALLOWLIST_KEYS.has(String(rawKey).toLowerCase())) continue;
        const anchorKey = parseAndNormalizeOverheadAnchorKey(rawKey);
        if (!anchorKey || /^total other expenses/i.test(anchorKey) || presentAnchorKeys.has(anchorKey)) continue;
        const boolVal = Boolean(v);
        if (!FORBIDDEN_ALLOWLIST_KEYS.has(anchorKey)) {
          checkedCategoriesMap[anchorKey] = boolVal;
        }
        if (boolVal) {
          checkedDisplayByAnchor.set(anchorKey, String(rawKey).trim());
        }
      }
    }

    const sheetsApi = isPureRelMaster ? null : (sheets || (await getSheetsClient()));
    if (!isPureRelMaster && (!supaCtx || supaCtx.masterMode !== "supabase")) {
      try {
        await withRetry(() => sheetsApi.spreadsheets.values.update({
          spreadsheetId: mId,
          range: "MgmtRep!F372:F493",
          valueInputOption: "RAW",
          requestBody: { values: colFValues }
        }));
      } catch (_) { }
    }

    const resolvedClientName = supaCtx?.clientName || clientName || "";
    const finalisedAt = new Date().toISOString();
    let overheadFinalisedByMonth = Object.create(null);

    if (resolvedClientName) invalidateMgmtRepCache(resolvedClientName);
    const computedRes = await computeNativeMgmtRepForClient({
      sheets: sheetsApi,
      clientName: resolvedClientName,
      masterSheetId: mId,
      reportMonthKey,
      checkedCategoriesOverride: checkedCategoriesMap,
      persistToSupabase: false,
    });

    const effectiveMonthKey = reportMonthKey || monthStrToEomKey_(computedRes?.reportMonthLabel) || "";

    // Persist durable category-anchored checked selections & finalised status BEFORE re-reading
    if (resolvedClientName) {
      try {
        const state = await getEomReportingControlState(sheets);
        if (!state.configsByClient || typeof state.configsByClient !== "object" || Array.isArray(state.configsByClient)) {
          state.configsByClient = {};
        }
        const existingConfKey = findClientKeyCaseInsensitive_(state.configsByClient, resolvedClientName);
        const targetConfKey = existingConfKey || resolvedClientName.trim();
        if (targetConfKey && !FORBIDDEN_ALLOWLIST_KEYS.has(targetConfKey.toLowerCase())) {
          const prevConf = Object.prototype.hasOwnProperty.call(state.configsByClient, targetConfKey)
            ? state.configsByClient[targetConfKey] || {}
            : {};
          overheadFinalisedByMonth = Object.assign(Object.create(null), prevConf.overheadFinalisedByMonth || {});
          if (effectiveMonthKey && !FORBIDDEN_ALLOWLIST_KEYS.has(effectiveMonthKey.toLowerCase())) {
            overheadFinalisedByMonth[effectiveMonthKey] = finalisedAt;
          }

          const nextPersistedCheckedList = [...checkedDisplayByAnchor.values()];
          if (Array.isArray(prevConf.overheadCheckedCategories)) {
            for (const prevEntry of prevConf.overheadCheckedCategories) {
              const prevAnchor = parseAndNormalizeOverheadAnchorKey(prevEntry);
              if (!prevAnchor) continue;
              if (!presentAnchorKeys.has(prevAnchor) && !checkedDisplayByAnchor.has(prevAnchor) && !overrideByAnchor.has(prevAnchor)) {
                nextPersistedCheckedList.push(String(prevEntry).trim());
              }
            }
          }

          const nextConf = {
            ...prevConf,
            overheadFinalisedByMonth: { ...overheadFinalisedByMonth },
            overheadCheckedCategories: nextPersistedCheckedList.slice(0, 500),
            overheadSelectionsUpdatedAt: finalisedAt,
            updatedAt: finalisedAt,
          };
          const patchRes = await patchSystemConfigJsonb({
            key: EOM_REPORTING_STATE_KEY,
            topPatch: { updatedAt: finalisedAt, seededAt: state.seededAt || finalisedAt },
            nestedPatches: { configsByClient: { [targetConfKey]: nextConf } },
          });
          if (!patchRes.ok) {
            throw new Error(patchRes.error?.message || "Failed persisting overhead finalised status.");
          }
          invalidateMgmtRepCache(resolvedClientName);
        }
      } catch (cfgErr) {
        console.warn("Could not persist overhead finalised status to Supabase state:", cfgErr.message);
      }
    }

    const refreshed = await readAndParseOverheadExpenses_(sheetsApi, mId, null, resolvedClientName, supaCtx?.clientSheetId || "", reportMonthKey || null);
    const confirmedMonthKey = effectiveMonthKey || monthStrToEomKey_(refreshed.currentMonthFormatted) || "";
    const checkedCount = (refreshed.rightRows || []).length;

    logPmaActivity(sheets, {
      automationCommanderSheetId: automationCommanderSheetId || DEFAULT_AC_SHEET_ID,
      category: "REPORTING",
      action: "Confirmed overhead expenses",
      summary: `Confirmed ${checkedCount} overhead expense rows in MgmtRep!F372:F493 for ${resolvedClientName || mId} (${confirmedMonthKey})`,
      details: { clientName: resolvedClientName, masterSheetId: mId, checkedCount, reportMonthKey: confirmedMonthKey, finalisedAt }
    }).catch(() => { });

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      finalisedAt,
      reportMonthKey: confirmedMonthKey,
      overheadFinalisedByMonth,
      message: isAdmin
        ? `Saved ${checkedCount} checked overhead expense categories to MgmtRep!F372:F493 for ${resolvedClientName || "client"}.`
        : `Saved ${checkedCount} checked overhead expense categories for ${resolvedClientName || "client"}.`,
      ...refreshed
    });
  } catch (err) {
    console.error("❌ handleEomConfirmOverheadExpenses error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}
