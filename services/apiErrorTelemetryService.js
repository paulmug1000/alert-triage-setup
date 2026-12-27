/**
 * ============================================================================
 * PULSE API 500 TELEMETRY SERVICE (services/apiErrorTelemetryService.js)
 * ============================================================================
 * Captures server-side HTTP 5xx responses across Pulse API routes into a
 * bounded Redis ring buffer (`pulse:watchdog:api_500_events`) so Watchdog
 * Check #18 (`api_500_errors`) can surface them in PMA Home and alert emails.
 *
 * Security & privacy guarantees:
 *   - Strict production gating (`VERCEL_ENV === "production"` unless explicitly
 *     overridden) so local dev/test runs sharing production Redis never pollute
 *     live telemetry.
 *   - Never records request bodies, cookies, headers, emails, or query params.
 *   - Redacts JWTs, Bearer tokens, opaque tokens, emails, and URL queries.
 */

import { waitUntil } from "@vercel/functions";
import { redisClient, ensureRedisConnected, withRedisTimeout } from "./redisClient.js";
import { SYSTEM_VERSION } from "../config/version.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/apiErrorTelemetryService.js must never run in browser code.");
}

export const API_500_EVENTS_REDIS_KEY = "pulse:watchdog:api_500_events";
export const API_500_ACK_REDIS_KEY = "pulse:watchdog:api_500_acked_at";
export const API_500_MAX_EVENTS = 100;
export const API_500_TTL_SECS = 24 * 3600;
export const API_500_LOOKBACK_MS = 2 * 3600 * 1000;

export const UI_CRASH_EVENTS_REDIS_KEY = "pulse:watchdog:ui_crash_events";
export const UI_CRASH_ACK_REDIS_KEY = "pulse:watchdog:ui_crash_acked_at";
export const UI_CRASH_MAX_EVENTS = 50;
export const UI_CRASH_TTL_SECS = 24 * 3600;
export const UI_CRASH_LOOKBACK_MS = 2 * 3600 * 1000;

const MAX_IN_MEMORY_EVENTS = 25;
const SAFE_ACTION_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;
const UUID_SEGMENT_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_TOKEN_SEGMENT_RE = /(?:^|\/)[A-Za-z0-9_-]{24,}(?=\/|$)/g;
const UI_SAFE_QUERY_KEYS = new Set(["nav", "view", "tab", "section"]);
const SAFE_QUERY_VAL_RE = /^[a-zA-Z0-9_-]{1,40}$/;

const _resTelemetryState = new WeakMap();
const _inMemoryFallbackEvents = [];
let _inMemoryAckedAtMs = 0;
const _inMemoryUiCrashEvents = [];
let _inMemoryUiCrashAckedAtMs = 0;

/**
 * Returns true when interactive/backend API 5xx telemetry recording is enabled.
 * Defaults to true ONLY in Vercel production (`VERCEL_ENV === "production"`).
 */
export function isApi500TelemetryEnabled() {
  const override = String(process.env.PULSE_ENABLE_API_500_TELEMETRY || "").trim().toLowerCase();
  if (override === "true") return true;
  if (override === "false") return false;
  return String(process.env.VERCEL_ENV || "").trim().toLowerCase() === "production";
}

/**
 * Strips query/hash parameters and replaces UUIDs/long IDs in URL paths with `:id`.
 */
export function normalizeApiRoute_(rawUrl) {
  const withoutQuery = String(rawUrl || "")
    .split("#")[0]
    .split("?")[0]
    .trim();
  if (!withoutQuery) return "/api/unknown";
  const collapsed = withoutQuery.replace(/\/{2,}/g, "/");
  const normalized = collapsed
    .replace(UUID_SEGMENT_RE, ":id")
    .replace(LONG_TOKEN_SEGMENT_RE, "/:id");
  return normalized.slice(0, 120) || "/api/unknown";
}

/**
 * Extracts a safe identifier-only `action` string from `req.body` or `req.query`.
 */
export function extractSafeAction_(req) {
  const raw = req?.body?.action ?? req?.query?.action;
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return SAFE_ACTION_RE.test(trimmed) ? trimmed : "";
}

