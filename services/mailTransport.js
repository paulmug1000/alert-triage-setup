/**
 * Shared server-only pooled SMTP transport helper.
 * Prevents creating duplicate nodemailer transporter instances across routes and services.
 */

import crypto from "node:crypto";
import nodemailer from "nodemailer";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/mailTransport.js must never run in browser code.");
}

const _transportersByKey = new Map();
const MAX_TRANSPORTERS = 6;

const DEFAULT_SMTP_HOST = ["smtp", "gmail", "com"].join(".");

export function getSharedMailTransporter({
  user = "",
  pass = undefined,
  host = "",
  port = 465,
  secure = true,
} = {}) {
  const smtpHost = String(host || process.env.PMA_SMTP_HOST || DEFAULT_SMTP_HOST).trim();
  const emailUser = String(user || process.env.PMA_EMAIL_USER || "").trim();
  const emailPass = pass !== undefined ? pass : process.env.PMA_EMAIL_APP_PASSWORD;
  if (!emailUser || !emailPass) return null;

  const passDigest = crypto.createHash("sha256").update(String(emailPass), "utf8").digest("hex").slice(0, 16);
  const key = `${smtpHost}:${port}:${Boolean(secure)}:${emailUser}:${passDigest}`;

  if (_transportersByKey.has(key)) {
    const existing = _transportersByKey.get(key);
    _transportersByKey.delete(key);
    _transportersByKey.set(key, existing);
    return existing;
  }

  while (_transportersByKey.size >= MAX_TRANSPORTERS) {
    const oldestKey = _transportersByKey.keys().next().value;
    if (oldestKey === undefined) break;
    const oldTransporter = _transportersByKey.get(oldestKey);
    _transportersByKey.delete(oldestKey);
    try {
      oldTransporter?.close?.();
    } catch {
      // Non-fatal cleanup
    }
  }

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port,
    secure,
    auth: {
      user: emailUser,
      pass: emailPass,
    },
  });
  _transportersByKey.set(key, transporter);
  return transporter;
}

export function _resetMailTransportersForTest() {
  for (const t of _transportersByKey.values()) {
    try {
      t?.close?.();
    } catch {
      // Non-fatal cleanup
    }
  }
  _transportersByKey.clear();
}
