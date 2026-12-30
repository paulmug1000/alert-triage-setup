import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { parseFormattedNumericInput } from "../utils/helpers.js";
import { redisClient, withRedisTimeout } from "./redisClient.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { recordUserRevokedAt } from "./sessionRevocationStore.js";
import {
  wrapSheetId,
  unwrapSheetId,
  unwrapRequestSheetIds,
  maskResponseSheetIdsForUser,
  installSheetIdBoundary,
  isSysAdminUser,
  isUuidString,
  UUID_REGEX,
} from "./sheetTokenService.js";

export {
  wrapSheetId,
  unwrapSheetId,
  unwrapRequestSheetIds,
  maskResponseSheetIdsForUser,
  installSheetIdBoundary,
  isSysAdminUser,
  isUuidString,
  UUID_REGEX,
};

export const USERS_TAB = "Users";
export const DEFAULT_AC_SHEET_ID = "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
const REDIS_USERS_KEY = "pma:users:list";
const REDIS_USERS_TTL_SECS = 300; // 5 minutes cache
export const USER_REVOKED_AT_PREFIX = "pma:user_revoked_at:";

export function getCanonicalAcSheetId() {
  return process.env.AUTOMATION_COMMANDER_SHEET_ID || DEFAULT_AC_SHEET_ID;
}

let _usersMemoryCache = null;
let _usersCachedAt = 0;
let _inFlightGetAllUsers = null;

/**
 * Get all users from Supabase public.users (cached in Redis for 5 minutes and in-memory for 15 seconds)
 */
export async function getAllUsers(sheets, _ignoredAcId = DEFAULT_AC_SHEET_ID, bypassCache = false, options = {}) {
  const now = Date.now();

  if (!bypassCache && _usersMemoryCache && (now - _usersCachedAt < 15000)) {
    return _usersMemoryCache;
  }

  if (!bypassCache && _inFlightGetAllUsers) {
    return _inFlightGetAllUsers;
  }

  const runLoad = async () => {
    const loadNow = Date.now();
    // Try Redis cache
    if (!bypassCache && redisClient?.isOpen) {
      try {
        const cached = await withRedisTimeout(() => redisClient.get(REDIS_USERS_KEY), 2000, "users_get");
        if (cached) {
          const parsed = JSON.parse(cached);
          _usersMemoryCache = parsed;
          _usersCachedAt = loadNow;
          return parsed;
        }
      } catch (e) {
        console.warn("⚠️ Redis get users cache error:", e.message);
      }
    }

    if (await isSupabaseControlPlaneActive()) {
      try {
        const sb = getSupabaseAdmin();
        const { data: rows, error } = await sb
          .from("users")
          .select("*")
          .order("sheet_row_index", { ascending: true });
        if (error && options?.throwOnDirectoryError) {
          throw new Error(error.message || "User directory query failed.");
        }
        if (!error && Array.isArray(rows) && rows.length > 0) {
          const users = rows.map((r, idx) => {
            const email = String(r.email || "").toLowerCase().trim();
            const role = r.role || "ClientUser";
            const assignedArr = Array.isArray(r.assigned_clients) ? r.assigned_clients : [];
            const assignedClients = (role === "Admin" && assignedArr.includes("*"))
              ? "*"
              : assignedArr.filter(c => Boolean(c) && c !== "*");
            return {
              rowIndex: r.sheet_row_index || idx + 2,
              email,
              name: r.full_name || email.split("@")[0],
              role,
              isAdmin: role === "Admin",
              isSenior: role === "Senior (Restricted)",
              isClientUser: role === "ClientUser",
              assignedClients,
              status: r.status === "Suspended" ? "Suspended" : "Active",
              createdAt: r.created_at || "",
              lastLoginAt: r.last_login_at || "",
              dailyAlertsEmail: r.daily_alerts_email === "No" ? "No" : "Yes",
            };
          });
          _usersMemoryCache = users;
          _usersCachedAt = loadNow;
          try {
            if (redisClient?.isOpen) {
              await withRedisTimeout(() => redisClient.set(REDIS_USERS_KEY, JSON.stringify(users), { EX: REDIS_USERS_TTL_SECS }), 2000, "users_set");
            }
          } catch (_) { }
          return users;
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase getAllUsers error:", sbErr.message);
        if (options?.throwOnDirectoryError) throw sbErr;
      }
    }

    return [];
  };

  if (bypassCache) {
    return runLoad();
  }
  _inFlightGetAllUsers = runLoad();
  try {
    return await _inFlightGetAllUsers;
  } finally {
    _inFlightGetAllUsers = null;
  }
}

/**
 * Find user by email
 */
export async function getUserByEmail(email, sheets, _ignoredAcId = DEFAULT_AC_SHEET_ID, bypassCache = false, options = {}) {
  if (!email) return null;
  const normalizedEmail = String(email).toLowerCase().trim();
  const users = await getAllUsers(sheets, getCanonicalAcSheetId(), bypassCache, options);
  return users.find(u => u.email === normalizedEmail) || null;
}

/**
 * Update Last Login At timestamp for a user in the spreadsheet and bust Redis cache
 */
export async function updateUserLastLogin(email, sheets, _ignoredAcId = DEFAULT_AC_SHEET_ID) {
  try {
    const normalizedEmail = String(email || "").toLowerCase().trim();
    if (!normalizedEmail) return;
    const nowIso = new Date().toISOString();

    if (isSupabaseConfigured()) {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const { error: loginUpdErr } = await sb
            .from("users")
            .update({ last_login_at: nowIso })
            .eq("email", normalizedEmail);
          if (loginUpdErr) {
            console.warn("⚠️ Supabase updateUserLastLogin warning:", loginUpdErr.message);
          }
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase updateUserLastLogin warning:", sbErr.message);
      }
    }

    // Invalidate caches
    _usersMemoryCache = null;
    try {
      await redisClient.del(REDIS_USERS_KEY);
    } catch (e) { }
  } catch (e) {
    console.warn("⚠️ Failed to update user last login:", e.message);
  }
}

/**
 * Update Daily Alerts Email preference ("Yes" | "No") for a user in the spreadsheet and bust Redis cache
 */
export async function updateUserDailyAlertsEmail(email, dailyAlertsEmail, sheets, _ignoredAcId = DEFAULT_AC_SHEET_ID) {
  try {
    const acId = getCanonicalAcSheetId();
    const supaActive = await isSupabaseControlPlaneActive();
    const user = await getUserByEmail(email, sheets, acId, true);
    if (!user || (!supaActive && !user.rowIndex)) {
      throw new Error(`User not found: ${email}`);
    }

    const val = String(dailyAlertsEmail).trim().toLowerCase() === "no" ? "No" : "Yes";
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { error: digestUpdErr } = await sb
          .from("users")
          .update({ daily_alerts_email: val })
          .eq("email", String(email || "").toLowerCase().trim());
        if (digestUpdErr) {
          throw new Error(`Failed updating daily_alerts_email in Supabase: ${digestUpdErr.message}`);
        }
      }
    }

    _usersMemoryCache = null;

    // Invalidate Redis cache so subsequent reads see the updated preference
    try {
      await redisClient.del(REDIS_USERS_KEY);
    } catch (e) { }

    return { success: true, dailyAlertsEmail: val };
  } catch (e) {
    console.error("❌ Failed to update user daily alerts email:", e.message);
    throw e;
  }
}