/**
 * Collapses whitespace and scrubs JWTs, Bearer tokens, `ws_` tokens, emails,
 * and URL query strings before persisting or surfacing error messages.
 */
export function sanitizeApi500ErrorMessage_(raw) {
  if (raw === null || raw === undefined) return "";
  const text = String(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!text) return "";
  return text
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted-jwt]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\bws_[A-Za-z0-9_-]{12,}/g, "[redacted-token]")
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[redacted-email]")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]+/gi, "$1?[redacted]")
    .trim()
    .slice(0, 180);
}

function parsePayloadObject_(payload) {
  if (!payload) return null;
  if (typeof payload === "object" && !Buffer.isBuffer(payload) && !Array.isArray(payload)) {
    return payload;
  }
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Extracts a sanitized error summary string from a response payload.
 */
export function extractErrorFromPayload_(payload) {
  const obj = parsePayloadObject_(payload);
  if (obj) {
    if (typeof obj.error === "string" && obj.error.trim()) {
      return sanitizeApi500ErrorMessage_(obj.error);
    }
    if (typeof obj.message === "string" && obj.message.trim()) {
      return sanitizeApi500ErrorMessage_(obj.message);
    }
    return "";
  }
  if (typeof payload === "string") {
    return sanitizeApi500ErrorMessage_(payload);
  }
  return "";
}

/**
 * Determines whether an HTTP response should be recorded as an unexpected 5xx incident.
 * Excludes intentional global pause 503 responses and manual integration test 502 failures.
 */
export function shouldRecordApi500Response_(statusCode, payload) {
  const status = Number(statusCode || 200);
  if (!Number.isFinite(status) || status < 500 || status > 599) {
    return false;
  }
  const obj = parsePayloadObject_(payload);
  if (obj?.pausedByGlobalControl === true) {
    return false;
  }
  if (status === 502 && obj?.verified === false) {
    return false;
  }
  return true;
}

/**
 * Resolves a PII-free caller role label (`Admin`, `ClientManager`, `System/Cron`, etc.).
 */
export function resolveCallerRole_(req, sessionUser) {
  if (req?.isCronAuthorized || req?.isSystemAuthorized) {
    return "System/Cron";
  }
  const user = sessionUser || req?._liveSessionUser || null;
  if (user && typeof user === "object") {
    return String(user.role || (user.isAdmin ? "Admin" : "User")).trim().slice(0, 32) || "User";
  }
  return "Anonymous";
}

function parseTimestampMs_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (!val) return 0;
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Normalizes a browser route pathname while preserving safe navigation query keys
 * (`nav`, `view`, `tab`, `section`) and stripping all other query params/tokens.
 */
export function normalizeUiRoute_(rawUrl) {
  const full = String(rawUrl || "/").split("#")[0].trim();
  const qIdx = full.indexOf("?");
  const pathname = normalizeApiRoute_(qIdx === -1 ? full : full.slice(0, qIdx));
  if (qIdx === -1) return pathname;
  const rawQuery = full.slice(qIdx + 1);
  if (!rawQuery) return pathname;
  const safePairs = [];
  const params = new URLSearchParams(rawQuery);
  for (const [k, v] of params.entries()) {
    const lk = String(k || "").trim().toLowerCase();
    const sv = String(v || "").trim();
    if (UI_SAFE_QUERY_KEYS.has(lk) && SAFE_QUERY_VAL_RE.test(sv)) {
      safePairs.push(`${lk}=${encodeURIComponent(sv)}`);
      if (safePairs.length >= 3) break;
    }
  }
  return safePairs.length > 0 ? `${pathname}?${safePairs.join("&")}`.slice(0, 160) : pathname;
}

/**
 * Strips URLs, query strings, emails, and tokens from a JS error stack and keeps
 * up to the top 2 frames for Watchdog diagnostics.
 */
export function sanitizeUiStackTop_(rawStack) {
  if (!rawStack) return "";
  const lines = String(rawStack)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const frameLines = lines.filter((l) => /^at\s+/i.test(l) || /@/.test(l)).slice(0, 2);
  const chosen = frameLines.length > 0 ? frameLines : lines.slice(0, 2);
  return chosen
    .map((line) =>
      line
        .replace(/https?:\/\/[^\s):]+/gi, (m) => {
          const base = m.split("?")[0].split("#")[0];
          const seg = base.split("/").pop() || "bundle";
          return seg.slice(0, 48);
        })
        .replace(/webpack-internal:\/\/\/[^\s):]+/gi, (m) => (m.split("/").pop() || "module").slice(0, 48))
        .replace(/\?[^\s):]+/g, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean)
    .join(" | ")
    .slice(0, 180);
}

