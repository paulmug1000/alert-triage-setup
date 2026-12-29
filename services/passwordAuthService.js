/**
 * ============================================================================
 * PASSWORD & AUTHENTICATOR 2FA (TOTP) AUTHENTICATION SERVICE
 * (`services/passwordAuthService.js`)
 * ============================================================================
 * Provides full Email + Password + mandatory RFC 6238 Authenticator 2FA
 * (plus 8 one-time recovery codes) for all Pulse & PMA roles:
 *   - `scrypt` password hashing (N=16384, r=8, p=1, 64-byte key, random salt)
 *   - Timing-safe anti-enumeration dummy hash verification
 *   - Dual per-IP rate limiting + per-account atomic 5-attempt lockout
 *   - Isolated `public.user_credentials` & `public.password_reset_tokens`
 *     tables (Migration 0089) with safe `system_config`/Redis/memory fallback
 *   - Anti-host-header-poisoning canonical setup/reset link generation
 *   - Inbox-compromise protection (forgot-password preserves active TOTP)
 *   - 30-day revocable trusted-browser MFA cookie (`pma_mfa_trust`)
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import crypto from "crypto";
import jwt from "jsonwebtoken";
import { getSharedMailTransporter } from "./mailTransport.js";
import { redisClient, ensureRedisConnected, withRedisTimeout } from "./redisClient.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { patchSystemConfigJsonb } from "./systemConfigAtomicService.js";
import {
  getJwtSecret,
  checkRateLimit,
  createSessionForVerifiedEmail,
  revokeSessionJti,
  revokeRequestSessionJti,
  isSessionJtiRevoked,
  isAppStoreReviewerAccount,
  getAppStoreReviewerExpectedPassword,
  isBlockedOtpRole,
  safeCompareSecret,
  appendResponseCookies,
} from "./authService.js";
import {
  getUserByEmail,
  getAllUsers,
  getCanonicalAcSheetId,
  maskResponseSheetIdsForUser,
} from "./userPermissions.js";
import {
  getEffectiveUserRevokedAt,
  recordUserRevokedAt,
} from "./sessionRevocationStore.js";
import { revokeAllUserMobileDeviceSessions } from "./mobileAuthService.js";
import { logPulseActivity } from "./pulseLogger.js";
import { logPmaActivity } from "./pmaLogger.js";
import {
  checkPasswordAuthSchemaStatus,
  isMissingPasswordAuthSchemaError,
} from "./passwordAuthSchemaStatus.js";
import {
  generateTotpSecret,
  formatTotpManualKey,
  buildTotpUri,
  verifyTotpCode,
  encryptTotpSecret,
  decryptTotpSecret,
  generateRecoveryCodes,
  verifyAndConsumeRecoveryCode,
} from "./totpUtils.js";
import {
  normalizePasswordInput,
  validatePasswordStrength,
} from "../utils/passwordPolicy.js";
import { generateQrCodeSvg } from "../utils/qrCodeSvg.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/passwordAuthService.js must never run in browser code."
  );
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SCRYPT_SALT_BYTES = 16;

const LOCKOUT_MAX_ATTEMPTS = 5;
const LOCKOUT_WINDOW_SECS = 15 * 60;
const RESET_COOLDOWN_SECS = 60;
const RESET_TOKEN_TTL_SECS = 60 * 60; // 60 minutes for self-serve setup/reset
const ADMIN_INVITE_TTL_SECS = 48 * 60 * 60; // 48 hours for admin-triggered invite
const MFA_CHALLENGE_TTL_SECS = 5 * 60;
const MFA_SETUP_TTL_SECS = 10 * 60;
const MFA_TRUST_COOKIE_NAME = "pma_mfa_trust";
const MFA_TRUST_TTL_SECS = 30 * 24 * 60 * 60;

const SYSTEM_CONFIG_CREDENTIALS_KEY = "user_credentials_fallback_v1";
const REDIS_RESET_TOKEN_PREFIX = "pma:pwd_reset_tok:";
const REDIS_RESET_COOLDOWN_PREFIX = "pma:pwd_reset_cd:";
const REDIS_PWD_ATTEMPTS_PREFIX = "pma_pwd_attempts:";
const REDIS_APP_REVIEW_ATTEMPTS_PREFIX = "pma_appreview_attempts:";
const REDIS_MFA_ATTEMPTS_PREFIX = "pma_mfa_attempts:";
const ALLOWED_PROD_ORIGIN_RE = /^https:\/\/([a-z0-9-]+\.)?pulsedashboard\.co\.uk$/i;

const GENERIC_LOGIN_ERROR =
  "Invalid email or password. First time signing in with a password? Select 'Set password' below.";
const GENERIC_RESET_MESSAGE =
  "If this email address is registered, a password setup link has been sent. Please check your inbox.";

// Bounded in-memory fallback stores (used when Supabase/Redis are unavailable in tests or pre-migration)
const MAX_MEM_ENTRIES = 1000;
const _memCredentials = new Map();
const _memResetTokens = new Map();
const _memCooldowns = new Map();
const _memAttempts = new Map();

let _dummyPasswordHashPromise = null;

function pruneMap(map) {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (v && typeof v === "object" && v.expiresAtMs && v.expiresAtMs <= now) {
      map.delete(k);
    }
  }
  while (map.size > MAX_MEM_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function sha256Hex(val) {
  return crypto.createHash("sha256").update(String(val || ""), "utf8").digest("hex");
}

function safeParseCookies(cookieHeader) {
  if (!cookieHeader) return {};
  return String(cookieHeader)
    .split(";")
    .reduce((acc, pair) => {
      const idx = pair.indexOf("=");
      if (idx === -1) return acc;
      const key = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      try {
        acc[decodeURIComponent(key)] = decodeURIComponent(val);
      } catch {
        acc[key] = val;
      }
      return acc;
    }, {});
}

function serializeCookie(name, val, options = {}) {
  let str = `${encodeURIComponent(name)}=${encodeURIComponent(val)}`;
  if (options.maxAge != null) str += `; Max-Age=${Math.floor(options.maxAge)}`;
  if (options.path) str += `; Path=${options.path}`;
  if (options.httpOnly) str += `; HttpOnly`;
  if (options.secure) str += `; Secure`;
  if (options.sameSite) str += `; SameSite=${options.sameSite}`;
  return str;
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

function replaceNamedCookie(res, cookieName, cookieStr) {
  if (!res || typeof res.setHeader !== "function") return;
  const existing = typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : null;
  const existingArr = Array.isArray(existing) ? existing : existing ? [String(existing)] : [];
  const filtered = existingArr.filter((c) => !String(c).startsWith(`${cookieName}=`));
  filtered.push(cookieStr);
  res.setHeader("Set-Cookie", filtered.length === 1 ? filtered[0] : filtered);
}

function scryptAsync(password, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

/**
 * Hashes a password with `crypto.scrypt` (N=16384, r=8, p=1, random 16-byte salt).
 * Format: `scrypt$16384$8$1$<saltB64u>$<hashB64u>`
 */
