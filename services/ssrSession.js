import crypto from "crypto";
import { redisClient, ensureRedisConnected, withRedisTimeout } from "./redisClient.js";
import { memoryCache, decodeRedisPayload } from "./cacheService.js";
import { maskResponseSheetIdsForUser, unwrapSheetId } from "./sheetTokenService.js";
import { recordApi500Event } from "./apiErrorTelemetryService.js";
import { matchesClientName, redactPortalPayloadForUser, redactPortalPerformanceForUser, redactIntegrationsStatusForUser, hasActiveAccountingIntegration } from "../utils/helpers.js";
import { extractPortalMenuFlagsFromFeatureFlags } from "../utils/portalMenuFlags.js";
import { recordRevokedJtiLocal, isRevokedJtiLocal, getEffectiveUserRevokedAt, recordUserRevokedAt } from "./sessionRevocationStore.js";

const DEFAULT_AC_SHEET_ID = process.env.AUTOMATION_COMMANDER_SHEET_ID || "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
const ALL_CLIENTS_CACHE_KEY = `pulse:all_clients:${DEFAULT_AC_SHEET_ID}`;
const INTEGRATIONS_STATUS_CACHE_KEY = "pulse:integrations:status_all";

let _l1Clients = null;
let _l1Integrations = null;
let _l1CachedAt = 0;
const L1_TTL_MS = 60 * 1000; // 60 seconds in-memory cache

export function clearSsrClientsMemoryCache() {
  _l1Clients = null;
  _l1Integrations = null;
  _l1CachedAt = 0;
}

export function parseCookies(cookieHeader) {
  const out = Object.create(null);
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const rawKey = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    let key = rawKey;
    let val = rawVal;
    try {
      key = decodeURIComponent(rawKey);
      val = decodeURIComponent(rawVal);
    } catch {
      key = rawKey;
      val = rawVal;
    }
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    out[key] = val;
  }
  return out;
}

function verifyHs256Jwt(token, secret) {
  if (!token || !secret || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;

  let header = null;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!header || header.alg !== "HS256") return null;

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest("base64url");

  const sigBuf = Buffer.from(signatureB64);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  const payloadJson = Buffer.from(payloadB64, "base64url").toString("utf8");
  const decoded = JSON.parse(payloadJson);
  if (typeof decoded.exp !== "number" || Math.floor(Date.now() / 1000) >= decoded.exp) {
    return null;
  }
  return decoded;
}

const SESSION_MAX_AGE_SECS = 7 * 24 * 60 * 60;
const REDIS_USERS_KEY = "pma:users:list";

function getSsrJwtSecret() {
  return (
    process.env.PMA_JWT_SECRET?.trim() ||
    process.env.AUTH_SECRET?.trim() ||
    (process.env.NODE_ENV !== "production" ? globalThis.__PULSE_DEV_JWT_SECRET__ : null)
  );
}

function signHs256Jwt(payload, secret, expiresInSecs = SESSION_MAX_AGE_SECS, minIat = 0) {
  const nowSec = Math.max(Math.floor(Date.now() / 1000), Number(minIat) || 0);
  const fullPayload = { ...payload, iat: nowSec, exp: nowSec + expiresInSecs };
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(fullPayload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest("base64url");
  return `${headerB64}.${payloadB64}.${sig}`;
}

function isLocalHttpRes(res) {
  if (process.env.VERCEL) return false;
  const host = String(res?.req?.headers?.["x-forwarded-host"] || res?.req?.headers?.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const proto = String(res?.req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) && proto !== "https";
}

function setSsrSessionCookie(res, token, maxAge = SESSION_MAX_AGE_SECS) {
  if (!res || typeof res.setHeader !== "function") return;
  const isProd = process.env.NODE_ENV === "production";
  const useSecure = isProd && !isLocalHttpRes(res);
  const cookieStr = `pma_session=${encodeURIComponent(token)}; Max-Age=${maxAge}; Path=/; HttpOnly${useSecure ? "; Secure" : ""}; SameSite=Lax`;
  const existing = typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : null;
  const existingArr = Array.isArray(existing) ? existing : (existing ? [String(existing)] : []);
  const filtered = existingArr.filter((c) => !String(c).startsWith("pma_session="));
  filtered.push(cookieStr);
  res.setHeader("Set-Cookie", filtered.length === 1 ? filtered[0] : filtered);
}

function buildSsrSessionUser({ email, name, role, assignedClients, authProvider, isReadOnly }) {
  const effectiveRole = role || "ClientUser";
  const effectiveReadOnly = Boolean(
    isReadOnly || authProvider === "EmailOTP" || authProvider === "AppReview"
  );
  const normRole = String(effectiveRole).trim().toLowerCase();
  const isBlockedOtp = normRole === "admin" || normRole === "clientmanager" || normRole === "client manager";
  if (
    (authProvider === "EmailOTP" || authProvider === "AppReview" || effectiveReadOnly) &&
    isBlockedOtp
  ) {
    return null;
  }

  const isAdmin = effectiveRole === "Admin" && !effectiveReadOnly;
  const isSenior = effectiveRole === "Senior (Restricted)" || normRole.includes("senior");
  const isClientUser = effectiveRole === "ClientUser";

  const normalizedAssigned = (isAdmin && assignedClients === "*")
    ? "*"
    : (Array.isArray(assignedClients) ? assignedClients : []);

  return {
    email,
    name: name || String(email).split("@")[0],
    role: effectiveRole,
    assignedClients: normalizedAssigned,
    isAdmin,
    isSenior,
    isClientUser,
    isReadOnly: effectiveReadOnly,
    authProvider: authProvider || "OAuth"
  };
}

function areSsrAssignedClientsEqual(a, b) {
  if (a === "*" || b === "*") return a === b;
  const arrA = Array.isArray(a) ? [...a].map((x) => String(x || "").trim()).filter(Boolean).sort() : [];
  const arrB = Array.isArray(b) ? [...b].map((x) => String(x || "").trim()).filter(Boolean).sort() : [];
  if (arrA.length !== arrB.length) return false;
  return arrA.every((val, i) => val === arrB[i]);
}

async function loadLiveUserForSsr(email, { bypassCache = false } = {}) {
  const normEmail = String(email || "").toLowerCase().trim();
  if (!normEmail) return { found: false, user: null };

  // 1. Fast Redis check (pma:users:list is invalidated whenever users are created/updated/deleted)
  if (!bypassCache) {
    try {
      await ensureRedisConnected(1000);
      if (redisClient?.isOpen) {
        const rawUsers = await Promise.race([
          redisClient.get(REDIS_USERS_KEY),
          new Promise((resolve) => setTimeout(() => resolve(null), 1500))
        ]);
        if (rawUsers) {
          const parsed = JSON.parse(rawUsers);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return { found: true, user: parsed.find((u) => u.email === normEmail) || null };
          }
        }
      }
    } catch { }
  }

  // 2. Supabase fallback when Redis cache was busted or cold
  try {
    const { getSupabaseAdmin, isSupabaseControlPlaneActive } = await import("./supabaseClient.js");
    if (await isSupabaseControlPlaneActive()) {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { data: rows, error } = await Promise.race([
          sb.from("users").select("email, full_name, role, assigned_clients, status").eq("email", normEmail).limit(1),
          new Promise((resolve) => setTimeout(() => resolve({ data: null, error: new Error("timeout") }), 2500))
        ]);
        if (!error && Array.isArray(rows)) {
          if (rows.length > 0) {
            const r = rows[0];
            const role = r.role || "ClientUser";
            const assignedArr = Array.isArray(r.assigned_clients) ? r.assigned_clients : [];
            const assignedClients = (role === "Admin" && assignedArr.includes("*"))
              ? "*"
              : assignedArr.filter((c) => c && c !== "*");
            return {
              found: true,
              user: {
                email: String(r.email || "").toLowerCase().trim(),
                name: r.full_name || normEmail.split("@")[0],
                role,
                assignedClients,
                status: r.status === "Suspended" ? "Suspended" : "Active"
              }
            };
          }
          // Confirm table isn't empty before treating as missing user
          const { count } = await sb.from("users").select("email", { count: "exact", head: true });
          if (typeof count === "number" && count > 0) {
            return { found: true, user: null };
          }
        }
      }
    }
  } catch { }

  return { found: false, user: null };
}

