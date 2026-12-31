/**
 * ============================================================================
 * SUPABASE SERVER-ONLY CLIENT & MULTI-TENANT SECURITY BOUNDARY
 * ============================================================================
 *
 * Security invariants:
 * 1. Strictly server-only: throws immediately if imported in a browser bundle.
 * 2. Never uses NEXT_PUBLIC_SUPABASE_* environment variables.
 * 3. Provides `withTenantScope` to enforce user-to-client authorization before
 *    running any tenant-scoped query.
 * 4. Manages the runtime Control Plane source toggle ('sheets' | 'supabase')
 *    with sub-millisecond in-memory caching + Redis/Supabase persistence.
 */

import { createClient } from "@supabase/supabase-js";
import { redisClient } from "./redisClient.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/supabaseClient.js must never be imported in client-side browser code.");
}

export const CONTROL_PLANE_SOURCE_REDIS_KEY = "pulse:config:control_plane_source";
export const SUPABASE_FETCH_TIMEOUT_MS = 45000;

export function isRetryableSupabasePgErrorBody_(bodyText = "") {
  const s = String(bodyText || "");
  if (!s) return { retryable: false, code: "" };
  if (s.includes("57014") || /canceling statement due to statement timeout/i.test(s)) {
    return { retryable: true, code: "57014" };
  }
  if (s.includes("40P01") || /deadlock detected/i.test(s)) {
    return { retryable: true, code: "40P01" };
  }
  if (s.includes("40001") || /could not serialize access/i.test(s)) {
    return { retryable: true, code: "40001" };
  }
  if (s.includes("55P03") || /lock not available/i.test(s)) {
    return { retryable: true, code: "55P03" };
  }
  return { retryable: false, code: "" };
}

