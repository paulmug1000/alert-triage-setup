import { GoogleAuth } from "google-auth-library";
import { sheets as createGoogleSheets } from "@googleapis/sheets";
import { drive as createGoogleDrive } from "@googleapis/drive";
import { slides as createGoogleSlides } from "@googleapis/slides";
import { unwrapSheetId } from "./sheetTokenService.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import {
  extractSheetIdFromUrl,
  colLetterToNum,
  colIndexToLetter,
} from "./sheetUtils.js";
import { isSupabaseControlPlaneActive } from "./supabaseClient.js";
export { sanitizeFormulaInput } from "../utils/helpers.js";

/**
 * Redacts Authorization/Cookie headers and request payloads from thrown Google API errors
 * before they reach server logs.
 */
export function sanitizeGoogleApiError(err) {
  if (!err || typeof err !== "object") return err;
  try {
    if (err.config?.headers) {
      delete err.config.headers.Authorization;
      delete err.config.headers.authorization;
      delete err.config.headers.Cookie;
      delete err.config.headers.cookie;
      delete err.config.headers["x-goog-api-key"];
    }
    if (err.response?.config?.headers) {
      delete err.response.config.headers.Authorization;
      delete err.response.config.headers.authorization;
      delete err.response.config.headers.Cookie;
      delete err.response.config.headers.cookie;
    }
    if (err.response?.request?.headers) {
      delete err.response.request.headers.Authorization;
      delete err.response.request.headers.authorization;
    }
    if (err.config?.data !== undefined) err.config.data = "[REDACTED]";
    if (err.config?.body !== undefined) err.config.body = "[REDACTED]";
  } catch { }
  return err;
}

const RETIRED_CONTROL_PLANE_TAB_RE = /^(AutoUpdates|ClientSetupOverview|ClientSetupTasks|EomClientTasks|AlertMemory|Users|Clients)(!|$)/i;
const _retiredSheetWarnCache = new Map();
const _retiredSheetEmailCache = new Map();
const RETIRED_SHEET_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;

function getRetiredControlPlaneSheetLabel_(spreadsheetId) {
  if (spreadsheetId === "1tx4rRD55-W53-B9Z_kMAJjXMf0nrIE9CCczYXFR84co") return "Clients version tracker";
  if (spreadsheetId === "1uAJS6ZWn0o-GPU9Ea3DIVU9nzQoRnXrMfmBcQYHNJ_s") return "Reporting control";
  return "Automation Commander";
}

function getRetiredControlPlaneSheetIds_() {
  const ids = new Set([
    "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
    "1tx4rRD55-W53-B9Z_kMAJjXMf0nrIE9CCczYXFR84co",
    "1uAJS6ZWn0o-GPU9Ea3DIVU9nzQoRnXrMfmBcQYHNJ_s",
  ]);
  if (process.env.AUTOMATION_COMMANDER_SHEET_ID) {
    ids.add(process.env.AUTOMATION_COMMANDER_SHEET_ID.trim());
  }
  return ids;
}

async function sendRetiredSheetAlertEmail_({ spreadsheetId, matchedRange, callerLines }) {
  try {
    const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
    if (!emailPass) return;

    const tabName = String(matchedRange || "").split("!")[0] || "Unknown";
    const normalizedCaller = String(callerLines || tabName).replace(/:\d+(?::\d+)?(?=\)?(?:\s*\||$))/g, "");
    const callerHash = hashSpreadsheetId_(normalizedCaller).toString(36);
    const dedupeKey = `pulse:retired_sheet_alert:${spreadsheetId}:${tabName}:${callerHash}`;
    const now = Date.now();
    if (now - (_retiredSheetEmailCache.get(dedupeKey) || 0) < RETIRED_SHEET_EMAIL_TTL_MS) return;
    _retiredSheetEmailCache.set(dedupeKey, now);

    try {
      const { redisClient } = await import("./redisClient.js");
      if (redisClient?.isOpen) {
        const acquired = await redisClient.set(dedupeKey, new Date(now).toISOString(), { EX: 86400, NX: true });
        if (!acquired) return;
      }
    } catch { }

    const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
    const recipient = (
      process.env.RETIRED_SHEET_ALERT_RECIPIENT ||
      process.env.POOL_ALERT_EMAIL ||
      process.env.DAILY_ALERTS_RECIPIENT ||
      process.env.WATCHDOG_ALERT_EMAIL ||
      ""
    ).trim();
    if (!recipient) {
      console.warn("[sheetsClient] Retired control-plane alert skipped: no alert recipient configured.");
      return;
    }
    const sheetLabel = getRetiredControlPlaneSheetLabel_(spreadsheetId);
    const envName = process.env.VERCEL_ENV || process.env.NODE_ENV || "unknown";

    const { getSharedMailTransporter } = await import("./mailTransport.js");
    const transporter = getSharedMailTransporter({ user: emailUser, pass: emailPass });

    await transporter.sendMail({
      from: `"Pulse" <${emailUser}>`,
      to: recipient,
      subject: `[Pulse] Retired control-plane sheet read detected: ${tabName}`,
      text: [
        "A read against a retired control-plane Google Sheet was detected while Supabase Control Plane is active.",
        "",
        `Environment: ${envName}`,
        `Timestamp: ${new Date(now).toISOString()}`,
        `Spreadsheet: ${sheetLabel} (${spreadsheetId})`,
        `Range: ${matchedRange}`,
        `Caller: ${callerLines || "Unknown"}`,
        "",
        "Alerts for the same spreadsheet, tab, and caller are throttled to once every 24 hours.",
      ].join("\n"),
    });
  } catch (err) {
    console.warn("Retired-sheet email alert notice:", err.message);
  }
}

