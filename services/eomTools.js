import { waitUntil } from "@vercel/functions";
import { getSheetsClient, getDriveClient, getSlidesClient, withRetry, extractSheetIdFromUrl, colIndexToLetter } from "./sheetsClient.js";
import { redisClient } from "./redisClient.js";
import {
  getSupabaseAdmin,
  isSupabaseConfigured,
  isSupabaseControlPlaneActive,
  shouldDualWriteLegacyControlPlaneSheets,
} from "./supabaseClient.js";
import { memoryCache, invalidatePmaClientCache } from "./cacheService.js";
import {
  saveClientCashBankBreakdownMonth,
  sanitizeBreakdownAccounts,
  buildRow36FormulaFromAccounts,
} from "./cashBankBreakdownService.js";
import { seedEomControlPlaneFromSheets } from "./controlPlaneMigrationService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSessionUser } from "./authService.js";
import { isUserAuthorizedForClient, sanitizeFormulaInput, getCanonicalAcSheetId, verifyUserAuthorizedForSheet } from "./userPermissions.js";
import { getAllClients, DEFAULT_AC_SHEET_ID } from "./workspaces.js";
import { matchesClientName, sanitizeSpreadsheetTerms, isPlaceholderInvoice, parseSheetDate, postGasWebAppLocked, escapeIlikeExact } from "../utils/helpers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveSupabaseSheetContext, resolveClientSheetIdFromMaster, flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import {
  saveCashBatchDirect,
  saveNBToFindMonthlyValuesDirect,
  updatePerformanceInputCellDirect,
  isDirectRelationalWriteEnabled,
  getLiveClientTabGrid_,
} from "./relationalWorkspaceService.js";
import { addZeroBudgetCategoriesDirect } from "./relationalViewsService.js";
import {
  pullLivePLToSupabaseNative,
  pushOutgoingsToClientSheetNative,
  runNativeRevenueComparison,
  syncVirtualMgmtRepGridNative,
} from "./masterSyncEngine.js";
import { renderMgmtRepChartsFromGrid, normalizeReportLabel } from "./mgmtRepChartRenderer.js";
import {
  computeNativeMgmtRepForClient,
  buildNativeStyledTables,
  updateGoogleSlidesPresentationNative,
  loadMgmtRepTemplateStyles,
  saveMgmtRepTemplateStyles,
  resetMgmtRepTemplateStyles,
  formatSerialDateIfNumeric,
  parseA1RangeCoords,
} from "./mgmtRepEngine.js";

// Moved from triage.js local scope
const _verifiedEomSheetIds = new Set();
const _verifiedDefaultTasksSheetIds = new Set();
const EOM_SB_CACHE_PREFIX = "eom_sb_state_v2_";
const EOM_SB_CACHE_TTL_SECONDS = 15;
let _pendingEomSeedPromise = null;

function sanitizeEomTaskListForUser_(list, isAdmin) {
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

function scheduleBg_(promise) {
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

function scheduleSheetMirrorBg_(fn) {
  return scheduleBg_((async () => {
    if ((await isSupabaseControlPlaneActive()) && !shouldDualWriteLegacyControlPlaneSheets()) return;
    await fn();
  })());
}

async function loadAllClientRoutingRows_(sheets, automationCommanderSheetId) {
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

async function resolveClientRoutingRow_(sheets, automationCommanderSheetId, clientName) {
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

function invalidateEomMemoryCache_() {
  try {
    memoryCache.del(`${EOM_SB_CACHE_PREFIX}*`);
  } catch (_) { }
}

function eomErrorMsg_(req, err, fallbackMsg = "Operation failed. Please try again.") {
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

function hasAllFyHeaderMonths_(headers) {
  return (
    Array.isArray(headers) &&
    MONTHLY_FY_HEADER_COLS_.every((c) => String(headers[c] ?? "").trim() !== "")
  );
}

function mergeCanonicalFyHeaderRow_(headers, tki) {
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

function buildCanonicalCashFyHeaderRow_(tki) {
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

function columnIndexToLetter_(colNum1Indexed) {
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

function isDateMatchJs_(sheetHeader, aiDate) {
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

async function getEomSupabaseState_(sheets, acSheetId, monthKeys = [], options = {}) {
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

async function mutateEomGlobalPayload_(sheets, acSheetId, mutatorFn, updatedBy = "System") {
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

async function mutateEomClientDefinitions_(sheets, acSheetId, clientName, mutatorFn, updatedBy = "System") {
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

async function isEomSupabaseSeededV2_(sb) {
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

async function mutateEomClientMonthStatuses_(sheets, acSheetId, monthKey, clientName, mutatorFn, updatedBy = "System", options = {}) {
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

async function syncEomTaskStatusToSupabase_(clientName, monthKey, taskId, status, completedAt = "") {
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

function mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, taskId, workMonthKey, status, completedAt) {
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

function buildJoinedTemplatesMap_(templates = []) {
  const byId = {};
  (templates || []).forEach((t) => {
    if (t?.templateId) byId[t.templateId] = t;
  });
  return byId;
}

function formatSupabaseClientTask_(t, i, templateById) {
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

export async function handleEomGetOverviewBootstrap(req, res, sheets) {
  const { automationCommanderSheetId, monthKey } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const now = new Date();
  const effectiveMonthKey = monthKey || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const sessionUser = getSessionUser(req);
  const canSeeClient = (cName) => Boolean(req.isSystemAuthorized || sessionUser?.isAdmin || (sessionUser && isUserAuthorizedForClient(sessionUser, cName)));

  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [effectiveMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const templates = (sbState.globalPayload.templates || [])
        .map((t, i) => ({
          templateId: t.templateId,
          name: t.name || "",
          defaultNotes: t.defaultNotes || "",
          linkedFunction: t.linkedFunction || "",
          active: t.active !== false,
          createdAt: t.createdAt || "",
          alertCategories: t.alertCategories || "",
          sortOrder: t.sortOrder !== undefined && t.sortOrder !== "" && t.sortOrder !== null ? Number(t.sortOrder) : 1000000 + i,
        }))
        .sort((a, b) => a.sortOrder - b.sortOrder);

      const defaultTasks = (sbState.globalPayload.defaultTasks || [])
        .map((dt, i) => {
          const tpl = dt.templateId ? templateById[dt.templateId] : null;
          return {
            defaultTaskId: dt.defaultTaskId,
            templateId: dt.templateId || "",
            taskName: dt.taskName || (tpl ? tpl.name : ""),
            name: dt.templateId ? (tpl ? tpl.name : "(template deleted)") : (dt.taskName || ""),
            defaultNotes: dt.defaultNotes !== undefined && dt.defaultNotes !== "" ? dt.defaultNotes : (tpl ? tpl.defaultNotes : ""),
            active: dt.active !== false,
            createdAt: dt.createdAt || "",
            sortOrder: dt.sortOrder !== undefined && dt.sortOrder !== "" && dt.sortOrder !== null ? Number(dt.sortOrder) : 1000000 + i,
            linkedFunction: dt.linkedFunction || (tpl ? tpl.linkedFunction : ""),
            alertCategories: dt.alertCategories || (tpl ? tpl.alertCategories : ""),
          };
        })
        .sort((a, b) => a.sortOrder - b.sortOrder);

      const excludedClients = (sbState.globalPayload.excludedClients || [])
        .filter((c) => c.clientName && canSeeClient(c.clientName))
        .map((c) => ({
          clientName: c.clientName,
          excluded: Boolean(c.excluded),
          sortOrder: c.sortOrder !== undefined && c.sortOrder !== "" && c.sortOrder !== null ? Number(c.sortOrder) : null,
        }));

      const tasks = [];
      let rawIdx = 0;
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, cTasks]) => {
        if (!canSeeClient(cName)) return;
        (cTasks || []).forEach((t) => {
          tasks.push(formatSupabaseClientTask_({ ...t, clientName: t.clientName || cName }, rawIdx, templateById));
          rawIdx++;
        });
      });
      tasks.sort((a, b) => a.sortOrder - b.sortOrder);

      const statusOverrides = [];
      const monthMap = sbState.statusesByMonth?.[effectiveMonthKey] || {};
      Object.entries(monthMap).forEach(([cName, byTask]) => {
        if (!canSeeClient(cName)) return;
        Object.entries(byTask || {}).forEach(([taskId, st]) => {
          statusOverrides.push({
            clientName: cName,
            taskId,
            status: st?.status || "pending",
            notelet: st?.notelet || "",
          });
        });
      });

      const isAdminSession = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
      return res.status(200).json({
        success: true,
        monthKey: effectiveMonthKey,
        templates: sanitizeEomTaskListForUser_(templates, isAdminSession),
        tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession),
        statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession),
        defaultTasks: sanitizeEomTaskListForUser_(defaultTasks, isAdminSession),
        excludedClients,
        source: "supabase",
      });
    }

    // Fallback to Sheets
    await ensureEomTabs_(sheets, automationCommanderSheetId);
    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [tmplR, tasksR, statusR, exclR, defR] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomExcludedClients!A2:C1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" })),
    ]);

    const templates = (tmplR.data.values || [])
      .filter((r) => r[0])
      .map((r, i) => ({
        templateId: r[0],
        name: r[1] || "",
        defaultNotes: r[2] || "",
        linkedFunction: r[3] || "",
        active: r[4] !== "FALSE" && r[4] !== false,
        createdAt: r[5] || "",
        alertCategories: r[6] || "",
        sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const templateById = buildJoinedTemplatesMap_(templates);
    const defaultTasks = (defR.data.values || [])
      .filter((r) => r[0])
      .map((r, i) => {
        const template = r[1] ? templateById[r[1]] : null;
        return {
          defaultTaskId: r[0],
          templateId: r[1] || "",
          taskName: r[2] || (template ? template.name : ""),
          name: r[1] ? (template ? template.name : "(template deleted)") : (r[2] || ""),
          defaultNotes: r[3] !== undefined && r[3] !== "" ? r[3] : (template ? template.defaultNotes : ""),
          active: r[4] !== "FALSE" && r[4] !== false,
          createdAt: r[5] || "",
          sortOrder: r[6] !== undefined && r[6] !== "" ? Number(r[6]) : 1000000 + i,
          linkedFunction: r[7] || (template ? template.linkedFunction : ""),
          alertCategories: r[8] || (template ? template.alertCategories : ""),
        };
      })
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const excludedClients = (exclR.data.values || [])
      .filter((r) => r[0] && canSeeClient(r[0]))
      .map((r) => ({
        clientName: r[0],
        excluded: r[1] === "TRUE" || r[1] === true,
        sortOrder: r[2] !== undefined && r[2] !== "" ? Number(r[2]) : null,
      }));

    const tasks = (tasksR.data.values || [])
      .filter((r) => r[0] && canSeeClient(r[1]))
      .map((r, i) => ({
        taskId: r[0],
        clientName: r[1],
        templateId: r[2] || "",
        name: r[2] ? (templateById[r[2]]?.name || "(template deleted)") : (r[3] || ""),
        linkedFunction: r[2] ? (templateById[r[2]]?.linkedFunction || "") : "",
        alertCategories: r[2] ? (templateById[r[2]]?.alertCategories || "") : "",
        clientNotes: r[4] || "",
        active: r[5] !== "FALSE" && r[5] !== false,
        createdAt: r[6] || "",
        sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const statusOverrides = (statusR.data.values || [])
      .filter((r) => r[2] === effectiveMonthKey && canSeeClient(r[0]))
      .map((r) => ({ clientName: r[0], taskId: r[1], status: r[3] || "pending", notelet: r[5] || "" }));

    const isAdminSession = Boolean(req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin);
    return res.status(200).json({
      success: true,
      monthKey: effectiveMonthKey,
      templates: sanitizeEomTaskListForUser_(templates, isAdminSession),
      tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession),
      statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession),
      defaultTasks: sanitizeEomTaskListForUser_(defaultTasks, isAdminSession),
      excludedClients,
      source: "sheets",
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetTemplates(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const isAdminSession = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    if (sbState) {
      const templates = (sbState.globalPayload.templates || [])
        .map((t, i) => ({
          templateId: t.templateId,
          name: t.name || "",
          defaultNotes: t.defaultNotes || "",
          linkedFunction: t.linkedFunction || "",
          active: t.active !== false,
          createdAt: t.createdAt || "",
          alertCategories: t.alertCategories || "",
          sortOrder: t.sortOrder !== undefined && t.sortOrder !== "" && t.sortOrder !== null ? Number(t.sortOrder) : 1000000 + i,
        }))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      return res.status(200).json({ success: true, templates: sanitizeEomTaskListForUser_(templates, isAdminSession) });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" }));
    const rows = resp.data.values || [];
    const templates = rows.filter(r => r[0]).map((r, i) => ({
      templateId: r[0], name: r[1] || "", defaultNotes: r[2] || "", linkedFunction: r[3] || "",
      active: r[4] !== "FALSE" && r[4] !== false, createdAt: r[5] || "", alertCategories: r[6] || "",
      sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
    })).sort((a, b) => a.sortOrder - b.sortOrder);
    return res.status(200).json({ success: true, templates: sanitizeEomTaskListForUser_(templates, isAdminSession) });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetExcludedClients(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const sessionUser = getSessionUser(req);
  const canSeeClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    if (sbState) {
      const clients = (sbState.globalPayload.excludedClients || [])
        .filter((c) => c.clientName && canSeeClient(c.clientName))
        .map((c) => ({
          clientName: c.clientName,
          excluded: Boolean(c.excluded),
          sortOrder: c.sortOrder !== undefined && c.sortOrder !== "" && c.sortOrder !== null ? Number(c.sortOrder) : null,
        }));
      return res.status(200).json({ success: true, clients });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomExcludedClients!A2:C1000" }));
    const clients = (resp.data.values || [])
      .filter(r => r[0])
      .filter(r => canSeeClient(r[0]))
      .map(r => ({
        clientName: r[0], excluded: r[1] === "TRUE" || r[1] === true,
        sortOrder: r[2] !== undefined && r[2] !== "" ? Number(r[2]) : null,
      }));
    return res.status(200).json({ success: true, clients });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomToggleClientExcluded(req, res, sheets) {
  const { automationCommanderSheetId, clientName: exClientName, excluded } = req.body;
  if (!automationCommanderSheetId || !exClientName) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    const mirrorSheets = async () => {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomExcludedClients!A2:C1000" });
      const rows = resp.data.values || [];
      const rowIdx = rows.findIndex(r => r[0] === exClientName);

      if (rowIdx === -1) {
        await sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomExcludedClients!A:C", valueInputOption: "RAW",
          requestBody: { values: [[exClientName, excluded, ""]] },
        });
      } else {
        await sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId, range: `EomExcludedClients!B${rowIdx + 2}`,
          valueInputOption: "RAW", requestBody: { values: [[excluded]] },
        });
      }
    };

    const updatedSb = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const idx = gp.excludedClients.findIndex((c) => c.clientName === exClientName);
      if (idx === -1) {
        gp.excludedClients.push({ clientName: exClientName, excluded: Boolean(excluded), sortOrder: null });
      } else {
        gp.excludedClients[idx] = { ...gp.excludedClients[idx], excluded: Boolean(excluded) };
      }
      return gp;
    }, sessionUser?.email || "System");

    if (updatedSb) {
      scheduleSheetMirrorBg_(mirrorSheets);
      return res.status(200).json({ success: true });
    }

    await mirrorSheets();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomReorderClients(req, res, sheets) {
  const { automationCommanderSheetId, orderedClientNames } = req.body;
  if (!automationCommanderSheetId || !Array.isArray(orderedClientNames) || orderedClientNames.length === 0) return res.status(400).json({ success: false, error: "Missing orderedClientNames" });
  const sessionUser = getSessionUser(req);
  try {
    const mirrorSheets = async () => {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomExcludedClients!A2:C1000" });
      const rows = resp.data.values || [];
      const rowIdxByClient = {};
      rows.forEach((r, i) => { if (r[0]) rowIdxByClient[r[0]] = i; });

      const writes = [];
      const newRows = [];
      orderedClientNames.forEach((clientName, index) => {
        const sortOrder = (index + 1) * 10;
        if (clientName in rowIdxByClient) {
          const sheetRow = rowIdxByClient[clientName] + 2;
          writes.push({ range: `EomExcludedClients!C${sheetRow}`, values: [[sortOrder]] });
        } else {
          newRows.push([clientName, false, sortOrder]);
        }
      });
      if (writes.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: automationCommanderSheetId, requestBody: { valueInputOption: "RAW", data: writes },
        });
      }
      if (newRows.length > 0) {
        await sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomExcludedClients!A:C", valueInputOption: "RAW",
          requestBody: { values: newRows },
        });
      }
    };

    const updatedSb = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const idxByClient = {};
      gp.excludedClients.forEach((c, i) => { if (c.clientName) idxByClient[c.clientName] = i; });
      orderedClientNames.forEach((clientName, index) => {
        const sortOrder = (index + 1) * 10;
        if (clientName in idxByClient) {
          const idx = idxByClient[clientName];
          gp.excludedClients[idx] = { ...gp.excludedClients[idx], sortOrder };
        } else {
          gp.excludedClients.push({ clientName, excluded: false, sortOrder });
        }
      });
      return gp;
    }, sessionUser?.email || "System");

    if (updatedSb) {
      scheduleSheetMirrorBg_(mirrorSheets);
      return res.status(200).json({ success: true });
    }

    await mirrorSheets();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveTemplate(req, res, sheets) {
  const { automationCommanderSheetId, templateId, name, defaultNotes, linkedFunction, active, alertCategories } = req.body;
  if (!automationCommanderSheetId || !name) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    if (isSupabaseConfigured() && getSupabaseAdmin()) {
      const effectiveId = templateId || `tmpl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let notFound = false;
      const nowIso = new Date().toISOString();
      const newSortOrder = Date.now();

      await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
        if (templateId) {
          const idx = gp.templates.findIndex((t) => t.templateId === templateId);
          if (idx === -1) {
            notFound = true;
            return gp;
          }
          gp.templates[idx] = {
            ...gp.templates[idx],
            name,
            defaultNotes: defaultNotes || "",
            linkedFunction: linkedFunction || "",
            active: active !== false,
            alertCategories: alertCategories || "",
          };
        } else {
          gp.templates.push({
            templateId: effectiveId,
            name,
            defaultNotes: defaultNotes || "",
            linkedFunction: linkedFunction || "",
            active: true,
            createdAt: nowIso,
            alertCategories: alertCategories || "",
            sortOrder: newSortOrder,
          });
        }
        return gp;
      }, sessionUser?.email || "System");

      if (notFound) return res.status(404).json({ success: false, error: "Template not found" });

      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomTabs_(sheets, automationCommanderSheetId);
        const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" });
        const rows = resp.data.values || [];
        if (templateId) {
          const rowIdx = rows.findIndex(r => r[0] === templateId);
          if (rowIdx !== -1) {
            const sheetRow = rowIdx + 2;
            await sheets.spreadsheets.values.update({
              spreadsheetId: automationCommanderSheetId, range: `EomTemplates!B${sheetRow}:E${sheetRow}`,
              valueInputOption: "RAW", requestBody: { values: [[name, defaultNotes || "", linkedFunction || "", active !== false]] },
            });
            await sheets.spreadsheets.values.update({
              spreadsheetId: automationCommanderSheetId, range: `EomTemplates!G${sheetRow}`,
              valueInputOption: "RAW", requestBody: { values: [[alertCategories || ""]] },
            });
          }
        } else {
          await sheets.spreadsheets.values.append({
            spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A:H", valueInputOption: "RAW",
            requestBody: { values: [[effectiveId, name, defaultNotes || "", linkedFunction || "", true, nowIso, alertCategories || "", newSortOrder]] },
          });
        }
      });

      return res.status(200).json({ success: true, templateId: effectiveId });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" });
    const rows = resp.data.values || [];

    if (templateId) {
      const rowIdx = rows.findIndex(r => r[0] === templateId);
      if (rowIdx === -1) return res.status(404).json({ success: false, error: "Template not found" });
      const sheetRow = rowIdx + 2;
      await sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomTemplates!B${sheetRow}:E${sheetRow}`,
        valueInputOption: "RAW", requestBody: { values: [[name, defaultNotes || "", linkedFunction || "", active !== false]] },
      });
      await sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomTemplates!G${sheetRow}`,
        valueInputOption: "RAW", requestBody: { values: [[alertCategories || ""]] },
      });
      return res.status(200).json({ success: true, templateId });
    }

    const newId = `tmpl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A:H", valueInputOption: "RAW",
      requestBody: { values: [[newId, name, defaultNotes || "", linkedFunction || "", true, new Date().toISOString(), alertCategories || "", Date.now()]] },
    });
    return res.status(200).json({ success: true, templateId: newId });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetClientTasks(req, res, sheets) {
  const { automationCommanderSheetId, clientName: filterClient } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const sessionUser = getSessionUser(req);
  const isAdminSession = Boolean(req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin);
  const canSeeClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const tasks = [];
      let rawIdx = 0;
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, cTasks]) => {
        if (filterClient && cName !== filterClient) return;
        if (!canSeeClient(cName)) return;
        (cTasks || []).forEach((t) => {
          tasks.push(formatSupabaseClientTask_({ ...t, clientName: t.clientName || cName }, rawIdx, templateById));
          rawIdx++;
        });
      });
      tasks.sort((a, b) => a.sortOrder - b.sortOrder);
      return res.status(200).json({ success: true, tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession) });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [tasksResp, templatesResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:G1000" })),
    ]);
    const templateNameById = {};
    const templateLinkedFunctionById = {};
    const templateAlertCategoriesById = {};
    (templatesResp.data.values || []).forEach(r => {
      if (r[0]) { templateNameById[r[0]] = r[1] || ""; templateLinkedFunctionById[r[0]] = r[3] || ""; templateAlertCategoriesById[r[0]] = r[6] || ""; }
    });

    const rows = (tasksResp.data.values || []).filter(r => r[0]);
    const tasks = rows
      .filter(r => !filterClient || r[1] === filterClient)
      .filter(r => canSeeClient(r[1]))
      .map((r, i) => ({
        taskId: r[0], clientName: r[1], templateId: r[2] || "",
        name: r[2] ? (templateNameById[r[2]] || "(template deleted)") : (r[3] || ""),
        linkedFunction: r[2] ? (templateLinkedFunctionById[r[2]] || "") : "",
        alertCategories: r[2] ? (templateAlertCategoriesById[r[2]] || "") : "",
        clientNotes: r[4] || "", active: r[5] !== "FALSE" && r[5] !== false, createdAt: r[6] || "",
        sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);
    return res.status(200).json({ success: true, tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession) });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetClientDetail(req, res, sheets) {
  const { automationCommanderSheetId, clientName: detailClient, monthKey: detailMonthKey } = req.body;
  if (!automationCommanderSheetId || !detailClient || !detailMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  const isAdminSession = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [detailMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const tasks = (sbState.definitionsByClient[detailClient] || [])
        .map((t, i) => formatSupabaseClientTask_({ ...t, clientName: t.clientName || detailClient }, i, templateById))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      const clientMonthMap = sbState.statusesByMonth?.[detailMonthKey]?.[detailClient] || {};
      const statusOverrides = Object.entries(clientMonthMap).map(([taskId, st]) => ({
        clientName: detailClient,
        taskId,
        status: st?.status || "pending",
        notelet: st?.notelet || "",
      }));
      return res.status(200).json({
        success: true,
        tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession),
        statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession),
      });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const [tasksResp, templatesResp, statusResp] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" }),
      sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:G1000" }),
      sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }),
    ]);
    const templateNameById = {};
    const templateLinkedFunctionById = {};
    const templateAlertCategoriesById = {};
    (templatesResp.data.values || []).forEach(r => {
      if (r[0]) { templateNameById[r[0]] = r[1] || ""; templateLinkedFunctionById[r[0]] = r[3] || ""; templateAlertCategoriesById[r[0]] = r[6] || ""; }
    });

    const rows = (tasksResp.data.values || []).filter(r => r[0]);
    const tasks = rows
      .filter(r => r[1] === detailClient)
      .map((r, i) => ({
        taskId: r[0], clientName: r[1], templateId: r[2] || "",
        name: r[2] ? (templateNameById[r[2]] || "(template deleted)") : (r[3] || ""),
        linkedFunction: r[2] ? (templateLinkedFunctionById[r[2]] || "") : "",
        alertCategories: r[2] ? (templateAlertCategoriesById[r[2]] || "") : "",
        clientNotes: r[4] || "", active: r[5] !== "FALSE" && r[5] !== false, createdAt: r[6] || "",
        sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const statusOverrides = (statusResp.data.values || [])
      .filter(r => r[0] === detailClient && r[2] === detailMonthKey)
      .map(r => ({ clientName: r[0], taskId: r[1], status: r[3] || "pending", notelet: r[5] || "" }));

    return res.status(200).json({
      success: true,
      tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession),
      statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveClientTask(req, res, sheets) {
  const { automationCommanderSheetId, taskId, clientName: taskClientName, templateId: taskTemplateId, taskName, clientNotes, active: taskActive } = req.body;
  if (!automationCommanderSheetId || !taskClientName || (!taskTemplateId && !taskName)) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  const isSysAdmin = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [], { bypassCache: true });
    if (sbState) {
      const defRows = (sbState.globalPayload.defaultTasks || []).filter((dt) => dt.defaultTaskId && dt.active !== false);
      const defTplIds = new Set(defRows.filter((dt) => dt.templateId).map((dt) => dt.templateId));
      const defNames = new Set(defRows.map((dt) => (dt.taskName || dt.name || "").trim().toLowerCase()).filter(Boolean));

      if (taskId) {
        let foundOwner = null;
        let foundTask = null;
        for (const [cName, list] of Object.entries(sbState.definitionsByClient || {})) {
          const hit = (list || []).find((t) => t.taskId === taskId);
          if (hit) {
            foundOwner = String(hit.clientName || cName || "").trim();
            foundTask = hit;
            break;
          }
        }
        if (!foundTask) return res.status(404).json({ success: false, error: "Task assignment not found" });
        if (foundOwner && !matchesClientName(foundOwner, taskClientName)) {
          return res.status(403).json({ success: false, error: "Forbidden: Task belongs to a different client." });
        }
        if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && foundOwner && !isUserAuthorizedForClient(sessionUser, foundOwner)) {
          return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client's task." });
        }
        if (!isSysAdmin) {
          const existingTplId = foundTask.templateId || "";
          const existingName = (foundTask.taskName || foundTask.name || "").trim().toLowerCase();
          const isDef = (existingTplId && defTplIds.has(existingTplId)) || (existingName && defNames.has(existingName));
          if (!isDef) {
            return res.status(403).json({ success: false, error: "Forbidden: Only administrators can modify non-default tasks." });
          }
        }

        const ownerKey = foundOwner || taskClientName;
        await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, ownerKey, (list) => {
          return list.map((t) =>
            t.taskId === taskId
              ? {
                ...t,
                clientName: taskClientName,
                templateId: taskTemplateId || "",
                taskName: taskName || "",
                clientNotes: clientNotes || "",
                active: taskActive !== false,
              }
              : t
          );
        }, sessionUser?.email || "System");

        scheduleSheetMirrorBg_(async () => {
          if (!sheets) return;
          await ensureEomTabs_(sheets, automationCommanderSheetId);
          const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" }));
          const rowIdx = (resp.data.values || []).findIndex(r => r[0] === taskId);
          if (rowIdx !== -1) {
            const sheetRow = rowIdx + 2;
            await withRetry(() => sheets.spreadsheets.values.update({
              spreadsheetId: automationCommanderSheetId, range: `EomClientTasks!B${sheetRow}:F${sheetRow}`,
              valueInputOption: "RAW", requestBody: { values: [[taskClientName, taskTemplateId || "", taskName || "", clientNotes || "", taskActive !== false]] },
            }));
          }
        });

        return res.status(200).json({ success: true, taskId });
      }

      if (!isSysAdmin) {
        const isDef = (taskTemplateId && defTplIds.has(taskTemplateId)) ||
          (taskName && defNames.has(taskName.trim().toLowerCase()));
        if (!isDef) {
          return res.status(403).json({ success: false, error: "Forbidden: Only administrators can assign non-default tasks." });
        }
      }

      const newId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nowIso = new Date().toISOString();
      const newSortOrder = Date.now();
      await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, taskClientName, (list) => {
        list.push({
          taskId: newId,
          clientName: taskClientName,
          templateId: taskTemplateId || "",
          taskName: taskName || "",
          clientNotes: clientNotes || "",
          active: true,
          createdAt: nowIso,
          sortOrder: newSortOrder,
        });
        return list;
      }, sessionUser?.email || "System");

      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomTabs_(sheets, automationCommanderSheetId);
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A:H", valueInputOption: "RAW",
          requestBody: { values: [[newId, taskClientName, taskTemplateId || "", taskName || "", clientNotes || "", true, nowIso, newSortOrder]] },
        }));
      });

      return res.status(200).json({ success: true, taskId: newId });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" }));
    const rows = resp.data.values || [];

    if (taskId) {
      const rowIdx = rows.findIndex(r => r[0] === taskId);
      if (rowIdx === -1) return res.status(404).json({ success: false, error: "Task assignment not found" });
      const existingOwner = String(rows[rowIdx][1] || "").trim();
      if (existingOwner && !matchesClientName(existingOwner, taskClientName)) {
        return res.status(403).json({ success: false, error: "Forbidden: Task belongs to a different client." });
      }
      if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && existingOwner && !isUserAuthorizedForClient(sessionUser, existingOwner)) {
        return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client's task." });
      }
      if (!isSysAdmin) {
        const existingTplId = rows[rowIdx][2] || "";
        const existingName = (rows[rowIdx][3] || "").trim().toLowerCase();
        const defResp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
        const defRows = (defResp.data.values || []).filter(r => r[0] && (r[4] !== "FALSE" && r[4] !== false));
        const defTplIds = new Set(defRows.filter(r => r[1]).map(r => r[1]));
        const defNames = new Set(defRows.map(r => (r[2] || "").trim().toLowerCase()).filter(Boolean));
        const isDef = (existingTplId && defTplIds.has(existingTplId)) ||
          (existingName && defNames.has(existingName));
        if (!isDef) {
          return res.status(403).json({ success: false, error: "Forbidden: Only administrators can modify non-default tasks." });
        }
      }
      const sheetRow = rowIdx + 2;
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomClientTasks!B${sheetRow}:F${sheetRow}`,
        valueInputOption: "RAW", requestBody: { values: [[taskClientName, taskTemplateId || "", taskName || "", clientNotes || "", taskActive !== false]] },
      }));
      return res.status(200).json({ success: true, taskId });
    }

    if (!isSysAdmin) {
      const defResp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
      const defRows = (defResp.data.values || []).filter(r => r[0] && (r[4] !== "FALSE" && r[4] !== false));
      const defTplIds = new Set(defRows.filter(r => r[1]).map(r => r[1]));
      const defNames = new Set(defRows.map(r => (r[2] || "").trim().toLowerCase()).filter(Boolean));
      const isDef = (taskTemplateId && defTplIds.has(taskTemplateId)) ||
        (taskName && defNames.has(taskName.trim().toLowerCase()));
      if (!isDef) {
        return res.status(403).json({ success: false, error: "Forbidden: Only administrators can assign non-default tasks." });
      }
    }

    const newId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A:H", valueInputOption: "RAW",
      requestBody: { values: [[newId, taskClientName, taskTemplateId || "", taskName || "", clientNotes || "", true, new Date().toISOString(), Date.now()]] },
    }));
    return res.status(200).json({ success: true, taskId: newId });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetMonthStatus(req, res, sheets) {
  const { automationCommanderSheetId, monthKey, clientName: statusClient } = req.body;
  if (!automationCommanderSheetId || !monthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  const isAdminSession = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
  const canSeeClient = (cName) => Boolean(req.isSystemAuthorized || sessionUser?.isAdmin || (sessionUser && isUserAuthorizedForClient(sessionUser, cName)));
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [monthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const activeTasks = [];
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, cTasks]) => {
        if (statusClient && cName !== statusClient) return;
        if (!canSeeClient(cName)) return;
        (cTasks || []).forEach((t) => {
          if (t.taskId && t.active !== false) {
            const tpl = t.templateId ? templateById[t.templateId] : null;
            activeTasks.push({
              taskId: t.taskId,
              clientName: cName,
              linkedFunction: t.templateId ? (tpl?.linkedFunction || "") : "",
              alertCategories: t.templateId ? (tpl?.alertCategories || "") : "",
            });
          }
        });
      });

      const statusOverrides = [];
      const monthMap = sbState.statusesByMonth?.[monthKey] || {};
      Object.entries(monthMap).forEach(([cName, byTask]) => {
        if (statusClient && cName !== statusClient) return;
        if (!canSeeClient(cName)) return;
        Object.entries(byTask || {}).forEach(([taskId, st]) => {
          statusOverrides.push({
            clientName: cName,
            taskId,
            status: st?.status || "pending",
            notelet: st?.notelet || "",
          });
        });
      });

      return res.status(200).json({ success: true, monthKey, activeTasks, statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession) });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const [tasksResp, templatesResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:G5000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:G1000" })),
    ]);
    const templateLinkedFunctionById = {};
    const templateAlertCategoriesById = {};
    (templatesResp.data.values || []).forEach(r => {
      if (r[0]) { templateLinkedFunctionById[r[0]] = r[3] || ""; templateAlertCategoriesById[r[0]] = r[6] || ""; }
    });

    const activeTasks = (tasksResp.data.values || [])
      .filter(r => r[0] && (r[5] !== "FALSE" && r[5] !== false))
      .filter(r => !statusClient || r[1] === statusClient)
      .filter(r => canSeeClient(r[1]))
      .map(r => ({
        taskId: r[0], clientName: r[1],
        linkedFunction: r[2] ? (templateLinkedFunctionById[r[2]] || "") : "",
        alertCategories: r[2] ? (templateAlertCategoriesById[r[2]] || "") : "",
      }));

    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
    const statusOverrides = (statusResp.data.values || [])
      .filter(r => (!statusClient || r[0] === statusClient) && r[2] === monthKey)
      .filter(r => canSeeClient(r[0]))
      .map(r => ({ clientName: r[0], taskId: r[1], status: r[3] || "pending", notelet: r[5] || "" }));

    return res.status(200).json({ success: true, monthKey, activeTasks, statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession) });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomUpdateTaskStatus(req, res, sheets) {
  const { automationCommanderSheetId, clientName: uClientName, taskId: uTaskId, monthKey: uMonthKey, status: uStatus } = req.body;
  if (!automationCommanderSheetId || !uClientName || !uTaskId || !uMonthKey || !uStatus) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    const completedAt = uStatus === "done" ? new Date().toISOString() : "";
    const updatedSb = await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, uMonthKey, uClientName, (statuses) => {
      statuses[uTaskId] = {
        ...(statuses[uTaskId] || {}),
        status: uStatus,
        completedAt,
      };
      return statuses;
    }, sessionUser?.email || "System");

    if (updatedSb) {
      mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, uClientName, uTaskId, uMonthKey, uStatus, completedAt);
    } else {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
      const rows = resp.data.values || [];
      const rowIdx = rows.findIndex(r => r[0] === uClientName && r[1] === uTaskId && r[2] === uMonthKey);
      if (rowIdx === -1) {
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:F", valueInputOption: "RAW",
          requestBody: { values: [[uClientName, uTaskId, uMonthKey, uStatus, completedAt, ""]] },
        }));
      } else {
        const sheetRow = rowIdx + 2;
        await withRetry(() => sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId, range: `EomMonthlyStatus!D${sheetRow}:E${sheetRow}`,
          valueInputOption: "RAW", requestBody: { values: [[uStatus, completedAt]] },
        }));
      }
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: uClientName,
      category: "EOM",
      action: "EoM Task Updated",
      summary: `Updated EoM task '${uTaskId}' status to ${uStatus} for ${uClientName} (${uMonthKey})`,
      details: { clientName: uClientName, taskId: uTaskId, monthKey: uMonthKey, status: uStatus }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomUpdateTaskStatusBatch(req, res, sheets) {
  const { updates } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!updates || !Array.isArray(updates) || !updates.length || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing updates" });
  }
  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin) {
    for (const u of updates) {
      if (!u || !u.clientName || !isUserAuthorizedForClient(sessionUser, u.clientName)) {
        return res.status(403).json({ success: false, error: "Forbidden: Not authorized for one or more clients in batch." });
      }
    }
  }
  try {
    const nowIso = new Date().toISOString();
    const mirrorSheetsBatch = async () => {
      const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
      const rows = resp.data.values || [];
      const appends = [];
      const updateRequests = [];

      for (const u of updates) {
        const rowIdx = rows.findIndex(r => r[0] === u.clientName && r[1] === u.taskId && r[2] === u.monthKey);
        const completedAt = u.status === "done" ? nowIso : "";
        if (rowIdx === -1) {
          rows.push([u.clientName, u.taskId, u.monthKey, u.status, completedAt, ""]);
          appends.push([u.clientName, u.taskId, u.monthKey, u.status, completedAt, ""]);
        } else {
          const sheetRow = rowIdx + 2;
          updateRequests.push({
            range: `EomMonthlyStatus!D${sheetRow}:E${sheetRow}`,
            values: [[u.status, completedAt]]
          });
          rows[rowIdx][3] = u.status;
          rows[rowIdx][4] = completedAt;
        }
      }

      if (appends.length > 0) {
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:F", valueInputOption: "RAW",
          requestBody: { values: appends },
        }));
      }
      if (updateRequests.length > 0) {
        await withRetry(() => sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: automationCommanderSheetId, requestBody: { valueInputOption: "RAW", data: updateRequests },
        }));
      }
    };

    const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
    if (sb) {
      const distinctMonths = Array.from(new Set(updates.map(u => u.monthKey).filter(Boolean)));
      const distinctClients = Array.from(new Set(updates.map(u => u.clientName).filter(Boolean)));
      if (!(await isEomSupabaseSeededV2_(sb))) {
        await getEomSupabaseState_(sheets, automationCommanderSheetId, distinctMonths, { bypassCache: true });
      }

      const existingRows = [];
      for (let i = 0; i < distinctClients.length; i += 200) {
        const clientChunk = distinctClients.slice(i, i + 200);
        for (let from = 0; ; from += 1000) {
          const { data: pageRows, error: fetchErr } = await sb
            .from("eom_cycles_and_tasks")
            .select("work_month_key, client_name, tasks_payload")
            .eq("record_type", "client_tasks")
            .in("work_month_key", distinctMonths)
            .in("client_name", clientChunk)
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (fetchErr) throw new Error(fetchErr.message);
          if (!Array.isArray(pageRows) || pageRows.length === 0) break;
          existingRows.push(...pageRows);
          if (pageRows.length < 1000) break;
        }
      }

      const payloadMap = new Map();
      (existingRows || []).forEach((r) => {
        payloadMap.set(`${r.work_month_key}||${r.client_name}`, {
          ...(r.tasks_payload && typeof r.tasks_payload === "object" ? r.tasks_payload : {}),
          statuses: { ...((r.tasks_payload?.statuses && typeof r.tasks_payload.statuses === "object") ? r.tasks_payload.statuses : {}) },
        });
      });

      for (const u of updates) {
        const key = `${u.monthKey}||${u.clientName}`;
        if (!payloadMap.has(key)) payloadMap.set(key, { statuses: {} });
        const payload = payloadMap.get(key);
        const completedAt = u.status === "done" ? nowIso : "";
        payload.statuses[u.taskId] = {
          ...(payload.statuses[u.taskId] || {}),
          status: u.status,
          completedAt,
        };
      }

      const upsertRows = [];
      for (const [key, payload] of payloadMap.entries()) {
        const sepIdx = key.indexOf("||");
        const mk = key.slice(0, sepIdx);
        const cn = key.slice(sepIdx + 2);
        upsertRows.push({
          work_month_key: mk,
          client_name: cn,
          record_type: "client_tasks",
          tasks_payload: payload,
          updated_by: sessionUser?.email || "System",
        });
      }

      if (upsertRows.length > 0) {
        const { error: upsertErr } = await sb
          .from("eom_cycles_and_tasks")
          .upsert(upsertRows, { onConflict: "work_month_key,client_name,record_type" });
        if (upsertErr) throw new Error(upsertErr.message);
      }
      invalidateEomMemoryCache_();
      scheduleSheetMirrorBg_(mirrorSheetsBatch);
      return res.status(200).json({ success: true });
    }

    await mirrorSheetsBatch();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomUpdateTaskNotelet(req, res, sheets) {
  const { automationCommanderSheetId, clientName: uClientName, taskId: uTaskId, monthKey: uMonthKey, notelet } = req.body;
  if (!automationCommanderSheetId || !uClientName || !uTaskId || !uMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    const mirrorSheets = async () => {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
      const rows = resp.data.values || [];
      const rowIdx = rows.findIndex(r => r[0] === uClientName && r[1] === uTaskId && r[2] === uMonthKey);

      if (rowIdx === -1) {
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:F", valueInputOption: "RAW",
          requestBody: { values: [[uClientName, uTaskId, uMonthKey, "pending", "", notelet || ""]] },
        }));
      } else {
        const sheetRow = rowIdx + 2;
        await withRetry(() => sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId, range: `EomMonthlyStatus!F${sheetRow}`,
          valueInputOption: "RAW", requestBody: { values: [[notelet || ""]] },
        }));
      }
    };

    const updatedSb = await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, uMonthKey, uClientName, (statuses) => {
      const existing = statuses[uTaskId] || { status: "pending", completedAt: "" };
      statuses[uTaskId] = {
        ...existing,
        notelet: notelet || "",
      };
      return statuses;
    }, sessionUser?.email || "System");

    if (updatedSb) {
      scheduleSheetMirrorBg_(mirrorSheets);
      return res.status(200).json({ success: true });
    }

    await mirrorSheets();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomReorderTasks(req, res, sheets) {
  const { automationCommanderSheetId, clientName: rClientName, orderedTaskIds } = req.body;
  if (!automationCommanderSheetId || !rClientName || !Array.isArray(orderedTaskIds) || orderedTaskIds.length === 0) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    const mirrorSheets = async () => {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" });
      const rows = resp.data.values || [];
      const rowIndexByTaskId = {};
      rows.forEach((r, i) => {
        if (r[0] && matchesClientName(r[1], rClientName)) {
          rowIndexByTaskId[r[0]] = i + 2;
        }
      });

      const writes = [];
      orderedTaskIds.forEach((taskId, index) => {
        const sheetRow = rowIndexByTaskId[taskId];
        if (!sheetRow) return;
        writes.push({ range: `EomClientTasks!H${sheetRow}`, values: [[(index + 1) * 10]] });
      });
      if (writes.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: automationCommanderSheetId, requestBody: { valueInputOption: "RAW", data: writes },
        });
      }
    };

    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [], { bypassCache: true });
    if (sbState) {
      const targetKey = Object.keys(sbState.definitionsByClient || {}).find((k) => matchesClientName(k, rClientName)) || rClientName;
      const orderById = {};
      orderedTaskIds.forEach((taskId, index) => {
        orderById[taskId] = (index + 1) * 10;
      });
      await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, targetKey, (list) => {
        return list.map((t) => (t.taskId in orderById ? { ...t, sortOrder: orderById[t.taskId] } : t));
      }, sessionUser?.email || "System");
      scheduleSheetMirrorBg_(mirrorSheets);
      return res.status(200).json({ success: true });
    }

    await mirrorSheets();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomReorderTemplates(req, res, sheets) {
  const { automationCommanderSheetId, orderedTemplateIds } = req.body;
  if (!automationCommanderSheetId || !Array.isArray(orderedTemplateIds) || orderedTemplateIds.length === 0) return res.status(400).json({ success: false, error: "Missing orderedTemplateIds" });
  const sessionUser = getSessionUser(req);
  try {
    const mirrorSheets = async () => {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" });
      const rows = resp.data.values || [];
      const rowIndexByTemplateId = {};
      rows.forEach((r, i) => { if (r[0]) rowIndexByTemplateId[r[0]] = i + 2; });

      const writes = [];
      orderedTemplateIds.forEach((templateId, index) => {
        const sheetRow = rowIndexByTemplateId[templateId];
        if (!sheetRow) return;
        writes.push({ range: `EomTemplates!H${sheetRow}`, values: [[(index + 1) * 10]] });
      });
      if (writes.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: automationCommanderSheetId, requestBody: { valueInputOption: "RAW", data: writes },
        });
      }
    };

    const orderById = {};
    orderedTemplateIds.forEach((id, idx) => { orderById[id] = (idx + 1) * 10; });
    const updatedSb = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      gp.templates = gp.templates.map((t) => (t.templateId in orderById ? { ...t, sortOrder: orderById[t.templateId] } : t));
      return gp;
    }, sessionUser?.email || "System");

    if (updatedSb) {
      scheduleSheetMirrorBg_(mirrorSheets);
      return res.status(200).json({ success: true });
    }

    await mirrorSheets();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomLoadBankAccounts(req, res, sheets) {
  const { automationCommanderSheetId: rawAcId } = req.body || {};
  const automationCommanderSheetId = rawAcId || getCanonicalAcSheetId();
  const sb = getSupabaseAdmin();
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  if (!automationCommanderSheetId && !supaControlPlane) {
    return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  }
  try {
    if (!supaControlPlane && sheets && automationCommanderSheetId) {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
    }

    const sessionUser = getSessionUser(req);
    const isSysAdmin = Boolean(req?.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
    let clients = [];

    if (supaControlPlane && sb) {
      let { data: dbClients, error: dbClErr } = await sb
        .from("clients")
        .select("client_name, status, metadata, client_sheet_id, client_sheet_url, client_mode, phase9_calc_mode")
        .order("client_name", { ascending: true });
      if (dbClErr && /phase9_calc_mode/i.test(String(dbClErr.message || ""))) {
        ({ data: dbClients } = await sb
          .from("clients")
          .select("client_name, status, metadata, client_sheet_id, client_sheet_url, client_mode")
          .order("client_name", { ascending: true }));
      }
      clients = (dbClients || [])
        .filter((c) => {
          const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
          return c.client_name && st !== "inactive" && st !== "archived" && st !== "suspended" && (c.client_sheet_id || c.client_sheet_url || c.client_mode === "supabase");
        })
        .map((c) => ({
          clientName: String(c.client_name).trim(),
          clientSheetUrl: c.client_sheet_url || c.client_sheet_id || "",
          clientMode: String(c.client_mode || "sheet").trim().toLowerCase(),
          isPureRelational: String(c.phase9_calc_mode || c.metadata?.phase9_calc_mode || "").trim().toLowerCase() === "pure_relational",
        }))
        .filter((c) => isSysAdmin || isUserAuthorizedForClient(sessionUser, c.clientName));
    }

    if (clients.length === 0 && sheets && automationCommanderSheetId) {
      const clientResp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "AutoUpdates!A2:N500" });
      clients = (clientResp.data.values || [])
        .map(r => ({ clientName: String(r[0] || "").trim(), clientSheetUrl: r[11], clientMode: "sheet", isPureRelational: false }))
        .filter(c => c.clientName && c.clientSheetUrl)
        .filter(c => c.clientName.toLowerCase() !== "client" && c.clientName.toLowerCase() !== "client name")
        .filter(c => isSysAdmin || isUserAuthorizedForClient(sessionUser, c.clientName));
    }

    const loadedAt = new Date().toISOString();
    const newRows = [];
    const newMap = {};
    const failedClients = [];

    const supaBankNamesByClient = new Map();
    const supaKiByClient = new Map();
    const supaNames = clients.filter((c) => c.clientMode === "supabase").map((c) => c.clientName);
    if (supaNames.length > 0 && sb) {
      try {
        const { data: tkiRows } = await sb
          .from("tenant_key_info")
          .select("client_name, tracked_bank_accounts, bank_account_details")
          .in("client_name", supaNames);
        for (const row of tkiRows || []) {
          if (!row?.client_name) continue;
          const names = Array.isArray(row.tracked_bank_accounts) && row.tracked_bank_accounts.length > 0
            ? row.tracked_bank_accounts.map((n) => String(n || "").trim()).filter(Boolean)
            : Array.isArray(row.bank_account_details)
              ? row.bank_account_details.map((b) => String(b?.name || "").trim()).filter(Boolean)
              : [];
          supaBankNamesByClient.set(row.client_name, names);
        }
        const missingTkiNames = supaNames.filter((n) => !supaBankNamesByClient.has(n));
        if (missingTkiNames.length > 0) {
          const { data: finCfgRows } = await sb
            .from("pulse_financial_configs")
            .select("client_name, client_key_info_grid")
            .in("client_name", missingTkiNames);
          for (const cfg of finCfgRows || []) {
            if (cfg.client_name && Array.isArray(cfg.client_key_info_grid) && cfg.client_key_info_grid.length > 0) {
              supaKiByClient.set(cfg.client_name, cfg.client_key_info_grid);
            }
          }
          const missingSupaNames = missingTkiNames.filter((n) => !supaKiByClient.has(n));
          if (missingSupaNames.length > 0) {
            const { data: kiGrids } = await sb
              .from("master_sheet_grids")
              .select("client_name, values_grid")
              .eq("sheet_role", "client")
              .eq("tab_name", "KeyInfo")
              .in("client_name", missingSupaNames);
            for (const row of (kiGrids || [])) {
              if (row.client_name && Array.isArray(row.values_grid)) {
                supaKiByClient.set(row.client_name, row.values_grid);
              }
            }
          }
        }
      } catch (kiErr) {
        console.warn("handleEomLoadBankAccounts batch Supabase read warning:", kiErr.message);
      }
    }

    const processClient = async (c) => {
      try {
        let accountNames = [];
        if (supaBankNamesByClient.has(c.clientName)) {
          accountNames = supaBankNamesByClient.get(c.clientName) || [];
        } else {
          const cachedGrid = supaKiByClient.get(c.clientName);
          if (Array.isArray(cachedGrid)) {
            accountNames = cachedGrid
              .slice(11, 21)
              .map(r => String(r?.[7] || "").trim())
              .filter(Boolean);
          }
          if (accountNames.length === 0 && !c.isPureRelational && sheets && c.clientSheetUrl) {
            const clientSheetId = extractSheetIdFromUrl(c.clientSheetUrl) || String(c.clientSheetUrl).trim();
            const resp = await sheets.spreadsheets.values.get({ spreadsheetId: clientSheetId, range: "KeyInfo!H12:H21" });
            accountNames = (resp.data.values || []).map(r => String(r[0] || "").trim()).filter(Boolean);
          }
        }
        newMap[c.clientName] = accountNames;
        accountNames.forEach(name => newRows.push([c.clientName, name, loadedAt]));
      } catch (clientErr) {
        failedClients.push(c.clientName);
      }
    };

    const CHUNK = 8;
    for (let i = 0; i < clients.length; i += CHUNK) {
      await Promise.all(clients.slice(i, i + CHUNK).map(processClient));
    }

    const mirrorSheets = async () => {
      if (supaControlPlane || !sheets || !automationCommanderSheetId) return;
      const existingResp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomBankAccounts!A2:C50000" });
      const existingRows = existingResp.data.values || [];
      const existingRowCount = existingRows.length;

      const processedNames = new Set(clients.map(c => c.clientName.toLowerCase()));
      const retainedRows = existingRows.filter(r => r[0] && !processedNames.has(String(r[0]).trim().toLowerCase()));
      const combinedRows = [...retainedRows, ...newRows];

      if (existingRowCount > 0) {
        await sheets.spreadsheets.values.clear({
          spreadsheetId: automationCommanderSheetId, range: `EomBankAccounts!A2:C${existingRowCount + 1}`,
        });
      }
      if (combinedRows.length > 0) {
        const acctCols = Math.max(3, ...combinedRows.map((r) => (Array.isArray(r) ? r.length : 1)));
        await sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId,
          range: `EomBankAccounts!A2:${colIndexToLetter(acctCols)}${1 + combinedRows.length}`,
          valueInputOption: "RAW",
          requestBody: { values: combinedRows },
        });
      }
    };

    const updatedSb = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const processedLower = new Set(clients.map((c) => c.clientName.toLowerCase()));
      const nextBankAccounts = {};
      Object.entries(gp.bankAccountsByClient || {}).forEach(([k, v]) => {
        if (!processedLower.has(k.toLowerCase())) nextBankAccounts[k] = v;
      });
      Object.entries(newMap).forEach(([k, v]) => {
        if (v.length > 0) nextBankAccounts[k] = v;
      });
      gp.bankAccountsByClient = nextBankAccounts;
      gp.bankAccountsLoadedAt = loadedAt;
      return gp;
    }, sessionUser?.email || "System");

    if (!supaControlPlane) {
      if (updatedSb) {
        scheduleBg_(mirrorSheets());
      } else {
        await mirrorSheets();
      }
    }

    return res.status(200).json({ success: true, clientsProcessed: clients.length, accountsLoaded: newRows.length, failedClients });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetBankAccounts(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const sessionUser = getSessionUser(req);
  const canSeeClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    if (sbState) {
      const accountsByClient = {};
      Object.entries(sbState.globalPayload.bankAccountsByClient || {}).forEach(([cName, accts]) => {
        if (canSeeClient(cName) && Array.isArray(accts) && accts.length > 0) {
          accountsByClient[cName] = accts;
        }
      });
      return res.status(200).json({
        success: true,
        accountsByClient,
        loadedAt: sbState.globalPayload.bankAccountsLoadedAt || "",
      });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomBankAccounts!A2:C50000" }));
    const rows = (resp.data.values || [])
      .filter(r => r[0] && r[1])
      .filter(r => canSeeClient(r[0]));
    const accountsByClient = {};
    let loadedAt = "";
    rows.forEach(r => {
      if (!accountsByClient[r[0]]) accountsByClient[r[0]] = [];
      accountsByClient[r[0]].push(r[1]);
      if (r[2]) loadedAt = r[2];
    });
    return res.status(200).json({ success: true, accountsByClient, loadedAt });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetCashBalanceProgress(req, res, sheets) {
  const { automationCommanderSheetId, monthKey: progressTargetMonthKey } = req.body;
  if (!automationCommanderSheetId || !progressTargetMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const progressWorkMonthKey = eomTargetMonthToWorkMonth_(progressTargetMonthKey);
  const sessionUser = getSessionUser(req);
  const canSeeClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [progressWorkMonthKey]);
    if (sbState) {
      const cashTemplateIds = new Set(
        (sbState.globalPayload.templates || [])
          .filter((t) => t.templateId && t.linkedFunction === "cash_balance")
          .map((t) => t.templateId)
      );
      const cashTaskIdByClient = {};
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, cTasks]) => {
        if (!canSeeClient(cName)) return;
        (cTasks || []).forEach((t) => {
          if (t.taskId && cashTemplateIds.has(t.templateId) && t.active !== false) {
            cashTaskIdByClient[cName] = t.taskId;
          }
        });
      });
      const monthMap = sbState.statusesByMonth?.[progressWorkMonthKey] || {};
      const completedClients = Object.keys(cashTaskIdByClient).filter((clientName) => {
        const taskId = cashTaskIdByClient[clientName];
        return monthMap[clientName]?.[taskId]?.status === "done";
      });
      return res.status(200).json({ success: true, completedClients, hasLinkedTemplate: cashTemplateIds.size > 0 });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const [templatesR, clientTasksR, statusR] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:F1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:E200000" })),
    ]);
    const cashTemplateIds = new Set((templatesR.data.values || []).filter(r => r[0] && r[3] === "cash_balance").map(r => r[0]));
    const cashTaskIdByClient = {};
    (clientTasksR.data.values || []).forEach(r => {
      if (r[0] && cashTemplateIds.has(r[2]) && (r[5] !== "FALSE" && r[5] !== false)) {
        if (canSeeClient(r[1])) {
          cashTaskIdByClient[r[1]] = r[0];
        }
      }
    });
    const statusRows = statusR.data.values || [];
    const completedClients = Object.keys(cashTaskIdByClient).filter(clientName => {
      const taskId = cashTaskIdByClient[clientName];
      return statusRows.some(r => r[0] === clientName && r[1] === taskId && r[2] === progressWorkMonthKey && r[3] === "done");
    });
    return res.status(200).json({ success: true, completedClients, hasLinkedTemplate: cashTemplateIds.size > 0 });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveCashBalance(req, res, sheets) {
  const { automationCommanderSheetId, clientSheetId: cashClientSheetId, clientName: cashClientName, monthKey: cashTargetMonthKey, amounts, bankBreakdown } = req.body;
  if (!automationCommanderSheetId || !cashClientSheetId || !cashClientName || !cashTargetMonthKey || !Array.isArray(amounts) || amounts.length === 0) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const sessionUser = getSessionUser(req);
  if (sessionUser) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, cashClientSheetId, cashClientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Forbidden: Not authorized for this client." });
    }
  }
  const numericAmounts = amounts.map(a => parseFloat(a)).filter(a => !isNaN(a) && a !== 0);
  const cleanBreakdown = Array.isArray(bankBreakdown) ? sanitizeBreakdownAccounts(bankBreakdown) : [];
  if (numericAmounts.length === 0 && cleanBreakdown.length === 0) {
    return res.status(400).json({ success: false, error: "No valid, non-zero amounts provided" });
  }
  try {
    const monthLabel = eomKeyToMonthStr_(cashTargetMonthKey);
    const cashCtx = await resolveSupabaseSheetContext({
      clientName: cashClientName,
      spreadsheetId: cashClientSheetId,
    }).catch(() => null);
    const useDirectCash = isDirectRelationalWriteEnabled(cashCtx, "inputs");
    const isPureRelCash = Boolean(
      cashCtx?.clientId &&
      (cashCtx.phase9CalcMode === "pure_relational" || cashCtx.gridStorageRetired)
    );

    let headers = [];
    let colAValues = [];
    if (useDirectCash) {
      const cashBp = await getLiveClientTabGrid_(cashCtx, "Cash").catch(() => null);
      const grid = cashBp?.data?.values_grid;
      if (Array.isArray(grid) && grid.length > 0) {
        headers = grid[0] || [];
        colAValues = grid.map((r) => [r?.[0]]);
      }
      const hasAllHeaderMonths =
        headers.length >= 37 &&
        headers.slice(1, 37).every((h) => String(h ?? "").trim() !== "");
      const actualRowIdx = colAValues.findIndex(
        (r) => String(r?.[0] || "").trim().toLowerCase() === "actual closing balance"
      );
      if ((!hasAllHeaderMonths || actualRowIdx === -1) && isPureRelCash) {
        const tki = await loadTenantKeyInfo(cashCtx.clientId).catch(() => null);
        if (!hasAllHeaderMonths) {
          const canonicalHeaders = buildCanonicalCashFyHeaderRow_(tki);
          if (canonicalHeaders.length > 0) {
            const mergedHeaders = Array.isArray(headers) ? [...headers] : [];
            while (mergedHeaders.length < canonicalHeaders.length) mergedHeaders.push("");
            for (let c = 1; c <= 36; c++) {
              if (String(mergedHeaders[c] ?? "").trim() === "" && canonicalHeaders[c]) {
                mergedHeaders[c] = canonicalHeaders[c];
              }
            }
            headers = mergedHeaders;
          }
        }
        if (actualRowIdx === -1) {
          while (colAValues.length < 40) colAValues.push([""]);
          colAValues[35] = ["Actual closing balance"];
        }
      }
    }
    if ((!headers.length || !colAValues.length) && !isPureRelCash) {
      const sheetsApi = sheets || (await getSheetsClient());
      const [headerResp, colAResp] = await Promise.all([
        sheetsApi.spreadsheets.values.get({ spreadsheetId: cashClientSheetId, range: "Cash!1:1" }),
        sheetsApi.spreadsheets.values.get({ spreadsheetId: cashClientSheetId, range: "Cash!A1:A200" }),
      ]);
      headers = headerResp.data.values?.[0] || [];
      colAValues = colAResp.data.values || [];
    }

    let targetColIdx0 = -1;
    for (let i = 0; i < headers.length; i++) {
      if (headers[i] && isDateMatchJs_(headers[i], monthLabel)) { targetColIdx0 = i; break; }
    }
    if (targetColIdx0 === -1) return res.status(400).json({ success: false, error: `Could not find period ${monthLabel} in Cashflow.` });
    const targetRowIdx = colAValues.findIndex(r => String(r[0] || "").trim().toLowerCase() === "actual closing balance");
    if (targetRowIdx === -1) return res.status(400).json({ success: false, error: `Could not find the "Actual closing balance" line in Cashflow.` });
    const targetColLetter = columnIndexToLetter_(targetColIdx0 + 1);
    const targetRow = targetRowIdx + 1;

    let formula = "";
    if (cleanBreakdown.length > 0) {
      formula = buildRow36FormulaFromAccounts(cleanBreakdown);
    } else {
      formula = "=" + numericAmounts.map((n, idx) => (idx === 0 ? String(n) : (n < 0 ? `-${Math.abs(n)}` : `+${n}`))).join("").replace(/^\+/, "");
    }

    let directRes = { handled: false };
    if (useDirectCash) {
      directRes = await saveCashBatchDirect({
        clientName: cashClientName,
        clientSheetId: cashClientSheetId,
        updates: [{
          sheetRow: targetRow,
          colIdx: targetColIdx0,
          colLetter: targetColLetter,
          value: formula,
        }],
        isAdmin: true,
        preserveBankBreakdown: true,
      });
    }

    if (!directRes?.handled) {
      const sheetsApi = sheets || (await getSheetsClient());
      await sheetsApi.spreadsheets.values.update({
        spreadsheetId: cashClientSheetId, range: `Cash!${targetColLetter}${targetRow}`,
        valueInputOption: "USER_ENTERED", requestBody: { values: [[formula]] },
      });
    }

    if (cleanBreakdown.length > 0 && /^\d{4}-\d{2}$/.test(String(cashTargetMonthKey || "").trim())) {
      const total = Math.round(cleanBreakdown.reduce((s, a) => s + a.amount, 0) * 100) / 100;
      await saveClientCashBankBreakdownMonth({
        clientName: cashClientName,
        monthKey: String(cashTargetMonthKey).trim(),
        accounts: cleanBreakdown,
        total,
        source: "eom_cash_balance",
        basis: "manual",
        updatedBy: sessionUser?.email || "System",
      }).catch((err) => console.warn("Failed to persist EoM bank breakdown:", err.message));
    }

    if (!directRes?.handled) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, cashCtx?.clientName || cashClientName).catch(() => { });
    }
    await invalidatePmaClientCache(
      cashClientSheetId,
      cashCtx?.masterSheetId || req.body?.masterSheetId || null,
      ["cash", "views", "dashboard"]
    ).catch(() => { });

    const cashWorkMonthKey = eomTargetMonthToWorkMonth_(cashTargetMonthKey);
    const completedTaskId = await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, cashClientName, "cash_balance", cashWorkMonthKey);

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: cashClientName,
      category: "EOM",
      action: "Cash Balance Saved",
      summary: `Saved cash balance formula ${formula} on Cash!${targetColLetter}${targetRow} for ${cashClientName}`,
      details: { clientName: cashClientName, formula, targetCol: targetColLetter, targetRow }
    }).catch(e => console.error("PMA log failed:", e));

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      ...(isAdmin ? { formula, targetCol: targetColLetter, targetRow } : {}),
      completedTaskId: typeof completedTaskId === "string" ? completedTaskId : null
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomCreateDashboardBackup(req, res, sheets) {
  const { clientSheetId, clientName: backupClientName, workMonthKey: backupWorkMonthKey } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!automationCommanderSheetId || !clientSheetId || !backupClientName || !backupWorkMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  if (sessionUser) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, clientSheetId, backupClientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client." });
    }
  }
  try {
    const routing = await resolveClientRoutingRow_(sheets, automationCommanderSheetId, backupClientName);
    const backupSheetId = routing?.backupSheetId || "";
    const clientCtx = await resolveSupabaseSheetContext({ spreadsheetId: clientSheetId, clientName: backupClientName }).catch(() => null);
    const isVirtualClient = Boolean(
      clientCtx?.clientMode === "supabase" ||
      clientCtx?.phase9CalcMode === "pure_relational" ||
      clientCtx?.gridStorageRetired
    );

    if (!backupSheetId || clientCtx?.phase9CalcMode === "pure_relational" || clientCtx?.gridStorageRetired) {
      if (!isVirtualClient) {
        return res.status(400).json({ success: false, error: "No backup destination is configured for this client." });
      }
      const { createClientSnapshot } = await import("./supabaseBackupService.js");
      const snap = await createClientSnapshot({
        clientName: clientCtx?.clientName || backupClientName,
        triggerType: "manual",
        label: `EOM backup (${backupWorkMonthKey})`,
        createdBy: sessionUser?.email || "EOM",
      });
      await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, backupClientName, "create_backup", backupWorkMonthKey);
      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: backupClientName,
        category: "EOM",
        action: "Dashboard Backup Created",
        summary: `Created cloud workspace backup snapshot for ${backupClientName}`,
        details: { clientName: backupClientName, cloudSnapshot: true, snapshotId: snap?.id || null }
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, cloudSnapshot: true, snapshotId: snap?.id || null });
    }

    const sheetsApi = sheets || (await getSheetsClient());
    const now = new Date();
    const yy = String(now.getFullYear()).slice(2);
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const tabName = `${yy}${mm}${dd}`;

    const backupMeta = await withRetry(() => sheetsApi.spreadsheets.get({ spreadsheetId: backupSheetId, fields: "sheets.properties" }));
    const existingSheet = backupMeta.data.sheets.find(s => s.properties.title === tabName);
    if (existingSheet) {
      await withRetry(() => sheetsApi.spreadsheets.batchUpdate({
        spreadsheetId: backupSheetId,
        requestBody: { requests: [{ deleteSheet: { sheetId: existingSheet.properties.sheetId } }] }
      }));
    }

    if (isVirtualClient) {
      await withRetry(() => sheetsApi.spreadsheets.batchUpdate({
        spreadsheetId: backupSheetId,
        requestBody: {
          requests: [{ addSheet: { properties: { title: tabName, index: 0 } } }]
        }
      }));
    } else {
      const sourceMeta = await withRetry(() => sheetsApi.spreadsheets.get({ spreadsheetId: clientSheetId, fields: "sheets.properties" }));
      const sourceSheet = sourceMeta.data.sheets.find(s => s.properties.title === "Dashboard");
      if (!sourceSheet) return res.status(400).json({ success: false, error: "Client dashboard configuration not found." });
      const sourceSheetId = sourceSheet.properties.sheetId;

      const copyResp = await withRetry(() => sheetsApi.spreadsheets.sheets.copyTo({
        spreadsheetId: clientSheetId, sheetId: sourceSheetId, requestBody: { destinationSpreadsheetId: backupSheetId }
      }));
      const newSheetId = copyResp.data.sheetId;

      await withRetry(() => sheetsApi.spreadsheets.batchUpdate({
        spreadsheetId: backupSheetId,
        requestBody: {
          requests: [{ updateSheetProperties: { properties: { sheetId: newSheetId, title: tabName, index: 0 }, fields: "title,index" } }]
        }
      }));
    }

    let sourceData = [];
    if (clientCtx?.phase9CalcMode === "pure_relational") {
      const { loadRelationalFinancialGrids } = await import("./relationalFinancialViewHelper.js");
      const relFin = await loadRelationalFinancialGrids(clientCtx, ["Dashboard"], { includeFormulas: false });
      sourceData = relFin?.tabs?.Dashboard?.values_grid || [];
    } else {
      const sourceDataResp = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: clientSheetId, range: "Dashboard!A1:ZZ", valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "SERIAL_NUMBER"
      }));
      sourceData = sourceDataResp.data.values || [];
    }

    if (sourceData.length > 0) {
      if (!isVirtualClient) {
        await withRetry(() => sheets.spreadsheets.values.clear({ spreadsheetId: backupSheetId, range: `'${tabName}'!A1:ZZ` }));
      }
      const bkpCols = Math.max(1, ...sourceData.map((r) => (Array.isArray(r) ? r.length : 1)));
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: backupSheetId, range: `'${tabName}'!A1:${colIndexToLetter(bkpCols)}${sourceData.length}`, valueInputOption: "RAW", requestBody: { values: sourceData }
      }));
    }

    await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, backupClientName, "create_backup", backupWorkMonthKey);

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: backupClientName,
      category: "EOM",
      action: "Dashboard Backup Created",
      summary: `Created dashboard backup sheet '${tabName}' for ${backupClientName}`,
      details: { clientName: backupClientName, tabName }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, tabName });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomMarkMonthActual(req, res, sheets) {
  const { automationCommanderSheetId, clientSheetId: perfClientSheetId, clientName: perfClientName, workMonthKey: perfWorkMonthKey } = req.body;
  if (!automationCommanderSheetId || !perfClientSheetId || !perfClientName || !perfWorkMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  if (sessionUser) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, perfClientSheetId, perfClientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Forbidden: Not authorized for this client." });
    }
  }
  try {
    const targetMonthKey = eomWorkMonthToTargetMonth_(perfWorkMonthKey);
    const monthLabel = eomKeyToMonthStr_(targetMonthKey);
    const perfCtx = await resolveSupabaseSheetContext({
      clientName: perfClientName,
      spreadsheetId: perfClientSheetId,
    }).catch(() => null);
    const useDirectPerf = isDirectRelationalWriteEnabled(perfCtx, "inputs");
    const isPureRelPerf = Boolean(
      perfCtx?.clientId &&
      (perfCtx.phase9CalcMode === "pure_relational" || perfCtx.gridStorageRetired)
    );

    let headers = [];
    if (useDirectPerf) {
      const perfBp = await getLiveClientTabGrid_(perfCtx, "Performance").catch(() => null);
      if (Array.isArray(perfBp?.data?.values_grid?.[0]) && perfBp.data.values_grid[0].length > 0) {
        headers = perfBp.data.values_grid[0];
      }
      if (!hasAllFyHeaderMonths_(headers) && isPureRelPerf) {
        const tki = await loadTenantKeyInfo(perfCtx.clientId).catch(() => null);
        headers = mergeCanonicalFyHeaderRow_(headers, tki);
      }
    }
    if (!headers.length && !isPureRelPerf) {
      const sheetsApi = sheets || (await getSheetsClient());
      const headerResp = await sheetsApi.spreadsheets.values.get({ spreadsheetId: perfClientSheetId, range: "Performance!1:1" });
      headers = headerResp.data.values?.[0] || [];
    }

    let targetColIdx0 = -1;
    for (let i = 0; i < headers.length; i++) {
      if (headers[i] && isDateMatchJs_(headers[i], monthLabel)) { targetColIdx0 = i; break; }
    }
    if (targetColIdx0 === -1) return res.status(400).json({ success: false, error: `Could not find period ${monthLabel} in Performance.` });
    const targetColLetter = columnIndexToLetter_(targetColIdx0 + 1);

    const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
    const confirmFormulaOverride = Boolean(req.body?.confirmFormulaOverride);

    let directRes = { handled: false };
    if (useDirectPerf) {
      directRes = await updatePerformanceInputCellDirect({
        clientSheetId: perfClientSheetId,
        clientName: perfClientName,
        rowNum: 2,
        colIdx: targetColIdx0,
        value: "Actual",
        confirmFormulaOverride,
        isSysAdmin,
      });
    }
    if (directRes?.requiresFormulaOverride) {
      return res.status(directRes.statusCode || 409).json(directRes);
    }
    if (!directRes?.handled) {
      const sheetsApi = sheets || (await getSheetsClient());
      await sheetsApi.spreadsheets.values.update({
        spreadsheetId: perfClientSheetId, range: `Performance!${targetColLetter}2`,
        valueInputOption: "USER_ENTERED", requestBody: { values: [["Actual"]] },
      });
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheetsApi, perfCtx?.clientName || perfClientName).catch(() => { });
    }

    await invalidatePmaClientCache(perfClientSheetId, perfCtx?.masterSheetId || null, ["views", "dashboard", "jobs"]).catch(() => { });

    await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, perfClientName, "mark_actual", perfWorkMonthKey);

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: perfClientName,
      category: "EOM",
      action: "Month Marked Actual",
      summary: `Marked month ${monthLabel} as Actual on Performance tab for ${perfClientName}`,
      details: { clientName: perfClientName, month: monthLabel, col: targetColLetter }
    }).catch(e => console.error("PMA log failed:", e));

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      monthLabel,
      ...(isAdmin ? { targetCol: targetColLetter } : {}),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export function findNbToFindColIndex_(headers, monthKey) {
  if (!Array.isArray(headers) || !monthKey) return -1;
  const [targetYear, targetMonth] = monthKey.split("-").map(Number);
  const monthLabel = eomKeyToMonthStr_(monthKey);

  for (let i = 0; i < headers.length; i++) {
    const h = headers[i];
    if (!h) continue;
    if (isDateMatchJs_(h, monthLabel)) return i;

    const str = String(h).trim();
    const dMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
    if (dMatch) {
      let m = parseInt(dMatch[2], 10);
      let y = parseInt(dMatch[3], 10);
      if (y < 100) y += 2000;
      if (y === targetYear && m === targetMonth) return i;
    }

    const num = Number(h);
    if (!isNaN(num) && num > 30000 && num < 60000) {
      const d = new Date(Math.round((num - 25569) * 86400 * 1000));
      if (d.getUTCFullYear() === targetYear && (d.getUTCMonth() + 1) === targetMonth) {
        return i;
      }
    }
  }
  return -1;
}

export async function handleEomMarkNbExclude(req, res, sheets) {
  const { automationCommanderSheetId, clientSheetId, clientName, workMonthKey, mode } = req.body;
  if (!automationCommanderSheetId || !clientSheetId || !clientName || !workMonthKey) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const sessionUser = getSessionUser(req);
  if (sessionUser) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, clientSheetId, clientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Forbidden: Not authorized for this client." });
    }
  }
  try {
    const targetMonthKey = eomWorkMonthToTargetMonth_(workMonthKey);
    const targetMonthLabel = eomKeyToMonthStr_(targetMonthKey);
    const currentMonthKey = workMonthKey;
    const currentMonthLabel = eomKeyToMonthStr_(currentMonthKey);

    const nbCtx = await resolveSupabaseSheetContext({
      clientName,
      spreadsheetId: clientSheetId,
    }).catch(() => null);
    const useDirectNb = isDirectRelationalWriteEnabled(nbCtx, "inputs");
    const isPureRelNb = Boolean(
      nbCtx?.clientId &&
      (nbCtx.phase9CalcMode === "pure_relational" || nbCtx.gridStorageRetired)
    );

    let headers = [];
    if (useDirectNb) {
      const nbBp = await getLiveClientTabGrid_(nbCtx, "NBtoFind").catch(() => null);
      if (Array.isArray(nbBp?.data?.values_grid?.[0]) && nbBp.data.values_grid[0].length > 0) {
        headers = nbBp.data.values_grid[0];
      }
      if (!hasAllFyHeaderMonths_(headers) && isPureRelNb) {
        const tki = await loadTenantKeyInfo(nbCtx.clientId).catch(() => null);
        headers = mergeCanonicalFyHeaderRow_(headers, tki);
      }
    }
    if (!headers.length && !isPureRelNb) {
      const sheetsApi = sheets || (await getSheetsClient());
      const headerResp = await sheetsApi.spreadsheets.values.get({
        spreadsheetId: clientSheetId,
        range: "NBtoFind!1:1",
        valueRenderOption: "FORMATTED_VALUE"
      });
      headers = headerResp.data.values?.[0] || [];
    }
    if (!headers.length) {
      return res.status(400).json({ success: false, error: "Could not read new business target headers." });
    }

    const targetColIdx0 = findNbToFindColIndex_(headers, targetMonthKey);
    if (targetColIdx0 === -1) {
      return res.status(400).json({
        success: false,
        error: `Could not find a column for target month (${targetMonthLabel}).`
      });
    }

    const updates = [];
    const targetMonthlyKeyOrLetter = /^\d{4}-\d{2}$/.test(String(targetMonthKey || "").trim())
      ? String(targetMonthKey).trim()
      : columnIndexToLetter_(targetColIdx0 + 1);
    const targetColLetter = columnIndexToLetter_(targetColIdx0 + 1);
    const directMonthlyValues = { [targetMonthlyKeyOrLetter]: "No" };
    const directMonthlyLetters = { [targetColLetter]: "No" };
    const markedMonths = [];
    updates.push({
      range: `NBtoFind!${targetColLetter}25`,
      values: [["No"]]
    });
    markedMonths.push(targetMonthLabel);

    const shouldMarkBoth = mode === "both" || mode === "both_months";
    if (shouldMarkBoth) {
      const currentColIdx0 = findNbToFindColIndex_(headers, currentMonthKey);
      if (currentColIdx0 === -1) {
        return res.status(400).json({
          success: false,
          error: `Could not find a column for current month (${currentMonthLabel}).`
        });
      }
      const currentColLetter = columnIndexToLetter_(currentColIdx0 + 1);
      const currentMonthlyKeyOrLetter = /^\d{4}-\d{2}$/.test(String(currentMonthKey || "").trim())
        ? String(currentMonthKey).trim()
        : currentColLetter;
      updates.push({
        range: `NBtoFind!${currentColLetter}25`,
        values: [["No"]]
      });
      directMonthlyValues[currentMonthlyKeyOrLetter] = "No";
      directMonthlyLetters[currentColLetter] = "No";
      markedMonths.push(currentMonthLabel);
    }

    let directRes = { handled: false };
    if (useDirectNb) {
      directRes = await saveNBToFindMonthlyValuesDirect({
        clientName,
        clientSheetId,
        sheetRow: 25,
        monthlyValues: directMonthlyValues,
      });
      if (directRes?.handled && Number(directRes.updated || 0) === 0) {
        directRes = await saveNBToFindMonthlyValuesDirect({
          clientName,
          clientSheetId,
          sheetRow: 25,
          monthlyValues: directMonthlyLetters,
        });
      }
    }
    if (!directRes?.handled) {
      const sheetsApi = sheets || (await getSheetsClient());
      await sheetsApi.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updates
        }
      });
      const flushName = clientName || (await resolveSupabaseSheetContext({ spreadsheetId: clientSheetId }).catch(() => null))?.clientName || "";
      if (flushName) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(sheetsApi, flushName).catch(() => { });
      }
    }

    // Invalidate NBtoFind cache so the UI reflects the change immediately
    const cleanNbClientId = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const cacheKey = `pma_nbtofind_${cleanNbClientId}`;
    try {
      memoryCache?.del?.(cacheKey);
      if (redisClient?.isOpen) await redisClient.del(cacheKey);
    } catch (e) {
      console.warn("NBtoFind cache invalidate error:", e?.message);
    }
    await invalidatePmaClientCache(cleanNbClientId, null, ["nbtofind", "views", "dashboard"]).catch(() => { });

    await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, clientName, "mark_nb_exclude", workMonthKey);

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName,
      category: "EOM",
      action: "Exclude NB to Find Marked",
      summary: `Marked NB to find as 'No' for ${markedMonths.join(" and ")} in row 25 on NBtoFind tab for ${clientName}`,
      details: { clientName, markedMonths, ranges: updates.map(u => u.range) }
    }).catch(e => console.error("PMA log failed:", e));

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      clientName,
      markedMonths,
      ...(isAdmin ? { ranges: updates.map(u => u.range) } : {}),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export const EOM_SEED_DATA = {
  "templates": [
    {
      "name": "Check and sort invoice discrepancies (InvComp)",
      "clients": {
        "Thrive": "Check and sort invoice discrepancies (InvComp)",
        "Eleven": "Check and sort invoice discrepancies (InvComp)",
        "Orinoco": "Check and sort invoice discrepancies (InvComp)",
        "Rascal": "Check and sort invoice discrepancies (InvComp)",
        "Base Three": "Check and sort invoice discrepancies (InvComp)",
        "Incredibble": "Check and sort any invoice discrepancies (InvComp)",
        "Get Better": "Check and sort any invoice discrepancies (InvComp)",
        "Starlight": "Check and sort any invoice discrepancies (InvComp)",
        "GeoBrand": "Check and sort any invoice discrepancies (InvComp)",
        "Seen": "Check and sort any invoice discrepancies (InvComp)"
      }
    },
    {
      "name": "Add actuals to salaries",
      "clients": {
        "Thrive": "Add actuals to salaries",
        "Eleven": "Add actuals to salaries",
        "Orinoco": "Add actuals to salaries",
        "Advance Online": "Add actuals to salaries",
        "Incredibble": "Add actuals to salaries",
        "ANRPR": "Add actuals to salaries",
        "Starlight": "Import salaries info AND check employee list is accurate",
        "GeoBrand": "Import salaries info AND check employee list is accurate",
        "Seen": "Import salaries info AND check employee list is accurate"
      }
    },
    {
      "name": "Use PLComp to add actual outgoings for current and prev month",
      "linkedFunction": "push_outgoings",
      "clients": {
        "Thrive": "Use PLComp to add actual outgoings for current and prev month",
        "Eleven": "Use PLComp to add actual outgoings for current and prev month",
        "Orinoco": "Use PLComp to add actual outgoings for current and prev month",
        "Advance Online": "Use PLComp to add actual outgoings for current and prev month",
        "Beyond the Blueprint": "Use PLComp to add actual outgoings for current and prev month",
        "Rascal": "Use PLComp to add actual outgoings for current and prev month",
        "ANRPR": "Use PLComp to add actual outgoings for current and prev month",
        "Hancock & Rowe": "Use PLComp to add actual outgoings for current and prev month",
        "Base Three": "Use PLComp to add actual outgoings for current and prev month",
        "Incredibble": "Use recon tab and PLComp to add actual outgoings for current and prev month",
        "Get Better": "Use recon tab and PLComp to add actual outgoings for current and prev month",
        "Starlight": "Use recon tab and PLComp to add actual outgoings for current and prev month",
        "GeoBrand": "Use recon tab and PLComp to add actual outgoings for current and prev month",
        "Seen": "Use recon tab and PLComp to add actual outgoings for current and prev month"
      }
    },
    {
      "name": "Send end of month data request email",
      "clients": {
        "Thrive": "Send end of month data request email (payslips, leave tracker, conf + pipe)",
        "Eleven": "Send end of month data request email (payslips, contr)",
        "Orinoco": "Send end of month data request email (payslips, contr, pipe)",
        "Advance Online": "Send end of month data request email (payslips)",
        "ANRPR": "Send end of month data request email (payslips)",
        "Hancock & Rowe": "Send end of month data request email"
      }
    },
    {
      "name": "Add bank account closing balance",
      "clients": {
        "Thrive": "Add bank account closing balance",
        "Eleven": "Add bank account closing balance",
        "Orinoco": "Add bank account closing balance",
        "Advance Online": "Add bank account closing balance",
        "Incredibble": "Add bank account closing balance",
        "ANRPR": "Add bank account closing balance",
        "Starlight": "Add bank account closing balance",
        "GeoBrand": "Add bank account closing balance",
        "Seen": "Add bank account closing balance"
      }
    },
    {
      "name": "Reconcile cashflow forecast against actual",
      "linkedFunction": "cashflow_recon",
      "clients": {
        "Thrive": "Reconcile cashflow forecast against actual (use bank recon sheet)",
        "Eleven": "Reconcile cashflow forecast against actual (use bank recon sheet)",
        "Orinoco": "Reconcile cashflow forecast against actual",
        "Advance Online": "Reconcile cashflow forecast against actual (use bank recon sheet)",
        "Incredibble": "Reconcile cashflow forecast against actual",
        "Rascal": "Reconcile cashflow forecast against actual",
        "Get Better": "Reconcile cashflow forecast against actual",
        "ANRPR": "Reconcile cashflow forecast against actual (use bank recon sheet)",
        "Starlight": "Reconcile cashflow forecast against actual",
        "GeoBrand": "Reconcile cashflow forecast against actual",
        "Seen": "Reconcile cashflow forecast against actual",
        "Hancock & Rowe": "Reconcile cashflow forecast against actual"
      }
    },
    {
      "name": "Change \"forecast\" to \"actual\" in Master Performance tab",
      "clients": {
        "Thrive": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Eleven": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Orinoco": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Advance Online": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Incredibble": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Beyond the Blueprint": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Get Better": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "ANRPR": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Starlight": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "GeoBrand": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Seen": "Change \"forecast\" to \"actual\" in Master Performance tab"
      }
    },
    {
      "name": "Mark month to NOT include new business to find",
      "linkedFunction": "mark_nb_exclude",
      "clients": {}
    },
    {
      "name": "Create backup of dashboard in static sheet",
      "clients": {
        "Thrive": "Create backup of dashboard in static sheet",
        "Eleven": "Create backup of dashboard in static sheet",
        "Orinoco": "Create backup of dashboard in static sheet",
        "Advance Online": "Create backup of dashboard in static sheet",
        "Beyond the Blueprint": "Create backup of dashboard in static sheet",
        "Rascal": "Create backup of dashboard in static sheet",
        "Get Better": "Create backup of dashboard in static sheet",
        "ANRPR": "Create backup of dashboard in static sheet",
        "Base Three": "Create backup of dashboard in static sheet"
      }
    },
    {
      "name": "Create and send monthly management report",
      "clients": {
        "Thrive": "Create and send monthly management report",
        "Eleven": "Create and send monthly management report",
        "Orinoco": "Create and send monthly management report",
        "Advance Online": "Create and send monthly management report",
        "ANRPR": "Create and send monthly management report"
      }
    },
    {
      "name": "Check tracker against Xero re corp tax",
      "clients": {
        "Eleven": "Check tracker against Xero re corp tax",
        "Orinoco": "Check tracker against Xero re corp tax",
        "Hancock & Rowe": "Check tracker against Xero re corp tax"
      }
    },
    {
      "name": "Send tax transfer amounts",
      "clients": {
        "Eleven": "Send tax transfer amounts",
        "Orinoco": "Send tax transfer amounts",
        "Hancock & Rowe": "Send tax transfer amounts"
      }
    },
    {
      "name": "Check and sort expense discrepancies (DirComp)",
      "clients": {
        "Incredibble": "Check and sort expense discrepancies (DirComp)",
        "Get Better": "Check and sort expense discrepancies (DirComp)",
        "GeoBrand": "Check and sort expense discrepancies (DirComp)",
        "Seen": "Check and sort expense discrepancies (DirComp)"
      }
    },
    {
      "name": "Check and sort confirmed and pipeline discrepancies (CRMComp)",
      "clients": {
        "Rascal": "Check and sort confirmed and pipeline discrepancies (CRMComp)",
        "Starlight": "Check and sort confirmed and pipeline discrepancies (CRMComp)",
        "GeoBrand": "Check and sort confirmed and pipeline discrepancies (CRMComp)",
        "Seen": "Check and sort confirmed and pipeline discrepancies (CRMComp)"
      }
    },
    {
      "name": "Check retainer jobs all have invoices",
      "clients": {
        "Get Better": "Check retainer jobs all have invoices (i.e. check they haven't finished without us being told)",
        "Starlight": "Check retainer jobs all have invoices (i.e. check they haven't finished without us being told)",
        "GeoBrand": "Check retainer jobs all have invoices (i.e. check they haven't finished without us being told)",
        "Seen": "Check retainer jobs all have invoices (i.e. check they haven't finished without us being told)"
      }
    },
    {
      "name": "Compare dashboard month to Xero month and make changes as required",
      "linkedFunction": "revenue_check",
      "clients": {
        "Get Better": "Compare dashboard month to Xero month and make changes as required (if revenue doesn't match, look for phasing differences. Also have the \"revenue comparison\" sheet available - download all revenue items from Xero, compile, then get Gemini to compare with revenue items from dashboard)",
        "Starlight": "Compare dashboard month to Xero month and make changes as required (if revenue doesn't match, look for phasing differences. Also have the \"revenue comparison\" sheet available - download all revenue items from Xero, compile, then get Gemini to compare with revenue items from dashboard)",
        "GeoBrand": "Compare dashboard month to Xero month and make changes as required (if revenue doesn't match, look for phasing differences. Also have the \"revenue comparison\" sheet available - download all revenue items from Xero, compile, then get Gemini to compare with revenue items from dashboard)",
        "Seen": "Compare dashboard month to Xero month and make changes as required (if revenue doesn't match, look for phasing differences. Also have the \"revenue comparison\" sheet available - download all revenue items from Xero, compile, then get Gemini to compare with revenue items from dashboard)"
      }
    }
  ],
  "customTasks": {
    "Thrive": [
      "Update NB to find figures (incl remove any from \"current month\")",
      "Add actuals to leave",
      "Send email requesting closing bank account balance",
      "Update utilisation numbers (WMJ: Reports - Billable Summary - Hours)",
      "Update project overservicing numbers (Resource Manager - Traffic Calendar - Task Date (make it \"Due\") - custom - enter previous month's dates - click Completed Tasks - click Search - Print ) ... copy into \"Thrive project analysis\" FIRST sheet",
      "Time breakdown (WMJ: Reports - Proj Fin Reports - Time Detail Data (no costs)) - might need to search for it!"
    ],
    "Eleven": [
      "Check pipeline is updated",
      "Update contractors based on actual bills and Ben's forecast",
      "Zero \"making up CoS\" row",
      "Add extra invoices for prev month once Ben replies",
      "Check and update third party pass-through costs",
      "Check N&O commissions against tracker (N&O x Eleven \u2013 Introduction & Referral Tracker)",
      "Update tax tracker tab",
      "Send dividend certificate"
    ],
    "Orinoco": [
      "Check confirmed job dates - do any need changing? (During monthly finance meeting)",
      "Check pipeline is updated (no need for this as Capsule link created)",
      "Update contractors based on actual bills and Bianca's forecast",
      "Zero \"making up CoS\" row",
      "Check and update third party pass-through costs"
    ],
    "Advance Online": [
      "Request closing bank account balances",
      "Update revenue based on figure from Quickbooks",
      "Manualy add contractor costs into Outgoings tab (EXCLUDING EMMERL)",
      "Manualy add total Emmerl costs into Outgoings tab (go into Emmerl in Quickbooks and get \"total expenses\" figure)",
      "Ensure loan costs are correctly captured in cashflow"
    ],
    "Incredibble": [
      "Send email requesting closing bank account balance",
      "Move expenses in Outgoings to correct months if required, and split out any Incredibble own marketing to separate 0% delivery row",
      "Calculate corp tax and VAT amounts to transfer and tell Helen",
      "Email Helen to say it's ready"
    ],
    "Beyond the Blueprint": [
      "Check and update confirmed tab",
      "Check and update pipeline tab",
      "Check and update partner invoices",
      "Add recharged expenses to Confirmed jobs and allocate 'of which recharged' on the relevant invoices (only include items actually recharged on an invoice)",
      "Update partner win fees in dashboard",
      "Send partners emails telling them the win fee amounts",
      "Create partner win fee accruals bills",
      "Update partner dashboard tab",
      "Tell Patrick and Gareth dashboard is updated",
      "Review transactions for VAT return"
    ],
    "Rascal": [
      "Complete Xero reconciliations (make list of invoices needed first)",
      "Check all cont. dir. costs updated and captured in conf & pipe for cash",
      "Create monthly management report",
      "Check balance sheet accounts (including wages payable, NICs, PAYE, stud. loan)",
      "Payroll prep",
      "Update BrightPay PAYE paid figure for prev month",
      "Download coding notices",
      "Payroll submission",
      "Payroll journal",
      "Ensure FPS submitted in BrightPay",
      "Pension contributions in Aviva portal",
      "Schedule salary payments"
    ],
    "Get Better": [
      "Import salaries info AND check employee list is accurate (Rippling - Reports - FY Salaries & Deductions (PAUL) - Change \"Date as of\" and \"Pay Run Name\" Filter Date - Download - IMPORT AS-IS (I FIXED THIS 18/8/26) ... OLD APPROACH WAS: CHANGE COLUMN HEADER NAMES TO REFLECT SHEET - DELETE EXTRANEOUS COLUMNS - SAVE AS JPEG AND IMPORT INTO AMD)",
      "Check and sort pipeline discrepancies (CRMComp)",
      "Check depreciation has been captured correctly - enter in Outgoings if not",
      "Send Patrick any queries and update dashboard accordingly",
      "Email Rich and Patrick to say it's ready"
    ],
    "ANRPR": [
      "Request closing bank account balances",
      "Check InvComp and DirComp",
      "Calculate corp tax and VAT amounts to transfer"
    ],
    "Starlight": [
      "Email Steve asking for payroll summary",
      "Send Steve any queries and update dashboard accordingly",
      "Email Steve to say Pulse is updated and ready"
    ],
    "GeoBrand": [
      "Email asking for payroll summary",
      "Send queries and update dashboard accordingly",
      "Email to say Pulse is updated and ready"
    ],
    "Seen": [
      "Email asking for payroll summary",
      "Send queries and update dashboard accordingly",
      "Calculate \"what salaries + divs should be\" figure",
      "Email to say Pulse is updated and ready, and provide salaries figure"
    ],
    "Hancock & Rowe": [
      "Use InvComp to make dashboard invoices match Xero",
      "Check confirmed income for prev month",
      "Update salaries",
      "Update contractors",
      "Update third party pass-through costs",
      "Create backup of dashboard in extension"
    ],
    "Astra": [
      "Check income for prev month - have we recognised income for all projects - particularly those working from prepayments?",
      "Review contractor costs for prev month - i.e. compare tracker to QB and flag any discrepancies",
      "Update outgoings based on QB and flag any issues with bookkeeping",
      "Overwrite dollar amounts with actuals on Rev and Cont tabs",
      "Finalise accounts in dashboard"
    ],
    "TaxWatch": [
      "Reconcile tracker against statements etc"
    ],
    "Meee": [
      "Approve bills in Xero"
    ],
    "Base Three": [
      "Check with Dania that pipeline is updated",
      "Update contractors based on QB numbers",
      "Update partner payments for previous month from QB + Dania",
      "Tell Dania dashboard is updated"
    ]
  }
};

export async function handleEomSeedFromChecklist(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    const supaActive = isSupabaseConfigured() && (await isSupabaseControlPlaneActive());
    if (!supaActive || shouldDualWriteLegacyControlPlaneSheets()) {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
    }

    const routedClients = await loadAllClientRoutingRows_(sheets, automationCommanderSheetId);
    const liveClients = routedClients
      .map(c => String(c.clientName || "").trim())
      .filter(Boolean)
      .filter(n => n.toLowerCase() !== "client" && n.toLowerCase() !== "client name");

    const matchShortName = (shortName) => {
      const norm = shortName.trim().toLowerCase();
      const matches = liveClients.filter(full => full.toLowerCase().startsWith(norm) || full.toLowerCase().includes(norm));
      return matches.length === 1 ? matches[0] : null;
    };

    const unmatched = new Set();
    const shortNamesUsed = new Set();
    EOM_SEED_DATA.templates.forEach(t => Object.keys(t.clients).forEach(c => shortNamesUsed.add(c)));
    Object.keys(EOM_SEED_DATA.customTasks).forEach(c => shortNamesUsed.add(c));
    const shortToFull = {};
    shortNamesUsed.forEach(s => {
      const full = matchShortName(s);
      if (full) shortToFull[s] = full; else unmatched.add(s);
    });

    const sbState = supaActive ? await getEomSupabaseState_(sheets, automationCommanderSheetId, []) : null;
    const existingTemplateByName = {};
    if (sbState) {
      (sbState.globalPayload.templates || []).forEach(t => { if (t?.templateId && t?.name) existingTemplateByName[t.name] = t.templateId; });
    } else if (sheets) {
      const existingTemplatesResp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:F1000" });
      (existingTemplatesResp.data.values || []).forEach(r => { if (r[0]) existingTemplateByName[r[1]] = r[0]; });
    }

    const nowIso = new Date().toISOString();
    const newTemplateRows = [];
    const newTemplateObjs = [];
    const templateIdByName = { ...existingTemplateByName };
    for (const t of EOM_SEED_DATA.templates) {
      if (templateIdByName[t.name]) continue;
      const newId = `tmpl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const linkedFunction = t.linkedFunction || (t.name.toLowerCase().includes("salaries") ? "salaries" : "");
      newTemplateRows.push([newId, t.name, "", linkedFunction, true, nowIso]);
      newTemplateObjs.push({
        templateId: newId,
        name: t.name,
        defaultNotes: "",
        linkedFunction,
        active: true,
        createdAt: nowIso,
        alertCategories: "",
        sortOrder: 1000000 + newTemplateObjs.length,
      });
      templateIdByName[t.name] = newId;
    }

    if (sbState && newTemplateObjs.length > 0) {
      await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
        gp.templates = [...(gp.templates || []), ...newTemplateObjs];
        return gp;
      }, updatedBy);
    }
    if ((!supaActive || shouldDualWriteLegacyControlPlaneSheets()) && sheets && newTemplateRows.length > 0) {
      await sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A:F", valueInputOption: "RAW",
        requestBody: { values: newTemplateRows },
      });
    }

    const existingTaskKeys = new Set();
    if (sbState) {
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, list]) => {
        (list || []).forEach(t => {
          if (t?.taskId) existingTaskKeys.add(`${cName}|||${t.templateId || ""}|||${t.taskName || t.name || ""}`);
        });
      });
    } else if (sheets) {
      const existingTasksResp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:G5000" });
      (existingTasksResp.data.values || []).forEach(r => {
        if (r[0]) existingTaskKeys.add(`${r[1]}|||${r[2] || ""}|||${r[3] || ""}`);
      });
    }

    const newTaskRows = [];
    const newTasksByClient = {};
    let assignmentsCreated = 0;
    const orderCounter = {};
    const nextOrder = (client) => { orderCounter[client] = (orderCounter[client] || 0) + 1; return orderCounter[client]; };
    const pushClientTaskObj = (fullName, taskObj) => {
      if (!newTasksByClient[fullName]) newTasksByClient[fullName] = [];
      newTasksByClient[fullName].push(taskObj);
    };

    for (const t of EOM_SEED_DATA.templates) {
      const templateId = templateIdByName[t.name];
      for (const [shortName, originalText] of Object.entries(t.clients)) {
        const fullName = shortToFull[shortName];
        if (!fullName) continue;
        const key = `${fullName}|||${templateId}|||`;
        if (existingTaskKeys.has(key)) continue;
        const newId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const sortOrder = nextOrder(fullName);
        newTaskRows.push([newId, fullName, templateId, "", originalText, true, nowIso, sortOrder]);
        pushClientTaskObj(fullName, {
          taskId: newId,
          clientName: fullName,
          templateId,
          taskName: "",
          clientNotes: originalText || "",
          active: true,
          createdAt: nowIso,
          sortOrder,
        });
        existingTaskKeys.add(key);
        assignmentsCreated++;
      }
    }
    for (const [shortName, taskList] of Object.entries(EOM_SEED_DATA.customTasks)) {
      const fullName = shortToFull[shortName];
      if (!fullName) continue;
      for (const taskName of taskList) {
        const key = `${fullName}|||${""}|||${taskName}`;
        if (existingTaskKeys.has(key)) continue;
        const newId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const sortOrder = nextOrder(fullName);
        newTaskRows.push([newId, fullName, "", taskName, "", true, nowIso, sortOrder]);
        pushClientTaskObj(fullName, {
          taskId: newId,
          clientName: fullName,
          templateId: "",
          taskName,
          clientNotes: "",
          active: true,
          createdAt: nowIso,
          sortOrder,
        });
        existingTaskKeys.add(key);
        assignmentsCreated++;
      }
    }

    if (sbState) {
      for (const [cName, taskObjs] of Object.entries(newTasksByClient)) {
        await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, cName, (list) => [...list, ...taskObjs], updatedBy);
      }
    }
    if ((!supaActive || shouldDualWriteLegacyControlPlaneSheets()) && sheets && newTaskRows.length > 0) {
      await sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A:H", valueInputOption: "RAW",
        requestBody: { values: newTaskRows },
      });
    }

    if (!sbState && isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      if (sb && sheets) {
        await seedEomControlPlaneFromSheets(sheets, automationCommanderSheetId, sb, "seed_from_checklist").catch((e) => {
          console.warn("[eom_seed_from_checklist] Supabase re-seed failed:", e?.message || e);
        });
        invalidateEomMemoryCache_();
      }
    }

    return res.status(200).json({
      success: true,
      templatesCreated: newTemplateRows.length,
      assignmentsCreated,
      matchedClients: Object.keys(shortToFull).length,
      unmatchedClients: Array.from(unmatched),
    });
  } catch (err) {
    console.error("❌ eom_seed_from_checklist error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function autoCompletePlcompTaskByName_(sheets, automationCommanderSheetId, clientName, workMonthKey) {
  try {
    if (!workMonthKey || !automationCommanderSheetId) return false;
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [workMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const clientList = sbState.definitionsByClient[clientName] || [];
      const plcompTask = clientList.find((t) => {
        if (!t?.taskId || t.active === false) return false;
        const resolvedName = (t.templateId ? templateById[t.templateId]?.name : "") || t.taskName || t.name || "";
        return String(resolvedName).toLowerCase().includes("plcomp") || String(t.taskName || "").toLowerCase().includes("plcomp");
      });
      if (!plcompTask) return false;
      const nowDoneIso = new Date().toISOString();
      await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, workMonthKey, clientName, (statuses) => {
        statuses[plcompTask.taskId] = {
          ...(statuses[plcompTask.taskId] || {}),
          status: "done",
          completedAt: nowDoneIso,
        };
        return statuses;
      });
      mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, plcompTask.taskId, workMonthKey, "done", nowDoneIso);
      return true;
    }

    const clientTasksR = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomClientTasks!A2:H5000"
    }));
    const clientTasks = clientTasksR.data.values || [];
    const plcompTask = clientTasks.find(r =>
      r[0] && r[1] === clientName && String(r[3] || "").toLowerCase().includes("plcomp") && (r[5] !== "FALSE" && r[5] !== false)
    );
    if (!plcompTask) return false;

    const taskId = plcompTask[0];
    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomMonthlyStatus!A2:E200000"
    }));
    const statusRows = statusResp.data.values || [];
    const existingIdx = statusRows.findIndex(r => r[0] === clientName && r[1] === taskId && r[2] === workMonthKey);
    const nowDoneIso = new Date().toISOString();
    await syncEomTaskStatusToSupabase_(clientName, workMonthKey, taskId, "done", nowDoneIso);
    if (existingIdx === -1) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:E", valueInputOption: "RAW",
        requestBody: { values: [[clientName, taskId, workMonthKey, "done", nowDoneIso]] },
      }));
    } else {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomMonthlyStatus!D${existingIdx + 2}:E${existingIdx + 2}`,
        valueInputOption: "RAW", requestBody: { values: [["done", nowDoneIso]] },
      }));
    }
    return true;
  } catch (e) {
    return false;
  }
}

export async function handleEomGetPlCompData(req, res, sheets) {
  const { clientName } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!clientName || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing clientName" });
  }
  const isAdmin = Boolean(getSessionUser(req)?.isAdmin);

  try {
    const routing = await resolveClientRoutingRow_(sheets, automationCommanderSheetId, clientName);
    if (!routing) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientName}" configuration not found.`
      });
    }
    const clientSheetId = routing.clientSheetId;
    const masterSheetId = routing.masterSheetId;
    if (!masterSheetId) {
      return res.status(400).json({
        success: false,
        error: isAdmin ? `No Master Sheet ID found for client "${clientName}"` : `Accounting configuration not found for "${clientName}".`
      });
    }

    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
    let c1Resp;
    let dataResp;
    let f87Resp;
    let t87Resp;
    let outgoingsResp = null;
    let outgoingsHdrResp = null;

    if (supaCtx?.masterMode === "supabase" && supaCtx?.phase9CalcMode === "pure_relational") {
      const [{ loadPersistedOrEvaluateMasterComparisonTab }, { loadNativeClientTabRecordsBatch }] = await Promise.all([
        import("./nativeMasterComparisonService.js"),
        import("./nativeClientCalcService.js"),
      ]);
      const [plCompGrid, clientRecs] = await Promise.all([
        loadPersistedOrEvaluateMasterComparisonTab(supaCtx, "PLComp"),
        clientSheetId
          ? loadNativeClientTabRecordsBatch(supaCtx, ["Outgoings"], {
            source: "db",
            valuesOnly: true,
            includeNotes: false,
          }).catch((e) => {
            console.warn("Could not read relational Outgoings tab:", e?.message);
            return null;
          })
          : Promise.resolve(null),
      ]);
      const safePl = Array.isArray(plCompGrid) ? plCompGrid : [];
      c1Resp = { data: { values: safePl[0]?.[2] !== undefined && safePl[0]?.[2] !== "" ? [[safePl[0][2]]] : [] } };
      const slicedPl = safePl.slice(0, 595).map((row, rIdx) => {
        const out = [];
        for (let c0 = 3; c0 <= 24; c0++) {
          let v = row?.[c0];
          if (rIdx === 0 && typeof v === "number") {
            v = formatSerialDateIfNumeric(v);
          }
          out.push(v ?? "");
        }
        return out;
      });
      dataResp = { data: { values: slicedPl } };
      const f87Row = [];
      for (let c0 = 5; c0 <= 10; c0++) f87Row.push(safePl[86]?.[c0] ?? false);
      const t87Row = [];
      for (let c0 = 19; c0 <= 24; c0++) t87Row.push(safePl[86]?.[c0] ?? false);
      f87Resp = { data: { values: [f87Row] } };
      t87Resp = { data: { values: [t87Row] } };

      const outGrid = clientRecs?.Outgoings?.values_grid;
      if (Array.isArray(outGrid) && outGrid.length > 0) {
        const slicedOut = outGrid.slice(0, 310).map((row) => (Array.isArray(row) ? row.slice(0, 52) : []));
        const hdrRow = (outGrid[0] || []).slice(0, 52).map((h) => (typeof h === "number" ? formatSerialDateIfNumeric(h) : h));
        outgoingsResp = { data: { values: slicedOut } };
        outgoingsHdrResp = { data: { values: [hdrRow] } };
      }
    } else {
      const [plBatchResp, rawOutResp, rawOutHdrResp] = await Promise.all([
        withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: masterSheetId,
          ranges: ["PLComp!C1", "PLComp!D1:Y595", "PLComp!F87:K87", "PLComp!T87:Y87"],
          valueRenderOption: "FORMATTED_VALUE"
        })),
        clientSheetId ? withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Outgoings!A1:AZ310",
          valueRenderOption: "UNFORMATTED_VALUE"
        })).catch(e => { console.warn("Could not read Outgoings tab values:", e?.message); return null; }) : Promise.resolve(null),
        clientSheetId ? withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Outgoings!A1:AZ1",
          valueRenderOption: "FORMATTED_VALUE"
        })).catch(e => { console.warn("Could not read Outgoings tab headers:", e?.message); return null; }) : Promise.resolve(null),
      ]);
      const plRanges = plBatchResp?.data?.valueRanges || [];
      c1Resp = { data: { values: plRanges[0]?.values || [] } };
      dataResp = { data: { values: plRanges[1]?.values || [] } };
      f87Resp = { data: { values: plRanges[2]?.values || [] } };
      t87Resp = { data: { values: plRanges[3]?.values || [] } };
      outgoingsResp = rawOutResp;
      outgoingsHdrResp = rawOutHdrResp;
    }

    const formatPlLastUpdated_ = (rawVal) => {
      if (rawVal === null || rawVal === undefined || rawVal === "") return "";
      const s = String(rawVal).trim();
      if (!s) return "";

      // Google Sheets serial number (or numeric string)
      if (typeof rawVal === "number" || /^\d{4,5}(\.\d+)?$/.test(s)) {
        const serial = typeof rawVal === "number" ? rawVal : parseFloat(s);
        if (Number.isFinite(serial) && serial > 20000 && serial < 90000) {
          const intDays = Math.floor(serial);
          const frac = serial - intDays;
          const baseDate = new Date(Date.UTC(1899, 11, 30) + intDays * 86400000);
          if (Math.abs(frac) >= 1e-5) {
            const totalMins = Math.round(frac * 1440);
            const totalHours = Math.floor(totalMins / 60);
            const mins = totalMins % 60;
            const dt = new Date(baseDate.getTime() + totalHours * 3600000 + mins * 60000);
            return dt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
          }
          return baseDate.toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });
        }
      }

      // Formatted "DD-MMM-YY HH:mm" or "DD-MMM-YYYY HH:mm(:ss)"
      const dmyMatch = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3})[a-z]*[-/\s](\d{2,4})(?:,?\s+(\d{1,2}):(\d{2})(?::\d{2})?)?$/i);
      if (dmyMatch) {
        const MONTHS_S = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        const mIdx = MONTHS_S.indexOf(dmyMatch[2].toLowerCase());
        if (mIdx !== -1) {
          const day = parseInt(dmyMatch[1], 10);
          let yr = parseInt(dmyMatch[3], 10);
          if (yr < 100) yr += 2000;
          if (dmyMatch[4] !== undefined && dmyMatch[5] !== undefined) {
            const dt = new Date(Date.UTC(yr, mIdx, day, parseInt(dmyMatch[4], 10), parseInt(dmyMatch[5], 10)));
            return dt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
          }
          const dt = new Date(Date.UTC(yr, mIdx, day));
          return dt.toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });
        }
      }

      // ISO timestamp
      if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
        const dt = new Date(s);
        if (!isNaN(dt.getTime())) {
          return dt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });
        }
      }

      return s;
    };

    const lastUpdated = formatPlLastUpdated_(c1Resp.data.values?.[0]?.[0] || "");
    const allData = dataResp.data.values || [];
    const outgoingsData = outgoingsResp?.data?.values || [];
    const outgoingsHdrs = (outgoingsHdrResp?.data?.values?.[0] || []).map(h => String(h || "").trim());

    // Locate section total and depreciation rows in Outgoings tab
    const outgoingsColA = outgoingsData.map(r => String(r[0] || "").trim());
    const rDelivery = outgoingsColA.findIndex(v => v.includes("Total other expenses - delivery") || v === "Total other expenses");
    const rNonDel = outgoingsColA.findIndex(v => v.includes("Total other expenses - non-del"));
    const rNonOpInc = outgoingsColA.findIndex(v => v.includes("Total non-operating income"));
    const rNonOpExp = outgoingsColA.findIndex(v => v.includes("Total non-operating expenses"));
    const rDep = outgoingsColA.findIndex(v => v.toLowerCase().includes("depreciation"));
    const depCategoryName = rDep !== -1 ? outgoingsColA[rDep] : "Depreciation expense";
    const rRechRec = outgoingsColA.findIndex(v => v.toLowerCase() === "recharged expenses recovery");

    // Locate Depreciation total row in PLComp (column E)
    let plDepRow = -1;
    for (let r = 0; r < allData.length; r++) {
      const colE = String(allData[r]?.[1] || "").trim().toLowerCase();
      if (colE === "depreciation total") {
        plDepRow = r;
        break;
      }
    }

    const MONTH_NAMES_SHORT = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const parseMonthYearHdr = (label) => {
      if (label === null || label === undefined || label === "") return null;
      const s = String(label).trim();
      if (!s) return null;
      if (typeof label === "number" || /^\d{4,5}(\.\d+)?$/.test(s)) {
        const num = typeof label === "number" ? label : parseFloat(s);
        if (Number.isFinite(num) && num > 20000 && num < 90000) {
          const utcDays = Math.floor(num - 25569);
          const date = new Date(utcDays * 86400 * 1000);
          return { monthIdx: date.getUTCMonth(), year: date.getUTCFullYear() };
        }
      }
      // Handles "Jun 26", "Jun-26", "June 2026", "1-Jun-26", "01 Jun 2026", "1st Jun 26", "Jun26"
      const match =
        s.match(/^(?:\d{1,2}(?:st|nd|rd|th)?[\s\-/]+)?([A-Za-z]{3})[a-z]*[\s\-',/]+(\d{2,4})$/i) ||
        s.match(/^([A-Za-z]{3})[a-z]*(\d{2,4})$/i);
      if (match) {
        const mStr = match[1].toLowerCase();
        const monthIdx = MONTH_NAMES_SHORT.indexOf(mStr);
        if (monthIdx !== -1) {
          let year = parseInt(match[2], 10);
          if (year < 100) year += 2000;
          return { monthIdx, year };
        }
      }
      // Handles ISO "YYYY-MM-DD" or "YYYY-MM"
      const isoMatch = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/);
      if (isoMatch) {
        const year = parseInt(isoMatch[1], 10);
        const monthIdx = parseInt(isoMatch[2], 10) - 1;
        if (monthIdx >= 0 && monthIdx <= 11) return { monthIdx, year };
      }
      // Handles UK "DD/MM/YYYY" or "DD/MM/YY"
      const ukMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
      if (ukMatch) {
        const monthIdx = parseInt(ukMatch[2], 10) - 1;
        let year = parseInt(ukMatch[3], 10);
        if (year < 100) year += 2000;
        if (monthIdx >= 0 && monthIdx <= 11) return { monthIdx, year };
      }
      return null;
    };

    const findOutgoingsCol = (monthHeader) => {
      if (!monthHeader || outgoingsHdrs.length === 0) return -1;
      const targetStr = String(monthHeader).trim().toLowerCase();
      const exactIdx = outgoingsHdrs.findIndex(h => h.toLowerCase() === targetStr);
      if (exactIdx !== -1) return exactIdx;
      const targetParsed = parseMonthYearHdr(targetStr);
      if (targetParsed) {
        for (let c = 0; c < outgoingsHdrs.length; c++) {
          const parsed = parseMonthYearHdr(outgoingsHdrs[c]);
          if (parsed && parsed.monthIdx === targetParsed.monthIdx && parsed.year === targetParsed.year) {
            return c;
          }
        }
      }
      return -1;
    };

    const parseNumber = (val) => {
      if (val === null || val === undefined || val === "") return 0;
      if (typeof val === "number") return isNaN(val) ? 0 : val;
      const s = String(val).replace(/[£$€,\s]/g, "");
      const n = parseFloat(s);
      return isNaN(n) ? 0 : n;
    };

    const formatCurrencyNum = (num) => {
      if (num === null || num === undefined || isNaN(num)) return "0.00";
      const abs = Math.abs(num);
      const formatted = abs.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      if (num < -0.005) return `-${formatted}`;
      return formatted;
    };

    const row1 = allData[0] || [];
    // Relative to Col D (index 0):
    // Cols F..K (not including unreconciled): indices 2, 3, 4, 5, 6, 7
    // Cols T..Y (including unreconciled): indices 16, 17, 18, 19, 20, 21
    const monthColsStandard = ["F", "G", "H", "I", "J", "K"];
    const monthIndicesStandard = [2, 3, 4, 5, 6, 7];

    const monthColsWithAdds = ["T", "U", "V", "W", "X", "Y"];
    const monthIndicesWithAdds = [16, 17, 18, 19, 20, 21];

    const f87Values = f87Resp.data.values?.[0] || [];
    const t87Values = t87Resp.data.values?.[0] || [];

    const toMonthKeyFromHdr = (hdr) => {
      const parsed = parseMonthYearHdr(hdr);
      return parsed ? `${parsed.year}-${String(parsed.monthIdx + 1).padStart(2, "0")}` : null;
    };

    const monthsStandard = monthColsStandard.map((colLetter, idx) => {
      const header = row1[monthIndicesStandard[idx]] || `Month ${idx + 1}`;
      return {
        colIndex: idx,
        ...(isAdmin ? { colLetter } : {}),
        monthKey: toMonthKeyFromHdr(header),
        header,
        checked: String(f87Values[idx] || "").toUpperCase() === "TRUE"
      };
    });

    const monthsWithAdds = monthColsWithAdds.map((colLetter, idx) => {
      const header = row1[monthIndicesWithAdds[idx]] || `Month ${idx + 1}`;
      return {
        colIndex: idx,
        ...(isAdmin ? { colLetter } : {}),
        monthKey: toMonthKeyFromHdr(header),
        header,
        checked: String(t87Values[idx] || "").toUpperCase() === "TRUE"
      };
    });

    let cosStart = -1, cosEnd = -1;
    let overheadStart = -1;
    let nonOpIncStart = -1, nonOpIncEnd = -1;
    let nonOpExpStart = -1, nonOpExpEnd = -1;

    for (let r = 0; r < allData.length; r++) {
      const row = allData[r] || [];
      const colD = String(row[0] || "").trim().toLowerCase();
      const colE = String(row[1] || "").trim().toLowerCase();

      if (colD === "costs of sale" && cosStart === -1) {
        cosStart = r;
      }
      if (cosStart !== -1 && cosEnd === -1 && colE === "costs of sale total") {
        cosEnd = r;
      }

      if (colD === "non-operating income" && nonOpIncStart === -1) {
        nonOpIncStart = r;
      }
      if (nonOpIncStart !== -1 && nonOpIncEnd === -1 && colE === "non-operating income total") {
        nonOpIncEnd = r;
      }

      if (colD === "non-operating expenses" && nonOpExpStart === -1) {
        nonOpExpStart = r;
      }
      if (nonOpExpStart !== -1 && nonOpExpEnd === -1 && colE === "non-operating expenses total") {
        nonOpExpEnd = r;
      }

      if (colE === "overheads" && overheadStart === -1) {
        overheadStart = r;
      }
    }

    const extractRows = (startIdx, endIdx, colIndices) => {
      if (startIdx === -1 || endIdx === -1 || startIdx >= endIdx) return [];
      const result = [];
      for (let i = startIdx; i < endIdx && i < allData.length; i++) {
        const row = allData[i] || [];
        const label = String(row[1] || "").trim();
        if (!label) continue;
        const values = colIndices.map(ci => row[ci] || "0.00");
        result.push({ label, values, ...(isAdmin ? { rowNumber: i + 1 } : {}) });
      }
      return result;
    };

    const buildSections = (colIndices, monthsList) => {
      const sections = [];
      const sectionDefs = [
        { key: "delivery", title: "Costs of sale", totalLabel: "Total other expenses - delivery", start: cosStart, end: cosEnd, outRow: rDelivery },
        { key: "nonDelivery", title: "Overhead expenses", totalLabel: "Total other expenses - non-del", start: overheadStart !== -1 ? overheadStart + 1 : -1, end: Math.min(allData.length, 595), outRow: rNonDel },
        { key: "nonOpInc", title: "Non-operating income", totalLabel: "Total non-operating income", start: nonOpIncStart, end: nonOpIncEnd, outRow: rNonOpInc },
        { key: "nonOpExp", title: "Non-operating expenses", totalLabel: "Total non-operating expenses", start: nonOpExpStart, end: nonOpExpEnd, outRow: rNonOpExp },
      ];

      for (const def of sectionDefs) {
        // Non-operating income/expenses in PLComp only populate Cols F..K (not T..Y), so fall back to standard cols if T..Y is empty
        const isNonOp = def.key === "nonOpInc" || def.key === "nonOpExp";
        let rows = extractRows(def.start, def.end, colIndices);
        if (isNonOp && colIndices === monthIndicesWithAdds) {
          const hasAnyNonZeroOrNonEmpty = rows.some(r =>
            r.values.some(v => v !== "" && v !== "0.00" && parseNumber(v) !== 0)
          );
          if (!hasAnyNonZeroOrNonEmpty) {
            rows = extractRows(def.start, def.end, monthIndicesStandard);
          }
        }
        if (rows.length === 0) continue;

        const plTotals = monthsList.map((m, mIdx) => {
          let sum = 0;
          rows.forEach(r => {
            sum += parseNumber(r.values[mIdx]);
          });
          return Math.round(sum * 100) / 100;
        });

        const outgoingsTotals = monthsList.map((m) => {
          const outCol = findOutgoingsCol(m.header);
          if (outCol !== -1 && def.outRow !== -1) {
            const val = parseNumber(outgoingsData[def.outRow]?.[outCol]);
            return Math.round(val * 100) / 100;
          }
          return 0;
        });

        const differences = plTotals.map((plt, idx) => Math.round((plt - outgoingsTotals[idx]) * 100) / 100);

        const sectionObj = {
          sectionKey: def.key,
          title: def.title,
          totalLabel: def.totalLabel,
          rows,
          plTotals: plTotals.map(v => formatCurrencyNum(v)),
          plTotalsRaw: plTotals,
          outgoingsTotals: outgoingsTotals.map(v => formatCurrencyNum(v)),
          outgoingsTotalsRaw: outgoingsTotals,
          differences: differences.map(v => formatCurrencyNum(v)),
          differencesRaw: differences,
        };

        // For "Total other expenses - non-del", check for depreciation costs in Outgoings tab
        if (def.key === "nonDelivery") {
          const depValues = monthsList.map((m, mIdx) => {
            const outCol = findOutgoingsCol(m.header);
            const outDep = (outCol !== -1 && rDep !== -1) ? parseNumber(outgoingsData[rDep]?.[outCol]) : 0;
            const plDep = (plDepRow !== -1) ? parseNumber(allData[plDepRow]?.[colIndices[mIdx]]) : 0;
            return Math.round((outDep || plDep || 0) * 100) / 100;
          });

          const hasDep = depValues.some(v => v > 0);
          if (hasDep) {
            const perMonth = monthsList.map((m, idx) => {
              const plT = plTotals[idx];
              const outT = outgoingsTotals[idx];
              const dep = depValues[idx];
              const outExcl = Math.round((outT - dep) * 100) / 100;
              const matchesIfExcluded = Math.abs(plT - outExcl) < 0.05;
              const remainingDiff = Math.round((plT - outExcl) * 100) / 100;
              return {
                ...(isAdmin ? { colLetter: m.colLetter } : {}),
                monthHeader: m.header,
                plTotal: plT,
                plTotalFormatted: formatCurrencyNum(plT),
                outgoingsTotal: outT,
                outgoingsTotalFormatted: formatCurrencyNum(outT),
                depreciation: dep,
                depreciationFormatted: formatCurrencyNum(dep),
                outgoingsExclDep: outExcl,
                outgoingsExclDepFormatted: formatCurrencyNum(outExcl),
                diff: differences[idx],
                diffFormatted: formatCurrencyNum(differences[idx]),
                matchesIfExcluded,
                remainingDiff,
                remainingDiffFormatted: formatCurrencyNum(remainingDiff)
              };
            });

            const matchingMonths = perMonth.filter(pm => pm.matchesIfExcluded && pm.depreciation > 0);
            const nonMatchingMonths = perMonth.filter(pm => !pm.matchesIfExcluded && pm.depreciation > 0);
            const allMatchIfExcluded = matchingMonths.length > 0 && nonMatchingMonths.length === 0;

            let summaryText = "";
            const sampleDep = perMonth.find(pm => pm.depreciation > 0)?.depreciationFormatted || "0.00";
            if (allMatchIfExcluded) {
              summaryText = `Depreciation costs of £${sampleDep} (under "${depCategoryName}") are included in the Outgoings non-delivery total but not in the P&L overheads total shown above. Excluding this depreciation makes the totals match exactly across all displayed months.`;
            } else if (matchingMonths.length > 0) {
              const matchNames = matchingMonths.map(pm => pm.monthHeader).join(", ");
              summaryText = `Depreciation costs of £${sampleDep} (under "${depCategoryName}") are included in the Outgoings non-delivery total but not in the P&L overheads total shown above. Excluding depreciation makes the totals match exactly for ${matchNames}. For unpushed months (${nonMatchingMonths.map(pm => pm.monthHeader).join(", ")}), remaining variances will resolve when outgoings are pushed.`;
            } else {
              summaryText = `Depreciation costs of £${sampleDep} (under "${depCategoryName}") are included in the Outgoings non-delivery total but not in the P&L overheads total shown above. Excluding depreciation from Outgoings reduces the difference, but does not completely eliminate the variance.`;
            }

            sectionObj.depreciationInfo = {
              hasDepreciation: true,
              depCategoryName,
              perMonth,
              allMatchIfExcluded,
              summaryText: isAdmin ? summaryText : sanitizeSpreadsheetTerms(summaryText)
            };
          }
        }

        // Check for Recharged expenses recovery in Outgoings (applied to Cost of sales when E226 > 0%, Overheads when 0%)
        if (rRechRec !== -1) {
          const rawDeliveryPct = String(outgoingsData[rRechRec]?.[4] ?? "").trim();
          const parsedDeliveryPct = rawDeliveryPct === ""
            ? 100
            : (parseFloat(rawDeliveryPct.replace(/[£$€,\s%]/g, "")) || 0);
          const targetRechSectionKey = parsedDeliveryPct > 0 ? "delivery" : "nonDelivery";

          if (def.key === targetRechSectionKey) {
            const recValues = monthsList.map((m) => {
              const outCol = findOutgoingsCol(m.header);
              return outCol !== -1 ? Math.round(parseNumber(outgoingsData[rRechRec]?.[outCol]) * 100) / 100 : 0;
            });

            if (recValues.some(v => Math.abs(v) > 0.005)) {
              const perMonth = monthsList.map((m, idx) => {
                const plT = plTotals[idx];
                const outT = outgoingsTotals[idx];
                const rec = recValues[idx];
                const outExcl = Math.round((outT - rec) * 100) / 100;
                const matchesIfExcluded = Math.abs(plT - outExcl) < 0.05;
                const remainingDiff = Math.round((plT - outExcl) * 100) / 100;
                return {
                  ...(isAdmin ? { colLetter: m.colLetter } : {}),
                  monthHeader: m.header,
                  plTotal: plT,
                  plTotalFormatted: formatCurrencyNum(plT),
                  outgoingsTotal: outT,
                  outgoingsTotalFormatted: formatCurrencyNum(outT),
                  recovery: rec,
                  recoveryFormatted: formatCurrencyNum(rec),
                  outgoingsExclRec: outExcl,
                  outgoingsExclRecFormatted: formatCurrencyNum(outExcl),
                  diff: differences[idx],
                  diffFormatted: formatCurrencyNum(differences[idx]),
                  matchesIfExcluded,
                  remainingDiff,
                  remainingDiffFormatted: formatCurrencyNum(remainingDiff)
                };
              });

              const recNonZeroMonths = perMonth.filter(pm => Math.abs(pm.recovery) > 0.005);
              const matchingMonths = recNonZeroMonths.filter(pm => pm.matchesIfExcluded);
              const nonMatchingMonths = recNonZeroMonths.filter(pm => !pm.matchesIfExcluded);
              const allMatchIfExcluded = matchingMonths.length > 0 && nonMatchingMonths.length === 0;

              const sectionTitleLower = def.key === "delivery" ? "cost of sales" : "overheads";
              let summaryText = "";
              if (allMatchIfExcluded) {
                summaryText = `Recharged expenses recovery is deducted from ${sectionTitleLower} in Outgoings, whereas the P&L shows gross ${sectionTitleLower} before recharged expense recoveries. Excluding recharged expenses recovery makes the totals match across all displayed months.`;
              } else if (matchingMonths.length > 0) {
                const matchNames = matchingMonths.map(pm => pm.monthHeader).join(", ");
                summaryText = `Recharged expenses recovery is deducted from ${sectionTitleLower} in Outgoings, whereas the P&L shows gross ${sectionTitleLower}. Excluding this recovery makes the totals match for ${matchNames}.`;
              } else {
                summaryText = `Recharged expenses recovery is included in ${sectionTitleLower} in Outgoings, whereas the P&L shows gross ${sectionTitleLower} before recharged expense recoveries. Excluding recharged expenses recovery adjusts the comparison as shown below.`;
              }

              sectionObj.rechargedRecoveryInfo = {
                hasRechargedRecovery: true,
                perMonth,
                allMatchIfExcluded,
                summaryText: isAdmin ? summaryText : sanitizeSpreadsheetTerms(summaryText)
              };
            }
          }
        }

        sections.push(sectionObj);
      }
      return sections;
    };

    const sectionsStandard = buildSections(monthIndicesStandard, monthsStandard);
    const sectionsWithAdds = buildSections(monthIndicesWithAdds, monthsWithAdds);

    return res.status(200).json({
      success: true,
      lastUpdated,
      includingUnreconciled: {
        months: monthsWithAdds,
        sections: sectionsWithAdds
      },
      notIncludingUnreconciled: {
        months: monthsStandard,
        sections: sectionsStandard
      },
      // Default top-level fields (including unreconciled items):
      months: monthsWithAdds,
      sections: sectionsWithAdds
    });
  } catch (err) {
    console.error("❌ eom_get_plcomp_data error:", err);
    return res.status(500).json({ success: false, error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

export async function handleEomPullFreshPl(req, res, sheets) {
  const { clientName } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!clientName || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing clientName" });
  }
  const isAdmin = Boolean(getSessionUser(req)?.isAdmin);

  try {
    const supaCtx = await resolveSupabaseSheetContext({ clientName });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      const plRes = await pullLivePLToSupabaseNative(sheets, supaCtx.clientName || clientName);
      if (plRes && plRes.success === false) {
        return res.status(502).json({
          success: false,
          error: isAdmin ? (plRes.error || "Failed to pull live P&L") : sanitizeSpreadsheetTerms(plRes.error || "Failed to pull live P&L")
        });
      }
      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName,
        category: "EOM",
        action: "Pulled Fresh P&L",
        summary: `Pulled fresh P&L data for ${clientName} (Supabase engine)`,
        details: { clientName, engine: "supabase" },
      }).catch((e) => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, message: "Fresh P&L pulled successfully" });
    }

    const routing = await resolveClientRoutingRow_(sheets, automationCommanderSheetId, clientName);
    if (!routing) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientName}" configuration not found.`
      });
    }
    const webAppUrl = routing.webAppUrl;
    if (!webAppUrl) {
      return res.status(400).json({
        success: false,
        error: isAdmin ? `No Master Web App URL configured for "${clientName}"` : `Accounting sync service is not configured for "${clientName}".`
      });
    }
    if (!isValidGoogleScriptUrl(webAppUrl)) {
      return res.status(400).json({
        success: false,
        error: isAdmin ? "Invalid Master Web App URL: Target must be a Google Apps Script Web App ending with /exec." : "Invalid accounting sync service endpoint."
      });
    }

    const secret = (process.env.AGENT_TRIGGER_SECRET || "").trim();
    if (!secret) {
      return res.status(500).json({
        success: false,
        error: isAdmin ? "AGENT_TRIGGER_SECRET is not configured on server" : "Accounting sync service is not configured."
      });
    }
    const gasResp = await postGasWebAppLocked(webAppUrl, { secret, action: "pull_pl", clientName });

    const gasText = await gasResp.text();
    let gasData = null;
    try { gasData = JSON.parse(gasText); } catch (e) { }
    if (!gasData) {
      console.error(`❌ Master Web App pull_pl failed (HTTP ${gasResp.status}):`, gasText.slice(0, 300));
      return res.status(502).json({
        success: false,
        error: isAdmin
          ? `Client Master Web App returned HTTP ${gasResp.status} (${gasText.slice(0, 120).replace(/<[^>]*>/g, '').trim() || 'non-JSON'}). Please verify deployment permissions.`
          : "Accounting sync service returned an unexpected response. Please contact an administrator."
      });
    }
    if (!gasData.success) {
      return res.status(200).json({ success: false, error: isAdmin ? (gasData.error || "P&L pull failed") : sanitizeSpreadsheetTerms(gasData.error || "P&L pull failed") });
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName,
      category: "EOM",
      action: "Pulled Fresh P&L",
      summary: `Pulled fresh P&L data for ${clientName}`,
      details: { clientName }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, message: gasData.message || "Fresh P&L pulled successfully" });
  } catch (err) {
    console.error("❌ eom_pull_fresh_pl error:", err);
    return res.status(500).json({ success: false, error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

export async function handleEomPushOutgoings(req, res, sheets) {
  const { clientName, selectedMonths, workMonthKey, includeUnreconciled } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!clientName || !automationCommanderSheetId || !Array.isArray(selectedMonths)) {
    return res.status(400).json({ success: false, error: "Missing clientName or selectedMonths" });
  }

  const isInclUnrec = includeUnreconciled !== false; // Default: true (Include unreconciled items)
  const isAdmin = Boolean(getSessionUser(req)?.isAdmin);

  try {
    const routing = await resolveClientRoutingRow_(sheets, automationCommanderSheetId, clientName);
    if (!routing) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientName}" configuration not found.`
      });
    }
    const clientSheetId = routing.clientSheetId;
    const masterSheetId = routing.masterSheetId;
    const webAppUrl = routing.webAppUrl;
    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId });
    const isSupabaseMaster = Boolean(supaCtx && supaCtx.masterMode === "supabase");

    if (!masterSheetId || (!webAppUrl && !isSupabaseMaster)) {
      return res.status(400).json({
        success: false,
        error: isAdmin ? `Missing master sheet ID or Web App URL for "${clientName}"` : `Accounting sync service is not configured for "${clientName}".`
      });
    }
    if (!isSupabaseMaster && !isValidGoogleScriptUrl(webAppUrl)) {
      return res.status(400).json({
        success: false,
        error: isAdmin ? "Invalid Master Web App URL: Target must be a Google Apps Script Web App ending with /exec." : "Invalid accounting sync service endpoint."
      });
    }

    // 1. Write checkboxes to appropriate range in PLComp
    // If includeUnreconciled: Columns T..Y (range PLComp!T87:Y87)
    // If not includeUnreconciled: Columns F..K (range PLComp!F87:K87)
    const targetCols = isInclUnrec
      ? ["T", "U", "V", "W", "X", "Y"]
      : ["F", "G", "H", "I", "J", "K"];
    const headerRange = isInclUnrec ? "PLComp!T1:Y1" : "PLComp!F1:K1";
    const isPureRelMaster = isSupabaseMaster && supaCtx?.phase9CalcMode === "pure_relational";
    const needHeaderLookup = Boolean(workMonthKey) || selectedMonths.some((m) => !targetCols.includes(String(m || "").trim().toUpperCase()));
    let headers = [];
    if (needHeaderLookup) {
      if (isPureRelMaster) {
        const { loadPersistedOrEvaluateMasterComparisonTab } = await import("./nativeMasterComparisonService.js");
        const plCompGrid = await loadPersistedOrEvaluateMasterComparisonTab(supaCtx, "PLComp");
        const cStart = isInclUnrec ? 19 : 5;
        headers = (plCompGrid?.[0] || [])
          .slice(cStart, cStart + 6)
          .map((h) => (typeof h === "number" ? formatSerialDateIfNumeric(h) : (h ?? "")));
      } else {
        const sheetsApi = sheets || (await getSheetsClient());
        const headersResp = await withRetry(() => sheetsApi.spreadsheets.values.get({
          spreadsheetId: masterSheetId,
          range: headerRange,
          valueRenderOption: "FORMATTED_VALUE"
        }));
        headers = headersResp.data.values?.[0] || [];
      }
    }

    const resolvedSelectedCols = [];
    for (const sel of selectedMonths) {
      const raw = String(sel || "").trim();
      const upper = raw.toUpperCase();
      if (targetCols.includes(upper)) {
        if (!resolvedSelectedCols.includes(upper)) resolvedSelectedCols.push(upper);
        continue;
      }
      const targetHdrLabel = /^\d{4}-\d{2}$/.test(raw) ? (eomKeyToMonthStr_(raw) || raw) : raw;
      for (let i = 0; i < headers.length; i++) {
        const h = headers[i];
        if (!h) continue;
        const hKey = parseOutgoingsHeaderMonthKey_(h);
        if ((hKey && hKey === raw) || isDateMatchJs_(h, targetHdrLabel)) {
          if (targetCols[i] && !resolvedSelectedCols.includes(targetCols[i])) {
            resolvedSelectedCols.push(targetCols[i]);
          }
          break;
        }
      }
    }

    const checkboxRange = isInclUnrec ? "PLComp!T87:Y87" : "PLComp!F87:K87";
    const checkboxRow = targetCols.map(col => resolvedSelectedCols.includes(col));

    if (!isPureRelMaster) {
      const sheetsApi = sheets || (await getSheetsClient());
      await withRetry(() => sheetsApi.spreadsheets.values.update({
        spreadsheetId: masterSheetId,
        range: checkboxRange,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [checkboxRow] }
      }));
    }

    // 2. Execute pushOutgoings natively when in Supabase engine mode, or via Master Web App otherwise
    let gasData = null;
    if (isSupabaseMaster) {
      gasData = await pushOutgoingsToClientSheetNative(sheets, supaCtx.clientName || clientName, {
        includeUnreconciled: isInclUnrec,
        ...(isPureRelMaster ? { selectedCheckboxes: checkboxRow } : {}),
      });
      if (!gasData || gasData.success === false) {
        return res.status(200).json({
          success: false,
          error: gasData?.error || "Push outgoings failed",
        });
      }
    } else {
      const secret = (process.env.AGENT_TRIGGER_SECRET || "").trim();
      if (!secret) {
        return res.status(500).json({
          success: false,
          error: isAdmin ? "AGENT_TRIGGER_SECRET is not configured on server" : "Accounting sync service is not configured."
        });
      }
      const action = isInclUnrec ? "push_outgoings_with_pl_adds" : "push_outgoings";
      const functionName = isInclUnrec ? "pushOutgoingsWithPLAddsToClientSheet" : "pushOutgoingsToClientSheet";

      const gasResp = await postGasWebAppLocked(webAppUrl, {
        secret,
        action,
        functionName,
        includeUnreconciled: isInclUnrec,
        clientName
      });

      const gasText = await gasResp.text();
      try { gasData = JSON.parse(gasText); } catch (e) { }
      if (!gasData) {
        console.error(`❌ Master Web App ${action} failed (HTTP ${gasResp.status}):`, gasText.slice(0, 300));
        return res.status(502).json({
          success: false,
          error: isAdmin
            ? `Client Master Web App returned HTTP ${gasResp.status} (${gasText.slice(0, 120).replace(/<[^>]*>/g, '').trim() || 'non-JSON'}). Please verify deployment permissions.`
            : "Accounting sync service is temporarily unavailable. Please try again."
        });
      }
      if (!gasData.success) {
        return res.status(200).json({ success: false, error: gasData.error || "Push outgoings failed" });
      }
    }

    // 3. Check if the relevant EoM month was pushed
    let markedTaskDone = false;
    let relevantColLetter = null;
    let targetMonthLabel = "";
    if (workMonthKey) {
      const targetMonthKey = eomWorkMonthToTargetMonth_(workMonthKey);
      targetMonthLabel = eomKeyToMonthStr_(targetMonthKey) || "";

      for (let i = 0; i < headers.length; i++) {
        if (headers[i] && isDateMatchJs_(headers[i], targetMonthLabel)) {
          relevantColLetter = targetCols[i];
          break;
        }
      }

      if (relevantColLetter && resolvedSelectedCols.includes(relevantColLetter)) {
        markedTaskDone = await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, clientName, "push_outgoings", workMonthKey);
        if (!markedTaskDone) {
          markedTaskDone = await autoCompletePlcompTaskByName_(sheets, automationCommanderSheetId, clientName, workMonthKey);
        }
      }
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName,
      category: "EOM",
      action: isInclUnrec ? "Pushed Outgoings (incl. unreconciled)" : "Pushed Outgoings",
      summary: `Pushed outgoings for ${clientName} (${(resolvedSelectedCols.length > 0 ? resolvedSelectedCols : selectedMonths).join(", ")})${isInclUnrec ? " [including unreconciled items]" : " [not including unreconciled items]"}${markedTaskDone ? " - EoM task marked Done" : ""}`,
      details: { clientName, selectedMonths, resolvedSelectedCols, includeUnreconciled: isInclUnrec, markedTaskDone }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({
      success: true,
      message: gasData.message || (isInclUnrec ? "Outgoings (including unreconciled items) pushed successfully." : "Outgoings pushed successfully."),
      warnings: gasData.warnings || [],
      markedTaskDone,
      targetMonthLabel
    });
  } catch (err) {
    console.error("❌ eom_push_outgoings error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

// ============================================================================
// DEFAULT EOM TASKS (Starting point for new clients during setup)
// ============================================================================

export async function ensureEomDefaultTasksTab_(sheets, spreadsheetId) {
  const key = spreadsheetId || "default";
  if (_verifiedDefaultTasksSheetIds.has(key)) return;
  try {
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties.title"
    });
    const exists = meta.data.sheets?.some(s => s.properties?.title === "EomDefaultTasks");
    if (!exists) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: "EomDefaultTasks",
                  gridProperties: { rowCount: 200, columnCount: 10, frozenRowCount: 1 }
                }
              }
            }
          ]
        }
      });
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: "EomDefaultTasks!A1:I1",
        valueInputOption: "RAW",
        requestBody: {
          values: [["DefaultTaskId", "TemplateId", "TaskName", "DefaultNotes", "Active", "CreatedAt", "SortOrder", "LinkedFunction", "AlertCategories"]]
        }
      });
    }
    _verifiedDefaultTasksSheetIds.add(key);
  } catch (err) {
    console.warn("[ensureEomDefaultTasksTab_] Note:", err.message);
  }
}

export async function handleEomGetDefaultTasks(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const isAdminSession = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const defaultTasks = (sbState.globalPayload.defaultTasks || [])
        .filter((dt) => dt?.defaultTaskId)
        .map((dt, i) => {
          const template = dt.templateId ? templateById[dt.templateId] : null;
          return {
            defaultTaskId: dt.defaultTaskId,
            templateId: dt.templateId || "",
            taskName: dt.taskName || (template ? template.name : ""),
            name: dt.templateId ? (template ? template.name : "(template deleted)") : (dt.taskName || ""),
            defaultNotes: dt.defaultNotes !== undefined && dt.defaultNotes !== "" ? dt.defaultNotes : (template ? template.defaultNotes : ""),
            active: dt.active !== false,
            createdAt: dt.createdAt || "",
            sortOrder: dt.sortOrder !== undefined && dt.sortOrder !== "" && dt.sortOrder !== null ? Number(dt.sortOrder) : 1000000 + i,
            linkedFunction: dt.linkedFunction || (template ? template.linkedFunction : ""),
            alertCategories: dt.alertCategories || (template ? template.alertCategories : ""),
          };
        })
        .sort((a, b) => a.sortOrder - b.sortOrder);
      return res.status(200).json({ success: true, defaultTasks: sanitizeEomTaskListForUser_(defaultTasks, isAdminSession) });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [tasksResp, templatesResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" })),
    ]);

    const templateById = {};
    (templatesResp.data.values || []).forEach(r => {
      if (r[0]) {
        templateById[r[0]] = {
          templateId: r[0],
          name: r[1] || "",
          defaultNotes: r[2] || "",
          linkedFunction: r[3] || "",
          active: r[4] !== "FALSE" && r[4] !== false,
          alertCategories: r[6] || "",
        };
      }
    });

    const rows = (tasksResp.data.values || []).filter(r => r[0]);
    const defaultTasks = rows.map((r, i) => {
      const template = r[1] ? templateById[r[1]] : null;
      return {
        defaultTaskId: r[0],
        templateId: r[1] || "",
        taskName: r[2] || (template ? template.name : ""),
        name: r[1] ? (template ? template.name : "(template deleted)") : (r[2] || ""),
        defaultNotes: r[3] !== undefined && r[3] !== "" ? r[3] : (template ? template.defaultNotes : ""),
        active: r[4] !== "FALSE" && r[4] !== false,
        createdAt: r[5] || "",
        sortOrder: r[6] !== undefined && r[6] !== "" ? Number(r[6]) : 1000000 + i,
        linkedFunction: r[7] || (template ? template.linkedFunction : ""),
        alertCategories: r[8] || (template ? template.alertCategories : ""),
      };
    }).sort((a, b) => a.sortOrder - b.sortOrder);

    return res.status(200).json({ success: true, defaultTasks: sanitizeEomTaskListForUser_(defaultTasks, isAdminSession) });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveDefaultTask(req, res, sheets) {
  const { automationCommanderSheetId, defaultTaskId, templateId, taskName, defaultNotes, active, sortOrder, linkedFunction, alertCategories } = req.body;
  if (!automationCommanderSheetId || (!templateId && !taskName)) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    let resultId = defaultTaskId || "";
    let notFound = false;
    let updatedRecord = null;
    let createdRecord = null;

    const didMutate = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const list = Array.isArray(gp.defaultTasks) ? [...gp.defaultTasks] : [];
      if (defaultTaskId) {
        const idx = list.findIndex((dt) => dt.defaultTaskId === defaultTaskId);
        if (idx === -1) {
          notFound = true;
          return gp;
        }
        const prev = list[idx];
        updatedRecord = {
          defaultTaskId,
          templateId: templateId || "",
          taskName: taskName || "",
          defaultNotes: defaultNotes || "",
          active: active !== false,
          createdAt: prev.createdAt || new Date().toISOString(),
          sortOrder: sortOrder !== undefined ? sortOrder : (prev.sortOrder !== undefined ? prev.sortOrder : (idx + 2) * 10),
          linkedFunction: linkedFunction || "",
          alertCategories: alertCategories || "",
        };
        list[idx] = updatedRecord;
        gp.defaultTasks = list;
        return gp;
      }

      const newId = `deftask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const newSortOrder = sortOrder !== undefined ? sortOrder : (list.length + 1) * 10;
      createdRecord = {
        defaultTaskId: newId,
        templateId: templateId || "",
        taskName: taskName || "",
        defaultNotes: defaultNotes || "",
        active: active !== false,
        createdAt: new Date().toISOString(),
        sortOrder: newSortOrder,
        linkedFunction: linkedFunction || "",
        alertCategories: alertCategories || "",
      };
      resultId = newId;
      gp.defaultTasks = [...list, createdRecord];
      return gp;
    }, updatedBy);

    if (didMutate) {
      if (notFound) return res.status(404).json({ success: false, error: "Default task not found" });
      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
        const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
        const rows = resp.data.values || [];
        if (updatedRecord) {
          const rowIdx = rows.findIndex(r => r[0] === updatedRecord.defaultTaskId);
          if (rowIdx !== -1) {
            const sheetRow = rowIdx + 2;
            await withRetry(() => sheets.spreadsheets.values.update({
              spreadsheetId: automationCommanderSheetId,
              range: `EomDefaultTasks!B${sheetRow}:I${sheetRow}`,
              valueInputOption: "RAW",
              requestBody: {
                values: [[
                  updatedRecord.templateId,
                  updatedRecord.taskName,
                  updatedRecord.defaultNotes,
                  updatedRecord.active,
                  updatedRecord.createdAt,
                  updatedRecord.sortOrder,
                  updatedRecord.linkedFunction,
                  updatedRecord.alertCategories,
                ]],
              },
            }));
          }
        } else if (createdRecord) {
          await withRetry(() => sheets.spreadsheets.values.append({
            spreadsheetId: automationCommanderSheetId,
            range: "EomDefaultTasks!A:I",
            valueInputOption: "RAW",
            requestBody: {
              values: [[
                createdRecord.defaultTaskId,
                createdRecord.templateId,
                createdRecord.taskName,
                createdRecord.defaultNotes,
                createdRecord.active,
                createdRecord.createdAt,
                createdRecord.sortOrder,
                createdRecord.linkedFunction,
                createdRecord.alertCategories,
              ]],
            },
          }));
        }
      });
      return res.status(200).json({ success: true, defaultTaskId: resultId });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
    const rows = resp.data.values || [];

    if (defaultTaskId) {
      const rowIdx = rows.findIndex(r => r[0] === defaultTaskId);
      if (rowIdx === -1) return res.status(404).json({ success: false, error: "Default task not found" });
      const sheetRow = rowIdx + 2;
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId,
        range: `EomDefaultTasks!B${sheetRow}:I${sheetRow}`,
        valueInputOption: "RAW",
        requestBody: {
          values: [[
            templateId || "",
            taskName || "",
            defaultNotes || "",
            active !== false,
            rows[rowIdx][5] || new Date().toISOString(),
            sortOrder !== undefined ? sortOrder : (rows[rowIdx][6] || sheetRow * 10),
            linkedFunction || "",
            alertCategories || ""
          ]]
        }
      }));
      return res.status(200).json({ success: true, defaultTaskId });
    }

    const newId = `deftask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const newSortOrder = sortOrder !== undefined ? sortOrder : (rows.length + 1) * 10;
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId,
      range: "EomDefaultTasks!A:I",
      valueInputOption: "RAW",
      requestBody: {
        values: [[
          newId,
          templateId || "",
          taskName || "",
          defaultNotes || "",
          active !== false,
          new Date().toISOString(),
          newSortOrder,
          linkedFunction || "",
          alertCategories || ""
        ]]
      }
    }));
    return res.status(200).json({ success: true, defaultTaskId: newId });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomDeleteDefaultTask(req, res, sheets) {
  const { automationCommanderSheetId, defaultTaskId } = req.body;
  if (!automationCommanderSheetId || !defaultTaskId) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    let notFound = false;
    const didMutate = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const list = Array.isArray(gp.defaultTasks) ? gp.defaultTasks : [];
      const exists = list.some((dt) => dt.defaultTaskId === defaultTaskId);
      if (!exists) {
        notFound = true;
        return gp;
      }
      gp.defaultTasks = list.filter((dt) => dt.defaultTaskId !== defaultTaskId);
      return gp;
    }, updatedBy);

    if (didMutate) {
      if (notFound) return res.status(404).json({ success: false, error: "Default task not found" });
      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
        const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
        const rows = resp.data.values || [];
        const rowIdx = rows.findIndex(r => r[0] === defaultTaskId);
        if (rowIdx !== -1) {
          const sheetRow = rowIdx + 2;
          await withRetry(() => sheets.spreadsheets.values.clear({
            spreadsheetId: automationCommanderSheetId,
            range: `EomDefaultTasks!A${sheetRow}:I${sheetRow}`
          }));
        }
      });
      return res.status(200).json({ success: true });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
    const rows = resp.data.values || [];
    const rowIdx = rows.findIndex(r => r[0] === defaultTaskId);
    if (rowIdx === -1) return res.status(404).json({ success: false, error: "Default task not found" });

    const sheetRow = rowIdx + 2;
    await withRetry(() => sheets.spreadsheets.values.clear({
      spreadsheetId: automationCommanderSheetId,
      range: `EomDefaultTasks!A${sheetRow}:I${sheetRow}`
    }));

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomReorderDefaultTasks(req, res, sheets) {
  const { automationCommanderSheetId, orderedDefaultTaskIds } = req.body;
  if (!automationCommanderSheetId || !Array.isArray(orderedDefaultTaskIds) || orderedDefaultTaskIds.length === 0) {
    return res.status(400).json({ success: false, error: "Missing orderedDefaultTaskIds" });
  }
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    const didMutate = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const sortMap = {};
      orderedDefaultTaskIds.forEach((id, idx) => { sortMap[id] = (idx + 1) * 10; });
      gp.defaultTasks = (gp.defaultTasks || []).map((dt) => (
        dt.defaultTaskId in sortMap ? { ...dt, sortOrder: sortMap[dt.defaultTaskId] } : dt
      ));
      return gp;
    }, updatedBy);

    if (didMutate) {
      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
        const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
        const rows = resp.data.values || [];
        const rowIndexById = {};
        rows.forEach((r, idx) => { if (r[0]) rowIndexById[r[0]] = idx; });
        const writes = [];
        orderedDefaultTaskIds.forEach((id, index) => {
          if (id in rowIndexById) {
            const sheetRow = rowIndexById[id] + 2;
            writes.push({ range: `EomDefaultTasks!G${sheetRow}`, values: [[(index + 1) * 10]] });
          }
        });
        if (writes.length > 0) {
          await withRetry(() => sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: automationCommanderSheetId,
            requestBody: { valueInputOption: "RAW", data: writes },
          }));
        }
      });
      return res.status(200).json({ success: true });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" });
    const rows = resp.data.values || [];
    const rowIndexById = {};
    rows.forEach((r, idx) => { if (r[0]) rowIndexById[r[0]] = idx; });

    const writes = [];
    orderedDefaultTaskIds.forEach((id, index) => {
      if (id in rowIndexById) {
        const sheetRow = rowIndexById[id] + 2;
        writes.push({
          range: `EomDefaultTasks!G${sheetRow}`,
          values: [[(index + 1) * 10]]
        });
      }
    });

    if (writes.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: automationCommanderSheetId,
        requestBody: { valueInputOption: "RAW", data: writes }
      });
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSeedDefaultTasksFromTemplates(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    let addedRecords = [];
    const didMutate = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const existing = Array.isArray(gp.defaultTasks) ? gp.defaultTasks : [];
      const existingTemplateIds = new Set(existing.filter((dt) => dt.defaultTaskId && dt.templateId).map((dt) => dt.templateId));
      const activeTemplates = (gp.templates || [])
        .filter((t) => t.templateId && t.active !== false)
        .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0));

      let sortCounter = (existing.length + 1) * 10;
      const nowIso = new Date().toISOString();
      const added = [];
      for (const t of activeTemplates) {
        if (!existingTemplateIds.has(t.templateId)) {
          const id = `deftask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          added.push({
            defaultTaskId: id,
            templateId: t.templateId,
            taskName: t.name || "",
            defaultNotes: t.defaultNotes || "",
            active: true,
            createdAt: nowIso,
            sortOrder: sortCounter,
            linkedFunction: t.linkedFunction || "",
            alertCategories: t.alertCategories || "",
          });
          sortCounter += 10;
        }
      }
      addedRecords = added;
      gp.defaultTasks = [...existing, ...added];
      return gp;
    }, updatedBy);

    if (didMutate) {
      if (addedRecords.length > 0) {
        scheduleSheetMirrorBg_(async () => {
          if (!sheets) return;
          await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
          await withRetry(() => sheets.spreadsheets.values.append({
            spreadsheetId: automationCommanderSheetId,
            range: "EomDefaultTasks!A:I",
            valueInputOption: "RAW",
            requestBody: {
              values: addedRecords.map((dt) => [
                dt.defaultTaskId,
                dt.templateId,
                dt.taskName,
                dt.defaultNotes,
                dt.active,
                dt.createdAt,
                dt.sortOrder,
                dt.linkedFunction,
                dt.alertCategories,
              ]),
            },
          }));
        });
      }
      return res.status(200).json({ success: true, seededCount: addedRecords.length });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [templatesResp, existingResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" })),
    ]);

    const existingRows = existingResp.data.values || [];
    const existingTemplateIds = new Set(existingRows.filter(r => r[0] && r[1]).map(r => r[1]));

    const templates = (templatesResp.data.values || [])
      .filter(r => r[0] && (r[4] !== "FALSE" && r[4] !== false))
      .sort((a, b) => (Number(a[7]) || 0) - (Number(b[7]) || 0));

    const newRows = [];
    let sortCounter = (existingRows.length + 1) * 10;
    for (const t of templates) {
      if (!existingTemplateIds.has(t[0])) {
        const id = `deftask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        newRows.push([
          id,
          t[0], // templateId
          t[1] || "", // taskName
          t[2] || "", // defaultNotes
          true,
          new Date().toISOString(),
          sortCounter,
          t[3] || "", // linkedFunction
          t[6] || ""  // alertCategories
        ]);
        sortCounter += 10;
      }
    }

    if (newRows.length > 0) {
      await sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId,
        range: "EomDefaultTasks!A:I",
        valueInputOption: "RAW",
        requestBody: { values: newRows }
      });
    }

    return res.status(200).json({ success: true, seededCount: newRows.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function applyDefaultEomTasksToClient_(sheets, automationCommanderSheetId, clientName) {
  if (!automationCommanderSheetId || !clientName) return { success: false, appliedCount: 0 };
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [], { bypassCache: true });
    if (sbState) {
      const activeDefaults = (sbState.globalPayload.defaultTasks || [])
        .filter((dt) => dt?.defaultTaskId && dt.active !== false)
        .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0));
      if (activeDefaults.length === 0) return { success: true, appliedCount: 0, reason: "No active default tasks configured." };

      let rowsToAppend = [];
      await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, clientName, (clientExisting) => {
        const existingTemplateIds = new Set(clientExisting.filter((t) => t.templateId).map((t) => t.templateId));
        const existingCustomNames = new Set(
          clientExisting
            .filter((t) => !t.templateId && (t.taskName || t.name))
            .map((t) => String(t.taskName || t.name).trim().toLowerCase())
        );

        const nextList = [...clientExisting];
        const pendingRows = [];
        let startSort = (clientExisting.length + 1) * 10;
        const nowIso = new Date().toISOString();

        for (const dt of activeDefaults) {
          const templateId = dt.templateId || "";
          const taskName = dt.taskName || "";
          const defaultNotes = dt.defaultNotes || "";
          const sortOrder = dt.sortOrder !== undefined && dt.sortOrder !== "" && dt.sortOrder !== null ? Number(dt.sortOrder) : startSort;

          if (templateId && existingTemplateIds.has(templateId)) continue;
          if (!templateId && taskName && existingCustomNames.has(taskName.trim().toLowerCase())) continue;

          const newTaskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          nextList.push({
            taskId: newTaskId,
            clientName,
            templateId,
            taskName,
            clientNotes: defaultNotes,
            active: true,
            createdAt: nowIso,
            sortOrder,
          });
          pendingRows.push([newTaskId, clientName, templateId, taskName, defaultNotes, true, nowIso, sortOrder]);
          startSort += 10;
        }
        rowsToAppend = pendingRows;
        return nextList;
      }, "apply_default_tasks");

      if (rowsToAppend.length > 0) {
        scheduleSheetMirrorBg_(async () => {
          if (!sheets) return;
          await withRetry(() => sheets.spreadsheets.values.append({
            spreadsheetId: automationCommanderSheetId,
            range: "EomClientTasks!A:H",
            valueInputOption: "RAW",
            requestBody: { values: rowsToAppend }
          }));
        });
      }
      return { success: true, appliedCount: rowsToAppend.length };
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [defaultsResp, clientTasksResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
    ]);

    const activeDefaults = (defaultsResp.data.values || [])
      .filter(r => r[0] && (r[4] !== "FALSE" && r[4] !== false))
      .sort((a, b) => (Number(a[6]) || 0) - (Number(b[6]) || 0));

    if (activeDefaults.length === 0) return { success: true, appliedCount: 0, reason: "No active default tasks configured." };

    const clientExisting = (clientTasksResp.data.values || []).filter(r => r[0] && r[1] === clientName);
    const existingTemplateIds = new Set(clientExisting.filter(r => r[2]).map(r => r[2]));
    const existingCustomNames = new Set(clientExisting.filter(r => !r[2] && r[3]).map(r => r[3].trim().toLowerCase()));

    const rowsToAppend = [];
    let startSort = (clientExisting.length + 1) * 10;
    for (const dt of activeDefaults) {
      const templateId = dt[1] || "";
      const taskName = dt[2] || "";
      const defaultNotes = dt[3] || "";
      const sortOrder = dt[6] !== undefined && dt[6] !== "" ? Number(dt[6]) : startSort;

      // Skip if already assigned to this client
      if (templateId && existingTemplateIds.has(templateId)) continue;
      if (!templateId && taskName && existingCustomNames.has(taskName.trim().toLowerCase())) continue;

      const newTaskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      rowsToAppend.push([
        newTaskId,
        clientName,
        templateId,
        taskName,
        defaultNotes,
        true,
        new Date().toISOString(),
        sortOrder
      ]);
      startSort += 10;
    }

    if (rowsToAppend.length > 0) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId,
        range: "EomClientTasks!A:H",
        valueInputOption: "RAW",
        requestBody: { values: rowsToAppend }
      }));
    }

    return { success: true, appliedCount: rowsToAppend.length };
  } catch (err) {
    console.error(`[applyDefaultEomTasksToClient_] Error for ${clientName}:`, err);
    return { success: false, error: err.message, appliedCount: 0 };
  }
}

export async function handleEomApplyDefaultTasks(req, res, sheets) {
  const { automationCommanderSheetId, clientName } = req.body;
  if (!automationCommanderSheetId || !clientName) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, clientName)) {
    return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client." });
  }
  try {
    const result = await applyDefaultEomTasksToClient_(sheets, automationCommanderSheetId, clientName);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

// ============================================================================
// EOM REPORTING CONTROL (Management Reports & Month-End Email Drafting)
// ============================================================================

export const REPORTING_CONTROL_SHEET_ID = "1uAJS6ZWn0o-GPU9Ea3DIVU9nzQoRnXrMfmBcQYHNJ_s";
export const CLIENT_VERSION_TRACKER_SHEET_ID = "1tx4rRD55-W53-B9Z_kMAJjXMf0nrIE9CCczYXFR84co";
export const DEFAULT_REPORTING_WEBAPP_URL = "https://script.google.com/macros/s/AKfycbzHt00OpXWt8ztCDLC81bnYYUAlbQlAUG6o4fcfH8r5aFGL83j-l39Sd-v4pzJcCSZD/exec";

function parseHeaderToMonthKey_(headerStr) {
  if (!headerStr) return "";
  const s = String(headerStr).trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
  const match = s.match(/^([a-zA-Z]+)[\s-]*(\d{2,4})$/);
  if (match) {
    const m = months[match[1].toLowerCase().slice(0, 3)];
    let y = match[2];
    if (y.length === 2) y = "20" + y;
    if (m && y) return `${y}-${m}`;
  }
  return s;
}

function resolveAcSheetId_(providedId) {
  if (providedId && String(providedId).trim() !== REPORTING_CONTROL_SHEET_ID) {
    return String(providedId).trim();
  }
  return process.env.AUTOMATION_COMMANDER_SHEET_ID || DEFAULT_AC_SHEET_ID;
}

export const DEFAULT_CHART_REFS = [
  { code: "[MonthSnapshot]", range: "C31:J47", label: "Month snapshot" },
  { code: "[BusinessPerformance]", range: "U106:AA137", label: "Business performance" },
  { code: "[QuarterOutcome]", range: "U202:AA224", label: "Quarter outcome" },
  { code: "[QuarterSnapshot]", range: "C231:J243", label: "Quarter snapshot" },
  { code: "[Overheads20]", range: "AB371:AG391", label: "Overheads 20" },
  { code: "[Overheads30]", range: "AB371:AG401", label: "Overheads 30" },
  { code: "[Overheads40]", range: "AB371:AG411", label: "Overheads 40" },
  { code: "[Overheads60]", range: "AB371:AG431", label: "Overheads 60" },
  { code: "[CurrMonth]", range: "U502:AA533", label: "Current month" },
  { code: "[PerfYTD]", range: "A544:T574", label: "Performance YTD" },
  { code: "[FYForecast]", range: "A643:T674", label: "FY forecast" },
  { code: "[NextFYForecast]", range: "AH643:AV674", label: "Next FY forecast" },
  { code: "[Targets]", range: "A789:M797", label: "Targets" },
  { code: "[Cashflow]", range: "A831:H843", label: "Cashflow" },
  { code: "[Bookings3]", range: "A1016:C1016", label: "Bookings 3m" },
  { code: "[Bookings6]", range: "A983:B983", label: "Bookings 6m" },
  { code: "[Bookings12]", range: "A954:C954", label: "Bookings 12m" },
  { code: "[Pipeline3]", range: "A1143:D1143", label: "Pipeline 3m" },
  { code: "[Pipeline6]", range: "A1112:D1112", label: "Pipeline 6m" },
  { code: "[Pipeline12]", range: "A1081:D1081", label: "Pipeline 12m" },
  { code: "[Util10]", range: "A1223:J1234", label: "Utilisation 10" },
  { code: "[Util15]", range: "A1223:J1239", label: "Utilisation 15" },
  { code: "[Util20]", range: "A1223:J1244", label: "Utilisation 20" }
];

const EOM_REPORTING_STATE_KEY = "eom_reporting_control_state";

function extractDriveResourceIdLocal_(urlOrId) {
  if (!urlOrId) return "";
  const s = String(urlOrId).trim();
  if (/^sb-(?:master|client|recon)-[a-z0-9_-]+$/i.test(s)) return s;
  const folderMatch = s.match(/\/folders\/([a-zA-Z0-9-_]+)/);
  if (folderMatch) return folderMatch[1];
  const fileMatch = s.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (fileMatch) return fileMatch[1];
  const idMatch = s.match(/([a-zA-Z0-9-_]{25,})/);
  return idMatch ? idMatch[1] : "";
}

/**
 * Loads the unified EoM Reporting Control state from Supabase `public.system_config`
 * (`key = 'eom_reporting_control_state'`). If not yet seeded in Supabase, performs a one-time
 * automatic migration from the legacy Reporting Control & Client Version Tracker spreadsheets.
 */
export async function getEomReportingControlState(sheets) {
  const sb = getSupabaseAdmin();
  if (sb) {
    try {
      const { data: cfgRow, error } = await sb
        .from("system_config")
        .select("value")
        .eq("key", EOM_REPORTING_STATE_KEY)
        .maybeSingle();
      if (!error && cfgRow?.value && typeof cfgRow.value === "object" && cfgRow.value.seededAt) {
        return cfgRow.value;
      }
    } catch (err) {
      console.warn("[getEomReportingControlState] Supabase read note:", err.message);
    }
  }

  // One-time seed from legacy Reporting Control & Client Version Tracker spreadsheets
  const state = {
    seededAt: new Date().toISOString(),
    systemWebAppUrl: process.env.REPORTING_WEBAPP_URL || DEFAULT_REPORTING_WEBAPP_URL,
    configsByClient: {},
    chartRefs: [...DEFAULT_CHART_REFS],
    reportsLogByClient: {},
    narrativeDrafts: {},
  };

  if (sheets) {
    try {
      const trackerResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: CLIENT_VERSION_TRACKER_SHEET_ID,
          range: "Clients!A2:BA100",
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      (trackerResp.data.values || []).forEach((row) => {
        const cName = String(row[0] || "").trim();
        const folder = String(row[52] || "").trim();
        if (cName && folder) {
          state.configsByClient[cName] = {
            ...(state.configsByClient[cName] || {}),
            folderUrl: folder,
          };
        }
      });
    } catch (_) { }

    try {
      const batchResp = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: REPORTING_CONTROL_SHEET_ID,
          ranges: [
            "EomReportingConfig!A2:I500",
            "ChartRefs!A1:C100",
            "ReportsLog!A1:Z100",
            "RepControl!A5:BZ100",
            "EomNarrativeDrafts!A2:F500",
          ],
          valueRenderOption: "FORMATTED_VALUE",
        })
      );

      const configRows = batchResp.data.valueRanges?.[0]?.values || [];
      const chartRefsRows = batchResp.data.valueRanges?.[1]?.values || [];
      const logRows = batchResp.data.valueRanges?.[2]?.values || [];
      const repRows = batchResp.data.valueRanges?.[3]?.values || [];
      const draftRows = batchResp.data.valueRanges?.[4]?.values || [];

      configRows.forEach((r) => {
        const cName = String(r[0] || "").trim();
        if (!cName) return;
        if (cName === "__SYSTEM__") {
          if (r[5]) state.systemWebAppUrl = String(r[5]).trim();
          return;
        }
        let overheadFinalisedByMonth = {};
        if (r[7]) {
          try {
            const parsed = JSON.parse(String(r[7]));
            if (parsed && typeof parsed === "object") overheadFinalisedByMonth = parsed;
          } catch (_) { }
        }
        let narrativeStatusByMonth = {};
        if (r[8]) {
          try {
            const parsed = JSON.parse(String(r[8]));
            if (parsed && typeof parsed === "object") narrativeStatusByMonth = parsed;
          } catch (_) { }
        }
        const prev = state.configsByClient[cName] || {};
        state.configsByClient[cName] = {
          ...prev,
          emailTo: r[1] || prev.emailTo || "",
          emailSubj: r[2] || prev.emailSubj || "",
          emailBody: r[3] || prev.emailBody || "",
          folderUrl: r[4] || prev.folderUrl || "",
          webAppUrl: r[5] || prev.webAppUrl || "",
          updatedAt: r[6] || prev.updatedAt || "",
          overheadFinalisedByMonth,
          narrativeStatusByMonth,
        };
      });

      repRows.forEach((r) => {
        const cName = String(r[0] || "").trim();
        if (!cName || cName === "Client") return;
        const prev = state.configsByClient[cName] || {};
        const repFolder = String(r[32] || "").trim();
        const repRecon = extractSheetIdFromUrl(r[34]) || "";
        const repEmailTo = String(r[66] || "").trim();
        const repEmailSubj = String(r[67] || "").trim();
        const repEmailBody = String(r[68] || "").trim();
        state.configsByClient[cName] = {
          ...prev,
          folderUrl: prev.folderUrl || repFolder || "",
          reconSheetId: prev.reconSheetId || repRecon || "",
          emailTo: prev.emailTo || repEmailTo || "",
          emailSubj: prev.emailSubj || repEmailSubj || "",
          emailBody: prev.emailBody || repEmailBody || "",
        };
      });

      const parsedRefs = [];
      chartRefsRows.forEach((r) => {
        const code = String(r[0] || "").trim();
        const range = String(r[1] || "").trim();
        const label = String(r[2] || "").trim();
        if (!code || !range || code === "Chart code" || code === "Speaker notes code") return;
        parsedRefs.push({ code, range, label: label || code.replace(/^\[|\]$/g, "") });
      });
      if (parsedRefs.length > 0) {
        state.chartRefs = parsedRefs;
      }

      const headerRow = logRows[0] || [];
      const colMonthKeys = headerRow.map((h, i) => (i === 0 ? "" : parseHeaderToMonthKey_(h)));
      for (let r = 1; r < logRows.length; r++) {
        const row = logRows[r] || [];
        const cName = String(row[0] || "").trim();
        if (!cName) continue;
        state.reportsLogByClient[cName] = [];
        for (let c = 1; c < row.length; c++) {
          const url = String(row[c] || "").trim();
          const mKey = colMonthKeys[c];
          if (url && mKey) {
            state.reportsLogByClient[cName].push({
              month: mKey,
              reportUrl: url,
              reportName: `${cName} Management Report (${headerRow[c] || mKey})`,
              createdAt: "",
            });
          }
        }
      }

      draftRows.forEach((r) => {
        const cName = String(r[0] || "").trim();
        const mKey = String(r[1] || "").trim();
        if (!cName || !mKey) return;
        let draftsBySlide = {};
        if (r[4]) {
          try {
            draftsBySlide = JSON.parse(String(r[4])) || {};
          } catch (_) { }
        }
        state.narrativeDrafts[`${cName.toLowerCase()}::${mKey}`] = {
          clientName: cName,
          reportMonthKey: mKey,
          presentationId: r[2] || "",
          status: r[3] || "drafted",
          draftsBySlide,
          updatedAt: r[5] || "",
        };
      });
    } catch (seedErr) {
      console.warn("[getEomReportingControlState] Seed note:", seedErr.message);
    }
  }

  await saveEomReportingControlState(state);
  return state;
}

export async function saveEomReportingControlState(state) {
  const sb = getSupabaseAdmin();
  if (!sb || !state) return false;
  try {
    await sb.from("system_config").upsert(
      {
        key: EOM_REPORTING_STATE_KEY,
        value: {
          ...state,
          seededAt: state.seededAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        updated_at: new Date().toISOString(),
      },
      { onConflict: "key" }
    );
    return true;
  } catch (err) {
    console.warn("[saveEomReportingControlState] Supabase write note:", err.message);
    return false;
  }
}

function findClientKeyCaseInsensitive_(objMap, clientName) {
  const cleaned = String(clientName || "").trim();
  if (!cleaned || FORBIDDEN_ALLOWLIST_KEYS.has(cleaned.toLowerCase())) return "";
  if (!objMap || typeof objMap !== "object") return cleaned;
  const target = cleaned.toLowerCase();
  const found = Object.keys(objMap).find(
    (k) =>
      Object.prototype.hasOwnProperty.call(objMap, k) &&
      !FORBIDDEN_ALLOWLIST_KEYS.has(k.toLowerCase()) &&
      k.trim().toLowerCase() === target
  );
  return found || cleaned;
}

/**
 * Legacy compatibility no-op (state now lives in Supabase system_config)
 */
export async function ensureEomReportingTabs_(sheets, spreadsheetId = REPORTING_CONTROL_SHEET_ID) {
  return;
}

/**
 * Loads all reporting control clients, configuration, chart references, and latest presentations
 * directly from Supabase (`eom_reporting_control_state` + `clients`).
 */
export async function handleEomGetReportingData(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { eomMonthKey, reportMonthKey } = req.body;
  const targetReportMonth = reportMonthKey || eomMonthKey;

  try {
    const [clientsData, state] = await Promise.all([
      getAllClients(sheets, { isAdmin: true }, false),
      getEomReportingControlState(sheets),
    ]);
    const clientsArray = clientsData.clientsArray || [];
    const configMap = state.configsByClient || {};
    const logsByClient = state.reportsLogByClient || {};
    const systemWebAppUrl = state.systemWebAppUrl || process.env.REPORTING_WEBAPP_URL || DEFAULT_REPORTING_WEBAPP_URL;
    const chartRefs = Array.isArray(state.chartRefs) && state.chartRefs.length > 0 ? state.chartRefs : DEFAULT_CHART_REFS;

    const clients = clientsArray.map((c) => {
      const name = c.clientName;
      const confKey = findClientKeyCaseInsensitive_(configMap, name);
      const logKey = findClientKeyCaseInsensitive_(logsByClient, name);
      const conf = configMap[confKey] || {};
      const folderUrl = conf.folderUrl || c.mgmtReportsFolderUrl || "";
      const history = logsByClient[logKey] || [];
      const monthReport = history.find((h) => h.month === targetReportMonth) || null;
      const latestReport = monthReport || history[0] || null;

      const overheadFinalisedByMonth = conf.overheadFinalisedByMonth || {};
      const overheadFinalisedAt = targetReportMonth ? overheadFinalisedByMonth[targetReportMonth] || null : null;
      const narrativeStatusByMonth = conf.narrativeStatusByMonth || {};
      const narrativeStatusForMonth = targetReportMonth ? narrativeStatusByMonth[targetReportMonth] || null : null;

      const normKey = String(
        c.normalizedKey || String(name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")
      ).trim();
      const synthesizedClientId =
        c.clientSheetId ||
        (c.clientMode === "supabase" && normKey ? `sb-client-${normKey}` : "");
      const synthesizedMasterId =
        c.masterSheetId ||
        (c.masterMode === "supabase" && normKey ? `sb-master-${normKey}` : "");

      return {
        clientName: name,
        clientSheetId: synthesizedClientId,
        masterSheetId: synthesizedMasterId,
        reconSheetId: conf.reconSheetId || c.reconSheetId || "",
        masterSheetUrl: synthesizedMasterId && !String(synthesizedMasterId).startsWith("sb-") ? `https://docs.google.com/spreadsheets/d/${synthesizedMasterId}/edit` : "",
        clientSheetUrl: synthesizedClientId && !String(synthesizedClientId).startsWith("sb-") ? `https://docs.google.com/spreadsheets/d/${synthesizedClientId}/edit` : "",
        folderUrl,
        hasDeckConfigured: !!folderUrl,
        emailTo: conf.emailTo || "",
        emailSubj: conf.emailSubj || "End of month queries",
        emailBody: conf.emailBody || "",
        webAppUrl: conf.webAppUrl || systemWebAppUrl || "",
        latestReport,
        reportHistory: history,
        overheadFinalisedByMonth,
        overheadFinalisedAt,
        isOverheadFinalised: Boolean(overheadFinalisedAt),
        narrativeStatusByMonth,
        narrativeStatusForMonth,
      };
    });

    return res.status(200).json({
      success: true,
      clients,
      systemWebAppUrl,
      chartRefs,
    });
  } catch (err) {
    console.error("❌ handleEomGetReportingData error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

const FORBIDDEN_ALLOWLIST_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normalizeClientAllowlistKey_(name) {
  const key = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!key || FORBIDDEN_ALLOWLIST_KEYS.has(key)) return "";
  return key;
}

function extractRealDriveId_(urlOrId) {
  const id = extractDriveResourceIdLocal_(urlOrId);
  if (!id || /^sb-/i.test(id)) return "";
  return id;
}

function addEmailsToSet_(rawEmails, targetSet) {
  if (!rawEmails) return;
  String(rawEmails)
    .split(/[,;\n]/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))
    .forEach((email) => targetSet.add(email));
}

/**
 * Returns authoritative per-client reporting allowlists from Supabase (`clients` + `eom_reporting_control_state`)
 * for the Reporting Control Apps Script Web App (`EMAIL`, `COPY_DECK`, `APPLY_NARRATIVE`, `GENERATE`, `UPDATE`).
 */
export async function handleEomGetReportingAllowlists(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!req.isReportingAuthorized && !req.isCronAuthorized && !sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Forbidden." });
  }

  try {
    const [clientsData, state] = await Promise.all([
      getAllClients(sheets, { isAdmin: true }, false),
      getEomReportingControlState(sheets),
    ]);

    const byClient = Object.create(null);
    const getOrCreate_ = (clientName) => {
      const key = normalizeClientAllowlistKey_(clientName);
      if (!key) return null;
      if (!byClient[key]) {
        byClient[key] = {
          masterIds: new Set(),
          reconIds: new Set(),
          folderIds: new Set(),
          presentationIds: new Set(),
          allowedEmails: new Set(),
        };
      }
      return byClient[key];
    };

    for (const c of clientsData?.clientsArray || []) {
      const entry = getOrCreate_(c?.clientName);
      if (!entry) continue;
      const mId = extractRealDriveId_(c.masterSheetId);
      if (mId) entry.masterIds.add(mId);
      const rId = extractRealDriveId_(c.reconSheetId);
      if (rId) entry.reconIds.add(rId);
      const fId = extractRealDriveId_(c.mgmtReportsFolderUrl);
      if (fId) entry.folderIds.add(fId);
    }

    for (const [cName, conf] of Object.entries(state?.configsByClient || {})) {
      if (cName === "__SYSTEM__" || !conf || typeof conf !== "object") continue;
      const entry = getOrCreate_(cName);
      if (!entry) continue;
      addEmailsToSet_(conf.emailTo, entry.allowedEmails);
      const fId = extractRealDriveId_(conf.folderUrl);
      if (fId) entry.folderIds.add(fId);
      const rId = extractRealDriveId_(conf.reconSheetId);
      if (rId) entry.reconIds.add(rId);
    }

    for (const [cName, history] of Object.entries(state?.reportsLogByClient || {})) {
      const entry = getOrCreate_(cName);
      if (!entry) continue;
      for (const item of Array.isArray(history) ? history : []) {
        const pId = extractRealDriveId_(item?.reportUrl);
        if (pId) entry.presentationIds.add(pId);
      }
    }

    for (const draft of Object.values(state?.narrativeDrafts || {})) {
      if (!draft?.clientName) continue;
      const entry = getOrCreate_(draft.clientName);
      if (!entry) continue;
      const pId = extractRealDriveId_(draft.presentationId);
      if (pId) entry.presentationIds.add(pId);
    }

    const serialized = Object.create(null);
    for (const key of Object.keys(byClient)) {
      if (FORBIDDEN_ALLOWLIST_KEYS.has(key)) continue;
      const e = byClient[key];
      serialized[key] = {
        masterIds: Array.from(e.masterIds),
        reconIds: Array.from(e.reconIds),
        folderIds: Array.from(e.folderIds),
        presentationIds: Array.from(e.presentationIds),
        allowedEmails: Array.from(e.allowedEmails),
      };
    }

    return res.status(200).json({ success: true, byClient: serialized });
  } catch (err) {
    console.error("❌ handleEomGetReportingAllowlists error:", err);
    return res.status(500).json({ success: false, error: "Failed to load reporting allowlists." });
  }
}

/**
 * Verifies a Google Slides presentation ID belongs to the target client via
 * reportsLog / narrativeDrafts allowlists or Drive folder parent verification.
 * Fails closed if the presentation cannot be proven to belong to `clientName`.
 */
export async function assertPresentationOwnedByClient_({
  sheets = null,
  drive = null,
  clientName = "",
  presentationId = "",
  preloadedState = null,
  preloadedClientsData = null,
} = {}) {
  const cleanPresId = extractRealDriveId_(presentationId);
  if (!cleanPresId || !/^[a-zA-Z0-9_-]{15,128}$/.test(cleanPresId)) {
    return { ok: false, error: "Invalid presentation ID." };
  }
  const cleanClient = normalizeClientAllowlistKey_(clientName);
  if (!cleanClient) {
    return { ok: false, error: "Invalid client name." };
  }

  const [state, clientsData] = await Promise.all([
    preloadedState ? Promise.resolve(preloadedState) : getEomReportingControlState(sheets),
    preloadedClientsData ? Promise.resolve(preloadedClientsData) : getAllClients(sheets, { isAdmin: true }, false),
  ]);

  const allowedPresentationIds = new Set();
  const allowedFolderIds = new Set();

  for (const c of clientsData?.clientsArray || []) {
    if (normalizeClientAllowlistKey_(c?.clientName) !== cleanClient) continue;
    const fId = extractRealDriveId_(c.mgmtReportsFolderUrl);
    if (fId) allowedFolderIds.add(fId);
  }

  for (const [cName, conf] of Object.entries(state?.configsByClient || {})) {
    if (cName === "__SYSTEM__" || !conf || typeof conf !== "object") continue;
    if (normalizeClientAllowlistKey_(cName) !== cleanClient) continue;
    const fId = extractRealDriveId_(conf.folderUrl);
    if (fId) allowedFolderIds.add(fId);
  }

  for (const [cName, history] of Object.entries(state?.reportsLogByClient || {})) {
    if (normalizeClientAllowlistKey_(cName) !== cleanClient) continue;
    for (const item of Array.isArray(history) ? history : []) {
      const pId = extractRealDriveId_(item?.reportUrl);
      if (pId) allowedPresentationIds.add(pId);
    }
  }

  for (const draft of Object.values(state?.narrativeDrafts || {})) {
    if (!draft?.clientName || normalizeClientAllowlistKey_(draft.clientName) !== cleanClient) continue;
    const pId = extractRealDriveId_(draft.presentationId);
    if (pId) allowedPresentationIds.add(pId);
  }

  if (allowedPresentationIds.has(cleanPresId)) {
    return { ok: true, presentationId: cleanPresId, verifiedBy: "allowlist" };
  }

  if (allowedFolderIds.size > 0) {
    try {
      const driveClient = drive || (await getDriveClient());
      const fileMeta = await withRetry(() =>
        driveClient.files.get({
          fileId: cleanPresId,
          fields: "id,parents,trashed",
          supportsAllDrives: true,
        })
      );
      if (!fileMeta?.data?.id || fileMeta.data.trashed) {
        return { ok: false, error: "Forbidden: presentation is missing or trashed." };
      }
      const parents = Array.isArray(fileMeta.data.parents) ? fileMeta.data.parents : [];
      if (parents.some((p) => allowedFolderIds.has(p))) {
        return { ok: true, presentationId: cleanPresId, verifiedBy: "drive_folder" };
      }
      // Check 1 ancestor parent hop for nested month/archive subfolders inside the client folder
      for (const pId of parents) {
        if (!/^[a-zA-Z0-9_-]{10,128}$/.test(String(pId || ""))) continue;
        const parentMeta = await withRetry(() =>
          driveClient.files.get({
            fileId: pId,
            fields: "id,parents,trashed",
            supportsAllDrives: true,
          })
        ).catch(() => null);
        const grandParents = Array.isArray(parentMeta?.data?.parents) ? parentMeta.data.parents : [];
        if (parentMeta?.data?.id && !parentMeta.data.trashed && grandParents.some((gp) => allowedFolderIds.has(gp))) {
          return { ok: true, presentationId: cleanPresId, verifiedBy: "drive_subfolder" };
        }
      }
    } catch (driveErr) {
      console.warn(`[assertPresentationOwnedByClient_] Drive check note for ${cleanPresId}:`, driveErr?.message || driveErr);
    }
  }

  return { ok: false, error: "Forbidden: presentation is not authorized for this client." };
}

/**
 * Saves reporting email template, folder, or system web app URL to Supabase `eom_reporting_control_state`
 */
export async function handleEomSaveReportingConfig(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { clientName, emailTo, emailSubj, emailBody, folderUrl, webAppUrl } = req.body;
  const cleanClientName = String(clientName || "").trim();
  if (!cleanClientName || FORBIDDEN_ALLOWLIST_KEYS.has(cleanClientName.toLowerCase())) {
    return res.status(400).json({ success: false, error: "Missing or invalid clientName." });
  }

  try {
    const state = await getEomReportingControlState(sheets);
    const now = new Date().toISOString();

    if (cleanClientName === "__SYSTEM__") {
      if (webAppUrl !== undefined) {
        const lockedUrl = resolveLockedReportingWebAppUrl(webAppUrl);
        if (!lockedUrl) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: System Reporting Web App URL must strictly match the server-configured REPORTING_WEBAPP_URL.",
          });
        }
        state.systemWebAppUrl = lockedUrl;
      }
    } else {
      const cleanedWebAppUrl = webAppUrl !== undefined ? String(webAppUrl).trim() : undefined;
      let nextWebAppUrl = cleanedWebAppUrl;
      if (cleanedWebAppUrl !== undefined && cleanedWebAppUrl !== "") {
        const lockedUrl = resolveLockedReportingWebAppUrl(cleanedWebAppUrl);
        if (!lockedUrl) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: Client Reporting Web App URL must strictly match the server-configured REPORTING_WEBAPP_URL.",
          });
        }
        nextWebAppUrl = lockedUrl;
      }
      if (!state.configsByClient || typeof state.configsByClient !== "object") {
        state.configsByClient = Object.create(null);
      }
      const confKey = findClientKeyCaseInsensitive_(state.configsByClient, cleanClientName);
      if (!confKey || FORBIDDEN_ALLOWLIST_KEYS.has(confKey.toLowerCase())) {
        return res.status(400).json({ success: false, error: "Invalid clientName." });
      }
      const prev = Object.prototype.hasOwnProperty.call(state.configsByClient, confKey)
        ? state.configsByClient[confKey] || {}
        : {};
      state.configsByClient[confKey] = {
        ...prev,
        emailTo: emailTo !== undefined ? emailTo : prev.emailTo || "",
        emailSubj: emailSubj !== undefined ? emailSubj : prev.emailSubj || "",
        emailBody: emailBody !== undefined ? emailBody : prev.emailBody || "",
        folderUrl: folderUrl !== undefined ? folderUrl : prev.folderUrl || "",
        webAppUrl: nextWebAppUrl !== undefined ? nextWebAppUrl : prev.webAppUrl || "",
        updatedAt: now,
      };
    }

    await saveEomReportingControlState(state);
    return res.status(200).json({ success: true, clientName: cleanClientName });
  } catch (err) {
    console.error("❌ handleEomSaveReportingConfig error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * Saves (creates or updates) a chart and table reference in Supabase `eom_reporting_control_state`
 */
export async function handleEomSaveChartRef(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { code, range, label, originalCode } = req.body;
  if (!code || !range) {
    return res.status(400).json({ success: false, error: "Both code and range are required." });
  }

  const rawCode = String(code).trim();
  const cleanCode = rawCode.startsWith("[") && rawCode.endsWith("]") ? rawCode : `[${rawCode.replace(/^\[+|\]+$/g, "")}]`;
  const cleanRange = String(range).trim();
  const parsedRange = /^(?:MgmtRep!)?[A-Z]{1,3}\d{1,5}:[A-Z]{1,3}\d{1,5}$/i.test(cleanRange)
    ? parseA1RangeCoords(cleanRange)
    : null;
  if (!parsedRange || parsedRange.endRow0 < parsedRange.startRow0 || parsedRange.endCol0 < parsedRange.startCol0) {
    return res.status(400).json({ success: false, error: "Range must be a valid MgmtRep A1 cell range (e.g. C31:J47)." });
  }
  const cleanLabel = String(label || "").trim() || cleanCode.replace(/^\[|\]$/g, "");

  try {
    const state = await getEomReportingControlState(sheets);
    const refs = Array.isArray(state.chartRefs) ? [...state.chartRefs] : [...DEFAULT_CHART_REFS];
    const lookupCode = originalCode || cleanCode;
    const existingIdx = refs.findIndex((r) => String(r.code || "").trim() === lookupCode);

    const newItem = { code: cleanCode, range: cleanRange, label: cleanLabel };
    if (existingIdx !== -1) {
      refs[existingIdx] = newItem;
    } else {
      refs.push(newItem);
    }

    state.chartRefs = refs;
    await saveEomReportingControlState(state);

    return res.status(200).json({
      success: true,
      message: `Reference ${cleanCode} saved successfully.`,
      chartRef: newItem,
    });
  } catch (err) {
    console.error("❌ handleEomSaveChartRef error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * Deletes a chart and table reference from Supabase `eom_reporting_control_state`
 */
export async function handleEomDeleteChartRef(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { code } = req.body;
  if (!code) {
    return res.status(400).json({ success: false, error: "Missing code to delete." });
  }

  try {
    const state = await getEomReportingControlState(sheets);
    const refs = Array.isArray(state.chartRefs) ? [...state.chartRefs] : [...DEFAULT_CHART_REFS];
    const targetIdx = refs.findIndex((r) => String(r.code || "").trim() === code);
    if (targetIdx === -1) {
      return res.status(404).json({ success: false, error: `Reference ${code} not found.` });
    }
    refs.splice(targetIdx, 1);
    state.chartRefs = refs;
    await saveEomReportingControlState(state);

    return res.status(200).json({ success: true, message: `Reference ${code} deleted successfully.` });
  } catch (err) {
    console.error("❌ handleEomDeleteChartRef error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export function isValidGoogleScriptUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/.test(url.trim());
}

/**
 * Resolves the canonical Reporting Web App URL from server environment configuration.
 * Rejects any caller-supplied override that does not strictly match the canonical URL.
 */
export function resolveLockedReportingWebAppUrl(requestedUrl = "") {
  const canonical = String(process.env.REPORTING_WEBAPP_URL || DEFAULT_REPORTING_WEBAPP_URL || "").trim();
  if (!canonical || !isValidGoogleScriptUrl(canonical)) return "";
  const requested = String(requestedUrl || "").trim();
  if (requested && requested !== canonical) {
    return "";
  }
  return canonical;
}

/**
 * Posts JSON to a locked Google Apps Script Web App URL with redirect:"manual".
 * Only follows GAS ContentService GET echoes on script.googleusercontent.com without secrets.
 */
export async function postGasWebAppLocked_(targetUrl, payload) {
  return await postGasWebAppLocked(targetUrl, payload);
}

/**
 * Proxies a PING test to the GAS Reporting Web App from the backend to prevent browser CORS blocks
 */
export async function handleEomTestReportingWebApp(req, res) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { webAppUrl } = req.body || {};
  const cleanUrl = String(webAppUrl || "").trim();
  if (!cleanUrl) {
    return res.status(400).json({ success: false, error: "Missing Web App URL to test." });
  }

  if (!isValidGoogleScriptUrl(cleanUrl)) {
    return res.status(400).json({
      success: false,
      error: "Invalid Web App URL: Target URL must strictly be a Google Apps Script Web App ending with /exec."
    });
  }

  const lockedUrl = resolveLockedReportingWebAppUrl(cleanUrl);
  if (!lockedUrl) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Reporting Web App URL does not match the server-configured canonical endpoint."
    });
  }

  try {
    const candidateSecrets = [
      (process.env.REPORTING_WEBAPP_SECRET || "").trim(),
    ].filter(Boolean);
    if (candidateSecrets.length === 0) {
      return res.status(500).json({
        success: false,
        error: "Reporting Web App secret is not configured on the server."
      });
    }
    let gasResp = null;
    let gasText = "";
    let gasData = null;
    for (const secret of candidateSecrets) {
      gasResp = await postGasWebAppLocked_(lockedUrl, { action: "PING", secret });
      gasText = await gasResp.text();
      gasData = null;
      try { gasData = JSON.parse(gasText); } catch (e) { }
      if (!gasData || gasData.success || !String(gasData.error || "").includes("Invalid secret token")) {
        break;
      }
    }

    if (!gasData) {
      return res.status(200).json({
        success: false,
        error: `Server returned HTTP ${gasResp.status} (${gasText.slice(0, 100).replace(/<[^>]*>/g, '').trim() || 'non-JSON response'}).`
      });
    }

    if (!gasData.success) {
      return res.status(200).json({
        success: false,
        error: gasData.error || "Web App returned failure."
      });
    }

    return res.status(200).json({
      success: true,
      message: gasData.message || "Connection successful!"
    });
  } catch (err) {
    return res.status(200).json({
      success: false,
      error: `Connection error: ${err.message}`
    });
  }
}

function colIdxToLetter_(idx) {
  let letter = "";
  let n = idx;
  while (n >= 0) {
    letter = String.fromCharCode((n % 26) + 65) + letter;
    n = Math.floor(n / 26) - 1;
  }
  return letter;
}

function formatMonthKeyShort_(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || "";
  const [y, m] = monthKey.split("-").map(Number);
  const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mStr = shortMonths[m - 1] || "Jan";
  const yStr = String(y).slice(-2);
  return `${mStr} ${yStr}`;
}

/**
 * Updates the ReportsLog history in Supabase `eom_reporting_control_state`
 */
async function updateReportsLogMatrix_(sheets, rcId, clientName, reportUrl, effectiveReportMonth) {
  if (!clientName || !reportUrl || !effectiveReportMonth) return;
  try {
    const state = await getEomReportingControlState(sheets);
    if (!state.reportsLogByClient || typeof state.reportsLogByClient !== "object") {
      state.reportsLogByClient = Object.create(null);
    }
    const logKey = findClientKeyCaseInsensitive_(state.reportsLogByClient, clientName);
    if (!logKey || FORBIDDEN_ALLOWLIST_KEYS.has(logKey.toLowerCase())) return;
    const existingList = Object.prototype.hasOwnProperty.call(state.reportsLogByClient, logKey)
      ? state.reportsLogByClient[logKey]
      : [];
    const list = Array.isArray(existingList) ? [...existingList] : [];
    const shortHeader = formatMonthKeyShort_(effectiveReportMonth);
    const entry = {
      month: effectiveReportMonth,
      reportUrl,
      reportName: `${clientName} Management Report (${shortHeader || effectiveReportMonth})`,
      createdAt: new Date().toISOString(),
    };
    const existingIdx = list.findIndex((item) => item.month === effectiveReportMonth);
    if (existingIdx !== -1) {
      list[existingIdx] = entry;
    } else {
      list.unshift(entry);
    }
    list.sort((a, b) => String(b.month || "").localeCompare(String(a.month || "")));
    state.reportsLogByClient[logKey] = list;
    await saveEomReportingControlState(state);
  } catch (err) {
    console.warn(`[updateReportsLogMatrix_] Note for ${clientName}:`, err.message);
  }
}

/**
 * Native replacement for `updateReconTab` in `reporting-control/Code.gs`:
 * Ensures the `yyMM` tab exists on the client's Recon Sheet by duplicating `Template`,
 * moving it to index 1, setting A1 to `${reportMonthKey}-01`, and formatting A1 as `mmm yy`.
 */
export async function updateReconTabNative_(sheets, reconSheetId, reportMonthKey, clientName = "") {
  const cleanReconId = extractDriveResourceIdLocal_(reconSheetId);
  if ((!cleanReconId && !clientName) || !reportMonthKey || !/^\d{4}-\d{2}$/.test(reportMonthKey)) return;
  try {
    const [yStr, mStr] = reportMonthKey.split("-");
    const targetTabName = `${yStr.slice(-2)}${mStr}`;
    const rawDate = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, 1));
    const { ensureReconTabExistsDirect } = await import("./relationalReconService.js");
    const directRes = await ensureReconTabExistsDirect({
      reconSheetId: cleanReconId,
      targetCode: targetTabName,
      rawDate,
      clientName: clientName || "Client",
    });
    if (directRes?.handled) {
      return;
    }

    const supaCtx = await resolveSupabaseSheetContext({
      clientName,
      spreadsheetId: cleanReconId,
    }).catch(() => null);
    if (!cleanReconId || /^sb-/i.test(cleanReconId) || supaCtx?.gridStorageRetired) {
      return;
    }

    const activeSheets = sheets || (await getSheetsClient());
    const meta = await withRetry(() =>
      activeSheets.spreadsheets.get({
        spreadsheetId: cleanReconId,
        fields: "sheets.properties(sheetId,title,index)",
      })
    );
    const allSheets = meta.data.sheets || [];
    if (allSheets.some((s) => s.properties?.title === targetTabName)) {
      return; // Tab already exists
    }
    const templateSheet = allSheets.find((s) => s.properties?.title === "Template");
    if (!templateSheet) return;

    const copyResp = await withRetry(() =>
      activeSheets.spreadsheets.sheets.copyTo({
        spreadsheetId: cleanReconId,
        sheetId: templateSheet.properties.sheetId,
        requestBody: { destinationSpreadsheetId: cleanReconId },
      })
    );
    const newSheetId = copyResp.data.sheetId;

    await withRetry(() =>
      activeSheets.spreadsheets.batchUpdate({
        spreadsheetId: cleanReconId,
        requestBody: {
          requests: [
            {
              updateSheetProperties: {
                properties: {
                  sheetId: newSheetId,
                  title: targetTabName,
                  index: 0,
                },
                fields: "title,index",
              },
            },
            {
              repeatCell: {
                range: {
                  sheetId: newSheetId,
                  startRowIndex: 0,
                  endRowIndex: 1,
                  startColumnIndex: 0,
                  endColumnIndex: 1,
                },
                cell: {
                  userEnteredFormat: {
                    numberFormat: { type: "DATE", pattern: "mmm yy" },
                  },
                },
                fields: "userEnteredFormat.numberFormat",
              },
            },
          ],
        },
      })
    );

    await withRetry(() =>
      activeSheets.spreadsheets.values.update({
        spreadsheetId: cleanReconId,
        range: `'${targetTabName}'!A1`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [[`${reportMonthKey}-01`]] },
      })
    );
  } catch (err) {
    console.warn(`[updateReconTabNative_] Note for ${cleanReconId || clientName}:`, err.message);
  }
}

/**
 * Resolves the target Google Slides presentation for UPDATE or creates it from the previous
 * month's presentation for GENERATE (trying Drive API `files.copy` first and falling back
 * to the lightweight sheetless GAS `COPY_DECK` helper when personal My Drive quota applies).
 */
async function resolveOrCreateClientPresentation_({
  drive,
  clientName,
  folderUrl,
  reportMonthKey,
  mode,
  isFirstBatch,
  state,
  targetWebAppUrl,
  candidateSecrets,
}) {
  const folderId = extractRealDriveId_(folderUrl);
  if (!folderId) {
    throw new Error(`Missing Management Reports folder URL for ${clientName}.`);
  }

  const nowUtc = new Date();
  const fallbackYm = `${nowUtc.getUTCFullYear()}-${String(nowUtc.getUTCMonth() + 1).padStart(2, "0")}`;
  const validMonthKey = /^\d{4}-\d{2}$/.test(String(reportMonthKey || "")) ? String(reportMonthKey) : fallbackYm;
  const [yNum, mNum] = validMonthKey.split("-").map(Number);
  const prevY = mNum === 1 ? yNum - 1 : yNum;
  const prevM = mNum === 1 ? 12 : mNum - 1;
  const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const targetCode = `${String(yNum).slice(-2)}${String(mNum).padStart(2, "0")}`;
  const templateCode = `${String(prevY).slice(-2)}${String(prevM).padStart(2, "0")}`;
  const targetFileStr = `${shortMonths[mNum - 1]} ${String(yNum).slice(-2)}`;
  const templateFileStr = `${shortMonths[prevM - 1]} ${String(prevY).slice(-2)}`;
  const targetCompactStr = `${shortMonths[mNum - 1]}${String(yNum).slice(-2)}`;
  const templateCompactStr = `${shortMonths[prevM - 1]}${String(prevY).slice(-2)}`;

  const listResp = await withRetry(() =>
    drive.files.list({
      q: `'${folderId}' in parents and mimeType = 'application/vnd.google-apps.presentation' and trashed = false`,
      fields: "files(id, name, webViewLink, modifiedTime)",
      orderBy: "name desc, modifiedTime desc",
      pageSize: 50,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    })
  );
  const files = listResp.data.files || [];

  const existingTargetFile = files.find((f) => String(f.name || "").includes(targetCode));

  if (mode === "UPDATE" || !isFirstBatch) {
    if (existingTargetFile) {
      return {
        presentationId: existingTargetFile.id,
        reportUrl: existingTargetFile.webViewLink || `https://docs.google.com/presentation/d/${existingTargetFile.id}/edit`,
        reportName: existingTargetFile.name,
      };
    }
    const logKey = findClientKeyCaseInsensitive_(state?.reportsLogByClient, clientName);
    const logHit = (state?.reportsLogByClient?.[logKey] || []).find((h) => h.month === reportMonthKey);
    const logPresId = extractRealDriveId_(logHit?.reportUrl);
    if (logPresId) {
      return {
        presentationId: logPresId,
        reportUrl: logHit.reportUrl,
        reportName: logHit.reportName || `${clientName} Management Report (${targetFileStr})`,
      };
    }
    throw new Error(`No existing presentation containing "${targetCode}" found in folder for ${clientName}.`);
  }

  // mode === "GENERATE" on first batch:
  if (existingTargetFile) {
    return {
      presentationId: existingTargetFile.id,
      reportUrl: existingTargetFile.webViewLink || `https://docs.google.com/presentation/d/${existingTargetFile.id}/edit`,
      reportName: existingTargetFile.name,
    };
  }

  let templateFile = files.find((f) => String(f.name || "").includes(templateCode));
  if (!templateFile) {
    templateFile = files.find((f) => /\b2\d(0[1-9]|1[0-2])\b/.test(String(f.name || ""))) || files[0];
  }
  if (!templateFile) {
    throw new Error(`No template presentation (${templateCode}) found in folder for ${clientName}.`);
  }

  const rawTplName = String(templateFile.name || `${clientName} ${targetCode} Management Report ${targetCompactStr}`);
  const actualCodeMatch = rawTplName.match(/\b(2\d(?:0[1-9]|1[0-2]))\b/);
  let sourceCode = templateCode;
  let sourceFileStr = templateFileStr;
  let sourceCompactStr = templateCompactStr;
  if (actualCodeMatch && actualCodeMatch[1] !== templateCode) {
    sourceCode = actualCodeMatch[1];
    const srcM = Number(sourceCode.slice(2, 4));
    const srcY2 = sourceCode.slice(0, 2);
    if (srcM >= 1 && srcM <= 12) {
      sourceFileStr = `${shortMonths[srcM - 1]} ${srcY2}`;
      sourceCompactStr = `${shortMonths[srcM - 1]}${srcY2}`;
    }
  }
  const sourceYm = /^\d{4}$/.test(sourceCode) ? `20${sourceCode.slice(0, 2)}-${sourceCode.slice(2, 4)}` : "";
  const newName = rawTplName
    .replace(sourceCode, targetCode)
    .replace(sourceFileStr, targetFileStr)
    .replace(sourceCompactStr, targetCompactStr);

  // 1. Try direct Google Drive API copy first
  try {
    const copyRes = await drive.files.copy({
      fileId: templateFile.id,
      requestBody: {
        name: newName,
        parents: [folderId],
      },
      fields: "id, name, webViewLink",
      supportsAllDrives: true,
    });
    if (copyRes?.data?.id) {
      return {
        presentationId: copyRes.data.id,
        reportUrl: copyRes.data.webViewLink || `https://docs.google.com/presentation/d/${copyRes.data.id}/edit`,
        reportName: copyRes.data.name || newName,
        sourceYm,
      };
    }
  } catch (driveCopyErr) {
    // 2. Fallback to sheetless GAS COPY_DECK action if personal My Drive quota applies
    const lockedWebAppUrl = resolveLockedReportingWebAppUrl(targetWebAppUrl);
    if (lockedWebAppUrl && candidateSecrets?.length > 0) {
      for (const secret of candidateSecrets) {
        try {
          const gasResp = await postGasWebAppLocked_(lockedWebAppUrl, {
            action: "COPY_DECK",
            secret,
            clientName,
            folderId,
            templateFileId: templateFile.id,
            newName,
          });
          const gasData = await gasResp.json();
          if (gasData?.success && gasData.presentationId) {
            return {
              presentationId: gasData.presentationId,
              reportUrl: gasData.reportUrl || `https://docs.google.com/presentation/d/${gasData.presentationId}/edit`,
              reportName: gasData.reportName || newName,
              sourceYm,
            };
          }
          if (gasData && !String(gasData.error || "").includes("Invalid secret token")) {
            break;
          }
        } catch (_) { }
      }
    }
    throw new Error(`Could not duplicate presentation ${templateFile.name}: ${driveCopyErr.message}`);
  }

  throw new Error(`Could not create presentation for ${clientName}.`);
}

/**
 * Executes a reporting action (GENERATE, UPDATE, EMAIL) across target clients.
 * For GENERATE and UPDATE, executes 100% natively via `computeNativeMgmtRepForClient`
 * and `updateGoogleSlidesPresentationNative` without requiring `Reporting Control` or a Google Master Sheet.
 */
export async function handleEomRunReportingAction(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const {
    mode, // "GENERATE" | "UPDATE" | "EMAIL"
    step, // Optional: "PREPARE_MASTER" | "SLIDES_BATCH" | "FINALIZE"
    clients = [],
    eomMonthKey,
    reportMonthKey,
    webAppUrlOverride,
    automationCommanderSheetId,
    chartMapOverride,
    batchIndex = 0,
    clientResults: incomingClientResults,
  } = req.body;

  const acId = resolveAcSheetId_(automationCommanderSheetId);

  if (!mode || !["GENERATE", "UPDATE", "EMAIL"].includes(mode)) {
    return res.status(400).json({ success: false, error: "Invalid action mode. Expected GENERATE, UPDATE, or EMAIL." });
  }

  if (!Array.isArray(clients) || clients.length === 0) {
    return res.status(400).json({ success: false, error: "No clients selected to process." });
  }
  if (clients.length > 100) {
    return res.status(400).json({ success: false, error: "Too many clients in a single request (max 100)." });
  }

  const effectiveReportMonth = reportMonthKey || eomMonthKey;
  const effectiveWorkMonth = eomMonthKey || reportMonthKey;

  try {
    let rawTargetDate = null;
    if (effectiveReportMonth && /^\d{4}-\d{2}$/.test(effectiveReportMonth)) {
      const [y, m] = effectiveReportMonth.split("-").map(Number);
      rawTargetDate = new Date(Date.UTC(y, m - 1, 1));
    } else {
      const now = new Date();
      rawTargetDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    }
    const targetDateFormatted = rawTargetDate.toISOString().slice(0, 10);

    const [state, allClientsData] = await Promise.all([
      getEomReportingControlState(sheets),
      getAllClients(sheets, { isAdmin: true }, false),
    ]);
    const chartRefsList = Array.isArray(state.chartRefs) && state.chartRefs.length > 0 ? state.chartRefs : [...DEFAULT_CHART_REFS];

    // ── STAGE 1: PREPARE_MASTER ────────────────────────────────────────────────
    if (step === "PREPARE_MASTER") {
      let primaryMgmtGrid = null;
      for (let i = 0; i < clients.length; i++) {
        const c = clients[i];
        const computed = await computeNativeMgmtRepForClient({
          sheets,
          clientName: c.clientName,
          clientSheetId: c.clientSheetId,
          masterSheetId: c.masterSheetId,
          reportMonthKey: effectiveReportMonth,
          persistToSupabase: true,
        });
        if (i === 0 && computed?.mgmtGrid) {
          primaryMgmtGrid = computed.mgmtGrid;
        }
      }

      let activeChartRefs = chartRefsList;
      if (primaryMgmtGrid && chartRefsList.length > 0) {
        const templateStyles = await loadMgmtRepTemplateStyles();
        const styledTables = buildNativeStyledTables(primaryMgmtGrid, chartRefsList, templateStyles);
        const filtered = styledTables
          .filter((tbl) => tbl.rows.some((r) => r.some((cell) => String(cell.text || "").trim() !== "")))
          .map((tbl) => ({
            code: tbl.code,
            range: tbl.rangeA1,
            label: tbl.label,
            rowCount: tbl.rowCount,
            colCount: tbl.colCount,
          }));
        if (filtered.length > 0) {
          activeChartRefs = filtered;
        }
      }

      return res.status(200).json({
        success: true,
        step: "PREPARE_MASTER",
        targetDateFormatted,
        totalRefsCount: chartRefsList.length,
        activeChartRefs,
      });
    }

    // ── STAGE 3: FINALIZE ──────────────────────────────────────────────────────
    if (step === "FINALIZE") {
      const resultsToProcess = Array.isArray(incomingClientResults) ? incomingClientResults.slice(0, 100) : [];
      let tasksCompletedCount = 0;

      for (const resItem of resultsToProcess) {
        const cName = resItem.clientName;
        if (resItem.success) {
          if ((mode === "GENERATE" || mode === "UPDATE") && resItem.reportUrl) {
            const ownCheck = await assertPresentationOwnedByClient_({
              sheets,
              clientName: cName,
              presentationId: resItem.reportUrl,
              preloadedState: state,
              preloadedClientsData: allClientsData,
            });
            if (ownCheck.ok) {
              await updateReportsLogMatrix_(sheets, REPORTING_CONTROL_SHEET_ID, cName, resItem.reportUrl, effectiveReportMonth);
            }
            try {
              const done = await autoCompleteTaskByKeyword_(sheets, acId, cName, effectiveWorkMonth, "monthly management report");
              if (done) tasksCompletedCount++;
            } catch (tErr) {
              console.warn(`Task auto-completion note for ${cName}:`, tErr.message);
            }
          } else if (mode === "EMAIL") {
            try {
              const done = await autoCompleteTaskByKeyword_(sheets, acId, cName, effectiveWorkMonth, "data request email");
              if (done) tasksCompletedCount++;
            } catch (tErr) {
              console.warn(`Task auto-completion note for ${cName}:`, tErr.message);
            }
          }
        }
      }

      logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        category: "REPORTING",
        action: mode === "GENERATE" ? "Generated management reports" : mode === "UPDATE" ? "Updated management decks" : "Sent management report email",
        summary: `${mode === "GENERATE" ? "Generated reports" : mode === "UPDATE" ? "Updated decks" : "Drafted emails"} for ${clients.map((c) => c.clientName).join(", ")} (Report: ${effectiveReportMonth}, Cycle: ${effectiveWorkMonth})`,
        details: { mode, reportMonthKey: effectiveReportMonth, eomMonthKey: effectiveWorkMonth, clients: clients.map((c) => c.clientName), clientResults: resultsToProcess },
      }).catch((e) => console.error("PMA log failed:", e));

      return res.status(200).json({
        success: true,
        step: "FINALIZE",
        tasksCompletedCount,
      });
    }

    if (webAppUrlOverride && !resolveLockedReportingWebAppUrl(webAppUrlOverride)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Reporting Web App URL override must match the server-configured REPORTING_WEBAPP_URL.",
      });
    }
    const targetWebAppUrl = resolveLockedReportingWebAppUrl(webAppUrlOverride);

    const candidateSecrets = [
      (process.env.REPORTING_WEBAPP_SECRET || "").trim(),
    ].filter(Boolean);

    // ── EMAIL MODE (delegates to GAS GmailApp.createDraft) ─────────────────────
    if (mode === "EMAIL") {
      if (candidateSecrets.length === 0) {
        return res.status(500).json({
          success: false,
          error: "Reporting Web App secret is not configured on the server.",
        });
      }
      if (!targetWebAppUrl || !isValidGoogleScriptUrl(targetWebAppUrl)) {
        return res.status(400).json({
          success: false,
          error: "Valid Reporting Web App URL is required to draft emails in Gmail.",
        });
      }

      const baseGasPayload = {
        action: "EMAIL",
        targetMonth: effectiveReportMonth,
        clients: clients.map((c) => ({
          clientName: c.clientName,
          emailTo: c.emailTo || "",
          emailSubj: c.emailSubj || "End of month queries",
          emailBody: c.emailBody || "",
        })),
      };

      let gasResp = null;
      let gasText = "";
      let gasData = null;
      for (const secret of candidateSecrets) {
        gasResp = await postGasWebAppLocked_(targetWebAppUrl, { ...baseGasPayload, secret });
        gasText = await gasResp.text();
        gasData = null;
        try {
          gasData = JSON.parse(gasText);
        } catch (_) { }
        if (!gasData || gasData.success || !String(gasData.error || "").includes("Invalid secret token")) {
          break;
        }
      }

      if (!gasData) {
        return res.status(502).json({
          success: false,
          error: `Reporting Web App returned HTTP ${gasResp?.status}.`,
        });
      }
      if (!gasData.success) {
        return res.status(200).json({ success: false, error: gasData.error || "Email drafting failed", results: gasData.results || [] });
      }

      const clientResults = gasData.results || [];
      for (const resItem of clientResults) {
        if (resItem.success) {
          try {
            await autoCompleteTaskByKeyword_(sheets, acId, resItem.clientName, effectiveWorkMonth, "data request email");
          } catch (_) { }
        }
      }

      logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        category: "REPORTING",
        action: "Sent management report email",
        summary: `Drafted emails for ${clients.map((c) => c.clientName).join(", ")} (Report: ${effectiveReportMonth}, Cycle: ${effectiveWorkMonth})`,
        details: { mode: "EMAIL", reportMonthKey: effectiveReportMonth, eomMonthKey: effectiveWorkMonth, clients: clients.map((c) => c.clientName), clientResults },
      }).catch((e) => console.error("PMA log failed:", e));

      return res.status(200).json({
        success: true,
        message: `Successfully drafted ${clientResults.filter((r) => r.success).length} email(s) in Gmail.`,
        results: clientResults,
      });
    }

    // ── NATIVE SLIDES EXECUTION (GENERATE / UPDATE) ────────────────────────────
    const drive = await getDriveClient();
    const isFirstBatch = !step || batchIndex === 0;
    const skipChartRefresh = Boolean(step === "SLIDES_BATCH" && batchIndex > 0);

    let batchRefsList = chartRefsList;
    if (chartMapOverride && typeof chartMapOverride === "object") {
      batchRefsList = Object.entries(chartMapOverride).map(([code, range]) => ({
        code,
        range,
        label: code.replace(/^\[|\]$/g, ""),
      }));
    }

    const clientResults = [];
    const sb = getSupabaseAdmin();

    for (const c of clients) {
      const cName = c.clientName;
      try {
        const confKey = findClientKeyCaseInsensitive_(state.configsByClient, cName);
        const clientConf = Object.prototype.hasOwnProperty.call(state.configsByClient || {}, confKey)
          ? state.configsByClient[confKey] || {}
          : {};
        const matchedClientRecord = (allClientsData?.clientsArray || []).find(
          (row) => normalizeClientAllowlistKey_(row?.clientName) === normalizeClientAllowlistKey_(cName)
        );
        const folderUrl = clientConf.folderUrl || matchedClientRecord?.mgmtReportsFolderUrl || "";
        const reconSheetId = clientConf.reconSheetId || matchedClientRecord?.reconSheetId || "";

        // 1. Load or compute MgmtRep grid (relational pulse_master_sync_configs; retired master_sheet_grids fallback)
        let mgmtGrid = null;
        if (!isFirstBatch && sb) {
          const { data: cfgRow } = await sb
            .from("pulse_master_sync_configs")
            .select("master_mgmt_rep_grid")
            .eq("client_name", cName)
            .maybeSingle();
          if (Array.isArray(cfgRow?.master_mgmt_rep_grid) && cfgRow.master_mgmt_rep_grid.length > 500) {
            const cachedYm = parseOutgoingsHeaderMonthKey_(cfgRow.master_mgmt_rep_grid?.[0]?.[1]);
            if (!effectiveReportMonth || cachedYm === effectiveReportMonth) {
              mgmtGrid = cfgRow.master_mgmt_rep_grid;
            }
          }
        }
        if (!mgmtGrid) {
          const computed = await computeNativeMgmtRepForClient({
            sheets,
            clientName: cName,
            clientSheetId: c.clientSheetId,
            masterSheetId: c.masterSheetId,
            reportMonthKey: effectiveReportMonth,
            persistToSupabase: true,
          });
          mgmtGrid = computed.mgmtGrid;
        }

        // 2. Update Recon Sheet tab (creating YYMM period in relational bank_recon_periods or Google Recon Sheet)
        if (mode === "GENERATE" && isFirstBatch) {
          await updateReconTabNative_(sheets, reconSheetId, effectiveReportMonth, cName);
        }

        // 3. Resolve or create target presentation
        const presInfo = await resolveOrCreateClientPresentation_({
          drive,
          clientName: cName,
          folderUrl,
          reportMonthKey: effectiveReportMonth,
          mode,
          isFirstBatch,
          state,
          targetWebAppUrl,
          candidateSecrets,
        });

        // 4. Update charts + tables natively via Google Slides API
        const slideRes = await updateGoogleSlidesPresentationNative({
          presentationId: presInfo.presentationId,
          mgmtGrid,
          chartRefsList: batchRefsList,
          targetMonthKey: effectiveReportMonth,
          sourceMonthKey: presInfo.sourceYm || "",
          mode: mode === "GENERATE" && isFirstBatch ? "GENERATE" : "UPDATE",
          skipChartRefresh,
        });

        if (step === "SLIDES_BATCH" && presInfo.reportUrl) {
          await updateReportsLogMatrix_(sheets, REPORTING_CONTROL_SHEET_ID, cName, presInfo.reportUrl, effectiveReportMonth);
        }

        clientResults.push({
          clientName: cName,
          success: true,
          presentationId: presInfo.presentationId,
          reportUrl: presInfo.reportUrl,
          reportName: presInfo.reportName || slideRes.reportName,
          tablesUpdated: slideRes.tablesUpdated,
          chartsUpdated: slideRes.chartsUpdated,
          message: mode === "GENERATE" ? "Report generated successfully" : "Deck updated successfully",
        });
      } catch (clientErr) {
        console.error(`❌ Native reporting error for ${cName}:`, clientErr);
        clientResults.push({
          clientName: cName,
          success: false,
          error: clientErr.message || "Report execution failed",
        });
      }
    }

    if (step === "SLIDES_BATCH") {
      return res.status(200).json({
        success: true,
        step: "SLIDES_BATCH",
        batchIndex,
        results: clientResults,
      });
    }

    // Full single-step execution post-processing
    for (const resItem of clientResults) {
      const cName = resItem.clientName;
      if (resItem.success && resItem.reportUrl) {
        await updateReportsLogMatrix_(sheets, REPORTING_CONTROL_SHEET_ID, cName, resItem.reportUrl, effectiveReportMonth);
        try {
          await autoCompleteTaskByKeyword_(sheets, acId, cName, effectiveWorkMonth, "monthly management report");
        } catch (_) { }
      }
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      category: "REPORTING",
      action: mode === "GENERATE" ? "Generated management reports" : "Updated management decks",
      summary: `${mode === "GENERATE" ? "Generated reports" : "Updated decks"} for ${clients.map((c) => c.clientName).join(", ")} (Report: ${effectiveReportMonth}, Cycle: ${effectiveWorkMonth})`,
      details: { mode, reportMonthKey: effectiveReportMonth, eomMonthKey: effectiveWorkMonth, clients: clients.map((c) => c.clientName), clientResults },
    }).catch((e) => console.error("PMA log failed:", e));

    if (res.writableEnded || req.closed) return;
    return res.status(200).json({
      success: true,
      message:
        mode === "GENERATE"
          ? `Successfully generated ${clientResults.filter((r) => r.success).length} report(s).`
          : `Successfully updated ${clientResults.filter((r) => r.success).length} deck(s).`,
      results: clientResults,
    });
  } catch (err) {
    console.error("❌ handleEomRunReportingAction error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * Auto-completes an EoM task matching a keyword in its task name
 */
export async function autoCompleteTaskByKeyword_(sheets, automationCommanderSheetId, clientName, workMonthKey, keyword) {
  try {
    if (!workMonthKey || !automationCommanderSheetId || !keyword) return false;
    const kwLower = String(keyword).toLowerCase();
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [workMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const clientList = sbState.definitionsByClient[clientName] || [];
      const matchedTask = clientList.find((t) => {
        if (!t?.taskId || t.active === false) return false;
        const resolvedName = (t.templateId ? templateById[t.templateId]?.name : "") || t.taskName || t.name || "";
        return String(resolvedName).toLowerCase().includes(kwLower) || String(t.taskName || "").toLowerCase().includes(kwLower);
      });
      if (!matchedTask) return false;
      const nowDoneIso = new Date().toISOString();
      await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, workMonthKey, clientName, (statuses) => {
        statuses[matchedTask.taskId] = {
          ...(statuses[matchedTask.taskId] || {}),
          status: "done",
          completedAt: nowDoneIso,
        };
        return statuses;
      });
      mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, matchedTask.taskId, workMonthKey, "done", nowDoneIso);
      return true;
    }

    const clientTasksR = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomClientTasks!A2:H5000"
    }));
    const clientTasks = clientTasksR.data.values || [];
    const matchedTask = clientTasks.find(r =>
      r[0] && r[1] === clientName && String(r[3] || "").toLowerCase().includes(kwLower) && (r[5] !== "FALSE" && r[5] !== false)
    );
    if (!matchedTask) return false;

    const taskId = matchedTask[0];
    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomMonthlyStatus!A2:E200000"
    }));
    const statusRows = statusResp.data.values || [];
    const existingIdx = statusRows.findIndex(r => r[0] === clientName && r[1] === taskId && r[2] === workMonthKey);
    const now = new Date().toISOString();
    await syncEomTaskStatusToSupabase_(clientName, workMonthKey, taskId, "done", now);

    if (existingIdx === -1) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId,
        range: "EomMonthlyStatus!A:E",
        valueInputOption: "RAW",
        requestBody: { values: [[clientName, taskId, workMonthKey, "done", now]] },
      }));
    } else {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId,
        range: `EomMonthlyStatus!D${existingIdx + 2}:E${existingIdx + 2}`,
        valueInputOption: "RAW",
        requestBody: { values: [["done", now]] },
      }));
    }
    return true;
  } catch (e) {
    return false;
  }
}

// ============================================================================
// OVERHEAD EXPENSES MANAGEMENT (MgmtRep!A371:F493 & AB371:AG493 + Budget!A150:AV250)
// ============================================================================

const ALIGNED_MGMTREP_B372_FORMULA = "=FILTER(INDEX(Outgoings!A125:BC228,0,G2),LEN(Outgoings!A125:A228)>0)";

function roundCommercial_(n) {
  return n < 0 ? -Math.round(Math.abs(n)) : Math.round(n);
}

function formatCurrencyGBP_(num) {
  if (num === null || num === undefined || num === "" || isNaN(Number(num))) return "£0";
  const rounded = roundCommercial_(Number(num));
  if (rounded < 0) {
    return `-£${Math.abs(rounded).toLocaleString("en-GB")}`;
  }
  return `£${rounded.toLocaleString("en-GB")}`;
}

function formatDiffGBP_(num) {
  const n = Number(num) || 0;
  const abs = Math.abs(n);
  if (abs >= 0.005 && abs < 0.5) {
    const sign = n < 0 ? "-" : "";
    return `${sign}£${abs.toFixed(2)}`;
  }
  return formatCurrencyGBP_(n);
}

function parseDeliveryPctInfo_(fmtVal, unfmtVal) {
  const rawFmt = String(fmtVal ?? "").trim();
  if (rawFmt.includes("%")) {
    const pctNum = parseNumericValue_(rawFmt.replace(/%/g, ""));
    if (pctNum !== null) {
      const clamped = Math.max(0, Math.min(100, pctNum));
      return {
        deliveryPct: `${Math.round(clamped)}%`,
        isDelivery: clamped > 0
      };
    }
  }
  if (typeof unfmtVal === "number" && Number.isFinite(unfmtVal)) {
    const pct = Math.abs(unfmtVal) <= 1 ? unfmtVal * 100 : unfmtVal;
    const clamped = Math.max(0, Math.min(100, pct));
    return {
      deliveryPct: `${Math.round(clamped)}%`,
      isDelivery: clamped > 0
    };
  }
  const parsed = parseNumericValue_(rawFmt);
  if (parsed !== null) {
    const pct = Math.abs(parsed) <= 1 && !rawFmt.includes("%") && parsed > 0 ? parsed * 100 : parsed;
    const clamped = Math.max(0, Math.min(100, pct));
    return {
      deliveryPct: `${Math.round(clamped)}%`,
      isDelivery: clamped > 0
    };
  }
  return { deliveryPct: "0%", isDelivery: false };
}

function parseOutgoingsHeaderMonthKey_(rawHdr) {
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

function parseNumericValue_(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") return isNaN(val) ? null : val;
  const s = String(val).trim();
  if (!s) return null;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  if (!cleaned) return null;
  const num = parseFloat(cleaned);
  if (isNaN(num)) return null;
  return isNeg ? -Math.abs(num) : num;
}

/**
 * Ensures MgmtRep!B1 is set to targetDateFormatted, MgmtRep!B372 uses the 1-to-1 aligned
 * FILTER(INDEX(...)) formula, and Outgoings!A227 IMPORTRANGE is not blocked by stray cells.
 */
async function ensureOverheadAlignmentAndMonth_(sheets, masterSheetId, reportMonthKey, isoDateOverride = null) {
  if (!masterSheetId) return;
  try {
    let expectedLabel = null;
    let isoDateToWrite = isoDateOverride;
    if (reportMonthKey && /^\d{4}-\d{2}$/.test(reportMonthKey)) {
      const [yStr, mStr] = reportMonthKey.split("-");
      const monthNamesShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const mIdx = parseInt(mStr, 10) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        expectedLabel = `${monthNamesShort[mIdx]} ${yStr}`;
        if (!isoDateToWrite) isoDateToWrite = `${yStr}-${mStr}-01`;
      }
    }

    const supaCtx = await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      await syncVirtualMgmtRepGridNative(sheets, supaCtx.clientName, reportMonthKey, isoDateToWrite);
      return;
    }
    if (/^sb-/i.test(String(masterSheetId || "")) || supaCtx?.gridStorageRetired) {
      return;
    }

    const activeSheets = sheets || (await getSheetsClient());
    const [checkRes, currentB1Resp] = await Promise.all([
      withRetry(() => activeSheets.spreadsheets.values.batchGet({
        spreadsheetId: masterSheetId,
        ranges: ["MgmtRep!B372", "Outgoings!A227:AZ250"],
        valueRenderOption: "FORMULA"
      })),
      withRetry(() => activeSheets.spreadsheets.values.get({
        spreadsheetId: masterSheetId,
        range: "MgmtRep!B1",
        valueRenderOption: "FORMATTED_VALUE"
      }))
    ]);

    const currentB1Formatted = String(currentB1Resp.data.values?.[0]?.[0] || "").trim();
    const b372Formula = String(checkRes.data.valueRanges?.[0]?.values?.[0]?.[0] || "").trim();
    const outBlock = checkRes.data.valueRanges?.[1]?.values || [];
    const a227Formula = String(outBlock[0]?.[0] || "").trim();

    const updates = [];
    if (isoDateToWrite && (!expectedLabel || currentB1Formatted.toLowerCase() !== expectedLabel.toLowerCase())) {
      updates.push({
        range: "MgmtRep!B1",
        values: [[isoDateToWrite]]
      });
    }
    if (b372Formula !== ALIGNED_MGMTREP_B372_FORMULA) {
      updates.push({
        range: "MgmtRep!B372",
        values: [[ALIGNED_MGMTREP_B372_FORMULA]]
      });
    }
    if (updates.length > 0) {
      await withRetry(() => activeSheets.spreadsheets.values.batchUpdate({
        spreadsheetId: masterSheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updates
        }
      }));
    }

    const hasBlockingOutgoingsCells = a227Formula.toLowerCase().startsWith("=importrange") && (
      (outBlock[0] || []).slice(1).some(c => c !== "" && c !== undefined) ||
      outBlock.slice(1).some(r => (r || []).some(c => c !== "" && c !== undefined))
    );
    if (hasBlockingOutgoingsCells) {
      await withRetry(() => activeSheets.spreadsheets.values.batchClear({
        spreadsheetId: masterSheetId,
        requestBody: {
          ranges: ["Outgoings!B227:AZ227", "Outgoings!A228:AZ250"]
        }
      }));
    }
  } catch (err) {
    console.warn(`ensureOverheadAlignmentAndMonth_ warning for ${masterSheetId}:`, err.message);
  }
}

/**
 * Subset-sum helper to suggest which unchecked/checked rows account for a difference.
 */
export function findSubsetMatchingSum_(candidates, targetAmount) {
  const target = Math.abs(Number(targetAmount) || 0);
  if (target < 0.01 || !Array.isArray(candidates) || candidates.length === 0) return [];

  const minItemAmount = target < 0.5 ? 0.01 : 0.5;
  const matchTolerance = target < 0.5 ? 0.02 : 0.75;

  // Filter to candidates with positive/meaningful actual amounts
  const valid = candidates
    .filter(c => Math.abs(Number(c.actualNum) || 0) >= minItemAmount)
    .sort((a, b) => {
      // Prioritize delivery rows first when unchecking excess, deprioritize depreciation slightly
      const aDel = a.isDelivery ? 0 : 1;
      const bDel = b.isDelivery ? 0 : 1;
      if (aDel !== bDel) return aDel - bDel;
      const aDep = /depreciation/i.test(a.category) ? 1 : 0;
      const bDep = /depreciation/i.test(b.category) ? 1 : 0;
      if (aDep !== bDep) return aDep - bDep;
      return Math.abs(b.actualNum) - Math.abs(a.actualNum);
    });

  // 1. Check single-item exact match first, then rounded match
  const boundedValid = valid.slice(0, 40);
  for (const item of boundedValid) {
    if (Math.abs(item.actualNum - target) < 0.02) {
      return [item];
    }
  }
  if (matchTolerance > 0.02) {
    for (const item of boundedValid) {
      if (Math.abs(item.actualNum - target) < matchTolerance) {
        return [item];
      }
    }
  }

  // 2. Check combinations of size 2..6 via bounded backtracking (exact match first, then rounded fallback)
  const MAX_STEPS = 25000;
  let steps = 0;
  const maxItems = Math.min(6, boundedValid.length);
  const tolerancesToTry = matchTolerance > 0.02 ? [0.02, matchTolerance] : [0.02];
  for (const tol of tolerancesToTry) {
    for (let size = 2; size <= maxItems; size++) {
      let found = null;
      const search = (startIdx, chosen, currentSum) => {
        if (found || steps >= MAX_STEPS) return;
        steps++;
        if (chosen.length === size) {
          if (Math.abs(currentSum - target) < tol) {
            found = [...chosen];
          }
          return;
        }
        for (let i = startIdx; i < boundedValid.length; i++) {
          if (steps >= MAX_STEPS) return;
          const nextSum = currentSum + boundedValid[i].actualNum;
          if (nextSum - target > 2 && boundedValid[i].actualNum > 0) continue;
          chosen.push(boundedValid[i]);
          search(i + 1, chosen, nextSum);
          chosen.pop();
          if (found || steps >= MAX_STEPS) return;
        }
      };
      search(0, [], 0);
      if (found) return found;
      if (steps >= MAX_STEPS) return [];
    }
  }

  return [];
}

/**
 * Computes the right-hand table (MgmtRep!AB371:AG493) and reconciliation analysis
 * from the left-hand rows and their checked states.
 * Only non-delivery (0% delivery) expenses are compared against "Total other expenses - non-del".
 */
export function computeOverheadRightTableAndAnalysis_(leftRows = []) {
  const checkedRows = leftRows.filter(r => Boolean(r.checked) && !r.isTotalRow);
  const checkedDeliveryRows = checkedRows.filter(r => Boolean(r.isDelivery));

  const rightRows = checkedRows.map(r => {
    const actualNum = Number(r.actualNum) || 0;
    const hasBudget = r.budgetNum !== null && r.budgetNum !== undefined && r.budgetNum !== "";
    const budgetNum = hasBudget ? Number(r.budgetNum) : null;
    const varNum = (budgetNum ?? 0) - actualNum;

    // Mirrors Google Sheets formula in MgmtRep!AG372:AG493:
    // =if(AB372="","", if(AND(AC372=0,AD372=0),0,if(AD372=0,"!!!",AF372/AD372)))
    // When AD is "" (budgetNum === null), AD=0 is FALSE in Google Sheets, so AF/AD divides by 0 -> #DIV/0!
    let pctFormatted = "";
    let hasDivZeroError = false;
    if (!hasBudget) {
      pctFormatted = "#DIV/0!";
      hasDivZeroError = true;
    } else if (Math.abs(actualNum) < 0.005 && Math.abs(budgetNum) < 0.005) {
      pctFormatted = "0%";
    } else if (Math.abs(budgetNum) < 0.005) {
      pctFormatted = "!!!";
    } else {
      pctFormatted = `${roundCommercial_((varNum / budgetNum) * 100)}%`;
    }

    return {
      sheetRow: r.sheetRow,
      category: r.category,
      isDelivery: Boolean(r.isDelivery),
      deliveryPct: r.deliveryPct || (r.isDelivery ? "100%" : "0%"),
      actualNum,
      actualFormatted: r.actualFormatted || formatCurrencyGBP_(actualNum),
      budgetNum,
      budgetFormatted: hasBudget ? (r.budgetFormatted || formatCurrencyGBP_(budgetNum)) : "",
      varNum,
      varFormatted: formatCurrencyGBP_(varNum),
      pctFormatted,
      hasDivZeroError
    };
  });

  const totalActualNum = rightRows.reduce((sum, r) => sum + (Number(r.actualNum) || 0), 0);
  const totalBudgetNum = rightRows.reduce((sum, r) => sum + (r.budgetNum !== null ? Number(r.budgetNum) : 0), 0);
  const totalVarNum = totalBudgetNum - totalActualNum;
  let totalPctFormatted = "0%";
  if (Math.abs(totalActualNum) < 0.005 && Math.abs(totalBudgetNum) < 0.005) {
    totalPctFormatted = "0%";
  } else if (Math.abs(totalBudgetNum) < 0.005) {
    totalPctFormatted = "!!!";
  } else {
    totalPctFormatted = `${roundCommercial_((totalVarNum / totalBudgetNum) * 100)}%`;
  }

  const rightTotal = {
    category: "Total",
    actualNum: totalActualNum,
    actualFormatted: formatCurrencyGBP_(totalActualNum),
    budgetNum: totalBudgetNum,
    budgetFormatted: formatCurrencyGBP_(totalBudgetNum),
    varNum: totalVarNum,
    varFormatted: formatCurrencyGBP_(totalVarNum),
    pctFormatted: totalPctFormatted
  };

  // Reconciliation against "Total other expenses - non-del" in left-hand non-delivery table
  const nonDelRow = leftRows.find(r => r.isNonDelTotalRow);
  const targetNonDelActualNum = nonDelRow ? (Number(nonDelRow.actualNum) || 0) : null;
  const targetNonDelFormatted = nonDelRow
    ? (nonDelRow.actualFormatted || formatCurrencyGBP_(targetNonDelActualNum))
    : "£0";

  const differenceNum = targetNonDelActualNum !== null ? (targetNonDelActualNum - totalActualNum) : 0;
  const targetRounded = targetNonDelActualNum !== null ? roundCommercial_(targetNonDelActualNum) : null;
  const rightRounded = roundCommercial_(totalActualNum);
  const isMatched = targetNonDelActualNum !== null && (
    Math.abs(differenceNum) < 0.005 ||
    (Math.abs(differenceNum) < 0.5 && targetRounded === rightRounded)
  );

  let suggestedItems = [];
  let suggestionDirection = null; // "check" | "uncheck"
  let fallbackCandidates = [];

  if (!isMatched && targetNonDelActualNum !== null) {
    if (differenceNum > 0) {
      suggestionDirection = "check";
      // Only non-delivery (0% delivery) unchecked items should be suggested to match non-delivery total
      const uncheckedCandidates = leftRows.filter(
        r => !r.checked && !r.isTotalRow && !r.isDelivery && Math.abs(Number(r.actualNum) || 0) >= 0.01
      );
      suggestedItems = findSubsetMatchingSum_(uncheckedCandidates, differenceNum).map(r => ({
        sheetRow: r.sheetRow,
        category: r.category,
        actualNum: r.actualNum,
        actualFormatted: r.actualFormatted || formatCurrencyGBP_(r.actualNum)
      }));
      if (suggestedItems.length === 0) {
        fallbackCandidates = uncheckedCandidates
          .filter(r => Math.abs(Number(r.actualNum) || 0) >= 0.5)
          .map(r => ({
            sheetRow: r.sheetRow,
            category: r.category,
            actualNum: r.actualNum,
            actualFormatted: r.actualFormatted || formatCurrencyGBP_(r.actualNum)
          }));
      }
    } else if (differenceNum < 0) {
      suggestionDirection = "uncheck";
      const checkedCandidates = leftRows.filter(
        r => r.checked && !r.isTotalRow && Math.abs(Number(r.actualNum) || 0) >= 0.01
      );
      suggestedItems = findSubsetMatchingSum_(checkedCandidates, Math.abs(differenceNum)).map(r => ({
        sheetRow: r.sheetRow,
        category: r.category,
        actualNum: r.actualNum,
        actualFormatted: r.actualFormatted || formatCurrencyGBP_(r.actualNum)
      }));
    }
  }

  const divZeroCategories = rightRows.filter(r => r.hasDivZeroError).map(r => r.category);

  return {
    rightRows,
    rightTotal,
    analysis: {
      hasNonDelTarget: nonDelRow !== undefined,
      nonDelLabel: nonDelRow?.category || "Total other expenses - non-del",
      targetNonDelActualNum,
      targetNonDelFormatted,
      rightTotalActualNum: totalActualNum,
      rightTotalActualFormatted: formatCurrencyGBP_(totalActualNum),
      differenceNum,
      differenceFormatted: formatDiffGBP_(differenceNum),
      absDifferenceFormatted: formatDiffGBP_(Math.abs(differenceNum)),
      isMatched,
      suggestionDirection,
      suggestedItems,
      fallbackCandidates,
      divZeroCategories,
      checkedDeliveryCount: checkedDeliveryRows.length,
      checkedDeliveryItems: checkedDeliveryRows.map(r => ({
        sheetRow: r.sheetRow,
        category: r.category,
        actualNum: r.actualNum,
        actualFormatted: r.actualFormatted || formatCurrencyGBP_(r.actualNum),
        budgetFormatted: r.budgetFormatted || ""
      }))
    }
  };
}

/**
 * Reads MgmtRep!A371:F493 from the Master Sheet (and unrounded Actual/Budget/Delivery%
 * from Client Sheet Outgoings & Budget) and builds leftRows + rightRows + analysis.
 */
async function readAndParseOverheadExpenses_(sheets, masterSheetId, checkboxOverrides = null, clientName = "", explicitClientSheetId = "", reportMonthKey = null) {
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
  const isPureRelMaster = Boolean(
    supaCtx?.masterMode === "supabase" &&
    (supaCtx?.phase9CalcMode === "pure_relational" || supaCtx?.gridStorageRetired)
  );

  let currentMonthFormatted = "";
  let fmtRows = [];
  let rawG2 = null;
  let unfmtRows = [];

  // Resolve Client Sheet ID to fetch unrounded Outgoings actuals, delivery % (Col E), and unrounded Budget
  let clientSheetId = extractSheetIdFromUrl(explicitClientSheetId) || explicitClientSheetId || "";
  if (!clientSheetId && supaCtx?.clientSheetId) {
    clientSheetId = supaCtx.clientSheetId;
  }
  if (!clientSheetId && masterSheetId && !isPureRelMaster) {
    clientSheetId = await resolveClientSheetIdFromMaster({ clientName, masterSheetId }).catch(() => "");
  }

  let outgoingsEntries = [];
  const outgoingsQueuesByCat = new Map();
  const budgetByCatLower = new Map();
  let hasUnroundedBudget = false;

  if (isPureRelMaster) {
    const sb = getSupabaseAdmin();
    let mgmtGrid = null;
    if (sb && supaCtx.clientId) {
      const { data: cfgRow } = await sb
        .from("pulse_master_sync_configs")
        .select("master_mgmt_rep_grid")
        .eq("client_id", supaCtx.clientId)
        .maybeSingle();
      if (Array.isArray(cfgRow?.master_mgmt_rep_grid) && cfgRow.master_mgmt_rep_grid.length > 490) {
        const cachedYm = parseOutgoingsHeaderMonthKey_(cfgRow.master_mgmt_rep_grid?.[0]?.[1]);
        if (!reportMonthKey || cachedYm === reportMonthKey) {
          mgmtGrid = cfgRow.master_mgmt_rep_grid;
        }
      }
    }
    if (!mgmtGrid) {
      const computed = await computeNativeMgmtRepForClient({
        sheets: null,
        clientName: supaCtx.clientName || clientName,
        clientSheetId: supaCtx.clientSheetId || clientSheetId,
        masterSheetId: supaCtx.masterSheetId || masterSheetId,
        reportMonthKey,
        persistToSupabase: true,
      });
      mgmtGrid = computed?.mgmtGrid || [];
    }
    const rawB1 = mgmtGrid?.[0]?.[1];
    currentMonthFormatted = typeof rawB1 === "number" ? formatSerialDateIfNumeric(rawB1) : String(rawB1 || "").trim();
    rawG2 = mgmtGrid?.[1]?.[6];
    const slicedBlock = [];
    for (let r0 = 370; r0 <= 492; r0++) {
      slicedBlock.push((mgmtGrid[r0] || []).slice(0, 6));
    }
    fmtRows = slicedBlock;
    unfmtRows = slicedBlock;

    if (supaCtx?.clientId || clientSheetId) {
      const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");
      const clientRecs = await loadNativeClientTabRecordsBatch(supaCtx, ["Outgoings", "Budget"], {
        source: "db",
        valuesOnly: true,
        includeNotes: false,
      }).catch((e) => {
        console.warn(`readAndParseOverheadExpenses_ relational Outgoings/Budget warning for ${clientSheetId}:`, e.message);
        return null;
      });
      const outGrid = clientRecs?.Outgoings?.values_grid || [];
      const budGrid = clientRecs?.Budget?.values_grid || [];
      const outHdrUnfmt = (outGrid[0] || []).slice(0, 55);
      const outHdrFmt = outHdrUnfmt.map((h) => (typeof h === "number" ? formatSerialDateIfNumeric(h) : h));
      const outRowsUnfmt = outGrid.slice(124, 228).map((r) => (Array.isArray(r) ? r.slice(0, 55) : []));
      const outRowsFmt = outRowsUnfmt;
      const budgetRowsUnfmt = budGrid.slice(148, 253).map((r) => (Array.isArray(r) ? r.slice(0, 67) : []));

      let g2Col1 = Number.isFinite(Number(rawG2)) && Number(rawG2) >= 1 ? Math.round(Number(rawG2)) : -1;
      if (g2Col1 <= 0 && currentMonthFormatted) {
        const targetKey = parseOutgoingsHeaderMonthKey_(currentMonthFormatted);
        if (targetKey) {
          for (let c = 0; c < outHdrUnfmt.length; c++) {
            const k = parseOutgoingsHeaderMonthKey_(outHdrFmt[c]) || parseOutgoingsHeaderMonthKey_(outHdrUnfmt[c]);
            if (k === targetKey) {
              g2Col1 = c + 1;
              break;
            }
          }
        }
      }

      if (g2Col1 > 0) {
        for (let r = 0; r < outRowsUnfmt.length; r++) {
          const fR = outRowsFmt[r] || [];
          const uR = outRowsUnfmt[r] || [];
          const rawCat = String(uR[0] ?? "").trim();
          if (!rawCat) continue;
          const isTotal = /^total other expenses/i.test(rawCat);
          const isNonDelTotal = /total other expenses\s*-\s*non-del/i.test(rawCat) || /^total other expenses$/i.test(rawCat);
          const isDelTotal = /total other expenses\s*-\s*delivery/i.test(rawCat);
          let delInfo;
          if (isDelTotal) delInfo = { deliveryPct: "100%", isDelivery: true };
          else if (isNonDelTotal || isTotal) delInfo = { deliveryPct: "0%", isDelivery: false };
          else if (/^recharged expenses/i.test(rawCat) && (uR[4] === "" || uR[4] === undefined || uR[4] === null)) delInfo = { deliveryPct: "100%", isDelivery: true };
          else delInfo = parseDeliveryPctInfo_(fR[4], uR[4]);
          const rawActCell = uR[g2Col1 - 1];
          const unroundedActual = (rawActCell === "" || rawActCell === undefined || rawActCell === null) ? 0 : (parseNumericValue_(rawActCell) ?? 0);
          const entry = {
            category: rawCat,
            categoryLower: rawCat.toLowerCase(),
            unroundedActual,
            deliveryPct: delInfo.deliveryPct,
            isDelivery: delInfo.isDelivery,
          };
          outgoingsEntries.push(entry);
          if (!outgoingsQueuesByCat.has(entry.categoryLower)) outgoingsQueuesByCat.set(entry.categoryLower, []);
          outgoingsQueuesByCat.get(entry.categoryLower).push(entry);
        }
        hasUnroundedBudget = true;
        for (let r = 0; r < budgetRowsUnfmt.length; r++) {
          const bRow = budgetRowsUnfmt[r] || [];
          const bCat = String(bRow[0] ?? "").trim();
          if (!bCat) continue;
          const bKey = bCat.toLowerCase();
          if (!budgetByCatLower.has(bKey)) budgetByCatLower.set(bKey, bRow[g2Col1 - 1]);
        }
      }
    }
  } else {
    const [fmtResp, unfmtResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: masterSheetId,
        ranges: ["MgmtRep!B1", "MgmtRep!A371:F493"],
        valueRenderOption: "FORMATTED_VALUE"
      })),
      withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: masterSheetId,
        ranges: ["MgmtRep!G2", "MgmtRep!A371:F493"],
        valueRenderOption: "UNFORMATTED_VALUE"
      }))
    ]);

    currentMonthFormatted = String(fmtResp.data.valueRanges?.[0]?.values?.[0]?.[0] || "").trim();
    fmtRows = fmtResp.data.valueRanges?.[1]?.values || [];
    rawG2 = unfmtResp.data.valueRanges?.[0]?.values?.[0]?.[0];
    unfmtRows = unfmtResp.data.valueRanges?.[1]?.values || [];

    if (clientSheetId) {
      try {
        const [outFmtResp, outUnfmtResp] = await Promise.all([
          withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: clientSheetId,
            ranges: ["Outgoings!A1:BC1", "Outgoings!A125:BC228"],
            valueRenderOption: "FORMATTED_VALUE"
          })),
          withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: clientSheetId,
            ranges: ["Outgoings!A1:BC1", "Outgoings!A125:BC228", "Budget!A149:BO253"],
            valueRenderOption: "UNFORMATTED_VALUE"
          }))
        ]);

        const outHdrFmt = outFmtResp.data.valueRanges?.[0]?.values?.[0] || [];
        const outRowsFmt = outFmtResp.data.valueRanges?.[1]?.values || [];
        const outHdrUnfmt = outUnfmtResp.data.valueRanges?.[0]?.values?.[0] || [];
        const outRowsUnfmt = outUnfmtResp.data.valueRanges?.[1]?.values || [];
        const budgetRowsUnfmt = outUnfmtResp.data.valueRanges?.[2]?.values || [];

        let g2Col1 = Number.isFinite(Number(rawG2)) && Number(rawG2) >= 1 ? Math.round(Number(rawG2)) : -1;
        if (g2Col1 <= 0 && currentMonthFormatted) {
          const targetKey = parseOutgoingsHeaderMonthKey_(currentMonthFormatted);
          if (targetKey) {
            const maxCols = Math.max(outHdrFmt.length, outHdrUnfmt.length);
            for (let c = 0; c < maxCols; c++) {
              const k = parseOutgoingsHeaderMonthKey_(outHdrFmt[c]) || parseOutgoingsHeaderMonthKey_(outHdrUnfmt[c]);
              if (k === targetKey) {
                g2Col1 = c + 1;
                break;
              }
            }
          }
        }

        if (g2Col1 > 0) {
          for (let r = 0; r < Math.max(outRowsFmt.length, outRowsUnfmt.length); r++) {
            const fR = outRowsFmt[r] || [];
            const uR = outRowsUnfmt[r] || [];
            const rawCat = String(fR[0] ?? uR[0] ?? "").trim();
            if (!rawCat) continue;

            const isTotal = /^total other expenses/i.test(rawCat);
            const isNonDelTotal = /total other expenses\s*-\s*non-del/i.test(rawCat) || /^total other expenses$/i.test(rawCat);
            const isDelTotal = /total other expenses\s*-\s*delivery/i.test(rawCat);

            let delInfo;
            if (isDelTotal) {
              delInfo = { deliveryPct: "100%", isDelivery: true };
            } else if (isNonDelTotal || isTotal) {
              delInfo = { deliveryPct: "0%", isDelivery: false };
            } else if (/^recharged expenses/i.test(rawCat) && String(fR[4] ?? "").trim() === "" && (uR[4] === "" || uR[4] === undefined || uR[4] === null)) {
              delInfo = { deliveryPct: "100%", isDelivery: true };
            } else {
              delInfo = parseDeliveryPctInfo_(fR[4], uR[4]);
            }

            const rawActCell = uR[g2Col1 - 1];
            const unroundedActual = (rawActCell === "" || rawActCell === undefined || rawActCell === null)
              ? 0
              : (parseNumericValue_(rawActCell) ?? 0);

            const entry = {
              category: rawCat,
              categoryLower: rawCat.toLowerCase(),
              unroundedActual,
              deliveryPct: delInfo.deliveryPct,
              isDelivery: delInfo.isDelivery
            };
            outgoingsEntries.push(entry);
            if (!outgoingsQueuesByCat.has(entry.categoryLower)) {
              outgoingsQueuesByCat.set(entry.categoryLower, []);
            }
            outgoingsQueuesByCat.get(entry.categoryLower).push(entry);
          }

          hasUnroundedBudget = true;
          for (let r = 0; r < budgetRowsUnfmt.length; r++) {
            const bRow = budgetRowsUnfmt[r] || [];
            const bCat = String(bRow[0] ?? "").trim();
            if (!bCat) continue;
            const bKey = bCat.toLowerCase();
            if (!budgetByCatLower.has(bKey)) {
              budgetByCatLower.set(bKey, bRow[g2Col1 - 1]);
            }
          }
        }
      } catch (outErr) {
        console.warn(`readAndParseOverheadExpenses_ client sheet Outgoings/Budget warning for ${clientSheetId}:`, outErr.message);
      }
    }
  }

  const leftHeaders = fmtRows[0] || ["", "Actual", "Budget", "Variance", "%"];
  const leftRows = [];

  for (let i = 1; i < Math.max(fmtRows.length, unfmtRows.length); i++) {
    const sheetRow = 371 + i; // i=1 -> Row 372
    const fRow = fmtRows[i] || [];
    const uRow = unfmtRows[i] || [];
    const category = String(fRow[0] ?? uRow[0] ?? "").trim();

    // Only include rows with actual category data in them
    if (!category) continue;

    const isTotalRow = /^total other expenses/i.test(category);
    const isNonDelTotalRow = /total other expenses\s*-\s*non-del/i.test(category) || /^total other expenses$/i.test(category);
    const isDeliveryTotalRow = /total other expenses\s*-\s*delivery/i.test(category);

    const catLower = category.toLowerCase();
    const posEntry = outgoingsEntries[leftRows.length];
    let matchedOutEntry = null;
    if (posEntry && posEntry.categoryLower === catLower) {
      matchedOutEntry = posEntry;
    } else if (outgoingsQueuesByCat.has(catLower) && outgoingsQueuesByCat.get(catLower).length > 0) {
      matchedOutEntry = outgoingsQueuesByCat.get(catLower).shift();
    }

    const actualNum = matchedOutEntry
      ? matchedOutEntry.unroundedActual
      : (parseNumericValue_(uRow[1]) ?? 0);

    let budgetNum = null;
    if (hasUnroundedBudget && budgetByCatLower.has(catLower)) {
      const rawB = budgetByCatLower.get(catLower);
      budgetNum = (rawB === "" || rawB === undefined || rawB === null) ? null : parseNumericValue_(rawB);
    } else {
      const rawBudgetCell = uRow[2];
      budgetNum = (rawBudgetCell === "" || rawBudgetCell === undefined || rawBudgetCell === null)
        ? null
        : parseNumericValue_(rawBudgetCell);
    }

    const varianceNum = (matchedOutEntry || hasUnroundedBudget)
      ? ((budgetNum ?? 0) - actualNum)
      : (parseNumericValue_(uRow[3]) ?? ((budgetNum ?? 0) - actualNum));

    const isDelivery = isDeliveryTotalRow
      ? true
      : (isNonDelTotalRow
        ? false
        : (matchedOutEntry ? matchedOutEntry.isDelivery : /^cos\s*[-–—:]/i.test(category)));
    const deliveryPct = matchedOutEntry
      ? matchedOutEntry.deliveryPct
      : (isDelivery ? "100%" : "0%");

    const sheetChecked = Boolean(uRow[5] === true || String(fRow[5] || "").toUpperCase() === "TRUE");
    const checked = isTotalRow
      ? false
      : (checkboxOverrides && Object.prototype.hasOwnProperty.call(checkboxOverrides, sheetRow)
        ? Boolean(checkboxOverrides[sheetRow])
        : sheetChecked);

    leftRows.push({
      sheetRow,
      category,
      deliveryPct,
      isDelivery,
      actualNum,
      actualFormatted: String(fRow[1] || "").trim() || formatCurrencyGBP_(actualNum),
      budgetNum,
      budgetFormatted: budgetNum !== null ? (String(fRow[2] || "").trim() || formatCurrencyGBP_(budgetNum)) : "",
      varianceNum,
      varianceFormatted: String(fRow[3] || "").trim() || formatCurrencyGBP_(varianceNum),
      pctFormatted: String(fRow[4] || "").trim(),
      sheetChecked,
      checked,
      isTotalRow,
      isNonDelTotalRow,
      isDeliveryTotalRow
    });
  }

  const computed = computeOverheadRightTableAndAnalysis_(leftRows);
  return {
    currentMonthFormatted,
    leftHeaders: [
      leftHeaders[0] || "Category",
      leftHeaders[1] || "Actual",
      leftHeaders[2] || "Budget",
      leftHeaders[3] || "Variance",
      leftHeaders[4] || "%"
    ],
    leftRows,
    ...computed
  };
}

/**
 * POST /api/triage { action: "eom_get_overhead_expenses", masterSheetId, clientName, reportMonthKey }
 */
export async function handleEomGetOverheadExpenses(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }
  try {
    const { masterSheetId, clientName, reportMonthKey } = req.body || {};
    let mId = extractSheetIdFromUrl(masterSheetId) || masterSheetId;
    if (!mId && clientName) {
      const routing = await resolveClientRoutingRow_(sheets, getCanonicalAcSheetId(), clientName);
      mId = routing?.masterSheetId || "";
    }
    if (!mId) {
      return res.status(400).json({ success: false, error: "Master Sheet ID is required." });
    }

    await ensureOverheadAlignmentAndMonth_(sheets, mId, reportMonthKey);
    const data = await readAndParseOverheadExpenses_(sheets, mId, null, clientName, "", reportMonthKey || null);

    return res.status(200).json({
      success: true,
      clientName,
      masterSheetId: mId,
      ...data
    });
  } catch (err) {
    console.error("❌ handleEomGetOverheadExpenses error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * POST /api/triage { action: "eom_preview_overhead_expenses", leftRows }
 * Recalculates the right-hand table (AB371:AG493) and difference suggestions on the server.
 */
export async function handleEomPreviewOverheadExpenses(req, res) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }
  try {
    const { leftRows } = req.body || {};
    if (!Array.isArray(leftRows)) {
      return res.status(400).json({ success: false, error: "leftRows array is required." });
    }
    if (leftRows.length > 250) {
      return res.status(400).json({ success: false, error: "Too many leftRows (max 250)." });
    }
    const computed = computeOverheadRightTableAndAnalysis_(leftRows);
    return res.status(200).json({
      success: true,
      ...computed
    });
  } catch (err) {
    console.error("❌ handleEomPreviewOverheadExpenses error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * POST /api/triage { action: "eom_add_zero_budget_category", masterSheetId, clientName, categories, checkboxOverrides }
 * Adds £0 budget category(s) to the first blank row AFTER all populated rows in Budget!A150:A250,
 * assigning £0 across all 3 financial years (G:R, V:AG, AK:AV).
 */
export async function handleEomAddZeroBudgetCategory(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }
  try {
    const { masterSheetId, clientSheetId, clientName, reportMonthKey = null, category, categories, checkboxOverrides, automationCommanderSheetId } = req.body || {};
    const mId = extractSheetIdFromUrl(masterSheetId) || masterSheetId;
    if (!mId) {
      return res.status(400).json({ success: false, error: "Master Sheet ID is required." });
    }

    let targetBudgetSheetId = extractSheetIdFromUrl(clientSheetId) || clientSheetId || "";
    if (!targetBudgetSheetId) {
      targetBudgetSheetId = await resolveClientSheetIdFromMaster({ clientName, masterSheetId: mId }).catch(() => "");
    }
    if (!targetBudgetSheetId) {
      return res.status(400).json({ success: false, error: "Client workspace sheet ID could not be resolved." });
    }
    if (sessionUser) {
      const mAuth = await verifyUserAuthorizedForSheet(sessionUser, mId, clientName, sheets);
      if (!mAuth.authorized) {
        return res.status(mAuth.status || 403).json({ success: false, error: mAuth.error || "Forbidden: Not authorized for this client." });
      }
      const cAuth = await verifyUserAuthorizedForSheet(sessionUser, targetBudgetSheetId, clientName || mAuth.clientName, sheets);
      if (!cAuth.authorized) {
        return res.status(cAuth.status || 403).json({ success: false, error: cAuth.error || "Forbidden: Not authorized for this client." });
      }
    }

    const catsToAdd = Array.isArray(categories)
      ? categories.map(c => String(c || "").trim()).filter(Boolean)
      : (category ? [String(category).trim()] : []);

    if (catsToAdd.length === 0) {
      return res.status(400).json({ success: false, error: "At least one category name is required." });
    }
    if (catsToAdd.length > 100) {
      return res.status(400).json({ success: false, error: "Too many categories in one request (max 100)." });
    }

    let addedRowsInfo = [];
    const directRes = await addZeroBudgetCategoriesDirect({
      clientSheetId: targetBudgetSheetId,
      clientName: clientName || "",
      categories: catsToAdd,
    });

    if (directRes?.handled) {
      if (directRes.statusCode && directRes.error) {
        return res.status(directRes.statusCode).json({ success: false, error: directRes.error });
      }
      addedRowsInfo = directRes.addedRowsInfo || [];
    } else {
      // Read Budget!A150:AV250 from Client Sheet with FORMULA render option so existing formulas are preserved
      const budgetResp = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: targetBudgetSheetId,
        range: "Budget!A150:AV250",
        valueRenderOption: "FORMULA"
      }));
      const budgetRows = budgetResp.data.values || [];

      const isMonthColIdx = (cIdx) =>
        (cIdx >= 6 && cIdx <= 17) ||
        (cIdx >= 21 && cIdx <= 32) ||
        (cIdx >= 36 && cIdx <= 47);

      let lastPopulatedSheetRow = 149; // So if completely empty, first blank row is 150
      const existingCategoryRowMap = new Map(); // lowercase category -> first matching sheetRow in 150..250

      for (let i = 0; i <= 100; i++) {
        const sRow = 150 + i;
        const r = budgetRows[i] || [];
        const catCell = String(r[0] ?? "").trim();
        if (catCell && !existingCategoryRowMap.has(catCell.toLowerCase())) {
          existingCategoryRowMap.set(catCell.toLowerCase(), sRow);
        }

        let hasMonthData = false;
        for (let c = 6; c <= 47; c++) {
          if (!isMonthColIdx(c)) continue;
          if (r[c] !== "" && r[c] !== undefined && r[c] !== null) {
            hasMonthData = true;
            break;
          }
        }

        if (catCell !== "" || hasMonthData) {
          lastPopulatedSheetRow = sRow;
        }
      }

      let nextTargetRow = lastPopulatedSheetRow + 1;
      const zeroTwelve = new Array(12).fill(0);
      const batchData = [];

      for (const catName of catsToAdd) {
        const existingRow = existingCategoryRowMap.get(catName.toLowerCase());
        let targetRow = existingRow;

        if (!targetRow) {
          if (nextTargetRow > 250) {
            return res.status(400).json({
              success: false,
              error: "The budget category list is full — no blank slots remain."
            });
          }
          targetRow = nextTargetRow;
          nextTargetRow++;

          batchData.push(
            { range: `Budget!A${targetRow}`, values: [[sanitizeFormulaInput(catName)]] },
            { range: `Budget!E${targetRow}`, values: [[0]] },
            { range: `Budget!G${targetRow}:R${targetRow}`, values: [zeroTwelve] },
            { range: `Budget!V${targetRow}:AG${targetRow}`, values: [zeroTwelve] },
            { range: `Budget!AK${targetRow}:AV${targetRow}`, values: [zeroTwelve] }
          );
          addedRowsInfo.push({ category: catName, sheetRow: targetRow, mode: "inserted_after_all" });
        } else {
          // Category already exists in Budget!A150:A250 -> populate ONLY blank month cells with £0 (preserving existing values/formulas untouched)
          const r = budgetRows[targetRow - 150] || [];
          for (const startIdx of [6, 21, 36]) {
            for (let k = 0; k < 12; k++) {
              const cIdx = startIdx + k;
              const cur = r[cIdx];
              if (cur === "" || cur === undefined || cur === null) {
                batchData.push({
                  range: `Budget!${colIdxToLetter_(cIdx)}${targetRow}`,
                  values: [[0]],
                });
              }
            }
          }
          addedRowsInfo.push({ category: catName, sheetRow: targetRow, mode: "filled_existing_blank_months" });
        }
      }

      if (batchData.length > 0) {
        await withRetry(() => sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: targetBudgetSheetId,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: batchData
          }
        }));
      }
    }

    // Re-read MgmtRep!A371:F493 so VLOOKUP in Col C picks up the new £0 budget categories
    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: mId });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      await syncVirtualMgmtRepGridNative(sheets, supaCtx.clientName, reportMonthKey || null, null);
    }
    const refreshed = await readAndParseOverheadExpenses_(sheets, mId, checkboxOverrides || null, clientName, targetBudgetSheetId, reportMonthKey || null);

    logPmaActivity(sheets, {
      automationCommanderSheetId: automationCommanderSheetId || DEFAULT_AC_SHEET_ID,
      category: "REPORTING",
      action: "Added £0 budget category",
      summary: `Added £0 budget category (${catsToAdd.join(", ")}) for ${clientName || mId}`,
      details: { clientName, masterSheetId: mId, addedRowsInfo }
    }).catch(() => { });

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      addedRowsInfo: isAdmin ? addedRowsInfo : addedRowsInfo.map(({ category: c, mode }) => ({ category: c, mode })),
      message: addedRowsInfo.length === 1
        ? (isAdmin
          ? `Added "${addedRowsInfo[0].category}" to Budget row ${addedRowsInfo[0].sheetRow} with £0 across all 3 financial years.`
          : `Added "${addedRowsInfo[0].category}" to budget with £0 across all 3 financial years.`)
        : (isAdmin
          ? `Added ${addedRowsInfo.length} £0 budget categories to the Budget tab (${addedRowsInfo.map(a => `${a.category} [row ${a.sheetRow}]`).join(", ")}).`
          : `Added ${addedRowsInfo.length} £0 budget categories (${addedRowsInfo.map(a => a.category).join(", ")}).`),
      ...refreshed
    });
  } catch (err) {
    console.error("❌ handleEomAddZeroBudgetCategory error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * POST /api/triage { action: "eom_confirm_overhead_expenses", masterSheetId, clientName, checkboxOverrides }
 * Commits the checked boxes from the modal to column F (MgmtRep!F372:F493) in the client's Master Sheet.
 */
export async function handleEomConfirmOverheadExpenses(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }
  try {
    const { masterSheetId, clientName, reportMonthKey, checkboxOverrides, automationCommanderSheetId } = req.body || {};
    let mId = extractSheetIdFromUrl(masterSheetId) || masterSheetId;
    if (!mId && clientName) {
      const routing = await resolveClientRoutingRow_(sheets, automationCommanderSheetId || getCanonicalAcSheetId(), clientName);
      mId = routing?.masterSheetId || "";
    }
    if (!mId) {
      return res.status(400).json({ success: false, error: "Master Sheet ID is required." });
    }
    if (!checkboxOverrides || typeof checkboxOverrides !== "object") {
      return res.status(400).json({ success: false, error: "checkboxOverrides map is required." });
    }
    if (Object.keys(checkboxOverrides).length > 250) {
      return res.status(400).json({ success: false, error: "Too many checkboxOverrides entries (max 250)." });
    }

    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: mId }).catch(() => null);
    const isPureRelMaster = Boolean(
      supaCtx?.masterMode === "supabase" &&
      (supaCtx?.phase9CalcMode === "pure_relational" || supaCtx?.gridStorageRetired)
    );

    let rawRows = [];
    if (isPureRelMaster) {
      const sb = getSupabaseAdmin();
      let mgmtGrid = null;
      if (sb && supaCtx.clientId) {
        const { data: cfgRow } = await sb
          .from("pulse_master_sync_configs")
          .select("master_mgmt_rep_grid")
          .eq("client_id", supaCtx.clientId)
          .maybeSingle();
        if (Array.isArray(cfgRow?.master_mgmt_rep_grid) && cfgRow.master_mgmt_rep_grid.length > 490) {
          const cachedYm = parseOutgoingsHeaderMonthKey_(cfgRow.master_mgmt_rep_grid?.[0]?.[1]);
          if (!reportMonthKey || cachedYm === reportMonthKey) {
            mgmtGrid = cfgRow.master_mgmt_rep_grid;
          }
        }
      }
      if (!mgmtGrid) {
        const computed = await computeNativeMgmtRepForClient({
          sheets: null,
          clientName: supaCtx.clientName || clientName,
          clientSheetId: supaCtx.clientSheetId || "",
          masterSheetId: supaCtx.masterSheetId || mId,
          reportMonthKey,
          persistToSupabase: true,
        });
        mgmtGrid = computed?.mgmtGrid || [];
      }
      rawRows = mgmtGrid.slice(371, 493).map((r) => (Array.isArray(r) ? r.slice(0, 6) : []));
    } else {
      const sheetsApi = sheets || (await getSheetsClient());
      // Read MgmtRep!A372:F493 (from Supabase virtual grid or Google Sheet) to build the exact 122-row boolean column
      const currentResp = await withRetry(() => sheetsApi.spreadsheets.values.get({
        spreadsheetId: mId,
        range: "MgmtRep!A372:F493",
        valueRenderOption: "UNFORMATTED_VALUE"
      }));
      rawRows = currentResp.data.values || [];
    }

    const colFValues = [];
    const checkedCategoriesMap = Object.create(null);
    let checkedCount = 0;
    for (let i = 0; i < 122; i++) {
      const sheetRow = 372 + i;
      const r = rawRows[i] || [];
      const cat = String(r[0] ?? "").trim();
      const isTotal = /^total other expenses/i.test(cat);

      if (!cat || isTotal) {
        colFValues.push([false]);
      } else if (Object.prototype.hasOwnProperty.call(checkboxOverrides, sheetRow)) {
        const val = Boolean(checkboxOverrides[sheetRow]);
        if (val) checkedCount++;
        colFValues.push([val]);
        checkedCategoriesMap[cat] = val;
      } else {
        const existingVal = Boolean(r[5] === true || String(r[5] || "").toUpperCase() === "TRUE");
        if (existingVal) checkedCount++;
        colFValues.push([existingVal]);
        checkedCategoriesMap[cat] = existingVal;
      }
    }

    const sheetsApi = isPureRelMaster ? null : (sheets || (await getSheetsClient()));
    if (!isPureRelMaster && (!supaCtx || supaCtx.masterMode !== "supabase")) {
      try {
        await withRetry(() => sheetsApi.spreadsheets.values.update({
          spreadsheetId: mId,
          range: "MgmtRep!F372:F493",
          valueInputOption: "RAW",
          requestBody: { values: colFValues }
        }));
      } catch (_) { }
    }

    await computeNativeMgmtRepForClient({
      sheets: sheetsApi,
      clientName: supaCtx?.clientName || clientName,
      masterSheetId: mId,
      reportMonthKey,
      checkedCategoriesOverride: checkedCategoriesMap,
      persistToSupabase: true,
    });

    const refreshed = await readAndParseOverheadExpenses_(sheetsApi, mId, null, supaCtx?.clientName || clientName, supaCtx?.clientSheetId || "", reportMonthKey || null);
    const effectiveMonthKey = reportMonthKey || monthStrToEomKey_(refreshed.currentMonthFormatted) || "";
    const finalisedAt = new Date().toISOString();
    let overheadFinalisedByMonth = Object.create(null);

    // Persist finalised status per client + report month in Supabase eom_reporting_control_state
    if (clientName && effectiveMonthKey && !FORBIDDEN_ALLOWLIST_KEYS.has(effectiveMonthKey.toLowerCase())) {
      try {
        const state = await getEomReportingControlState(sheets);
        const confKey = findClientKeyCaseInsensitive_(state.configsByClient, clientName);
        if (confKey && !FORBIDDEN_ALLOWLIST_KEYS.has(confKey.toLowerCase())) {
          const prevConf = Object.prototype.hasOwnProperty.call(state.configsByClient || {}, confKey)
            ? state.configsByClient[confKey] || {}
            : {};
          overheadFinalisedByMonth = Object.assign(Object.create(null), prevConf.overheadFinalisedByMonth || {});
          overheadFinalisedByMonth[effectiveMonthKey] = finalisedAt;
          state.configsByClient[confKey] = {
            ...prevConf,
            overheadFinalisedByMonth: { ...overheadFinalisedByMonth },
            updatedAt: finalisedAt,
          };
          await saveEomReportingControlState(state);
        }
      } catch (cfgErr) {
        console.warn("Could not persist overhead finalised status to Supabase state:", cfgErr.message);
      }
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: automationCommanderSheetId || DEFAULT_AC_SHEET_ID,
      category: "REPORTING",
      action: "Confirmed overhead expenses",
      summary: `Confirmed ${checkedCount} overhead expense rows in MgmtRep!F372:F493 for ${clientName || mId} (${effectiveMonthKey})`,
      details: { clientName, masterSheetId: mId, checkedCount, reportMonthKey: effectiveMonthKey, finalisedAt }
    }).catch(() => { });

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      finalisedAt,
      reportMonthKey: effectiveMonthKey,
      overheadFinalisedByMonth,
      message: isAdmin
        ? `Saved ${checkedCount} checked overhead expense categories to MgmtRep!F372:F493 for ${clientName || "client"}.`
        : `Saved ${checkedCount} checked overhead expense categories for ${clientName || "client"}.`,
      ...refreshed
    });
  } catch (err) {
    console.error("❌ handleEomConfirmOverheadExpenses error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

// ============================================================================
// REVENUE CHECK & RECONCILIATION
// ============================================================================

export async function ensureEomRevenueChecksTab_(sheets, spreadsheetId) {
  try {
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties.title"
    });
    const exists = meta.data.sheets?.some(s => s.properties?.title === "EomRevenueChecks");
    if (!exists) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: "EomRevenueChecks",
                  gridProperties: { rowCount: 1000, columnCount: 12, frozenRowCount: 1 }
                }
              }
            }
          ]
        }
      });
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: "EomRevenueChecks!A1:L1",
        valueInputOption: "RAW",
        requestBody: {
          values: [[
            "ClientName", "MonthKey", "ComparedAt", "PulseRevenue", "AccountingRevenue",
            "Variance", "MatchedCount", "DiscrepancyCount", "ComparisonDataJson",
            "NotesJson", "UpdatedBy", "TargetMonthLabel"
          ]]
        }
      });
    }
  } catch (err) {
    console.warn("[ensureEomRevenueChecksTab_] Note:", err.message);
  }
}

function cleanRevenueClientName_(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/(ltd|limited|inc|llc|corp|company|group)$/g, "")
    .trim();
}

function revenueNamesMatch_(name1, name2) {
  const c1 = cleanRevenueClientName_(name1);
  const c2 = cleanRevenueClientName_(name2);
  if (!c1 || !c2) return false;
  if (c1 === c2) return true;
  if (c1.length >= 4 && c2.length >= 4 && (c1.includes(c2) || c2.includes(c1))) return true;
  return false;
}

export function findRevenueSubsetSum_(items, targetAmount, tolerance = 0.05) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const bounded = items.slice(0, 40);
  // If all items sum to target
  const allSum = bounded.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0);
  if (Math.abs(allSum - targetAmount) <= tolerance) {
    return bounded;
  }
  const MAX_STEPS = 25000;
  let steps = 0;
  // 1 item
  for (let i = 0; i < bounded.length; i++) {
    if (++steps > MAX_STEPS) return null;
    if (Math.abs(bounded[i].amount - targetAmount) <= tolerance) {
      return [bounded[i]];
    }
  }
  // 2 items
  for (let i = 0; i < bounded.length; i++) {
    for (let j = i + 1; j < bounded.length; j++) {
      if (++steps > MAX_STEPS) return null;
      if (Math.abs(bounded[i].amount + bounded[j].amount - targetAmount) <= tolerance) {
        return [bounded[i], bounded[j]];
      }
    }
  }
  // 3 items
  for (let i = 0; i < bounded.length; i++) {
    for (let j = i + 1; j < bounded.length; j++) {
      for (let k = j + 1; k < bounded.length; k++) {
        if (++steps > MAX_STEPS) return null;
        if (Math.abs(bounded[i].amount + bounded[j].amount + bounded[k].amount - targetAmount) <= tolerance) {
          return [bounded[i], bounded[j], bounded[k]];
        }
      }
    }
  }
  // 4 items
  for (let i = 0; i < bounded.length; i++) {
    for (let j = i + 1; j < bounded.length; j++) {
      for (let k = j + 1; k < bounded.length; k++) {
        for (let l = k + 1; l < bounded.length; l++) {
          if (++steps > MAX_STEPS) return null;
          if (Math.abs(bounded[i].amount + bounded[j].amount + bounded[k].amount + bounded[l].amount - targetAmount) <= tolerance) {
            return [bounded[i], bounded[j], bounded[k], bounded[l]];
          }
        }
      }
    }
  }
  return null;
}

export function buildRevenueComparison_(accountingItems = [], pulseItems = [], existingNotes = {}, targetMonthLabel = "") {
  const usedAcct = new Set();
  const usedPulse = new Set();
  const matchedPairs = [];

  // 1. Exact invoice number match
  accountingItems.forEach((a, aIdx) => {
    if (usedAcct.has(aIdx) || !a.invoiceNumber) return;
    const cleanInv = String(a.invoiceNumber).trim().toUpperCase();
    const pIdx = pulseItems.findIndex((p, idx) => {
      if (usedPulse.has(idx)) return false;
      const refStr = `${p.jobName || ""} ${p.description || ""} ${p.code || ""}`.toUpperCase();
      return refStr.includes(cleanInv) && Math.abs(a.amount - p.amount) <= 0.01;
    });
    if (pIdx !== -1) {
      matchedPairs.push({
        id: `pair-${matchedPairs.length + 1}`,
        type: "exact_invoice",
        matchType: "Invoice number match",
        accounting: [a],
        pulse: [pulseItems[pIdx]],
        clientName: pulseItems[pIdx].clientName || a.clientName,
        totalAmount: a.amount
      });
      usedAcct.add(aIdx);
      usedPulse.add(pIdx);
    }
  });

  // 2. Exact client name + exact amount match (1-to-1)
  accountingItems.forEach((a, aIdx) => {
    if (usedAcct.has(aIdx)) return;
    const pIdx = pulseItems.findIndex((p, idx) => {
      if (usedPulse.has(idx)) return false;
      return revenueNamesMatch_(a.clientName, p.clientName) && Math.abs(a.amount - p.amount) <= 0.01;
    });
    if (pIdx !== -1) {
      matchedPairs.push({
        id: `pair-${matchedPairs.length + 1}`,
        type: "exact_match",
        matchType: "Exact client & amount match",
        accounting: [a],
        pulse: [pulseItems[pIdx]],
        clientName: pulseItems[pIdx].clientName || a.clientName,
        totalAmount: a.amount
      });
      usedAcct.add(aIdx);
      usedPulse.add(pIdx);
    }
  });

  // 3. 1 Accounting invoice matches sum of multiple Pulse jobs for same client
  accountingItems.forEach((a, aIdx) => {
    if (usedAcct.has(aIdx)) return;
    const candidateIndices = [];
    pulseItems.forEach((p, pIdx) => {
      if (!usedPulse.has(pIdx) && revenueNamesMatch_(a.clientName, p.clientName)) {
        candidateIndices.push(pIdx);
      }
    });
    if (candidateIndices.length > 1) {
      const candidates = candidateIndices.map(i => ({ idx: i, amount: pulseItems[i].amount }));
      const subset = findRevenueSubsetSum_(candidates, a.amount);
      if (subset && subset.length > 1) {
        matchedPairs.push({
          id: `pair-${matchedPairs.length + 1}`,
          type: "multi_pulse",
          matchType: `1 invoice matches ${subset.length} Pulse jobs`,
          accounting: [a],
          pulse: subset.map(s => pulseItems[s.idx]),
          clientName: a.clientName,
          totalAmount: a.amount
        });
        usedAcct.add(aIdx);
        subset.forEach(s => usedPulse.add(s.idx));
      }
    }
  });

  // 4. Multiple Accounting invoices match 1 Pulse job for same client
  pulseItems.forEach((p, pIdx) => {
    if (usedPulse.has(pIdx)) return;
    const candidateIndices = [];
    accountingItems.forEach((a, aIdx) => {
      if (!usedAcct.has(aIdx) && revenueNamesMatch_(a.clientName, p.clientName)) {
        candidateIndices.push(aIdx);
      }
    });
    if (candidateIndices.length > 1) {
      const candidates = candidateIndices.map(i => ({ idx: i, amount: accountingItems[i].amount }));
      const subset = findRevenueSubsetSum_(candidates, p.amount);
      if (subset && subset.length > 1) {
        matchedPairs.push({
          id: `pair-${matchedPairs.length + 1}`,
          type: "multi_accounting",
          matchType: `${subset.length} invoices match 1 Pulse job`,
          accounting: subset.map(s => accountingItems[s.idx]),
          pulse: [p],
          clientName: p.clientName,
          totalAmount: p.amount
        });
        usedPulse.add(pIdx);
        subset.forEach(s => usedAcct.add(s.idx));
      }
    }
  });

  // 5. Client variances (same client present on both sides but total amounts differ)
  const remainingAcctByClient = new Map();
  accountingItems.forEach((a, aIdx) => {
    if (usedAcct.has(aIdx)) return;
    const norm = cleanRevenueClientName_(a.clientName);
    if (!remainingAcctByClient.has(norm)) remainingAcctByClient.set(norm, { clientName: a.clientName, items: [] });
    remainingAcctByClient.get(norm).items.push(a);
  });

  const remainingPulseByClient = new Map();
  pulseItems.forEach((p, pIdx) => {
    if (usedPulse.has(pIdx)) return;
    const norm = cleanRevenueClientName_(p.clientName);
    if (!remainingPulseByClient.has(norm)) remainingPulseByClient.set(norm, { clientName: p.clientName, items: [] });
    remainingPulseByClient.get(norm).items.push(p);
  });

  const clientVariances = [];
  remainingPulseByClient.forEach((pulseGroup, pNorm) => {
    // Look for matching accounting client
    let matchedAcctNorm = null;
    for (const aNorm of remainingAcctByClient.keys()) {
      if (revenueNamesMatch_(pNorm, aNorm)) {
        matchedAcctNorm = aNorm;
        break;
      }
    }

    if (matchedAcctNorm) {
      const acctGroup = remainingAcctByClient.get(matchedAcctNorm);
      const totalAcct = acctGroup.items.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0);
      const totalPulse = pulseGroup.items.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0);
      const diff = totalPulse - totalAcct;

      const varianceKey = `var-${pNorm}`;
      const noteObj = existingNotes[varianceKey] || {};

      if (Math.abs(diff) <= 0.05) {
        // Balanced aggregate match across all items for this client
        matchedPairs.push({
          id: `pair-${matchedPairs.length + 1}`,
          type: "client_total_match",
          matchType: "Client total match",
          accounting: acctGroup.items,
          pulse: pulseGroup.items,
          clientName: pulseGroup.clientName || acctGroup.clientName,
          totalAmount: totalPulse
        });
      } else {
        clientVariances.push({
          id: varianceKey,
          itemKey: varianceKey,
          clientName: pulseGroup.clientName || acctGroup.clientName,
          totalPulse,
          totalAccounting: totalAcct,
          appTotal: totalAcct,
          dashTotal: totalPulse,
          difference: diff,
          accounting: acctGroup.items,
          pulse: pulseGroup.items,
          reasonTag: noteObj.reasonTag || "",
          noteText: noteObj.noteText || ""
        });
      }

      // Mark as used
      remainingAcctByClient.delete(matchedAcctNorm);
      remainingPulseByClient.delete(pNorm);
    }
  });

  // Sort variances descending by absolute difference
  clientVariances.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));

  // 6. Remaining Unmatched Accounting Invoices
  const unmatchedAccounting = [];
  remainingAcctByClient.forEach(group => {
    group.items.forEach(a => {
      const itemKey = `unrec-acct-${a.id}`;
      const noteObj = existingNotes[itemKey] || {};
      unmatchedAccounting.push({
        ...a,
        itemKey,
        reasonTag: noteObj.reasonTag || "",
        noteText: noteObj.noteText || ""
      });
    });
  });

  // 7. Remaining Unmatched Pulse Jobs
  const unmatchedPulse = [];
  remainingPulseByClient.forEach(group => {
    group.items.forEach(p => {
      const itemKey = `unrec-pulse-${p.id}`;
      const noteObj = existingNotes[itemKey] || {};
      unmatchedPulse.push({
        ...p,
        itemKey,
        reasonTag: noteObj.reasonTag || "",
        noteText: noteObj.noteText || ""
      });
    });
  });

  const totalPulseRevenue = pulseItems.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0);
  const totalAccountingRevenue = accountingItems.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0);
  const totalVariance = totalPulseRevenue - totalAccountingRevenue;

  return {
    targetMonthLabel,
    totalPulseRevenue,
    totalAccountingRevenue,
    totalVariance,
    matchedCount: matchedPairs.length,
    discrepancyCount: clientVariances.length + unmatchedAccounting.length + unmatchedPulse.length,
    comparisonData: {
      matchedPairs,
      clientVariances,
      unmatchedAccounting,
      unmatchedPulse
    },
    notes: existingNotes
  };
}

function matchesRevenueMonthKey_(dateVal, monthKey) {
  if (!dateVal || !monthKey) return false;
  if (typeof dateVal === "number" && dateVal > 20000 && dateVal < 70000) {
    const d = new Date(Math.round((dateVal - 25569) * 86400 * 1000));
    if (!isNaN(d.getTime())) {
      const y = d.getUTCFullYear();
      const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
      if (`${y}-${mo}` === monthKey) return true;
    }
    return false;
  }
  const str = String(dateVal).trim();
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const ser = parseFloat(str);
    if (ser > 20000 && ser < 70000) {
      const d = new Date(Math.round((ser - 25569) * 86400 * 1000));
      if (!isNaN(d.getTime())) {
        const y = d.getUTCFullYear();
        const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
        if (`${y}-${mo}` === monthKey) return true;
      }
      return false;
    }
  }
  if (str.startsWith(monthKey)) return true;

  const m = str.match(/^(\d{4})[-/](\d{1,2})/);
  if (m) {
    const y = m[1];
    const mo = String(m[2]).padStart(2, "0");
    if (`${y}-${mo}` === monthKey) return true;
  }
  const m2 = str.match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (m2) {
    const y = m2[3];
    const mo = String(m2[2]).padStart(2, "0");
    if (`${y}-${mo}` === monthKey) return true;
  }
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    if (`${y}-${mo}` === monthKey) return true;
  }
  return false;
}

function parseRevFromAppRowsToAccountingItems_(rfaRows = [], monthKey) {
  const accountingItems = [];
  (rfaRows || []).forEach((r, idx) => {
    const rawDate = r?.[5];
    if (!matchesRevenueMonthKey_(rawDate, monthKey)) {
      return;
    }
    const dateStr =
      typeof rawDate === "number" && rawDate > 20000 && rawDate < 70000
        ? new Date(Math.round((rawDate - 25569) * 86400 * 1000)).toISOString().slice(0, 10)
        : String(rawDate || "").trim();
    const amt = parseFloat(String(r[4] || "").replace(/[£,\s]/g, "")) || 0;
    const rawStatus = String(r[6] || (amt > 0 ? "Authorised" : "")).trim();
    const draftAmt = parseFloat(String(r[7] || "").replace(/[£,\s]/g, "")) || 0;
    const isDraft =
      rawStatus.toLowerCase().includes("draft") ||
      rawStatus.toLowerCase().includes("awaiting") ||
      rawStatus.toLowerCase().includes("submitted") ||
      (amt === 0 && draftAmt > 0);

    if (r[1] || r[2]) {
      accountingItems.push({
        id: String(r[0] || `acct-${idx}`),
        clientName: String(r[1] || "Unknown Client").trim(),
        invoiceNumber: String(r[2] || "").trim() || (isDraft ? "[Draft]" : ""),
        description: String(r[3] || "").trim(),
        amount: isDraft ? 0 : amt, // Strictly 0 recognized revenue for drafts
        draftAmount: isDraft ? (draftAmt || amt) : 0,
        isDraft,
        status: isDraft ? (rawStatus || "Draft") : "Authorised",
        date: dateStr
      });
    }
  });
  return accountingItems;
}

export async function extractRevenueItemsFromMasterSheet_(sheets, masterSheetId, monthKey, clientSheetId = null, clientName = "") {
  let accountingItems = [];
  const pulseItems = [];

  const [yStr, mStr] = String(monthKey || "").split("-");
  const targetYear = parseInt(yStr, 10);
  const targetMonth = parseInt(mStr, 10) - 1; // 0-indexed
  const hasValidMonth = !isNaN(targetYear) && !isNaN(targetMonth);

  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
  const isPureRelMaster = Boolean(
    supaCtx?.masterMode === "supabase" &&
    (supaCtx?.phase9CalcMode === "pure_relational" || supaCtx?.gridStorageRetired)
  );

  let resolvedClientSheetId = clientSheetId || supaCtx?.clientSheetId || "";
  if (hasValidMonth && !resolvedClientSheetId && masterSheetId && !isPureRelMaster) {
    resolvedClientSheetId = await resolveClientSheetIdFromMaster({ clientName, masterSheetId }).catch(() => "");
  }

  let rfaResp = null;
  let monthlyResp = null;
  let confResp = null;

  if (isPureRelMaster) {
    const [{ preloadClientRelationalMasterBundle, buildBaseRawMasterTabsFromBundle }, { loadNativeClientTabRecordsBatch }] =
      await Promise.all([
        import("./relationalMasterService.js"),
        import("./nativeClientCalcService.js"),
      ]);
    const [mBundle, clientRecs] = await Promise.all([
      preloadClientRelationalMasterBundle(supaCtx, { tables: ["invoices"], source: "db" }),
      hasValidMonth
        ? loadNativeClientTabRecordsBatch(supaCtx, ["Monthly", "Confirmed"], {
          source: "db",
          valuesOnly: true,
          includeNotes: false,
        })
        : Promise.resolve(null),
    ]);
    if (!mBundle) {
      throw new Error("Could not load relational accounting invoices.");
    }
    const built = buildBaseRawMasterTabsFromBundle(mBundle, ["RevFromApp"]);
    rfaResp = { data: { values: (built?.RevFromApp || []).slice(1, 5000) } };
    if (hasValidMonth) {
      if (!clientRecs?.Monthly?.values_grid) {
        throw new Error("Could not load relational Monthly revenue data.");
      }
      monthlyResp = { data: { values: clientRecs.Monthly.values_grid.slice(0, 2850) } };
      if (clientRecs?.Confirmed?.values_grid) {
        confResp = { data: { values: clientRecs.Confirmed.values_grid.slice(1, 5000) } };
      }
    }
  } else {
    const activeSheets = sheets || (await getSheetsClient());
    [rfaResp, monthlyResp, confResp] = await Promise.all([
      withRetry(() => activeSheets.spreadsheets.values.get({
        spreadsheetId: masterSheetId,
        range: "RevFromApp!A2:H5000",
        valueRenderOption: "FORMATTED_VALUE"
      })),
      hasValidMonth
        ? withRetry(() => activeSheets.spreadsheets.values.get({
          spreadsheetId: resolvedClientSheetId || masterSheetId,
          range: resolvedClientSheetId ? "Monthly!A1:H2850" : "MthlyClient!A1:H2850",
          valueRenderOption: "UNFORMATTED_VALUE",
          dateTimeRenderOption: "SERIAL_NUMBER"
        }))
        : Promise.resolve(null),
      hasValidMonth && resolvedClientSheetId
        ? withRetry(() => activeSheets.spreadsheets.values.get({
          spreadsheetId: resolvedClientSheetId,
          range: "Confirmed!A2:BJ5000",
          valueRenderOption: "UNFORMATTED_VALUE",
          dateTimeRenderOption: "SERIAL_NUMBER"
        })).catch((cErr) => {
          console.warn("Could not check recharged expenses from Confirmed:", cErr.message);
          return null;
        })
        : Promise.resolve(null),
    ]);
  }

  // 1. Parse RevFromApp (strictly matching target monthKey)
  if (rfaResp) {
    const rfaRows = rfaResp.data?.values || [];
    accountingItems = parseRevFromAppRowsToAccountingItems_(rfaRows, monthKey);
  }

  // 2. Parse Monthly tab directly from Client Sheet (falling back to MthlyClient on Master Sheet)
  if (hasValidMonth && monthlyResp) {
    try {
      const monthlyRows = monthlyResp?.data?.values || [];

      const isMatchDate = (val) => {
        if (typeof val === "number" && val > 30000 && val < 60000) {
          const d = new Date(Math.round((val - 25569) * 86400 * 1000));
          return d.getUTCFullYear() === targetYear && d.getUTCMonth() === targetMonth;
        }
        return false;
      };
      const isAnyDate = (val) => (typeof val === "number" && val > 30000 && val < 60000);

      let startRow = -1;
      let endRow = monthlyRows.length;
      for (let i = 0; i < monthlyRows.length; i++) {
        if (isMatchDate(monthlyRows[i]?.[0])) {
          startRow = i;
          break;
        }
      }

      if (startRow !== -1) {
        for (let i = startRow + 1; i < monthlyRows.length; i++) {
          if (isAnyDate(monthlyRows[i]?.[0])) {
            endRow = i;
            break;
          }
        }
        for (let i = startRow + 4; i <= endRow - 3; i++) {
          const row = monthlyRows[i];
          if (!row) continue;
          const client = row[2];
          const job = row[3];
          const type = row[4];
          const sales = parseFloat(String(row[5] || "").replace(/[£,\s]/g, "")) || 0;
          if (client && String(client).trim() !== "" && sales > 0) {
            pulseItems.push({
              id: `pulse-${i}`,
              clientName: String(client).trim(),
              jobName: String(job || "").trim(),
              type: String(type || "").trim(),
              amount: sales
            });
          }
        }
      }
    } catch (mErr) {
      console.warn("Could not read Monthly tab:", mErr.message);
    }
  }

  // 2b. Add invoiced Confirmed recharged expenses (AU/BB/BI) for target monthKey so gross accounting totals reconcile
  if (hasValidMonth && resolvedClientSheetId && confResp) {
    try {
      if (resolvedClientSheetId) {
        const confRows = confResp?.data?.values || [];
        const rechSlots = [
          { ref: 42, sent: 43, status: 45, rech: 46 },
          { ref: 49, sent: 50, status: 52, rech: 53 },
          { ref: 56, sent: 57, status: 59, rech: 60 },
        ];
        const parseMoneyCell = (v) => (typeof v === "number" ? v : (parseFloat(String(v || "").replace(/[£$€,\s]/g, "")) || 0));

        let curClient = "";
        let curJob = "";
        for (let rIdx = 0; rIdx < confRows.length; rIdx++) {
          const cr = confRows[rIdx] || [];
          const cStr = String(cr[0] || "").trim();
          const jStr = String(cr[1] || "").trim();
          if (cStr) curClient = cStr;
          if (jStr) curJob = jStr;
          else if (cStr && !jStr) curJob = "";
          if (!curClient) continue;

          for (let sIdx = 0; sIdx < rechSlots.length; sIdx++) {
            const slot = rechSlots[sIdx];
            const rechAmt = parseMoneyCell(cr[slot.rech]);
            if (rechAmt <= 0) continue;

            const refStr = String(cr[slot.ref] || "").trim();
            const rawStatus = cr[slot.status];
            const stLower = String(rawStatus || "").trim().toLowerCase();
            if (!refStr || isPlaceholderInvoice(refStr, rawStatus)) continue;
            if (stLower.includes("draft") || stLower.includes("unsent") || stLower.includes("placeholder")) continue;

            const sentVal = cr[slot.sent];
            let dateMatches = false;
            if (typeof sentVal === "number" && sentVal > 30000 && sentVal < 60000) {
              const d = new Date(Math.round((sentVal - 25569) * 86400 * 1000));
              dateMatches = d.getUTCFullYear() === targetYear && d.getUTCMonth() === targetMonth;
            } else if (sentVal) {
              const parsedD = parseSheetDate(sentVal);
              if (parsedD && parsedD.getFullYear() === targetYear && parsedD.getMonth() === targetMonth) {
                dateMatches = true;
              } else if (matchesRevenueMonthKey_(sentVal, monthKey)) {
                dateMatches = true;
              }
            }
            if (!dateMatches) continue;

            pulseItems.push({
              id: `pulse-rech-${rIdx}-${sIdx}`,
              clientName: curClient,
              jobName: curJob ? `${curJob} (recharged expenses)` : "Recharged expenses",
              type: "Recharged expenses",
              amount: Math.round(rechAmt * 100) / 100
            });
          }
        }
      }
    } catch (rechErr) {
      console.warn("Could not read Confirmed recharged expenses:", rechErr.message);
    }
  }

  // Fallback: If Monthly tab block yielded 0 items, check RevComp!A10:D
  if (pulseItems.length === 0) {
    try {
      let rcRows = [];
      if (isPureRelMaster) {
        const { loadPersistedOrEvaluateMasterComparisonTab } = await import("./nativeMasterComparisonService.js");
        const rcGrid = await loadPersistedOrEvaluateMasterComparisonTab(supaCtx, "RevComp");
        rcRows = (rcGrid || []).slice(10, 150);
      } else {
        const rcResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: masterSheetId,
          range: "RevComp!A10:D150",
          valueRenderOption: "FORMATTED_VALUE"
        }));
        rcRows = (rcResp.data.values || []).slice(1);
      }
      rcRows.forEach((r, idx) => {
        const client = String(r[0] || "").trim();
        const dashRev = parseFloat(String(r[1] || "").replace(/[£,\s]/g, "")) || 0;
        if (client && dashRev > 0) {
          pulseItems.push({
            id: `revcomp-${idx}`,
            clientName: client,
            jobName: "Recognised revenue",
            type: "Monthly",
            amount: dashRev
          });
        }
      });
    } catch (rcErr) {
      console.warn("Could not fallback read RevComp:", rcErr.message);
    }
  }

  return { accountingItems, pulseItems };
}

const EOM_REVENUE_CHECKS_STATE_KEY = "eom_revenue_checks_state";

function makeRevCheckKey_(clientName, monthKey) {
  return `${String(clientName || "").trim()}::${String(monthKey || "").trim()}`;
}

export async function getOrSeedEomRevenueChecksState_(sheets, automationCommanderSheetId) {
  const sb = getSupabaseAdmin();
  if (sb) {
    try {
      const { data: existing } = await sb
        .from("system_config")
        .select("value")
        .eq("key", EOM_REVENUE_CHECKS_STATE_KEY)
        .maybeSingle();

      if (existing?.value && typeof existing.value === "object" && existing.value.checks && typeof existing.value.checks === "object") {
        return {
          checks: { ...existing.value.checks },
          seededAt: existing.value.seededAt || null,
          updatedAt: existing.value.updatedAt || null,
        };
      }
    } catch (err) {
      console.warn("[getOrSeedEomRevenueChecksState_] Read error:", err.message);
    }
  }

  const acIdClean = extractSheetIdFromUrl(automationCommanderSheetId) || automationCommanderSheetId || getCanonicalAcSheetId();
  const checks = {};
  if (acIdClean) {
    try {
      const activeSheets = sheets || (await getSheetsClient().catch(() => null));
      if (activeSheets) {
        await ensureEomRevenueChecksTab_(activeSheets, acIdClean);
        const resp = await withRetry(() => activeSheets.spreadsheets.values.get({
          spreadsheetId: acIdClean,
          range: "EomRevenueChecks!A2:L2000",
        }));
        for (const match of (resp.data.values || [])) {
          if (!match?.[0] || !match?.[1]) continue;
          let comparisonData = {};
          let notes = {};
          try { comparisonData = JSON.parse(match[8] || "{}"); } catch (e) { }
          try { notes = JSON.parse(match[9] || "{}"); } catch (e) { }
          const rec = {
            clientName: String(match[0]),
            monthKey: String(match[1]),
            comparedAt: String(match[2] || ""),
            totalPulseRevenue: parseFloat(match[3]) || 0,
            totalAccountingRevenue: parseFloat(match[4]) || 0,
            totalVariance: parseFloat(match[5]) || 0,
            matchedCount: parseInt(match[6], 10) || 0,
            discrepancyCount: parseInt(match[7], 10) || 0,
            comparisonData,
            notes,
            updatedBy: String(match[10] || ""),
            targetMonthLabel: String(match[11] || ""),
          };
          checks[makeRevCheckKey_(rec.clientName, rec.monthKey)] = rec;
        }
      }
    } catch (sheetErr) {
      console.warn("[getOrSeedEomRevenueChecksState_] AC sheet seed fallback:", sheetErr.message);
    }
  }

  const nowIso = new Date().toISOString();
  const payload = { checks, seededAt: nowIso, updatedAt: nowIso };
  if (sb) {
    await sb.from("system_config").upsert(
      {
        key: EOM_REVENUE_CHECKS_STATE_KEY,
        value: payload,
        description: "EOM revenue comparison checks migrated from EomRevenueChecks tab",
        updated_by: "System (Migration Seed)",
      },
      { onConflict: "key" }
    );
  }
  return payload;
}

async function saveRevenueCheckToStore_(sheets, automationCommanderSheetId, clientName, monthKey, resultPayload, userEmail) {
  const cacheKey = `pulse:eom:revcheck:${clientName}:${monthKey}`;
  if (redisClient?.isOpen) {
    try {
      await redisClient.set(cacheKey, JSON.stringify(resultPayload), { EX: 86400 * 60 });
    } catch (e) {
      console.warn("Redis revenue check set error:", e.message);
    }
  }

  const nowIso = new Date().toISOString();
  const sb = getSupabaseAdmin();
  if (sb) {
    try {
      const state = await getOrSeedEomRevenueChecksState_(sheets, automationCommanderSheetId);
      const record = {
        clientName,
        monthKey,
        comparedAt: nowIso,
        totalPulseRevenue: resultPayload.totalPulseRevenue || 0,
        totalAccountingRevenue: resultPayload.totalAccountingRevenue || 0,
        totalVariance: resultPayload.totalVariance || 0,
        matchedCount: resultPayload.matchedCount || 0,
        discrepancyCount: resultPayload.discrepancyCount || 0,
        comparisonData: resultPayload.comparisonData || {},
        notes: resultPayload.notes || {},
        updatedBy: userEmail || "System",
        targetMonthLabel: resultPayload.targetMonthLabel || "",
      };
      state.checks[makeRevCheckKey_(clientName, monthKey)] = record;
      await sb.from("system_config").upsert(
        {
          key: EOM_REVENUE_CHECKS_STATE_KEY,
          value: {
            checks: state.checks,
            seededAt: state.seededAt || nowIso,
            updatedAt: nowIso,
          },
          description: "EOM revenue comparison checks migrated from EomRevenueChecks tab",
          updated_by: userEmail || "System (EOM)",
        },
        { onConflict: "key" }
      );
    } catch (sbErr) {
      console.error("Failed to persist revenue check to Supabase system_config:", sbErr.message);
    }
  }

  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  if (!supaControlPlane && sheets && automationCommanderSheetId) {
    try {
      await ensureEomRevenueChecksTab_(sheets, automationCommanderSheetId);
      const resp = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: automationCommanderSheetId,
        range: "EomRevenueChecks!A2:L2000"
      }));
      const rows = resp.data.values || [];
      const existingIdx = rows.findIndex(r => r[0] === clientName && r[1] === monthKey);
      const compDataJson = JSON.stringify(resultPayload.comparisonData || {});
      const notesJson = JSON.stringify(resultPayload.notes || {});
      const rowValues = [
        clientName,
        monthKey,
        nowIso,
        resultPayload.totalPulseRevenue || 0,
        resultPayload.totalAccountingRevenue || 0,
        resultPayload.totalVariance || 0,
        resultPayload.matchedCount || 0,
        resultPayload.discrepancyCount || 0,
        compDataJson,
        notesJson,
        userEmail || "System",
        resultPayload.targetMonthLabel || ""
      ];

      if (existingIdx === -1) {
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId,
          range: "EomRevenueChecks!A:L",
          valueInputOption: "RAW",
          requestBody: { values: [rowValues] }
        }));
      } else {
        const sheetRow = existingIdx + 2;
        await withRetry(() => sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId,
          range: `EomRevenueChecks!A${sheetRow}:L${sheetRow}`,
          valueInputOption: "RAW",
          requestBody: { values: [rowValues] }
        }));
      }
    } catch (err) {
      console.error("Failed to persist revenue check to Automation Commander:", err.message);
    }
  }
}

async function getRevenueCheckFromStore_(sheets, automationCommanderSheetId, clientName, monthKey) {
  const cacheKey = `pulse:eom:revcheck:${clientName}:${monthKey}`;
  if (redisClient?.isOpen) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (e) {
      console.warn("Redis revenue check get error:", e.message);
    }
  }

  try {
    const sb = getSupabaseAdmin();
    if (sb) {
      const state = await getOrSeedEomRevenueChecksState_(sheets, automationCommanderSheetId);
      const match = state.checks?.[makeRevCheckKey_(clientName, monthKey)] || null;
      if (match) {
        if (redisClient?.isOpen) {
          redisClient.set(cacheKey, JSON.stringify(match), { EX: 86400 * 60 }).catch(() => { });
        }
        return match;
      }
      return null;
    }

    if (!sheets || !automationCommanderSheetId) return null;
    await ensureEomRevenueChecksTab_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomRevenueChecks!A2:L2000"
    }));
    const rows = resp.data.values || [];
    const match = rows.find(r => r[0] === clientName && r[1] === monthKey);
    if (!match) return null;

    let comparisonData = {};
    let notes = {};
    try { comparisonData = JSON.parse(match[8] || "{}"); } catch (e) { }
    try { notes = JSON.parse(match[9] || "{}"); } catch (e) { }

    const result = {
      clientName: match[0],
      monthKey: match[1],
      comparedAt: match[2],
      totalPulseRevenue: parseFloat(match[3]) || 0,
      totalAccountingRevenue: parseFloat(match[4]) || 0,
      totalVariance: parseFloat(match[5]) || 0,
      matchedCount: parseInt(match[6], 10) || 0,
      discrepancyCount: parseInt(match[7], 10) || 0,
      comparisonData,
      notes,
      updatedBy: match[10] || "",
      targetMonthLabel: match[11] || ""
    };

    if (redisClient?.isOpen) {
      redisClient.set(cacheKey, JSON.stringify(result), { EX: 86400 * 60 }).catch(() => { });
    }
    return result;
  } catch (err) {
    console.warn("Error reading from EomRevenueChecks:", err.message);
    return null;
  }
}

export async function autoCompleteRevenueCheckTask_(sheets, automationCommanderSheetId, clientName, workMonthKey) {
  try {
    // 1. Try explicit linkedFunction: "revenue_check"
    const byFn = await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, clientName, "revenue_check", workMonthKey);
    if (byFn) return true;

    // 2. Try task name matching "compare dashboard month to xero" or "revenue comparison"
    if (!workMonthKey || !automationCommanderSheetId) return false;
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [workMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const clientList = sbState.definitionsByClient[clientName] || [];
      const revTask = clientList.find((t) => {
        if (!t?.taskId || t.active === false) return false;
        const resolvedName = String((t.templateId ? templateById[t.templateId]?.name : "") || t.taskName || t.name || "").toLowerCase();
        const rawName = String(t.taskName || "").toLowerCase();
        const matches = (s) =>
          s.includes("compare dashboard month to xero") ||
          s.includes("revenue comparison") ||
          s.includes("revcomp");
        return matches(resolvedName) || matches(rawName);
      });
      if (!revTask) return false;
      const nowDoneIso = new Date().toISOString();
      await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, workMonthKey, clientName, (statuses) => {
        statuses[revTask.taskId] = {
          ...(statuses[revTask.taskId] || {}),
          status: "done",
          completedAt: nowDoneIso,
        };
        return statuses;
      });
      mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, revTask.taskId, workMonthKey, "done", nowDoneIso);
      return true;
    }

    const clientTasksR = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomClientTasks!A2:H5000"
    }));
    const clientTasks = clientTasksR.data.values || [];
    const revTask = clientTasks.find(r =>
      r[0] && r[1] === clientName &&
      (String(r[3] || "").toLowerCase().includes("compare dashboard month to xero") ||
        String(r[3] || "").toLowerCase().includes("revenue comparison") ||
        String(r[3] || "").toLowerCase().includes("revcomp")) &&
      (r[5] !== "FALSE" && r[5] !== false)
    );
    if (!revTask) return false;

    const taskId = revTask[0];
    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomMonthlyStatus!A2:E200000"
    }));
    const statusRows = statusResp.data.values || [];
    const existingIdx = statusRows.findIndex(r => r[0] === clientName && r[1] === taskId && r[2] === workMonthKey);
    const nowDoneIso = new Date().toISOString();
    await syncEomTaskStatusToSupabase_(clientName, workMonthKey, taskId, "done", nowDoneIso);
    if (existingIdx === -1) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId,
        range: "EomMonthlyStatus!A:E",
        valueInputOption: "RAW",
        requestBody: { values: [[clientName, taskId, workMonthKey, "done", nowDoneIso]] }
      }));
    } else {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId,
        range: `EomMonthlyStatus!D${existingIdx + 2}:E${existingIdx + 2}`,
        valueInputOption: "RAW",
        requestBody: { values: [["done", nowDoneIso]] }
      }));
    }
    return true;
  } catch (e) {
    return false;
  }
}

export async function handleEomGetRevenueCheck(req, res, sheets) {
  let { clientName, monthKey, forceRefresh } = req.body;
  if (typeof clientName === "object" && clientName !== null) {
    clientName = clientName.clientName || clientName.name || "";
  }
  clientName = String(clientName || "").trim();
  const cleanMonthKey = String(monthKey || "").trim();
  const automationCommanderSheetId = getCanonicalAcSheetId();
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  const needsLegacyAcId = !supaControlPlane || shouldDualWriteLegacyControlPlaneSheets();
  if (!clientName || !cleanMonthKey || (needsLegacyAcId && !automationCommanderSheetId)) {
    return res.status(400).json({ success: false, error: "Missing clientName or monthKey" });
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cleanMonthKey)) {
    return res.status(400).json({ success: false, error: "Invalid monthKey. Expected YYYY-MM." });
  }

  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, clientName)) {
    return res.status(403).json({ success: false, error: "Unauthorized" });
  }

  try {
    if (!forceRefresh) {
      const stored = await getRevenueCheckFromStore_(sheets, automationCommanderSheetId, clientName, cleanMonthKey);
      if (stored) {
        return res.status(200).json({ success: true, comparison: stored });
      }
    }

    // Do NOT automatically run comparison on client select.
    // Return notRunYet: true so the user is prompted with the "Run revenue comparison" button.
    return res.status(200).json({
      success: true,
      notRunYet: true,
      comparison: null,
      clientName,
      monthKey: cleanMonthKey
    });
  } catch (err) {
    console.error("❌ handleEomGetRevenueCheck error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomRunRevenueComparison(req, res, sheets) {
  let { clientName, monthKey } = req.body;
  if (typeof clientName === "object" && clientName !== null) {
    clientName = clientName.clientName || clientName.name || "";
  }
  clientName = String(clientName || "").trim();
  const cleanMonthKey = String(monthKey || "").trim();
  const automationCommanderSheetId = getCanonicalAcSheetId();
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  const needsLegacyAcId = !supaControlPlane || shouldDualWriteLegacyControlPlaneSheets();
  const sb = getSupabaseAdmin();
  if (!clientName || !cleanMonthKey || (needsLegacyAcId && !automationCommanderSheetId)) {
    return res.status(400).json({ success: false, error: "Missing clientName or monthKey" });
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cleanMonthKey)) {
    return res.status(400).json({ success: false, error: "Invalid monthKey. Expected YYYY-MM." });
  }

  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, clientName)) {
    return res.status(403).json({ success: false, error: "Unauthorized" });
  }

  try {
    let clientSheetId = "";
    let masterSheetId = "";
    let webAppUrl = "";
    let resolvedName = clientName;

    if (supaControlPlane && sb) {
      const { data: dbClients } = await sb
        .from("clients")
        .select("client_name, normalized_key, status, metadata, client_mode, master_mode, client_sheet_id, master_sheet_id, client_sheet_url, master_sheet_url, web_app_url, master_deployment_url");
      const matched = (dbClients || []).find(
        (c) =>
          c.client_name &&
          !["inactive", "archived", "suspended"].includes(String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase()) &&
          matchesClientName(c.client_name, clientName)
      );
      if (matched) {
        const norm = String(matched.normalized_key || "").trim();
        resolvedName = String(matched.client_name).trim();
        clientSheetId =
          extractSheetIdFromUrl(matched.client_sheet_url || matched.client_sheet_id) ||
          String(matched.client_sheet_id || "").trim() ||
          (matched.client_mode === "supabase" && norm ? `sb-client-${norm}` : "");
        masterSheetId =
          extractSheetIdFromUrl(matched.master_sheet_url || matched.master_sheet_id) ||
          String(matched.master_sheet_id || "").trim() ||
          (matched.master_mode === "supabase" && norm ? `sb-master-${norm}` : "");
        webAppUrl = String(matched.master_deployment_url || matched.web_app_url || "").trim();
      }
    }

    if (!masterSheetId && sheets && automationCommanderSheetId) {
      const clientResp = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: automationCommanderSheetId,
        range: "AutoUpdates!A2:N500"
      }));
      const rows = clientResp.data.values || [];
      const clientRow = rows.find(r => matchesClientName(r[0], clientName));
      if (!clientRow) {
        return res.status(404).json({ success: false, error: `Client "${clientName}" not found.` });
      }
      resolvedName = String(clientRow[0] || clientName).trim();
      clientSheetId = extractSheetIdFromUrl(clientRow[11]);
      masterSheetId = extractSheetIdFromUrl(clientRow[12]);
      webAppUrl = String(clientRow[13] || "").trim();
    }

    if (!masterSheetId) {
      return res.status(404).json({ success: false, error: `Client "${clientName}" not found.` });
    }

    const supaCtx = await resolveSupabaseSheetContext({ clientName: resolvedName, spreadsheetId: masterSheetId });
    const isSupabaseMaster = Boolean(supaCtx && supaCtx.masterMode === "supabase");

    if (!masterSheetId || (!webAppUrl && !isSupabaseMaster)) {
      return res.status(400).json({ success: false, error: `Accounting sync service is not configured for "${resolvedName}".` });
    }
    if (!isSupabaseMaster && !isValidGoogleScriptUrl(webAppUrl)) {
      return res.status(400).json({ success: false, error: "Invalid accounting sync service endpoint." });
    }

    let gasData = null;
    let lastError = null;

    if (isSupabaseMaster) {
      gasData = await runNativeRevenueComparison(sheets, supaCtx.clientName || resolvedName, cleanMonthKey);
      if (!gasData || !gasData.success) {
        lastError = gasData?.error || "Native revenue comparison failed";
      }
    } else {
      if (!webAppUrl || !isValidGoogleScriptUrl(webAppUrl)) {
        return res.status(400).json({ success: false, error: "Invalid Master GAS Web App URL." });
      }
      const candidateSecrets = [
        (process.env.AGENT_TRIGGER_SECRET || "").replace(/^["']|["']$/g, "").trim(),
      ].filter(Boolean);
      if (candidateSecrets.length === 0) {
        return res.status(500).json({ success: false, error: "Agent trigger secret is not configured on the server." });
      }

      for (const secret of candidateSecrets) {
        try {
          const gasResp = await postGasWebAppLocked_(webAppUrl, {
            secret,
            action: "run_revenue_comparison",
            targetMonth: cleanMonthKey,
            clientName: resolvedName
          });
          const gasText = await gasResp.text();
          let parsed = null;
          try { parsed = JSON.parse(gasText); } catch (e) { }

          if (parsed && parsed.success) {
            gasData = parsed;
            break;
          }

          lastError = parsed?.error || `Master Web App returned HTTP ${gasResp.status}`;
          if (!String(lastError).toLowerCase().includes("invalid secret")) {
            break;
          }
        } catch (fErr) {
          lastError = fErr.message;
        }
      }
    }

    if (!gasData || !gasData.success) {
      const errMsg = sessionUser?.isAdmin
        ? (lastError || "Failed to run revenue comparison")
        : "Failed to run revenue comparison";
      return res.status(502).json({ success: false, error: sanitizeSpreadsheetTerms(errMsg) });
    }

    let accountingItems = [];
    let pulseItems = [];
    if (isSupabaseMaster && Array.isArray(gasData.revFromAppGrid) && Array.isArray(gasData.dashboardData)) {
      accountingItems = parseRevFromAppRowsToAccountingItems_(gasData.revFromAppGrid.slice(1), cleanMonthKey);
      gasData.dashboardData.forEach((row, i) => {
        const client = row?.[0];
        const job = row?.[1];
        const type = row?.[2];
        const sales = parseFloat(String(row?.[3] ?? "").replace(/[£,\s]/g, "")) || 0;
        if (client && String(client).trim() !== "" && sales > 0) {
          pulseItems.push({
            id: `pulse-${i}`,
            clientName: String(client).trim(),
            jobName: String(job || "").trim(),
            type: String(type || "").trim(),
            amount: sales
          });
        }
      });
      if (Array.isArray(gasData.rechargedExpenseItems) && gasData.rechargedExpenseItems.length > 0) {
        pulseItems.push(...gasData.rechargedExpenseItems);
      }
    } else {
      // Extract fresh data from Client Sheet (Monthly) & Master Sheet (RevFromApp)
      const extracted = await extractRevenueItemsFromMasterSheet_(sheets, masterSheetId, cleanMonthKey, clientSheetId, resolvedName);
      accountingItems = extracted.accountingItems;
      pulseItems = extracted.pulseItems;
    }

    const [y, m] = cleanMonthKey.split("-").map(Number);
    const targetMonthLabel = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

    // Preserve existing notes
    const prevStored = await getRevenueCheckFromStore_(sheets, automationCommanderSheetId, resolvedName, cleanMonthKey);
    const existingNotes = prevStored?.notes || {};

    const freshComp = buildRevenueComparison_(accountingItems, pulseItems, existingNotes, targetMonthLabel);
    const payloadToSave = {
      clientName: resolvedName,
      monthKey: cleanMonthKey,
      comparedAt: new Date().toISOString(),
      ...freshComp,
      updatedBy: sessionUser?.email || "System"
    };

    await saveRevenueCheckToStore_(sheets, automationCommanderSheetId, resolvedName, cleanMonthKey, payloadToSave, sessionUser?.email);

    // Auto-complete linked EoM task (workMonthKey is month following EoM target month)
    await autoCompleteRevenueCheckTask_(
      sheets,
      automationCommanderSheetId,
      resolvedName,
      eomTargetMonthToWorkMonth_(cleanMonthKey) || cleanMonthKey
    );

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: resolvedName,
      category: "EOM",
      action: "Ran revenue comparison",
      summary: `Completed revenue comparison for ${resolvedName} (${targetMonthLabel})`,
      details: {
        clientName: resolvedName,
        monthKey: cleanMonthKey,
        pulseTotal: freshComp.totalPulseRevenue,
        accountingTotal: freshComp.totalAccountingRevenue,
        variance: freshComp.totalVariance,
        matchedCount: freshComp.matchedCount
      }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({
      success: true,
      message: "Revenue comparison completed successfully.",
      comparison: payloadToSave
    });
  } catch (err) {
    console.error("❌ handleEomRunRevenueComparison error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveRevenueCheckNotes(req, res, sheets) {
  let { clientName, monthKey, notes } = req.body;
  if (typeof clientName === "object" && clientName !== null) {
    clientName = clientName.clientName || clientName.name || "";
  }
  clientName = String(clientName || "").trim();
  const cleanMonthKey = String(monthKey || "").trim();
  const automationCommanderSheetId = getCanonicalAcSheetId();
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  const needsLegacyAcId = !supaControlPlane || shouldDualWriteLegacyControlPlaneSheets();
  if (!clientName || !cleanMonthKey || (needsLegacyAcId && !automationCommanderSheetId) || !notes) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cleanMonthKey)) {
    return res.status(400).json({ success: false, error: "Invalid monthKey. Expected YYYY-MM." });
  }
  if (typeof notes !== "object" || Array.isArray(notes)) {
    return res.status(400).json({ success: false, error: "notes must be a plain object." });
  }
  const noteKeys = Object.keys(notes);
  if (noteKeys.length > 500) {
    return res.status(400).json({ success: false, error: "Too many note entries (max 500)." });
  }
  if (noteKeys.some((k) => FORBIDDEN_ALLOWLIST_KEYS.has(k.toLowerCase()))) {
    return res.status(400).json({ success: false, error: "Invalid note key." });
  }

  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, clientName)) {
    return res.status(403).json({ success: false, error: "Unauthorized" });
  }

  try {
    const stored = await getRevenueCheckFromStore_(sheets, automationCommanderSheetId, clientName, cleanMonthKey);
    if (!stored) {
      return res.status(404).json({ success: false, error: "Revenue comparison not found for this month." });
    }

    const mergedNotes = Object.assign(Object.create(null), stored.notes || {});
    for (const k of noteKeys) {
      const rawNote = notes[k];
      if (!rawNote || typeof rawNote !== "object" || Array.isArray(rawNote)) continue;
      mergedNotes[k] = {
        reasonTag: rawNote.reasonTag !== undefined ? String(rawNote.reasonTag || "") : String(mergedNotes[k]?.reasonTag || ""),
        noteText: rawNote.noteText !== undefined ? String(rawNote.noteText || "") : String(mergedNotes[k]?.noteText || ""),
      };
    }
    stored.notes = { ...mergedNotes };

    // Apply notes into clientVariances, unmatchedAccounting, and unmatchedPulse
    if (stored.comparisonData?.clientVariances) {
      stored.comparisonData.clientVariances.forEach(v => {
        const k = v.itemKey || v.id;
        const n = (k && Object.prototype.hasOwnProperty.call(mergedNotes, k) ? mergedNotes[k] : null) ||
          (v.id && Object.prototype.hasOwnProperty.call(mergedNotes, v.id) ? mergedNotes[v.id] : null);
        if (n) {
          if (n.reasonTag !== undefined) v.reasonTag = String(n.reasonTag || "");
          if (n.noteText !== undefined) v.noteText = String(n.noteText || "");
        }
      });
    }
    if (stored.comparisonData?.unmatchedAccounting) {
      stored.comparisonData.unmatchedAccounting.forEach(a => {
        const n = a.itemKey && Object.prototype.hasOwnProperty.call(mergedNotes, a.itemKey) ? mergedNotes[a.itemKey] : null;
        if (n) {
          if (n.reasonTag !== undefined) a.reasonTag = String(n.reasonTag || "");
          if (n.noteText !== undefined) a.noteText = String(n.noteText || "");
        }
      });
    }
    if (stored.comparisonData?.unmatchedPulse) {
      stored.comparisonData.unmatchedPulse.forEach(p => {
        const n = p.itemKey && Object.prototype.hasOwnProperty.call(mergedNotes, p.itemKey) ? mergedNotes[p.itemKey] : null;
        if (n) {
          if (n.reasonTag !== undefined) p.reasonTag = String(n.reasonTag || "");
          if (n.noteText !== undefined) p.noteText = String(n.noteText || "");
        }
      });
    }

    stored.updatedBy = sessionUser?.email || "User";
    await saveRevenueCheckToStore_(sheets, automationCommanderSheetId, clientName, cleanMonthKey, stored, sessionUser?.email);

    return res.status(200).json({ success: true, comparison: stored });
  } catch (err) {
    console.error("❌ handleEomSaveRevenueCheckNotes error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export {
  handleEomGetNarrativeWorkbench,
  handleEomGenerateNarrative,
  handleEomSaveNarrativeDraft,
  handleEomApplyNarrativeToDeck
} from "./eomNarrativeService.js";

/**
 * Generates a complete Management Report Preview (all styled tables + Native SVG charts
 * + optional side-by-side Legacy Google Sheets chart PNGs from the client's Google Slides deck)
 * 100% natively via `computeNativeMgmtRepForClient` + `buildNativeStyledTables`.
 */
export async function handleEomPreviewMgmtReport(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { clientName, clientSheetId, masterSheetId, reportMonthKey, reportUrl } = req.body || {};
  if (!masterSheetId && !clientName && !clientSheetId) {
    return res.status(400).json({ success: false, error: "Missing clientName or masterSheetId." });
  }

  try {
    // 1. Compute complete MgmtRep grid & Native SVG charts from Client Sheet + Supabase Master tables
    const { mgmtGrid, charts } = await computeNativeMgmtRepForClient({
      sheets,
      clientName,
      clientSheetId,
      masterSheetId,
      reportMonthKey,
      persistToSupabase: true,
    });

    // 2. If reportUrl is available, verify client ownership and fetch legacy Google Sheets chart PNGs for side-by-side comparison
    const legacyPngByChartId = Object.create(null);
    if (reportUrl) {
      const presentationId = extractRealDriveId_(reportUrl);
      if (presentationId) {
        if (clientName) {
          const ownCheck = await assertPresentationOwnedByClient_({
            sheets,
            clientName,
            presentationId,
          });
          if (!ownCheck.ok) {
            return res.status(403).json({ success: false, error: ownCheck.error || "Forbidden." });
          }
        }
        try {
          const slidesClient = await getSlidesClient();
          const pres = await slidesClient.presentations.get({ presentationId });
          const urlMap = [];
          for (const s of pres.data.slides || []) {
            for (const el of s.pageElements || []) {
              if (el.sheetsChart?.chartId && el.sheetsChart?.contentUrl) {
                urlMap.push({ chartId: el.sheetsChart.chartId, url: el.sheetsChart.contentUrl });
              }
            }
          }
          const MAX_CHART_PNG_BYTES = 10 * 1024 * 1024;
          await Promise.all(
            urlMap.map(async (item) => {
              try {
                const u = new URL(String(item.url || ""));
                const h = u.hostname.toLowerCase();
                if (u.protocol !== "https:" || (!h.endsWith(".googleusercontent.com") && !h.endsWith(".google.com"))) {
                  return;
                }
                const r = await fetch(u.toString(), {
                  redirect: "manual",
                  signal: AbortSignal.timeout(15000),
                });
                if (!r.ok) return;
                const cl = Number(r.headers.get("content-length") || 0);
                if (Number.isFinite(cl) && cl > MAX_CHART_PNG_BYTES) {
                  if (r.body?.cancel) await r.body.cancel().catch(() => { });
                  return;
                }
                const buf = Buffer.from(await r.arrayBuffer());
                if (buf.byteLength > MAX_CHART_PNG_BYTES) return;
                legacyPngByChartId[item.chartId] = `data:image/png;base64,${buf.toString("base64")}`;
              } catch (_) { }
            })
          );
        } catch (deckErr) {
          console.warn("[handleEomPreviewMgmtReport] Could not fetch legacy deck chart PNGs:", deckErr.message);
        }
      }
    }

    const enrichedCharts = charts.map((ch) => ({
      ...ch,
      legacyPngDataUri: legacyPngByChartId[ch.chartIds?.[0]] || "",
      subSparklines: (ch.subSparklines || []).map((sp) => ({
        ...sp,
        legacyPngDataUri: legacyPngByChartId[sp.chartId] || "",
      })),
    }));

    // 3. Build styled table blocks natively (applying base styles + conditional format rules)
    const state = await getEomReportingControlState(sheets);
    const chartRefsList = Array.isArray(state?.chartRefs) && state.chartRefs.length > 0 ? state.chartRefs : DEFAULT_CHART_REFS;
    const templateStyles = await loadMgmtRepTemplateStyles();
    const allStyledTables = buildNativeStyledTables(mgmtGrid, chartRefsList, templateStyles);
    const styledTables = allStyledTables.filter((tbl) =>
      tbl.rows.some((r) => r.some((c) => String(c.v || "").trim() !== ""))
    );

    return res.status(200).json({
      success: true,
      clientName,
      reportMonthKey,
      b1Display: mgmtGrid[0]?.[1] || reportMonthKey || "",
      charts: enrichedCharts,
      tables: styledTables,
    });
  } catch (err) {
    console.error("❌ handleEomPreviewMgmtReport error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

function sanitizeHexColor_(raw, fallback = "#ffffff") {
  const s = String(raw || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : fallback;
}

function sanitizeCellStyleObj_(c = {}) {
  const alignUpper = String(c.align || "").trim().toUpperCase();
  const validAlign = ["LEFT", "CENTER", "RIGHT"].includes(alignUpper) ? alignUpper : "";
  const valignUpper = String(c.valign || "MIDDLE").trim().toUpperCase();
  const validValign = ["TOP", "MIDDLE", "BOTTOM"].includes(valignUpper) ? valignUpper : "MIDDLE";
  const fontSizeNum = Number(c.fontSize);
  return {
    bg: sanitizeHexColor_(c.bg, "#ffffff"),
    fg: sanitizeHexColor_(c.fg, "#000000"),
    bold: Boolean(c.bold),
    italic: Boolean(c.italic),
    underline: Boolean(c.underline),
    fontSize: Number.isFinite(fontSizeNum) && fontSizeNum >= 6 && fontSizeNum <= 36 ? Math.round(fontSizeNum) : 10,
    fontFamily: String(c.fontFamily || "Arial").trim().slice(0, 40) || "Arial",
    align: validAlign,
    valign: validValign,
  };
}

/**
 * Loads the active management report table formatting snapshot (`mgmt_rep_template_styles` in Supabase
 * or bundled `mgmtRepTemplateStyles.json`), plus sample cell display values from `template_snapshot::master::MgmtRep`.
 */
export async function handleEomGetTemplateStyles(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  try {
    const [{ styles, isCustomised, updatedAt }, state] = await Promise.all([
      loadMgmtRepTemplateStyles({ withMeta: true }),
      getEomReportingControlState(sheets),
    ]);
    const chartRefs = Array.isArray(state?.chartRefs) && state.chartRefs.length > 0 ? state.chartRefs : DEFAULT_CHART_REFS;

    // Fetch sample display labels/values from template_snapshot::master::MgmtRep so the editor shows real row labels
    const sampleValuesByRange = Object.create(null);
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data: tplSnap } = await sb
        .from("system_config")
        .select("value")
        .eq("key", "template_snapshot::master::MgmtRep")
        .maybeSingle();
      const grid = tplSnap?.value?.values_grid;
      if (Array.isArray(grid)) {
        for (const blk of styles?.blocks || []) {
          const blkRange = String(blk?.range || "").trim();
          if (!blkRange || FORBIDDEN_ALLOWLIST_KEYS.has(blkRange.toLowerCase())) continue;
          const coords = parseA1RangeCoords(blkRange);
          if (!coords) continue;
          const rows = [];
          for (let r0 = coords.startRow0; r0 <= coords.endRow0; r0++) {
            const rVals = [];
            for (let c0 = coords.startCol0; c0 <= coords.endCol0; c0++) {
              const rawCell = grid?.[r0]?.[c0] ?? "";
              const val = r0 === coords.startRow0 ? formatSerialDateIfNumeric(rawCell) : String(rawCell);
              rVals.push(val);
            }
            rows.push(rVals);
          }
          sampleValuesByRange[blkRange] = rows;
        }
      }
    }

    return res.status(200).json({
      success: true,
      styles,
      chartRefs,
      sampleValuesByRange: { ...sampleValuesByRange },
      isCustomised,
      updatedAt,
    });
  } catch (err) {
    console.error("❌ handleEomGetTemplateStyles error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * Saves updated management report table formatting blocks to Supabase `system_config` (`mgmt_rep_template_styles`).
 */
export async function handleEomSaveTemplateStyles(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  const { blocks, blockRange, rows } = req.body || {};

  try {
    const { styles: currentStyles } = await loadMgmtRepTemplateStyles({ withMeta: true });
    let nextBlocks = Array.isArray(currentStyles?.blocks) ? [...currentStyles.blocks] : [];

    if (Array.isArray(blocks) && blocks.length > 0) {
      if (blocks.length > 50) {
        return res.status(400).json({ success: false, error: "Too many template style blocks (max 50)." });
      }
      nextBlocks = [];
      for (const blk of blocks) {
        const range = String(blk?.range || "").trim();
        const coords = parseA1RangeCoords(range);
        if (!coords || FORBIDDEN_ALLOWLIST_KEYS.has(range.toLowerCase())) {
          return res.status(400).json({ success: false, error: `Invalid template style range: ${range || "(empty)"}` });
        }
        const blkRows = Array.isArray(blk.rows) ? blk.rows : [];
        if (blkRows.length > 200) {
          return res.status(400).json({ success: false, error: `Too many rows in block ${range} (max 200).` });
        }
        for (const rowArr of blkRows) {
          if (Array.isArray(rowArr) && rowArr.length > 50) {
            return res.status(400).json({ success: false, error: `Too many columns in block ${range} (max 50).` });
          }
        }
        nextBlocks.push({
          range,
          startRow: Number(blk.startRow) || 0,
          startCol: Number(blk.startCol) || 0,
          rows: blkRows.map((rowArr) => (Array.isArray(rowArr) ? rowArr : []).map((cell) => sanitizeCellStyleObj_(cell))),
        });
      }
    } else if (blockRange && Array.isArray(rows)) {
      const cleanBlockRange = String(blockRange || "").trim();
      if (!parseA1RangeCoords(cleanBlockRange)) {
        return res.status(400).json({ success: false, error: "Invalid blockRange format." });
      }
      if (rows.length > 200) {
        return res.status(400).json({ success: false, error: `Too many rows in block ${cleanBlockRange} (max 200).` });
      }
      for (const rowArr of rows) {
        if (Array.isArray(rowArr) && rowArr.length > 50) {
          return res.status(400).json({ success: false, error: `Too many columns in block ${cleanBlockRange} (max 50).` });
        }
      }
      const idx = nextBlocks.findIndex((b) => b.range === cleanBlockRange);
      if (idx < 0) {
        return res.status(404).json({ success: false, error: `Template block ${cleanBlockRange} not found.` });
      }
      nextBlocks[idx] = {
        ...nextBlocks[idx],
        rows: rows.map((rowArr) => (Array.isArray(rowArr) ? rowArr : []).map((cell) => sanitizeCellStyleObj_(cell))),
      };
    } else {
      return res.status(400).json({ success: false, error: "Either blocks array or (blockRange + rows) is required." });
    }

    const saved = await saveMgmtRepTemplateStyles({
      blocks: nextBlocks,
      conditionalFormats: currentStyles?.conditionalFormats || [],
    });

    scheduleBg_(
      logPmaActivity(sheets, {
        automationCommanderSheetId: resolveAcSheetId_(req.body?.automationCommanderSheetId),
        category: "REPORTING",
        action: "Updated report table formatting",
        summary: blockRange
          ? `Updated snapshot formatting for ${blockRange}`
          : `Updated snapshot formatting across ${nextBlocks.length} report table blocks`,
        details: { blockRange: blockRange || "ALL" },
      })
    );

    return res.status(200).json({
      success: true,
      isCustomised: saved.isCustomised,
      updatedAt: saved.updatedAt,
      styles: saved.styles,
    });
  } catch (err) {
    console.error("❌ handleEomSaveTemplateStyles error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

/**
 * Resets custom Supabase formatting back to the bundled default snapshot (`mgmtRepTemplateStyles.json`).
 */
export async function handleEomResetTemplateStyles(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!sessionUser?.isAdmin) {
    return res.status(403).json({ success: false, error: "Admin access required." });
  }

  try {
    const resetRes = await resetMgmtRepTemplateStyles();

    scheduleBg_(
      logPmaActivity(sheets, {
        automationCommanderSheetId: resolveAcSheetId_(req.body?.automationCommanderSheetId),
        category: "REPORTING",
        action: "Reset report table formatting",
        summary: "Reset snapshot table formatting back to bundled defaults",
      })
    );

    return res.status(200).json({
      success: true,
      isCustomised: resetRes.isCustomised,
      updatedAt: resetRes.updatedAt,
      styles: resetRes.styles,
    });
  } catch (err) {
    console.error("❌ handleEomResetTemplateStyles error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}


