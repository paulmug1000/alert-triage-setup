import { waitUntil } from "@vercel/functions";
import { withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { redisClient } from "./redisClient.js";
import {
  getSupabaseAdmin,
  isSupabaseConfigured,
  isSupabaseControlPlaneActive,
  shouldDualWriteLegacyControlPlaneSheets,
} from "./supabaseClient.js";
import { memoryCache } from "./cacheService.js";
import { seedEomControlPlaneFromSheets } from "./controlPlaneMigrationService.js";
import { getSessionUser } from "./authService.js";
import { getCanonicalAcSheetId } from "./userPermissions.js";
import { DEFAULT_AC_SHEET_ID } from "./workspaces.js";
import { matchesClientName, sanitizeSpreadsheetTerms, escapeIlikeExact } from "../utils/helpers.js";

// Moved from triage.js local scope
const _verifiedEomSheetIds = new Set();
export const _verifiedDefaultTasksSheetIds = new Set();
const EOM_SB_CACHE_PREFIX = "eom_sb_state_v2_";
const EOM_SB_CACHE_TTL_SECONDS = 15;
let _pendingEomSeedPromise = null;

export function sanitizeEomTaskListForUser_(list, isAdmin) {
  if (isAdmin || !Array.isArray(list)) return list;
  const s = (v) => (typeof v === "string" && v ? sanitizeSpreadsheetTerms(v) : v);
  return list.map((item) => {
    if (!item || typeof item !== "object") return item;
    const copy = { ...item };
    if ("name" in copy) copy.name = s(copy.name);
    if ("taskName" in copy) copy.taskName = s(copy.taskName);
    if ("defaultNotes" in copy) copy.defaultNotes = s(copy.defaultNotes);
    if ("clientNotes" in copy) copy.clientNotes = s(copy.clientNotes);
    if ("notelet" in copy) copy.notelet = s(copy.notelet);
    if ("notes" in copy) copy.notes = s(copy.notes);
    return copy;
  });
}

export function scheduleBg_(promise) {
  const p = Promise.resolve(promise).catch((err) => {
    console.warn("[eomTools bg]", err?.message || err);
  });
  try {
    if (typeof waitUntil === "function") {
      waitUntil(p);
    }
  } catch (_) {
    // Ignore outside serverless request context
  }
  return p;
}

export function scheduleSheetMirrorBg_(fn) {
  return scheduleBg_((async () => {
    if ((await isSupabaseControlPlaneActive()) && !shouldDualWriteLegacyControlPlaneSheets()) return;
    await fn();
  })());
}

export async function loadAllClientRoutingRows_(sheets, automationCommanderSheetId) {
  if (isSupabaseConfigured() && await isSupabaseControlPlaneActive()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data: dbClients } = await sb
        .from("clients")
        .select("client_name, normalized_key, status, metadata, client_mode, master_mode, client_sheet_id, master_sheet_id, client_sheet_url, master_sheet_url, backup_sheet_url, web_app_url, master_deployment_url")
        .order("client_name", { ascending: true });
      const activeRows = (dbClients || [])
        .filter((c) => {
          const cName = String(c?.client_name || "").trim();
          const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
          return cName && !["inactive", "archived", "suspended"].includes(st);
        })
        .map((matched) => {
          const norm = String(matched.normalized_key || "").trim();
          const clientSheetId =
            extractSheetIdFromUrl(matched.client_sheet_url || matched.client_sheet_id) ||
            String(matched.client_sheet_id || "").trim() ||
            (matched.client_mode === "supabase" && norm ? `sb-client-${norm}` : "");
          const masterSheetId =
            extractSheetIdFromUrl(matched.master_sheet_url || matched.master_sheet_id) ||
            String(matched.master_sheet_id || "").trim() ||
            (matched.master_mode === "supabase" && norm ? `sb-master-${norm}` : "");
          return {
            clientName: String(matched.client_name).trim(),
            clientSheetId,
            masterSheetId,
            clientMode: String(matched.client_mode || "sheet").trim().toLowerCase(),
            masterMode: String(matched.master_mode || "sheet").trim().toLowerCase(),
            webAppUrl: String(matched.master_deployment_url || matched.web_app_url || "").trim(),
            backupSheetId: extractSheetIdFromUrl(matched.backup_sheet_url) || String(matched.backup_sheet_url || "").trim(),
          };
        });
      if (activeRows.length > 0) return activeRows;
    }
  }
  if (!sheets || !automationCommanderSheetId) return [];
  const clientResp = await withRetry(() => sheets.spreadsheets.values.get({
    spreadsheetId: automationCommanderSheetId,
    range: "AutoUpdates!A2:N500",
  }));
  return (clientResp.data.values || [])
    .map((r) => ({
      clientName: String(r[0] || "").trim(),
      clientSheetId: extractSheetIdFromUrl(r[11]) || String(r[11] || "").trim(),
      masterSheetId: extractSheetIdFromUrl(r[12]) || String(r[12] || "").trim(),
      clientMode: "sheet",
      masterMode: "sheet",
      webAppUrl: String(r[13] || "").trim(),
      backupSheetId: extractSheetIdFromUrl(r[4]) || String(r[4] || "").trim(),
    }))
    .filter((c) => c.clientName && c.clientName.toLowerCase() !== "client" && c.clientName.toLowerCase() !== "client name");
}