async function warnIfRetiredControlPlaneRead_(spreadsheetId, params) {
  try {
    if (!spreadsheetId || !getRetiredControlPlaneSheetIds_().has(spreadsheetId)) return;
    const rawRanges = [];
    if (typeof params?.range === "string") rawRanges.push(params.range);
    if (Array.isArray(params?.ranges)) rawRanges.push(...params.ranges.map(r => String(r || "")));
    const matchedRange = rawRanges.find(r => RETIRED_CONTROL_PLANE_TAB_RE.test(r.trim()));
    if (!matchedRange) return;

    const stack = new Error().stack || "";
    if (!(await isSupabaseControlPlaneActive())) return;

    const callerLines = stack
      .split(/\r?\n/)
      .slice(2, 8)
      .map(l => l.trim())
      .filter(l => !l.includes("sheetsClient.js"))
      .slice(0, 3)
      .join(" | ");

    const warnKey = `${spreadsheetId}:${matchedRange.split("!")[0]}`;
    const now = Date.now();
    if (now - (_retiredSheetWarnCache.get(warnKey) || 0) >= 60000) {
      _retiredSheetWarnCache.set(warnKey, now);
      console.warn(`🚨 RETIRED CONTROL-PLANE SHEET READ while Supabase active: ${spreadsheetId} [${matchedRange}] <- ${callerLines}`);
    }

    const emailPromise = sendRetiredSheetAlertEmail_({ spreadsheetId, matchedRange, callerLines });
    try {
      const { waitUntil } = await import("@vercel/functions");
      if (typeof waitUntil === "function") {
        waitUntil(emailPromise);
      }
    } catch { }
  } catch { }
}

const SCOPES = [
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/presentations",
];

const COOLDOWN_DURATION_MS = 15 * 1000; // 15s cooldown per credential on 429
const _inFlightReads = new Map();
let _roundRobinCounter = 0;

function isQuotaError_(error) {
  if (!error) return false;
  return (
    error.code === 429 ||
    error.code === "429" ||
    error.status === 429 ||
    error.response?.status === 429 ||
    (typeof error.message === "string" &&
      (error.message.includes("429") ||
        error.message.includes("Quota exceeded") ||
        error.message.includes("RESOURCE_EXHAUSTED") ||
        error.message.includes("rateLimitExceeded")))
  );
}

function isPermissionError_(error) {
  if (!error) return false;
  return (
    error.code === 403 ||
    error.code === "403" ||
    error.status === 403 ||
    error.response?.status === 403 ||
    (typeof error.message === "string" &&
      (error.message.includes("The caller does not have permission") ||
        error.message.includes("protected cell or object") ||
        error.message.includes("protected range")))
  );
}