/**
 * Lightweight SSR session reader for getServerSideProps.
 * Avoids importing googleapis / nodemailer / sheetsClient during Next.js page compilation.
 */
export function getSsrSessionUser(req) {
  if (req?.url && String(req.url).includes("auth_error=")) return null;
  if (!req?.headers?.cookie) return null;
  const secret = getSsrJwtSecret();
  if (!secret) return null;

  try {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.pma_session;
    if (!token) return null;

    const decoded = verifyHs256Jwt(token, secret);
    if (!decoded || !decoded.email) return null;
    if (decoded.tokenType && decoded.tokenType !== "session") return null;

    const userObj = buildSsrSessionUser({
      email: decoded.email,
      name: decoded.name,
      role: decoded.role,
      assignedClients: decoded.assignedClients,
      authProvider: decoded.authProvider,
      isReadOnly: decoded.isReadOnly
    });
    if (!userObj) return null;
    const rawTokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
    Object.defineProperties(userObj, {
      _jti: { value: decoded.jti || null, enumerable: false },
      _exp: { value: decoded.exp || null, enumerable: false },
      _iat: { value: decoded.iat || 0, enumerable: false },
      _rawTokenHash: { value: rawTokenHash, enumerable: false },
    });
    return userObj;
  } catch {
    return null;
  }
}

/**
 * SSR session reader that overlays live user permissions (assignedClients, role, status)
 * from Redis / Supabase and refreshes the pma_session cookie if stale.
 */