/**
 * Match assigned client identifier against an actual client name.
 * Strictly requires an exact match (case-insensitive and trimmed of whitespace).
 * Wildcard "*" grants access to all clients.
 */
export function matchesClientName(assignedIdentifier, actualClientName) {
  if (!assignedIdentifier || !actualClientName) return false;
  const sa = String(assignedIdentifier).trim().toLowerCase();
  const sb = String(actualClientName).trim().toLowerCase();
  if (sa === "*") return true;
  if (sa === sb) return true;
  const advisorAliases = ["advisor", "advisor account", "advisor_account", "central advisor", "central advisor account"];
  if (advisorAliases.includes(sa) && advisorAliases.includes(sb)) return true;
  const na = normalizeClientKeyForLookup(sa);
  const nb = normalizeClientKeyForLookup(sb);
  return Boolean(na && nb && na === nb);
}

const clientSheetIdToNameCache = new Map();
const clientNameToMasterIdCache = new Map();
const clientNameToClientIdCache = new Map();
const clientIdToEntryCache = new Map();
const clientNameToEntryCache = new Map();
let _sheetMappingsCachedAt = 0;
let _inFlightSheetMappings = null;

export function clearUserPermissionsClientMappingCache() {
  _sheetMappingsCachedAt = 0;
  clientSheetIdToNameCache.clear();
  clientNameToMasterIdCache.clear();
  clientNameToClientIdCache.clear();
  clientIdToEntryCache.clear();
  clientNameToEntryCache.clear();
}