export async function hashPassword(rawPassword) {
  const normalized = normalizePasswordInput(rawPassword);
  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const derived = await scryptAsync(normalized, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

/**
 * Constant-time verification against a stored `scrypt$...` password hash.
 */
export async function verifyPasswordHash(rawPassword, storedHash) {
  if (typeof rawPassword === "string" && rawPassword.length > 1024) {
    return false;
  }
  const normalized = normalizePasswordInput(rawPassword);
  const raw = String(storedHash || "").trim();
  const parts = raw.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltB64 = parts[4];
  const hashB64 = parts[5];
  if (
    !Number.isFinite(n) ||
    !Number.isFinite(r) ||
    !Number.isFinite(p) ||
    n < 1024 ||
    n > 131072 ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 8 ||
    !saltB64 ||
    !hashB64
  ) {
    return false;
  }
  try {
    const salt = Buffer.from(saltB64, "base64url");
    const expected = Buffer.from(hashB64, "base64url");
    if (salt.length < 8 || expected.length < 16) return false;
    const derived = await scryptAsync(normalized, salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

async function getDummyPasswordHash() {
  if (!_dummyPasswordHashPromise) {
    _dummyPasswordHashPromise = hashPassword(crypto.randomBytes(24).toString("base64url"));
  }
  return _dummyPasswordHashPromise;
}

/**
 * Canonical reset/setup link base URL (strictly immune to Host header poisoning).
 */
export function getCanonicalResetBaseUrl() {
  const envUrl = String(process.env.NEXT_PUBLIC_APP_URL || "").trim().replace(/\/+$/, "");
  if (envUrl) {
    if (ALLOWED_PROD_ORIGIN_RE.test(envUrl)) {
      return envUrl;
    }
    if (
      process.env.NODE_ENV !== "production" &&
      !process.env.VERCEL &&
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(envUrl)
    ) {
      return envUrl;
    }
  }
  if (process.env.NODE_ENV !== "production" && !process.env.VERCEL) {
    return "http://localhost:3000";
  }
  return "https://app.pulsedashboard.co.uk";
}

function getMfaTrustSecret() {
  return crypto.createHash("sha256").update(`mfa_trust_v1:${getJwtSecret()}`).digest("hex");
}

function toTimestampMs(isoStr) {
  if (!isoStr) return 0;
  const ms = Date.parse(isoStr);
  return Number.isFinite(ms) ? ms : 0;
}

function toTimestampSec(isoStr) {
  if (!isoStr) return 0;
  const ms = Date.parse(isoStr);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function mintTransientMfaToken({
  email,
  tokenType,
  pwdTs = 0,
  expiresInSecs = MFA_CHALLENGE_TTL_SECS,
  minIssuedAtSec = 0,
}) {
  const jti = crypto.randomUUID();
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    jti,
    tokenType,
    email: normalizeEmail(email),
    pwdTs: Math.trunc(Number(pwdTs) || 0),
    ...(minIssuedAtSec > nowSec ? { iat: Math.trunc(minIssuedAtSec) } : {}),
  };
  return jwt.sign(payload, getJwtSecret(), {
    algorithm: "HS256",
    expiresIn: `${expiresInSecs}s`,
  });
}

async function verifyTransientMfaToken(token, expectedType) {
  if (!token || typeof token !== "string") return null;
  try {
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] });
    if (!decoded || decoded.tokenType !== expectedType || !decoded.email || !decoded.jti) {
      return null;
    }
    if (await isSessionJtiRevoked(decoded.jti)) {
      return null;
    }
    const email = normalizeEmail(decoded.email);
    const revokedAt = await getEffectiveUserRevokedAt(email);
    if (revokedAt > 0 && revokedAt > Number(decoded.iat || 0)) {
      return null;
    }
    return {
      jti: decoded.jti,
      exp: decoded.exp || null,
      iat: Number(decoded.iat || 0),
      email,
      pwdTs: Math.trunc(Number(decoded.pwdTs) || 0),
    };
  } catch {
    return null;
  }
}

function setMfaTrustCookie(res, { email, pwdMs, mfaMs, revAt = 0 }) {
  if (!res || typeof res.setHeader !== "function") return;
  const token = jwt.sign(
    {
      tokenType: "mfa_trust",
      email: normalizeEmail(email),
      pwdMs: Math.trunc(Number(pwdMs) || 0),
      mfaMs: Math.trunc(Number(mfaMs) || 0),
      revAt: Math.trunc(Number(revAt) || 0),
    },
    getMfaTrustSecret(),
    { algorithm: "HS256", expiresIn: `${MFA_TRUST_TTL_SECS}s` }
  );
  const useSecure = process.env.NODE_ENV === "production" && !isLocalHttpRes(res);
  const cookieStr = serializeCookie(MFA_TRUST_COOKIE_NAME, token, {
    httpOnly: true,
    secure: useSecure,
    sameSite: "Lax",
    path: "/",
    maxAge: MFA_TRUST_TTL_SECS,
  });
  replaceNamedCookie(res, MFA_TRUST_COOKIE_NAME, cookieStr);
}

export function clearMfaTrustCookie(res) {
  if (!res || typeof res.setHeader !== "function") return;
  const useSecure = process.env.NODE_ENV === "production" && !isLocalHttpRes(res);
  const cookieStr = serializeCookie(MFA_TRUST_COOKIE_NAME, "", {
    httpOnly: true,
    secure: useSecure,
    sameSite: "Lax",
    path: "/",
    maxAge: 0,
  });
  replaceNamedCookie(res, MFA_TRUST_COOKIE_NAME, cookieStr);
}

async function isTrustedMfaBrowser(req, email, cred) {
  if (!req?.headers?.cookie || !cred?.totp_enabled) return false;
  const cookies = safeParseCookies(req.headers.cookie);
  const token = cookies[MFA_TRUST_COOKIE_NAME];
  if (!token) return false;
  try {
    const decoded = jwt.verify(token, getMfaTrustSecret(), { algorithms: ["HS256"] });
    if (!decoded || decoded.tokenType !== "mfa_trust") return false;
    const normEmail = normalizeEmail(email);
    if (normalizeEmail(decoded.email) !== normEmail) return false;

    const currentPwdMs = toTimestampMs(cred.password_updated_at);
    const currentMfaMs = toTimestampMs(cred.totp_verified_at);
    if (Number(decoded.pwdMs || 0) !== currentPwdMs) return false;
    if (Number(decoded.mfaMs || 0) !== currentMfaMs) return false;

    const revokedAt = await getEffectiveUserRevokedAt(normEmail);
    if (Number(decoded.revAt || 0) !== Number(revokedAt || 0)) {
      return false;
    }
    if (revokedAt > 0 && Number(decoded.iat || 0) < revokedAt) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// LOCKOUT & COOLDOWN HELPERS (Redis atomic Lua + in-memory fallback)
// ============================================================================

const INCR_WITH_TTL_LUA = `
  local c = redis.call('INCR', KEYS[1])
  if c == 1 then
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  end
  return c
`;

async function getAttemptCount(prefix, email) {
  const norm = normalizeEmail(email);
  const key = `${prefix}${norm}`;
  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      const raw = await withRedisTimeout(() => redisClient.get(key), 1500, "auth_attempts_get");
      return parseInt(raw || "0", 10) || 0;
    }
  } catch { }
  const entry = _memAttempts.get(key);
  if (!entry || entry.expiresAtMs <= Date.now()) {
    _memAttempts.delete(key);
    return 0;
  }
  return entry.count || 0;
}

async function incrementAttemptCount(prefix, email, ttlSecs = LOCKOUT_WINDOW_SECS) {
  const norm = normalizeEmail(email);
  const key = `${prefix}${norm}`;
  const ttl = Math.max(60, Math.trunc(Number(ttlSecs) || LOCKOUT_WINDOW_SECS));
  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      if (typeof redisClient.eval === "function") {
        const count = Number(
          await redisClient.eval(INCR_WITH_TTL_LUA, {
            keys: [key],
            arguments: [String(ttl)],
          })
        );
        if (Number.isFinite(count) && count > 0) return count;
      }
      const c = await redisClient.incr(key);
      if (c === 1) await redisClient.expire(key, ttl);
      return c;
    }
  } catch { }
  pruneMap(_memAttempts);
  const now = Date.now();
  const prev = _memAttempts.get(key);
  if (!prev || prev.expiresAtMs <= now) {
    _memAttempts.set(key, { count: 1, expiresAtMs: now + ttl * 1000 });
    return 1;
  }
  prev.count += 1;
  return prev.count;
}

async function clearAttemptCount(prefix, email) {
  const norm = normalizeEmail(email);
  const key = `${prefix}${norm}`;
  _memAttempts.delete(key);
  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      await redisClient.del(key).catch(() => { });
    }
  } catch { }
}

async function checkAndSetResetCooldown(email, clientIp = "") {
  const norm = normalizeEmail(email);
  const ipKey = String(clientIp || "anon").trim().toLowerCase().slice(0, 64);
  const key = `${REDIS_RESET_COOLDOWN_PREFIX}${norm}:${ipKey}`;
  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      const setRes = await redisClient.set(key, "1", { NX: true, EX: RESET_COOLDOWN_SECS });
      if (setRes !== "OK") {
        const ttl = await redisClient.ttl(key);
        return { allowed: false, waitSecs: ttl > 0 ? ttl : RESET_COOLDOWN_SECS };
      }
      return { allowed: true, waitSecs: 0 };
    }
  } catch { }
  pruneMap(_memCooldowns);
  const now = Date.now();
  const entry = _memCooldowns.get(key);
  if (entry && entry.expiresAtMs > now) {
    return { allowed: false, waitSecs: Math.max(1, Math.ceil((entry.expiresAtMs - now) / 1000)) };
  }
  _memCooldowns.set(key, { expiresAtMs: now + RESET_COOLDOWN_SECS * 1000 });
  return { allowed: true, waitSecs: 0 };
}

// ============================================================================
// CREDENTIALS & RESET TOKEN REPOSITORY (Migration 0089 + safe fallbacks)
// ============================================================================

function emptyCredentialRow(email) {
  return {
    user_email: normalizeEmail(email),
    password_hash: "",
    password_updated_at: null,
    totp_secret_encrypted: "",
    totp_pending_secret_encrypted: "",
    totp_enabled: false,
    totp_verified_at: null,
    recovery_code_hashes: [],
    last_totp_step: 0,
  };
}

function sanitizeCredentialRecord(row, fallbackEmail = "") {
  const email = normalizeEmail(row?.user_email || fallbackEmail);
  return {
    user_email: email,
    password_hash: String(row?.password_hash || ""),
    password_updated_at: row?.password_updated_at || null,
    totp_secret_encrypted: String(row?.totp_secret_encrypted || ""),
    totp_pending_secret_encrypted: String(row?.totp_pending_secret_encrypted || ""),
    totp_enabled: Boolean(row?.totp_enabled),
    totp_verified_at: row?.totp_verified_at || null,
    recovery_code_hashes: Array.isArray(row?.recovery_code_hashes)
      ? row.recovery_code_hashes
      : [],
    last_totp_step: Number(row?.last_totp_step || 0) || 0,
  };
}

async function loadFallbackCredentialsMap(sb) {
  if (!sb) return null;
  const { data, error } = await sb
    .from("system_config")
    .select("value")
    .eq("key", SYSTEM_CONFIG_CREDENTIALS_KEY)
    .maybeSingle();
  if (error) return null;
  return data?.value && typeof data.value === "object" ? data.value : {};
}

async function loadCredentialRecord(email) {
  const norm = normalizeEmail(email);
  if (!norm) return null;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.credentialsReady) {
        const { data, error } = await sb
          .from("user_credentials")
          .select(
            "user_email, password_hash, password_updated_at, totp_secret_encrypted, totp_pending_secret_encrypted, totp_enabled, totp_verified_at, recovery_code_hashes, last_totp_step"
          )
          .eq("user_email", norm)
          .maybeSingle();
        if (!error && data) {
          return { record: sanitizeCredentialRecord(data, norm), storage: "supabase" };
        }
        if (error && !isMissingPasswordAuthSchemaError(error)) {
          throw new Error(`Failed loading credentials: ${error.message}`);
        }
        // Check legacy system_config fallback once for seamless post-0089 auto-migration
        const fallbackMap = await loadFallbackCredentialsMap(sb);
        if (fallbackMap && fallbackMap[norm]) {
          const migrated = sanitizeCredentialRecord(fallbackMap[norm], norm);
          const { error: migErr } = await sb
            .from("user_credentials")
            .upsert(migrated, { onConflict: "user_email" });
          if (!migErr) {
            await patchSystemConfigJsonb({
              supabase: sb,
              key: SYSTEM_CONFIG_CREDENTIALS_KEY,
              topPatch: { [norm]: null },
              updatedBy: "passwordAuthService",
            }).catch(() => { });
            return { record: migrated, storage: "supabase" };
          }
          return { record: migrated, storage: "system_config" };
        }
        return null;
      }

      const fallbackMap = await loadFallbackCredentialsMap(sb);
      if (fallbackMap && fallbackMap[norm]) {
        return { record: sanitizeCredentialRecord(fallbackMap[norm], norm), storage: "system_config" };
      }
      return null;
    }
  }

  const mem = _memCredentials.get(norm);
  return mem ? { record: sanitizeCredentialRecord(mem, norm), storage: "memory" } : null;
}

async function saveCredentialRecord(record) {
  const clean = sanitizeCredentialRecord(record);
  const norm = clean.user_email;
  if (!norm) throw new Error("Credential email is required.");

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.credentialsReady) {
        const { error } = await sb
          .from("user_credentials")
          .upsert(clean, { onConflict: "user_email" });
        if (!error) {
          return { record: clean, storage: "supabase" };
        }
        if (!isMissingPasswordAuthSchemaError(error)) {
          throw new Error(`Failed saving credentials: ${error.message}`);
        }
      }

      const patchRes = await patchSystemConfigJsonb({
        supabase: sb,
        key: SYSTEM_CONFIG_CREDENTIALS_KEY,
        topPatch: { [norm]: clean },
        updatedBy: "passwordAuthService",
      });
      if (!patchRes.ok) {
        throw new Error(
          `Failed saving credentials fallback: ${patchRes.error?.message || "unknown error"}`
        );
      }
      return { record: clean, storage: "system_config" };
    }
  }

  pruneMap(_memCredentials);
  _memCredentials.set(norm, { ...clean });
  return { record: clean, storage: "memory" };
}