/**
 * Pushes a serialized event (plus any drained L1 fallback events from an earlier
 * Redis disconnect) into a bounded Redis list using pipelined `multi()` when available.
 */
async function flushRingBufferToRedis_(redisKey, maxItems, ttlSecs, l1Buffer, normalizedEvent, opName) {
  const drained = l1Buffer.length > 0 ? l1Buffer.splice(0, l1Buffer.length) : [];
  // Keep chronological newest-first order: push drained oldest-first, then new event last (becomes index 0).
  const batch = [...drained.reverse(), normalizedEvent];
  const serializedBatch = batch.map((e) => JSON.stringify(e));

  try {
    await withRedisTimeout(async () => {
      if (typeof redisClient.multi === "function") {
        const tx = redisClient.multi();
        for (const s of serializedBatch) {
          tx.lPush(redisKey, s);
        }
        if (typeof tx.lTrim === "function") {
          tx.lTrim(redisKey, 0, maxItems - 1);
        }
        if (typeof tx.expire === "function") {
          tx.expire(redisKey, ttlSecs);
        }
        await tx.exec();
      } else {
        for (const s of serializedBatch) {
          await redisClient.lPush(redisKey, s);
        }
        const tailOps = [];
        if (typeof redisClient.lTrim === "function") {
          tailOps.push(redisClient.lTrim(redisKey, 0, maxItems - 1));
        }
        if (typeof redisClient.expire === "function") {
          tailOps.push(redisClient.expire(redisKey, ttlSecs));
        }
        if (tailOps.length > 0) await Promise.all(tailOps);
      }
    }, 1500, opName);
    return true;
  } catch (err) {
    // Restore drained items newest-first so transient Redis errors do not drop telemetry
    for (let i = batch.length - 1; i >= 0; i--) {
      l1Buffer.unshift(batch[i]);
    }
    if (l1Buffer.length > MAX_IN_MEMORY_EVENTS) {
      l1Buffer.length = MAX_IN_MEMORY_EVENTS;
    }
    throw err;
  }
}

/**
 * Wraps a background `waitUntil` promise so unhandled rejections are logged and
 * recorded in API 5xx telemetry rather than failing silently.
 */
export function trackBackgroundPromise(promise, meta = {}) {
  const tracked = Promise.resolve(promise).catch(async (err) => {
    const errMsg = err?.message ? String(err.message) : String(err || "Background task failed");
    console.error(`[BackgroundTask] ${meta.route || "/api/background"} [${meta.action || "waitUntil"}]:`, errMsg);
    await recordApi500Event(
      {
        status: 500,
        method: meta.method || "BG",
        route: meta.route || "/api/background",
        action: meta.action || "waitUntil",
        error: errMsg,
        role: meta.role || "System/Background",
      },
      { forceRecord: Boolean(meta.forceRecord) }
    ).catch(() => {});
  });
  if (typeof waitUntil === "function") {
    try {
      waitUntil(tracked);
    } catch (_) {}
  }
  return tracked;
}

/**
 * Persists a single sanitized API 5xx telemetry event into Redis (or bounded L1 fallback).
 */
