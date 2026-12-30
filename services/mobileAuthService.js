/**
 * ============================================================================
 * MOBILE AUTH, PKCE OAUTH HANDOFF & KEYCHAIN DEVICE SESSION SERVICE
 * (`services/mobileAuthService.js`)
 * ============================================================================
 * Server-only orchestration for the multi-role Pulse & PMA Capacitor app:
 *   1. Single-use PKCE-bound OAuth handoff tickets (system browser -> app).
 *   2. Single-use integration browser bridge tickets (app -> system browser
 *      for external OAuth flows such as Xero/QuickBooks/HubSpot/Google/Excel).
 *   3. Revocable hardware-Keychain device refresh tokens (90-day rotating,
 *      hashed with SHA-256 at rest) supporting biometric unlock without
 *      escalating EmailOTP read-only sessions.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import crypto from "crypto";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { checkMobileSchemaStatus, isMissingMobileSchemaError } from "./mobileSchemaStatus.js";
import { getEffectiveUserRevokedAt } from "./sessionRevocationStore.js";
import { safeCompareSecret, createSessionForVerifiedEmail } from "./authService.js";
import { sanitizeAuthReturnTo } from "../utils/portalUrlState.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/mobileAuthService.js must never run in browser code."
  );
}

const TICKET_TTL_SECS = 60;
const DEVICE_SESSION_TTL_SECS = 90 * 24 * 60 * 60; // 90 days
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const DEVICE_TOKEN_RE = /^mdt_[A-Za-z0-9_-]{32,128}$/;
const INTEGRATION_PATH_RE = /^\/api\/integrations\/[a-z0-9_-]+\/connect(\?[^\s\r\n]*)?$/i;

const OAUTH_TICKET_PREFIX = "pma:mobile_oauth_ticket:";
const BRIDGE_TICKET_PREFIX = "pma:mobile_bridge_ticket:";
const DEVICE_SESSION_REDIS_PREFIX = "pma:mobile_dev_sess:";
const DEVICE_EMAIL_INDEX_PREFIX = "pma:mobile_dev_email:";

const MAX_MEMORY_ENTRIES = 500;
const _memTickets = new Map();
const _memDeviceSessions = new Map();
const _memEmailTokenHashes = new Map();

function sha256Hex(val) {
  return crypto.createHash("sha256").update(String(val || ""), "utf8").digest("hex");
}

function sha256Base64Url(val) {
  return crypto.createHash("sha256").update(String(val || ""), "utf8").digest("base64url");
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function normalizePlatform(platform) {
  return String(platform || "").trim().toLowerCase() === "android" ? "android" : "ios";
}

function normalizeDeviceName(name) {
  return String(name || "")
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, 120);
}

function pruneMap(map) {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (!v || (v.expiresAtMs && v.expiresAtMs <= now)) {
      map.delete(k);
    }
  }
  while (map.size > MAX_MEMORY_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function isValidMobileChallenge(mc) {
  return typeof mc === "string" && PKCE_CHALLENGE_RE.test(mc);
}

export function isValidMobileVerifier(verifier) {
  return typeof verifier === "string" && PKCE_VERIFIER_RE.test(verifier);
}

export function isValidMobileIntegrationTarget(targetPath) {
  if (typeof targetPath !== "string") return false;
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed.length > 1024) return false;
  if (trimmed.startsWith("//") || /[\r\n\\]/.test(trimmed)) return false;
  if (trimmed.includes("://")) return false;
  return INTEGRATION_PATH_RE.test(trimmed);
}

function sanitizeAllowedReturnTo(returnTo) {
  if (!returnTo || typeof returnTo !== "string") return "/pulse";
  const cleaned = sanitizeAuthReturnTo(returnTo, { allowPma: true });
  return cleaned || "/pulse";
}

async function storeTransientTicket(key, payload, ttlSecs = TICKET_TTL_SECS) {
  const expiresAtMs = Date.now() + ttlSecs * 1000;
  try {
    await ensureRedisConnected(400);
    if (redisClient?.isOpen) {
      await redisClient.set(key, JSON.stringify(payload), { EX: ttlSecs });
      return true;
    }
  } catch { }
  pruneMap(_memTickets);
  _memTickets.set(key, { value: payload, expiresAtMs });
  return true;
}

async function consumeTransientTicket(key) {
  try {
    await ensureRedisConnected(400);
    if (redisClient?.isOpen) {
      if (typeof redisClient.getDel === "function") {
        const raw = await redisClient.getDel(key);
        return raw ? JSON.parse(raw) : null;
      }
      const raw = await redisClient.get(key);
      if (raw) {
        await redisClient.del(key).catch(() => { });
        return JSON.parse(raw);
      }
      return null;
    }
  } catch { }
  const entry = _memTickets.get(key);
  _memTickets.delete(key);
  if (!entry || (entry.expiresAtMs && entry.expiresAtMs <= Date.now())) {
    return null;
  }
  return entry.value || null;
}

/**
 * Issues a single-use 60-second PKCE-bound OAuth handoff ticket so the
 * native OS browser sheet can pass an authenticated sign-in back to the
 * Capacitor app without exposing a session token in URL history.
 */