export async function deleteUserPasswordCredentials(email) {
  const norm = normalizeEmail(email);
  if (!norm) return;
  _memCredentials.delete(norm);

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.credentialsReady) {
        const { error } = await sb
          .from("user_credentials")
          .delete()
          .eq("user_email", norm);
        if (error && !isMissingPasswordAuthSchemaError(error)) {
          console.warn("[passwordAuthService] user_credentials delete warning:", error.message);
        }
      }
      if (schema.resetTokensReady) {
        const { error: tokDelErr } = await sb
          .from("password_reset_tokens")
          .delete()
          .eq("user_email", norm);
        if (tokDelErr && !isMissingPasswordAuthSchemaError(tokDelErr)) {
          console.warn("[passwordAuthService] password_reset_tokens delete warning:", tokDelErr.message);
        }
      }
      const fallbackMap = await loadFallbackCredentialsMap(sb);
      if (fallbackMap && Object.prototype.hasOwnProperty.call(fallbackMap, norm)) {
        const patchRes = await patchSystemConfigJsonb({
          supabase: sb,
          key: SYSTEM_CONFIG_CREDENTIALS_KEY,
          nestedDeletes: { "": [norm] },
          updatedBy: "passwordAuthService",
        });
        if (!patchRes.ok) {
          console.warn(
            "[passwordAuthService] credentials fallback cleanup warning:",
            patchRes.error?.message || "unknown error"
          );
        }
      }
    }
  }
}

async function patchCredentialColumns(email, patch) {
  const norm = normalizeEmail(email);
  if (!norm || !patch || typeof patch !== "object") return false;
  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.credentialsReady) {
        const { data, error } = await sb
          .from("user_credentials")
          .update(patch)
          .eq("user_email", norm)
          .select("user_email")
          .maybeSingle();
        if (!error && data) return true;
        if (error && !isMissingPasswordAuthSchemaError(error)) {
          throw new Error(`Failed updating credentials: ${error.message}`);
        }
      }
    }
  }
  const existing = await loadCredentialRecord(norm);
  if (!existing?.record) return false;
  await saveCredentialRecord({ ...existing.record, ...patch, user_email: norm });
  return true;
}

async function claimTotpStepAtomically_(email, matchedStep) {
  const norm = normalizeEmail(email);
  const step = Math.trunc(Number(matchedStep) || 0);
  if (!norm || step <= 0) return false;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.credentialsReady) {
        const { data, error } = await sb
          .from("user_credentials")
          .update({ last_totp_step: step })
          .eq("user_email", norm)
          .lt("last_totp_step", step)
          .select("user_email, last_totp_step")
          .maybeSingle();
        if (!error) return Boolean(data);
        if (!isMissingPasswordAuthSchemaError(error)) {
          throw new Error(`Failed claiming TOTP step: ${error.message}`);
        }
      }
    }
  }

  const mem = _memCredentials.get(norm);
  if (mem) {
    if (Number(mem.last_totp_step || 0) >= step) return false;
    _memCredentials.set(norm, { ...mem, last_totp_step: step });
    return true;
  }

  const loaded = await loadCredentialRecord(norm);
  if (!loaded?.record || Number(loaded.record.last_totp_step || 0) >= step) return false;
  await saveCredentialRecord({ ...loaded.record, last_totp_step: step });
  return true;
}

async function consumeRecoveryCodeAtomically_(email, rawCode) {
  const norm = normalizeEmail(email);
  if (!norm) return { matched: false, remainingHashes: [] };

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.credentialsReady) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const { data: row, error: readErr } = await sb
            .from("user_credentials")
            .select("user_email, recovery_code_hashes, updated_at")
            .eq("user_email", norm)
            .maybeSingle();
          if (readErr) {
            if (isMissingPasswordAuthSchemaError(readErr)) break;
            throw new Error(`Failed reading recovery codes: ${readErr.message}`);
          }
          if (!row) return { matched: false, remainingHashes: [] };
          const recRes = verifyAndConsumeRecoveryCode(rawCode, row.recovery_code_hashes);
          if (!recRes.matched) return { matched: false, remainingHashes: Array.isArray(row.recovery_code_hashes) ? row.recovery_code_hashes : [] };
          let q = sb
            .from("user_credentials")
            .update({ recovery_code_hashes: recRes.nextRecords })
            .eq("user_email", norm);
          if (row.updated_at) q = q.eq("updated_at", row.updated_at);
          const { data: updated, error: updErr } = await q.select("user_email").maybeSingle();
          if (updErr) {
            if (isMissingPasswordAuthSchemaError(updErr)) break;
            throw new Error(`Failed consuming recovery code: ${updErr.message}`);
          }
          if (updated) return { matched: true, remainingHashes: recRes.nextRecords };
        }
        return { matched: false, remainingHashes: [] };
      }
    }
  }

  const loaded = await loadCredentialRecord(norm);
  if (!loaded?.record) return { matched: false, remainingHashes: [] };
  const recRes = verifyAndConsumeRecoveryCode(rawCode, loaded.record.recovery_code_hashes);
  if (!recRes.matched) return { matched: false, remainingHashes: loaded.record.recovery_code_hashes };
  if (loaded.storage === "memory") {
    _memCredentials.set(norm, { ...loaded.record, recovery_code_hashes: recRes.nextRecords });
  } else {
    await saveCredentialRecord({ ...loaded.record, recovery_code_hashes: recRes.nextRecords });
  }
  return { matched: true, remainingHashes: recRes.nextRecords };
}

export async function getUsersCredentialSummaryMap(emails = []) {
  const wanted = Array.from(
    new Set((Array.isArray(emails) ? emails : []).map(normalizeEmail).filter(Boolean))
  );
  const summary = {};
  for (const e of wanted) {
    summary[e] = { hasPassword: false, totpEnabled: false };
  }
  if (wanted.length === 0) return summary;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      let loadedFromTable = false;
      if (schema.credentialsReady) {
        const { data, error } = await sb
          .from("user_credentials")
          .select("user_email, password_hash, totp_enabled")
          .in("user_email", wanted);
        if (!error && Array.isArray(data)) {
          loadedFromTable = true;
          for (const row of data) {
            const norm = normalizeEmail(row.user_email);
            if (!norm) continue;
            summary[norm] = {
              hasPassword: Boolean(row.password_hash),
              totpEnabled: Boolean(row.totp_enabled),
            };
          }
        }
      }
      if (!loadedFromTable) {
        const fallbackMap = await loadFallbackCredentialsMap(sb);
        if (fallbackMap && typeof fallbackMap === "object") {
          for (const e of wanted) {
            const row = fallbackMap[e];
            if (!row) continue;
            if (!summary[e].hasPassword && row.password_hash) {
              summary[e].hasPassword = true;
            }
            if (!summary[e].totpEnabled && row.totp_enabled) {
              summary[e].totpEnabled = true;
            }
          }
        }
      }
      return summary;
    }
  }

  for (const e of wanted) {
    const mem = _memCredentials.get(e);
    if (mem) {
      summary[e] = {
        hasPassword: Boolean(mem.password_hash),
        totpEnabled: Boolean(mem.totp_enabled),
      };
    }
  }
  return summary;
}

async function storeResetTokenRecord({ email, tokenHash, purpose, ttlSecs, clientIp }) {
  const norm = normalizeEmail(email);
  const nowMs = Date.now();
  const expiresAtIso = new Date(nowMs + ttlSecs * 1000).toISOString();
  const record = {
    user_email: norm,
    token_hash: tokenHash,
    purpose: purpose === "admin_invite" ? "admin_invite" : "setup_or_reset",
    expires_at: expiresAtIso,
    used_at: null,
    requested_ip: String(clientIp || "").slice(0, 80),
  };

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.resetTokensReady) {
        // Invalidate any prior unused tokens for this email
        const { error: invalidateErr } = await sb
          .from("password_reset_tokens")
          .update({ used_at: new Date(nowMs).toISOString() })
          .eq("user_email", norm)
          .is("used_at", null);
        if (invalidateErr && !isMissingPasswordAuthSchemaError(invalidateErr)) {
          console.warn("[passwordAuthService] old reset token invalidate warning:", invalidateErr.message);
        }
        const { error: insErr } = await sb
          .from("password_reset_tokens")
          .insert(record);
        if (!insErr) return { storage: "supabase" };
        if (!isMissingPasswordAuthSchemaError(insErr)) {
          throw new Error(`Failed storing password reset token: ${insErr.message}`);
        }
      }
    }
  }

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      const emailPointerKey = `${REDIS_RESET_TOKEN_PREFIX}by_email:${norm}`;
      const prevHash = await redisClient.get(emailPointerKey).catch(() => null);
      if (prevHash && prevHash !== tokenHash) {
        await redisClient.del(`${REDIS_RESET_TOKEN_PREFIX}${prevHash}`).catch(() => { });
      }
      await Promise.all([
        redisClient.set(
          `${REDIS_RESET_TOKEN_PREFIX}${tokenHash}`,
          JSON.stringify(record),
          { EX: ttlSecs }
        ),
        redisClient.set(emailPointerKey, tokenHash, { EX: ttlSecs }),
      ]);
      return { storage: "redis" };
    }
  } catch { }

  pruneMap(_memResetTokens);
  for (const [k, v] of _memResetTokens.entries()) {
    if (v.user_email === norm && !v.used_at) {
      _memResetTokens.delete(k);
    }
  }
  _memResetTokens.set(tokenHash, { ...record, expiresAtMs: nowMs + ttlSecs * 1000 });
  return { storage: "memory" };
}

async function loadResetTokenRecord(tokenHash) {
  if (!/^[a-f0-9]{64}$/.test(String(tokenHash || ""))) return null;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.resetTokensReady) {
        const { data, error } = await sb
          .from("password_reset_tokens")
          .select("id, user_email, token_hash, purpose, expires_at, used_at")
          .eq("token_hash", tokenHash)
          .maybeSingle();
        if (!error && data) return { record: data, storage: "supabase" };
        if (error && !isMissingPasswordAuthSchemaError(error)) {
          throw new Error(`Failed reading password reset token: ${error.message}`);
        }
      }
    }
  }

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      const raw = await redisClient.get(`${REDIS_RESET_TOKEN_PREFIX}${tokenHash}`);
      return raw ? { record: JSON.parse(raw), storage: "redis" } : null;
    }
  } catch { }

  const mem = _memResetTokens.get(tokenHash);
  if (!mem) return null;
  if (mem.expiresAtMs && mem.expiresAtMs <= Date.now()) {
    _memResetTokens.delete(tokenHash);
    return null;
  }
  return { record: mem, storage: "memory" };
}

async function consumeResetTokenRecord(tokenHash) {
  if (!/^[a-f0-9]{64}$/.test(String(tokenHash || ""))) return null;
  const nowIso = new Date().toISOString();

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schema = await checkPasswordAuthSchemaStatus(sb);
      if (schema.resetTokensReady) {
        const { data, error } = await sb
          .from("password_reset_tokens")
          .update({ used_at: nowIso })
          .eq("token_hash", tokenHash)
          .is("used_at", null)
          .gt("expires_at", nowIso)
          .select("id, user_email, token_hash, purpose, expires_at, used_at")
          .maybeSingle();
        if (!error && data) return data;
        if (error && !isMissingPasswordAuthSchemaError(error)) {
          throw new Error(`Failed consuming password reset token: ${error.message}`);
        }
      }
    }
  }

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      let raw = null;
      if (typeof redisClient.getDel === "function") {
        raw = await redisClient.getDel(`${REDIS_RESET_TOKEN_PREFIX}${tokenHash}`);
      } else {
        raw = await redisClient.get(`${REDIS_RESET_TOKEN_PREFIX}${tokenHash}`);
        if (raw) await redisClient.del(`${REDIS_RESET_TOKEN_PREFIX}${tokenHash}`).catch(() => { });
      }
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed.used_at || Date.parse(parsed.expires_at || "") <= Date.now()) return null;
      return parsed;
    }
  } catch { }

  const mem = _memResetTokens.get(tokenHash);
  _memResetTokens.delete(tokenHash);
  if (!mem || mem.used_at || (mem.expiresAtMs && mem.expiresAtMs <= Date.now())) {
    return null;
  }
  return mem;
}

