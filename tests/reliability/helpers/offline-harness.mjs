import { registerHooks } from "node:module";
import { createInMemorySupabase } from "./in-memory-supabase.mjs";
import { createInMemorySheets } from "./in-memory-sheets.mjs";

const blockedFetchCalls = [];

function installFailClosedFetch() {
  if (globalThis.__pulseOfflineFetchInstalled) return;
  globalThis.__pulseOfflineFetchInstalled = true;
  globalThis.fetch = async function offlineBlockedFetch(input, init) {
    const url = typeof input === "string" ? input : input?.url || String(input);
    blockedFetchCalls.push({ url, method: init?.method || "GET", ts: Date.now() });
    throw new Error(`OFFLINE_HARNESS_NETWORK_BLOCKED: Refused live fetch(${url})`);
  };
}

export function getBlockedFetchCalls() {
  return [...blockedFetchCalls];
}

export function createInMemoryRedis({ isOpen = true } = {}) {
  const store = new Map();
  const sets = new Map();
  const listeners = new Map();
  const opLog = [];

  const client = {
    isOpen,
    isReady: isOpen,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return client;
    },
    async connect() {
      client.isOpen = true;
      client.isReady = true;
      return client;
    },
    async quit() {
      client.isOpen = false;
      client.isReady = false;
      return "OK";
    },
    duplicate() {
      return createInMemoryRedis({ isOpen: client.isOpen });
    },
    async get(key) {
      opLog.push({ op: "get", key, isOpen: client.isOpen });
      if (!client.isOpen) return null;
      return store.has(key) ? store.get(key) : null;
    },
    async mGet(keys = []) {
      opLog.push({ op: "mGet", keys: [...keys], isOpen: client.isOpen });
      if (!client.isOpen) return keys.map(() => null);
      return keys.map((k) => (store.has(k) ? store.get(k) : null));
    },
    async set(key, value, opts = {}) {
      opLog.push({ op: "set", key, opts, isOpen: client.isOpen });
      if (!client.isOpen) throw new Error("Redis client is closed");
      if (opts?.NX && store.has(key)) return null;
      store.set(key, String(value));
      return "OK";
    },
    async del(keyOrKeys) {
      const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
      opLog.push({ op: "del", keys, isOpen: client.isOpen });
      if (!client.isOpen) throw new Error("Redis client is closed");
      let deleted = 0;
      for (const k of keys) {
        if (store.delete(k)) deleted++;
        if (sets.delete(k)) deleted++;
      }
      return deleted;
    },
    async incr(key) {
      opLog.push({ op: "incr", key, isOpen: client.isOpen });
      if (!client.isOpen) throw new Error("Redis client is closed");
      const next = (parseInt(store.get(key) || "0", 10) || 0) + 1;
      store.set(key, String(next));
      return next;
    },
    async expire(key, _secs) {
      opLog.push({ op: "expire", key, isOpen: client.isOpen });
      return store.has(key) || sets.has(key) ? 1 : 0;
    },
    async sAdd(key, members) {
      opLog.push({ op: "sAdd", key, members, isOpen: client.isOpen });
      if (!client.isOpen) throw new Error("Redis client is closed");
      if (!sets.has(key)) sets.set(key, new Set());
      const s = sets.get(key);
      const list = Array.isArray(members) ? members : [members];
      let added = 0;
      for (const m of list) {
        if (!s.has(String(m))) {
          s.add(String(m));
          added++;
        }
      }
      return added;
    },
    async sMembers(key) {
      opLog.push({ op: "sMembers", key, isOpen: client.isOpen });
      if (!client.isOpen) return [];
      return sets.has(key) ? Array.from(sets.get(key)) : [];
    },
    async sRem(key, members) {
      opLog.push({ op: "sRem", key, members, isOpen: client.isOpen });
      if (!client.isOpen) return 0;
      const s = sets.get(key);
      if (!s) return 0;
      const list = Array.isArray(members) ? members : [members];
      let removed = 0;
      for (const m of list) {
        if (s.delete(String(m))) removed++;
      }
      return removed;
    },
    async scan(_cursor, opts = {}) {
      opLog.push({ op: "scan", opts, isOpen: client.isOpen });
      if (!client.isOpen) return { cursor: 0, keys: [] };
      const pattern = String(opts?.MATCH || "*");
      const regex = new RegExp(
        "^" +
          pattern
            .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*") +
          "$"
      );
      const keys = [];
      for (const k of store.keys()) {
        if (regex.test(k)) keys.push(k);
      }
      for (const k of sets.keys()) {
        if (regex.test(k) && !keys.includes(k)) keys.push(k);
      }
      return { cursor: 0, keys };
    },
    async keys(pattern = "*") {
      const res = await client.scan(0, { MATCH: pattern });
      return res.keys;
    },
    async eval() {
      return 0;
    },
    __store: store,
    __sets: sets,
    __opLog: opLog,
    __reset({ isOpen: nextOpen = true } = {}) {
      store.clear();
      sets.clear();
      opLog.length = 0;
      client.isOpen = nextOpen;
      client.isReady = nextOpen;
    },
  };

  return client;
}

