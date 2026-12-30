/**
 * ============================================================================
 * NATIVE PUSH NOTIFICATIONS SERVICE (APNs HTTP/2 + FCM HTTP v1)
 * (`services/mobilePushService.js`)
 * ============================================================================
 * Zero-dependency server-only push token storage and delivery for the
 * multi-role Pulse & PMA Capacitor mobile app.
 *   - Uses `public.mobile_push_devices` when Migration 0064 is active,
 *     degrading cleanly to Redis (`pma:mobile_push:*`) when pre-0064.
 *   - Sends via Firebase Cloud Messaging HTTP v1 (Android + iOS FCM tokens)
 *     and/or direct Apple APNs HTTP/2 (native iOS device tokens).
 *   - Silently no-ops when FCM/APNs env vars are not yet configured.
 *   - Automatically disables stale/unregistered tokens (`410` / `UNREGISTERED`).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import crypto from "crypto";
import http2 from "http2";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { checkMobileSchemaStatus, isMissingMobileSchemaError } from "./mobileSchemaStatus.js";
import { sanitizeSpreadsheetTerms } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/mobilePushService.js must never run in browser code."
  );
}

const PUSH_REDIS_EMAIL_PREFIX = "pma:mobile_push:";
const PUSH_REDIS_TTL_SECS = 180 * 24 * 60 * 60;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

let _cachedFcmToken = null;
let _cachedFcmTokenExpMs = 0;
let _cachedApnsJwt = null;
let _cachedApnsJwtIatSec = 0;

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function normalizePlatform(platform) {
  return String(platform || "").trim().toLowerCase() === "android" ? "android" : "ios";
}

function isValidPushToken(token) {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  if (trimmed.length < 16 || trimmed.length > 512) return false;
  return !CONTROL_CHARS_RE.test(trimmed);
}

function sanitizeAppVersion(ver) {
  return String(ver || "")
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, "")
    .trim()
    .slice(0, 40);
}

function normalizePemKey(raw) {
  return String(raw || "").replace(/\\n/g, "\n").trim();
}

function isLikelyApnsHexToken(token) {
  return /^(?:[a-f0-9]{2}){32,100}$/i.test(String(token || "").trim());
}

async function readRedisUserPushMap(normEmail) {
  try {
    await ensureRedisConnected(400);
    if (!redisClient?.isOpen) return {};
    const raw = await redisClient.get(`${PUSH_REDIS_EMAIL_PREFIX}${normEmail}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeRedisUserPushMap(normEmail, mapObj) {
  try {
    await ensureRedisConnected(400);
    if (!redisClient?.isOpen) return false;
    await redisClient.set(
      `${PUSH_REDIS_EMAIL_PREFIX}${normEmail}`,
      JSON.stringify(mapObj),
      { EX: PUSH_REDIS_TTL_SECS }
    );
    return true;
  } catch {
    return false;
  }
}

export async function registerMobilePushDevice({
  email,
  pushToken,
  platform = "ios",
  appVersion = "",
  enabled = true,
}) {
  const normEmail = normalizeEmail(email);
  const cleanToken = String(pushToken || "").trim();
  const cleanPlatform = normalizePlatform(platform);
  const cleanVersion = sanitizeAppVersion(appVersion);
  const isEnabled = Boolean(enabled);

  if (!normEmail || !normEmail.includes("@")) {
    throw new Error("A valid email is required.");
  }
  if (!isValidPushToken(cleanToken)) {
    throw new Error("Invalid push notification device token.");
  }

  const nowIso = new Date().toISOString();
  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.pushDevicesReady) {
      const { error } = await sb.from("mobile_push_devices").upsert(
        {
          user_email: normEmail,
          push_token: cleanToken,
          platform: cleanPlatform,
          app_version: cleanVersion,
          notifications_enabled: isEnabled,
          last_seen_at: nowIso,
          disabled_at: null,
        },
        { onConflict: "push_token" }
      );
      if (!error) {
        return { registered: true, storage: "supabase", enabled: isEnabled };
      }
      if (!isMissingMobileSchemaError(error)) {
        throw error;
      }
    }
  }

  // Evict token from any previous Redis owner to mirror Supabase `onConflict: "push_token"` reassignment
  const ownerKey = `pma:mobile_push_owner:${crypto.createHash("sha256").update(cleanToken).digest("hex")}`;
  try {
    await ensureRedisConnected(400);
    if (redisClient?.isOpen) {
      const prevOwner = await redisClient.get(ownerKey);
      if (prevOwner && prevOwner !== normEmail) {
        const prevMap = await readRedisUserPushMap(prevOwner);
        if (Object.prototype.hasOwnProperty.call(prevMap, cleanToken)) {
          delete prevMap[cleanToken];
          await writeRedisUserPushMap(prevOwner, prevMap);
        }
      }
      await redisClient.set(ownerKey, normEmail, { EX: PUSH_REDIS_TTL_SECS });
    }
  } catch { }

  const map = await readRedisUserPushMap(normEmail);
  map[cleanToken] = {
    user_email: normEmail,
    push_token: cleanToken,
    platform: cleanPlatform,
    app_version: cleanVersion,
    notifications_enabled: isEnabled,
    last_seen_at: nowIso,
    disabled_at: null,
  };
  await writeRedisUserPushMap(normEmail, map);
  return { registered: true, storage: "redis", enabled: isEnabled };
}

export async function unregisterMobilePushDevice({ email, pushToken }) {
  const normEmail = normalizeEmail(email);
  const cleanToken = String(pushToken || "").trim();
  if (!normEmail || !isValidPushToken(cleanToken)) {
    return { unregistered: false };
  }

  const nowIso = new Date().toISOString();
  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.pushDevicesReady) {
      const { error } = await sb
        .from("mobile_push_devices")
        .update({ notifications_enabled: false, disabled_at: nowIso })
        .eq("user_email", normEmail)
        .eq("push_token", cleanToken);
      if (!error) return { unregistered: true };
    }
  }

  const map = await readRedisUserPushMap(normEmail);
  if (Object.prototype.hasOwnProperty.call(map, cleanToken)) {
    delete map[cleanToken];
    await writeRedisUserPushMap(normEmail, map);
  }
  return { unregistered: true };
}

/**
 * Unregisters a native push device strictly by its possession-verified token
 * so signing out after web-session expiry does not orphan push delivery.
 */