export async function issueMobileOAuthTicket({
  email,
  provider,
  mobileChallenge,
  returnTo = "/pulse",
}) {
  const normEmail = normalizeEmail(email);
  if (!normEmail || !normEmail.includes("@")) {
    throw new Error("A valid email is required to issue a mobile OAuth ticket.");
  }
  if (!isValidMobileChallenge(mobileChallenge)) {
    throw new Error("A valid PKCE mobile challenge is required.");
  }
  const cleanProvider =
    String(provider || "").trim() === "Microsoft" ? "Microsoft" : "Google";
  const ticket = crypto.randomBytes(32).toString("hex");
  const key = `${OAUTH_TICKET_PREFIX}${sha256Hex(ticket)}`;
  await storeTransientTicket(key, {
    email: normEmail,
    provider: cleanProvider,
    mc: mobileChallenge,
    returnTo: sanitizeAllowedReturnTo(returnTo),
    createdAt: Date.now(),
  });
  return ticket;
}

/**
 * Consumes a mobile OAuth ticket once and verifies the caller's PKCE verifier.
 */
export async function consumeMobileOAuthTicket({ ticket, mobileVerifier }) {
  const cleanTicket = typeof ticket === "string" ? ticket.trim() : "";
  if (!/^[a-f0-9]{64}$/.test(cleanTicket)) {
    return { valid: false, error: "Invalid sign-in ticket." };
  }
  if (!isValidMobileVerifier(mobileVerifier)) {
    return { valid: false, error: "Invalid verification proof." };
  }

  const key = `${OAUTH_TICKET_PREFIX}${sha256Hex(cleanTicket)}`;
  const stored = await consumeTransientTicket(key);
  if (!stored || !stored.email || !stored.mc) {
    return { valid: false, error: "Sign-in ticket has expired or was already used." };
  }

  const computedChallenge = sha256Base64Url(mobileVerifier);
  if (!safeCompareSecret(computedChallenge, String(stored.mc))) {
    return { valid: false, error: "Sign-in verification proof did not match." };
  }

  return {
    valid: true,
    email: normalizeEmail(stored.email),
    provider: stored.provider === "Microsoft" ? "Microsoft" : "Google",
    returnTo: sanitizeAllowedReturnTo(stored.returnTo),
  };
}

/**
 * Issues a single-use 60-second bridge ticket allowing an authenticated mobile
 * user to open `/api/integrations/{tool}/connect?...` inside the native OS
 * browser sheet with a fresh session cookie.
 */