function normalizeClientKeyForLookup(str) {
  return String(str || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

async function refreshAutoUpdatesSheetMappings(sheets, { force = false } = {}) {
  const now = Date.now();
  if (!force && _sheetMappingsCachedAt && now - _sheetMappingsCachedAt < 30000 && clientSheetIdToNameCache.size > 0) {
    return;
  }
  if (_inFlightSheetMappings) {
    return _inFlightSheetMappings;
  }

  _inFlightSheetMappings = (async () => {
    if (await isSupabaseControlPlaneActive()) {
      try {
        const { getAllCachedSupabaseSheetContexts } = await import("./masterEngineService.js");
        const cachedContexts = await getAllCachedSupabaseSheetContexts().catch(() => []);
        if (Array.isArray(cachedContexts) && cachedContexts.length > 0) {
          for (const ctx of cachedContexts) {
            const clientUuid = String(ctx.clientId || "").trim().toLowerCase();
            const cName = String(ctx.clientName || "").trim();
            const normKey = String(ctx.normalizedKey || normalizeClientKeyForLookup(cName)).trim();
            const rId = String(ctx.reconSheetId || "").trim();
            const cId = String(ctx.clientSheetId || "").trim();
            const mId = String(ctx.masterSheetId || "").trim();
            const entry = {
              clientId: ctx.clientId || "",
              clientName: cName,
              normalizedKey: normKey,
              clientSheetId: cId,
              masterSheetId: mId,
              reconSheetId: rId,
            };
            if (clientUuid && cName) clientIdToEntryCache.set(clientUuid, entry);
            if (cName) {
              clientNameToEntryCache.set(cName.toLowerCase(), entry);
              if (normKey) clientNameToEntryCache.set(normKey.toLowerCase(), entry);
            }
            if (rId && cName) clientSheetIdToNameCache.set(rId, cName);
            if (cId && cName) {
              clientSheetIdToNameCache.set(cId, cName);
              clientNameToClientIdCache.set(cName.toLowerCase(), cId);
              clientNameToClientIdCache.set(normalizeClientKeyForLookup(cName), cId);
            }
            if (mId && cName) {
              clientSheetIdToNameCache.set(mId, cName);
              clientNameToMasterIdCache.set(cName.toLowerCase(), mId);
              clientNameToMasterIdCache.set(normalizeClientKeyForLookup(cName), mId);
            }
            if (cName && normKey) {
              if (ctx.clientMode === "supabase") {
                clientSheetIdToNameCache.set(`sb-client-${normKey}`, cName);
              }
              if (ctx.masterMode === "supabase") {
                clientSheetIdToNameCache.set(`sb-master-${normKey}`, cName);
                clientSheetIdToNameCache.set(`sb-recon-${normKey}`, cName);
              }
            }
          }
          _sheetMappingsCachedAt = Date.now();
          return;
        }
      } catch (_) { }

      try {
        const sb = getSupabaseAdmin();
        const { data: clients, error } = await sb
          .from("clients")
          .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id, recon_sheet_id, metadata");
        if (!error && Array.isArray(clients) && clients.length > 0) {
          for (const c of clients) {
            const clientUuid = String(c.id || "").trim().toLowerCase();
            const cName = String(c.client_name || "").trim();
            const normKey = String(c.normalized_key || normalizeClientKeyForLookup(cName)).trim();
            const rId = String(c.recon_sheet_id || "").trim() || (normKey ? `sb-recon-${normKey}` : "");
            const cId = String(c.client_sheet_id || "").trim() || (normKey ? `sb-client-${normKey}` : "");
            const mId = String(c.master_sheet_id || "").trim() || (normKey ? `sb-master-${normKey}` : "");
            const entry = {
              clientId: c.id || "",
              clientName: cName,
              normalizedKey: normKey,
              clientSheetId: cId,
              masterSheetId: mId,
              reconSheetId: rId,
            };
            if (clientUuid && cName) clientIdToEntryCache.set(clientUuid, entry);
            if (cName) {
              clientNameToEntryCache.set(cName.toLowerCase(), entry);
              if (normKey) clientNameToEntryCache.set(normKey.toLowerCase(), entry);
            }
            if (rId && cName) clientSheetIdToNameCache.set(rId, cName);
            if (cId && cName) {
              clientSheetIdToNameCache.set(cId, cName);
              clientNameToClientIdCache.set(cName.toLowerCase(), cId);
              clientNameToClientIdCache.set(normalizeClientKeyForLookup(cName), cId);
            }
            if (mId && cName) {
              clientSheetIdToNameCache.set(mId, cName);
              clientNameToMasterIdCache.set(cName.toLowerCase(), mId);
              clientNameToMasterIdCache.set(normalizeClientKeyForLookup(cName), mId);
            }
            if (cName && normKey) {
              clientSheetIdToNameCache.set(`sb-client-${normKey}`, cName);
              clientSheetIdToNameCache.set(`sb-master-${normKey}`, cName);
              clientSheetIdToNameCache.set(`sb-recon-${normKey}`, cName);
            }
          }
          _sheetMappingsCachedAt = Date.now();
          return;
        }
      } catch (_) { }
    }

    _sheetMappingsCachedAt = Date.now();
  })();

  try {
    await _inFlightSheetMappings;
  } finally {
    _inFlightSheetMappings = null;
  }
}

/**
 * Resolves a clientName from a clientSheetId or masterSheetId using AutoUpdates mapping
 */
export async function resolveClientNameBySheetId(sheets, sheetId, _ignoredAcId = DEFAULT_AC_SHEET_ID) {
  if (!sheetId) return "";
  const unwrapped = unwrapSheetId(sheetId);
  if (!unwrapped) return "";
  const cleanId = extractSheetIdFromUrl(unwrapped) || unwrapped;
  if (clientSheetIdToNameCache.has(cleanId)) {
    return clientSheetIdToNameCache.get(cleanId);
  }
  try {
    await refreshAutoUpdatesSheetMappings(sheets, { force: true });
    if (clientSheetIdToNameCache.has(cleanId)) {
      return clientSheetIdToNameCache.get(cleanId);
    }
  } catch (err) {
    console.warn("⚠️ Error resolving clientName by sheetId:", err.message);
  }
  return "";
}

/**
 * Resolves the canonical clientSheetId for a clientName or normalized clientKey from AutoUpdates
 */
export async function resolveClientSheetIdByClientName(sheets, clientNameOrKey) {
  if (!clientNameOrKey) return "";
  const rawLower = String(clientNameOrKey).trim().toLowerCase();
  const normKey = normalizeClientKeyForLookup(clientNameOrKey);
  if (clientNameToClientIdCache.has(rawLower)) return clientNameToClientIdCache.get(rawLower);
  if (clientNameToClientIdCache.has(normKey)) return clientNameToClientIdCache.get(normKey);
  try {
    await refreshAutoUpdatesSheetMappings(sheets, { force: true });
    if (clientNameToClientIdCache.has(rawLower)) return clientNameToClientIdCache.get(rawLower);
    if (clientNameToClientIdCache.has(normKey)) return clientNameToClientIdCache.get(normKey);
  } catch (err) {
    console.warn("⚠️ Error resolving clientSheetId by clientName:", err.message);
  }
  return "";
}

/**
 * Resolves the canonical masterSheetId for a clientName or normalized clientKey from AutoUpdates
 */
export async function resolveMasterSheetIdByClientName(sheets, clientNameOrKey) {
  if (!clientNameOrKey) return "";
  const rawLower = String(clientNameOrKey).trim().toLowerCase();
  const normKey = normalizeClientKeyForLookup(clientNameOrKey);
  if (clientNameToMasterIdCache.has(rawLower)) return clientNameToMasterIdCache.get(rawLower);
  if (clientNameToMasterIdCache.has(normKey)) return clientNameToMasterIdCache.get(normKey);
  try {
    await refreshAutoUpdatesSheetMappings(sheets, { force: true });
    if (clientNameToMasterIdCache.has(rawLower)) return clientNameToMasterIdCache.get(rawLower);
    if (clientNameToMasterIdCache.has(normKey)) return clientNameToMasterIdCache.get(normKey);
  } catch (err) {
    console.warn("⚠️ Error resolving masterSheetId by clientName:", err.message);
  }
  return "";
}

/**
 * Resolves a canonical tenant record by client UUID (`public.clients.id`).
 */
export async function resolveClientById(clientId, sheets = null) {
  if (!isUuidString(clientId)) return null;
  const key = String(clientId).trim().toLowerCase();
  if (clientIdToEntryCache.has(key)) return clientIdToEntryCache.get(key);
  try {
    await refreshAutoUpdatesSheetMappings(sheets, { force: true });
    if (clientIdToEntryCache.has(key)) return clientIdToEntryCache.get(key);
  } catch (err) {
    console.warn("⚠️ Error resolving client by clientId:", err.message);
  }
  return null;
}

/**
 * Resolves a canonical tenant record by client name or normalized key.
 */
export async function resolveClientRecordByName(clientNameOrKey, sheets = null) {
  if (!clientNameOrKey) return null;
  const rawLower = String(clientNameOrKey).trim().toLowerCase();
  const normKey = normalizeClientKeyForLookup(clientNameOrKey);
  if (clientNameToEntryCache.has(rawLower)) return clientNameToEntryCache.get(rawLower);
  if (clientNameToEntryCache.has(normKey)) return clientNameToEntryCache.get(normKey);
  try {
    await refreshAutoUpdatesSheetMappings(sheets, { force: true });
    if (clientNameToEntryCache.has(rawLower)) return clientNameToEntryCache.get(rawLower);
    if (clientNameToEntryCache.has(normKey)) return clientNameToEntryCache.get(normKey);
  } catch (err) {
    console.warn("⚠️ Error resolving client record by name:", err.message);
  }
  return null;
}

async function resolveLiveEffectiveUser_(sessionUser, sheets = null) {
  let effectiveUser = sessionUser;
  const recentlyVerified =
    sessionUser?._liveVerifiedAt && Date.now() - sessionUser._liveVerifiedAt < 5000;
  if (sessionUser?.email && !recentlyVerified) {
    try {
      const users = await getAllUsers(sheets, getCanonicalAcSheetId());
      if (Array.isArray(users) && users.length > 0) {
        const normEmail = String(sessionUser.email).toLowerCase().trim();
        const liveUser = users.find((u) => u.email === normEmail);
        if (!liveUser || liveUser.status === "Suspended") {
          return { suspendedOrMissing: true, user: null };
        }
        const isReadOnly = isReadOnlySession(sessionUser);
        effectiveUser = {
          ...sessionUser,
          name: liveUser.name || sessionUser.name,
          role: liveUser.role,
          isAdmin: liveUser.role === "Admin" && !isReadOnly,
          isSenior: liveUser.role === "Senior (Restricted)" || String(liveUser.role || "").toLowerCase().includes("senior"),
          isClientUser: liveUser.role === "ClientUser",
          assignedClients: (liveUser.role === "Admin" && !isReadOnly && liveUser.assignedClients === "*")
            ? "*"
            : (Array.isArray(liveUser.assignedClients) ? liveUser.assignedClients : []),
        };
      }
    } catch (_) { }
  }
  return { suspendedOrMissing: false, user: effectiveUser };
}

/**
 * Canonical Phase 11 Stage 7A fail-closed tenant authorization resolver.
 * Accepts UUID `clientId` and/or legacy sheet IDs (`clientSheetId`, `masterSheetId`, `reconSheetId`)
 * plus optional `clientName`, cross-binds every supplied identifier for BOTH admins and non-admins,
 * and returns `{ authorized, clientId, clientName, normalizedKey, clientSheetId, masterSheetId, reconSheetId }`.
 */
export async function resolveAuthorizedApiTenant(
  sessionUser,
  {
    clientId = "",
    clientSheetId = "",
    masterSheetId = "",
    reconSheetId = "",
    clientName = "",
    sheets = null,
    requireTenant = true,
  } = {}
) {
  if (!sessionUser) {
    return { authorized: false, status: 401, error: "Unauthorized: Active session required" };
  }
  const hasAnyId = Boolean(
    String(clientId || "").trim() ||
    String(clientName || "").trim() ||
    String(masterSheetId || "").trim() ||
    String(clientSheetId || "").trim()
  );
  if (!hasAnyId) {
    return { authorized: false, status: 400, error: "Missing required client or workspace identifier." };
  }

  const liveRes = await resolveLiveEffectiveUser_(sessionUser, sheets);
  if (liveRes.suspendedOrMissing) {
    return { authorized: false, status: 401, error: "Unauthorized: Account is suspended or no longer active" };
  }
  const effectiveUser = liveRes.user;
  const isFullAdmin = Boolean(
    effectiveUser.isAdmin && !effectiveUser.isReadOnly && effectiveUser.authProvider !== "EmailOTP"
  );

  const rawClientId = String(clientId || "").trim();
  const rawNameClaim = String(clientName || "").trim();
  const resolvedEntries = [];

  if (rawClientId) {
    if (
      rawClientId === "__INVALID_WS_TOKEN__" ||
      rawClientId === "__RAW_SHEET_ID_FORBIDDEN__" ||
      !isUuidString(rawClientId)
    ) {
      return { authorized: false, status: 403, error: "Forbidden: Invalid workspace identifier" };
    }
    const byId = await resolveClientById(rawClientId, sheets);
    if (!byId || !byId.clientName) {
      return { authorized: false, status: 403, error: "Forbidden: Unrecognized workspace" };
    }
    resolvedEntries.push(byId);
  }

  const rawSheetCandidates = [clientSheetId, masterSheetId, reconSheetId]
    .map((s) => String(s || "").trim())
    .filter(Boolean);

  for (const rawId of rawSheetCandidates) {
    const cleanId = unwrapSheetId(extractSheetIdFromUrl(rawId) || rawId);
    if (!cleanId || cleanId === "__INVALID_WS_TOKEN__" || cleanId === "__RAW_SHEET_ID_FORBIDDEN__") {
      return { authorized: false, status: 403, error: "Forbidden: Invalid workspace token" };
    }
    if (isFullAdmin && (cleanId === "__SHARED__" || cleanId === getCanonicalAcSheetId())) {
      continue;
    }
    const resolvedClientName = await resolveClientNameBySheetId(sheets, cleanId);
    if (!resolvedClientName) {
      return { authorized: false, status: 403, error: "Forbidden: Unrecognized or unmapped client spreadsheet" };
    }
    const entry = (await resolveClientRecordByName(resolvedClientName, sheets)) || {
      clientId: "",
      clientName: resolvedClientName,
      normalizedKey: normalizeClientKeyForLookup(resolvedClientName),
      clientSheetId: "",
      masterSheetId: "",
      reconSheetId: "",
    };
    resolvedEntries.push(entry);
  }

  let authoritativeEntry = resolvedEntries[0] || null;
  for (let i = 1; i < resolvedEntries.length; i++) {
    const e = resolvedEntries[i];
    if (!matchesClientName(authoritativeEntry.clientName, e.clientName)) {
      return { authorized: false, status: 403, error: "Forbidden: Client identifier mismatch for requested workspace" };
    }
    if (!authoritativeEntry.clientId && e.clientId) {
      authoritativeEntry = e;
    }
  }

  if (authoritativeEntry && rawNameClaim && (rawNameClaim !== "Admin" || !isFullAdmin)) {
    if (!matchesClientName(rawNameClaim, authoritativeEntry.clientName)) {
      return { authorized: false, status: 403, error: "Forbidden: Client identifier mismatch for requested workspace" };
    }
  }

  if (!authoritativeEntry) {
    if (rawNameClaim) {
      const byName = await resolveClientRecordByName(rawNameClaim, sheets);
      if (byName) {
        authoritativeEntry = byName;
      } else if (isFullAdmin && !requireTenant) {
        return {
          authorized: true,
          clientId: "",
          clientName: rawNameClaim,
          normalizedKey: normalizeClientKeyForLookup(rawNameClaim),
          clientSheetId: "",
          masterSheetId: "",
          reconSheetId: "",
        };
      } else if (isFullAdmin) {
        authoritativeEntry = {
          clientId: "",
          clientName: rawNameClaim,
          normalizedKey: normalizeClientKeyForLookup(rawNameClaim),
          clientSheetId: "",
          masterSheetId: "",
          reconSheetId: "",
        };
      } else {
        return { authorized: false, status: 403, error: "Forbidden: Unrecognized workspace" };
      }
    } else if (!requireTenant && isFullAdmin) {
      return {
        authorized: true,
        clientId: "",
        clientName: "Admin",
        normalizedKey: "admin",
        clientSheetId: "",
        masterSheetId: "",
        reconSheetId: "",
      };
    } else {
      return { authorized: false, status: 400, error: "clientId is required" };
    }
  }

  if (!isFullAdmin) {
    const isAuthorized = isUserAuthorizedForClient(effectiveUser, authoritativeEntry.clientName);
    if (!isAuthorized) {
      return { authorized: false, status: 403, error: "Forbidden: Not authorized for this client" };
    }
  }

  return {
    authorized: true,
    clientId: authoritativeEntry.clientId || "",
    clientName: authoritativeEntry.clientName,
    normalizedKey: authoritativeEntry.normalizedKey || normalizeClientKeyForLookup(authoritativeEntry.clientName),
    clientSheetId: authoritativeEntry.clientSheetId || "",
    masterSheetId: authoritativeEntry.masterSheetId || "",
    reconSheetId: authoritativeEntry.reconSheetId || "",
  };
}

/**
 * Universal Fail-Closed Authorization Guard for spreadsheet operations.
 * Binds sheetId to verified tenant identity and enforces role/client permissions.
 */
export async function verifyUserAuthorizedForSheet(arg1, arg2, arg3, arg4, _ignoredAcId = DEFAULT_AC_SHEET_ID) {
  let sessionUser = arg1;
  let sheetId = arg2;
  let clientNameClaim = arg3;
  let sheets = arg4;

  // Support both (sessionUser, sheetId, clientNameClaim, sheets) and (sheets, sessionUser, sheetId, clientNameClaim)
  if (arg1 && typeof arg1 === "object" && arg1.spreadsheets) {
    sheets = arg1;
    sessionUser = arg2;
    sheetId = arg3;
    clientNameClaim = typeof arg4 === "string" ? arg4 : "";
  }

  if (!sessionUser) {
    return { authorized: false, status: 401, error: "Unauthorized: Active session required" };
  }
  const hasAnyId = Boolean(
    String(sheetId || "").trim() ||
    String(clientNameClaim || "").trim()
  );
  if (!hasAnyId) {
    return { authorized: false, status: 400, error: "Missing required client or workspace identifier." };
  }

  // Refresh permissions from live user directory so client assignment / role / suspension changes apply immediately
  // (Skip duplicate lookup when resolveLiveSessionUser just verified this user on the active request.)
  let effectiveUser = sessionUser;
  const recentlyVerified =
    sessionUser._liveVerifiedAt && Date.now() - sessionUser._liveVerifiedAt < 5000;
  if (sessionUser.email && !recentlyVerified) {
    try {
      const users = await getAllUsers(sheets, getCanonicalAcSheetId());
      if (Array.isArray(users) && users.length > 0) {
        const normEmail = String(sessionUser.email).toLowerCase().trim();
        const liveUser = users.find((u) => u.email === normEmail);
        if (!liveUser || liveUser.status === "Suspended") {
          return { authorized: false, status: 401, error: "Unauthorized: Account is suspended or no longer active" };
        }
        const isReadOnly = isReadOnlySession(sessionUser);
        effectiveUser = {
          ...sessionUser,
          name: liveUser.name || sessionUser.name,
          role: liveUser.role,
          isAdmin: liveUser.role === "Admin" && !isReadOnly,
          isSenior: liveUser.role === "Senior (Restricted)" || String(liveUser.role || "").toLowerCase().includes("senior"),
          isClientUser: liveUser.role === "ClientUser",
          assignedClients: (liveUser.role === "Admin" && !isReadOnly && liveUser.assignedClients === "*")
            ? "*"
            : (Array.isArray(liveUser.assignedClients) ? liveUser.assignedClients : []),
        };
      }
    } catch (_) { }
  }

  const isFullAdmin = Boolean(
    effectiveUser.isAdmin && !effectiveUser.isReadOnly && effectiveUser.authProvider !== "EmailOTP"
  );
  const rawSuppliedSheetId = sheetId;
  if (isUuidString(rawSuppliedSheetId)) {
    return await resolveAuthorizedApiTenant(effectiveUser, {
      clientId: rawSuppliedSheetId,
      clientName: clientNameClaim,
      sheets,
    });
  }
  sheetId = unwrapSheetId(sheetId);
  if (
    rawSuppliedSheetId &&
    (!sheetId || sheetId === "__INVALID_WS_TOKEN__" || sheetId === "__RAW_SHEET_ID_FORBIDDEN__")
  ) {
    return { authorized: false, status: 403, error: "Forbidden: Invalid workspace token" };
  }
  if (!sheetId && clientNameClaim) {
    sheetId =
      (await resolveClientSheetIdByClientName(sheets, clientNameClaim)) ||
      (await resolveMasterSheetIdByClientName(sheets, clientNameClaim));
  }
  if (!sheetId) {
    if (isFullAdmin && clientNameClaim) {
      const rec = await resolveClientRecordByName(clientNameClaim, sheets);
      return {
        authorized: true,
        clientId: rec?.clientId || "",
        clientName: rec?.clientName || clientNameClaim,
        clientSheetId: rec?.clientSheetId || "",
        masterSheetId: rec?.masterSheetId || "",
        reconSheetId: rec?.reconSheetId || "",
      };
    }
    return { authorized: false, status: 400, error: "Missing sheet ID" };
  }

  if (isFullAdmin && (sheetId === "__SHARED__" || sheetId === getCanonicalAcSheetId())) {
    return { authorized: true, clientName: clientNameClaim || "Admin" };
  }

  // 1. Resolve registered tenant name strictly from canonical AutoUpdates / Supabase registry
  const resolvedClient = await resolveClientNameBySheetId(sheets, sheetId);

  if (!resolvedClient) {
    return { authorized: false, status: 403, error: "Forbidden: Unrecognized or unmapped client spreadsheet" };
  }

  // 2. Ensure clientName claim (if supplied) matches the actual sheet for BOTH admins and non-admins
  if (clientNameClaim && (clientNameClaim !== "Admin" || !isFullAdmin) && !matchesClientName(clientNameClaim, resolvedClient)) {
    return { authorized: false, status: 403, error: "Forbidden: Client identifier mismatch for requested spreadsheet" };
  }

  // 3. Verify user assignment for non-admin sessions
  if (!isFullAdmin) {
    const isAuthorized = isUserAuthorizedForClient(effectiveUser, resolvedClient);
    if (!isAuthorized) {
      return { authorized: false, status: 403, error: "Forbidden: Not authorized for this client" };
    }
  }

  const entry = await resolveClientRecordByName(resolvedClient, sheets);
  return {
    authorized: true,
    clientId: entry?.clientId || "",
    clientName: resolvedClient,
    clientSheetId: entry?.clientSheetId || "",
    masterSheetId: entry?.masterSheetId || "",
    reconSheetId: entry?.reconSheetId || "",
  };
}

/**
 * Verifies workspace sheet binding for Setup endpoints across BOTH non-admins and admins,
 * ensuring supplied `clientId` / `masterSheetId` / `clientSheetId` genuinely belong to `clientName`.
 */
export async function assertSetupClientSheetBinding(
  sessionUser,
  { clientId = "", clientName = "", masterSheetId = "", clientSheetId = "", sheets = null } = {}
) {
  if (!sessionUser) {
    return { authorized: false, status: 401, error: "Unauthorized: Active session required" };
  }
  const hasAnyId = Boolean(
    String(clientId || "").trim() ||
    String(clientName || "").trim() ||
    String(masterSheetId || "").trim() ||
    String(clientSheetId || "").trim()
  );
  if (!hasAnyId) {
    return { authorized: false, status: 400, error: "Missing required client or workspace identifier." };
  }
  let activeSheets = sheets || null;
  const getLazyFallbackSheets = async () => {
    if (activeSheets) return activeSheets;
    return null;
  };
  const isSysAdmin = Boolean(
    !isReadOnlySession(sessionUser) &&
    sessionUser.authProvider !== "EmailOTP" &&
    (sessionUser.isAdmin || sessionUser.role === "Admin")
  );

  if (!isSysAdmin && clientName && !isUserAuthorizedForClient(sessionUser, clientName)) {
    return { authorized: false, status: 403, error: "Access denied to this client." };
  }

  let boundClient = clientName || "";
  let resolvedEntry = null;
  const rawClientId = String(clientId || "").trim();
  if (rawClientId) {
    if (
      rawClientId === "__INVALID_WS_TOKEN__" ||
      rawClientId === "__RAW_SHEET_ID_FORBIDDEN__" ||
      !isUuidString(rawClientId)
    ) {
      return { authorized: false, status: 403, error: "Forbidden: Invalid or unauthorized workspace reference" };
    }
    const byId = await resolveClientById(rawClientId, activeSheets);
    if (!byId || !byId.clientName) {
      return { authorized: false, status: 403, error: "Forbidden: Unrecognized workspace" };
    }
    if (!isSysAdmin && !isUserAuthorizedForClient(sessionUser, byId.clientName)) {
      return { authorized: false, status: 403, error: "Access denied to this client." };
    }
    if (boundClient && !matchesClientName(boundClient, byId.clientName)) {
      return { authorized: false, status: 403, error: "Forbidden: Client identifier mismatch for workspace" };
    }
    boundClient = byId.clientName;
    resolvedEntry = byId;
  }

  const rawIds = [masterSheetId, clientSheetId].filter(Boolean);
  const cleanIds = [];
  for (const rawId of rawIds) {
    const cleanId = unwrapSheetId(rawId);
    if (!cleanId || cleanId === "__INVALID_WS_TOKEN__" || cleanId === "__RAW_SHEET_ID_FORBIDDEN__") {
      return { authorized: false, status: 403, error: "Forbidden: Invalid or unauthorized workspace reference" };
    }
    cleanIds.push(cleanId);
  }

  if (cleanIds.length > 0) {
    if (!isSysAdmin) {
      let authResults = await Promise.all(
        cleanIds.map((cleanId) => verifyUserAuthorizedForSheet(sessionUser, cleanId, boundClient, activeSheets))
      );
      if (!activeSheets && authResults.some((a) => !a.authorized && a.status === 403)) {
        const fallbackSheets = await getLazyFallbackSheets();
        if (fallbackSheets) {
          authResults = await Promise.all(
            cleanIds.map((cleanId) => verifyUserAuthorizedForSheet(sessionUser, cleanId, boundClient, fallbackSheets))
          );
        }
      }
      for (const auth of authResults) {
        if (!auth.authorized) {
          return auth;
        }
        if (auth.clientName && auth.clientName !== "Admin") {
          if (boundClient && !matchesClientName(boundClient, auth.clientName)) {
            return { authorized: false, status: 403, error: "Forbidden: Client identifier mismatch for workspace" };
          }
          boundClient = auth.clientName;
        }
      }
    } else {
      let resolvedClients = await Promise.all(
        cleanIds.map((cleanId) => resolveClientNameBySheetId(activeSheets, cleanId))
      );
      if (!activeSheets && resolvedClients.some((rc) => !rc)) {
        const fallbackSheets = await getLazyFallbackSheets();
        if (fallbackSheets) {
          resolvedClients = await Promise.all(
            cleanIds.map((cleanId) => resolveClientNameBySheetId(fallbackSheets, cleanId))
          );
        }
      }
      for (const resolvedClient of resolvedClients) {
        if (!resolvedClient) {
          return { authorized: false, status: 403, error: "Forbidden: Unrecognized or unmapped client spreadsheet" };
        }
        if (boundClient && !matchesClientName(boundClient, resolvedClient)) {
          return { authorized: false, status: 403, error: "Forbidden: Client identifier mismatch for workspace" };
        }
        boundClient = resolvedClient;
      }
    }
  }

  if (!resolvedEntry && boundClient) {
    resolvedEntry = await resolveClientRecordByName(boundClient, activeSheets);
  }
  if (!boundClient && !resolvedEntry?.clientId) {
    return { authorized: false, status: 400, error: "Missing required client or workspace identifier." };
  }

  return {
    authorized: true,
    clientId: resolvedEntry?.clientId || rawClientId || "",
    clientName: boundClient,
    clientSheetId: resolvedEntry?.clientSheetId || "",
    masterSheetId: resolvedEntry?.masterSheetId || "",
    reconSheetId: resolvedEntry?.reconSheetId || "",
  };
}

/**
 * Check if a session is read-only (e.g. EmailOTP session)
 */
export function isReadOnlySession(user) {
  if (!user) return true;
  return Boolean(
    user.isReadOnly || user.authProvider === "EmailOTP" || user.authProvider === "AppReview"
  );
}

/**
 * Check if a role is strictly restricted to the client-facing Pulse Portal (never allowed in PMA)
 */
export function isPulseOnlyRole(role) {
  if (!role) return true;
  const r = String(role).trim().toLowerCase();
  return r === "clientuser" || r === "client user" || r === "client" || r.includes("senior");
}

/**
 * Check if a user is strictly restricted to the Pulse Portal (ClientUser, Senior (Restricted), or EmailOTP read-only)
 */
export function isPulseOnlyUser(user) {
  if (!user) return false;
  if (isReadOnlySession(user)) return true;
  if (user.isAdmin || user.role === "Admin") return false;
  if (user.role === "ClientManager") return false;
  return isPulseOnlyRole(user.role) || Boolean(user.isSenior) || Boolean(user.isClientUser);
}

/**
 * Check if a user has permission to access the Pulse Management Area (PMA)
 */
export function canAccessPma(user) {
  if (!user) return false;
  if (isReadOnlySession(user)) return false;
  if (user.isAdmin || user.role === "Admin") return true;
  if (user.role === "ClientManager") return true;
  return false;
}

/**
 * Check if a user is permitted to view sensitive salaries and dividends data
 */
export function canViewSalariesAndDividends(user) {
  if (!user) return false;
  if (user.isAdmin || user.role === "Admin") return true;
  if (user.role === "ClientManager") return true;
  if (user.isSenior || String(user.role || "").toLowerCase().includes("senior")) return false;
  return true;
}

/**
 * Identifies salary/dividend/payroll category names restricted from Senior (Restricted) roles.
 */
export function isRestrictedPayrollOrDividendCategory(cat) {
  const s = String(cat || "").toLowerCase();
  if (!s) return false;
  return (
    s.includes("salar") ||
    s.includes("divid") ||
    s.includes("payroll") ||
    s.includes("wages") ||
    s.includes("remuneration") ||
    s.includes("net pay") ||
    s.includes("director") ||
    s.includes("pension") ||
    s.includes("paye") ||
    /\bnic\b/.test(s)
  );
}

/**
 * Check if a user is authorized to view or edit data for a given client
 */
export function isUserAuthorizedForClient(user, clientName) {
  if (!user) return false;
  // Only non-read-only Admin is an internal staff role able to see all clients
  if ((user.role === "Admin" || user.isAdmin) && !isReadOnlySession(user)) return true;
  if (!clientName) return false;

  const assignedList = Array.isArray(user.assignedClients) ? user.assignedClients : [];
  return assignedList.some(assigned => matchesClientName(assigned, clientName));
}

/**
 * Filter an array of client objects so non-admins only see assigned clients.
 * Expects client objects to have a `name` or `clientName` property.
 */
export function filterClientsForUser(allClients, user) {
  if (!allClients || !Array.isArray(allClients)) return [];
  if (!user) return [];
  // Only non-read-only Admin is an internal staff role able to see all clients
  if ((user.role === "Admin" || user.isAdmin) && !isReadOnlySession(user)) return allClients;

  const assignedList = Array.isArray(user.assignedClients) ? user.assignedClients : [];
  return allClients.filter(c => {
    const name = String(c.name || c.clientName || "").trim();
    return assignedList.some(assigned => matchesClientName(assigned, name));
  });
}

/*
 * Sanitize user inputs to prevent CSV / Spreadsheet formula injection (CWE-1236).
 * Neutralizes strings starting with =, +, -, @, ', \t, \r by prefixing with a single quote ',
 * unless the string is a valid finite numeric value.
 */
export function sanitizeFormulaInput(val, thousandsSeparator = null) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) {
    return /^[\t\r\n]/.test(val) ? `'${val}` : val;
  }
  // If it's a valid finite number (and doesn't start with \t, \r, or \n), it is safe (e.g. "-500", "+25.5")
  if (!/^[\t\r\n]/.test(val) && Number.isFinite(Number(trimmed))) return val;
  // If it's a signed currency/comma-formatted number (e.g. "-£974", "-1,500", "+£500", "-€1.250,50"),
  // normalize to a clean finite numeric string instead of escaping as forced text.
  if (/^[+-]/.test(trimmed)) {
    const parsed = parseFormattedNumericInput(trimmed, { allowPlain: true, allowParens: false, thousandsSeparator });
    if (parsed !== null) return String(parsed);
  }
  // If it starts with formula trigger characters or a leading single quote that Google Sheets strips on USER_ENTERED, neutralize it
  if (/^[\s'’]*[=+\-@]/.test(val)) {
    return `'${val.replace(/^[\s'’]+/, "")}`;
  }
  // Neutralize leading tab/CR/LF control characters (CWE-1236)
  if (/^[\t\r\n]/.test(val)) {
    return `'${val}`;
  }
  return val;
}

const JOB_COSTING_FORMULA_COLS = new Set([10, 12, 13, 14, 33]);
const PRIMARY_NUMERIC_FORMULA_COLS = new Set([8, 9, 11, 15, 16, 17, 19, 32, 33]);
const DANGEROUS_FORMULA_FN_RE = /=\s*[\s\S]*\b(IMPORT(?:XML|DATA|HTML|FEED|RANGE)|IMAGE|HYPERLINK|QUERY|WEBSERVICE|GOOGLEFINANCE|FILTERXML)\s*\(/i;

/**
 * Sanitizes a copied Pipeline/Confirmed row slice against formula injection while
 * preserving internal Job Costing formula columns inside A:AM (and numeric admin formulas when authorized).
 */
export function sanitizeJobSlice(slice, { isJobCosting = false, isPrimaryRange = false, canEnterFormulas = false, rangeKind = "other" } = {}) {
  const arr = Array.isArray(slice) ? slice : [];
  return arr.map((cell, idx) => {
    if (typeof cell === "string" && DANGEROUS_FORMULA_FN_RE.test(cell)) {
      return sanitizeFormulaInput(cell);
    }
    if (isPrimaryRange && isJobCosting && JOB_COSTING_FORMULA_COLS.has(idx)) {
      return cell;
    }
    if (canEnterFormulas && typeof cell === "string" && /^\s*=/.test(cell)) {
      const allowNumericFormulaCol =
        (isPrimaryRange && PRIMARY_NUMERIC_FORMULA_COLS.has(idx)) ||
        (rangeKind === "invoices" && (
          arr.length <= 19
            ? (idx === 0 || idx === 5 || idx === 7 || idx === 12 || idx === 14)
            : (idx % 7 === 0 || idx % 7 === 5)
        )) ||
        (rangeKind === "expenses" && idx % 7 === 0);
      if (allowNumericFormulaCol) {
        return cell;
      }
    }
    return sanitizeFormulaInput(cell);
  });
}

const SLICE_PRIMARY_TEXT_IDX = new Set([0, 1, 2, 4, 7, 21, 27, 30, 34, 35, 36]);
const SLICE_INVOICE_TEXT_OFFSET = new Set([1, 4]); // ref, status (within each 7-col slot starting at AP=41)
const SLICE_EXPENSE_TEXT_OFFSET = new Set([0, 2, 5, 6]); // desc, vat, status, appId (within each 7-col slot starting at BX=75)

/**
 * Escapes non-empty strings in text-only columns of a Pipeline/Confirmed range slice
 * for `valueInputOption: "USER_ENTERED"` after `sanitizeJobSlice(...)`.
 */
export function escapeJobSliceTextColsForSheet(slice, { rangeKind = "primary" } = {}) {
  const arr = Array.isArray(slice) ? slice : [];
  return arr.map((cell, idx) => {
    let isTextCol = false;
    if (rangeKind === "primary") {
      isTextCol = SLICE_PRIMARY_TEXT_IDX.has(idx);
    } else if (rangeKind === "invoices") {
      isTextCol = SLICE_INVOICE_TEXT_OFFSET.has(idx % 7);
    } else if (rangeKind === "expenses") {
      isTextCol = SLICE_EXPENSE_TEXT_OFFSET.has(idx % 7);
    }
    if (!isTextCol) return cell;
    if (typeof cell === "string" && cell.trim().startsWith("=")) return cell;
    return formatTextForSheetUserEntered(cell);
  });
}

/**
 * Strips at most one leading Google Sheets literal-text escape apostrophe (`'`).
 */
export function stripSheetTextEscape(val) {
  if (val === null || val === undefined) return "";
  return String(val).trim().replace(/^'/, "");
}

/**
 * Formats a string value for Google Sheets `valueInputOption: "USER_ENTERED"` on text-only columns.
 * Always prefixes non-empty strings with `'` to prevent date, number, boolean, or formula coercion.
 */
export function formatTextForSheetUserEntered(val, { preserveWhitespace = false } = {}) {
  if (val === null || val === undefined) return "";
  const raw = preserveWhitespace ? String(val) : String(val).trim();
  if (!raw || (!preserveWhitespace && !raw.trim())) return "";
  if (raw.startsWith("'")) return raw;
  const sanitized = sanitizeFormulaInput(raw);
  if (typeof sanitized === "string" && sanitized.startsWith("'")) return sanitized;
  return `'${sanitized}`;
}

/**
 * Formats an invoice reference / code for spreadsheet entry.
 * Prevents Google Sheets from stripping leading zeroes or parsing refs as numbers/dates
 * when written with valueInputOption: "USER_ENTERED".
 */
export function formatInvoiceRefForSheet(ref) {
  return formatTextForSheetUserEntered(ref);
}

/**
 * Return an object that can check whether a client has at least one active ClientManager assigned.
 */
export async function getClientManagerClientMap(sheets, _ignoredAcId = DEFAULT_AC_SHEET_ID) {
  try {
    const users = await getAllUsers(sheets, getCanonicalAcSheetId());
    const clientManagers = (users || []).filter(u => u.role === "ClientManager" && u.status === "Active");
    const assignedList = [];
    clientManagers.forEach(u => {
      if (Array.isArray(u.assignedClients)) {
        u.assignedClients.forEach(c => assignedList.push(c));
      }
    });
    return {
      clientManagers,
      hasManager: (clientName) => {
        if (!clientName) return false;
        return assignedList.some(assigned => matchesClientName(assigned, clientName));
      }
    };
  } catch (err) {
    console.warn("⚠️ getClientManagerClientMap error:", err.message);
    return {
      clientManagers: [],
      hasManager: () => false
    };
  }
}

export function clearClientMappingCaches() {
  clearUserPermissionsClientMappingCache();
}

export async function invalidateUsersCache() {
  _usersMemoryCache = null;
  _usersCachedAt = 0;
  clearClientMappingCaches();
  try {
    await redisClient.del(REDIS_USERS_KEY);
  } catch (_) { }
}

/**
 * Create a new user or update an existing user in Supabase public.users
 * and mirror to Automation Commander!Users.
 * @param {any} sheets
 * @param {{ email?: any, name?: any, role?: any, assignedClients?: any, status?: any, dailyAlertsEmail?: any }} params
 */
export async function createOrUpdateUser(sheets, {
  email,
  name,
  role = "ClientUser",
  assignedClients = [],
  status = "Active",
  dailyAlertsEmail = "Yes",
}) {
  const normalizedEmail = String(email || "").toLowerCase().trim();
  if (!normalizedEmail || !normalizedEmail.includes("@")) {
    throw new Error("A valid email address is required.");
  }

  const validRoles = ["Admin", "Senior (Restricted)", "ClientManager", "ClientUser"];
  const normalizedRole = validRoles.includes(role) ? role : "ClientUser";
  const normalizedStatus = String(status || "Active").trim() === "Suspended" ? "Suspended" : "Active";
  const normalizedDailyEmail = String(dailyAlertsEmail || "Yes").trim().toLowerCase() === "no" ? "No" : "Yes";
  const cleanName = sanitizeFormulaInput(String(name || normalizedEmail.split("@")[0]).trim());

  let clientList = [];
  if (normalizedRole === "Admin") {
    clientList = ["*"];
  } else if (Array.isArray(assignedClients)) {
    clientList = assignedClients.map(c => String(c || "").trim()).filter(c => c && c !== "*");
  } else if (typeof assignedClients === "string") {
    clientList = assignedClients.split(",").map(c => c.trim()).filter(c => c && c !== "*");
  }

  const sheetAssignedStr = normalizedRole === "Admin" ? "*" : clientList.join(", ");
  const acId = getCanonicalAcSheetId();
  const existingUsers = await getAllUsers(sheets, acId, true);
  const existingUser = existingUsers.find(u => u.email === normalizedEmail);
  const nowIso = new Date().toISOString();
  const createdAt = existingUser?.createdAt || nowIso;
  const lastLoginAt = existingUser?.lastLoginAt || null;
  const targetRowIndex = existingUser?.rowIndex || (existingUsers.reduce((m, u) => Math.max(m, u.rowIndex || 2), 1) + 1);

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error: sbErr } = await sb
        .from("users")
        .upsert({
          email: normalizedEmail,
          full_name: cleanName,
          role: normalizedRole,
          assigned_clients: clientList,
          status: normalizedStatus,
          created_at: createdAt,
          last_login_at: lastLoginAt || null,
          daily_alerts_email: normalizedDailyEmail,
          sheet_row_index: targetRowIndex,
        }, { onConflict: "email" });
      if (sbErr) {
        throw new Error(`Supabase user save failed: ${sbErr.message}`);
      }
    }
  }

  const prevClientArr = Array.isArray(existingUser?.assignedClients) ? existingUser.assignedClients : [];
  const removedAnyClient =
    existingUser &&
    (existingUser.assignedClients === "*"
      ? normalizedRole !== "Admin"
      : prevClientArr.some((c) => !clientList.includes(c)));
  const shouldBumpRevokedAt =
    normalizedStatus === "Suspended" ||
    Boolean(existingUser && (existingUser.role !== normalizedRole || removedAnyClient));

  if (shouldBumpRevokedAt) {
    const revTs = Math.floor(Date.now() / 1000);
    await recordUserRevokedAt(normalizedEmail, revTs).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .set(`${USER_REVOKED_AT_PREFIX}${normalizedEmail}`, String(revTs), { EX: 7 * 86400 })
        .catch(() => { });
    }
    try {
      const { revokeAllUserMobileDeviceSessions } = await import("./mobileAuthService.js");
      await revokeAllUserMobileDeviceSessions(normalizedEmail).catch(() => { });
    } catch { }
    if (removedAnyClient && isSupabaseConfigured() && Array.isArray(prevClientArr) && prevClientArr.length > 0) {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const removedNames = prevClientArr.filter((c) => c && c !== "*" && !clientList.includes(c));
          if (removedNames.length > 0) {
            const { data: remClients } = await sb
              .from("clients")
              .select("id")
              .in("client_name", removedNames);
            const remIds = (remClients || []).map((c) => c.id).filter(Boolean);
            if (remIds.length > 0) {
              const { error: remMemErr } = await sb
                .from("client_workspace_memberships")
                .delete()
                .eq("user_email", normalizedEmail)
                .in("client_id", remIds);
              if (remMemErr) console.warn("[createOrUpdateUser] removed membership cleanup warning:", remMemErr.message);
            }
          }
        }
      } catch { }
    }
  }

  await invalidateUsersCache();
  const updatedList = await getAllUsers(sheets, acId, true);
  return {
    success: true,
    isNew: !existingUser,
    user: updatedList.find(u => u.email === normalizedEmail) || null,
    users: updatedList,
  };
}