function hashSpreadsheetId_(str) {
  const s = String(str || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function cloneApiData_(res) {
  if (!res || typeof res !== "object") return res;
  try {
    return {
      ...res,
      data: typeof structuredClone === "function" ? structuredClone(res.data) : JSON.parse(JSON.stringify(res.data)),
    };
  } catch {
    return res;
  }
}

function normalizeCredentialObject_(raw, defaultPool = "all") {
  if (!raw || typeof raw !== "object") return null;
  const privateKeyRaw = String(raw.private_key || raw.privateKey || "").trim();
  const clientEmail = String(raw.client_email || raw.clientEmail || "").trim();
  if (!privateKeyRaw || !clientEmail) return null;

  const privateKey = privateKeyRaw.replace(/\\n/g, "\n");
  const projectId = String(raw.project_id || raw.projectId || "default-project").trim();
  const pool = String(raw.pool || defaultPool || "all").trim().toLowerCase();

  const credentials = {
    type: "service_account",
    project_id: projectId,
    private_key_id: raw.private_key_id || raw.privateKeyId || undefined,
    private_key: privateKey,
    client_email: clientEmail,
    client_id: raw.client_id || raw.clientId || undefined,
    auth_uri: raw.auth_uri || "https://accounts.google.com/o/oauth2/auth",
    token_uri: raw.token_uri || "https://oauth2.googleapis.com/token",
    auth_provider_x509_cert_url:
      raw.auth_provider_x509_cert_url || "https://www.googleapis.com/oauth2/v1/certs",
  };

  const auth = new GoogleAuth({
    credentials,
    scopes: SCOPES,
  });

  let _rawSheets = null;
  let _rawDrive = null;
  let _rawSlides = null;

  return {
    id: `${projectId}:${clientEmail}`,
    projectId,
    email: clientEmail,
    pool: ["interactive", "background", "all"].includes(pool) ? pool : "all",
    auth,
    get rawSheets() {
      return _rawSheets || (_rawSheets = createGoogleSheets({ version: "v4", auth }));
    },
    get rawDrive() {
      return _rawDrive || (_rawDrive = createGoogleDrive({ version: "v3", auth }));
    },
    get rawSlides() {
      return _rawSlides || (_rawSlides = createGoogleSlides({ version: "v1", auth }));
    },
    cooldownUntil: 0,
  };
}

function parsePoolEnvVar_(rawEnv) {
  if (!rawEnv || typeof rawEnv !== "string") return [];
  const trimmed = rawEnv.trim();
  if (!trimmed) return [];

  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    try {
      const decoded = Buffer.from(trimmed, "base64").toString("utf8");
      parsed = JSON.parse(decoded);
    } catch (err) {
      console.error("⚠️ Failed to parse GOOGLE_SERVICE_ACCOUNT_POOL:", err.message);
      return [];
    }
  }

  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") return [parsed];
  return [];
}

function getPoolEntries_() {
  if (global._pulseSheetsCredPool && global._pulseSheetsCredPool.length > 0) {
    return global._pulseSheetsCredPool;
  }

  const entries = [];
  const seenEmails = new Set();

  const addEntry = (rawObj, defaultPool = "all") => {
    const entry = normalizeCredentialObject_(rawObj, defaultPool);
    if (!entry) return;
    const emailKey = entry.email.toLowerCase();
    if (seenEmails.has(emailKey)) return;
    seenEmails.add(emailKey);
    entries.push(entry);
  };

  // 1. Primary Service Account from standard SERVICE_ACCOUNT_* env vars
  if (process.env.SERVICE_ACCOUNT_PRIVATE_KEY && process.env.SERVICE_ACCOUNT_EMAIL) {
    addEntry(
      {
        project_id: process.env.SERVICE_ACCOUNT_PROJECT_ID,
        private_key_id: process.env.SERVICE_ACCOUNT_PRIVATE_KEY_ID,
        private_key: process.env.SERVICE_ACCOUNT_PRIVATE_KEY,
        client_email: process.env.SERVICE_ACCOUNT_EMAIL,
        client_id: process.env.SERVICE_ACCOUNT_CLIENT_ID,
        pool: process.env.SERVICE_ACCOUNT_PRIMARY_POOL || "all",
      },
      "all"
    );
  }

  // 2. Additional Service Accounts from GOOGLE_SERVICE_ACCOUNT_POOL (JSON array or Base64 JSON)
  if (process.env.GOOGLE_SERVICE_ACCOUNT_POOL) {
    const poolList = parsePoolEnvVar_(process.env.GOOGLE_SERVICE_ACCOUNT_POOL);
    for (const item of poolList) {
      addEntry(item, item?.pool || "all");
    }
  }

  if (entries.length === 0) {
    console.error("SERVICE_ACCOUNT_PRIVATE_KEY is not set and GOOGLE_SERVICE_ACCOUNT_POOL is empty");
    throw new Error("SERVICE_ACCOUNT_PRIVATE_KEY environment variable not set");
  }

  global._pulseSheetsCredPool = entries;
  return entries;
}

function selectPoolEntry_(spreadsheetId = "", requestedPool = "interactive") {
  const allEntries = getPoolEntries_();
  if (allEntries.length === 1) return allEntries[0];

  const now = Date.now();
  const normPool = String(requestedPool || "interactive").toLowerCase();

  // Prefer entries matching the requested workload pool (or "all")
  let poolCandidates = allEntries.filter(
    (e) => e.pool === normPool || e.pool === "all"
  );
  if (poolCandidates.length === 0) {
    poolCandidates = allEntries;
  }

  // Filter to credentials not currently cooling down from a 429
  const healthy = poolCandidates.filter((e) => e.cooldownUntil <= now);

  if (healthy.length === 0) {
    // Fallback: check if ANY credential in the entire pool is healthy across other workload pools
    const anyHealthy = allEntries.filter((e) => e.cooldownUntil <= now);
    if (anyHealthy.length > 0) {
      const idx = _roundRobinCounter++ % anyHealthy.length;
      return anyHealthy[idx];
    }
    // All credentials are cooling down: pick the one whose cooldown expires soonest
    return [...poolCandidates].sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
  }

  if (healthy.length === 1) return healthy[0];

  // If a spreadsheetId is present and all preferred candidates are healthy, shard deterministically by spreadsheetId
  if (spreadsheetId && healthy.length === poolCandidates.length) {
    const idx = hashSpreadsheetId_(spreadsheetId) % healthy.length;
    return healthy[idx];
  }

  // Otherwise round-robin across healthy credentials
  const idx = _roundRobinCounter++ % healthy.length;
  return healthy[idx];
}

function hasHealthyAlternative_(throttledId) {
  const entries = getPoolEntries_();
  if (entries.length <= 1) return false;
  const now = Date.now();
  return entries.some((e) => e.id !== throttledId && e.cooldownUntil <= now);
}

/**
 * Returns all unique Service Account emails configured across the pool (plus optional group email).
 */
export function getServiceAccountPoolEmails() {
  const emails = new Set();
  try {
    for (const entry of getPoolEntries_()) {
      if (entry.email) emails.add(entry.email);
    }
  } catch {
    if (process.env.SERVICE_ACCOUNT_EMAIL) {
      emails.add(process.env.SERVICE_ACCOUNT_EMAIL.trim());
    }
  }
  if (process.env.GOOGLE_SERVICE_ACCOUNT_GROUP_EMAIL) {
    const groupEmail = process.env.GOOGLE_SERVICE_ACCOUNT_GROUP_EMAIL.trim();
    if (groupEmail) emails.add(groupEmail);
  }
  return [...emails];
}

export function getPrimaryRawGoogleClients() {
  const entries = getPoolEntries_();
  const primary = entries[0] || null;
  return {
    rawSheets: primary?.rawSheets || null,
    rawDrive: primary?.rawDrive || null,
    primaryEmail: String(primary?.email || "").toLowerCase(),
    serviceAccountEmails: getServiceAccountPoolEmails().map((e) => String(e || "").toLowerCase()).filter(Boolean),
  };
}

function buildSingleflightKey_(namespace, method, params) {
  if (!params || typeof params !== "object") return null;
  try {
    return `${namespace}.${method}::${JSON.stringify(params)}`;
  } catch {
    return null;
  }
}

function createPooledSheetsClient_(poolType = "interactive") {
  const executeCall = async (namespace, method, isReadOnly, params, rest) => {
    const bypassVirtual = Boolean(params && params._bypassSupabaseVirtualSheet);
    const forcePrimary = Boolean(params && params._usePrimaryAccount);
    const allowRetiredControlPlaneRead = Boolean(params && params._allowRetiredControlPlaneRead);
    let resolvedParams = params;
    let resolvedSheetId = "";
    if (params && typeof params === "object") {
      const { _bypassSupabaseVirtualSheet, _usePrimaryAccount, _allowRetiredControlPlaneRead, ...cleanParams } = params;
      resolvedParams = cleanParams;
      if (typeof cleanParams.spreadsheetId === "string") {
        resolvedSheetId = unwrapSheetId(cleanParams.spreadsheetId);
        resolvedParams = { ...cleanParams, spreadsheetId: resolvedSheetId };
      }
    }

    if (isReadOnly && resolvedSheetId && !allowRetiredControlPlaneRead) {
      await warnIfRetiredControlPlaneRead_(resolvedSheetId, resolvedParams);
    }

    if (!bypassVirtual && resolvedSheetId) {
      const ctx = await resolveSupabaseSheetContext({ spreadsheetId: resolvedSheetId });
      if (
        ctx &&
        ((ctx.masterMode === "supabase" && (ctx.sheetRole === "master" || ctx.sheetRole === "recon")) ||
          (ctx.clientMode === "supabase" && ctx.sheetRole === "client"))
      ) {
        throw new Error(
          `Direct virtual-sheet Sheets API call (${namespace}.${method}) is retired for relational tenant "${ctx.clientName}" (${ctx.sheetRole}). Use direct-SQL services or getRawSheetsClient() for live Google Sheet Bridge operations.`
        );
      }
    }

    const runAgainstPool = async () => {
      // All write operations (update, append, batchUpdate, clear, batchClear) ALWAYS execute
      // through the primary Service Account (alert-triage-backend), which is an authorized
      // editor on all Protected Ranges across every Client, Master, and Recon sheet.
      // Read operations (get, batchGet) shard across the multi-project Service Account pool unless _usePrimaryAccount is set.
      const entry =
        isReadOnly && !forcePrimary
          ? selectPoolEntry_(resolvedSheetId, poolType)
          : getPoolEntries_()[0];
      const getMethodFn = (poolEntry) => {
        const targetObj =
          namespace === "values"
            ? poolEntry.rawSheets.spreadsheets.values
            : namespace === "sheets"
              ? poolEntry.rawSheets.spreadsheets.sheets
              : poolEntry.rawSheets.spreadsheets;
        return targetObj[method].bind(targetObj);
      };

      // Strip internal underscore options (e.g. _skipFormulaRecompute, _bypassVirtualSheet) before
      // invoking the real Google Sheets API client, which rejects unknown parameters with HTTP 400.
      let apiParams = resolvedParams;
      if (apiParams && typeof apiParams === "object" && !Array.isArray(apiParams)) {
        let hasInternalKey = false;
        for (const k of Object.keys(apiParams)) {
          if (k.startsWith("_")) {
            hasInternalKey = true;
            break;
          }
        }
        if (hasInternalKey) {
          const stripped = {};
          for (const [k, v] of Object.entries(apiParams)) {
            if (!k.startsWith("_")) stripped[k] = v;
          }
          apiParams = stripped;
        }
      }

      try {
        return await getMethodFn(entry)(apiParams, ...rest);
      } catch (err) {
        if (isQuotaError_(err)) {
          entry.cooldownUntil = Date.now() + COOLDOWN_DURATION_MS;
          err._throttledPoolEntryId = entry.id;
        } else if (isPermissionError_(err)) {
          // If a pool account lacks permission on a specific sheet, fail over across other pool accounts
          // (trying the primary service account first) without requiring every caller to wrap in withRetry().
          const fallbacks = getPoolEntries_().filter((e) => e.id !== entry.id);
          if (fallbacks.length > 0) {
            entry.cooldownUntil = Date.now() + COOLDOWN_DURATION_MS;
            for (const fb of fallbacks) {
              try {
                return await getMethodFn(fb)(apiParams, ...rest);
              } catch (fbErr) {
                if (!isPermissionError_(fbErr)) throw sanitizeGoogleApiError(fbErr);
              }
            }
          }
          err._throttledPoolEntryId = entry.id;
          err._isPoolPermissionFallback = true;
        }
        throw sanitizeGoogleApiError(err);
      }
    };

    // Singleflight deduplication for concurrent identical read calls
    if (isReadOnly && rest.length === 0) {
      const sfKey = buildSingleflightKey_(namespace, method, resolvedParams);
      if (sfKey) {
        const existingPromise = _inFlightReads.get(sfKey);
        if (existingPromise) {
          const sharedRes = await existingPromise;
          return cloneApiData_(sharedRes);
        }
        const promise = runAgainstPool().finally(() => {
          _inFlightReads.delete(sfKey);
        });
        _inFlightReads.set(sfKey, promise);
        const res = await promise;
        return cloneApiData_(res);
      }
    }

    return runAgainstPool();
  };

  // Build lightweight lazy proxy preserving full google.sheets("v4") interface without eager OAuth/client construction
  const makeLazyProxy_ = (overrides, getTargetFn) =>
    new Proxy(overrides, {
      get(target, prop, receiver) {
        if (Object.prototype.hasOwnProperty.call(target, prop)) {
          return Reflect.get(target, prop, receiver);
        }
        if (prop === "then" || typeof prop === "symbol") {
          return Reflect.get(target, prop, receiver);
        }
        const fallback = getTargetFn();
        if (!fallback) return undefined;
        const val = fallback[prop];
        return typeof val === "function" ? val.bind(fallback) : val;
      },
    });

  const valuesOverrides = {
    get: (params, ...rest) => executeCall("values", "get", true, params, rest),
    batchGet: (params, ...rest) => executeCall("values", "batchGet", true, params, rest),
    update: (params, ...rest) => executeCall("values", "update", false, params, rest),
    append: (params, ...rest) => executeCall("values", "append", false, params, rest),
    batchUpdate: (params, ...rest) => executeCall("values", "batchUpdate", false, params, rest),
    clear: (params, ...rest) => executeCall("values", "clear", false, params, rest),
    batchClear: (params, ...rest) => executeCall("values", "batchClear", false, params, rest),
  };
  const valuesProxy = makeLazyProxy_(
    valuesOverrides,
    () => getPoolEntries_()[0].rawSheets.spreadsheets.values
  );
  const sheetsSubProxy = makeLazyProxy_(
    { copyTo: (params, ...rest) => executeCall("sheets", "copyTo", false, params, rest) },
    () => getPoolEntries_()[0].rawSheets.spreadsheets.sheets
  );
  const spProxy = makeLazyProxy_(
    {
      get: (params, ...rest) => executeCall("spreadsheets", "get", true, params, rest),
      batchUpdate: (params, ...rest) => executeCall("spreadsheets", "batchUpdate", false, params, rest),
      values: valuesProxy,
      sheets: sheetsSubProxy,
    },
    () => getPoolEntries_()[0].rawSheets.spreadsheets
  );
  return makeLazyProxy_(
    { spreadsheets: spProxy },
    () => getPoolEntries_()[0].rawSheets
  );
}

const _pooledClientsByType = new Map();

export function getGoogleAuth(options = {}) {
  const entries = getPoolEntries_();
  if (!options?.pool) return entries[0].auth;
  const entry = selectPoolEntry_(options?.spreadsheetId || "", options.pool);
  return entry.auth;
}

export async function getSheetsClient(options = {}) {
  const poolType = String(options?.pool || "interactive").toLowerCase();
  if (!_pooledClientsByType.has(poolType)) {
    _pooledClientsByType.set(poolType, createPooledSheetsClient_(poolType));
  }
  return _pooledClientsByType.get(poolType);
}

export async function getDriveClient(options = {}) {
  const entries = getPoolEntries_();
  if (!options?.pool) return entries[0].rawDrive;
  const entry = selectPoolEntry_(options?.fileId || "", options.pool);
  return entry.rawDrive;
}

export async function getSlidesClient(options = {}) {
  const entries = getPoolEntries_();
  if (!options?.pool) return entries[0].rawSlides;
  const entry = selectPoolEntry_(options?.presentationId || "", options.pool);
  return entry.rawSlides;
}

export async function withRetry(operation, maxRetries = 5) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await operation();
    } catch (error) {
      if ((isQuotaError_(error) || error?._isPoolPermissionFallback) && i < maxRetries - 1) {
        const throttledId = error._throttledPoolEntryId;
        if (throttledId && hasHealthyAlternative_(throttledId)) {
          console.log(
            `  ⚡ Failover from credential (${throttledId.split(":")[0]}) — retrying immediately on healthy pool credential (attempt ${i + 1}/${maxRetries})`
          );
          continue;
        }
        const delay = Math.min(Math.pow(2, i) * 2000 + Math.random() * 1000, 15000);
        console.log(
          `  ⏳ 429 Quota Exceeded. Retrying in ${Math.round(delay / 1000)}s... (attempt ${i + 1}/${maxRetries})`
        );
        await new Promise((r) => setTimeout(r, delay));
      } else {
        throw error;
      }
    }
  }
}