export async function issueMobileBrowserBridgeTicket({
  email,
  authProvider,
  targetPath,
}) {
  const normEmail = normalizeEmail(email);
  if (!normEmail || !normEmail.includes("@")) {
    throw new Error("A valid email is required.");
  }
  if (!isValidMobileIntegrationTarget(targetPath)) {
    throw new Error("Target path is not an allowed integration route.");
  }
  const rawProvider = String(authProvider || "").trim();
  const cleanProvider =
    rawProvider === "Microsoft"
      ? "Microsoft"
      : rawProvider === "Google"
        ? "Google"
        : rawProvider === "Password"
          ? "Password"
          : "EmailOTP";
  if (cleanProvider === "EmailOTP") {
    throw new Error("External tool connections require Google, Microsoft, or password sign-in.");
  }
  const ticket = crypto.randomBytes(32).toString("hex");
  const key = `${BRIDGE_TICKET_PREFIX}${sha256Hex(ticket)}`;
  await storeTransientTicket(key, {
    email: normEmail,
    authProvider: cleanProvider,
    targetPath: targetPath.trim(),
    createdAt: Date.now(),
  });
  return ticket;
}

/**
 * Consumes a single-use integration browser bridge ticket.
 */
export async function consumeMobileBrowserBridgeTicket({ ticket }) {
  const cleanTicket = typeof ticket === "string" ? ticket.trim() : "";
  if (!/^[a-f0-9]{64}$/.test(cleanTicket)) {
    return { valid: false, error: "Invalid bridge ticket." };
  }
  const key = `${BRIDGE_TICKET_PREFIX}${sha256Hex(cleanTicket)}`;
  const stored = await consumeTransientTicket(key);
  if (!stored || !stored.email || !isValidMobileIntegrationTarget(stored.targetPath)) {
    return { valid: false, error: "Bridge ticket has expired or was already used." };
  }
  return {
    valid: true,
    email: normalizeEmail(stored.email),
    authProvider:
      stored.authProvider === "Microsoft"
        ? "Microsoft"
        : stored.authProvider === "Password"
          ? "Password"
          : "Google",
    targetPath: stored.targetPath,
  };
}

function generateDeviceToken() {
  return `mdt_${crypto.randomBytes(32).toString("base64url")}`;
}

async function saveDeviceSessionRecord(record) {
  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.deviceSessionsReady) {
      const { error } = await sb.from("mobile_device_sessions").insert({
        user_email: record.user_email,
        auth_provider: record.auth_provider,
        token_hash: record.token_hash,
        platform: record.platform,
        device_name: record.device_name,
        last_used_at: record.last_used_at,
        expires_at: record.expires_at,
        created_at: record.created_at,
      });
      if (!error) return { storage: "supabase" };
      if (!isMissingMobileSchemaError(error)) {
        throw error;
      }
    }
  }

  try {
    await ensureRedisConnected(400);
    if (redisClient?.isOpen) {
      await redisClient.set(
        `${DEVICE_SESSION_REDIS_PREFIX}${record.token_hash}`,
        JSON.stringify(record),
        { EX: DEVICE_SESSION_TTL_SECS }
      );
      if (typeof redisClient.sAdd === "function") {
        await redisClient.sAdd(`${DEVICE_EMAIL_INDEX_PREFIX}${record.user_email}`, record.token_hash);
        await redisClient.expire(`${DEVICE_EMAIL_INDEX_PREFIX}${record.user_email}`, DEVICE_SESSION_TTL_SECS);
      }
      return { storage: "redis" };
    }
  } catch { }

  pruneMap(_memDeviceSessions);
  _memDeviceSessions.set(record.token_hash, {
    ...record,
    expiresAtMs: Date.parse(record.expires_at),
  });
  const set = _memEmailTokenHashes.get(record.user_email) || new Set();
  set.add(record.token_hash);
  _memEmailTokenHashes.set(record.user_email, set);
  return { storage: "memory" };
}