export async function getSsrLiveSessionUser(req, res = null) {
  const sessionUser = getSsrSessionUser(req);
  if (!sessionUser) return null;

  if (sessionUser._jti && isRevokedJtiLocal(sessionUser._jti)) {
    if (res) setSsrSessionCookie(res, "", 0);
    return null;
  }

  let forceBypassUserCache = false;
  try {
    try {
      await ensureRedisConnected(1000);
      if (redisClient?.isOpen) {
        if (sessionUser._jti) {
          const revoked = await withRedisTimeout(
            () => redisClient.get(`pma:revoked_jti:${String(sessionUser._jti)}`),
            1000,
            "ssr_revoked_jti"
          );
          if (revoked) {
            recordRevokedJtiLocal(sessionUser._jti);
            if (res) setSsrSessionCookie(res, "", 0);
            return null;
          }
        } else if (sessionUser._rawTokenHash) {
          const revTok = await withRedisTimeout(
            () => redisClient.get(`pma:revoked_tok_hash:${sessionUser._rawTokenHash}`),
            1000,
            "ssr_revoked_tok_hash"
          );
          if (revTok) {
            if (res) setSsrSessionCookie(res, "", 0);
            return null;
          }
        }
      }
    } catch { }
    const normEmailForRev = String(sessionUser.email || "").toLowerCase().trim();
    const effectiveRevokedAt = await getEffectiveUserRevokedAt(normEmailForRev);
    if (effectiveRevokedAt > 0 && effectiveRevokedAt >= Number(sessionUser._iat || 0)) {
      forceBypassUserCache = true;
      if (sessionUser._jti) {
        recordRevokedJtiLocal(sessionUser._jti);
        if (redisClient?.isOpen) {
          const nowSec = Math.floor(Date.now() / 1000);
          const ttl = sessionUser._exp ? Math.max(60, Math.min(SESSION_MAX_AGE_SECS, Number(sessionUser._exp) - nowSec)) : SESSION_MAX_AGE_SECS;
          await redisClient.set(`pma:revoked_jti:${String(sessionUser._jti)}`, "1", { EX: ttl }).catch(() => { });
        }
      }
      if (res) setSsrSessionCookie(res, "", 0);
      return null;
    }
  } catch { }

  try {
    const lookup = await loadLiveUserForSsr(sessionUser.email, { bypassCache: forceBypassUserCache });
    if (!lookup.found) return null;

    const liveUser = lookup.user;
    if (!liveUser || liveUser.status === "Suspended") {
      if (sessionUser._jti && redisClient?.isOpen) {
        const nowSec = Math.floor(Date.now() / 1000);
        const ttl = sessionUser._exp ? Math.max(60, Math.min(SESSION_MAX_AGE_SECS, Number(sessionUser._exp) - nowSec)) : SESSION_MAX_AGE_SECS;
        await redisClient.set(`pma:revoked_jti:${String(sessionUser._jti)}`, "1", { EX: ttl }).catch(() => { });
      }
      if (res) setSsrSessionCookie(res, "", 0);
      return null;
    }

    const refreshed = buildSsrSessionUser({
      email: liveUser.email,
      name: liveUser.name || sessionUser.name,
      role: liveUser.role,
      assignedClients: liveUser.assignedClients,
      authProvider: sessionUser.authProvider,
      isReadOnly: sessionUser.isReadOnly
    });
    if (!refreshed) {
      if (sessionUser._jti && redisClient?.isOpen) {
        const nowSec = Math.floor(Date.now() / 1000);
        const ttl = sessionUser._exp ? Math.max(60, Math.min(SESSION_MAX_AGE_SECS, Number(sessionUser._exp) - nowSec)) : SESSION_MAX_AGE_SECS;
        await redisClient.set(`pma:revoked_jti:${String(sessionUser._jti)}`, "1", { EX: ttl }).catch(() => { });
      }
      if (res) setSsrSessionCookie(res, "", 0);
      return null;
    }

    const changed =
      refreshed.name !== sessionUser.name ||
      refreshed.role !== sessionUser.role ||
      !areSsrAssignedClientsEqual(refreshed.assignedClients, sessionUser.assignedClients);

    const ROLE_PRIVILEGE_RANK = {
      Admin: 4,
      ClientManager: 3,
      ClientUser: 2,
      "Senior (Restricted)": 1,
    };
    const oldRank = ROLE_PRIVILEGE_RANK[sessionUser.role] || 0;
    const newRank = ROLE_PRIVILEGE_RANK[refreshed.role] || 0;
    const roleDowngradedOrChanged =
      sessionUser.role !== refreshed.role &&
      (newRank === 0 || oldRank === 0 || newRank <= oldRank);

    const refreshedClientsSet = Array.isArray(refreshed.assignedClients)
      ? new Set(refreshed.assignedClients.map((x) => String(x || "").trim().toLowerCase()))
      : null;
    const privilegesDowngraded =
      (sessionUser.isAdmin && !refreshed.isAdmin) ||
      (!sessionUser.isSenior && refreshed.isSenior) ||
      (!sessionUser.isReadOnly && refreshed.isReadOnly) ||
      roleDowngradedOrChanged ||
      (refreshedClientsSet !== null &&
        (sessionUser.assignedClients === "*" ||
          (Array.isArray(sessionUser.assignedClients) &&
            sessionUser.assignedClients.some((c) => !refreshedClientsSet.has(String(c || "").trim().toLowerCase())))));

    if (changed && privilegesDowngraded) {
      await recordUserRevokedAt(liveUser.email, Math.floor(Date.now() / 1000)).catch(() => { });
      if (sessionUser._jti) {
        recordRevokedJtiLocal(sessionUser._jti);
        if (redisClient?.isOpen) {
          const nowSec = Math.floor(Date.now() / 1000);
          const ttl = sessionUser._exp ? Math.max(60, Math.min(SESSION_MAX_AGE_SECS, Number(sessionUser._exp) - nowSec)) : SESSION_MAX_AGE_SECS;
          await redisClient.set(`pma:revoked_jti:${String(sessionUser._jti)}`, "1", { EX: ttl }).catch(() => { });
        }
      }
      if (res) setSsrSessionCookie(res, "", 0);
      if (req) req._liveSessionUser = null;
      return null;
    }

    if ((changed || !sessionUser._jti) && res && typeof res.setHeader === "function") {
      const secret = getSsrJwtSecret();
      if (secret) {
        const refreshedToken = signHs256Jwt({
          jti: crypto.randomUUID(),
          tokenType: "session",
          email: refreshed.email,
          name: refreshed.name,
          role: refreshed.role,
          assignedClients: refreshed.assignedClients,
          authProvider: refreshed.authProvider,
          isReadOnly: refreshed.isReadOnly
        }, secret, SESSION_MAX_AGE_SECS, Number(sessionUser._iat || 0));
        setSsrSessionCookie(res, refreshedToken, SESSION_MAX_AGE_SECS);
      }
    }

    if (req) req._liveSessionUser = refreshed;
    return refreshed;
  } catch {
    return null;
  }
}