export async function recordApi500Event(event, { forceRecord = false } = {}) {
  if (!forceRecord && !isApi500TelemetryEnabled()) {
    return false;
  }

  const normalized = {
    at: event?.at ? String(event.at) : new Date().toISOString(),
    status: Number(event?.status || 500),
    method: String(event?.method || "GET").toUpperCase().slice(0, 12),
    route: normalizeApiRoute_(event?.route),
    action: SAFE_ACTION_RE.test(String(event?.action || "").trim())
      ? String(event.action).trim()
      : "",
    error: sanitizeApi500ErrorMessage_(event?.error || ""),
    role: String(event?.role || "Anonymous").trim().slice(0, 32) || "Anonymous",
    release: String(event?.release || SYSTEM_VERSION).trim().slice(0, 24),
  };

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen && typeof redisClient.lPush === "function") {
      await flushRingBufferToRedis_(
        API_500_EVENTS_REDIS_KEY,
        API_500_MAX_EVENTS,
        API_500_TTL_SECS,
        _inMemoryFallbackEvents,
        normalized,
        "api_500_record"
      );
      return true;
    }

    _inMemoryFallbackEvents.unshift(normalized);
    if (_inMemoryFallbackEvents.length > MAX_IN_MEMORY_EVENTS) {
      _inMemoryFallbackEvents.length = MAX_IN_MEMORY_EVENTS;
    }
    return true;
  } catch (err) {
    console.warn("[Api500Telemetry] Failed recording 5xx event:", err?.message || err);
    return false;
  }
}

/**
 * Reads recorded API 5xx events and latest admin acknowledgement timestamp.
 */
export async function readApi500TelemetryState() {
  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen && typeof redisClient.lRange === "function") {
      const [rawList, ackRaw] = await withRedisTimeout(
        () =>
          Promise.all([
            redisClient.lRange(API_500_EVENTS_REDIS_KEY, 0, API_500_MAX_EVENTS - 1),
            typeof redisClient.get === "function" ? redisClient.get(API_500_ACK_REDIS_KEY) : Promise.resolve(null),
          ]),
        1500,
        "api_500_read"
      );
      const events = [];
      for (const raw of Array.isArray(rawList) ? rawList : []) {
        if (!raw) continue;
        try {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (parsed && typeof parsed === "object") events.push(parsed);
        } catch {
          // Ignore malformed ring-buffer entries
        }
      }
      const ackedAtMs = parseTimestampMs_(ackRaw);
      return { events, ackedAtMs };
    }
  } catch (err) {
    console.warn("[Api500Telemetry] Failed reading telemetry state:", err?.message || err);
  }

  return {
    events: [..._inMemoryFallbackEvents],
    ackedAtMs: _inMemoryAckedAtMs,
  };
}

/**
 * Clears recorded API 5xx events and sets an acknowledgement timestamp so the
 * watchdog banner disappears immediately until any future error arrives.
 */
export async function clearApi500Telemetry({ now = Date.now() } = {}) {
  const nowIso = new Date(now).toISOString();
  _inMemoryFallbackEvents.length = 0;
  _inMemoryAckedAtMs = now;

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      await withRedisTimeout(async () => {
        if (typeof redisClient.del === "function") {
          await redisClient.del(API_500_EVENTS_REDIS_KEY);
        }
        if (typeof redisClient.set === "function") {
          await redisClient.set(API_500_ACK_REDIS_KEY, nowIso, { EX: API_500_TTL_SECS });
        }
      }, 1500, "api_500_clear");
    }
  } catch (err) {
    console.warn("[Api500Telemetry] Failed clearing Redis 5xx telemetry:", err?.message || err);
  }

  return { clearedAt: nowIso };
}

/**
 * Resets in-memory fallback buffers for isolated unit/reliability tests.
 */
export function _resetApi500FallbackForTest() {
  _inMemoryFallbackEvents.length = 0;
  _inMemoryAckedAtMs = 0;
}

/**
 * Evaluates Watchdog Check #18 (`api_500_errors`) over a 2-hour rolling window.
 */