async function loadDeviceSessionByHash(tokenHash) {
  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.deviceSessionsReady) {
      const { data, error } = await sb
        .from("mobile_device_sessions")
        .select("id, user_email, auth_provider, token_hash, platform, device_name, last_used_at, expires_at, revoked_at, created_at")
        .eq("token_hash", tokenHash)
        .maybeSingle();
      if (!error) return data ? { record: data, storage: "supabase" } : null;
      if (!isMissingMobileSchemaError(error)) {
        throw error;
      }
    }
  }

  try {
    await ensureRedisConnected(400);
    if (redisClient?.isOpen) {
      const raw = await redisClient.get(`${DEVICE_SESSION_REDIS_PREFIX}${tokenHash}`);
      return raw ? { record: JSON.parse(raw), storage: "redis" } : null;
    }
  } catch { }

  const mem = _memDeviceSessions.get(tokenHash);
  if (!mem) return null;
  if (mem.expiresAtMs && mem.expiresAtMs <= Date.now()) {
    _memDeviceSessions.delete(tokenHash);
    return null;
  }
  return { record: mem, storage: "memory" };
}

async function markDeviceHashRevoked(tokenHash, storageHint = null) {
  const nowIso = new Date().toISOString();
  const sb = getSupabaseAdmin();
  if (sb && (!storageHint || storageHint === "supabase")) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.deviceSessionsReady) {
      const { error } = await sb
        .from("mobile_device_sessions")
        .update({ revoked_at: nowIso })
        .eq("token_hash", tokenHash)
        .is("revoked_at", null);
      if (!error) return true;
    }
  }

  try {
    await ensureRedisConnected(400);
    if (redisClient?.isOpen) {
      await redisClient.del(`${DEVICE_SESSION_REDIS_PREFIX}${tokenHash}`);
      return true;
    }
  } catch { }

  _memDeviceSessions.delete(tokenHash);
  return true;
}

/**
 * Enrolls a revocable hardware-Keychain device refresh token bound to the
 * authenticated user and their exact `authProvider` (preventing EmailOTP
 * read-only sessions from ever escalating on refresh).
 */
export async function enrollMobileDeviceSession({
  email,
  authProvider = "EmailOTP",
  platform = "ios",
  deviceName = "",
}) {
  const normEmail = normalizeEmail(email);
  if (!normEmail || !normEmail.includes("@")) {
    throw new Error("A valid email is required to enroll a mobile device.");
  }

  const rawProvider = String(authProvider || "EmailOTP").trim();
  const safeProvider =
    rawProvider === "Google" ||
    rawProvider === "Microsoft" ||
    rawProvider === "Password" ||
    rawProvider === "AppReview"
      ? rawProvider
      : "EmailOTP";

  const deviceToken = generateDeviceToken();
  const prevRevokedSec = await getEffectiveUserRevokedAt(normEmail).catch(() => 0);
  const minCreatedMs = prevRevokedSec > 0 ? (prevRevokedSec + 1) * 1000 : 0;
  const now = new Date(Math.max(Date.now(), minCreatedMs));
  const expiresAt = new Date(now.getTime() + DEVICE_SESSION_TTL_SECS * 1000);
  const record = {
    user_email: normEmail,
    auth_provider: safeProvider,
    token_hash: sha256Hex(deviceToken),
    platform: normalizePlatform(platform),
    device_name: normalizeDeviceName(deviceName),
    last_used_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
    revoked_at: null,
    created_at: now.toISOString(),
  };

  await saveDeviceSessionRecord(record);
  return {
    deviceToken,
    expiresAt: record.expires_at,
    authProvider: safeProvider,
  };
}

/**
 * Refreshes an expired web session cookie using a hardware-Keychain device
 * token: checks revocation & expiry, rotates the device token atomically,
 * and re-verifies the user live against the Supabase directory.
 */