export function canSsrUserAccessPma(user) {
  if (!user) return false;
  if (user.isReadOnly || user.authProvider === "EmailOTP" || user.authProvider === "AppReview") return false;
  if (user.isAdmin || user.role === "Admin") return true;
  if (user.role === "ClientManager") return true;
  return false;
}

function isClientAllowedForUser(user, clientName) {
  if (!user || !clientName) return false;
  if (user.isAdmin || user.role === "Admin") return true;
  if (!Array.isArray(user.assignedClients)) return false;
  const target = String(clientName).trim().toLowerCase();
  return user.assignedClients.some(c => String(c || "").trim().toLowerCase() === target);
}

async function loadClientsArrayFromSupabaseFallback_() {
  try {
    const { getSupabaseAdmin, isSupabaseControlPlaneActive } = await import("./supabaseClient.js");
    if (!(await isSupabaseControlPlaneActive())) return null;
    const sb = getSupabaseAdmin();
    if (!sb) return null;
    const loadPagedTable_ = async (tableName, selectCols, orderCol) => {
      const PAGE_SIZE = 1000;
      const MAX_PAGES = 5;
      const out = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE;
        let q = sb.from(tableName).select(selectCols);
        if (orderCol) q = q.order(orderCol, { ascending: true });
        const { data, error } = await q.range(from, from + PAGE_SIZE - 1);
        if (error) return { data: null, error };
        if (Array.isArray(data) && data.length > 0) out.push(...data);
        if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
      }
      return { data: out, error: null };
    };
    const [
      { resolveDirectCostsSettings, isWave10DirectCostsV2Active },
      { data: sbClients, error: sbClientsErr },
      initialKiRes,
    ] = await Promise.all([
      import("./calcEngine/wave10DirectCostsVersion.js"),
      loadPagedTable_("clients", "*", "client_name"),
      loadPagedTable_(
        "tenant_key_info",
        "client_name, normalized_key, revenue_or_income_mode, direct_costs_mode, accounting_tool, crm_tool, crm_drives, invoice_method, uneven_split, use_direct_contractor_costs, use_direct_passthrough_costs, job_costing_pct, portal_feature_flags, key_info_extra",
        "normalized_key"
      ),
    ]);
    let { data: kiRows, error: kiErr } = initialKiRes;
    if (kiErr && /use_direct_contractor_costs|use_direct_passthrough_costs|job_costing_pct|key_info_extra|42703|does not exist/i.test(String(kiErr.message || kiErr.code || ""))) {
      const legacyKiRes = await loadPagedTable_(
        "tenant_key_info",
        "client_name, normalized_key, revenue_or_income_mode, direct_costs_mode, accounting_tool, crm_tool, crm_drives, invoice_method, uneven_split, portal_feature_flags",
        "normalized_key"
      );
      kiRows = legacyKiRes.data;
      kiErr = legacyKiRes.error;
    }
    if (sbClientsErr || kiErr || !Array.isArray(sbClients) || sbClients.length === 0) return null;
    const kiByNorm = new Map();
    const kiByName = new Map();
    for (const k of kiRows || []) {
      if (k.normalized_key) kiByNorm.set(String(k.normalized_key).trim().toLowerCase(), k);
      if (k.client_name) kiByName.set(String(k.client_name).trim().toLowerCase(), k);
    }
    const clientsArray = [];
    for (const c of sbClients) {
      const eff = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
      if (["inactive", "archived", "suspended"].includes(eff)) continue;
      const clientName = String(c.client_name || "").trim();
      const normKey = String(c.normalized_key || clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_")).trim();
      const ki = kiByNorm.get(normKey.toLowerCase()) || kiByName.get(clientName.toLowerCase()) || null;
      const clientSheetId =
        String(c.client_sheet_id || "").trim() ||
        (normKey ? `sb-client-${normKey}` : "");
      const masterSheetId =
        String(c.master_sheet_id || "").trim() ||
        (normKey ? `sb-master-${normKey}` : "");
      if (!clientName) continue;
      const reconSheetUrl =
        c.recon_sheet_id && !String(c.recon_sheet_id).startsWith("sb-")
          ? `https://docs.google.com/spreadsheets/d/${c.recon_sheet_id}`
          : "";
      const reconSheetId =
        String(c.recon_sheet_id || "").trim() ||
        (normKey ? `sb-recon-${normKey}` : "");
      const accountingTool = ki?.accounting_tool || c.metadata?.accountingTool || "None";
      const crmTool = ki?.crm_tool || c.metadata?.crmTool || "None";
      const crmDrives = ki?.crm_drives || c.metadata?.crmDrives || "NA";
      const revFocus = String(ki?.revenue_or_income_mode || c.metadata?.revenueFocus || "Revenue").trim();
      const rawDcMode = String(ki?.direct_costs_mode || c.metadata?.directCostsMode || "Contractors").trim();
      const directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
      const dcSettings = resolveDirectCostsSettings(
        ki || { revenue_or_income_mode: revFocus, direct_costs_mode: rawDcMode }
      );
      const isDualDirectCostsV2 = isWave10DirectCostsV2Active(ki || null);
      const selfServeEdition = c.metadata?.selfServeEdition === true;
      const menuFlags = extractPortalMenuFlagsFromFeatureFlags(ki?.portal_feature_flags, { selfServeEdition });
      clientsArray.push({
        clientId: c.id,
        clientName,
        clientSheetId,
        masterSheetId,
        scriptId: String(c.client_script_id || "").trim(),
        webAppUrl: String(c.metadata?.webAppUrl || "").trim(),
        hasWebAppUrl: true,
        splitEnabled: (() => {
          const d16Val = ki?.uneven_split !== undefined && ki?.uneven_split !== null ? String(ki.uneven_split).trim() : "";
          return d16Val
            ? d16Val.toLowerCase() === "yes"
            : Boolean(c.metadata?.splitEnabled || String(ki?.invoice_method || "").toLowerCase().includes("split"));
        })(),
        reconSheetUrl,
        reconSheetId,
        accountingTool,
        crmTool,
        crmDrives,
        directCostsMode,
        useDirectContractorCosts: dcSettings.useDirectContractorCosts,
        useDirectPassthroughCosts: dcSettings.useDirectPassthroughCosts,
        jobCostingPct: dcSettings.jobCostingPct,
        isDualDirectCostsV2,
        wave10DirectCostsActive: isDualDirectCostsV2,
        hasAccountingIntegration: hasActiveAccountingIntegration(accountingTool),
        clientMode: "supabase",
        masterMode: "supabase",
        setupMode: Boolean(c.metadata?.setupMode),
        pulseLive: !c.metadata?.setupMode || Boolean(c.metadata?.pulseLive),
        selfServeEdition,
        hasCash: menuFlags.hasCash,
        hasBudget: menuFlags.hasBudget,
        hasTaxes: menuFlags.hasTaxes,
        hasLeadSourceAnalysis: menuFlags.hasLeadSourceAnalysis,
      });
    }
    return { clientsArray };
  } catch {
    return null;
  }
}