export function evaluateApi500Events_({
  events = [],
  now = Date.now(),
  ackedAtMs = 0,
  lookbackMs = API_500_LOOKBACK_MS,
} = {}) {
  const futureGuardMs = now + 5 * 60 * 1000;
  const recent = [];

  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== "object") continue;
    const status = Number(ev.status || 0);
    if (!Number.isFinite(status) || status < 500 || status > 599) continue;
    const atMs = parseTimestampMs_(ev.at);
    if (!atMs || atMs > futureGuardMs) continue;
    if (ackedAtMs > 0 && atMs <= ackedAtMs) continue;
    if (now - atMs > lookbackMs) continue;
    recent.push({ ...ev, status, atMs });
  }

  if (recent.length === 0) return null;

  const groupMap = new Map();
  let latestOverallMs = 0;
  let latestOverallAt = "";

  for (const ev of recent) {
    const method = String(ev.method || "GET").toUpperCase();
    const route = normalizeApiRoute_(ev.route);
    const action = SAFE_ACTION_RE.test(String(ev.action || "").trim()) ? String(ev.action).trim() : "";
    const label = `${method} ${route}${action ? ` [${action}]` : ""}`;

    if (ev.atMs >= latestOverallMs) {
      latestOverallMs = ev.atMs;
      latestOverallAt = ev.at || new Date(ev.atMs).toISOString();
    }

    let grp = groupMap.get(label);
    if (!grp) {
      grp = {
        label,
        count: 0,
        latestAtMs: 0,
        latestAt: "",
        latestStatus: ev.status,
        latestError: "",
        statuses: new Set(),
      };
      groupMap.set(label, grp);
    }
    grp.count += 1;
    grp.statuses.add(ev.status);
    if (ev.atMs >= grp.latestAtMs) {
      grp.latestAtMs = ev.atMs;
      grp.latestAt = ev.at || new Date(ev.atMs).toISOString();
      grp.latestStatus = ev.status;
      if (ev.error) {
        grp.latestError = sanitizeApi500ErrorMessage_(ev.error);
      }
    } else if (!grp.latestError && ev.error) {
      grp.latestError = sanitizeApi500ErrorMessage_(ev.error);
    }
  }

  const groups = [...groupMap.values()].sort(
    (a, b) => b.count - a.count || b.latestAtMs - a.latestAtMs
  );
  const totalCount = recent.length;
  const distinctEndpoints = groups.length;
  const isCritical = totalCount >= 3 || distinctEndpoints >= 2;

  const topSamples = groups.slice(0, 4).map((g) => {
    const errPart = g.latestError ? ` — ${g.latestError}` : "";
    return `${g.label} (${g.latestStatus} ×${g.count}${errPart})`;
  });
  const remainder = groups.length > 4 ? ` (+${groups.length - 4} more)` : "";
  const windowHours = Math.max(1, Math.round(lookbackMs / 3600000));

  return {
    id: "api_500_errors",
    severity: isCritical ? "critical" : "warning",
    immediateEmail: isCritical,
    needsEmail: true,
    title: `${totalCount} server error${totalCount === 1 ? "" : "s"} recorded across ${distinctEndpoints} ${distinctEndpoints === 1 ? "endpoint" : "endpoints"} in the last ${windowHours}h`,
    detail: `${topSamples.join("; ")}${remainder}`,
    totalCount,
    distinctEndpoints,
    latestAt: latestOverallAt,
  };
}

/**
 * Installs an idempotent HTTP 5xx telemetry observer on Next.js `(req, res)`.
 * Safe to invoke multiple times per request; updates `sessionUser` role context
 * once session resolution finishes.
 */
export function installApi500TelemetryHook(req, res, sessionUser = undefined) {
  if (!res || typeof res !== "object") return;

  const existing = _resTelemetryState.get(res);
  if (existing) {
    if (sessionUser !== undefined) {
      existing.sessionUser = sessionUser;
    }
    return;
  }

  const state = { sessionUser, handled: false };
  _resTelemetryState.set(res, state);

  const captureResponse_ = (payload, fallbackReason) => {
    if (state.handled) return;
    const status = Number(res.statusCode || 200);
    if (!Number.isFinite(status) || status < 500 || status > 599) return;

    // Lock synchronously so downstream res.send / finish never overrides a skip or double-records
    state.handled = true;

    if (!shouldRecordApi500Response_(status, payload)) return;
    if (!isApi500TelemetryEnabled()) return;

    const rawUnmasked =
      typeof res._rawTelemetryError === "string" && res._rawTelemetryError.trim()
        ? sanitizeApi500ErrorMessage_(res._rawTelemetryError)
        : "";
    const event = {
      at: new Date().toISOString(),
      status,
      method: String(req?.method || "GET").toUpperCase(),
      route: normalizeApiRoute_(req?.url || ""),
      action: extractSafeAction_(req),
      error: rawUnmasked || extractErrorFromPayload_(payload) || sanitizeApi500ErrorMessage_(fallbackReason),
      role: resolveCallerRole_(req, state.sessionUser),
      release: SYSTEM_VERSION,
    };

    const p = recordApi500Event(event, { forceRecord: true }).catch(() => { });
    if (typeof waitUntil === "function") {
      try {
        waitUntil(p);
      } catch (_) { }
    }
  };

  if (typeof res.json === "function") {
    const origJson = res.json.bind(res);
    res.json = function telemetryJson(payload) {
      captureResponse_(payload, "");
      return origJson(payload);
    };
  }

  if (typeof res.send === "function") {
    const origSend = res.send.bind(res);
    res.send = function telemetrySend(payload) {
      captureResponse_(payload, "");
      return origSend(payload);
    };
  }

  if (typeof res.once === "function") {
    res.once("finish", () => {
      captureResponse_(null, `Unhandled server error (HTTP ${res.statusCode || 500})`);
    });
  }
}