export async function resolveClientRoutingRow_(sheets, automationCommanderSheetId, clientName) {
  if (isSupabaseConfigured() && await isSupabaseControlPlaneActive()) {
    const sb = getSupabaseAdmin();
    const selectCols = "client_name, normalized_key, status, metadata, client_mode, master_mode, client_sheet_id, master_sheet_id, client_sheet_url, master_sheet_url, backup_sheet_url, web_app_url, master_deployment_url";
    const cleanTarget = String(clientName || "").trim();
    const normTarget = cleanTarget.toLowerCase().replace(/[^a-z0-9]/g, "");
    const isActiveRow = (c) =>
      c?.client_name &&
      !["inactive", "archived", "suspended"].includes(String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase());

    let matched = null;
    if (cleanTarget) {
      const escapedExact = escapeIlikeExact(cleanTarget).replace(/[,()]/g, "");
      const { data: fastRows } = await sb
        .from("clients")
        .select(selectCols)
        .or(`client_name.ilike.${escapedExact},normalized_key.eq.${normTarget}`);
      matched = (fastRows || []).find((c) => isActiveRow(c) && matchesClientName(c.client_name, cleanTarget)) || null;
    }
    if (!matched) {
      const { data: dbClients } = await sb
        .from("clients")
        .select(selectCols);
      matched = (dbClients || []).find((c) => isActiveRow(c) && matchesClientName(c.client_name, clientName)) || null;
    }
    if (matched) {
      const norm = String(matched.normalized_key || "").trim();
      const clientSheetId =
        extractSheetIdFromUrl(matched.client_sheet_url || matched.client_sheet_id) ||
        String(matched.client_sheet_id || "").trim() ||
        (matched.client_mode === "supabase" && norm ? `sb-client-${norm}` : "");
      const masterSheetId =
        extractSheetIdFromUrl(matched.master_sheet_url || matched.master_sheet_id) ||
        String(matched.master_sheet_id || "").trim() ||
        (matched.master_mode === "supabase" && norm ? `sb-master-${norm}` : "");
      return {
        clientName: String(matched.client_name).trim(),
        clientSheetId,
        masterSheetId,
        webAppUrl: String(matched.master_deployment_url || matched.web_app_url || "").trim(),
        backupSheetId: extractSheetIdFromUrl(matched.backup_sheet_url) || String(matched.backup_sheet_url || "").trim(),
      };
    }
  }
  if (!sheets || !automationCommanderSheetId) return null;
  const clientResp = await withRetry(() => sheets.spreadsheets.values.get({
    spreadsheetId: automationCommanderSheetId,
    range: "AutoUpdates!A2:N500",
  }));
  const rows = clientResp.data.values || [];
  const clientRow = rows.find((r) => matchesClientName(r[0], clientName));
  if (!clientRow) return null;
  return {
    clientName: String(clientRow[0] || clientName).trim(),
    clientSheetId: extractSheetIdFromUrl(clientRow[11]) || String(clientRow[11] || "").trim(),
    masterSheetId: extractSheetIdFromUrl(clientRow[12]) || String(clientRow[12] || "").trim(),
    webAppUrl: String(clientRow[13] || "").trim(),
    backupSheetId: extractSheetIdFromUrl(clientRow[4]) || String(clientRow[4] || "").trim(),
  };
}

export function invalidateEomMemoryCache_() {
  try {
    memoryCache.del(`${EOM_SB_CACHE_PREFIX}*`);
  } catch (_) { }
}

export function eomErrorMsg_(req, err, fallbackMsg = "Operation failed. Please try again.") {
  const user = getSessionUser(req);
  if (user && (user.isAdmin || user.role === "Admin") && !user.isReadOnly) {
    return err?.message || fallbackMsg;
  }
  return fallbackMsg;
}

function buildCanonicalFyHeaderRow_(tki) {
  const months = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
  if (months.length === 0) return [];
  const row = new Array(50).fill("");
  for (let m = 0; m < Math.min(36, months.length); m++) {
    const col0 = m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
    const lbl = months[m]?.label || months[m]?.ym || "";
    if (lbl) row[col0] = lbl;
  }
  return row;
}

const MONTHLY_FY_HEADER_COLS_ = [
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
];

export function hasAllFyHeaderMonths_(headers) {
  return (
    Array.isArray(headers) &&
    MONTHLY_FY_HEADER_COLS_.every((c) => String(headers[c] ?? "").trim() !== "")
  );
}

export function mergeCanonicalFyHeaderRow_(headers, tki) {
  const canonicalHeaders = buildCanonicalFyHeaderRow_(tki);
  if (canonicalHeaders.length === 0) return Array.isArray(headers) ? headers : [];
  const mergedHeaders = Array.isArray(headers) ? [...headers] : [];
  while (mergedHeaders.length < canonicalHeaders.length) mergedHeaders.push("");
  for (const c of MONTHLY_FY_HEADER_COLS_) {
    if (String(mergedHeaders[c] ?? "").trim() === "" && canonicalHeaders[c]) {
      mergedHeaders[c] = canonicalHeaders[c];
    }
  }
  return mergedHeaders;
}

export function buildCanonicalCashFyHeaderRow_(tki) {
  const months = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
  if (months.length === 0) return [];
  const row = new Array(38).fill("");
  for (let m = 0; m < Math.min(36, months.length); m++) {
    const col0 = 1 + m;
    const lbl = months[m]?.label || months[m]?.ym || "";
    if (lbl) row[col0] = lbl;
  }
  return row;
}