export async function refreshMobileDeviceSession({
  deviceToken,
  res,
  clientIp = "-",
  sessionCreator = createSessionForVerifiedEmail,
}) {
  const cleanToken = typeof deviceToken === "string" ? deviceToken.trim() : "";
  if (!DEVICE_TOKEN_RE.test(cleanToken)) {
    return { success: false, message: "Invalid device credential." };
  }

  const oldHash = sha256Hex(cleanToken);
  const found = await loadDeviceSessionByHash(oldHash);
  if (!found || !found.record) {
    return { success: false, message: "Device session not found or revoked." };
  }

  const { record, storage } = found;
  if (record.revoked_at) {
    return { success: false, message: "Device session has been revoked." };
  }

  const expiresMs = Date.parse(record.expires_at || "");
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    await markDeviceHashRevoked(oldHash, storage).catch(() => { });
    return { success: false, message: "Device session has expired. Please sign in again." };
  }

  const normEmail = normalizeEmail(record.user_email);
  const createdMs = Date.parse(record.created_at || "") || 0;
  const createdSec = Math.floor(createdMs / 1000);
  try {
    const revokedAtSec = await getEffectiveUserRevokedAt(normEmail);
    if (revokedAtSec && revokedAtSec >= createdSec) {
      await markDeviceHashRevoked(oldHash, storage).catch(() => { });
      return { success: false, message: "Session was revoked by an administrator. Please sign in again." };
    }
  } catch { }

  const storedProvider =
    record.auth_provider === "Google" ||
    record.auth_provider === "Microsoft" ||
    record.auth_provider === "Password" ||
    record.auth_provider === "AppReview"
      ? record.auth_provider
      : "EmailOTP";

  // Atomically claim & revoke Supabase refresh token (CAS) or Redis token (getDel) before minting replacement to prevent concurrent replay
  let claimedInSupabase = false;
  let claimedInRedis = false;
  const remainingTtlSecs = Math.max(1, Math.ceil((expiresMs - Date.now()) / 1000));
  const redisSessionKey = `${DEVICE_SESSION_REDIS_PREFIX}${oldHash}`;

  const restoreClaimedToken_ = async () => {
    if (claimedInSupabase) {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { error: rollbackErr } = await sb
          .from("mobile_device_sessions")
          .update({ revoked_at: null })
          .eq("token_hash", oldHash);
        if (rollbackErr) console.warn("[mobileAuth] rollback failed:", rollbackErr.message);
      }
    } else if (claimedInRedis) {
      try {
        await ensureRedisConnected(400);
        if (redisClient?.isOpen) {
          await redisClient.set(redisSessionKey, JSON.stringify(record), { EX: remainingTtlSecs });
        }
      } catch (redisRollbackErr) {
        console.warn("[mobileAuth] redis rollback failed:", redisRollbackErr?.message);
      }
    }
  };

  if (storage === "supabase") {
    const sb = getSupabaseAdmin();
    if (sb) {
      const nowIso = new Date().toISOString();
      const { data: claimed, error: claimErr } = await sb
        .from("mobile_device_sessions")
        .update({ revoked_at: nowIso })
        .eq("token_hash", oldHash)
        .is("revoked_at", null)
        .gt("expires_at", nowIso)
        .select("token_hash")
        .maybeSingle();
      if (claimErr) {
        return { success: false, transient: true, message: "Unable to verify device session. Please try again." };
      }
      if (!claimed) {
        return { success: false, unauthorized: true, message: "Device session has been revoked or already rotated." };
      }
      claimedInSupabase = true;
    }
  } else if (storage === "redis") {
    try {
      await ensureRedisConnected(400);
      if (redisClient?.isOpen) {
        if (typeof redisClient.getDel === "function") {
          const rawClaimed = await redisClient.getDel(redisSessionKey);
          if (!rawClaimed) {
            return { success: false, unauthorized: true, message: "Device session has been revoked or already rotated." };
          }
          claimedInRedis = true;
        } else {
          const rawExisting = await redisClient.get(redisSessionKey);
          if (!rawExisting) {
            return { success: false, unauthorized: true, message: "Device session has been revoked or already rotated." };
          }
          const delCount = await redisClient.del(redisSessionKey);
          if (!delCount) {
            return { success: false, unauthorized: true, message: "Device session has been revoked or already rotated." };
          }
          claimedInRedis = true;
        }
      }
    } catch {
      return { success: false, transient: true, message: "Unable to verify device session. Please try again." };
    }
  }

  const authResult = await sessionCreator(normEmail, res, storedProvider, undefined, clientIp);
  if (!authResult?.success) {
    if ((claimedInSupabase || claimedInRedis) && authResult?.transient) {
      await restoreClaimedToken_();
    } else if (!claimedInSupabase && !claimedInRedis && authResult?.unauthorized) {
      await markDeviceHashRevoked(oldHash, storage).catch(() => { });
    }
    return {
      success: false,
      unauthorized: Boolean(authResult?.unauthorized),
      transient: Boolean(authResult?.transient),
      adminOtpBlocked: Boolean(authResult?.adminOtpBlocked),
      message: authResult?.message || "Account is no longer authorized.",
    };
  }

  let rotated;
  try {
    rotated = await enrollMobileDeviceSession({
      email: normEmail,
      authProvider: storedProvider,
      platform: record.platform,
      deviceName: record.device_name,
    });
  } catch (enrollErr) {
    console.warn("[mobileAuth] device session rotation enroll failed:", enrollErr?.message);
    await restoreClaimedToken_();
    return {
      success: false,
      transient: true,
      message: "Unable to rotate device session. Please try again.",
    };
  }

  if (!claimedInSupabase && !claimedInRedis) {
    await markDeviceHashRevoked(oldHash, storage).catch(() => { });
  }

  return {
    success: true,
    user: authResult.user,
    deviceToken: rotated.deviceToken,
    expiresAt: rotated.expiresAt,
  };
}