/**
 * Fast SSR preloader for PMA client list + integration statuses from L1 memory or Redis (<350ms cap).
 */
export async function getSsrInitialPmaData(sessionUser) {
  if (!sessionUser) {
    return {
      initialClients: [],
      initialIntegrations: null,
      initialExecutionControls: null,
      initialAlertSummary: null,
    };
  }

  const now = Date.now();
  let rawClients = _l1Clients;
  let rawIntegrations = _l1Integrations;

  if (!rawClients || (now - _l1CachedAt > L1_TTL_MS)) {
    await ensureRedisConnected(500);
    if (redisClient?.isOpen) {
      try {
        const res = await Promise.race([
          redisClient.mGet([ALL_CLIENTS_CACHE_KEY, INTEGRATIONS_STATUS_CACHE_KEY]),
          new Promise((resolve) => setTimeout(() => resolve(null), 800))
        ]);
        if (Array.isArray(res)) {
          if (res[0]) {
            try { rawClients = JSON.parse(res[0]); } catch { }
          }
          if (res[1]) {
            try { rawIntegrations = JSON.parse(res[1]); _l1Integrations = rawIntegrations; } catch { }
          }
          if (rawClients && Array.isArray(rawClients.clientsArray) && rawClients.clientsArray.length > 0) {
            try {
              const normalizeClientKey = (str) => String(str || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
              const setupKeys = rawClients.clientsArray.map(c => `pulse:setup:${normalizeClientKey(c.clientName)}`);
              const setupRawList = await Promise.race([
                redisClient.mGet(setupKeys),
                new Promise((resolve) => setTimeout(() => resolve(null), 400))
              ]);
              if (Array.isArray(setupRawList)) {
                rawClients = {
                  ...rawClients,
                  clientsArray: rawClients.clientsArray.map((c, idx) => {
                    const copy = { ...c };
                    const sRaw = setupRawList[idx];
                    if (sRaw) {
                      try {
                        const cfg = JSON.parse(sRaw);
                        if (cfg.revenueFocus !== undefined || cfg.directCostsMode !== undefined) {
                          const revFocus = String(cfg.revenueFocus ?? copy.revenueFocus ?? "Revenue").trim();
                          const rawDcMode = String(cfg.directCostsMode ?? copy.directCostsMode ?? "Contractors").trim();
                          copy.directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
                        }
                        if (cfg.accountingTool) copy.accountingTool = cfg.accountingTool;
                        if (cfg.crmTool) copy.crmTool = cfg.crmTool;
                        if (cfg.crmDrives) copy.crmDrives = cfg.crmDrives;
                        if (cfg.setupMode !== undefined) copy.setupMode = Boolean(cfg.setupMode);
                        if (cfg.pulseLive !== undefined || cfg.setupMode !== undefined) {
                          copy.pulseLive = Boolean(cfg.pulseLive) || !copy.setupMode;
                        }
                      } catch { }
                    }
                    return copy;
                  }),
                };
              }
            } catch { }
            _l1Clients = rawClients;
          }
          if (rawClients || rawIntegrations) _l1CachedAt = now;
        }
      } catch (ssrRedisErr) {
        console.warn("[SSR] PMA Redis preload failed:", ssrRedisErr?.message || ssrRedisErr);
        recordApi500Event({
          status: 500,
          method: "SSR",
          route: "/pma",
          action: "getSsrInitialPmaData",
          error: ssrRedisErr?.message || String(ssrRedisErr),
          role: sessionUser?.role || "SSR",
        }).catch(() => {});
      }
    }
    if (!rawClients || !Array.isArray(rawClients.clientsArray) || rawClients.clientsArray.length === 0 || rawClients.clientsArray.some((c) => !c?.clientId || typeof c?.hasCash !== "boolean")) {
      const sbFallback = await Promise.race([
        loadClientsArrayFromSupabaseFallback_(),
        new Promise((resolve) => setTimeout(() => resolve(null), 900)),
      ]);
      if (sbFallback && Array.isArray(sbFallback.clientsArray) && sbFallback.clientsArray.length > 0) {
        rawClients = sbFallback;
        _l1Clients = sbFallback;
        _l1CachedAt = now;
      }
    }
  }

  const intMap = {};
  let scopedIntClients = [];
  if (rawIntegrations && Array.isArray(rawIntegrations.allClients)) {
    scopedIntClients = rawIntegrations.allClients.filter(c => isClientAllowedForUser(sessionUser, c.clientName));
    for (const ic of scopedIntClients) {
      if (ic.clientName) intMap[ic.clientName.toLowerCase()] = ic;
    }
  }

  let scopedClients = [];
  if (rawClients && Array.isArray(rawClients.clientsArray)) {
    scopedClients = rawClients.clientsArray
      .filter(c => isClientAllowedForUser(sessionUser, c.clientName))
      .map(c => {
        const ic = intMap[String(c.clientName || "").toLowerCase()];
        const accTool = c.accountingTool || ic?.accountingTool || "None";
        const crmTool = c.crmTool || ic?.crmTool || "None";
        const crmDrives = c.crmDrives || ic?.crmDrives || "NA";
        const hasAccountingIntegration = c.hasAccountingIntegration ?? hasActiveAccountingIntegration(accTool);
        const nextSetupMode = Boolean(c.setupMode ?? (ic?.setupMode || ic?.isSetupMode));
        const nextPulseLive = !nextSetupMode || Boolean(c.pulseLive ?? ic?.pulseLive);
        const item = {
          ...c,
          accountingTool: accTool,
          crmTool,
          crmDrives,
          hasAccountingIntegration,
          setupMode: nextSetupMode,
          pulseLive: nextPulseLive
        };
        if (!sessionUser.isAdmin || sessionUser.isReadOnly) {
          delete item.scriptId;
          delete item.webAppUrl;
          delete item.reconSheetUrl;
          delete item.reconSheetId;
          delete item.clientMode;
          delete item.masterMode;
        }
        return item;
      })
      .sort((a, b) => String(a.clientName || "").localeCompare(String(b.clientName || "")));
  }

  const redactedIntegrations = rawIntegrations
    ? redactIntegrationsStatusForUser(
      { allClients: scopedIntClients, sharedXero: rawIntegrations.sharedXero || null },
      sessionUser,
      {
        allowPmaDetails: Boolean(sessionUser.isAdmin || sessionUser.role === "ClientManager"),
        matchesClientFn: matchesClientName,
      }
    )
    : null;

  const initialIntegrations = redactedIntegrations
    ? {
      allClients: redactedIntegrations.allClients || [],
      sharedXero: redactedIntegrations.sharedXero || null,
    }
    : null;

  const initialExecutionControls =
    sessionUser.isAdmin && !sessionUser.isReadOnly
      ? await Promise.race([
          import("./globalExecutionControlsService.js")
            .then((m) => m.getGlobalExecutionControls())
            .catch(() => null),
          new Promise((resolve) => setTimeout(() => resolve(null), 600)),
        ])
      : null;

  const initialAlertSummary = await Promise.race([
    import("./precomputedAlertsBootstrapService.js")
      .then(async (m) => {
        const payload = await m.buildScopedPrecomputedAlertsPayload({
          sessionUser,
          automationCommanderSheetId: DEFAULT_AC_SHEET_ID,
          bustCache: false,
          persistSession: false,
          hydrateAlerts: false,
          allowSupabaseFallbacks: false,
          preloadedClients: scopedClients,
        });
        if (!payload?.available) return null;
        return {
          available: true,
          totalAlerts: payload.totalAlerts || 0,
          noActionCount: payload.noActionCount || 0,
          proactiveAlerts: payload.proactiveAlerts || [],
          clientsWithFlags: payload.clientsWithFlags || [],
          computedAt: payload.computedAt || null,
          computedMinutesAgo: payload.computedMinutesAgo ?? 0,
          isStale: Boolean(payload.isStale),
        };
      })
      .catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 450)),
  ]);

  return maskResponseSheetIdsForUser(
    {
      initialClients: scopedClients,
      initialIntegrations,
      initialExecutionControls: initialExecutionControls || null,
      initialAlertSummary: initialAlertSummary || null,
    },
    sessionUser
  );
}