export function columnIndexToLetter_(colNum1Indexed) {
  let s = "";
  let n = colNum1Indexed;
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function normalizeSerialOrDateStr_(val) {
  if (val === null || val === undefined || val === "") return "";
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const num = typeof val === "number" ? val : (/^\d{5}(?:\.\d+)?$/.test(String(val).trim()) ? Number(val) : NaN);
  if (Number.isFinite(num) && num > 25000 && num < 80000) {
    const d = new Date(Math.round((num - 25569) * 86400 * 1000));
    if (!isNaN(d.getTime())) {
      return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    }
  }
  return String(val).trim().toLowerCase();
}

export function isDateMatchJs_(sheetHeader, aiDate) {
  if (!sheetHeader || !aiDate) return false;
  const s1 = normalizeSerialOrDateStr_(sheetHeader);
  const s2 = normalizeSerialOrDateStr_(aiDate);
  if (!s1 || !s2) return false;
  if (s1 === s2) return true;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const m1 = months.find(m => s1.includes(m));
  const m2 = months.find(m => s2.includes(m));
  const y1 = s1.match(/\d{2,4}/);
  const y2 = s2.match(/\d{2,4}/);
  if (m1 && m2 && m1 === m2) {
    if (!y1 || !y2) return true;
    const year1 = y1[0].length === 2 ? "20" + y1[0] : y1[0];
    const year2 = y2[0].length === 2 ? "20" + y2[0] : y2[0];
    return year1 === year2;
  }
  return false;
}

export function monthStrToEomKey_(monthStr) {
  const monthAbbrs = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const match = String(monthStr || "").trim().match(/^([A-Za-z]{3})[A-Za-z]*[\s\-]+'?(\d{2,4})$/);
  if (!match) return null;
  const monthNum = monthAbbrs[match[1].toLowerCase()];
  let year = parseInt(match[2], 10);
  if (!monthNum || !Number.isFinite(year) || year <= 0) return null;
  if (year < 100) year += 2000;
  return `${year}-${String(monthNum).padStart(2, "0")}`;
}

export function eomKeyToMonthStr_(monthKey) {
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const parts = String(monthKey || "").split("-");
  if (parts.length !== 2) return null;
  const year = parseInt(parts[0], 10);
  const monthNum = parseInt(parts[1], 10);
  if (!year || !monthNum || monthNum < 1 || monthNum > 12) return null;
  return `${monthNames[monthNum - 1]} ${year}`;
}

export function eomWorkMonthToTargetMonth_(workMonthKey) {
  const [y, m] = String(workMonthKey || "").split("-").map(Number);
  if (!y || !m) return null;
  const d = new Date(y, m - 1 - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function eomTargetMonthToWorkMonth_(targetMonthKey) {
  const [y, m] = String(targetMonthKey || "").split("-").map(Number);
  if (!y || !m) return null;
  const d = new Date(y, m - 1 + 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

async function ensureEomSeededInSupabase_(sheets, acSheetId, sb) {
  if (!sb || !sheets || !acSheetId) return false;
  if (_pendingEomSeedPromise) {
    await _pendingEomSeedPromise;
    return true;
  }
  _pendingEomSeedPromise = (async () => {
    await seedEomControlPlaneFromSheets(sheets, acSheetId, sb, "auto-seed");
    invalidateEomMemoryCache_();
  })().finally(() => {
    _pendingEomSeedPromise = null;
  });
  await _pendingEomSeedPromise;
  return true;
}

export async function getEomSupabaseState_(sheets, acSheetId, monthKeys = [], options = {}) {
  if (!isSupabaseConfigured()) return null;
  const sb = getSupabaseAdmin();
  if (!sb) return null;

  const targetMonths = Array.from(
    new Set(["__global__", "__definitions__", ...(monthKeys || []).filter(Boolean)].map(String))
  ).sort();
  const cacheKey = `${EOM_SB_CACHE_PREFIX}${acSheetId || "default"}_${targetMonths.join(",")}`;

  if (!options.bypassCache) {
    const cached = memoryCache.get(cacheKey);
    if (cached) return cached;
  }

  let rows = [];
  for (let from = 0; ; from += 1000) {
    const pageResp = await sb
      .from("eom_cycles_and_tasks")
      .select("work_month_key, client_name, record_type, tasks_payload")
      .in("record_type", ["template", "client_tasks"])
      .in("work_month_key", targetMonths)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (pageResp.error) {
      console.warn("[eomTools] Supabase state query failed, falling back to Sheets:", pageResp.error.message);
      return null;
    }
    const pageRows = pageResp.data || [];
    rows.push(...pageRows);
    if (pageRows.length < 1000) break;
  }

  let globalRow = (rows || []).find(
    (r) => r.work_month_key === "__global__" && r.client_name === "__system__" && r.record_type === "template"
  );

  if (!globalRow || globalRow.tasks_payload?.schemaVersion !== 2) {
    if (!sheets || !acSheetId) return null;
    try {
      await ensureEomSeededInSupabase_(sheets, acSheetId, sb);
      rows = [];
      for (let from = 0; ; from += 1000) {
        const retryResp = await sb
          .from("eom_cycles_and_tasks")
          .select("work_month_key, client_name, record_type, tasks_payload")
          .in("record_type", ["template", "client_tasks"])
          .in("work_month_key", targetMonths)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (retryResp.error) return null;
        const pageRows = retryResp.data || [];
        rows.push(...pageRows);
        if (pageRows.length < 1000) break;
      }
      globalRow = rows.find(
        (r) => r.work_month_key === "__global__" && r.client_name === "__system__" && r.record_type === "template"
      );
      if (!globalRow || globalRow.tasks_payload?.schemaVersion !== 2) return null;
    } catch (seedErr) {
      console.warn("[eomTools] Auto-seed into Supabase failed, falling back to Sheets:", seedErr.message);
      return null;
    }
  }

  const gp = globalRow.tasks_payload || {};
  const globalPayload = {
    schemaVersion: 2,
    seededAt: gp.seededAt || "",
    templates: Array.isArray(gp.templates) ? gp.templates : [],
    excludedClients: Array.isArray(gp.excludedClients) ? gp.excludedClients : [],
    defaultTasks: Array.isArray(gp.defaultTasks) ? gp.defaultTasks : [],
    bankAccountsByClient: (gp.bankAccountsByClient && typeof gp.bankAccountsByClient === "object") ? gp.bankAccountsByClient : {},
    bankAccountsLoadedAt: gp.bankAccountsLoadedAt || "",
  };

  const definitionsByClient = {};
  const statusesByMonth = {};
  const payrollImportsByMonth = Object.create(null);
  const protoKeys = new Set(["__proto__", "constructor", "prototype"]);

  (rows || []).forEach((r) => {
    if (r.record_type !== "client_tasks") return;
    if (r.work_month_key === "__definitions__") {
      const list = Array.isArray(r.tasks_payload?.tasks) ? r.tasks_payload.tasks : [];
      definitionsByClient[r.client_name] = list;
    } else if (r.work_month_key) {
      if (!statusesByMonth[r.work_month_key]) statusesByMonth[r.work_month_key] = {};
      statusesByMonth[r.work_month_key][r.client_name] =
        (r.tasks_payload?.statuses && typeof r.tasks_payload.statuses === "object") ? r.tasks_payload.statuses : {};
      const payrollImport = r.tasks_payload?.payrollImport;
      if (
        payrollImport &&
        typeof payrollImport === "object" &&
        payrollImport.importedAt &&
        !protoKeys.has(r.work_month_key) &&
        !protoKeys.has(r.client_name)
      ) {
        if (!payrollImportsByMonth[r.work_month_key]) {
          payrollImportsByMonth[r.work_month_key] = Object.create(null);
        }
        payrollImportsByMonth[r.work_month_key][r.client_name] = payrollImport;
      }
    }
  });

  const state = { globalPayload, definitionsByClient, statusesByMonth, payrollImportsByMonth };
  memoryCache.set(cacheKey, state, EOM_SB_CACHE_TTL_SECONDS);
  return state;
}

export async function mutateEomGlobalPayload_(sheets, acSheetId, mutatorFn, updatedBy = "System") {
  if (!isSupabaseConfigured()) return false;
  const sb = getSupabaseAdmin();
  if (!sb) return false;
  if (!(await isEomSupabaseSeededV2_(sb))) {
    await getEomSupabaseState_(sheets, acSheetId, [], { bypassCache: true });
  }

  const { data: existing, error } = await sb
    .from("eom_cycles_and_tasks")
    .select("tasks_payload")
    .eq("work_month_key", "__global__")
    .eq("client_name", "__system__")
    .eq("record_type", "template")
    .maybeSingle();

  if (error) throw new Error(error.message);
  const current = (existing?.tasks_payload && typeof existing.tasks_payload === "object")
    ? {
      schemaVersion: 2,
      seededAt: existing.tasks_payload.seededAt || new Date().toISOString(),
      templates: [...(existing.tasks_payload.templates || [])],
      excludedClients: [...(existing.tasks_payload.excludedClients || [])],
      defaultTasks: [...(existing.tasks_payload.defaultTasks || [])],
      bankAccountsByClient: { ...(existing.tasks_payload.bankAccountsByClient || {}) },
      bankAccountsLoadedAt: existing.tasks_payload.bankAccountsLoadedAt || "",
    }
    : {
      schemaVersion: 2,
      seededAt: new Date().toISOString(),
      templates: [],
      excludedClients: [],
      defaultTasks: [],
      bankAccountsByClient: {},
      bankAccountsLoadedAt: "",
    };

  const next = await mutatorFn(current);
  const payload = next || current;
  payload.schemaVersion = 2;

  const { error: upsertErr } = await sb.from("eom_cycles_and_tasks").upsert({
    work_month_key: "__global__",
    client_name: "__system__",
    record_type: "template",
    tasks_payload: payload,
    updated_by: updatedBy,
  }, { onConflict: "work_month_key,client_name,record_type" });

  if (upsertErr) throw new Error(upsertErr.message);
  invalidateEomMemoryCache_();
  return true;
}

/**
 * Keeps the EoM global bankAccountsByClient cache synchronized whenever a client's
 * tracked cash bank accounts are saved in Client Settings or Onboarding.
 */
export async function syncEomCachedBankAccountsForClient(clientName, accountNames, updatedBy = "System") {
  const cleanClient = String(clientName || "").trim();
  if (!cleanClient || !isSupabaseConfigured()) return false;
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return false;
    if (!(await isEomSupabaseSeededV2_(sb))) return false;

    const cleanNames = (Array.isArray(accountNames) ? accountNames : [])
      .map((n) => String(n || "").trim())
      .filter(Boolean);
    const targetLower = cleanClient.toLowerCase();

    return await mutateEomGlobalPayload_(
      null,
      getCanonicalAcSheetId(),
      (gp) => {
        const nextBankAccounts = {};
        Object.entries(gp.bankAccountsByClient || {}).forEach(([k, v]) => {
          if (String(k || "").trim().toLowerCase() !== targetLower) {
            nextBankAccounts[k] = v;
          }
        });
        if (cleanNames.length > 0) {
          nextBankAccounts[cleanClient] = cleanNames;
        }
        gp.bankAccountsByClient = nextBankAccounts;
        gp.bankAccountsLoadedAt = new Date().toISOString();
        return gp;
      },
      updatedBy
    );
  } catch (err) {
    console.warn(`⚠️ Failed to sync EoM bank accounts cache for ${cleanClient}:`, err?.message || err);
    return false;
  }
}

export async function mutateEomClientDefinitions_(sheets, acSheetId, clientName, mutatorFn, updatedBy = "System") {
  if (!isSupabaseConfigured() || !clientName) return false;
  const sb = getSupabaseAdmin();
  if (!sb) return false;
  if (!(await isEomSupabaseSeededV2_(sb))) {
    await getEomSupabaseState_(sheets, acSheetId, [], { bypassCache: true });
  }

  const { data: existing, error } = await sb
    .from("eom_cycles_and_tasks")
    .select("tasks_payload")
    .eq("work_month_key", "__definitions__")
    .eq("client_name", clientName)
    .eq("record_type", "client_tasks")
    .maybeSingle();

  if (error) throw new Error(error.message);
  const currentList = Array.isArray(existing?.tasks_payload?.tasks)
    ? existing.tasks_payload.tasks.map((t) => ({ ...t }))
    : [];

  const nextList = (await mutatorFn(currentList)) || currentList;
  const { error: upsertErr } = await sb.from("eom_cycles_and_tasks").upsert({
    work_month_key: "__definitions__",
    client_name: clientName,
    record_type: "client_tasks",
    tasks_payload: { tasks: nextList },
    updated_by: updatedBy,
  }, { onConflict: "work_month_key,client_name,record_type" });

  if (upsertErr) throw new Error(upsertErr.message);
  invalidateEomMemoryCache_();
  return true;
}

export async function isEomSupabaseSeededV2_(sb) {
  if (!sb) return null;
  const { data: globalRow, error } = await sb
    .from("eom_cycles_and_tasks")
    .select("tasks_payload")
    .eq("work_month_key", "__global__")
    .eq("client_name", "__system__")
    .eq("record_type", "template")
    .maybeSingle();
  if (error || globalRow?.tasks_payload?.schemaVersion !== 2) return null;
  return globalRow;
}

export async function mutateEomClientMonthStatuses_(sheets, acSheetId, monthKey, clientName, mutatorFn, updatedBy = "System", options = {}) {
  if (!isSupabaseConfigured() || !clientName || !monthKey) return false;
  const sb = getSupabaseAdmin();
  if (!sb) return false;
  if (!options?.skipSeedCheck) {
    const seededGlobal = await isEomSupabaseSeededV2_(sb);
    if (!seededGlobal) {
      await getEomSupabaseState_(sheets, acSheetId, [monthKey], { bypassCache: true });
    }
  }

  const { data: existing, error } = await sb
    .from("eom_cycles_and_tasks")
    .select("tasks_payload")
    .eq("work_month_key", monthKey)
    .eq("client_name", clientName)
    .eq("record_type", "client_tasks")
    .maybeSingle();

  if (error) throw new Error(error.message);
  const currentPayload = (existing?.tasks_payload && typeof existing.tasks_payload === "object")
    ? { ...existing.tasks_payload }
    : {};
  const statuses = (currentPayload.statuses && typeof currentPayload.statuses === "object")
    ? { ...currentPayload.statuses }
    : {};

  const nextStatuses = (await mutatorFn(statuses)) || statuses;
  currentPayload.statuses = nextStatuses;

  const { error: upsertErr } = await sb.from("eom_cycles_and_tasks").upsert({
    work_month_key: monthKey,
    client_name: clientName,
    record_type: "client_tasks",
    tasks_payload: currentPayload,
    updated_by: updatedBy,
  }, { onConflict: "work_month_key,client_name,record_type" });

  if (upsertErr) throw new Error(upsertErr.message);
  invalidateEomMemoryCache_();
  return true;
}

export async function syncEomTaskStatusToSupabase_(clientName, monthKey, taskId, status, completedAt = "") {
  if (!isSupabaseConfigured() || !clientName || !monthKey || !taskId) return;
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return;
    const { data: existing, error: selErr } = await sb
      .from("eom_cycles_and_tasks")
      .select("tasks_payload")
      .eq("work_month_key", monthKey)
      .eq("client_name", clientName)
      .eq("record_type", "client_tasks")
      .maybeSingle();
    if (selErr) throw new Error(`Failed loading EOM task statuses: ${selErr.message}`);
    const payload = (existing?.tasks_payload && typeof existing.tasks_payload === "object")
      ? { ...existing.tasks_payload }
      : {};
    const statuses = (payload.statuses && typeof payload.statuses === "object")
      ? { ...payload.statuses }
      : {};
    statuses[taskId] = {
      ...(statuses[taskId] || {}),
      status,
      completedAt,
    };
    payload.statuses = statuses;
    await sb.from("eom_cycles_and_tasks").upsert({
      work_month_key: monthKey,
      client_name: clientName,
      record_type: "client_tasks",
      tasks_payload: payload,
    }, { onConflict: "work_month_key,client_name,record_type" });
    invalidateEomMemoryCache_();
  } catch (_) { }
}

export function mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, taskId, workMonthKey, status, completedAt) {
  return scheduleSheetMirrorBg_(async () => {
    if (!sheets || !automationCommanderSheetId) return;
    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
    const statusRows = statusResp.data.values || [];
    const existingIdx = statusRows.findIndex(r => r[0] === clientName && r[1] === taskId && r[2] === workMonthKey);
    if (existingIdx === -1) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:F", valueInputOption: "RAW",
        requestBody: { values: [[clientName, taskId, workMonthKey, status, completedAt, ""]] },
      }));
    } else {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomMonthlyStatus!D${existingIdx + 2}:E${existingIdx + 2}`,
        valueInputOption: "RAW", requestBody: { values: [[status, completedAt]] },
      }));
    }
  });
}

export async function autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, clientName, linkedFunctionValue, workMonthKey) {
  try {
    if (!workMonthKey || !automationCommanderSheetId) return false;
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      if (sb) {
        const [globalRes, defRes] = await Promise.all([
          sb
            .from("eom_cycles_and_tasks")
            .select("tasks_payload")
            .eq("work_month_key", "__global__")
            .eq("client_name", "__system__")
            .eq("record_type", "template")
            .maybeSingle(),
          sb
            .from("eom_cycles_and_tasks")
            .select("tasks_payload")
            .eq("work_month_key", "__definitions__")
            .eq("client_name", clientName)
            .eq("record_type", "client_tasks")
            .maybeSingle(),
        ]);
        const globalRow = !globalRes.error ? globalRes.data : null;
        if (globalRow?.tasks_payload?.schemaVersion === 2) {
          const templates = Array.isArray(globalRow.tasks_payload.templates) ? globalRow.tasks_payload.templates : [];
          const linkedTemplateIds = new Set(
            templates
              .filter((t) => t.templateId && t.linkedFunction === linkedFunctionValue)
              .map((t) => t.templateId)
          );
          const clientList = !defRes.error && Array.isArray(defRes.data?.tasks_payload?.tasks)
            ? defRes.data.tasks_payload.tasks
            : [];
          const linkedTask = clientList.find((t) =>
            t.taskId &&
            (linkedTemplateIds.has(t.templateId) || t.linkedFunction === linkedFunctionValue) &&
            t.active !== false
          );
          if (!linkedTask) return false;
          const nowDoneIso = new Date().toISOString();
          await mutateEomClientMonthStatuses_(
            sheets,
            automationCommanderSheetId,
            workMonthKey,
            clientName,
            (statuses) => {
              statuses[linkedTask.taskId] = {
                ...(statuses[linkedTask.taskId] || {}),
                status: "done",
                completedAt: nowDoneIso,
              };
              return statuses;
            },
            "System",
            { skipSeedCheck: true }
          );
          mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, linkedTask.taskId, workMonthKey, "done", nowDoneIso);
          return linkedTask.taskId || true;
        }
      }
    }
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [workMonthKey]);
    if (sbState) {
      const linkedTemplateIds = new Set(
        (sbState.globalPayload.templates || [])
          .filter((t) => t.templateId && t.linkedFunction === linkedFunctionValue)
          .map((t) => t.templateId)
      );
      const clientList = sbState.definitionsByClient[clientName] || [];
      const linkedTask = clientList.find((t) =>
        t.taskId &&
        (linkedTemplateIds.has(t.templateId) || t.linkedFunction === linkedFunctionValue) &&
        t.active !== false
      );
      if (!linkedTask) return false;
      const nowDoneIso = new Date().toISOString();
      await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, workMonthKey, clientName, (statuses) => {
        statuses[linkedTask.taskId] = {
          ...(statuses[linkedTask.taskId] || {}),
          status: "done",
          completedAt: nowDoneIso,
        };
        return statuses;
      });
      mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, linkedTask.taskId, workMonthKey, "done", nowDoneIso);
      return linkedTask.taskId || true;
    }

    const [templatesR, clientTasksR] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:F1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
    ]);
    const linkedTemplateIds = new Set((templatesR.data.values || []).filter(r => r[0] && r[3] === linkedFunctionValue).map(r => r[0]));
    const linkedTask = (clientTasksR.data.values || []).find(r =>
      r[0] && r[1] === clientName && (linkedTemplateIds.has(r[2]) || r[7] === linkedFunctionValue) && (r[5] !== "FALSE" && r[5] !== false)
    );
    if (!linkedTask) return false;

    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:E200000" }));
    const statusRows = statusResp.data.values || [];
    const existingIdx = statusRows.findIndex(r => r[0] === clientName && r[1] === linkedTask[0] && r[2] === workMonthKey);
    const nowDoneIso = new Date().toISOString();
    await syncEomTaskStatusToSupabase_(clientName, workMonthKey, linkedTask[0], "done", nowDoneIso);
    if (existingIdx === -1) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:E", valueInputOption: "RAW",
        requestBody: { values: [[clientName, linkedTask[0], workMonthKey, "done", nowDoneIso]] },
      }));
    } else {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomMonthlyStatus!D${existingIdx + 2}:E${existingIdx + 2}`,
        valueInputOption: "RAW", requestBody: { values: [["done", nowDoneIso]] },
      }));
    }
    return linkedTask[0] || true;
  } catch (e) {
    return false;
  }
}