function createMutableSheetsProxy() {
  const getSheets = () => globalThis.__pulseOfflineSheets;
  const getDrive = () => globalThis.__pulseOfflineDrive;

  const rawSheets = {
    spreadsheets: {
      get: (p) => getSheets().spreadsheets.get(p),
      batchUpdate: (p) => getSheets().spreadsheets.batchUpdate(p),
      values: {
        get: (p) => getSheets().spreadsheets.values.get(p),
        batchGet: (p) => getSheets().spreadsheets.values.batchGet(p),
        update: (p) => getSheets().spreadsheets.values.update(p),
        batchUpdate: (p) => getSheets().spreadsheets.values.batchUpdate(p),
        append: (p) => getSheets().spreadsheets.values.append(p),
        clear: (p) => getSheets().spreadsheets.values.clear(p),
        batchClear: (p) => getSheets().spreadsheets.values.batchClear(p),
      },
    },
  };

  const rawDrive = {
    files: {
      get: (p) => getDrive().files.get(p),
      list: (p) => getDrive().files.list(p),
    },
    revisions: {
      list: (p) => getDrive().revisions.list(p),
    },
  };

  return { rawSheets, rawDrive };
}

function bootstrapGlobalsAndHooks() {
  installFailClosedFetch();

  if (!globalThis._redisClient || !globalThis._redisClient.__store) {
    globalThis._redisClient = createInMemoryRedis({ isOpen: true });
  }

  if (!globalThis.__pulseOfflineSupabase) {
    globalThis.__pulseOfflineSupabase = createInMemorySupabase();
  }

  if (!globalThis.__pulseOfflineSheets || !globalThis.__pulseOfflineDrive) {
    const { rawSheets, rawDrive } = createInMemorySheets();
    globalThis.__pulseOfflineSheets = rawSheets;
    globalThis.__pulseOfflineDrive = rawDrive;
  }

  if (!globalThis._pulseSheetsCredPool || globalThis._pulseSheetsCredPool.length === 0) {
    const { rawSheets, rawDrive } = createMutableSheetsProxy();
    globalThis._pulseSheetsCredPool = [
      {
        id: "offline-pool-0",
        projectId: "offline-test-project",
        email: "offline-sa@example.test",
        pool: "all",
        auth: {
          async getClient() {
            return {};
          },
          async getAccessToken() {
            return { token: "offline-dummy-token" };
          },
        },
        rawSheets,
        rawDrive,
        rawSlides: {},
        cooldownUntil: 0,
      },
    ];
  }

  if (globalThis.__pulseHooksRegistered) return;
  globalThis.__pulseHooksRegistered = true;

  registerHooks({
    load(url, context, nextLoad) {
      const normUrl = String(url || "").replace(/\\/g, "/");
      if (normUrl.endsWith("/services/supabaseClient.js")) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export const CONTROL_PLANE_SOURCE_REDIS_KEY = "pulse:config:control_plane_source";
export function isSupabaseConfigured() {
  return Boolean(globalThis.__pulseOfflineSupabase);
}
export function getSupabaseAdmin() {
  return globalThis.__pulseOfflineSupabase || null;
}
export async function getControlPlaneSource() {
  return globalThis.__pulseControlPlaneSource || "supabase";
}
export async function isSupabaseControlPlaneActive() {
  return Boolean(globalThis.__pulseOfflineSupabase) && (globalThis.__pulseControlPlaneSource || "supabase") === "supabase";
}
export function shouldDualWriteLegacyControlPlaneSheets() {
  return false;
}
export async function setControlPlaneSource(mode) {
  globalThis.__pulseControlPlaneSource = mode === "supabase" ? "supabase" : "sheets";
  return globalThis.__pulseControlPlaneSource;
}
export async function withTenantScope(sessionUser, clientName, callback) {
  const sb = getSupabaseAdmin();
  return callback(sb, null, String(clientName || "").toLowerCase().replace(/[^a-z0-9_-]/g, "_"));
}
export async function fetchAllPagedRows(queryFactory, pageSize = 1000) {
  const rows = [];
  const step = Math.max(1, Math.min(1000, Number(pageSize) || 1000));
  for (let from = 0; ; from += step) {
    const { data, error } = await queryFactory().range(from, from + step - 1);
    if (error) return { data: null, error };
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < step) break;
  }
  return { data: rows, error: null };
}
`,
        };
      }
      if (normUrl.endsWith("/services/redisClient.js")) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export const redisClient = globalThis._redisClient;
export async function ensureRedisConnected() {
  if (!globalThis._redisClient?.isOpen && globalThis.__pulseRedisAutoReconnect && typeof globalThis._redisClient?.connect === "function") {
    await globalThis._redisClient.connect();
  }
  return Boolean(globalThis._redisClient?.isOpen);
}
export async function scanRedisKeys(pattern, count = 250) {
  if (!globalThis._redisClient?.isOpen || !pattern) return [];
  const res = await globalThis._redisClient.scan(0, { MATCH: pattern, COUNT: count });
  return Array.isArray(res?.keys) ? res.keys : [];
}
export async function withRedisTimeout(promiseOrFn, timeoutMs = 2500, label = "redis") {
  const workPromise = Promise.resolve().then(() => (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn));
  workPromise.catch(() => {});
  const ms = Math.max(50, Number(timeoutMs) || 2500);
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(\`Redis \${label} timed out after \${ms}ms\`)), ms);
    if (typeof timer?.unref === "function") timer.unref();
  });
  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
`,
        };
      }
      return nextLoad(url, context);
    },
  });
}