export async function unregisterMobilePushDeviceByToken({ pushToken }) {
  const cleanToken = String(pushToken || "").trim();
  if (!isValidPushToken(cleanToken)) return { unregistered: false };

  const nowIso = new Date().toISOString();
  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.pushDevicesReady) {
      const { error } = await sb
        .from("mobile_push_devices")
        .update({ notifications_enabled: false, disabled_at: nowIso })
        .eq("push_token", cleanToken);
      if (!error) return { unregistered: true };
    }
  }

  const ownerKey = `pma:mobile_push_owner:${crypto.createHash("sha256").update(cleanToken).digest("hex")}`;
  try {
    await ensureRedisConnected(400);
    if (redisClient?.isOpen) {
      const ownerEmail = await redisClient.get(ownerKey);
      if (ownerEmail) {
        const map = await readRedisUserPushMap(ownerEmail);
        if (Object.prototype.hasOwnProperty.call(map, cleanToken)) {
          delete map[cleanToken];
          await writeRedisUserPushMap(ownerEmail, map);
        }
      }
      await redisClient.del(ownerKey);
    }
  } catch { }
  return { unregistered: true };
}

export async function setMobilePushDeviceEnabled({ email, pushToken = "", enabled }) {
  const normEmail = normalizeEmail(email);
  const isEnabled = Boolean(enabled);
  const cleanToken = String(pushToken || "").trim();
  const nowIso = new Date().toISOString();
  if (!normEmail) return { updated: false, enabled: isEnabled };

  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.pushDevicesReady) {
      const patch = {
        notifications_enabled: isEnabled,
        last_seen_at: nowIso,
      };
      if (cleanToken && isValidPushToken(cleanToken) && isEnabled) {
        patch.disabled_at = null;
      }
      let q = sb
        .from("mobile_push_devices")
        .update(patch)
        .eq("user_email", normEmail);
      if (cleanToken && isValidPushToken(cleanToken)) {
        q = q.eq("push_token", cleanToken);
      } else {
        q = q.is("disabled_at", null);
      }
      const { error } = await q;
      if (!error) return { updated: true, enabled: isEnabled };
    }
  }

  const map = await readRedisUserPushMap(normEmail);
  for (const key of Object.keys(map)) {
    if (!cleanToken || key === cleanToken) {
      map[key] = { ...map[key], notifications_enabled: isEnabled, last_seen_at: nowIso };
    }
  }
  await writeRedisUserPushMap(normEmail, map);
  return { updated: true, enabled: isEnabled };
}