/**
 * Fast SSR preloader for the Pulse Portal (/pulse) home page.
 * Resolves authorized clients, active selectedClient (from ?client= or pulse_portal_client cookie),
 * and warm L1/Redis payload + performanceData in a single sub-50ms pass so the Pulse Home Page
 * renders on the very first paint without a client-side waterfall.
 */
export async function getSsrInitialPortalData(req, sessionUser, query = {}) {
  if (!sessionUser) {
    return {
      initialClients: null,
      initialSelectedClient: null,
      initialPayload: null,
      initialPerformanceData: null,
      selectedSetupConfig: null,
    };
  }

  try {
    const cookies = parseCookies(req?.headers?.cookie || "");
    const savedClientCookie = cookies.pulse_portal_client ? String(cookies.pulse_portal_client).trim() : "";
    const queryClient = typeof query?.client === "string" ? query.client.trim() : "";
    const isChooseRequested = query?.choose === "true";

    const portalCacheKey = `pulse:portal:allClients:${DEFAULT_AC_SHEET_ID}`;
    let rawPortalClients = memoryCache.get(portalCacheKey);

    if (!rawPortalClients && _l1Clients && Array.isArray(_l1Clients.clientsArray)) {
      rawPortalClients = _l1Clients.clientsArray;
    }

    const hasValidPortalShape = (list) =>
      Array.isArray(list) &&
      list.length > 0 &&
      list.every((c) => Boolean(c?.clientId) && (typeof c?._metaSelfServe === "boolean" || typeof c?.selfServeEdition === "boolean") && typeof c?.hasCash === "boolean");

    if (!hasValidPortalShape(rawPortalClients)) {
      rawPortalClients = null;
    }

    if (!rawPortalClients) {
      await ensureRedisConnected(500);
    }

    if (!rawPortalClients && redisClient?.isOpen) {
      const rawRes = await Promise.race([
        redisClient.mGet([portalCacheKey, ALL_CLIENTS_CACHE_KEY]),
        new Promise((resolve) => setTimeout(() => resolve(null), 600)),
      ]);
      if (Array.isArray(rawRes)) {
        if (rawRes[0]) {
          try {
            const parsedPortal = JSON.parse(rawRes[0]);
            if (hasValidPortalShape(parsedPortal)) {
              rawPortalClients = parsedPortal;
              memoryCache.set(portalCacheKey, rawPortalClients, 300);
            }
          } catch { }
        } else if (rawRes[1]) {
          try {
            const parsedAll = JSON.parse(rawRes[1]);
            if (hasValidPortalShape(parsedAll?.clientsArray)) {
              rawPortalClients = parsedAll.clientsArray;
              memoryCache.set(portalCacheKey, rawPortalClients, 300);
            }
          } catch { }
        }
      }
    }

    if (!hasValidPortalShape(rawPortalClients)) {
      const sbFallback = await Promise.race([
        loadClientsArrayFromSupabaseFallback_(),
        new Promise((resolve) => setTimeout(() => resolve(null), 900)),
      ]);
      if (sbFallback && Array.isArray(sbFallback.clientsArray) && sbFallback.clientsArray.length > 0) {
        rawPortalClients = sbFallback.clientsArray;
        memoryCache.set(portalCacheKey, rawPortalClients, 300);
        _l1Clients = sbFallback;
        _l1CachedAt = Date.now();
      }
    }

    if (!Array.isArray(rawPortalClients) || rawPortalClients.length === 0) {
      return {
        initialClients: null,
        initialSelectedClient: null,
        initialPayload: null,
        initialPerformanceData: null,
        selectedSetupConfig: null,
      };
    }

    const authorizedClients = rawPortalClients
      .filter((c) => isClientAllowedForUser(sessionUser, c.clientName))
      .sort((a, b) => String(a.clientName || "").localeCompare(String(b.clientName || "")));

    const staffCanAccessPma = canSsrUserAccessPma(sessionUser);
    const isPulseOnly = Boolean(
      (sessionUser.role === "ClientUser" ||
        sessionUser.role === "Senior (Restricted)" ||
        sessionUser.isSenior ||
        sessionUser.isReadOnly) &&
      !sessionUser.isAdmin
    );

    const isSeniorCaller = Boolean(
      sessionUser.isSenior ||
        sessionUser.role === "Senior (Restricted)" ||
        String(sessionUser.role || "").toLowerCase().includes("senior")
    );
    const selfServeMembershipByClientId = new Map();
    if (
      !staffCanAccessPma &&
      !isSeniorCaller &&
      !sessionUser.isReadOnly &&
      authorizedClients.some((c) => c.selfServeEdition === true || c._metaSelfServe === true)
    ) {
      try {
        const { listUserWorkspaceMemberships } = await import("./workspaceMembershipService.js");
        const memberships = await listUserWorkspaceMemberships(sessionUser.email);
        for (const m of memberships || []) {
          if (m?.client_id && (m.membership_role === "owner" || m.membership_role === "collaborator")) {
            selfServeMembershipByClientId.set(String(m.client_id), m.membership_role);
          }
        }
      } catch { }
    }

    const cleanClients = authorizedClients.map((c) => {
      const rawSetupMode = Boolean(c.setupMode);
      const pulseLive = !rawSetupMode || Boolean(c.pulseLive);
      const setupMode = staffCanAccessPma ? rawSetupMode : (rawSetupMode && !pulseLive);
      const selfServeEdition = Boolean(c.selfServeEdition === true || c._metaSelfServe === true);
      const canSelfManageAccounting = Boolean(
        !sessionUser.isReadOnly &&
          !isSeniorCaller &&
          (staffCanAccessPma ||
            (selfServeEdition && selfServeMembershipByClientId.has(String(c.clientId || ""))))
      );
      const ssFields = selfServeEdition ? { selfServeEdition: true, canSelfManageAccounting } : {};
      const menuFlagFields = {
        ...(typeof c.hasCash === "boolean" ? { hasCash: c.hasCash } : {}),
        ...(typeof c.hasBudget === "boolean" ? { hasBudget: c.hasBudget } : {}),
        ...(typeof c.hasTaxes === "boolean" ? { hasTaxes: c.hasTaxes } : {}),
        ...(typeof c.hasLeadSourceAnalysis === "boolean" ? { hasLeadSourceAnalysis: c.hasLeadSourceAnalysis } : {}),
      };
      return isPulseOnly
        ? { clientId: c.clientId, clientName: c.clientName, clientSheetId: c.clientSheetId, setupMode, pulseLive, ...ssFields, ...menuFlagFields }
        : {
          clientId: c.clientId,
          clientName: c.clientName,
          clientSheetId: c.clientSheetId,
          masterSheetId: c.masterSheetId,
          setupMode,
          pulseLive,
          ...ssFields,
          ...menuFlagFields,
        };
    });

    let selectedRaw = null;
    if (cleanClients.length === 1) {
      selectedRaw = cleanClients[0];
    } else if (cleanClients.length > 1 && !isChooseRequested) {
      if (queryClient) {
        selectedRaw = cleanClients.find((c) => c.clientName.toLowerCase() === queryClient.toLowerCase()) || null;
      }
      if (!selectedRaw && savedClientCookie) {
        selectedRaw = cleanClients.find((c) => c.clientName.toLowerCase() === savedClientCookie.toLowerCase()) || null;
      }
      if (!selectedRaw && !isPulseOnly) {
        selectedRaw =
          cleanClients.find((c) => c.clientName.toUpperCase() === "APPTEST") || cleanClients[0] || null;
      }
    }

    let initialPayload = null;
    let initialPerformanceData = null;
    let selectedSetupConfig = null;

    if (selectedRaw?.clientSheetId) {
      const rawSheetId = unwrapSheetId(selectedRaw.clientSheetId);
      const payloadKey = `pulse:portal:payload:${rawSheetId}`;
      const perfKey = `pulse:portal:performance:${rawSheetId}`;
      const setupKey = `pulse:setup:${String(selectedRaw.clientName || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`;

      initialPayload = memoryCache.get(payloadKey) || null;
      if (
        initialPayload &&
        ((initialPayload.hasLeadSourceAnalysis === undefined &&
          initialPayload.clientInfo?.hasLeadSourceAnalysis === undefined) ||
          (initialPayload.hasNBToFindMenu === undefined &&
            initialPayload.clientInfo?.hasNBToFindMenu === undefined))
      ) {
        initialPayload = null;
      }
      initialPerformanceData = memoryCache.get(perfKey) || null;

      await ensureRedisConnected(400);
      if (redisClient?.isOpen) {
        try {
          const keysToFetch = [
            !initialPayload ? payloadKey : null,
            !initialPerformanceData ? perfKey : null,
            setupKey,
          ].filter(Boolean);
          const vals = await Promise.race([
            redisClient.mGet(keysToFetch),
            new Promise((resolve) => setTimeout(() => resolve(null), 600)),
          ]);
          if (Array.isArray(vals)) {
            let idx = 0;
            if (!initialPayload) {
              const rawP = vals[idx++];
              if (rawP) {
                try {
                  const parsedP = await decodeRedisPayload(rawP);
                  if (
                    parsedP &&
                    (parsedP.hasLeadSourceAnalysis !== undefined || parsedP.clientInfo?.hasLeadSourceAnalysis !== undefined) &&
                    (parsedP.hasNBToFindMenu !== undefined || parsedP.clientInfo?.hasNBToFindMenu !== undefined)
                  ) {
                    initialPayload = parsedP;
                    memoryCache.set(payloadKey, initialPayload, 60);
                  }
                } catch { }
              }
            }
            if (!initialPerformanceData) {
              const rawPerf = vals[idx++];
              if (rawPerf) {
                try {
                  initialPerformanceData = await decodeRedisPayload(rawPerf);
                  memoryCache.set(perfKey, initialPerformanceData, 60);
                } catch { }
              }
            }
            const rawSetup = vals[idx];
            if (rawSetup) {
              try {
                selectedSetupConfig = await decodeRedisPayload(rawSetup);
                const rawSetupMode = selectedSetupConfig?.setupMode === true;
                const nextPulseLive = !rawSetupMode || Boolean(selectedSetupConfig?.pulseLive);
                selectedRaw.pulseLive = nextPulseLive;
                selectedRaw.setupMode = staffCanAccessPma ? rawSetupMode : (rawSetupMode && !nextPulseLive);
              } catch { }
            }
          } else if (isPulseOnly) {
            try {
              const { assertClientPortalLive } = await import("./setupService.js");
              const gateCheck = await assertClientPortalLive(sessionUser, selectedRaw.clientName);
              if (gateCheck && !gateCheck.allowed) {
                selectedRaw.setupMode = true;
                selectedRaw.pulseLive = false;
              }
            } catch {
              selectedRaw.setupMode = true;
              selectedRaw.pulseLive = false;
            }
          }
        } catch { }
      }
    }

    const masked = maskResponseSheetIdsForUser(
      {
        initialClients: cleanClients,
        initialSelectedClient: selectedRaw,
      },
      sessionUser
    );

    const isSelectedHoldingGated = Boolean(isPulseOnly && selectedRaw?.setupMode && !selectedRaw?.pulseLive);
    const allowPreview = staffCanAccessPma && query?.preview === "setup";
    const safePayload =
      isSelectedHoldingGated || allowPreview || !initialPayload
        ? null
        : redactPortalPayloadForUser(initialPayload, sessionUser);
    const safePerfData =
      isSelectedHoldingGated || allowPreview || !initialPerformanceData
        ? null
        : redactPortalPerformanceForUser(initialPerformanceData, sessionUser);
    const safeSelectedSetupConfig =
      !staffCanAccessPma && selectedSetupConfig?.pulseLive === true
        ? { ...selectedSetupConfig, setupMode: false }
        : selectedSetupConfig;

    return {
      initialClients: masked.initialClients || null,
      initialSelectedClient: masked.initialSelectedClient || null,
      initialPayload: safePayload,
      initialPerformanceData: safePerfData,
      selectedSetupConfig: maskResponseSheetIdsForUser(safeSelectedSetupConfig, sessionUser),
    };
  } catch (ssrErr) {
    console.warn("[SSR] Portal initial data preload failed:", ssrErr?.message || ssrErr);
    recordApi500Event({
      status: 500,
      method: "SSR",
      route: "/pulse",
      action: "getSsrInitialPortalData",
      error: ssrErr?.message || String(ssrErr),
      role: sessionUser?.role || "SSR",
    }).catch(() => {});
    return {
      initialClients: null,
      initialSelectedClient: null,
      initialPayload: null,
      initialPerformanceData: null,
      selectedSetupConfig: null,
    };
  }
}