export async function ensureFreshData(sheets, spreadsheetId, sheetName) {
  const resolvedId = unwrapSheetId(spreadsheetId);
  try {
    const ctx = await resolveSupabaseSheetContext({ spreadsheetId: resolvedId }).catch(() => null);
    if (
      ctx &&
      ((ctx.sheetRole === "client" && ctx.clientMode === "supabase") ||
        ((ctx.sheetRole === "master" || ctx.sheetRole === "recon") && ctx.masterMode === "supabase"))
    ) {
      return;
    }
  } catch (_) {}
  await new Promise((resolve) => setTimeout(resolve, 500));
  try {
    await sheets.spreadsheets.values.get({ spreadsheetId: resolvedId, range: `${sheetName}!A1` });
  } catch (e) { }
  await new Promise((resolve) => setTimeout(resolve, 500));
}

export { extractSheetIdFromUrl, colLetterToNum, colIndexToLetter };

const _sheetGidCache = new Map();
const _sheetTitlesCache = new Map();
const SHEET_GID_CACHE_TTL = 15 * 60 * 1000; // 15 minutes

function cacheSheetProperties_(resolvedId, sheetsList) {
  const now = Date.now();
  const titles = new Set();
  for (const s of sheetsList || []) {
    if (s.properties?.title) {
      titles.add(s.properties.title);
      if (s.properties.sheetId !== undefined) {
        _sheetGidCache.set(`${resolvedId}::${s.properties.title}`, {
          gid: s.properties.sheetId,
          timestamp: now,
        });
      }
    }
  }
  if (titles.size > 0) {
    _sheetTitlesCache.set(resolvedId, {
      titles,
      timestamp: now,
    });
  }
  return titles;
}