const EOM_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function findEomClientEntry_(mapObj, targetClientName) {
  if (!mapObj || typeof mapObj !== "object" || !targetClientName) return null;
  if (!EOM_PROTO_KEYS.has(targetClientName) && Object.prototype.hasOwnProperty.call(mapObj, targetClientName)) {
    return mapObj[targetClientName];
  }
  for (const [k, v] of Object.entries(mapObj)) {
    if (EOM_PROTO_KEYS.has(k)) continue;
    if (matchesClientName(k, targetClientName)) return v;
  }
  return null;
}

/**
 * Records that EoM "Import payroll" has run for a given client and target salary month (`YYYY-MM`).
 * Stored alongside `statuses` inside `eom_cycles_and_tasks.tasks_payload.payrollImport` (or Redis fallback)
 * without polluting `tasks_payload.statuses`.
 */
export async function recordEomPayrollImport_(
  sheets,
  automationCommanderSheetId,
  clientName,
  targetMonthKey,
  { updateCount = 0, updatedBy = "System" } = {}
) {
  const cleanClientName = String(clientName || "").trim();
  const cleanTargetMonthKey = String(targetMonthKey || "").trim();
  if (!cleanClientName || !/^\d{4}-\d{2}$/.test(cleanTargetMonthKey)) return false;

  const workMonthKey = eomTargetMonthToWorkMonth_(cleanTargetMonthKey);
  if (!workMonthKey) return false;

  const acId = automationCommanderSheetId || getCanonicalAcSheetId() || DEFAULT_AC_SHEET_ID;
  const payrollImport = {
    importedAt: new Date().toISOString(),
    targetMonthKey: cleanTargetMonthKey,
    updateCount: Number(updateCount) || 0,
    importedBy: String(updatedBy || "System"),
  };

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      if (!(await isEomSupabaseSeededV2_(sb))) {
        await getEomSupabaseState_(sheets, acId, [workMonthKey], { bypassCache: true });
      }

      const { data: existing, error } = await sb
        .from("eom_cycles_and_tasks")
        .select("tasks_payload")
        .eq("work_month_key", workMonthKey)
        .eq("client_name", cleanClientName)
        .eq("record_type", "client_tasks")
        .maybeSingle();

      if (error) throw new Error(error.message);

      const currentPayload =
        existing?.tasks_payload && typeof existing.tasks_payload === "object"
          ? { ...existing.tasks_payload }
          : { statuses: {} };
      if (!currentPayload.statuses || typeof currentPayload.statuses !== "object") {
        currentPayload.statuses = {};
      }
      currentPayload.payrollImport = payrollImport;

      const { error: upsertErr } = await sb.from("eom_cycles_and_tasks").upsert(
        {
          work_month_key: workMonthKey,
          client_name: cleanClientName,
          record_type: "client_tasks",
          tasks_payload: currentPayload,
          updated_by: payrollImport.importedBy,
        },
        { onConflict: "work_month_key,client_name,record_type" }
      );

      if (upsertErr) throw new Error(upsertErr.message);
      invalidateEomMemoryCache_();
      return true;
    }
  }

  try {
    if (redisClient?.isOpen) {
      const redisKey = `eom_payroll_import:${workMonthKey}:${cleanClientName.toLowerCase()}`;
      await redisClient.set(redisKey, JSON.stringify(payrollImport), { EX: 15552000 });
      return true;
    }
  } catch (err) {
    console.warn("[recordEomPayrollImport_] Redis fallback warning:", err?.message || err);
  }
  return false;
}