bootstrapGlobalsAndHooks();

export function resetOfflineHarness({
  supabaseSeed = {},
  supabaseOptions = {},
  sheetsBooks = {},
  sheetsOptions = {},
  redisOpen = true,
  redisAutoReconnect = false,
  controlPlaneSource = "supabase",
} = {}) {
  const supabase = createInMemorySupabase(supabaseSeed, supabaseOptions);
  const { rawSheets, rawDrive } = createInMemorySheets(sheetsBooks, sheetsOptions);
  globalThis.__pulseOfflineSupabase = supabase;
  globalThis.__pulseOfflineSheets = rawSheets;
  globalThis.__pulseOfflineDrive = rawDrive;
  globalThis.__pulseControlPlaneSource = controlPlaneSource;
  globalThis.__pulseRedisAutoReconnect = Boolean(redisAutoReconnect);
  if (globalThis._redisClient?.__reset) {
    globalThis._redisClient.__reset({ isOpen: redisOpen });
  }
  if (globalThis._pulseMemoryCache?.clear) {
    globalThis._pulseMemoryCache.clear();
  }
  if (typeof globalThis.__pulseInvalidateStage3SchemaStatus === "function") {
    globalThis.__pulseInvalidateStage3SchemaStatus();
  }
  if (typeof globalThis.__pulseInvalidateStage4SchemaStatus === "function") {
    globalThis.__pulseInvalidateStage4SchemaStatus();
  }
  if (typeof globalThis.__pulseInvalidateStage5SchemaStatus === "function") {
    globalThis.__pulseInvalidateStage5SchemaStatus();
  }
  return {
    supabase,
    rawSheets,
    rawDrive,
    redis: globalThis._redisClient,
  };
}

export function createMockReqRes({
  method = "POST",
  body = {},
  query = {},
  headers = {},
  sessionUser = null,
} = {}) {
  const req = {
    method,
    body,
    query,
    headers: {
      host: "app.pulsedashboard.co.uk",
      origin: "https://app.pulsedashboard.co.uk",
      ...headers,
    },
  };
  if (sessionUser !== null) {
    req._liveSessionUser = sessionUser;
  }

  const resHeaders = {};
  const res = {
    statusCode: 200,
    headersSent: false,
    body: null,
    setHeader(k, v) {
      resHeaders[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return resHeaders[String(k).toLowerCase()];
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      res.headersSent = true;
      return res;
    },
    send(payload) {
      res.body = payload;
      res.headersSent = true;
      return res;
    },
  };
  return { req, res };
}
