/**
 * ============================================================================
 * TOTP (RFC 6238), ENCRYPTED SECRET & RECOVERY CODE UTILITIES
 * (`services/totpUtils.js`)
 * ============================================================================
 * Pure Node `crypto` implementation — zero extra dependencies.
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import crypto from "crypto";
import { getJwtSecret } from "./authService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/totpUtils.js must never run in browser code."
  );
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const TOTP_PERIOD_SECS = 30;
const TOTP_DIGITS = 6;
const AES_ALGO = "aes-256-gcm";
const AES_IV_LEN = 12;
const AES_TAG_LEN = 16;

export function base32Encode(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(str) {
  const cleaned = String(str || "")
    .toUpperCase()
    .replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(byteLen = 20) {
  const len = Math.max(20, Math.min(32, Math.trunc(Number(byteLen) || 20)));
  return base32Encode(crypto.randomBytes(len));
}

export function formatTotpManualKey(secret) {
  const clean = String(secret || "")
    .toUpperCase()
    .replace(/[^A-Z2-7]/g, "");
  return clean.replace(/(.{4})(?=.)/g, "$1 ").trim();
}

/**
 * @param {{ email?: string, secret?: string, issuer?: string }} [params]
 */
export function buildTotpUri({ email = "", secret = "", issuer = "Pulse" } = {}) {
  const cleanIssuer = String(issuer || "Pulse").trim() || "Pulse";
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanSecret = String(secret || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  const label = `${encodeURIComponent(cleanIssuer)}:${encodeURIComponent(cleanEmail)}`;
  return `otpauth://totp/${label}?secret=${cleanSecret}&issuer=${encodeURIComponent(cleanIssuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECS}`;
}

export function computeTotpCode(base32Secret, step) {
  const key = base32Decode(base32Secret);
  const counterBuf = Buffer.alloc(8);
  const safeStep = BigInt(Math.max(0, Math.trunc(Number(step) || 0)));
  counterBuf.writeBigUInt64BE(safeStep, 0);

  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const mod = 10 ** TOTP_DIGITS;
  return String(binary % mod).padStart(TOTP_DIGITS, "0");
}

function safeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies a 6-digit RFC 6238 TOTP code with ±`window` step drift tolerance
 * and strict replay protection via `lastUsedStep`.
 */
export function verifyTotpCode(
  base32Secret,
  rawCode,
  { nowMs = Date.now(), window = 1, lastUsedStep = 0 } = {}
) {
  const code = String(rawCode || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(code)) {
    return { valid: false, matchedStep: 0 };
  }
  const secret = String(base32Secret || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  if (!secret) {
    return { valid: false, matchedStep: 0 };
  }

  const currentStep = Math.floor(Number(nowMs) / 1000 / TOTP_PERIOD_SECS);
  const rawWin = window === undefined || window === null ? 1 : Number(window);
  const drift = Math.max(0, Math.min(2, Math.trunc(Number.isFinite(rawWin) ? rawWin : 1)));
  const minStepAllowed = Number(lastUsedStep || 0);

  let matchedStep = 0;
  for (let offset = -drift; offset <= drift; offset++) {
    const candidateStep = currentStep + offset;
    if (candidateStep < 0) continue;
    const expected = computeTotpCode(secret, candidateStep);
    if (safeEqualStrings(code, expected)) {
      if (candidateStep <= minStepAllowed) {
        return { valid: false, replayed: true, matchedStep: candidateStep };
      }
      matchedStep = candidateStep;
      break;
    }
  }

  return matchedStep > 0
    ? { valid: true, matchedStep }
    : { valid: false, matchedStep: 0 };
}

function deriveTotpEncryptionKey(keySource) {
  if (keySource === "vault") {
    const vaultKey = String(
      process.env.INTEGRATION_ENCRYPTION_KEY || process.env.PULSE_VAULT_MASTER_KEY || ""
    ).trim();
    if (!vaultKey) {
      throw new Error("TOTP encryption key source 'vault' is unavailable.");
    }
    return crypto.createHash("sha256").update(`pulse_mfa_totp_v1:${vaultKey}`).digest();
  }
  return crypto.createHash("sha256").update(`pulse_mfa_totp_v1:${getJwtSecret()}`).digest();
}

function resolveDefaultTotpKeySource() {
  const vaultKey = String(
    process.env.INTEGRATION_ENCRYPTION_KEY || process.env.PULSE_VAULT_MASTER_KEY || ""
  ).trim();
  return vaultKey ? "vault" : "jwt";
}

function buildTotpAad(email) {
  return Buffer.from(`pulse:totp:${String(email || "").trim().toLowerCase()}`, "utf8");
}

export function encryptTotpSecret(secret, email) {
  const cleanSecret = String(secret || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  if (!cleanSecret) {
    throw new Error("Cannot encrypt an empty TOTP secret.");
  }
  const source = resolveDefaultTotpKeySource();
  const key = deriveTotpEncryptionKey(source);
  const iv = crypto.randomBytes(AES_IV_LEN);
  const cipher = crypto.createCipheriv(AES_ALGO, key, iv);
  cipher.setAAD(buildTotpAad(email));
  const enc = Buffer.concat([cipher.update(cleanSecret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `totp:v1:${source}:${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptTotpSecret(ciphertext, email) {
  const raw = String(ciphertext || "").trim();
  const match = raw.match(/^totp:v1:(vault|jwt):([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!match) {
    throw new Error("Invalid or unsupported encrypted TOTP secret format.");
  }
  const [, source, ivB64, tagB64, encB64] = match;
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  const enc = Buffer.from(encB64, "base64url");
  if (iv.length !== AES_IV_LEN || tag.length !== AES_TAG_LEN) {
    throw new Error("Corrupted encrypted TOTP secret envelope.");
  }
  const key = deriveTotpEncryptionKey(source);
  const decipher = crypto.createDecipheriv(AES_ALGO, key, iv);
  decipher.setAAD(buildTotpAad(email));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

function normalizeRecoveryCodeInput(rawCode) {
  return String(rawCode || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function hashRecoveryCode(salt, normalizedCode) {
  return crypto
    .createHash("sha256")
    .update(`${salt}:${normalizedCode}`, "utf8")
    .digest("hex");
}

function generateSingleRecoveryCode() {
  const chars = [];
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) {
    chars.push(RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length]);
  }
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

/**
 * Generates `count` unambiguous one-time recovery codes (`XXXX-XXXX`) and their
 * salted SHA-256 storage records (`{ salt, hash }`).
 */
export function generateRecoveryCodes(count = 8) {
  const target = Math.max(4, Math.min(16, Math.trunc(Number(count) || 8)));
  const seen = new Set();
  const codes = [];
  const hashes = [];

  while (codes.length < target) {
    const code = generateSingleRecoveryCode();
    const norm = normalizeRecoveryCodeInput(code);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const salt = crypto.randomBytes(16).toString("base64url");
    codes.push(code);
    hashes.push({ salt, hash: hashRecoveryCode(salt, norm) });
  }

  return { codes, hashes };
}

/**
 * Verifies a user-entered recovery code against stored `{ salt, hash }` records
 * using constant-time comparison, removing the matched record so it is single-use.
 */
export function verifyAndConsumeRecoveryCode(rawCode, hashedRecords) {
  const normalized = normalizeRecoveryCodeInput(rawCode);
  const records = Array.isArray(hashedRecords) ? hashedRecords : [];
  if (normalized.length !== 8 || records.length === 0) {
    return { matched: false, nextRecords: records };
  }

  let matchedIdx = -1;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || typeof rec.salt !== "string" || typeof rec.hash !== "string") continue;
    const candidateHex = hashRecoveryCode(rec.salt, normalized);
    const bufA = Buffer.from(candidateHex, "hex");
    const bufB = Buffer.from(rec.hash, "hex");
    if (bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)) {
      matchedIdx = i;
    }
  }

  if (matchedIdx === -1) {
    return { matched: false, nextRecords: records };
  }

  const nextRecords = records.filter((_, idx) => idx !== matchedIdx);
  return { matched: true, nextRecords };
}