/**
 * Returns a fresh Set of `"YYYY-MM"` target salary month keys for which EoM "Import payroll"
 * has run for `clientName` (either via a recorded `payrollImport` event or a completed
 * active EoM task with `linkedFunction === "salaries"` for the corresponding EoM cycle).
 */
export async function getEomPayrollRunTargetMonthsForClient_(
  sheets,
  clientName,
  targetMonthKeys = [],
  { automationCommanderSheetId = DEFAULT_AC_SHEET_ID } = {}
) {
  const runMonths = new Set();
  const cleanClientName = String(clientName || "").trim();
  if (!cleanClientName || !Array.isArray(targetMonthKeys) || targetMonthKeys.length === 0) {
    return runMonths;
  }

  const pairs = [];
  const seenTargets = new Set();
  for (const rawKey of targetMonthKeys) {
    const tk = String(rawKey || "").trim();
    if (!/^\d{4}-\d{2}$/.test(tk) || seenTargets.has(tk)) continue;
    const wk = eomTargetMonthToWorkMonth_(tk);
    if (!wk) continue;
    seenTargets.add(tk);
    pairs.push({ targetMonthKey: tk, workMonthKey: wk });
  }
  if (pairs.length === 0) return runMonths;

  const workMonthKeys = Array.from(new Set(pairs.map((p) => p.workMonthKey)));
  const acId = automationCommanderSheetId || getCanonicalAcSheetId() || DEFAULT_AC_SHEET_ID;

  try {
    const sbState = await getEomSupabaseState_(sheets, acId, workMonthKeys);
    if (sbState) {
      const linkedSalaryTemplateIds = new Set(
        (sbState.globalPayload?.templates || [])
          .filter((t) => t?.templateId && t.linkedFunction === "salaries")
          .map((t) => t.templateId)
      );
      const clientDefs = findEomClientEntry_(sbState.definitionsByClient, cleanClientName) || [];
      const salaryTaskIds = clientDefs
        .filter(
          (t) =>
            t?.taskId &&
            t.active !== false &&
            (linkedSalaryTemplateIds.has(t.templateId) || t.linkedFunction === "salaries")
        )
        .map((t) => t.taskId);

      for (const { targetMonthKey, workMonthKey } of pairs) {
        const importMonthMap = sbState.payrollImportsByMonth?.[workMonthKey];
        const importEntry = findEomClientEntry_(importMonthMap, cleanClientName);
        if (importEntry?.importedAt) {
          runMonths.add(targetMonthKey);
          continue;
        }

        if (salaryTaskIds.length > 0) {
          const statusMonthMap = sbState.statusesByMonth?.[workMonthKey];
          const clientStatuses = findEomClientEntry_(statusMonthMap, cleanClientName);
          if (
            clientStatuses &&
            salaryTaskIds.some((tid) => String(clientStatuses[tid]?.status || "").trim().toLowerCase() === "done")
          ) {
            runMonths.add(targetMonthKey);
          }
        }
      }
      return runMonths;
    }

    for (const { targetMonthKey, workMonthKey } of pairs) {
      try {
        if (redisClient?.isOpen) {
          const redisKey = `eom_payroll_import:${workMonthKey}:${cleanClientName.toLowerCase()}`;
          const raw = await redisClient.get(redisKey);
          if (raw) {
            runMonths.add(targetMonthKey);
          }
        }
      } catch (_) { }
    }

    if (sheets && acId) {
      const sheetCacheKey = `eom_sheet_payroll_state_${acId}`;
      let sheetState = memoryCache.get(sheetCacheKey);
      if (!sheetState) {
        const [tmplR, tasksR, statusR] = await Promise.all([
          withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: acId, range: "EomTemplates!A2:H1000" })),
          withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: acId, range: "EomClientTasks!A2:H5000" })),
          withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: acId, range: "EomMonthlyStatus!A2:E200000" })),
        ]);
        sheetState = {
          tmplRows: tmplR.data?.values || [],
          taskRows: tasksR.data?.values || [],
          statusRows: statusR.data?.values || [],
        };
        memoryCache.set(sheetCacheKey, sheetState, EOM_SB_CACHE_TTL_SECONDS);
      }

      const linkedSalaryTemplateIds = new Set(
        sheetState.tmplRows.filter((r) => r[0] && r[3] === "salaries").map((r) => r[0])
      );
      const salaryTaskIds = new Set(
        sheetState.taskRows
          .filter(
            (r) =>
              r[0] &&
              r[1] &&
              matchesClientName(r[1], cleanClientName) &&
              (linkedSalaryTemplateIds.has(r[2]) || r[7] === "salaries") &&
              r[5] !== "FALSE" &&
              r[5] !== false
          )
          .map((r) => r[0])
      );

      if (salaryTaskIds.size > 0) {
        const workMonthSet = new Set(workMonthKeys);
        const doneWorkMonths = new Set();
        for (const r of sheetState.statusRows) {
          if (
            r[0] &&
            r[1] &&
            r[2] &&
            workMonthSet.has(r[2]) &&
            salaryTaskIds.has(r[1]) &&
            matchesClientName(r[0], cleanClientName) &&
            String(r[3] || "").trim().toLowerCase() === "done"
          ) {
            doneWorkMonths.add(r[2]);
          }
        }
        for (const { targetMonthKey, workMonthKey } of pairs) {
          if (doneWorkMonths.has(workMonthKey)) {
            runMonths.add(targetMonthKey);
          }
        }
      }
    }
  } catch (err) {
    console.warn(`[getEomPayrollRunTargetMonthsForClient_] Non-fatal lookup failure for ${cleanClientName}:`, err?.message || err);
  }

  return runMonths;
}