export async function getMobilePushStatusForUser({ email }) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) return { deviceCount: 0, enabled: false };

  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.pushDevicesReady) {
      const { data, error } = await sb
        .from("mobile_push_devices")
        .select("id, notifications_enabled, disabled_at")
        .eq("user_email", normEmail)
        .is("disabled_at", null)
        .limit(20);
      if (!error && Array.isArray(data)) {
        return {
          deviceCount: data.length,
          enabled: data.some((d) => Boolean(d.notifications_enabled)),
        };
      }
    }
  }

  const map = await readRedisUserPushMap(normEmail);
  const rows = Object.values(map).filter((r) => r && !r.disabled_at);
  return {
    deviceCount: rows.length,
    enabled: rows.some((r) => Boolean(r.notifications_enabled)),
  };
}

export async function listActivePushDevicesForEmails(emails) {
  const normEmails = Array.from(
    new Set((Array.isArray(emails) ? emails : []).map(normalizeEmail).filter(Boolean))
  );
  if (normEmails.length === 0) return [];

  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.pushDevicesReady) {
      const { data, error } = await sb
        .from("mobile_push_devices")
        .select("id, user_email, push_token, platform, notifications_enabled, disabled_at")
        .in("user_email", normEmails)
        .eq("notifications_enabled", true)
        .is("disabled_at", null)
        .limit(200);
      if (!error && Array.isArray(data)) return data;
    }
  }

  const out = [];
  for (const em of normEmails) {
    const map = await readRedisUserPushMap(em);
    for (const row of Object.values(map)) {
      if (row && row.notifications_enabled && !row.disabled_at && row.push_token) {
        out.push(row);
      }
    }
  }
  return out;
}

async function disableStalePushToken(email, pushToken) {
  const nowIso = new Date().toISOString();
  const sb = getSupabaseAdmin();
  if (sb) {
    const schema = await checkMobileSchemaStatus(sb);
    if (schema.pushDevicesReady) {
      const { error } = await sb
        .from("mobile_push_devices")
        .update({ notifications_enabled: false, disabled_at: nowIso })
        .eq("push_token", pushToken);
      if (!error) return;
      console.warn("[mobilePushService] Failed disabling stale push token in Supabase:", error.message);
    }
  }
  const map = await readRedisUserPushMap(normalizeEmail(email));
  if (Object.prototype.hasOwnProperty.call(map, pushToken)) {
    map[pushToken] = { ...map[pushToken], notifications_enabled: false, disabled_at: nowIso };
    await writeRedisUserPushMap(normalizeEmail(email), map);
  }
}

async function getFcmAccessToken() {
  const projectId = String(process.env.FCM_PROJECT_ID || "").trim();
  const clientEmail = String(process.env.FCM_CLIENT_EMAIL || "").trim();
  const privateKey = normalizePemKey(process.env.FCM_PRIVATE_KEY);
  if (!projectId || !clientEmail || !privateKey) return null;

  if (_cachedFcmToken && _cachedFcmTokenExpMs > Date.now() + 60_000) {
    return { projectId, accessToken: _cachedFcmToken };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      iss: clientEmail,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: nowSec,
      exp: nowSec + 3600,
    })
  ).toString("base64url");

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(privateKey, "base64url");
  const assertion = `${header}.${claims}.${signature}`;

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    redirect: "manual",
  });
  if (!tokenRes.ok) return null;
  const json = await tokenRes.json().catch(() => null);
  if (!json?.access_token) return null;
  _cachedFcmToken = json.access_token;
  _cachedFcmTokenExpMs = Date.now() + Math.max(300, Number(json.expires_in) || 3600) * 1000;
  return { projectId, accessToken: _cachedFcmToken };
}

function getApnsJwt() {
  const keyId = String(process.env.APNS_KEY_ID || "").trim();
  const teamId = String(process.env.APNS_TEAM_ID || process.env.APPLE_TEAM_ID || "").trim();
  const privateKey = normalizePemKey(process.env.APNS_PRIVATE_KEY);
  const topic = String(process.env.MOBILE_IOS_BUNDLE_ID || "uk.co.pulsedashboard.app").trim();
  if (!keyId || !teamId || !privateKey) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (_cachedApnsJwt && nowSec - _cachedApnsJwtIatSec < 45 * 60) {
    return { jwt: _cachedApnsJwt, topic };
  }

  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: keyId })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ iss: teamId, iat: nowSec })).toString("base64url");
  const sig = crypto.sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  _cachedApnsJwt = `${header}.${claims}.${sig.toString("base64url")}`;
  _cachedApnsJwtIatSec = nowSec;
  return { jwt: _cachedApnsJwt, topic };
}

