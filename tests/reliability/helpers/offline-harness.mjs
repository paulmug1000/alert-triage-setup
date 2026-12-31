import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  const lists = new Map();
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
    async disconnect() {
      client.isOpen = false;
      client.isReady = false;
    },
    async *scanIterator() {
      // Empty async iterator for offline test compatibility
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
        if (lists.delete(k)) deleted++;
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
      return store.has(key) || sets.has(key) || lists.has(key) ? 1 : 0;
    },
    async lPush(key, value) {
      opLog.push({ op: "lPush", key, isOpen: client.isOpen });
      if (!client.isOpen) throw new Error("Redis client is closed");
      if (!lists.has(key)) lists.set(key, []);
      const arr = lists.get(key);
      const vals = Array.isArray(value) ? value : [value];
      for (const v of vals) {
        arr.unshift(String(v));
      }
      return arr.length;
    },
    async lTrim(key, start, stop) {
      opLog.push({ op: "lTrim", key, start, stop, isOpen: client.isOpen });
      if (!client.isOpen) throw new Error("Redis client is closed");
      const arr = lists.get(key);
      if (!arr) return "OK";
      const len = arr.length;
      let s = start < 0 ? len + start : start;
      let e = stop < 0 ? len + stop : stop;
      if (s < 0) s = 0;
      if (e >= len) e = len - 1;
      if (s > e || s >= len) {
        lists.set(key, []);
      } else {
        lists.set(key, arr.slice(s, e + 1));
      }
      return "OK";
    },
    async lRange(key, start, stop) {
      opLog.push({ op: "lRange", key, start, stop, isOpen: client.isOpen });
      if (!client.isOpen) return [];
      const arr = lists.get(key) || [];
      const len = arr.length;
      if (len === 0) return [];
      let s = start < 0 ? len + start : start;
      let e = stop < 0 ? len + stop : stop;
      if (s < 0) s = 0;
      if (e >= len) e = len - 1;
      if (s > e || s >= len) return [];
      return arr.slice(s, e + 1);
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
      for (const k of lists.keys()) {
        if (regex.test(k) && !keys.includes(k)) keys.push(k);
      }
      return { cursor: 0, keys };
    },
    async keys(pattern = "*") {
      const res = await client.scan(0, { MATCH: pattern });
      return res.keys;
    },
    async eval(script, opts = {}) {
      const keys = Array.isArray(opts?.keys) ? opts.keys : [];
      const args = Array.isArray(opts?.arguments) ? opts.arguments : [];
      opLog.push({ op: "eval", script: String(script || ""), keys, arguments: args, isOpen: client.isOpen });
      if (!client.isOpen) throw new Error("Redis client is closed");
      const src = String(script || "");
      if (
        /redis\.call\(\s*['"]get['"]\s*,\s*KEYS\[1\]\s*\)\s*==\s*ARGV\[1\]/i.test(src) &&
        /redis\.call\(\s*['"]del['"]\s*,\s*KEYS\[1\]\s*\)/i.test(src)
      ) {
        const k = keys[0];
        const expected = args[0] !== undefined ? String(args[0]) : "";
        if (k && store.has(k) && store.get(k) === expected) {
          store.delete(k);
          sets.delete(k);
          lists.delete(k);
          return 1;
        }
        return 0;
      }
      return 0;
    },
    __store: store,
    __sets: sets,
    __lists: lists,
    __opLog: opLog,
    __reset({ isOpen: nextOpen = true } = {}) {
      store.clear();
      sets.clear();
      lists.clear();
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
    resolve(specifier, context, nextResolve) {
      if (specifier === "googleapis") {
        return { url: "pulse-offline:googleapis", shortCircuit: true };
      }
      if (specifier === "@googleapis/sheets") {
        return { url: "pulse-offline:googleapis-sheets", shortCircuit: true };
      }
      if (specifier === "@googleapis/drive") {
        return { url: "pulse-offline:googleapis-drive", shortCircuit: true };
      }
      if (specifier === "@googleapis/slides") {
        return { url: "pulse-offline:googleapis-slides", shortCircuit: true };
      }
      if (specifier === "google-auth-library") {
        return { url: "pulse-offline:google-auth-library", shortCircuit: true };
      }
      const isCjsRequire =
        Array.isArray(context.conditions) && context.conditions.includes("require");
      if (
        !isCjsRequire &&
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !path.extname(specifier) &&
        context.parentURL?.startsWith("file:") &&
        !context.parentURL.includes("/node_modules/")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
        if (fs.existsSync(jsCandidate)) {
          return nextResolve(pathToFileURL(jsCandidate).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const normUrl = String(url || "").replace(/\\/g, "/");
      if (
        normUrl === "pulse-offline:googleapis" ||
        normUrl === "pulse-offline:googleapis-sheets" ||
        normUrl === "pulse-offline:googleapis-drive" ||
        normUrl === "pulse-offline:googleapis-slides" ||
        normUrl === "pulse-offline:google-auth-library"
      ) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
function blockedGoogleApi(label) {
  return new Proxy(function () {
    throw new Error(\`OFFLINE_HARNESS_GOOGLEAPIS_BLOCKED: Refused live googleapis call (\${label}) in offline test\`);
  }, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      return blockedGoogleApi(\`\${label}.\${String(prop)}\`);
    },
    construct() {
      throw new Error(\`OFFLINE_HARNESS_GOOGLEAPIS_BLOCKED: Refused live googleapis construct (\${label}) in offline test\`);
    },
  });
}
export class GoogleAuth {
  constructor() {}
  async getClient() {
    throw new Error("OFFLINE_HARNESS_GOOGLEAPIS_BLOCKED: Refused GoogleAuth.getClient() in offline test");
  }
  async getAccessToken() {
    throw new Error("OFFLINE_HARNESS_GOOGLEAPIS_BLOCKED: Refused GoogleAuth.getAccessToken() in offline test");
  }
}
export const sheets = () => blockedGoogleApi("sheets");
export const drive = () => blockedGoogleApi("drive");
export const slides = () => blockedGoogleApi("slides");
export const google = {
  auth: {
    GoogleAuth,
  },
  sheets,
  drive,
  slides,
};
export default { google, sheets, drive, slides, GoogleAuth };
`,
        };
      }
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

function normalizeLegacyConfigSeedForStage6_(rawSeed = {}) {
  if (!rawSeed || typeof rawSeed !== "object") return rawSeed;
  const hasMsc = Array.isArray(rawSeed.pulse_master_sync_configs) && rawSeed.pulse_master_sync_configs.length > 0;
  const hasFc = Array.isArray(rawSeed.pulse_financial_configs) && rawSeed.pulse_financial_configs.length > 0;
  const hasRc = Array.isArray(rawSeed.pulse_recon_configs) && rawSeed.pulse_recon_configs.length > 0;
  if (
    !hasMsc &&
    !hasFc &&
    !hasRc &&
    !("pulse_master_sync_configs" in rawSeed) &&
    !("pulse_financial_configs" in rawSeed) &&
    !("pulse_recon_configs" in rawSeed)
  ) {
    return rawSeed;
  }

  const nextSeed = { ...rawSeed };
  const tkiRows = Array.isArray(rawSeed.tenant_key_info) ? rawSeed.tenant_key_info.map((r) => ({ ...r })) : [];
  const tkiByClientId = new Map(tkiRows.map((r) => [String(r.client_id || ""), r]));
  const ensureTki = (clientId, clientName = "") => {
    const cid = String(clientId || "");
    if (!cid) return null;
    let rec = tkiByClientId.get(cid);
    if (!rec) {
      const effName = String(clientName || "").trim();
      const normKey = effName ? effName.toLowerCase().replace(/[^a-z0-9_-]/g, "_") : cid;
      rec = {
        client_id: cid,
        client_name: effName || cid,
        normalized_key: normKey || cid,
        accounting_coa_categories: [],
        connector_state: {},
      };
      tkiRows.push(rec);
      tkiByClientId.set(cid, rec);
    }
    if (!rec.connector_state || typeof rec.connector_state !== "object") rec.connector_state = {};
    else rec.connector_state = { ...rec.connector_state };
    if (!Array.isArray(rec.accounting_coa_categories)) rec.accounting_coa_categories = [];
    return rec;
  };

  for (const msc of Array.isArray(rawSeed.pulse_master_sync_configs) ? rawSeed.pulse_master_sync_configs : []) {
    const rec = ensureTki(msc?.client_id, msc?.client_name);
    if (!rec) continue;
    if (Array.isArray(msc.accounting_coa_categories) && msc.accounting_coa_categories.length > 0 && rec.accounting_coa_categories.length === 0) {
      rec.accounting_coa_categories = [...msc.accounting_coa_categories];
    }
    for (const k of [
      "script_properties", "inv_headers", "rev_headers", "jnl_headers", "pl_headers", "year0_pl_headers",
      "crm_raw_headers", "time_data_headers", "time_projects_headers", "inv_app_list_meta", "jnl_app_list_meta",
      "inv_comp_controls", "dir_comp_controls", "crm_list_config", "crm_comp_controls", "pl_comp_meta", "time_comp_controls",
    ]) {
      if (msc[k] !== undefined && msc[k] !== null && rec.connector_state[k] === undefined) {
        rec.connector_state[k] = msc[k];
      }
    }
    if (Array.isArray(msc.master_year0_formulas_grid) && msc.master_year0_formulas_grid.length > 0 && !rec.connector_state.year0_formula_rows) {
      const y0Forms = {};
      for (const r0 of [6, 14, 24]) {
        if (Array.isArray(msc.master_year0_formulas_grid[r0])) y0Forms[String(r0)] = msc.master_year0_formulas_grid[r0];
      }
      if (Object.keys(y0Forms).length > 0) rec.connector_state.year0_formula_rows = y0Forms;
    }
    if (Array.isArray(msc.master_starter_pl_grid) && msc.master_starter_pl_grid.length > 81 && Array.isArray(msc.master_starter_pl_grid[81])) {
      rec.key_info_extra = { ...(rec.key_info_extra || {}), ...(rec.key_info_extra?.starterPlHistoricalMonths ? {} : { starterPlHistoricalMonths: Array.from({ length: 12 }, (_, i) => msc.master_starter_pl_grid[81][16 + i] ?? "") }) };
    }
    if (Array.isArray(msc.master_year0_data_grid) && msc.master_year0_data_grid.length > 0) {
      const existingY0 = Array.isArray(nextSeed.pulse_year0_lines) ? [...nextSeed.pulse_year0_lines] : [];
      const y0ByKey = new Map(existingY0.map((r, i) => [`${r.client_id}:${r.row_index}`, i]));
      const lim = Math.min(205, msc.master_year0_data_grid.length);
      for (let r0 = 0; r0 < lim; r0++) {
        const row = msc.master_year0_data_grid[r0];
        if (!Array.isArray(row) || row.length === 0) continue;
        const k = `${msc.client_id}:${r0 + 1}`;
        const prevIdx = y0ByKey.get(k);
        const rawRowLen = Array.isArray(existingY0[prevIdx]?.raw_row) ? existingY0[prevIdx].raw_row.length : 0;
        const entry = {
          id: existingY0[prevIdx]?.id || `seed-y0-${r0 + 1}`,
          client_id: msc.client_id,
          client_name: msc.client_name || "",
          row_index: r0 + 1,
          line_label: String(row[0] ?? ""),
          fy0_months: Array.from({ length: 12 }, (_, m) => row[6 + m] ?? ""),
          fy0_total: row[19] !== undefined && row[19] !== "" && Number.isFinite(Number(row[19])) ? Number(row[19]) : null,
          raw_row: row,
        };
        if (prevIdx === undefined) {
          y0ByKey.set(k, existingY0.length);
          existingY0.push(entry);
        } else if (rawRowLen < row.length) {
          existingY0[prevIdx] = { ...existingY0[prevIdx], raw_row: row };
        }
      }
      nextSeed.pulse_year0_lines = existingY0;
    }

    // Translate external CRM bridge grids (removed from Stage 6 configs) into typed `pulse_external_crm_rows`
    const extGridPairs = [
      ["google_bridge", msc.crm_google_bridge_grid],
      ["excel_bridge", msc.crm_excel_bridge_grid],
      ["excel_copy", msc.crm_excel_copy_grid],
    ];
    const hasExtGrid = extGridPairs.some(([, g]) => Array.isArray(g) && g.length > 0);
    if (hasExtGrid) {
      const existingExt = Array.isArray(nextSeed.pulse_external_crm_rows) ? [...nextSeed.pulse_external_crm_rows] : [];
      for (const [srcKind, grid] of extGridPairs) {
        if (!Array.isArray(grid) || grid.length === 0) continue;
        const already = existingExt.some(
          (r) => String(r?.client_id || "") === String(msc.client_id || "") && r?.source_kind === srcKind
        );
        if (already) continue;
        const hdrs = Array.isArray(grid[0]) ? grid[0].map((h) => String(h ?? "").trim()) : [];
        const nowIso = new Date().toISOString();
        grid.forEach((rowVals, rowOrder) => {
          const vals = Array.isArray(rowVals) ? [...rowVals] : [];
          const isHeader = rowOrder === 0;
          const obj = {};
          if (!isHeader && hdrs.length > 0 && vals.length > 0) {
            for (let c = 0; c < Math.min(hdrs.length, vals.length); c++) {
              const hdr = hdrs[c];
              if (!hdr || hdr === "__proto__" || hdr === "constructor" || hdr === "prototype") continue;
              obj[hdr] = vals[c] ?? "";
            }
          }
          const firstVal = !isHeader && vals.length > 0 ? String(vals[0] ?? "").trim().slice(0, 255) : "";
          existingExt.push({
            id: `00000000-0000-4000-8000-${String(existingExt.length + 1).padStart(12, "0")}`,
            client_id: msc.client_id,
            client_name: msc.client_name || "",
            source_kind: srcKind,
            row_order: rowOrder,
            is_header: isHeader,
            external_row_id: firstVal,
            row_values: vals,
            row_object: obj,
            updated_at: nowIso,
          });
        });
      }
      nextSeed.pulse_external_crm_rows = existingExt;
    }
  }

  for (const fc of Array.isArray(rawSeed.pulse_financial_configs) ? rawSeed.pulse_financial_configs : []) {
    const rec = ensureTki(fc?.client_id, fc?.client_name);
    if (!rec) continue;
    if (fc.tab_meta && typeof fc.tab_meta === "object") {
      rec.connector_state.financial_tab_meta = { ...(rec.connector_state.financial_tab_meta || {}), ...fc.tab_meta };
    }
    if (fc.client_key_info_notes && typeof fc.client_key_info_notes === "object" && Object.keys(fc.client_key_info_notes).length > 0) {
      rec.connector_state.client_key_info_notes = { ...(rec.connector_state.client_key_info_notes || {}), ...fc.client_key_info_notes };
    }
  }

  for (const rc of Array.isArray(rawSeed.pulse_recon_configs) ? rawSeed.pulse_recon_configs : []) {
    const rec = ensureTki(rc?.client_id, rc?.client_name);
    if (!rec) continue;
    const prevRm = rec.connector_state.recon_meta && typeof rec.connector_state.recon_meta === "object" ? { ...rec.connector_state.recon_meta } : {};
    if (rc.template_meta && !prevRm.template_meta) prevRm.template_meta = rc.template_meta;
    if (Array.isArray(rc.data_grid) && rc.data_grid.length > 0 && !prevRm.data_grid) prevRm.data_grid = rc.data_grid;
    if (Array.isArray(rc.tab_list) && rc.tab_list.length > 0 && !prevRm.tab_list) prevRm.tab_list = rc.tab_list;
    if (Array.isArray(rc.key_info_grid) && rc.key_info_grid.length > 2 && !prevRm.key_info_grid) prevRm.key_info_grid = rc.key_info_grid;
    if (Object.keys(prevRm).length > 0) rec.connector_state.recon_meta = prevRm;
  }

  nextSeed.tenant_key_info = tkiRows;
  delete nextSeed.pulse_master_sync_configs;
  delete nextSeed.pulse_financial_configs;
  delete nextSeed.pulse_recon_configs;
  return nextSeed;
}

export function resetOfflineHarness({
  supabaseSeed = {},
  supabaseOptions = {},
  sheetsBooks = {},
  sheetsOptions = {},
  redisOpen = true,
  redisAutoReconnect = false,
  controlPlaneSource = "supabase",
} = {}) {
  const migratedSeed = normalizeLegacyConfigSeedForStage6_(supabaseSeed);
  const supabase = createInMemorySupabase(migratedSeed, supabaseOptions);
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
  if (typeof globalThis.__pulseInvalidateStage6SchemaStatus === "function") {
    globalThis.__pulseInvalidateStage6SchemaStatus();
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