export function createBoundedSupabaseFetch_(
  timeoutMs = SUPABASE_FETCH_TIMEOUT_MS,
  { baseFetch = null, maxRetries = 2, baseDelayMs = 450, sleepFn = null } = {}
) {
  const sleep = typeof sleepFn === "function" ? sleepFn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const boundedRetries = Math.max(0, Math.min(4, Number.isFinite(Number(maxRetries)) ? Math.floor(Number(maxRetries)) : 2));

  return async (input, init = {}) => {
    const fetchImpl = typeof baseFetch === "function" ? baseFetch : globalThis.fetch;
    const method = String(init?.method || (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET") || "GET").toUpperCase();
    const isReadMethod = method === "GET" || method === "HEAD";
    const canRetryBody = !(typeof ReadableStream !== "undefined" && init?.body instanceof ReadableStream);
    const deadlineMs = Date.now() + Math.max(1000, Number(timeoutMs) || SUPABASE_FETCH_TIMEOUT_MS);

    for (let attempt = 0; attempt <= boundedRetries; attempt++) {
      const remainingMs = Math.max(1000, deadlineMs - Date.now());
      let signal = init?.signal;
      if (typeof AbortSignal?.timeout === "function") {
        const timeoutSignal = AbortSignal.timeout(remainingMs);
        signal =
          init?.signal && typeof AbortSignal.any === "function"
            ? AbortSignal.any([init.signal, timeoutSignal])
            : init?.signal || timeoutSignal;
      }

      try {
        const res = await fetchImpl(input, signal ? { ...init, signal } : init);
        if (!res || res.status < 500) {
          return res;
        }
        if (attempt >= boundedRetries || !canRetryBody || init?.signal?.aborted) {
          return res;
        }

        const bodyText = typeof res.clone === "function" ? await res.clone().text().catch(() => "") : "";
        const pgErr = isRetryableSupabasePgErrorBody_(bodyText);
        const reqUrl =
          typeof input === "string"
            ? input
            : typeof input?.url === "string"
              ? input.url
              : String(input || "");
        const isCommitRecalcRpcTimeout =
          pgErr.code === "57014" &&
          /\/rest\/v1\/rpc\/commit_recalc_core_outputs_tx(?:\?|$)/i.test(reqUrl);
        const isTransientGateway = isReadMethod && (res.status === 502 || res.status === 503 || res.status === 504);
        if (isCommitRecalcRpcTimeout || (!pgErr.retryable && !isTransientGateway)) {
          return res;
        }

        const rawDelay = Math.round(
          Math.max(1, Number(baseDelayMs) || 450) * Math.pow(2.5, attempt) +
            Math.random() * Math.min(250, Math.max(1, Number(baseDelayMs) || 450))
        );
        const budgetLeftMs = Math.max(0, deadlineMs - Date.now() - 1500);
        const delayMs = Math.min(rawDelay, budgetLeftMs);
        if (delayMs <= 0) {
          return res;
        }

        console.warn(
          `[supabaseClient] Transient DB error (${method} HTTP ${res.status}${pgErr.code ? ` ${pgErr.code}` : ""}); retrying ${attempt + 1}/${boundedRetries} in ${delayMs}ms`
        );
        await sleep(delayMs);
        if (init?.signal?.aborted) {
          return res;
        }
      } catch (err) {
        const canRetryErr =
          isReadMethod &&
          canRetryBody &&
          attempt < boundedRetries &&
          !init?.signal?.aborted &&
          err?.name !== "AbortError";
        if (!canRetryErr) {
          throw err;
        }
        const rawDelay = Math.round(
          Math.max(1, Number(baseDelayMs) || 450) * Math.pow(2.5, attempt) +
            Math.random() * Math.min(250, Math.max(1, Number(baseDelayMs) || 450))
        );
        const budgetLeftMs = Math.max(0, deadlineMs - Date.now() - 1500);
        const delayMs = Math.min(rawDelay, budgetLeftMs);
        if (delayMs <= 0) {
          throw err;
        }
        console.warn(
          `[supabaseClient] Transient network error on ${method} (${err?.message || "fetch error"}); retrying ${attempt + 1}/${boundedRetries} in ${delayMs}ms`
        );
        await sleep(delayMs);
        if (init?.signal?.aborted) {
          throw err;
        }
      }
    }
  };
}

let _supabaseAdminInstance = null;
let _cachedControlPlaneSource = null;
let _cachedControlPlaneSourceAt = 0;
const SOURCE_CACHE_TTL_MS = 15000; // 15 seconds in-memory cache

function normalizeClientKey(str) {
  return String(str || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

/**
 * Checks whether server-side Supabase credentials are configured.
 */
export function isSupabaseConfigured() {
  const url = String(process.env.SUPABASE_URL || "").trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  return Boolean(url && key && url.startsWith("https://"));
}

/**
 * Returns the singleton server-side Supabase client using the Service Role key.
 * Returns null if SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY are not yet configured.
 */
export function getSupabaseAdmin() {
  if (!isSupabaseConfigured()) return null;
  if (_supabaseAdminInstance) return _supabaseAdminInstance;

  if (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_URL) {
    console.warn("⚠️ SECURITY WARNING: NEXT_PUBLIC_SUPABASE_* environment variables detected. Remove them so Supabase is never exposed to the browser.");
  }

  const url = String(process.env.SUPABASE_URL).trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY).trim();

  _supabaseAdminInstance = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: createBoundedSupabaseFetch_(),
    },
  });

  return _supabaseAdminInstance;
}

/**
 * Returns the active Control Plane source ('sheets' | 'supabase').
 * Defaults to process.env.CONTROL_PLANE_SOURCE || 'sheets' if not overridden in Redis/Supabase.
 */
export async function getControlPlaneSource(bypassCache = false) {
  if (!isSupabaseConfigured()) {
    return "sheets";
  }

  const now = Date.now();
  if (!bypassCache && _cachedControlPlaneSource && (now - _cachedControlPlaneSourceAt < SOURCE_CACHE_TTL_MS)) {
    return _cachedControlPlaneSource;
  }

  // 1. Check Redis runtime toggle
  try {
    if (redisClient?.isOpen) {
      const val = await redisClient.get(CONTROL_PLANE_SOURCE_REDIS_KEY);
      if (val === "supabase" || val === "sheets") {
        _cachedControlPlaneSource = val;
        _cachedControlPlaneSourceAt = now;
        return val;
      }
    }
  } catch (e) {
    // Fall through to env or Supabase system_config
  }

  // 2. Check environment variable default
  const envDefault = String(process.env.CONTROL_PLANE_SOURCE || "").trim().toLowerCase();
  if (envDefault === "supabase" || envDefault === "sheets") {
    _cachedControlPlaneSource = envDefault;
    _cachedControlPlaneSourceAt = now;
    return envDefault;
  }

  // 3. Check Supabase system_config table
  try {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data } = await sb
        .from("system_config")
        .select("value")
        .eq("key", "control_plane_source")
        .maybeSingle();
      const mode = data?.value?.mode;
      if (mode === "supabase" || mode === "sheets") {
        _cachedControlPlaneSource = mode;
        _cachedControlPlaneSourceAt = now;
        if (redisClient?.isOpen) {
          await redisClient.set(CONTROL_PLANE_SOURCE_REDIS_KEY, mode).catch(() => {});
        }
        return mode;
      }
    }
  } catch (e) {
    // Table may not be migrated yet
  }

  _cachedControlPlaneSource = "supabase";
  _cachedControlPlaneSourceAt = now;
  return "supabase";
}