export async function getSheetTitles(sheets, spreadsheetId) {
  const resolvedId = unwrapSheetId(spreadsheetId);
  const cached = _sheetTitlesCache.get(resolvedId);
  if (cached && Date.now() - cached.timestamp < SHEET_GID_CACHE_TTL) {
    return new Set(cached.titles);
  }

  const meta = await withRetry(() =>
    sheets.spreadsheets.get({ spreadsheetId: resolvedId, fields: "sheets.properties" })
  );
  const titles = cacheSheetProperties_(resolvedId, meta.data?.sheets || []);
  return new Set(titles);
}

export async function getSheetGid(sheets, spreadsheetId, sheetName) {
  const resolvedId = unwrapSheetId(spreadsheetId);
  const cacheKey = `${resolvedId}::${sheetName}`;
  const cached = _sheetGidCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < SHEET_GID_CACHE_TTL) {
    return cached.gid;
  }

  const meta = await withRetry(() =>
    sheets.spreadsheets.get({ spreadsheetId: resolvedId, fields: "sheets.properties" })
  );
  const sheet = meta.data.sheets?.find((s) => s.properties.title === sheetName);
  if (!sheet) throw new Error(`Sheet "${sheetName}" not found`);

  // Cache all sheet tabs and titles returned in this call for future lookups
  cacheSheetProperties_(resolvedId, meta.data.sheets || []);

  return sheet.properties.sheetId;
}

export async function getSheetId(sheets, spreadsheetId, tabName) {
  return getSheetGid(sheets, spreadsheetId, tabName);
}

export async function applySheetFontFormat(sheets, spreadsheetId, tabName, startRowIndex, endRowIndex, startColIndex = 0, endColIndex = 50, fontFamily = "Arial", fontSize = 9) {
  try {
    const gid = await getSheetGid(sheets, spreadsheetId, tabName);
    await withRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            repeatCell: {
              range: {
                sheetId: gid,
                startRowIndex,
                endRowIndex,
                startColumnIndex: startColIndex,
                endColumnIndex: endColIndex
              },
              cell: {
                userEnteredFormat: {
                  textFormat: {
                    fontFamily,
                    fontSize
                  }
                }
              },
              fields: "userEnteredFormat.textFormat.fontFamily,userEnteredFormat.textFormat.fontSize"
            }
          }
        ]
      }
    }));
    return { fontFamily, fontSize };
  } catch (err) {
    console.warn(`[applySheetFontFormat] Failed to apply font format on ${tabName}:`, err.message);
    return { fontFamily: "Arial", fontSize: 9 };
  }
}