async function sendViaFcm(device, { title, body, data }) {
  const fcm = await getFcmAccessToken();
  if (!fcm) return { sent: false, skipped: true };

  const stringData = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v !== undefined && v !== null) stringData[String(k)] = String(v);
  }

  const res = await fetch(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcm.projectId)}/messages:send`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fcm.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          token: device.push_token,
          notification: { title, body },
          data: stringData,
          android: { priority: "high" },
          apns: { payload: { aps: { sound: "default" } } },
        },
      }),
      redirect: "manual",
    }
  );

  if (res.status === 404 || res.status === 410) {
    await disableStalePushToken(device.user_email, device.push_token).catch(() => { });
    return { sent: false, disabled: true };
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    if (/UNREGISTERED|NOT_FOUND/i.test(errText)) {
      await disableStalePushToken(device.user_email, device.push_token).catch(() => { });
      return { sent: false, disabled: true };
    }
    return { sent: false, status: res.status };
  }
  return { sent: true };
}

async function sendViaApns(device, { title, body, data }) {
  const apns = getApnsJwt();
  if (!apns) return { sent: false, skipped: true };

  const host =
    process.env.APNS_USE_SANDBOX === "true"
      ? "https://api.sandbox.push.apple.com"
      : "https://api.push.apple.com";

  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const client = http2.connect(host);
    client.setTimeout(10_000, () => {
      try { client.close(); } catch { }
      done({ sent: false, reason: "timeout" });
    });
    client.on("error", () => {
      try { client.close(); } catch { }
      done({ sent: false });
    });

    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${encodeURIComponent(device.push_token)}`,
      authorization: `bearer ${apns.jwt}`,
      "apns-topic": apns.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    });
    req.setTimeout(10_000, () => {
      try { req.close(); } catch { }
      try { client.close(); } catch { }
      done({ sent: false, reason: "timeout" });
    });

    let statusCode = 0;
    let bodyText = "";
    req.on("response", (headers) => {
      statusCode = Number(headers[":status"] || 0);
    });
    req.on("data", (chunk) => {
      if (bodyText.length < 1024) bodyText += String(chunk);
    });
    req.on("end", async () => {
      try { client.close(); } catch { }
      let apnsReason = "";
      if (bodyText) {
        try { apnsReason = String(JSON.parse(bodyText)?.reason || ""); } catch { }
      }
      const isPermanentTokenInvalid =
        statusCode === 410 ||
        (statusCode === 400 && (apnsReason === "BadDeviceToken" || apnsReason === "DeviceTokenNotForTopic"));
      if (isPermanentTokenInvalid) {
        await disableStalePushToken(device.user_email, device.push_token).catch(() => { });
        done({ sent: false, disabled: true, reason: apnsReason || "unregistered" });
        return;
      }
      done({ sent: statusCode >= 200 && statusCode < 300, status: statusCode, ...(apnsReason ? { reason: apnsReason } : {}) });
    });
    req.on("error", () => {
      try { client.close(); } catch { }
      done({ sent: false });
    });

    req.write(
      JSON.stringify({
        aps: {
          alert: { title, body },
          sound: "default",
        },
        ...(data || {}),
      })
    );
    req.end();
  });
}

/**
 * Dispatches native push notifications to all active devices registered for
 * the given recipient emails. No-ops cleanly when push provider env vars
 * are absent.
 */
export async function sendMobilePushToUsers(
  emails,
  { title = "Pulse", body = "", data = {}, sanitizeForNonAdmin = true } = {}
) {
  const hasFcm = Boolean(
    process.env.FCM_PROJECT_ID && process.env.FCM_CLIENT_EMAIL && process.env.FCM_PRIVATE_KEY
  );
  const hasApns = Boolean(
    process.env.APNS_KEY_ID &&
      (process.env.APNS_TEAM_ID || process.env.APPLE_TEAM_ID) &&
      process.env.APNS_PRIVATE_KEY
  );
  if (!hasFcm && !hasApns) {
    return { sentCount: 0, skipped: true };
  }

  const devices = await listActivePushDevicesForEmails(emails).catch(() => []);
  if (devices.length === 0) return { sentCount: 0, deviceCount: 0 };

  const safeTitle = String(sanitizeForNonAdmin ? sanitizeSpreadsheetTerms(title) : title).slice(0, 120);
  const safeBody = String(sanitizeForNonAdmin ? sanitizeSpreadsheetTerms(body) : body).slice(0, 240);

  let sentCount = 0;
  for (const device of devices) {
    try {
      let res = { sent: false };
      if (device.platform === "ios" && isLikelyApnsHexToken(device.push_token)) {
        if (hasApns) {
          res = await sendViaApns(device, { title: safeTitle, body: safeBody, data });
        }
      } else if (hasFcm) {
        res = await sendViaFcm(device, { title: safeTitle, body: safeBody, data });
      }
      if (res?.sent) sentCount += 1;
    } catch { }
  }
  return { sentCount, deviceCount: devices.length };
}