/**
 * Persists a single sanitized browser UI crash event into Redis (or bounded L1 fallback).
 */
export async function recordUiCrashEvent(event, { forceRecord = false } = {}) {
  if (!forceRecord && !isApi500TelemetryEnabled()) {
    return false;
  }

  const normalized = {
    at: event?.at ? String(event.at) : new Date().toISOString(),
    route: normalizeUiRoute_(event?.route || "/"),
    component: sanitizeApi500ErrorMessage_(event?.component || "").slice(0, 80),
    error: sanitizeApi500ErrorMessage_(event?.error || "UI render error"),
    stack: sanitizeUiStackTop_(event?.stack || ""),
    role: String(event?.role || "Anonymous").trim().slice(0, 32) || "Anonymous",
    release: String(event?.release || SYSTEM_VERSION).trim().slice(0, 24),
  };

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen && typeof redisClient.lPush === "function") {
      await flushRingBufferToRedis_(
        UI_CRASH_EVENTS_REDIS_KEY,
        UI_CRASH_MAX_EVENTS,
        UI_CRASH_TTL_SECS,
        _inMemoryUiCrashEvents,
        normalized,
        "ui_crash_record"
      );
      return true;
    }

    _inMemoryUiCrashEvents.unshift(normalized);
    if (_inMemoryUiCrashEvents.length > MAX_IN_MEMORY_EVENTS) {
      _inMemoryUiCrashEvents.length = MAX_IN_MEMORY_EVENTS;
    }
    return true;
  } catch (err) {
    console.warn("[Api500Telemetry] Failed recording UI crash event:", err?.message || err);
    return false;
  }
}

/**
 * Reads recorded browser UI crash events and latest admin acknowledgement timestamp.
 */
export async function readUiCrashTelemetryState() {
  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen && typeof redisClient.lRange === "function") {
      const [rawList, ackRaw] = await withRedisTimeout(
        () =>
          Promise.all([
            redisClient.lRange(UI_CRASH_EVENTS_REDIS_KEY, 0, UI_CRASH_MAX_EVENTS - 1),
            typeof redisClient.get === "function" ? redisClient.get(UI_CRASH_ACK_REDIS_KEY) : Promise.resolve(null),
          ]),
        1500,
        "ui_crash_read"
      );
      const events = [];
      for (const raw of Array.isArray(rawList) ? rawList : []) {
        if (!raw) continue;
        try {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (parsed && typeof parsed === "object") events.push(parsed);
        } catch {
          // Ignore malformed ring-buffer entries
        }
      }
      return { events, ackedAtMs: parseTimestampMs_(ackRaw) };
    }
  } catch (err) {
    console.warn("[Api500Telemetry] Failed reading UI crash telemetry state:", err?.message || err);
  }

  return {
    events: [..._inMemoryUiCrashEvents],
    ackedAtMs: _inMemoryUiCrashAckedAtMs,
  };
}

/**
 * Clears recorded browser UI crash events and sets an acknowledgement timestamp.
 */