// ============================================================================
// EMAIL HELPERS
// ============================================================================

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function maskEmailForUi(email) {
  const norm = normalizeEmail(email);
  const [local, domain] = norm.split("@");
  if (!local || !domain) return norm;
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

async function sendSecurityEmail({ to, subject, text, html }) {
  const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
  const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
  if (!emailPass) {
    if (process.env.NODE_ENV !== "production" && !process.env.VERCEL) {
      console.log(`[DEV SECURITY EMAIL] To: ${to} | Subject: ${subject}`);
    }
    return { sent: false, reason: "smtp_unconfigured" };
  }
  try {
    const transporter = getSharedMailTransporter({ user: emailUser, pass: emailPass });
    await transporter.sendMail({
      from: `"Pulse" <${emailUser}>`,
      to,
      subject,
      text,
      html,
    });
    return { sent: true };
  } catch (err) {
    console.error("[passwordAuthService] Email dispatch error:", err?.message || err);
    return { sent: false, reason: "smtp_error" };
  }
}

function buildBrandedEmailHtml({ heading, bodyHtml, footerNote = "" }) {
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #1e293b;">
      <h2 style="color: #0047AB; border-bottom: 2px solid #f1f5f9; padding-bottom: 10px; margin-top: 0;">${escapeHtml(heading)}</h2>
      ${bodyHtml}
      <p style="font-size: 15px; line-height: 1.5; margin-top: 28px;">Thanks,<br><strong>The Pulse team</strong></p>
      <div style="margin-top: 32px; padding-top: 16px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; line-height: 1.6;">
        ${footerNote ? `<p style="margin: 0 0 6px 0;">${escapeHtml(footerNote)}</p>` : ""}
        <p style="margin: 0;">&copy; ${new Date().getFullYear()} Thrive Organisational Consulting Ltd. All rights reserved.</p>
        <p style="margin: 4px 0 0 0;">This is an automated security message. Replies to this mailbox are unmonitored.</p>
      </div>
    </div>
  `;
}

// ============================================================================
// PORTAL HOLDING-GATE HYDRATION HELPER
// ============================================================================

export async function enrichAuthenticatedUserWithInitialSetup(req, res, user) {
  if (!user) return user;
  try {
    const assigned = Array.isArray(user.assignedClients) ? user.assignedClients : [];
    if (assigned.length === 1 && assigned[0] && assigned[0] !== "*") {
      const singleClient = String(assigned[0]).trim();
      const normKey = `pulse:setup:${singleClient.toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`;
      await ensureRedisConnected(300).catch(() => false);
      const rawSetup = redisClient?.isOpen ? await redisClient.get(normKey).catch(() => null) : null;
      const parsedSetup = rawSetup ? JSON.parse(rawSetup) : null;
      if (parsedSetup?.setupMode === true && parsedSetup?.pulseLive !== true) {
        const { getClientSetupStatusForPortal } = await import("./setupService.js");
        const initialSetupStatus = await getClientSetupStatusForPortal({
          clientName: singleClient,
          masterSheetId: parsedSetup.masterSheetId || "",
          sessionUser: user,
        });
        if (initialSetupStatus?.setupMode === true && initialSetupStatus?.pulseLive !== true) {
          const maskedStatus = maskResponseSheetIdsForUser(initialSetupStatus, user);
          return {
            ...user,
            initialSetupClient: {
              clientName: singleClient,
              setupMode: true,
              pulseLive: false,
              setupStatus: maskedStatus,
            },
            initialSetupStatus: maskedStatus,
          };
        }
      }
    }
  } catch { }
  return user;
}

// ============================================================================
// AUTH FLOWS
// ============================================================================

export async function loginWithPassword({ email, password, req = null, res = null, clientIp = "-" }) {
  const normEmail = normalizeEmail(email);
  const rawPassword = typeof password === "string" ? password : "";
  if (!normEmail || !rawPassword) {
    return { success: false, status: 400, message: "Email address and password are required." };
  }
  if (rawPassword.length > 1024) {
    return { success: false, status: 401, message: GENERIC_LOGIN_ERROR };
  }

  if (clientIp && clientIp !== "-") {
    const ipRl = await checkRateLimit("pwd_login_ip", clientIp, 15, LOCKOUT_WINDOW_SECS);
    if (!ipRl.allowed) {
      return {
        success: false,
        status: 429,
        message: "Too many sign-in attempts from this IP. Please try again in 15 minutes.",
      };
    }
  }

  const isReviewerAttempt =
    process.env.APP_STORE_REVIEW_ENABLED === "true" &&
    Boolean(getAppStoreReviewerExpectedPassword()) &&
    isAppStoreReviewerAccount(normEmail);
  const attemptsPrefix = isReviewerAttempt
    ? REDIS_APP_REVIEW_ATTEMPTS_PREFIX
    : REDIS_PWD_ATTEMPTS_PREFIX;

  const priorAttempts = await getAttemptCount(attemptsPrefix, normEmail);
  if (priorAttempts >= LOCKOUT_MAX_ATTEMPTS) {
    return {
      success: false,
      status: 429,
      locked: true,
      message: "Too many failed sign-in attempts. Please wait 15 minutes or reset your password.",
    };
  }

  const acId = getCanonicalAcSheetId();
  let user = null;
  try {
    user = await getUserByEmail(normEmail, null, acId, true);
  } catch (err) {
    console.warn("[passwordAuthService] Directory lookup warning:", err?.message || err);
  }

  // App Store / Play Store reviewer sandbox direct sign-in (skips 2FA, strictly read-only, never staff roles)
  const expectedReviewerPassword = getAppStoreReviewerExpectedPassword();
  if (isReviewerAttempt && expectedReviewerPassword) {
    // Timing guard so reviewer response latency matches standard scrypt verification
    await verifyPasswordHash("dummy-reviewer-timing-guard", await getDummyPasswordHash());
    const rolePermitted = Boolean(
      user && user.status !== "Suspended" && !user.isAdmin && !isBlockedOtpRole(user.role)
    );
    const pwdMatches = safeCompareSecret(
      normalizePasswordInput(rawPassword),
      normalizePasswordInput(expectedReviewerPassword)
    );

    if (!rolePermitted || !pwdMatches) {
      const attempts = await incrementAttemptCount(REDIS_APP_REVIEW_ATTEMPTS_PREFIX, normEmail);
      const locked = attempts >= LOCKOUT_MAX_ATTEMPTS;
      logPulseActivity(null, {
        clientName: "System",
        category: "AUTH",
        action: locked ? "AUTH_LOCKED" : "LOGIN_FAILED",
        summary: locked
          ? `App Review sign-in locked for ${normEmail} (${attempts} failed attempts)`
          : `Failed App Review sign-in for ${normEmail} (attempt ${attempts}/${LOCKOUT_MAX_ATTEMPTS})`,
        details: { email: normEmail, provider: "AppReview", attempt: attempts, ip: clientIp },
        user: normEmail,
      }).catch(() => { });
      return {
        success: false,
        status: locked ? 429 : 401,
        locked,
        message: locked
          ? "Too many failed sign-in attempts. Please wait 15 minutes before trying again."
          : GENERIC_LOGIN_ERROR,
      };
    }

    await clearAttemptCount(REDIS_APP_REVIEW_ATTEMPTS_PREFIX, normEmail);
    const sessionRes = await createSessionForVerifiedEmail(normEmail, res, "AppReview", acId, clientIp);
    if (!sessionRes.success) {
      return {
        success: false,
        status: sessionRes.transient ? 503 : 401,
        message: sessionRes.message,
      };
    }
    return {
      success: true,
      step: "authenticated",
      user: sessionRes.user,
      message: "Login successful",
    };
  }

  let credEntry = null;
  if (user && user.status !== "Suspended") {
    credEntry = await loadCredentialRecord(normEmail);
  }

  const cred = credEntry?.record || null;
  const hashToCheck = cred?.password_hash || (await getDummyPasswordHash());
  const passwordMatches = await verifyPasswordHash(rawPassword, hashToCheck);

  if (!user || user.status === "Suspended" || !cred?.password_hash || !passwordMatches) {
    const attempts = await incrementAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
    const locked = attempts >= LOCKOUT_MAX_ATTEMPTS;
    logPulseActivity(null, {
      clientName: "System",
      category: "AUTH",
      action: locked ? "AUTH_LOCKED" : "LOGIN_FAILED",
      summary: locked
        ? `Password sign-in locked for ${normEmail} (${attempts} failed attempts)`
        : `Failed password sign-in for ${normEmail} (attempt ${attempts}/${LOCKOUT_MAX_ATTEMPTS})`,
      details: { email: normEmail, provider: "Password", attempt: attempts, ip: clientIp },
      user: normEmail,
    }).catch(() => { });

    return {
      success: false,
      status: locked ? 429 : 401,
      locked,
      message: locked
        ? "Too many failed sign-in attempts. Please wait 15 minutes or reset your password."
        : GENERIC_LOGIN_ERROR,
    };
  }

  await clearAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
  const pwdTs = toTimestampSec(cred.password_updated_at);

  // If password is set but authenticator 2FA hasn't been enrolled yet, require enrollment first
  if (!cred.totp_enabled || !cred.totp_secret_encrypted) {
    const setupToken = mintTransientMfaToken({
      email: normEmail,
      tokenType: "mfa_setup",
      pwdTs,
      expiresInSecs: MFA_SETUP_TTL_SECS,
    });
    const mfaPrep = await preparePendingTotpEnrollment(cred, normEmail, { reusePending: true });
    return {
      success: true,
      step: "mfa_setup",
      email: normEmail,
      setupToken,
      qrSvg: mfaPrep.qrSvg,
      manualKey: mfaPrep.manualKey,
      message: "Set up your authenticator app to finish signing in.",
    };
  }

  // Honor 30-day trusted-browser cookie when valid and not invalidated by password/MFA/revocation change
  if (req && (await isTrustedMfaBrowser(req, normEmail, cred))) {
    const curRev = await getEffectiveUserRevokedAt(normEmail);
    const sessionRes = await createSessionForVerifiedEmail(normEmail, res, "Password", acId, clientIp, {
      minIssuedAtSec: curRev > 0 ? curRev + 1 : 0,
    });
    if (!sessionRes.success) {
      return { success: false, status: sessionRes.transient ? 503 : 401, message: sessionRes.message };
    }
    return {
      success: true,
      step: "authenticated",
      user: sessionRes.user,
      message: "Login successful",
    };
  }

  const challengeToken = mintTransientMfaToken({
    email: normEmail,
    tokenType: "mfa_challenge",
    pwdTs,
    expiresInSecs: MFA_CHALLENGE_TTL_SECS,
  });

  return {
    success: true,
    step: "mfa_challenge",
    email: normEmail,
    challengeToken,
    message: "Enter the 6-digit code from your authenticator app.",
  };
}

export async function verifyPasswordMfa({
  challengeToken,
  code,
  useRecoveryCode = false,
  rememberDevice = false,
  res = null,
  clientIp = "-",
}) {
  if (clientIp && clientIp !== "-") {
    const ipRl = await checkRateLimit("pwd_mfa_ip", clientIp, 20, LOCKOUT_WINDOW_SECS);
    if (!ipRl.allowed) {
      return {
        success: false,
        status: 429,
        message: "Too many verification attempts from this IP. Please try again in 15 minutes.",
      };
    }
  }

  const tokenData = await verifyTransientMfaToken(challengeToken, "mfa_challenge");
  if (!tokenData) {
    return {
      success: false,
      status: 401,
      expired: true,
      message: "Your sign-in session expired. Please enter your email and password again.",
    };
  }

  const normEmail = tokenData.email;
  const priorAttempts = await getAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
  if (priorAttempts >= LOCKOUT_MAX_ATTEMPTS) {
    return {
      success: false,
      status: 429,
      locked: true,
      message: "Too many failed verification attempts. Please wait 15 minutes before trying again.",
    };
  }

  const acId = getCanonicalAcSheetId();
  const user = await getUserByEmail(normEmail, null, acId, true);
  if (!user || user.status === "Suspended") {
    return {
      success: false,
      status: 401,
      message: "This account is not authorized to access Pulse or has been suspended.",
    };
  }

  const credEntry = await loadCredentialRecord(normEmail);
  const cred = credEntry?.record;
  if (!cred || !cred.totp_enabled || !cred.totp_secret_encrypted) {
    return {
      success: false,
      status: 401,
      expired: true,
      message: "Two-factor setup is required. Please sign in again.",
    };
  }

  if (toTimestampSec(cred.password_updated_at) !== tokenData.pwdTs) {
    return {
      success: false,
      status: 401,
      expired: true,
      message: "Your password was updated. Please sign in again.",
    };
  }

  let verified = false;
  let usedRecovery = false;
  let remainingRecoveryCount = cred.recovery_code_hashes.length;

  if (useRecoveryCode) {
    const recAtomic = await consumeRecoveryCodeAtomically_(normEmail, code);
    if (recAtomic.matched) {
      verified = true;
      usedRecovery = true;
      remainingRecoveryCount = recAtomic.remainingHashes.length;
    }
  } else {
    const secret = decryptTotpSecret(cred.totp_secret_encrypted, normEmail);
    const totpRes = verifyTotpCode(secret, code, {
      lastUsedStep: cred.last_totp_step,
    });
    if (totpRes.valid) {
      const claimed = await claimTotpStepAtomically_(normEmail, totpRes.matchedStep);
      if (!claimed) {
        return {
          success: false,
          status: 401,
          message: "This code has already been used. Wait for the next 6-digit code in your authenticator app.",
        };
      }
      verified = true;
    } else if (totpRes.replayed) {
      return {
        success: false,
        status: 401,
        message: "This code has already been used. Wait for the next 6-digit code in your authenticator app.",
      };
    }
  }

  if (!verified) {
    const attempts = await incrementAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
    const remaining = Math.max(0, LOCKOUT_MAX_ATTEMPTS - attempts);
    logPulseActivity(null, {
      clientName: "System",
      category: "AUTH",
      action: attempts >= LOCKOUT_MAX_ATTEMPTS ? "AUTH_LOCKED" : "LOGIN_FAILED",
      summary: `Failed 2FA verification for ${normEmail} (attempt ${attempts}/${LOCKOUT_MAX_ATTEMPTS})`,
      details: { email: normEmail, provider: "Password", usedRecoveryCode: Boolean(useRecoveryCode), ip: clientIp },
      user: normEmail,
    }).catch(() => { });

    return {
      success: false,
      status: attempts >= LOCKOUT_MAX_ATTEMPTS ? 429 : 401,
      locked: attempts >= LOCKOUT_MAX_ATTEMPTS,
      message:
        remaining > 0
          ? `Invalid ${useRecoveryCode ? "recovery" : "verification"} code. You have ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`
          : "Too many failed verification attempts. Please wait 15 minutes before trying again.",
    };
  }

  await Promise.all([
    clearAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail),
    revokeSessionJti(tokenData.jti, tokenData.exp),
  ]);

  const curRev = await getEffectiveUserRevokedAt(normEmail);
  const sessionRes = await createSessionForVerifiedEmail(normEmail, res, "Password", acId, clientIp, {
    minIssuedAtSec: curRev > 0 ? curRev + 1 : 0,
  });
  if (!sessionRes.success) {
    return { success: false, status: sessionRes.transient ? 503 : 401, message: sessionRes.message };
  }

  if (rememberDevice && res) {
    const revAt = await getEffectiveUserRevokedAt(normEmail);
    setMfaTrustCookie(res, {
      email: normEmail,
      pwdMs: toTimestampMs(cred.password_updated_at),
      mfaMs: toTimestampMs(cred.totp_verified_at),
      revAt,
    });
  }

  if (usedRecovery) {
    logPulseActivity(null, {
      clientName: user.isAdmin ? "System" : (Array.isArray(user.assignedClients) && user.assignedClients.length === 1 ? user.assignedClients[0] : "Multi-Client"),
      category: "AUTH",
      action: "RECOVERY_CODE_USED",
      summary: `Recovery code used for ${normEmail} (${remainingRecoveryCount} remaining)`,
      details: { email: normEmail, remainingCodes: remainingRecoveryCount, ip: clientIp },
      user: user.name || normEmail,
    }).catch(() => { });
    sendSecurityEmail({
      to: normEmail,
      subject: "Pulse security notice: A recovery code was used",
      text: `Hello,\n\nA one-time recovery code was just used to sign in to your Pulse account (${remainingRecoveryCount} recovery codes remaining).\n\nIf this was not you, reset your password immediately and contact your administrator.`,
      html: buildBrandedEmailHtml({
        heading: "Recovery code used",
        bodyHtml: `<p style="font-size: 15px; line-height: 1.6;">A one-time recovery code was just used to sign in to your Pulse account. You have <strong>${remainingRecoveryCount}</strong> recovery code${remainingRecoveryCount === 1 ? "" : "s"} remaining.</p><p style="font-size: 14px; color: #64748b;">If this was not you, reset your password immediately and contact your administrator.</p>`,
      }),
    }).catch(() => { });
  }

  return {
    success: true,
    step: "authenticated",
    user: sessionRes.user,
    usedRecoveryCode: usedRecovery,
    recoveryCodesRemaining: remainingRecoveryCount,
    message: "Login successful",
  };
}

export async function requestPasswordSetupOrReset({
  email,
  clientIp = "-",
  purpose = "setup_or_reset",
  actorEmail = "",
}) {
  const normEmail = normalizeEmail(email);
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(normEmail)) {
    return { success: false, status: 400, message: "Please enter a valid email address." };
  }

  const isAdminInvite = purpose === "admin_invite";
  if (!isAdminInvite && clientIp && clientIp !== "-") {
    const ipRl = await checkRateLimit("pwd_reset_ip", clientIp, 10, LOCKOUT_WINDOW_SECS);
    if (!ipRl.allowed) {
      return {
        success: false,
        status: 429,
        message: "Too many password setup requests from this IP. Please try again in 15 minutes.",
      };
    }
  }

  if (!isAdminInvite) {
    const cd = await checkAndSetResetCooldown(normEmail, clientIp);
    if (!cd.allowed) {
      return {
        success: true,
        status: 200,
        message: GENERIC_RESET_MESSAGE,
      };
    }
  }

  if (isAppStoreReviewerAccount(normEmail)) {
    if (isAdminInvite) {
      return {
        success: false,
        status: 400,
        message: "The App Store reviewer account password is managed via environment variables while review mode is enabled.",
      };
    }
    return { success: true, status: 200, message: GENERIC_RESET_MESSAGE };
  }

  const user = await getUserByEmail(normEmail, null, getCanonicalAcSheetId(), true);
  if (!user || user.status === "Suspended") {
    if (isAdminInvite) {
      return {
        success: false,
        status: 400,
        message: !user ? "User not found." : "Cannot send a password link to a suspended account.",
      };
    }
    return { success: true, status: 200, message: GENERIC_RESET_MESSAGE };
  }

  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(rawToken);
  const ttlSecs = isAdminInvite ? ADMIN_INVITE_TTL_SECS : RESET_TOKEN_TTL_SECS;

  await storeResetTokenRecord({
    email: normEmail,
    tokenHash,
    purpose: isAdminInvite ? "admin_invite" : "setup_or_reset",
    ttlSecs,
    clientIp,
  });

  const baseUrl = getCanonicalResetBaseUrl();
  const resetUrl = `${baseUrl}/pulse?reset_token=${encodeURIComponent(rawToken)}`;
  const expiryLabel = isAdminInvite ? "48 hours" : "60 minutes";

  const subject = isAdminInvite
    ? "Set up your Pulse password"
    : "Pulse: Set or reset your password";
  const text = `Hello ${user.name || ""},\n\nUse the link below to set or reset your Pulse password. This link expires in ${expiryLabel} and can only be used once.\n\n${resetUrl}\n\nNote: If you normally sign in with Microsoft or Google, you can safely ignore this email — you do not need a Pulse password.\n\nThe Pulse team`;
  const html = buildBrandedEmailHtml({
    heading: isAdminInvite ? "Set up your Pulse password" : "Set or reset your password",
    bodyHtml: `
      <p style="font-size: 15px; line-height: 1.6;">Hello ${escapeHtml(user.name || "")},</p>
      <p style="font-size: 15px; line-height: 1.6;">Click the button below to choose a password for your Pulse account. For your security, you will also set up an authenticator app (2FA) if you haven't already.</p>
      <div style="margin: 24px 0; text-align: center;">
        <a href="${escapeHtml(resetUrl)}" style="display: inline-block; background: #0047AB; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-weight: 600; font-size: 15px;">Set password</a>
      </div>
      <p style="font-size: 13px; color: #64748b; line-height: 1.5;">Or copy and paste this link into your browser:<br><a href="${escapeHtml(resetUrl)}" style="color: #0047AB; word-break: break-all;">${escapeHtml(resetUrl)}</a></p>
      <p style="font-size: 13px; color: #64748b; line-height: 1.5;">This link expires in ${expiryLabel} and can only be used once. If you normally sign in with Microsoft or Google, you do not need a password and can ignore this email.</p>
    `,
  });

  await sendSecurityEmail({ to: normEmail, subject, text, html });

  logPulseActivity(null, {
    clientName: user.isAdmin ? "System" : (Array.isArray(user.assignedClients) && user.assignedClients.length === 1 ? user.assignedClients[0] : "Multi-Client"),
    category: "AUTH",
    action: isAdminInvite ? "PASSWORD_INVITE_SENT" : "PASSWORD_RESET_REQUESTED",
    summary: isAdminInvite
      ? `Password setup link sent to ${normEmail} by ${actorEmail || "Admin"}`
      : `Password setup/reset link requested for ${normEmail}`,
    details: { email: normEmail, purpose, ip: clientIp, actorEmail: actorEmail || undefined },
    user: actorEmail || user.name || normEmail,
  }).catch(() => { });

  const allowDevUrl = process.env.NODE_ENV !== "production" && !process.env.VERCEL && !process.env.PMA_EMAIL_APP_PASSWORD;
  return {
    success: true,
    status: 200,
    message: isAdminInvite ? `Password setup link sent to ${normEmail}.` : GENERIC_RESET_MESSAGE,
    ...(allowDevUrl ? { devResetUrl: resetUrl } : {}),
  };
}

export async function inspectPasswordResetToken({ token, clientIp = "-" }) {
  if (clientIp && clientIp !== "-") {
    const ipRl = await checkRateLimit("pwd_reset_inspect_ip", clientIp, 30, LOCKOUT_WINDOW_SECS);
    if (!ipRl.allowed) {
      return {
        success: false,
        status: 429,
        message: "Too many requests from this IP. Please try again shortly.",
      };
    }
  }

  const raw = typeof token === "string" ? token.trim() : "";
  if (!raw || raw.length < 32 || raw.length > 200) {
    return {
      success: false,
      status: 400,
      message: "This password setup link is invalid or has expired.",
    };
  }

  const found = await loadResetTokenRecord(sha256Hex(raw));
  const rec = found?.record;
  if (!rec || rec.used_at || Date.parse(rec.expires_at || "") <= Date.now()) {
    return {
      success: false,
      status: 400,
      message: "This password setup link is invalid or has expired. Please request a new link.",
    };
  }

  const user = await getUserByEmail(rec.user_email, null, getCanonicalAcSheetId(), true);
  if (!user || user.status === "Suspended") {
    return {
      success: false,
      status: 400,
      message: "This account is no longer active.",
    };
  }

  const credEntry = await loadCredentialRecord(rec.user_email);
  return {
    success: true,
    status: 200,
    maskedEmail: maskEmailForUi(rec.user_email),
    email: rec.user_email,
    name: user?.name || "",
    totpEnabled: Boolean(credEntry?.record?.totp_enabled),
    purpose: rec.purpose || "setup_or_reset",
  };
}

export async function completePasswordReset({ token, newPassword, clientIp = "-" }) {
  if (clientIp && clientIp !== "-") {
    const ipRl = await checkRateLimit("pwd_reset_complete_ip", clientIp, 15, LOCKOUT_WINDOW_SECS);
    if (!ipRl.allowed) {
      return {
        success: false,
        status: 429,
        message: "Too many attempts from this IP. Please try again in 15 minutes.",
      };
    }
  }

  const raw = typeof token === "string" ? token.trim() : "";
  if (!raw || raw.length < 32 || raw.length > 200) {
    return {
      success: false,
      status: 400,
      message: "This password setup link is invalid or has expired.",
    };
  }

  const tokenHash = sha256Hex(raw);
  const found = await loadResetTokenRecord(tokenHash);
  const previewRec = found?.record;
  if (!previewRec || previewRec.used_at || Date.parse(previewRec.expires_at || "") <= Date.now()) {
    return {
      success: false,
      status: 400,
      message: "This password setup link is invalid or has expired. Please request a new link.",
    };
  }

  const normEmail = normalizeEmail(previewRec.user_email);
  const user = await getUserByEmail(normEmail, null, getCanonicalAcSheetId(), true);
  if (!user || user.status === "Suspended") {
    return {
      success: false,
      status: 400,
      message: "This account is not authorized to access Pulse or has been suspended.",
    };
  }

  const policy = validatePasswordStrength(newPassword, {
    email: user.email,
    name: user.name,
    assignedClients: Array.isArray(user.assignedClients) ? user.assignedClients : [],
  });
  if (!policy.valid) {
    return {
      success: false,
      status: 400,
      message: policy.error,
    };
  }

  // Ensure QR SVG can be generated for this account before consuming the single-use reset token
  const existingEntry = await loadCredentialRecord(normEmail);
  const prev = existingEntry?.record || emptyCredentialRow(normEmail);
  const needsNewMfaQr = !(prev.totp_enabled && prev.totp_secret_encrypted);
  let prebuiltTotpSecret = "";
  let prebuiltQrSvg = "";
  if (needsNewMfaQr) {
    prebuiltTotpSecret = generateTotpSecret();
    const labelForUri = normEmail.length > 100 ? normEmail.slice(0, 100) : normEmail;
    try {
      prebuiltQrSvg = generateQrCodeSvg(
        buildTotpUri({ secret: prebuiltTotpSecret, email: labelForUri, issuer: "Pulse" }),
        { size: 196, margin: 4 }
      );
    } catch {
      return {
        success: false,
        status: 400,
        message: "Unable to generate authenticator QR code for this email address. Please contact support.",
      };
    }
  }

  // Atomically consume single-use reset token only AFTER password & QR validation
  const consumed = await consumeResetTokenRecord(tokenHash);
  if (!consumed) {
    return {
      success: false,
      status: 400,
      message: "This password setup link has already been used or expired.",
    };
  }

  const passwordHash = await hashPassword(newPassword);
  const prevPwdMs = toTimestampMs(prev.password_updated_at);
  const nowMs = Math.max(Date.now(), prevPwdMs + 1);
  const prevRevAt = await getEffectiveUserRevokedAt(normEmail);
  const revSec = Math.max(Math.floor(nowMs / 1000), prevRevAt > 0 ? prevRevAt + 1 : 0);
  const nowIso = new Date(nowMs).toISOString();

  // Security invariant: NEVER clear active TOTP on email reset so inbox compromise alone cannot bypass 2FA
  const nextRecord = {
    ...prev,
    user_email: normEmail,
    password_hash: passwordHash,
    password_updated_at: nowIso,
    ...(needsNewMfaQr && prebuiltTotpSecret
      ? { totp_pending_secret_encrypted: encryptTotpSecret(prebuiltTotpSecret, normEmail) }
      : {}),
  };
  await saveCredentialRecord(nextRecord);

  // Revoke existing web & mobile sessions and clear lockouts
  await Promise.all([
    recordUserRevokedAt(normEmail, revSec),
    revokeAllUserMobileDeviceSessions(normEmail),
    clearAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail),
    clearAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail),
  ]);

  const pwdTs = toTimestampSec(nowIso);
  logPulseActivity(null, {
    clientName: user.isAdmin ? "System" : (Array.isArray(user.assignedClients) && user.assignedClients.length === 1 ? user.assignedClients[0] : "Multi-Client"),
    category: "AUTH",
    action: prev.password_hash ? "PASSWORD_RESET" : "PASSWORD_SET",
    summary: `${prev.password_hash ? "Password reset" : "Initial password set"} for ${normEmail}`,
    details: { email: normEmail, totpEnabled: Boolean(nextRecord.totp_enabled), ip: clientIp },
    user: user.name || normEmail,
  }).catch(() => { });

  sendSecurityEmail({
    to: normEmail,
    subject: "Pulse security notice: Your password was updated",
    text: "Hello,\n\nYour Pulse password was just set or updated, and any other active sessions have been signed out.\n\nIf you did not make this change, contact your administrator immediately.",
    html: buildBrandedEmailHtml({
      heading: "Your password was updated",
      bodyHtml: `<p style="font-size: 15px; line-height: 1.6;">Your Pulse password was just set or updated, and any other active sessions have been signed out.</p><p style="font-size: 14px; color: #64748b;">If you did not make this change, please contact your administrator immediately.</p>`,
    }),
  }).catch(() => { });

  if (nextRecord.totp_enabled && nextRecord.totp_secret_encrypted) {
    const challengeToken = mintTransientMfaToken({
      email: normEmail,
      tokenType: "mfa_challenge",
      pwdTs,
      expiresInSecs: MFA_CHALLENGE_TTL_SECS,
      minIssuedAtSec: revSec,
    });
    return {
      success: true,
      step: "mfa_challenge",
      email: normEmail,
      challengeToken,
      message: "Password updated. Enter your 6-digit authenticator code to sign in.",
    };
  }

  const setupToken = mintTransientMfaToken({
    email: normEmail,
    tokenType: "mfa_setup",
    pwdTs,
    expiresInSecs: MFA_SETUP_TTL_SECS,
    minIssuedAtSec: revSec,
  });
  return {
    success: true,
    step: "mfa_setup",
    email: normEmail,
    setupToken,
    qrSvg: prebuiltQrSvg,
    manualKey: formatTotpManualKey(prebuiltTotpSecret),
    message: "Password saved. Now connect your authenticator app to enable 2FA.",
  };
}

// ============================================================================
// MFA ENROLLMENT (first-time setup via setupToken OR authenticated replacement)
// ============================================================================

async function preparePendingTotpEnrollment(cred, normEmail, { reusePending = false } = {}) {
  let secret = "";
  let encryptedPending = "";
  if (reusePending && cred?.totp_pending_secret_encrypted) {
    try {
      const existing = decryptTotpSecret(cred.totp_pending_secret_encrypted, normEmail);
      if (existing) {
        secret = existing;
        encryptedPending = cred.totp_pending_secret_encrypted;
      }
    } catch {
      secret = "";
    }
  }
  if (!secret) {
    secret = generateTotpSecret();
    encryptedPending = encryptTotpSecret(secret, normEmail);
    if (cred?.password_hash) {
      await patchCredentialColumns(normEmail, { totp_pending_secret_encrypted: encryptedPending });
    } else {
      await saveCredentialRecord({
        ...cred,
        user_email: normEmail,
        totp_pending_secret_encrypted: encryptedPending,
      });
    }
  }
  const labelForUri = normEmail.length > 100 ? normEmail.slice(0, 100) : normEmail;
  const otpauthUri = buildTotpUri({ email: labelForUri, secret, issuer: "Pulse" });
  const qrSvg = generateQrCodeSvg(otpauthUri, { size: 196, margin: 4 });
  return {
    manualKey: formatTotpManualKey(secret),
    qrSvg,
    otpauthUri,
  };
}

async function resolveEnrollmentActor({
  setupToken = "",
  sessionUser = null,
  currentPassword = "",
  totpCode = "",
  requireActiveTotp = false,
}) {
  if (sessionUser?.email) {
    const normEmail = normalizeEmail(sessionUser.email);
    const pwdAttempts = await getAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
    if (pwdAttempts >= LOCKOUT_MAX_ATTEMPTS) {
      return { error: "Too many failed verification attempts. Please wait 15 minutes.", status: 429 };
    }
    const credEntry = await loadCredentialRecord(normEmail);
    const cred = credEntry?.record || emptyCredentialRow(normEmail);
    if (cred.password_hash) {
      const ok = await verifyPasswordHash(String(currentPassword || ""), cred.password_hash);
      if (!ok) {
        const nextAttempts = await incrementAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
        return {
          error: nextAttempts >= LOCKOUT_MAX_ATTEMPTS
            ? "Too many failed verification attempts. Please wait 15 minutes."
            : "Current password is incorrect.",
          status: nextAttempts >= LOCKOUT_MAX_ATTEMPTS ? 429 : 401,
        };
      }
      await clearAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
    }
    if (requireActiveTotp && cred.totp_enabled && cred.totp_secret_encrypted) {
      const mfaAttempts = await getAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
      if (mfaAttempts >= LOCKOUT_MAX_ATTEMPTS) {
        return { error: "Too many failed verification attempts. Please wait 15 minutes.", status: 429 };
      }
      const existingSecret = decryptTotpSecret(cred.totp_secret_encrypted, normEmail);
      const totpRes = verifyTotpCode(existingSecret, totpCode, { lastUsedStep: cred.last_totp_step });
      if (!totpRes.valid) {
        if (totpRes.replayed) {
          return {
            error: "This code was just used. Wait for the next 6-digit code in your authenticator app.",
            status: 401,
          };
        }
        const nextMfa = await incrementAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
        return {
          error: nextMfa >= LOCKOUT_MAX_ATTEMPTS
            ? "Too many failed verification attempts. Please wait 15 minutes."
            : "Please enter a valid 6-digit code from your current authenticator app.",
          status: nextMfa >= LOCKOUT_MAX_ATTEMPTS ? 429 : 401,
        };
      }
      await claimTotpStepAtomically_(normEmail, totpRes.matchedStep);
      await clearAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
    }
    return { email: normEmail, cred, tokenData: null, isAuthenticatedSession: true };
  }

  const tokenData = await verifyTransientMfaToken(setupToken, "mfa_setup");
  if (!tokenData) {
    return {
      error: "Your setup session expired. Please sign in again with your email and password.",
      status: 401,
      expired: true,
    };
  }
  const acId = getCanonicalAcSheetId();
  const liveUser = await getUserByEmail(tokenData.email, null, acId, true);
  if (!liveUser || liveUser.status === "Suspended") {
    return { error: "This account is no longer active.", status: 401, expired: true };
  }
  const credEntry = await loadCredentialRecord(tokenData.email);
  const cred = credEntry?.record;
  if (!cred || !cred.password_hash) {
    return { error: "Please set a password first.", status: 400 };
  }
  if (toTimestampSec(cred.password_updated_at) !== tokenData.pwdTs) {
    return { error: "Your password was updated. Please sign in again.", status: 401, expired: true };
  }
  if (cred.totp_enabled && cred.totp_secret_encrypted) {
    return { error: "Two-factor authentication is already enabled on this account.", status: 409 };
  }
  return { email: tokenData.email, cred, tokenData, isAuthenticatedSession: false };
}

export async function startMfaEnrollment({
  setupToken = "",
  sessionUser = null,
  currentPassword = "",
  totpCode = "",
}) {
  const actor = await resolveEnrollmentActor({
    setupToken,
    sessionUser,
    currentPassword,
    totpCode,
    requireActiveTotp: Boolean(sessionUser?.email),
  });
  if (actor.error) {
    return { success: false, status: actor.status, expired: Boolean(actor.expired), message: actor.error };
  }

  const mfaPrep = await preparePendingTotpEnrollment(actor.cred, actor.email);
  return {
    success: true,
    email: actor.email,
    manualKey: mfaPrep.manualKey,
    qrSvg: mfaPrep.qrSvg,
    otpauthUri: mfaPrep.otpauthUri,
  };
}

export async function confirmMfaEnrollment({
  setupToken = "",
  sessionUser = null,
  currentPassword = "",
  code,
  req = null,
  res = null,
  clientIp = "-",
}) {
  if (clientIp && clientIp !== "-") {
    const ipRl = await checkRateLimit("pwd_mfa_setup_ip", clientIp, 20, LOCKOUT_WINDOW_SECS);
    if (!ipRl.allowed) {
      return {
        success: false,
        status: 429,
        message: "Too many verification attempts. Please try again in 15 minutes.",
      };
    }
  }

  const actor = await resolveEnrollmentActor({
    setupToken,
    sessionUser,
    currentPassword,
    requireActiveTotp: false,
  });
  if (actor.error) {
    return { success: false, status: actor.status, expired: Boolean(actor.expired), message: actor.error };
  }

  if (!actor.cred.totp_pending_secret_encrypted) {
    return {
      success: false,
      status: 400,
      message: "Please start authenticator setup again to generate a QR code.",
    };
  }

  const priorAttempts = await getAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, actor.email);
  if (priorAttempts >= LOCKOUT_MAX_ATTEMPTS) {
    return {
      success: false,
      status: 429,
      message: "Too many failed verification attempts. Please wait 15 minutes.",
    };
  }

  const wasTotpEnabled = Boolean(actor.cred.totp_enabled && actor.cred.totp_secret_encrypted);
  const secret = decryptTotpSecret(actor.cred.totp_pending_secret_encrypted, actor.email);
  // Compare brand-new pending secret with lastUsedStep: 0 so replacing an active authenticator in the same 30s window succeeds
  const totpRes = verifyTotpCode(secret, code, { lastUsedStep: 0 });
  if (!totpRes.valid) {
    const attempts = await incrementAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, actor.email);
    return {
      success: false,
      status: attempts >= LOCKOUT_MAX_ATTEMPTS ? 429 : 400,
      message: "That 6-digit code did not match. Check your authenticator app clock and try again.",
    };
  }

  const { codes: recoveryCodes, hashes: recoveryCodeHashes } = generateRecoveryCodes(8);
  const prevMfaMs = toTimestampMs(actor.cred.totp_verified_at);
  const nowMs = Math.max(Date.now(), prevMfaMs + 1);
  const nowIso = new Date(nowMs).toISOString();

  await saveCredentialRecord({
    ...actor.cred,
    user_email: actor.email,
    totp_secret_encrypted: actor.cred.totp_pending_secret_encrypted,
    totp_pending_secret_encrypted: "",
    totp_enabled: true,
    totp_verified_at: nowIso,
    recovery_code_hashes: recoveryCodeHashes,
    last_totp_step: totpRes.matchedStep,
  });

  await clearAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, actor.email);
  if (actor.tokenData?.jti) {
    await revokeSessionJti(actor.tokenData.jti, actor.tokenData.exp);
  }

  logPulseActivity(null, {
    clientName: "System",
    category: "AUTH",
    action: "MFA_ENABLED",
    summary: `Authenticator 2FA ${actor.isAuthenticatedSession ? (wasTotpEnabled ? "replaced" : "enabled") : "enabled"} for ${actor.email}`,
    details: { email: actor.email, ip: clientIp },
    user: actor.email,
  }).catch(() => { });

  let mintedUser = null;
  if (actor.isAuthenticatedSession && wasTotpEnabled) {
    const prevRevAt = await getEffectiveUserRevokedAt(actor.email);
    const revSec = Math.max(Math.floor(Date.now() / 1000), prevRevAt);
    await Promise.all([
      recordUserRevokedAt(actor.email, revSec),
      revokeAllUserMobileDeviceSessions(actor.email),
    ]);
    if (res) {
      const sessionRes = await createSessionForVerifiedEmail(
        actor.email,
        res,
        sessionUser?.authProvider || "Password",
        getCanonicalAcSheetId(),
        clientIp,
        { minIssuedAtSec: revSec + 1 }
      );
      if (sessionRes.success) {
        if (req) await revokeRequestSessionJti(req).catch(() => { });
        mintedUser = sessionRes.user;
      }
    }
    sendSecurityEmail({
      to: actor.email,
      subject: "Pulse security notice: Your authenticator app was replaced",
      text: "Hello,\n\nYour Pulse two-factor authenticator app was just replaced, and all other active sessions have been signed out.\n\nIf you did not make this change, contact your administrator immediately.",
      html: buildBrandedEmailHtml({
        heading: "Your authenticator app was replaced",
        bodyHtml: `<p style="font-size: 15px; line-height: 1.6;">Your Pulse two-factor authenticator app was just replaced, and all other active sessions have been signed out.</p><p style="font-size: 14px; color: #64748b;">If you did not make this change, please contact your administrator immediately.</p>`,
      }),
    }).catch(() => { });
  } else if (!actor.isAuthenticatedSession && res) {
    const curRev = await getEffectiveUserRevokedAt(actor.email);
    const sessionRes = await createSessionForVerifiedEmail(
      actor.email,
      res,
      "Password",
      getCanonicalAcSheetId(),
      clientIp,
      { minIssuedAtSec: curRev > 0 ? curRev + 1 : 0 }
    );
    if (!sessionRes.success) {
      return { success: false, status: sessionRes.transient ? 503 : 401, message: sessionRes.message };
    }
    mintedUser = sessionRes.user;
  }

  return {
    success: true,
    step: "recovery_codes",
    recoveryCodes,
    recoveryCodesRemaining: recoveryCodes.length,
    ...(mintedUser ? { user: mintedUser } : {}),
    message: "Two-factor authentication is now enabled.",
  };
}

// ============================================================================
// AUTHENTICATED ACCOUNT SECURITY CONTROLS
// ============================================================================

export async function getAccountSecurityStatus(email) {
  const normEmail = normalizeEmail(email);
  const entry = await loadCredentialRecord(normEmail);
  const cred = entry?.record;
  return {
    hasPassword: Boolean(cred?.password_hash),
    passwordUpdatedAt: cred?.password_updated_at || null,
    totpEnabled: Boolean(cred?.totp_enabled),
    totpVerifiedAt: cred?.totp_verified_at || null,
    recoveryCodesRemaining: Array.isArray(cred?.recovery_code_hashes)
      ? cred.recovery_code_hashes.length
      : 0,
  };
}

export async function changeAuthenticatedPassword({
  sessionUser,
  currentPassword,
  newPassword,
  totpCode = "",
  req = null,
  res = null,
  clientIp = "-",
}) {
  if (!sessionUser?.email) {
    return { success: false, status: 401, message: "Active session required." };
  }
  const normEmail = normalizeEmail(sessionUser.email);
  const pwdAttempts = await getAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
  if (pwdAttempts >= LOCKOUT_MAX_ATTEMPTS) {
    return { success: false, status: 429, message: "Too many failed verification attempts. Please wait 15 minutes." };
  }
  const entry = await loadCredentialRecord(normEmail);
  const cred = entry?.record || emptyCredentialRow(normEmail);
  const hadPassword = Boolean(cred.password_hash);

  if (hadPassword) {
    const ok = await verifyPasswordHash(String(currentPassword || ""), cred.password_hash);
    if (!ok) {
      const nextAttempts = await incrementAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
      return {
        success: false,
        status: nextAttempts >= LOCKOUT_MAX_ATTEMPTS ? 429 : 401,
        message: nextAttempts >= LOCKOUT_MAX_ATTEMPTS
          ? "Too many failed verification attempts. Please wait 15 minutes."
          : "Current password is incorrect.",
      };
    }
    await clearAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
  }

  let claimedTotpStep = null;
  if (cred.totp_enabled && cred.totp_secret_encrypted) {
    const mfaAttempts = await getAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
    if (mfaAttempts >= LOCKOUT_MAX_ATTEMPTS) {
      return { success: false, status: 429, message: "Too many failed verification attempts. Please wait 15 minutes." };
    }
    const secret = decryptTotpSecret(cred.totp_secret_encrypted, normEmail);
    const totpRes = verifyTotpCode(secret, totpCode, { lastUsedStep: cred.last_totp_step });
    if (!totpRes.valid) {
      if (totpRes.replayed) {
        return {
          success: false,
          status: 401,
          message: "This code was just used. Wait for the next 6-digit code in your authenticator app.",
        };
      }
      const nextMfa = await incrementAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
      return {
        success: false,
        status: nextMfa >= LOCKOUT_MAX_ATTEMPTS ? 429 : 401,
        message: nextMfa >= LOCKOUT_MAX_ATTEMPTS
          ? "Too many failed verification attempts. Please wait 15 minutes."
          : "Please enter a valid 6-digit code from your authenticator app.",
      };
    }
    claimedTotpStep = totpRes.matchedStep;
    await clearAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
  }

  const user = await getUserByEmail(normEmail, null, getCanonicalAcSheetId(), true);
  const policy = validatePasswordStrength(newPassword, {
    email: normEmail,
    name: user?.name || sessionUser.name || "",
    assignedClients: Array.isArray(user?.assignedClients)
      ? user.assignedClients
      : Array.isArray(sessionUser.assignedClients)
        ? sessionUser.assignedClients
        : [],
  });
  if (!policy.valid) {
    return { success: false, status: 400, message: policy.error };
  }

  const passwordHash = await hashPassword(newPassword);
  const prevPwdMs = toTimestampMs(cred.password_updated_at);
  const nowMs = Math.max(Date.now(), prevPwdMs + 1);
  const prevRevAt = await getEffectiveUserRevokedAt(normEmail);
  const revSec = Math.max(Math.floor(nowMs / 1000), prevRevAt > 0 ? prevRevAt + 1 : 0);
  const nowIso = new Date(nowMs).toISOString();

  if (hadPassword) {
    await patchCredentialColumns(normEmail, {
      password_hash: passwordHash,
      password_updated_at: nowIso,
      ...(claimedTotpStep ? { last_totp_step: Math.max(Number(cred.last_totp_step || 0), claimedTotpStep) } : {}),
    });
  } else {
    await saveCredentialRecord({
      ...cred,
      user_email: normEmail,
      password_hash: passwordHash,
      password_updated_at: nowIso,
    });
  }

  // Revoke other browsers/devices using monotonic revSec, and mint the caller's replacement session
  // BEFORE revoking the caller's old cookie JTI so a transient directory blip never strands the user.
  await Promise.all([
    recordUserRevokedAt(normEmail, revSec),
    revokeAllUserMobileDeviceSessions(normEmail),
  ]);

  let nextUser = null;
  if (res) {
    const sessionRes = await createSessionForVerifiedEmail(
      normEmail,
      res,
      sessionUser.authProvider || "Password",
      getCanonicalAcSheetId(),
      clientIp,
      { minIssuedAtSec: revSec + 1 }
    );
    if (!sessionRes.success) {
      return { success: false, status: sessionRes.transient ? 503 : 401, message: sessionRes.message };
    }
    nextUser = sessionRes.user;
    if (req) await revokeRequestSessionJti(req).catch(() => { });
  } else if (req) {
    await revokeRequestSessionJti(req).catch(() => { });
  }

  logPulseActivity(null, {
    clientName: "System",
    category: "AUTH",
    action: hadPassword ? "PASSWORD_CHANGED" : "PASSWORD_SET",
    summary: `${hadPassword ? "Password changed" : "Password created"} by ${normEmail}`,
    details: { email: normEmail, ip: clientIp },
    user: sessionUser.name || normEmail,
  }).catch(() => { });

  sendSecurityEmail({
    to: normEmail,
    subject: "Pulse security notice: Your password was changed",
    text: "Hello,\n\nYour Pulse password was just changed, and all other active sessions have been signed out.\n\nIf you did not make this change, contact your administrator immediately.",
    html: buildBrandedEmailHtml({
      heading: "Your password was changed",
      bodyHtml: `<p style="font-size: 15px; line-height: 1.6;">Your Pulse password was just changed, and all other active sessions have been signed out.</p><p style="font-size: 14px; color: #64748b;">If you did not make this change, contact your administrator immediately.</p>`,
    }),
  }).catch(() => { });

  return {
    success: true,
    needsMfaSetup: !cred.totp_enabled,
    ...(nextUser ? { user: nextUser } : {}),
    message: hadPassword
      ? "Password updated. Other active sessions have been signed out."
      : "Password saved. Next, set up your authenticator app to enable 2FA.",
  };
}

export async function regenerateAuthenticatedRecoveryCodes({
  sessionUser,
  currentPassword,
  totpCode,
  clientIp = "-",
}) {
  if (!sessionUser?.email) {
    return { success: false, status: 401, message: "Active session required." };
  }
  const normEmail = normalizeEmail(sessionUser.email);
  const entry = await loadCredentialRecord(normEmail);
  const cred = entry?.record;
  if (!cred || !cred.password_hash || !cred.totp_enabled || !cred.totp_secret_encrypted) {
    return {
      success: false,
      status: 400,
      message: "Set up a password and authenticator app before generating recovery codes.",
    };
  }

  const pwdAttempts = await getAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
  if (pwdAttempts >= LOCKOUT_MAX_ATTEMPTS) {
    return { success: false, status: 429, message: "Too many failed verification attempts. Please wait 15 minutes." };
  }
  const pwdOk = await verifyPasswordHash(String(currentPassword || ""), cred.password_hash);
  if (!pwdOk) {
    const nextAttempts = await incrementAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);
    return {
      success: false,
      status: nextAttempts >= LOCKOUT_MAX_ATTEMPTS ? 429 : 401,
      message: nextAttempts >= LOCKOUT_MAX_ATTEMPTS
        ? "Too many failed verification attempts. Please wait 15 minutes."
        : "Current password is incorrect.",
    };
  }
  await clearAttemptCount(REDIS_PWD_ATTEMPTS_PREFIX, normEmail);

  const mfaAttempts = await getAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
  if (mfaAttempts >= LOCKOUT_MAX_ATTEMPTS) {
    return { success: false, status: 429, message: "Too many failed verification attempts. Please wait 15 minutes." };
  }
  const secret = decryptTotpSecret(cred.totp_secret_encrypted, normEmail);
  const totpRes = verifyTotpCode(secret, totpCode, { lastUsedStep: cred.last_totp_step });
  if (!totpRes.valid) {
    if (totpRes.replayed) {
      return {
        success: false,
        status: 401,
        message: "This code was just used. Wait for the next 6-digit code in your authenticator app.",
      };
    }
    const nextMfa = await incrementAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);
    return {
      success: false,
      status: nextMfa >= LOCKOUT_MAX_ATTEMPTS ? 429 : 401,
      message: nextMfa >= LOCKOUT_MAX_ATTEMPTS
        ? "Too many failed verification attempts. Please wait 15 minutes."
        : "Please enter a valid 6-digit code from your authenticator app.",
    };
  }
  await claimTotpStepAtomically_(normEmail, totpRes.matchedStep);
  await clearAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normEmail);

  const { codes, hashes } = generateRecoveryCodes(8);
  await patchCredentialColumns(normEmail, {
    recovery_code_hashes: hashes,
  });

  logPulseActivity(null, {
    clientName: "System",
    category: "AUTH",
    action: "RECOVERY_CODES_REGENERATED",
    summary: `Regenerated recovery codes for ${normEmail}`,
    details: { email: normEmail, ip: clientIp },
    user: sessionUser.name || normEmail,
  }).catch(() => { });

  return {
    success: true,
    recoveryCodes: codes,
    recoveryCodesRemaining: codes.length,
    message: "New recovery codes generated. Your previous codes are no longer valid.",
  };
}

// ============================================================================
// ADMIN ACTIONS
// ============================================================================

export async function adminResetUserMfa({ targetEmail, actorEmail }) {
  const normTarget = normalizeEmail(targetEmail);
  if (!normTarget) {
    throw new Error("Target user email is required.");
  }
  const acId = getCanonicalAcSheetId();
  const targetUser = await getUserByEmail(normTarget, null, acId, true);
  if (!targetUser) {
    throw new Error(`User not found: ${normTarget}`);
  }

  const entry = await loadCredentialRecord(normTarget);
  if (entry?.record) {
    await saveCredentialRecord({
      ...entry.record,
      user_email: normTarget,
      totp_secret_encrypted: "",
      totp_pending_secret_encrypted: "",
      totp_enabled: false,
      totp_verified_at: null,
      recovery_code_hashes: [],
      last_totp_step: 0,
    });
  }

  const prevRevAt = await getEffectiveUserRevokedAt(normTarget);
  const nowSec = Math.max(Math.floor(Date.now() / 1000), prevRevAt > 0 ? prevRevAt + 1 : 0);
  await Promise.all([
    recordUserRevokedAt(normTarget, nowSec),
    revokeAllUserMobileDeviceSessions(normTarget),
    clearAttemptCount(REDIS_MFA_ATTEMPTS_PREFIX, normTarget),
  ]);

  sendSecurityEmail({
    to: normTarget,
    subject: "Pulse security notice: Your 2FA has been reset",
    text: "Hello,\n\nAn administrator has reset two-factor authentication (2FA) on your Pulse account. Active sessions have been signed out.\n\nNext time you sign in with your password, you will be prompted to connect a new authenticator app.",
    html: buildBrandedEmailHtml({
      heading: "Your 2FA has been reset",
      bodyHtml: `<p style="font-size: 15px; line-height: 1.6;">An administrator has reset two-factor authentication (2FA) on your Pulse account and signed out existing sessions.</p><p style="font-size: 14px; color: #64748b;">Next time you sign in with your password, you will be asked to connect a new authenticator app.</p>`,
    }),
  }).catch(() => { });

  logPmaActivity(null, {
    automationCommanderSheetId: acId,
    category: "SECURITY",
    action: "USER_MFA_RESET",
    summary: `Reset authenticator 2FA for ${normTarget}`,
    details: { email: normTarget, actorEmail: actorEmail || "Admin" },
    user: actorEmail || "Admin",
  }).catch(() => { });

  const users = await getAllUsers(null, acId, true);
  const credMap = await getUsersCredentialSummaryMap(users.map((u) => u.email));
  return {
    success: true,
    users: users.map((u) => ({
      ...u,
      hasPassword: Boolean(credMap[u.email]?.hasPassword),
      totpEnabled: Boolean(credMap[u.email]?.totpEnabled),
    })),
  };
}

export function _resetPasswordAuthMemoryForTest() {
  _memCredentials.clear();
  _memResetTokens.clear();
  _memCooldowns.clear();
  _memAttempts.clear();
}

export function _appendPasswordAuthCookiesForTest(res, cookies) {
  appendResponseCookies(res, cookies);
}