/**
 * Revokes a single device refresh token on logout.
 */
export async function revokeMobileDeviceSession({ deviceToken, expectedEmail = "" }) {
  const cleanToken = typeof deviceToken === "string" ? deviceToken.trim() : "";
  if (!DEVICE_TOKEN_RE.test(cleanToken)) {
    return { revoked: false };
  }
  const tokenHash = sha256Hex(cleanToken);
  const found = await loadDeviceSessionByHash(tokenHash);
  if (!found || !found.record) return { revoked: false };

  const cleanExpected = normalizeEmail(expectedEmail);
  if (cleanExpected && normalizeEmail(found.record.user_email) !== cleanExpected) {
    return { revoked: false };
  }

  await markDeviceHashRevoked(tokenHash, found.storage);
  return { revoked: true };
}

/**
 * Revokes all active mobile device refresh tokens for a user (e.g. on password
 * change/reset, 2FA reset, or account deletion).
 */
export async function revokeAllUserMobileDeviceSessions(email) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) return { revoked: 0 };
  const nowIso = new Date().toISOString();
  let revokedCount = 0;

  const sb = getSupabaseAdmin();
  if (sb) {
    try {
      const schema = await checkMobileSchemaStatus(sb);
      if (schema.deviceSessionsReady) {
        const { data, error } = await sb
          .from("mobile_device_sessions")
          .update({ revoked_at: nowIso })
          .eq("user_email", normEmail)
          .is("revoked_at", null)
          .select("id");
        if (!error && Array.isArray(data)) {
          revokedCount += data.length;
        }
      }
    } catch { }
  }

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen && typeof redisClient.sMembers === "function") {
      const idxKey = `${DEVICE_EMAIL_INDEX_PREFIX}${normEmail}`;
      const hashes = await redisClient.sMembers(idxKey).catch(() => []);
      if (Array.isArray(hashes) && hashes.length > 0) {
        await Promise.all(
          hashes.map((h) => redisClient.del(`${DEVICE_SESSION_REDIS_PREFIX}${h}`).catch(() => { }))
        );
        revokedCount += hashes.length;
      }
      await redisClient.del(idxKey).catch(() => { });
    }
  } catch { }

  const memHashes = _memEmailTokenHashes.get(normEmail);
  if (memHashes) {
    for (const h of memHashes) {
      if (_memDeviceSessions.delete(h)) revokedCount += 1;
    }
    _memEmailTokenHashes.delete(normEmail);
  }

  return { revoked: revokedCount };
}

/**
 * Clears in-memory mobile auth stores (used strictly in automated tests).
 */
export function _resetMobileAuthMemoryForTest() {
  _memTickets.clear();
  _memDeviceSessions.clear();
  _memEmailTokenHashes.clear();
}