/**
 * Returns true when Supabase is configured AND the active Control Plane source is set to 'supabase'.
 */
export async function isSupabaseControlPlaneActive() {
  if (!isSupabaseConfigured()) return false;
  const source = await getControlPlaneSource();
  return source === "supabase";
}

/**
 * Sets the active Control Plane source ('sheets' | 'supabase') across memory, Redis, and Supabase.
 */
export function shouldDualWriteLegacyControlPlaneSheets() {
  return false;
}

export async function setControlPlaneSource(mode, updatedBy = "Admin") {
  const cleanMode = mode === "supabase" ? "supabase" : "sheets";
  if (cleanMode === "supabase" && !isSupabaseConfigured()) {
    throw new Error("Cannot switch Control Plane source to Supabase until SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are configured.");
  }

  _cachedControlPlaneSource = cleanMode;
  _cachedControlPlaneSourceAt = Date.now();

  if (redisClient?.isOpen) {
    await redisClient.set(CONTROL_PLANE_SOURCE_REDIS_KEY, cleanMode);
  }

  const sb = getSupabaseAdmin();
  if (sb) {
    const { error: cpErr } = await sb.from("system_config").upsert({
      key: "control_plane_source",
      value: {
        mode: cleanMode,
        dualWriteSheets: shouldDualWriteLegacyControlPlaneSheets(),
        updatedAt: new Date().toISOString(),
      },
      description: "Active primary data source for Control Plane reads (sheets vs supabase)",
      updated_by: updatedBy,
    });
    if (cpErr) {
      throw new Error(`Failed persisting control_plane_source: ${cpErr.message}`);
    }
  }

  return cleanMode;
}

/**
 * Mandatory multi-tenant authorization wrapper for any tenant-scoped Supabase operation.
 * Verifies user session permissions before resolving the client record and executing the callback.
 */
export async function withTenantScope(sessionUser, clientName, callback) {
  if (!sessionUser) {
    const err = new Error("Unauthorized: Active session required.");
    err.status = 401;
    throw err;
  }
  const cleanClientName = String(clientName || "").trim();
  if (!cleanClientName) {
    const err = new Error("Missing client name for tenant-scoped database operation.");
    err.status = 400;
    throw err;
  }

  const { isUserAuthorizedForClient } = await import("./userPermissions.js");
  if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, cleanClientName)) {
    const err = new Error("Forbidden: You do not have permission to access this client.");
    err.status = 403;
    throw err;
  }

  const sb = getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase is not configured on this server.");
  }

  const normKey = normalizeClientKey(cleanClientName);
  const { data: clientRecord } = await sb
    .from("clients")
    .select("*")
    .eq("normalized_key", normKey)
    .maybeSingle();

  return callback(sb, clientRecord, normKey);
}

/**
 * Fetches all rows from a PostgREST query across 1,000-row pages (`range`),
 * preventing silent PostgREST truncation on high-volume tenant tables.
 */
export async function fetchAllPagedRows(queryFactory, pageSize = 1000) {
  const rows = [];
  const step = Math.max(1, Math.min(1000, Number(pageSize) || 1000));
  for (let from = 0; ; from += step) {
    const to = from + step - 1;
    const built = queryFactory(from, to);
    const { data, error } =
      built && typeof built.range === "function"
        ? await built.range(from, to)
        : await built;
    if (error) return { data: null, error };
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < step) break;
  }
  return { data: rows, error: null };
}