export async function ensureEomTabs_(sheets, spreadsheetId) {
  if (_verifiedEomSheetIds.has(spreadsheetId || "default")) return;
  _verifiedEomSheetIds.add(spreadsheetId || "default");
  return;
}

export function buildJoinedTemplatesMap_(templates = []) {
  const byId = {};
  (templates || []).forEach((t) => {
    if (t?.templateId) byId[t.templateId] = t;
  });
  return byId;
}

export function formatSupabaseClientTask_(t, i, templateById) {
  const tpl = t.templateId ? templateById[t.templateId] : null;
  return {
    taskId: t.taskId,
    clientName: t.clientName,
    templateId: t.templateId || "",
    name: t.templateId ? (tpl ? (tpl.name || "") : "(template deleted)") : (t.taskName || t.name || ""),
    linkedFunction: t.templateId ? (tpl?.linkedFunction || "") : (t.linkedFunction || ""),
    alertCategories: t.templateId ? (tpl?.alertCategories || "") : "",
    clientNotes: t.clientNotes !== undefined ? t.clientNotes : (t.notes || ""),
    active: t.active !== false,
    createdAt: t.createdAt || "",
    sortOrder: t.sortOrder !== undefined && t.sortOrder !== "" && t.sortOrder !== null ? Number(t.sortOrder) : 1000000 + i,
  };
}


export function isValidGoogleScriptUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/.test(url.trim());
}

export function parseOutgoingsHeaderMonthKey_(rawHdr) {
  if (typeof rawHdr === "number" && rawHdr > 20000 && rawHdr < 100000) {
    const d = new Date(Math.round((rawHdr - 25569) * 86400 * 1000));
    if (!isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(rawHdr || "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  const monthAbbrs = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const parts = s.split(/[\s\-/]+/);
  if (parts.length === 2) {
    const mNum = monthAbbrs[parts[0].slice(0, 3).toLowerCase()];
    let y = parseInt(parts[1], 10);
    if (mNum && Number.isFinite(y)) {
      if (y < 100) y += 2000;
      return `${y}-${String(mNum).padStart(2, "0")}`;
    }
  }
  return monthStrToEomKey_(s);
}