export async function clearUiCrashTelemetry({ now = Date.now() } = {}) {
  const nowIso = new Date(now).toISOString();
  _inMemoryUiCrashEvents.length = 0;
  _inMemoryUiCrashAckedAtMs = now;

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      await withRedisTimeout(async () => {
        if (typeof redisClient.del === "function") {
          await redisClient.del(UI_CRASH_EVENTS_REDIS_KEY);
        }
        if (typeof redisClient.set === "function") {
          await redisClient.set(UI_CRASH_ACK_REDIS_KEY, nowIso, { EX: UI_CRASH_TTL_SECS });
        }
      }, 1500, "ui_crash_clear");
    }
  } catch (err) {
    console.warn("[Api500Telemetry] Failed clearing Redis UI crash telemetry:", err?.message || err);
  }

  return { clearedAt: nowIso };
}

/**
 * Resets in-memory UI crash fallback buffers for isolated unit/reliability tests.
 */
export function _resetUiCrashFallbackForTest() {
  _inMemoryUiCrashEvents.length = 0;
  _inMemoryUiCrashAckedAtMs = 0;
}

/**
 * Evaluates Watchdog UI crash events (`ui_client_crashes`) over a 2-hour rolling window.
 */
export function evaluateUiCrashEvents_({
  events = [],
  now = Date.now(),
  ackedAtMs = 0,
  lookbackMs = UI_CRASH_LOOKBACK_MS,
} = {}) {
  const futureGuardMs = now + 5 * 60 * 1000;
  const recent = [];

  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== "object") continue;
    const atMs = parseTimestampMs_(ev.at);
    if (!atMs || atMs > futureGuardMs) continue;
    if (ackedAtMs > 0 && atMs <= ackedAtMs) continue;
    if (now - atMs > lookbackMs) continue;
    recent.push({ ...ev, atMs });
  }

  if (recent.length === 0) return null;

  const groupMap = new Map();
  let latestOverallMs = 0;
  let latestOverallAt = "";

  for (const ev of recent) {
    const route = normalizeUiRoute_(ev.route || "/");
    const errText = sanitizeApi500ErrorMessage_(ev.error || "UI render error");
    const stackText = sanitizeUiStackTop_(ev.stack || "");
    const label = `${route}`;

    if (ev.atMs >= latestOverallMs) {
      latestOverallMs = ev.atMs;
      latestOverallAt = ev.at || new Date(ev.atMs).toISOString();
    }

    let grp = groupMap.get(label);
    if (!grp) {
      grp = {
        label,
        count: 0,
        latestAtMs: 0,
        latestError: "",
        latestStack: "",
        component: "",
      };
      groupMap.set(label, grp);
    }
    grp.count += 1;
    if (ev.atMs >= grp.latestAtMs) {
      grp.latestAtMs = ev.atMs;
      grp.latestError = errText;
      if (stackText) grp.latestStack = stackText;
      if (ev.component) grp.component = sanitizeApi500ErrorMessage_(ev.component).slice(0, 80);
    }
  }

  const groups = [...groupMap.values()].sort(
    (a, b) => b.count - a.count || b.latestAtMs - a.latestAtMs
  );
  const totalCount = recent.length;
  const pagingCount = recent.filter((ev) => String(ev.role || "").trim() !== "Anonymous").length;
  const distinctRoutes = groups.length;
  const isCritical = pagingCount >= 3;
  const topSamples = groups.slice(0, 4).map((g) => {
    const compPart = g.component ? ` (${g.component})` : "";
    const stackPart = g.latestStack && !g.latestError.includes(g.latestStack) ? ` [${g.latestStack}]` : "";
    return `${g.label}${compPart} ×${g.count} — ${g.latestError}${stackPart}`;
  });
  const remainder = groups.length > 4 ? ` (+${groups.length - 4} more)` : "";
  const windowHours = Math.max(1, Math.round(lookbackMs / 3600000));

  return {
    id: "ui_client_crashes",
    severity: isCritical ? "critical" : "warning",
    immediateEmail: isCritical,
    needsEmail: true,
    title: `${totalCount} browser interface error${totalCount === 1 ? "" : "s"} recorded across ${distinctRoutes} ${distinctRoutes === 1 ? "route" : "routes"} in the last ${windowHours}h`,
    detail: `${topSamples.join("; ")}${remainder}`,
    totalCount,
    distinctRoutes,
    latestAt: latestOverallAt,
  };
}