/**
 * Delete a user from Supabase public.users and clear their row in Automation Commander!Users.
 */
export async function deleteUserByEmail(sheets, { email, actorEmail }) {
  const normalizedEmail = String(email || "").toLowerCase().trim();
  const normalizedActor = String(actorEmail || "").toLowerCase().trim();
  if (!normalizedEmail) throw new Error("Email is required");
  if (normalizedEmail === normalizedActor) {
    throw new Error("You cannot delete your own active admin account.");
  }

  const acId = getCanonicalAcSheetId();
  const existingUsers = await getAllUsers(sheets, acId, true);
  const target = existingUsers.find(u => u.email === normalizedEmail);
  if (!target) throw new Error(`User not found: ${normalizedEmail}`);

  if (target.role === "Admin") {
    const activeAdmins = existingUsers.filter(u => u.role === "Admin" && u.status === "Active");
    if (activeAdmins.length <= 1) {
      throw new Error("Cannot delete the last active Admin user.");
    }
  }

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      try {
        const { error: delMemErr } = await sb.from("client_workspace_memberships").delete().eq("user_email", normalizedEmail);
        if (delMemErr) console.warn("[deleteUserByEmail] membership cleanup warning:", delMemErr.message);
        const { error: revInvErr } = await sb
          .from("workspace_onboarding_invites")
          .update({ status: "revoked", updated_at: new Date().toISOString() })
          .eq("invited_email", normalizedEmail)
          .eq("status", "pending");
        if (revInvErr) console.warn("[deleteUserByEmail] invite revoke warning:", revInvErr.message);
      } catch { }
      const { error: sbErr } = await sb
        .from("users")
        .delete()
        .eq("email", normalizedEmail);
      if (sbErr) throw new Error(`Supabase user delete failed: ${sbErr.message}`);
    }
  }

  const revTs = Math.floor(Date.now() / 1000);
  await recordUserRevokedAt(normalizedEmail, revTs).catch(() => {});
  if (redisClient?.isOpen) {
    await redisClient
      .set(`${USER_REVOKED_AT_PREFIX}${normalizedEmail}`, String(revTs), { EX: 7 * 86400 })
      .catch(() => { });
  }

  try {
    const [{ deleteUserPasswordCredentials }, { revokeAllUserMobileDeviceSessions }] = await Promise.all([
      import("./passwordAuthService.js"),
      import("./mobileAuthService.js"),
    ]);
    await Promise.all([
      deleteUserPasswordCredentials(normalizedEmail).catch(() => { }),
      revokeAllUserMobileDeviceSessions(normalizedEmail).catch(() => { }),
    ]);
  } catch { }

  await invalidateUsersCache();
  const updatedList = await getAllUsers(sheets, acId, true);
  return { success: true, users: updatedList };
}


