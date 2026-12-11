/**
 * ============================================================================
 * PULSE ADMIN CROSS-CHECK ENGINE (services/accountingCrossCheckService.js)
 * ============================================================================
 * Pure-relational cross-check engine (zero `sheetsClient` / `googleapis`
 * imports) comparing Pulse data against Accounting tool data (Xero / QBO)
 * across closed historical (`Actual`) months:
 *   1. Operating profit reconciliation bridge (Accounting Net Profit ->
 *      structural exclusions -> revenue/cost phasing -> recon adjustments ->
 *      Expected vs Actual Pulse Operating profit, target £0.00 variance).
 *   2. Like-for-like P&L & job integrity checks (Invoiced revenue vs P&L
 *      income, Staff costs, Direct costs, Overheads, Unmapped accounts, and
 *      Completed-job lifetime recognised vs invoiced check).
 *   3. Balance sheet & cash anchors (Closing bank balance, Dividends + DLA
 *      movement, Trade debtors AR, VAT position).
 *   4. Handled differently by design (Corp tax, Depreciation, Non-op items).
 *
 * Uniform alignment / sign-off drift / watchdog threshold: £1.00.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import {
  checkCrossCheckSchemaStatus,
  isMissingCrossCheckSchemaError,
  loadClientBalanceSheetSnapshots,
} from "./accountingBalanceSheetPullService.js";
import {
  isInvalidPlExpenseLabel,
  normalizePlCategoryKey,
  CASHFLOW_ONLY_RECON_CATEGORIES,
} from "./utils/plCategoryHelpers.js";
import { isActiveClientRow, isPlaceholderInvoice, mapWithConcurrency } from "../utils/helpers.js";
import { colIdxForMonth36, evalSafeArithmeticFormula_ } from "./calcEngine/outgoingsCalc.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/accountingCrossCheckService.js must never run in browser code."
  );
}

export const CROSS_CHECK_TOLERANCE = 1.0;
export const STAFF_NON_OP_RECLASS_ITEM_KEY = "reclass:staff_to_non_op";

export const CROSS_CHECK_REASON_TAGS = Object.freeze([
  "FX / rounding",
  "Coded to director loan account",
  "Manual journal timing",
  "Opening balance adjustment",
  "Agreed accounting treatment",
  "Other",
]);

export const VALID_CROSS_CHECK_DOMAINS = new Set([
  "profit_bridge",
  "pnl_line",
  "balance_sheet",
  "job_lifetime",
]);

const SIGNOFF_SYSTEM_CONFIG_PREFIX = "cross_check_signoffs:";
const PL_ARCHIVE_SYSTEM_CONFIG_PREFIX = "cross_check_pl_archive:";
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PAGE_SIZE = 1000;

export function getCrossCheckPlArchiveConfigKey(clientId, clientName = "") {
  const keyPart = normalizeConfigClientKey_(clientId, clientName);
  return keyPart ? `${PL_ARCHIVE_SYSTEM_CONFIG_PREFIX}${keyPart}` : "";
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAME_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toNum_(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  let s = String(v).trim();
  if (!s || s.startsWith("#") || s.startsWith("=")) return 0;
  const isParen = /^\(.*\)$/.test(s);
  s = s.replace(/[(),£$€\s]/g, "");
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return isParen ? -Math.abs(n) : n;
}

function normalizeConfigClientKey_(clientId, clientName) {
  const raw = String(clientId || clientName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
  if (!raw || PROTOTYPE_KEYS.has(raw)) return "";
  return raw;
}

function escapeIlikeLocal_(value) {
  return String(value || "").replace(/[\\%_]/g, "\\$&");
}

function createSafeMap_() {
  return Object.create(null);
}

export function getLondonCurrentYm_(nowDate = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(nowDate);
  const y = parts.find((p) => p.type === "year")?.value || String(nowDate.getUTCFullYear());
  const m = parts.find((p) => p.type === "month")?.value || String(nowDate.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function formatYmShortLabel_(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return String(ym || "");
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return String(ym || "");
  return `${SHORT_MONTHS[mo - 1]} ${m[1]}`;
}

function lastDayOfYm_(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return "";
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return `${m[1]}-${m[2]}-${String(d).padStart(2, "0")}`;
}

/**
 * Parses arbitrary Pulse / Xero / QBO date or month header values into `YYYY-MM`.
 */
export function parseToYm_(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return "";
    return `${raw.getUTCFullYear()}-${String(raw.getUTCMonth() + 1).padStart(2, "0")}`;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 20000 && raw < 80000) {
    const dt = new Date(Math.round((raw - 25569) * 86400 * 1000));
    if (!isNaN(dt.getTime())) {
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(raw).trim();
  if (!s) return "";
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ser = Number(s);
    if (ser > 20000 && ser < 80000) {
      const dt = new Date(Math.round((ser - 25569) * 86400 * 1000));
      if (!isNaN(dt.getTime())) {
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }
  const xeroDateM = s.match(/\/Date\((-?\d+)/);
  if (xeroDateM) {
    const dt = new Date(Number(xeroDateM[1]));
    if (!isNaN(dt.getTime())) {
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const isoYm = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?(?:[T\s].*)?$/);
  if (isoYm) {
    const mo = Number(isoYm[2]);
    if (mo >= 1 && mo <= 12) return `${isoYm[1]}-${String(mo).padStart(2, "0")}`;
  }
  const yymm = s.match(/^(\d{2})(\d{2})$/);
  if (yymm) {
    const mo = Number(yymm[2]);
    if (mo >= 1 && mo <= 12) return `20${yymm[1]}-${String(mo).padStart(2, "0")}`;
  }
  const dmy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})(?:[T\s].*)?$/);
  if (dmy) {
    const yr = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    const mo = Number(dmy[2]);
    if (mo >= 1 && mo <= 12) return `${yr}-${String(mo).padStart(2, "0")}`;
  }
  const dMmmYy = s.match(/^(?:\d{1,2}[-\s]+)?([A-Za-z]{3,9})[-\s]+(\d{2,4})$/);
  if (dMmmYy) {
    const mo = MONTH_NAME_MAP[dMmmYy[1].toLowerCase()];
    if (mo) {
      const yr = dMmmYy[2].length === 2 ? `20${dMmmYy[2]}` : dMmmYy[2];
      return `${yr}-${String(mo).padStart(2, "0")}`;
    }
  }
  const dt = new Date(s);
  if (!isNaN(dt.getTime())) {
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
  }
  return "";
}

export function parseToIsoDate_(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  if (raw instanceof Date) {
    return isNaN(raw.getTime()) ? "" : raw.toISOString().slice(0, 10);
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 20000 && raw < 80000) {
    const dt = new Date(Math.round((raw - 25569) * 86400 * 1000));
    return isNaN(dt.getTime()) ? "" : dt.toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  if (!s) return "";
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ser = Number(s);
    if (ser > 20000 && ser < 80000) {
      const dt = new Date(Math.round((ser - 25569) * 86400 * 1000));
      return isNaN(dt.getTime()) ? "" : dt.toISOString().slice(0, 10);
    }
  }
  const xeroDateM = s.match(/\/Date\((-?\d+)/);
  if (xeroDateM) {
    const dt = new Date(Number(xeroDateM[1]));
    return isNaN(dt.getTime()) ? "" : dt.toISOString().slice(0, 10);
  }
  const isoM = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (isoM) {
    return `${isoM[1]}-${isoM[2].padStart(2, "0")}-${isoM[3].padStart(2, "0")}`;
  }
  const dMmmYy = s.match(/^(\d{1,2})[-\s]+([A-Za-z]{3,9})[-\s]+(\d{2,4})$/);
  if (dMmmYy) {
    const mo = MONTH_NAME_MAP[dMmmYy[2].toLowerCase()];
    if (mo) {
      const yr = dMmmYy[3].length === 2 ? `20${dMmmYy[3]}` : dMmmYy[3];
      return `${yr}-${String(mo).padStart(2, "0")}-${dMmmYy[1].padStart(2, "0")}`;
    }
  }
  const dmy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
  if (dmy) {
    const yr = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${yr}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  }
  const dt = new Date(s);
  return isNaN(dt.getTime()) ? "" : dt.toISOString().slice(0, 10);
}

/**
 * Classifies a cross-check cell using the uniform £1.00 threshold and optional sign-off.
 */
export function classifyCrossCheckCell({
  pulseAmount = 0,
  accountingAmount = 0,
  tolerance = CROSS_CHECK_TOLERANCE,
  isTimingExpected = false,
  isInformational = false,
  signoff = null,
  invertVariance = false,
} = {}) {
  const pulse = round2_(pulseAmount);
  const accounting = round2_(accountingAmount);
  const variance = invertVariance ? round2_(accounting - pulse) : round2_(pulse - accounting);
  const absVar = Math.abs(variance);

  if (isInformational) {
    return {
      pulseAmount: pulse,
      accountingAmount: accounting,
      variance,
      status: "info",
      driftFromSignoff: 0,
      signoff: signoff || null,
    };
  }

  if (absVar <= tolerance) {
    return {
      pulseAmount: pulse,
      accountingAmount: accounting,
      variance,
      status: "aligned",
      driftFromSignoff: 0,
      signoff: signoff || null,
    };
  }

  if (signoff) {
    const fallbackSignoffVar = invertVariance
      ? toNum_(signoff.signed_off_accounting_amount) - toNum_(signoff.signed_off_pulse_amount)
      : toNum_(signoff.signed_off_pulse_amount) - toNum_(signoff.signed_off_accounting_amount);
    const priorVar = round2_(signoff.signed_off_variance ?? fallbackSignoffVar);
    const driftFromSignoff = round2_(variance - priorVar);
    if (Math.abs(driftFromSignoff) <= tolerance) {
      return {
        pulseAmount: pulse,
        accountingAmount: accounting,
        variance,
        status: "signed_off",
        driftFromSignoff,
        signoff,
      };
    }
    return {
      pulseAmount: pulse,
      accountingAmount: accounting,
      variance,
      status: "drifted_since_signoff",
      driftFromSignoff,
      signoff,
    };
  }

  if (isTimingExpected) {
    return {
      pulseAmount: pulse,
      accountingAmount: accounting,
      variance,
      status: "explained_timing",
      driftFromSignoff: 0,
      signoff: null,
    };
  }

  return {
    pulseAmount: pulse,
    accountingAmount: accounting,
    variance,
    status: "unexplained_variance",
    driftFromSignoff: 0,
    signoff: null,
  };
}

// ============================================================================
// SIGN-OFF PERSISTENCE (0044 TABLE + PRE-0044 SYSTEM_CONFIG FALLBACK)
// ============================================================================

function makeSignoffMapKey_(periodYm, checkDomain, itemKey) {
  return `${String(periodYm || "").trim()}|${String(checkDomain || "").trim()}|${String(itemKey || "").trim()}`;
}

export async function loadClientCrossCheckSignoffs(clientId, { clientName = "", supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !clientId) return [];

  const schema = await checkCrossCheckSchemaStatus({ supabase: sb });
  if (schema.signoffsReady) {
    const { data, error } = await sb
      .from("pulse_cross_check_signoffs")
      .select(
        "id, client_id, client_name, period_ym, check_domain, item_key, signed_off_pulse_amount, signed_off_accounting_amount, signed_off_variance, reason_tag, note_text, signed_off_by, signed_off_at"
      )
      .eq("client_id", clientId)
      .order("period_ym", { ascending: true })
      .limit(1000);
    if (!error && Array.isArray(data)) return data;
    if (error && !isMissingCrossCheckSchemaError(error)) {
      throw new Error(`pulse_cross_check_signoffs query failed: ${error.message}`);
    }
  }

  const cfgKey = `${SIGNOFF_SYSTEM_CONFIG_PREFIX}${normalizeConfigClientKey_(clientId, clientName)}`;
  if (!cfgKey || cfgKey === SIGNOFF_SYSTEM_CONFIG_PREFIX) return [];
  const { data: cfgRow } = await sb
    .from("system_config")
    .select("value")
    .eq("key", cfgKey)
    .maybeSingle();
  if (!cfgRow?.value) return [];
  try {
    const parsed = typeof cfgRow.value === "string" ? JSON.parse(cfgRow.value) : cfgRow.value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function saveCrossCheckSignoff(
  {
    clientId,
    clientName = "",
    periodYm,
    checkDomain,
    itemKey,
    pulseAmount,
    accountingAmount,
    reasonTag = "",
    noteText = "",
    signedOffBy = "",
  },
  { supabase = null } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  if (!clientId) throw new Error("clientId is required.");
  const cleanYm = String(periodYm || "").trim();
  const cleanDomain = String(checkDomain || "").trim();
  const cleanItemKey = String(itemKey || "").trim();
  if (!cleanYm || !VALID_CROSS_CHECK_DOMAINS.has(cleanDomain) || !cleanItemKey) {
    throw new Error("Invalid sign-off target (periodYm, checkDomain, itemKey).");
  }

  const pulse = round2_(pulseAmount);
  const accounting = round2_(accountingAmount);
  const variance = cleanItemKey === "operating_profit_residual"
    ? round2_(accounting - pulse)
    : round2_(pulse - accounting);
  const nowIso = new Date().toISOString();
  const record = {
    client_id: clientId,
    client_name: String(clientName || "").trim(),
    period_ym: cleanYm,
    check_domain: cleanDomain,
    item_key: cleanItemKey.slice(0, 200),
    signed_off_pulse_amount: pulse,
    signed_off_accounting_amount: accounting,
    signed_off_variance: variance,
    reason_tag: String(reasonTag || "").trim().slice(0, 100),
    note_text: String(noteText || "").trim().slice(0, 500),
    signed_off_by: String(signedOffBy || "").trim().slice(0, 160),
    signed_off_at: nowIso,
  };

  const schema = await checkCrossCheckSchemaStatus({ supabase: sb });
  if (schema.signoffsReady) {
    const { data, error } = await sb
      .from("pulse_cross_check_signoffs")
      .upsert(record, { onConflict: "client_id,period_ym,check_domain,item_key" })
      .select("id, client_id, client_name, period_ym, check_domain, item_key, signed_off_pulse_amount, signed_off_accounting_amount, signed_off_variance, reason_tag, note_text, signed_off_by, signed_off_at")
      .maybeSingle();
    if (!error) return data || record;
    if (!isMissingCrossCheckSchemaError(error)) {
      throw new Error(`pulse_cross_check_signoffs upsert failed: ${error.message}`);
    }
  }

  const existing = await loadClientCrossCheckSignoffs(clientId, { clientName, supabase: sb });
  const targetK = makeSignoffMapKey_(cleanYm, cleanDomain, cleanItemKey);
  const filtered = existing.filter((r) => makeSignoffMapKey_(r.period_ym, r.check_domain, r.item_key) !== targetK);
  filtered.push(record);
  const cfgKey = `${SIGNOFF_SYSTEM_CONFIG_PREFIX}${normalizeConfigClientKey_(clientId, clientName)}`;
  await sb
    .from("system_config")
    .upsert({ key: cfgKey, value: JSON.stringify(filtered), updated_at: nowIso }, { onConflict: "key" });
  return record;
}

export async function clearCrossCheckSignoff(
  { clientId, clientName = "", periodYm, checkDomain, itemKey },
  { supabase = null } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  if (!clientId) throw new Error("clientId is required.");
  const cleanYm = String(periodYm || "").trim();
  const cleanDomain = String(checkDomain || "").trim();
  const cleanItemKey = String(itemKey || "").trim();
  if (!cleanYm || !VALID_CROSS_CHECK_DOMAINS.has(cleanDomain) || !cleanItemKey) {
    throw new Error("Invalid sign-off target.");
  }

  const schema = await checkCrossCheckSchemaStatus({ supabase: sb });
  if (schema.signoffsReady) {
    const { error } = await sb
      .from("pulse_cross_check_signoffs")
      .delete()
      .eq("client_id", clientId)
      .eq("period_ym", cleanYm)
      .eq("check_domain", cleanDomain)
      .eq("item_key", cleanItemKey);
    if (!error) return { cleared: true };
    if (!isMissingCrossCheckSchemaError(error)) {
      throw new Error(`pulse_cross_check_signoffs delete failed: ${error.message}`);
    }
  }

  const existing = await loadClientCrossCheckSignoffs(clientId, { clientName, supabase: sb });
  const targetK = makeSignoffMapKey_(cleanYm, cleanDomain, cleanItemKey);
  const filtered = existing.filter((r) => makeSignoffMapKey_(r.period_ym, r.check_domain, r.item_key) !== targetK);
  const cfgKey = `${SIGNOFF_SYSTEM_CONFIG_PREFIX}${normalizeConfigClientKey_(clientId, clientName)}`;
  if (cfgKey && cfgKey !== SIGNOFF_SYSTEM_CONFIG_PREFIX) {
    await sb
      .from("system_config")
      .upsert(
        { key: cfgKey, value: JSON.stringify(filtered), updated_at: new Date().toISOString() },
        { onConflict: "key" }
      );
  }
  return { cleared: true };
}

// ============================================================================
// PAGINATED SUPABASE LOADERS (HIGH-VOLUME SAFE)
// ============================================================================

async function fetchAllPages_(buildQuery) {
  const all = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await buildQuery().range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message || "Paginated query failed");
    const rows = Array.isArray(data) ? data : [];
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return all;
}

// ============================================================================
// STATEMENT ROW & ACCOUNTING P&L HELPERS
// ============================================================================

function flattenStatementRowMonths_(stmtRow, fyCount = 3) {
  if (!stmtRow) return [];
  if (Array.isArray(stmtRow.fy_months_by_index) && stmtRow.fy_months_by_index.length > 0) {
    const out = [];
    for (const fyArr of stmtRow.fy_months_by_index) {
      if (Array.isArray(fyArr)) {
        for (let m = 0; m < 12; m++) out.push(fyArr[m]);
      }
    }
    if (out.length > 0) return out;
  }
  const out = [];
  const bands = [stmtRow.fy1_months, stmtRow.fy2_months, stmtRow.fy3_months];
  for (let i = 0; i < Math.max(fyCount, 3) && i < bands.length; i++) {
    const b = Array.isArray(bands[i]) ? bands[i] : [];
    for (let m = 0; m < 12; m++) out.push(b[m]);
  }
  return out;
}

function flattenCashflowRowMonths_(cfRow, fyCount = 3) {
  if (!cfRow) return [];
  const fbi = cfRow.fy_months_by_index;
  if (Array.isArray(fbi) && fbi.length > 0) {
    const out = [];
    for (const fyArr of fbi) {
      if (Array.isArray(fyArr)) {
        for (let m = 0; m < 12; m++) out.push(fyArr[m]);
      }
    }
    if (out.length > 0) return out;
  } else if (fbi && typeof fbi === "object") {
    const out = [];
    let foundAny = false;
    for (let fy = 1; fy <= Math.max(fyCount, 3); fy++) {
      const fyArr = fbi[String(fy)];
      if (Array.isArray(fyArr)) foundAny = true;
      for (let m = 0; m < 12; m++) out.push(Array.isArray(fyArr) ? fyArr[m] : 0);
    }
    if (foundAny) return out;
  }
  return Array.isArray(cfRow.monthly_values) ? cfRow.monthly_values : [];
}

function detectPlSectionBucket_(rawSection) {
  const s = String(rawSection || "").trim().toLowerCase();
  if (!s) return "overheads";
  if (s === "income" || s.includes("trading income") || s.includes("turnover") || s === "sales" || s === "revenue") {
    return "income";
  }
  if (s.includes("cost of sales") || s.includes("direct cost")) {
    return "cos";
  }
  if (s.includes("other income")) {
    return "other_income";
  }
  if (s.includes("other expense") || s.includes("non-operating")) {
    return "other_expense";
  }
  if (s.includes("tax")) {
    return "tax";
  }
  return "overheads";
}

function buildCategorySet_(arr = []) {
  const exact = new Set();
  const norm = new Set();
  for (const item of Array.isArray(arr) ? arr : []) {
    const s = String(item || "").trim();
    if (!s) continue;
    exact.add(s.toLowerCase());
    const nkPlain = normalizePlCategoryKey(s, { fromCoa: false });
    if (nkPlain) norm.add(nkPlain);
    const nkCoa = normalizePlCategoryKey(s, { fromCoa: true });
    if (nkCoa) norm.add(nkCoa);
  }
  return { exact, norm };
}

function matchesCategorySet_(name, catSet) {
  const rawLow = String(name || "").trim().toLowerCase();
  if (!rawLow) return false;
  if (catSet.exact.has(rawLow)) return true;
  const nkPlain = normalizePlCategoryKey(rawLow, { fromCoa: false });
  if (nkPlain && catSet.norm.has(nkPlain)) return true;
  const nkCoa = normalizePlCategoryKey(rawLow, { fromCoa: true });
  return Boolean(nkCoa && catSet.norm.has(nkCoa));
}

function matchPulseExpenseDelivery_(label, pulseExpenseDeliveryMap) {
  if (!pulseExpenseDeliveryMap) return null;
  const rawLow = String(label || "").trim().toLowerCase();
  if (!rawLow) return null;
  if (!PROTOTYPE_KEYS.has(rawLow) && pulseExpenseDeliveryMap[rawLow]) {
    return pulseExpenseDeliveryMap[rawLow];
  }
  const nkPlain = normalizePlCategoryKey(rawLow, { fromCoa: false });
  if (nkPlain && !PROTOTYPE_KEYS.has(nkPlain) && pulseExpenseDeliveryMap[nkPlain]) {
    return pulseExpenseDeliveryMap[nkPlain];
  }
  const nkCoa = normalizePlCategoryKey(rawLow, { fromCoa: true });
  if (nkCoa && !PROTOTYPE_KEYS.has(nkCoa) && pulseExpenseDeliveryMap[nkCoa]) {
    return pulseExpenseDeliveryMap[nkCoa];
  }
  return null;
}

function convertInvoiceAmountToHome_(rawAmt, ai, isQbTool = false) {
  const rateRaw = parseFloat(ai?.currency_rate);
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
  const amt = toNum_(rawAmt);
  return round2_(isQbTool ? amt * rate : amt / rate);
}

/**
 * Parses `accounting_pl_lines` + headers into monthly buckets keyed by `YYYY-MM`.
 */
export function parseAccountingPlByYm({
  plLines = [],
  plHeaders = [],
  year0PlHeaders = [],
  archivePlLines = [],
  archivePlHeaders = [],
  tki = {},
  pulseExpenseDeliveryMap = null,
  useGpNo = false,
} = {}) {
  const accMap = tki?.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
    ? tki.accounting_category_mappings
    : {};
  const isContrDirectCostsMode =
    String(tki?.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";

  const revSet = buildCategorySet_(accMap.revenue || []);
  const cosStaffSet = buildCategorySet_(accMap.cosStaffCosts || []);
  const nonCosStaffSet = buildCategorySet_(accMap.nonCosStaffCosts || []);
  const corpTaxSet = buildCategorySet_(accMap.corporationTax || []);
  const depSet = buildCategorySet_(accMap.depreciation || []);
  const otherCosSet = buildCategorySet_(accMap.otherCostOfSale || []);
  const nonOpIncSet = buildCategorySet_(accMap.nonOperatingIncome || []);
  const nonOpExpSet = buildCategorySet_(accMap.nonOperatingExpenses || []);
  const ignoreSet = buildCategorySet_(accMap.ignore || []);
  const contractorSet = buildCategorySet_(tki?.contractor_categories || []);
  const passthroughSet = buildCategorySet_(tki?.passthrough_categories || []);

  const byYm = createSafeMap_();
  const ensureMonth = (ym) => {
    if (!byYm[ym]) {
      byYm[ym] = {
        ym,
        revenue: 0,
        cosStaff: 0,
        nonCosStaff: 0,
        staffContractors: 0,
        contractorsAndPassthrough: 0,
        otherCostOfSale: 0,
        overheads: 0,
        depreciation: 0,
        corpTax: 0,
        nonOpIncome: 0,
        nonOpExpenses: 0,
        ignored: 0,
        reportedNetProfit: null,
        reportedOperatingProfit: null,
        unmappedAccounts: [],
        reclassifiedCosOverheads: [],
        incomeAccountsMap: createSafeMap_(),
        categoryAmounts: createSafeMap_(),
        staffAccountsMap: createSafeMap_(),
        hasPlData: false,
      };
    }
    return byYm[ym];
  };

  const processTab = (sourceTab, headers, tabSourceRows = plLines) => {
    const tabRows = (tabSourceRows || [])
      .filter((r) => (r?.source_tab || "PLFromApp") === sourceTab)
      .sort((a, b) => Number(a?.sheet_row_num || 0) - Number(b?.sheet_row_num || 0));
    if (tabRows.length === 0) return;

    const colYms = (Array.isArray(headers) ? headers.slice(1) : []).map((h) => parseToYm_(h));
    let currentSection = "overheads";

    for (const row of tabRows) {
      const label = String(row?.account_name || "").trim();
      const rowKind = String(row?.row_kind || "account").toLowerCase();
      if (rowKind === "section") {
        currentSection = label || currentSection;
        continue;
      }
      if (!label) continue;

      const vals = Array.isArray(row?.monthly_amounts) && row.monthly_amounts.length > 0
        ? row.monthly_amounts
        : Array.isArray(row?.raw_row) ? row.raw_row.slice(1) : [];

      const lowLabel = label.toLowerCase();
      const isSummaryOrFormulaErr =
        rowKind === "total" ||
        label.startsWith("#") ||
        lowLabel.startsWith("total ") ||
        lowLabel.endsWith(" total") ||
        lowLabel.startsWith("less ") ||
        lowLabel.startsWith("---") ||
        lowLabel.startsWith("===") ||
        [
          "description",
          "income",
          "cost of sales",
          "gross profit",
          "operating expenses",
          "operating profit",
          "net profit",
          "expenses",
          "other income",
          "other expenses",
          "profit before taxation",
          "profit after taxation",
          "taxation",
          "pull p&l:",
          "extra ignore",
          "[total for month]",
        ].includes(lowLabel);

      if (isSummaryOrFormulaErr) {
        if (lowLabel === "net profit" || lowLabel === "total net profit") {
          for (let i = 0; i < colYms.length; i++) {
            const ym = colYms[i];
            if (!ym) continue;
            const mRec = ensureMonth(ym);
            mRec.reportedNetProfit = round2_(toNum_(vals[i]));
            mRec.hasPlData = true;
          }
        } else if (lowLabel === "operating profit") {
          for (let i = 0; i < colYms.length; i++) {
            const ym = colYms[i];
            if (!ym) continue;
            const mRec = ensureMonth(ym);
            mRec.reportedOperatingProfit = round2_(toNum_(vals[i]));
            mRec.hasPlData = true;
          }
        }
        continue;
      }

      const secBucket = detectPlSectionBucket_(row?.section || currentSection);

      let bucket = null;
      let pulseMatch = null;
      if (matchesCategorySet_(label, revSet)) bucket = "revenue";
      else if (matchesCategorySet_(label, corpTaxSet)) bucket = "corpTax";
      else if (matchesCategorySet_(label, depSet) || /\bdepreciation\b/i.test(label)) bucket = "depreciation";
      else if (matchesCategorySet_(label, cosStaffSet) || matchesCategorySet_(label, nonCosStaffSet)) {
        if (matchesCategorySet_(label, contractorSet)) bucket = "staffContractors";
        else bucket = matchesCategorySet_(label, cosStaffSet) ? "cosStaff" : "nonCosStaff";
      } else if (matchesCategorySet_(label, contractorSet)) {
        bucket = isContrDirectCostsMode ? "staffContractors" : "contractorsAndPassthrough";
      } else if (matchesCategorySet_(label, passthroughSet)) bucket = "contractorsAndPassthrough";
      else if (matchesCategorySet_(label, nonOpIncSet)) bucket = "nonOpIncome";
      else if (matchesCategorySet_(label, nonOpExpSet)) bucket = "nonOpExpenses";
      else if (matchesCategorySet_(label, ignoreSet)) bucket = "ignored";
      else if (secBucket === "income") bucket = "unmapped_income";
      else if (secBucket === "other_income") bucket = "nonOpIncome";
      else if (secBucket === "other_expense") bucket = "nonOpExpenses";
      else if (secBucket === "tax") bucket = "corpTax";
      else {
        pulseMatch = matchPulseExpenseDelivery_(label, pulseExpenseDeliveryMap);
        if (pulseMatch) {
          bucket = "pulse_delivery_split";
        } else if (matchesCategorySet_(label, otherCosSet)) {
          bucket = "otherCostOfSale";
        } else if (secBucket === "cos") {
          bucket = "unmapped_cos";
        } else {
          bucket = "overheads";
        }
      }

      for (let i = 0; i < colYms.length; i++) {
        const ym = colYms[i];
        if (!ym) continue;
        const amt = round2_(toNum_(vals[i]));
        const mRec = ensureMonth(ym);
        mRec.hasPlData = true;
        if (Math.abs(amt) < 0.0001) continue;

        if (bucket === "pulse_delivery_split" && pulseMatch) {
          const delPct = useGpNo ? 0 : Math.max(0, Math.min(1, toNum_(pulseMatch.deliveryPct)));
          const cosPart = round2_(amt * delPct);
          const ohPart = round2_(amt - cosPart);
          if (cosPart !== 0) mRec.otherCostOfSale = round2_(mRec.otherCostOfSale + cosPart);
          if (ohPart !== 0) mRec.overheads = round2_(mRec.overheads + ohPart);
          if (Math.abs(ohPart) >= 0.005) {
            const catK = normalizePlCategoryKey(label) || label.toLowerCase();
            if (!PROTOTYPE_KEYS.has(catK)) {
              if (!mRec.categoryAmounts[catK]) {
                mRec.categoryAmounts[catK] = { name: label, bucket: "overheads", amount: 0 };
              }
              mRec.categoryAmounts[catK].amount = round2_(mRec.categoryAmounts[catK].amount + ohPart);
            }
          }
          if ((secBucket === "cos" && delPct < 0.999) || (secBucket === "overheads" && delPct > 0.001)) {
            mRec.reclassifiedCosOverheads.push({
              accountName: label,
              accountingSection: secBucket === "cos" ? "Cost of sales" : "Operating expenses",
              pulseDeliveryPct: delPct,
              amount: amt,
              cosAmount: cosPart,
              overheadAmount: ohPart,
            });
          }
          continue;
        }

        if (bucket === "unmapped_income") {
          mRec.revenue = round2_(mRec.revenue + amt);
          mRec.unmappedAccounts.push({ accountName: label, section: "Income", amount: amt });
        } else if (bucket === "unmapped_cos") {
          mRec.otherCostOfSale = round2_(mRec.otherCostOfSale + amt);
          mRec.unmappedAccounts.push({ accountName: label, section: "Cost of sales", amount: amt });
        } else {
          mRec[bucket] = round2_(mRec[bucket] + amt);
        }

        if (
          bucket === "revenue" ||
          bucket === "unmapped_income" ||
          bucket === "nonOpIncome" ||
          (bucket === "ignored" && secBucket === "income")
        ) {
          const incK = `${bucket}:${normalizePlCategoryKey(label) || label.toLowerCase()}`;
          if (!PROTOTYPE_KEYS.has(incK)) {
            if (!mRec.incomeAccountsMap[incK]) {
              mRec.incomeAccountsMap[incK] = { accountName: label, bucket, amount: 0 };
            }
            mRec.incomeAccountsMap[incK].amount = round2_(mRec.incomeAccountsMap[incK].amount + amt);
          }
        }

        if (bucket === "cosStaff" || bucket === "nonCosStaff" || bucket === "staffContractors") {
          const staffKind = bucket === "staffContractors" ? "contractor" : "payroll";
          const catK = `${staffKind}:${normalizePlCategoryKey(label) || label.toLowerCase()}`;
          if (!PROTOTYPE_KEYS.has(catK)) {
            if (!mRec.staffAccountsMap[catK]) {
              mRec.staffAccountsMap[catK] = { accountName: label, kind: staffKind, amount: 0 };
            }
            mRec.staffAccountsMap[catK].amount = round2_(mRec.staffAccountsMap[catK].amount + amt);
          }
        }

        if (bucket === "overheads" || bucket === "otherCostOfSale" || bucket === "contractorsAndPassthrough") {
          const catK = normalizePlCategoryKey(label) || label.toLowerCase();
          if (!PROTOTYPE_KEYS.has(catK)) {
            if (!mRec.categoryAmounts[catK]) {
              mRec.categoryAmounts[catK] = { name: label, bucket, amount: 0 };
            }
            mRec.categoryAmounts[catK].amount = round2_(mRec.categoryAmounts[catK].amount + amt);
          }
        }
      }
    }
  };

  // Precedence: CrossCheckPLArchive -> Year0PLFromApp -> PLFromApp (freshest rolling 12m wins)
  if (Array.isArray(archivePlHeaders) && archivePlHeaders.length > 0 && Array.isArray(archivePlLines) && archivePlLines.length > 0) {
    processTab("CrossCheckPLArchive", archivePlHeaders, archivePlLines);
  }
  if (Array.isArray(year0PlHeaders) && year0PlHeaders.length > 0) {
    const hasYear0Rows = (plLines || []).some((r) => (r?.source_tab || "PLFromApp") === "Year0PLFromApp");
    if (hasYear0Rows) {
      for (const h of year0PlHeaders.slice(1)) {
        const ym = parseToYm_(h);
        if (ym && !PROTOTYPE_KEYS.has(ym)) delete byYm[ym];
      }
      processTab("Year0PLFromApp", year0PlHeaders, plLines);
    }
  }
  if (Array.isArray(plHeaders) && plHeaders.length > 0) {
    const hasPlFromAppRows = (plLines || []).some((r) => (r?.source_tab || "PLFromApp") === "PLFromApp");
    if (hasPlFromAppRows) {
      for (const h of plHeaders.slice(1)) {
        const ym = parseToYm_(h);
        if (ym && !PROTOTYPE_KEYS.has(ym)) delete byYm[ym];
      }
    }
    processTab("PLFromApp", plHeaders, plLines);
  }

  // Fallback if headers weren't stored on connector_state: inspect month_date / row 0
  if (Object.keys(byYm).length === 0 && Array.isArray(plLines) && plLines.length > 0) {
    const sampleHeaders = plLines[0]?.month_date ? ["Description", plLines[0].month_date] : [];
    if (sampleHeaders.length > 1) processTab("PLFromApp", sampleHeaders, plLines);
  }

  return byYm;
}

// ============================================================================
// CORE EVALUATION: SINGLE CLIENT
// ============================================================================

export async function evaluateClientAccountingCrossCheck(
  ctxOrClientId,
  { includeYear0 = false, nowDate = new Date(), supabase = null } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  let clientRow = null;
  if (ctxOrClientId && typeof ctxOrClientId === "object" && ctxOrClientId.clientId) {
    const { data } = await sb
      .from("clients")
      .select("id, client_name, status, metadata")
      .eq("id", ctxOrClientId.clientId)
      .maybeSingle();
    clientRow = data || {
      id: ctxOrClientId.clientId,
      client_name: ctxOrClientId.clientName || "",
      status: "Active",
      metadata: {},
    };
  } else {
    const needle = String(ctxOrClientId || "").trim();
    if (!needle) throw new Error("clientId or clientName is required.");
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(needle);
    const { data } = await sb
      .from("clients")
      .select("id, client_name, status, metadata")
      [isUuid ? "eq" : "ilike"](isUuid ? "id" : "client_name", isUuid ? needle : escapeIlikeLocal_(needle))
      .limit(1)
      .maybeSingle();
    clientRow = data;
  }

  if (!clientRow?.id) {
    throw new Error("Client not found.");
  }

  const ctx = { clientId: clientRow.id, clientName: clientRow.client_name };
  const plArchiveKey = getCrossCheckPlArchiveConfigKey(ctx.clientId, ctx.clientName);

  const [
    tki,
    connCfg,
    stmtRes,
    year0Res,
    plLines,
    plArchiveRes,
    acctInvoices,
    acctDirectCosts,
    confirmedJobs,
    jobInvoices,
    jobExpenses,
    recognitions,
    outgoingItemsRes,
    plAdjustments,
    bankBalancesRes,
    vatActualsRes,
    vatSchedulesRes,
    cashflowLinesRes,
    bsSnapshots,
    signoffs,
  ] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => ({})),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => ({})),
    sb
      .from("pulse_financial_statements")
      .select("statement_type, row_index, line_label, fy1_months, fy2_months, fy3_months, fy_months_by_index")
      .eq("client_id", ctx.clientId)
      .in("statement_type", ["dashboard", "performance"])
      .limit(500),
    includeYear0
      ? sb
          .from("pulse_year0_lines")
          .select("row_index, line_label, fy0_months, raw_row")
          .eq("client_id", ctx.clientId)
          .limit(200)
      : Promise.resolve({ data: [] }),
    fetchAllPages_(() =>
      sb
        .from("accounting_pl_lines")
        .select("source_tab, sheet_row_num, row_kind, section, account_name, monthly_amounts, raw_row, synced_at, updated_at")
        .eq("client_id", ctx.clientId)
        .order("sheet_row_num", { ascending: true })
    ),
    plArchiveKey
      ? sb
          .from("system_config")
          .select("value")
          .eq("key", plArchiveKey)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    fetchAllPages_(() =>
      sb
        .from("accounting_invoices")
        .select("id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind")
        .eq("client_id", ctx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
    ),
    fetchAllPages_(() =>
      sb
        .from("accounting_direct_costs")
        .select("id, external_id, cost_type, supplier_name, account_name, txn_date, net_amount, vat_amount, gross_amount")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPages_(() =>
      sb
        .from("pulse_jobs")
        .select("id, tab_type, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, job_type, start_date, end_date, no_end_date")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", "confirmed")
        .order("id", { ascending: true })
    ),
    fetchAllPages_(() =>
      sb
        .from("pulse_job_invoices")
        .select("id, job_id, accounting_invoice_id, amount, invoice_ref, send_date, status, of_which_recharged, is_placeholder, raw_cells")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPages_(() =>
      sb
        .from("pulse_job_expenses")
        .select("id, job_id, accounting_direct_cost_id, description, amount, received_date, status, external_app_id, is_placeholder, raw_cells")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPages_(() =>
      sb
        .from("pulse_job_period_recognitions")
        .select("id, job_id, tab_type, is_retainer, period_ym, recognised_revenue, recognised_direct_cost, recharged_amount, invoiced_raised")
        .eq("client_id", ctx.clientId)
        .eq("scenario_id", "base")
        .eq("tab_type", "confirmed")
        .order("id", { ascending: true })
    ).catch(() => []),
    sb
      .from("pulse_outgoing_items")
      .select("id, sheet_row_num, section, name, delivery_pct, is_system_row, monthly_amounts, monthly_ym_amounts")
      .eq("client_id", ctx.clientId)
      .limit(2000),
    fetchAllPages_(() =>
      sb
        .from("pulse_pl_adjustments")
        .select("id, month_key, period_ym, account_name, amount")
        .eq("client_id", ctx.clientId)
        .order("line_order", { ascending: true })
    ).catch(() => []),
    sb
      .from("pulse_cash_bank_balances")
      .select("period_ym, source, basis, total_balance, accounts, updated_at")
      .eq("client_id", ctx.clientId)
      .limit(200),
    sb
      .from("pulse_vat_period_actuals")
      .select("period_ym, cash_vat_actual, accrual_vat_actual, is_reconciled")
      .eq("client_id", ctx.clientId)
      .limit(200)
      .then((r) => r)
      .catch(() => ({ data: [] })),
    sb
      .from("pulse_vat_schedules")
      .select("row_index, scheme, line_label, fy1_months, fy2_months, fy3_months, fy_months_by_index")
      .eq("client_id", ctx.clientId)
      .limit(100),
    sb
      .from("pulse_cashflow_lines")
      .select("row_index, monthly_values, fy_months_by_index")
      .eq("client_id", ctx.clientId)
      .in("row_index", [24, 25, 26, 27])
      .limit(20)
      .then((r) => r)
      .catch(() => ({ data: [] })),
    loadClientBalanceSheetSnapshots(ctx.clientId, { clientName: ctx.clientName, supabase: sb }).catch(() => []),
    loadClientCrossCheckSignoffs(ctx.clientId, { clientName: ctx.clientName, supabase: sb }).catch(() => []),
  ]);

  const safeTki = tki || {};
  const fyCount = Math.max(3, Number(safeTki?.fy_count) || 3);
  const fyCalendar = computeFyCalendar(safeTki?.fy_start_date || "", { fyCount });
  const currentLondonYm = getLondonCurrentYm_(nowDate);

  // Index statements by statement_type -> row_index
  const dashRows = createSafeMap_();
  const perfRows = createSafeMap_();
  for (const r of stmtRes?.data || []) {
    const flat = flattenStatementRowMonths_(r, fyCount);
    if (r.statement_type === "dashboard") dashRows[r.row_index] = flat;
    else if (r.statement_type === "performance") perfRows[r.row_index] = flat;
  }

  const vatRows = createSafeMap_();
  for (const r of vatSchedulesRes?.data || []) {
    vatRows[r.row_index] = flattenStatementRowMonths_(r, fyCount);
  }
  const cfRows = createSafeMap_();
  for (const r of cashflowLinesRes?.data || []) {
    cfRows[r.row_index] = flattenCashflowRowMonths_(r, fyCount);
  }

  const useGpNo = String(safeTki?.use_gross_profit_method || "").trim().toLowerCase() === "no";
  const isIncomeMode = String(safeTki?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isContrDirectCostsMode = String(safeTki?.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";
  const isAccrualVat = String(safeTki?.vat_payment_scheme || "Accrual").trim().toLowerCase() !== "cash";
  const vatRate = toNum_(safeTki?.vat_rate ?? 0.2);

  const accMapTki = safeTki?.accounting_category_mappings && typeof safeTki.accounting_category_mappings === "object"
    ? safeTki.accounting_category_mappings
    : {};
  const depSetTki = buildCategorySet_(accMapTki.depreciation || []);
  const otherCosSetTki = buildCategorySet_(accMapTki.otherCostOfSale || []);
  const contractorSetTki = buildCategorySet_(safeTki?.contractor_categories || []);
  const passthroughSetTki = buildCategorySet_(safeTki?.passthrough_categories || []);
  const isDepreciationLabel_ = (name) => {
    const s = String(name || "").trim();
    if (!s) return false;
    return matchesCategorySet_(s, depSetTki) || /\bdepreciation\b/i.test(s);
  };

  // Pre-build Pulse Outgoings expense delivery_% lookup so accounting CoS vs Overhead splits align automatically
  const pulseExpenseDeliveryMap = createSafeMap_();
  for (const item of outgoingItemsRes?.data || []) {
    const sec = String(item.section || "").trim().toLowerCase();
    if (item.is_system_row || (sec !== "expense" && sec !== "expenses")) continue;
    if (isDepreciationLabel_(item.name)) continue;
    const delPct = useGpNo ? 0 : Math.max(0, Math.min(1, toNum_(item.delivery_pct)));
    const entry = { name: String(item.name || "").trim(), deliveryPct: delPct };
    const rawLow = entry.name.toLowerCase();
    const nkPlain = normalizePlCategoryKey(entry.name, { fromCoa: false });
    const nkCoa = normalizePlCategoryKey(entry.name, { fromCoa: true });
    for (const k of [rawLow, nkPlain, nkCoa]) {
      if (k && !PROTOTYPE_KEYS.has(k)) pulseExpenseDeliveryMap[k] = entry;
    }
  }

  // Determine closed (`Actual`) historical months from Performance R2
  const calMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const perfFlags = perfRows[2] || [];
  const closedMonthEntries = [];
  for (let m = 0; m < calMonths.length; m++) {
    const ym = calMonths[m]?.ym;
    if (!ym || ym >= currentLondonYm) continue;
    const flag = String(perfFlags[m] ?? "").trim().toLowerCase();
    if (flag === "actual") {
      closedMonthEntries.push({ ym, label: formatYmShortLabel_(ym), calIdx: m, isYear0: false });
    }
  }

  // Optional Year 0 closed months (12 months before FY1 start)
  const year0ByRow = createSafeMap_();
  if (includeYear0 && Array.isArray(year0Res?.data)) {
    for (const r of year0Res.data) {
      year0ByRow[r.row_index] = Array.isArray(r.fy0_months) ? r.fy0_months : [];
    }
    const fy1Ym = calMonths[0]?.ym || "";
    if (fy1Ym && /^\d{4}-\d{2}$/.test(fy1Ym)) {
      const [y1, m1] = fy1Ym.split("-").map(Number);
      const y0Entries = [];
      for (let i = 12; i >= 1; i--) {
        const dt = new Date(Date.UTC(y1, m1 - 1 - i, 1));
        const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
        if (ym < currentLondonYm) {
          y0Entries.push({ ym, label: formatYmShortLabel_(ym), calIdx: 12 - i, isYear0: true });
        }
      }
      closedMonthEntries.unshift(...y0Entries);
    }
  }

  let archivePlHeaders = [];
  let archivePlLines = [];
  let archivePlPulledAt = "";
  if (plArchiveRes?.data?.value) {
    try {
      const parsedArch = typeof plArchiveRes.data.value === "string"
        ? JSON.parse(plArchiveRes.data.value)
        : plArchiveRes.data.value;
      if (parsedArch && typeof parsedArch === "object") {
        archivePlHeaders = Array.isArray(parsedArch.headers) ? parsedArch.headers : [];
        archivePlLines = Array.isArray(parsedArch.rows) ? parsedArch.rows : [];
        archivePlPulledAt = String(parsedArch.pulledAt || "");
      }
    } catch {}
  }

  // Accounting P&L parsed by YYYY-MM (aligned to Pulse expense delivery_pct)
  const acctPlByYm = parseAccountingPlByYm({
    plLines,
    plHeaders: connCfg?.pl_headers || [],
    year0PlHeaders: connCfg?.year0_pl_headers || [],
    archivePlLines,
    archivePlHeaders,
    tki: safeTki,
    pulseExpenseDeliveryMap,
    useGpNo,
  });

  // Latest P&L and BS timestamps
  const plLastSyncedAt = (plLines || []).reduce((best, r) => {
    const ts = r?.synced_at || r?.updated_at || "";
    return ts > best ? ts : best;
  }, archivePlPulledAt || "");
  const bsByYm = createSafeMap_();
  let bsLastPulledAt = "";
  for (const snap of bsSnapshots || []) {
    if (snap?.period_ym && !PROTOTYPE_KEYS.has(snap.period_ym)) {
      bsByYm[snap.period_ym] = snap;
      const ts = String(snap.pulled_at || "");
      if (ts > bsLastPulledAt) bsLastPulledAt = ts;
    }
  }

  // Signoff lookup
  const signoffByKey = createSafeMap_();
  for (const s of signoffs || []) {
    const k = makeSignoffMapKey_(s.period_ym, s.check_domain, s.item_key);
    signoffByKey[k] = s;
  }
  const getSignoff = (ym, domain, itemKey) => signoffByKey[makeSignoffMapKey_(ym, domain, itemKey)] || null;

  // Index jobs, invoices, expenses, recognitions
  const jobsById = createSafeMap_();
  for (const j of confirmedJobs || []) jobsById[j.id] = j;

  const acctInvById = createSafeMap_();
  const acctInvsByYm = createSafeMap_();
  for (const ai of acctInvoices || []) {
    acctInvById[ai.id] = ai;
    const st = String(ai.status || "").trim().toUpperCase();
    if (st === "DRAFT" || st === "DELETED" || st === "VOIDED" || st === "SUBMITTED") continue;
    const ym = parseToYm_(ai.issue_date);
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    if (!acctInvsByYm[ym]) acctInvsByYm[ym] = [];
    acctInvsByYm[ym].push(ai);
  }

  const acctCostsByYm = createSafeMap_();
  const acctCostById = createSafeMap_();
  for (const dc of acctDirectCosts || []) {
    acctCostById[dc.id] = dc;
    const ym = parseToYm_(dc.txn_date);
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    if (!acctCostsByYm[ym]) acctCostsByYm[ym] = [];
    acctCostsByYm[ym].push(dc);
  }

  // Pulse real invoices grouped by invoice send_date YYYY-MM & by job_id
  const pulseInvsByYm = createSafeMap_();
  const pulseInvsByJob = createSafeMap_();
  const pulseInvoicedByJobYm = createSafeMap_();
  for (const inv of jobInvoices || []) {
    const job = jobsById[inv.job_id];
    if (!job) continue; // only confirmed jobs
    if (!pulseInvsByJob[inv.job_id]) pulseInvsByJob[inv.job_id] = [];
    pulseInvsByJob[inv.job_id].push(inv);

    const ref = String(inv.invoice_ref || "").trim();
    const st = String(inv.status || "").trim().toLowerCase();
    const isDraftOrPlaceholder =
      Boolean(inv.is_placeholder) ||
      isPlaceholderInvoice(ref) ||
      st.includes("draft") ||
      st.includes("unsent") ||
      st.includes("void") ||
      st.includes("deleted");
    if (isDraftOrPlaceholder) continue;

    const ym = parseToYm_(inv.send_date);
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    const amt = round2_(toNum_(inv.amount));
    if (!pulseInvsByYm[ym]) pulseInvsByYm[ym] = [];
    pulseInvsByYm[ym].push({ ...inv, customerName: job.customer_name, jobName: job.job_name, netAmount: amt });

    if (!pulseInvoicedByJobYm[ym]) pulseInvoicedByJobYm[ym] = createSafeMap_();
    pulseInvoicedByJobYm[ym][inv.job_id] = round2_((pulseInvoicedByJobYm[ym][inv.job_id] || 0) + amt);
  }

  // Pulse recognitions grouped by period_ym -> job_id, plus lifetime by job_id
  const pulseRecByJobYm = createSafeMap_();
  const pulseLifetimeRecByJob = createSafeMap_();
  for (const rec of recognitions || []) {
    const ym = String(rec.period_ym || "").trim();
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    if (!pulseRecByJobYm[ym]) pulseRecByJobYm[ym] = createSafeMap_();
    const rev = round2_(toNum_(rec.recognised_revenue));
    const dc = round2_(toNum_(rec.recognised_direct_cost));
    pulseRecByJobYm[ym][rec.job_id] = {
      rev: round2_((pulseRecByJobYm[ym][rec.job_id]?.rev || 0) + rev),
      dc: round2_((pulseRecByJobYm[ym][rec.job_id]?.dc || 0) + dc),
    };
    if (!pulseLifetimeRecByJob[rec.job_id]) pulseLifetimeRecByJob[rec.job_id] = { rev: 0, dc: 0 };
    pulseLifetimeRecByJob[rec.job_id].rev = round2_(pulseLifetimeRecByJob[rec.job_id].rev + rev);
    pulseLifetimeRecByJob[rec.job_id].dc = round2_(pulseLifetimeRecByJob[rec.job_id].dc + dc);
  }

  // Pulse job expenses grouped by received_date YYYY-MM
  const pulseExpByYm = createSafeMap_();
  for (const exp of jobExpenses || []) {
    if (!jobsById[exp.job_id] || exp.is_placeholder) continue;
    const ym = parseToYm_(exp.received_date);
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    if (!pulseExpByYm[ym]) pulseExpByYm[ym] = [];
    pulseExpByYm[ym].push(exp);
  }

  // Outgoing items grouped by section & month (supports both monthly_ym_amounts and colIdxForMonth36 keys)
  const resolveOutgoingMonthVal_ = (item, ym, calIdx) => {
    const ymMap = item?.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : null;
    const colMap = item?.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : null;
    let raw;
    if (ymMap && Object.prototype.hasOwnProperty.call(ymMap, ym) && ymMap[ym] !== "" && ymMap[ym] !== null && ymMap[ym] !== undefined) {
      raw = ymMap[ym];
    } else if (colMap && Object.prototype.hasOwnProperty.call(colMap, ym) && colMap[ym] !== "" && colMap[ym] !== null && colMap[ym] !== undefined) {
      raw = colMap[ym];
    } else if (colMap && calIdx >= 0 && calIdx < 36) {
      const ck = String(colIdxForMonth36(calIdx));
      if (Object.prototype.hasOwnProperty.call(colMap, ck)) raw = colMap[ck];
    }
    if (raw === null || raw === undefined || raw === "") return 0;
    if (typeof raw === "string" && raw.trim().startsWith("=")) {
      const evaluated = evalSafeArithmeticFormula_(raw);
      return round2_(evaluated !== null ? evaluated : 0);
    }
    return round2_(toNum_(raw));
  };

  const calIdxByYm = createSafeMap_();
  for (let m = 0; m < calMonths.length; m++) {
    const ym = calMonths[m]?.ym;
    if (ym && !PROTOTYPE_KEYS.has(ym)) calIdxByYm[ym] = m;
  }

  const outgDivByYm = createSafeMap_();
  const outgDivInLieuByYm = createSafeMap_();
  const outgContractorsByYm = createSafeMap_();
  const outgMakingUpCosByYm = createSafeMap_();
  const outgDepCosByYm = createSafeMap_();
  const outgDepOhByYm = createSafeMap_();
  const outgNonOpIncomeByYm = createSafeMap_();
  const outgNonOpExpenseByYm = createSafeMap_();
  const outgExpByYmCat = createSafeMap_();
  const outgExpDelPctByNormCat = createSafeMap_();

  for (const item of outgoingItemsRes?.data || []) {
    const sec = String(item.section || "").trim().toLowerCase();
    const rn = Number(item.sheet_row_num);
    const isMakingUpCosRow = rn === 111 || (sec === "making_up_cos" && Boolean(item.is_system_row));
    const isDividendRow = !item.is_system_row && (sec === "dividend" || sec === "dividends");
    const isContractorRow = !item.is_system_row && (sec === "contractor" || sec === "contractors");
    const isExpenseRow = !item.is_system_row && (sec === "expense" || sec === "expenses");
    const isNonOpIncomeRow = !item.is_system_row && sec === "non_op_income";
    const isNonOpExpenseRow = !item.is_system_row && sec === "non_op_expense";
    if (!isMakingUpCosRow && !isDividendRow && !isContractorRow && !isExpenseRow && !isNonOpIncomeRow && !isNonOpExpenseRow) continue;

    if (isExpenseRow && !isDepreciationLabel_(item.name)) {
      const expNk = normalizePlCategoryKey(item.name) || String(item.name || "").toLowerCase();
      if (expNk && !PROTOTYPE_KEYS.has(expNk)) {
        outgExpDelPctByNormCat[expNk] = useGpNo ? 0 : Math.max(0, Math.min(1, toNum_(item.delivery_pct)));
      }
    }

    const ymMap = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
    const colMap = item.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : {};
    const targetYms = new Set(Object.keys(calIdxByYm));
    for (const k of [...Object.keys(ymMap), ...Object.keys(colMap)]) {
      if (/^\d{4}-\d{2}$/.test(k) && !PROTOTYPE_KEYS.has(k)) targetYms.add(k);
    }

    for (const ym of targetYms) {
      const calIdx = Object.prototype.hasOwnProperty.call(calIdxByYm, ym) ? calIdxByYm[ym] : -1;
      const amt = resolveOutgoingMonthVal_(item, ym, calIdx);
      if (Math.abs(amt) < 0.0001) continue;
      if (isDividendRow) {
        outgDivByYm[ym] = round2_((outgDivByYm[ym] || 0) + amt);
        if (/lieu\s+of\s+salary/i.test(String(item.name || ""))) {
          outgDivInLieuByYm[ym] = round2_((outgDivInLieuByYm[ym] || 0) + amt);
        }
      } else if (isContractorRow) {
        outgContractorsByYm[ym] = round2_((outgContractorsByYm[ym] || 0) + amt);
      } else if (isMakingUpCosRow) {
        outgMakingUpCosByYm[ym] = round2_((outgMakingUpCosByYm[ym] || 0) + amt);
      } else if (isNonOpIncomeRow) {
        outgNonOpIncomeByYm[ym] = round2_((outgNonOpIncomeByYm[ym] || 0) + amt);
      } else if (isNonOpExpenseRow) {
        outgNonOpExpenseByYm[ym] = round2_((outgNonOpExpenseByYm[ym] || 0) + amt);
      } else if (isExpenseRow) {
        const nk = normalizePlCategoryKey(item.name) || String(item.name || "").toLowerCase();
        const delPct = useGpNo ? 0 : Math.max(0, Math.min(1, toNum_(item.delivery_pct)));
        if (isDepreciationLabel_(item.name)) {
          const depCosPart = round2_(amt * delPct);
          const depOhPart = round2_(amt - depCosPart);
          outgDepCosByYm[ym] = round2_((outgDepCosByYm[ym] || 0) + depCosPart);
          outgDepOhByYm[ym] = round2_((outgDepOhByYm[ym] || 0) + depOhPart);
        } else if (!PROTOTYPE_KEYS.has(nk) && nk) {
          const ohPart = round2_(amt * (1 - delPct));
          if (Math.abs(ohPart) >= 0.005) {
            if (!outgExpByYmCat[ym]) outgExpByYmCat[ym] = createSafeMap_();
            if (!outgExpByYmCat[ym][nk]) outgExpByYmCat[ym][nk] = { name: item.name, amount: 0 };
            outgExpByYmCat[ym][nk].amount = round2_(outgExpByYmCat[ym][nk].amount + ohPart);
          }
        }
      }
    }
  }

  // Recon P&L adjustments grouped by YYYY-MM (split CoS vs Overheads, exclude depreciation)
  const plAdjByYm = createSafeMap_();
  for (const adj of plAdjustments || []) {
    const ym = /^\d{4}-\d{2}$/.test(String(adj.period_ym || ""))
      ? String(adj.period_ym)
      : parseToYm_(adj.month_key);
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    const accLabel = String(adj.account_name || "").trim();
    if (!accLabel || isInvalidPlExpenseLabel(accLabel)) continue;
    if (CASHFLOW_ONLY_RECON_CATEGORIES.has(accLabel.toLowerCase())) continue;
    if (isDepreciationLabel_(accLabel)) continue;

    const nk = normalizePlCategoryKey(accLabel) || accLabel.toLowerCase();
    let delPct = 0;
    if (!useGpNo) {
      if (Object.prototype.hasOwnProperty.call(outgExpDelPctByNormCat, nk)) {
        delPct = outgExpDelPctByNormCat[nk];
      } else if (
        matchesCategorySet_(accLabel, otherCosSetTki) ||
        matchesCategorySet_(accLabel, passthroughSetTki) ||
        matchesCategorySet_(accLabel, contractorSetTki)
      ) {
        delPct = 1;
      }
    }

    if (!plAdjByYm[ym]) plAdjByYm[ym] = { total: 0, cosTotal: 0, overheadsTotal: 0, items: [] };
    const amt = round2_(toNum_(adj.amount));
    const cosPart = round2_(amt * delPct);
    const ohPart = round2_(amt - cosPart);
    plAdjByYm[ym].total = round2_(plAdjByYm[ym].total + amt);
    plAdjByYm[ym].cosTotal = round2_(plAdjByYm[ym].cosTotal + cosPart);
    plAdjByYm[ym].overheadsTotal = round2_(plAdjByYm[ym].overheadsTotal + ohPart);
    plAdjByYm[ym].items.push({ accountName: accLabel, amount: amt, bucket: cosPart !== 0 && ohPart === 0 ? "cos" : "overheads" });
  }

  // Bank closing balances by YYYY-MM
  const pulseBankByYm = createSafeMap_();
  for (const b of bankBalancesRes?.data || []) {
    if (b?.period_ym && !PROTOTYPE_KEYS.has(b.period_ym)) {
      pulseBankByYm[b.period_ym] = b;
    }
  }

  const vatActualByYm = createSafeMap_();
  for (const va of vatActualsRes?.data || []) {
    if (va?.period_ym && !PROTOTYPE_KEYS.has(va.period_ym)) {
      vatActualByYm[va.period_ym] = va;
    }
  }

  const accountingTool = String(safeTki?.accounting_tool || "None").trim();
  const isQbTool = /^(quickbooks|qb|qbo)$/i.test(accountingTool);

  const monthsOut = [];
  const drilldownsByYm = createSafeMap_();

  for (const entry of closedMonthEntries) {
    const { ym, label, calIdx, isYear0 } = entry;
    const pl = acctPlByYm[ym] || null;
    const bs = bsByYm[ym] || null;
    const hasPl = Boolean(pl?.hasPlData);

    // 1. Pulse Statement figures for month
    let pulseRecognisedRev = 0;
    let pulseConfirmedRev = 0;
    let pulseCosStaff = 0;
    let pulseCosDirect = 0;
    let pulseOhStaff = 0;
    let pulseOhExp = 0;
    let pulseOpProfit = 0;
    let pulseCorpTax = 0;

    if (isYear0) {
      pulseRecognisedRev = isIncomeMode
        ? round2_(
            toNum_(year0ByRow[10]?.[calIdx]) ||
              (toNum_(year0ByRow[4]?.[calIdx]) +
                toNum_(year0ByRow[5]?.[calIdx]) +
                toNum_(year0ByRow[6]?.[calIdx]) +
                toNum_(year0ByRow[7]?.[calIdx]) +
                toNum_(year0ByRow[8]?.[calIdx]) +
                toNum_(year0ByRow[13]?.[calIdx]) +
                toNum_(year0ByRow[14]?.[calIdx]) +
                toNum_(year0ByRow[15]?.[calIdx]))
          )
        : round2_(toNum_(year0ByRow[9]?.[calIdx]));
      pulseConfirmedRev = round2_(toNum_(year0ByRow[4]?.[calIdx]));
      pulseCosStaff = round2_(toNum_(year0ByRow[12]?.[calIdx]));
      pulseCosDirect = useGpNo
        ? 0
        : round2_(toNum_(year0ByRow[13]?.[calIdx]) + toNum_(year0ByRow[14]?.[calIdx]) + toNum_(year0ByRow[15]?.[calIdx]));
      pulseOhStaff = round2_(toNum_(year0ByRow[23]?.[calIdx]));
      pulseOhExp = round2_(toNum_(year0ByRow[24]?.[calIdx]) + toNum_(year0ByRow[25]?.[calIdx]));
      pulseOpProfit = round2_(toNum_(year0ByRow[30]?.[calIdx]));
    } else {
      pulseRecognisedRev = isIncomeMode
        ? round2_(
            toNum_(perfRows[10]?.[calIdx]) ||
              (toNum_(perfRows[5]?.[calIdx]) +
                toNum_(perfRows[6]?.[calIdx]) +
                toNum_(perfRows[7]?.[calIdx]) +
                toNum_(perfRows[8]?.[calIdx]) +
                toNum_(perfRows[9]?.[calIdx]))
          )
        : round2_(toNum_(perfRows[26]?.[calIdx] ?? dashRows[9]?.[calIdx]));
      pulseConfirmedRev = round2_(toNum_(perfRows[5]?.[calIdx] ?? dashRows[4]?.[calIdx]));
      pulseCosStaff = round2_(toNum_(perfRows[29]?.[calIdx] ?? dashRows[12]?.[calIdx]));
      pulseCosDirect = useGpNo
        ? 0
        : round2_(
            (isIncomeMode ? toNum_(perfRows[18]?.[calIdx]) : 0) +
              toNum_(perfRows[30]?.[calIdx] ?? dashRows[13]?.[calIdx]) +
              toNum_(perfRows[31]?.[calIdx] ?? dashRows[14]?.[calIdx]) +
              toNum_(dashRows[15]?.[calIdx])
          );
      pulseOhStaff = round2_(toNum_(perfRows[40]?.[calIdx] ?? dashRows[23]?.[calIdx]));
      pulseOhExp = round2_(
        toNum_(perfRows[41]?.[calIdx] ?? (toNum_(dashRows[24]?.[calIdx]) + toNum_(dashRows[25]?.[calIdx])))
      );
      pulseOpProfit = round2_(toNum_(dashRows[30]?.[calIdx] ?? perfRows[47]?.[calIdx]));
      pulseCorpTax = round2_(toNum_(perfRows[75]?.[calIdx] ?? perfRows[58]?.[calIdx]));
    }

    // Decompose Pulse structural deductions & Staff costs (PAYE payroll vs Freelancers/Contractors)
    const pulseDepCos = round2_(outgDepCosByYm[ym] || 0);
    const pulseDepOh = round2_(outgDepOhByYm[ym] || 0);
    const pulseDepreciation = round2_(pulseDepCos + pulseDepOh);

    let pulseDivsInPl = 0;
    if (!isYear0) {
      const rawOpExclDiv = dashRows[50]?.[calIdx] ?? perfRows[74]?.[calIdx];
      if (rawOpExclDiv !== undefined && rawOpExclDiv !== null && rawOpExclDiv !== "") {
        pulseDivsInPl = round2_(toNum_(rawOpExclDiv) - pulseOpProfit);
      } else {
        pulseDivsInPl = round2_(outgDivInLieuByYm[ym] || 0);
      }
    } else {
      pulseDivsInPl = round2_(outgDivInLieuByYm[ym] || 0);
    }

    const pulseMakingUpCos = round2_(outgMakingUpCosByYm[ym] || 0);
    const pulseJobDirectInStaff = (!isYear0 && !isIncomeMode && isContrDirectCostsMode)
      ? round2_(toNum_(perfRows[18]?.[calIdx] ?? perfRows[13]?.[calIdx]))
      : 0;
    const outgContractors = round2_(outgContractorsByYm[ym] || 0);
    const pulseContractorsTotal = round2_(outgContractors + pulseJobDirectInStaff);
    const pulseTotalStaffRaw = round2_(pulseCosStaff + pulseOhStaff);
    const pulsePayrollStaff = round2_(pulseTotalStaffRaw - pulseDivsInPl - pulseContractorsTotal - pulseMakingUpCos);
    const pulseOhExpExclDep = round2_(pulseOhExp - pulseDepOh);

    // 2. Pulse Invoiced Revenue in month (FX-converted to home currency)
    const monthPulseInvs = pulseInvsByYm[ym] || [];
    const pulseInvoicedNet = round2_(monthPulseInvs.reduce((s, inv) => s + inv.netAmount, 0));
    const acctInvsMonth = acctInvsByYm[ym] || [];
    const acctInvsSubTotal = round2_(
      acctInvsMonth.reduce((s, ai) => {
        const sign = String(ai.invoice_type || "").toUpperCase() === "ACCRECCREDIT" ? -1 : 1;
        return s + sign * convertInvoiceAmountToHome_(ai.sub_total, ai, isQbTool);
      }, 0)
    );

    // Per-month non-operating staff reclassification (e.g. one-off director lump-sum pension)
    const staffNonOpReclass = hasPl ? getSignoff(ym, "pnl_line", STAFF_NON_OP_RECLASS_ITEM_KEY) : null;
    const staffReclassAmt = staffNonOpReclass ? round2_(Math.max(0, toNum_(staffNonOpReclass.signed_off_accounting_amount))) : 0;

    const acctPlRevenue = hasPl ? round2_(pl.revenue) : 0;
    const acctPayrollStaffRaw = hasPl ? round2_(pl.cosStaff + pl.nonCosStaff) : 0;
    const acctPayrollStaff = round2_(acctPayrollStaffRaw - staffReclassAmt);
    const acctStaffContractors = hasPl ? round2_(pl.staffContractors || 0) : 0;
    const acctPlStaffTotal = round2_(acctPayrollStaff + acctStaffContractors);
    const acctPlDirectCosts = hasPl ? round2_(pl.contractorsAndPassthrough + pl.otherCostOfSale) : 0;
    const acctPlOverheads = hasPl ? round2_(pl.overheads) : 0;
    const acctPlDepreciation = hasPl ? round2_(pl.depreciation) : 0;
    const acctPlCorpTax = hasPl ? round2_(pl.corpTax) : 0;
    const acctPlNonOpIncome = hasPl ? round2_(pl.nonOpIncome) : 0;
    const acctPlNonOpExpensesRaw = hasPl ? round2_(pl.nonOpExpenses) : 0;
    const acctPlNonOpExpenses = round2_(acctPlNonOpExpensesRaw + staffReclassAmt);
    const acctPlNonOpNet = round2_(acctPlNonOpIncome - acctPlNonOpExpenses);
    const reconAdjTotal = round2_(plAdjByYm[ym]?.total || 0);
    const cosAdjTotal = round2_(plAdjByYm[ym]?.cosTotal || 0);
    const ohAdjTotal = round2_(plAdjByYm[ym]?.overheadsTotal || 0);
    const acctDirectCostsWithAdj = round2_(acctPlDirectCosts + cosAdjTotal);
    const acctOverheadsWithAdj = round2_(acctPlOverheads + ohAdjTotal);

    const computedAcctOpProfit = round2_(acctPlRevenue - acctPlDirectCosts - acctPlStaffTotal - acctPlOverheads);
    const computedAcctNetProfit = hasPl
      ? (pl.reportedNetProfit !== null
          ? pl.reportedNetProfit
          : round2_(computedAcctOpProfit - acctPlDepreciation + acctPlNonOpNet - acctPlCorpTax))
      : 0;
    const structuralExclusions = round2_(computedAcctOpProfit - computedAcctNetProfit);

    // 3. Phasing & Structural Bridges
    const revPhasingShift = round2_(pulseRecognisedRev - pulseInvoicedNet);
    const pulseRecognisedDirect = useGpNo ? 0 : round2_(pulseCosDirect - pulseDepCos);
    const cosPhasingShift = useGpNo
      ? 0
      : round2_(acctDirectCostsWithAdj - pulseRecognisedDirect);
    const subcontractorPhasingShift = round2_(acctStaffContractors - pulseContractorsTotal);
    const pulseStructuralDeductions = round2_(-(pulseDivsInPl + pulseDepreciation + pulseMakingUpCos));
    const expectedPulseOpProfit = hasPl
      ? round2_(computedAcctOpProfit + revPhasingShift + cosPhasingShift + subcontractorPhasingShift - reconAdjTotal + pulseStructuralDeductions)
      : 0;

    // Drill-down: job-level revenue phasing breakdown
    const recMap = pulseRecByJobYm[ym] || createSafeMap_();
    const invMap = pulseInvoicedByJobYm[ym] || createSafeMap_();
    const phasingJobIds = new Set([...Object.keys(recMap), ...Object.keys(invMap)]);
    const revPhasingJobs = [];
    for (const jid of phasingJobIds) {
      const recRev = round2_(recMap[jid]?.rev || 0);
      const invRev = round2_(invMap[jid] || 0);
      const shift = round2_(recRev - invRev);
      if (Math.abs(shift) > 0.01) {
        const j = jobsById[jid];
        revPhasingJobs.push({
          jobId: jid,
          customerName: j?.customer_name || "",
          jobName: j?.job_name || "",
          projectCode: j?.project_code || "",
          recognisedRevenue: recRev,
          invoicedRevenue: invRev,
          phasingShift: shift,
          kind: shift > 0 ? "Accrued / unbilled" : "Deferred (billed in advance)",
        });
      }
    }
    revPhasingJobs.sort((a, b) => Math.abs(b.phasingShift) - Math.abs(a.phasingShift));

    // Drill-down: overhead category comparison
    const pulseCats = outgExpByYmCat[ym] || createSafeMap_();
    const acctCats = pl?.categoryAmounts || createSafeMap_();
    const allCatKeys = new Set([...Object.keys(pulseCats), ...Object.keys(acctCats)]);
    const overheadCategoryRows = [];
    for (const ck of allCatKeys) {
      const pAmt = round2_(pulseCats[ck]?.amount || 0);
      const aAmt = round2_(acctCats[ck]?.amount || 0);
      const diff = round2_(pAmt - aAmt);
      if (Math.abs(pAmt) > 0.01 || Math.abs(aAmt) > 0.01) {
        overheadCategoryRows.push({
          category: pulseCats[ck]?.name || acctCats[ck]?.name || ck,
          pulseAmount: pAmt,
          accountingAmount: aAmt,
          variance: diff,
        });
      }
    }
    overheadCategoryRows.sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance));

    // Cells
    const cells = {
      // Profit bridge
      acct_net_profit: classifyCrossCheckCell({
        pulseAmount: computedAcctNetProfit,
        accountingAmount: computedAcctNetProfit,
        isInformational: true,
      }),
      structural_exclusions: classifyCrossCheckCell({
        pulseAmount: structuralExclusions,
        accountingAmount: structuralExclusions,
        isInformational: true,
      }),
      acct_adjusted_op_profit: classifyCrossCheckCell({
        pulseAmount: computedAcctOpProfit,
        accountingAmount: computedAcctOpProfit,
        isInformational: true,
      }),
      rev_phasing_bridge: classifyCrossCheckCell({
        pulseAmount: revPhasingShift,
        accountingAmount: 0,
        isTimingExpected: true,
        signoff: getSignoff(ym, "profit_bridge", "rev_phasing_bridge"),
      }),
      cos_phasing_bridge: classifyCrossCheckCell({
        pulseAmount: cosPhasingShift,
        accountingAmount: 0,
        isTimingExpected: true,
        signoff: getSignoff(ym, "profit_bridge", "cos_phasing_bridge"),
      }),
      subcontractor_phasing_bridge: classifyCrossCheckCell({
        pulseAmount: subcontractorPhasingShift,
        accountingAmount: 0,
        isTimingExpected: true,
        signoff: getSignoff(ym, "profit_bridge", "subcontractor_phasing_bridge"),
      }),
      recon_pl_adjustments: classifyCrossCheckCell({
        pulseAmount: -reconAdjTotal,
        accountingAmount: 0,
        isTimingExpected: true,
      }),
      pulse_structural_deductions: classifyCrossCheckCell({
        pulseAmount: pulseStructuralDeductions,
        accountingAmount: pulseStructuralDeductions,
        isInformational: true,
      }),
      expected_pulse_op_profit: classifyCrossCheckCell({
        pulseAmount: expectedPulseOpProfit,
        accountingAmount: expectedPulseOpProfit,
        isInformational: true,
      }),
      actual_pulse_op_profit: classifyCrossCheckCell({
        pulseAmount: pulseOpProfit,
        accountingAmount: pulseOpProfit,
        isInformational: true,
      }),
      operating_profit_residual: hasPl
        ? classifyCrossCheckCell({
            pulseAmount: pulseOpProfit,
            accountingAmount: expectedPulseOpProfit,
            invertVariance: true,
            signoff: getSignoff(ym, "profit_bridge", "operating_profit_residual"),
          })
        : { status: "missing", pulseAmount: pulseOpProfit, accountingAmount: null, variance: null },

      // Like-for-like P&L checks
      invoiced_vs_acct_revenue: hasPl
        ? classifyCrossCheckCell({
            pulseAmount: pulseInvoicedNet,
            accountingAmount: acctPlRevenue,
            signoff: getSignoff(ym, "pnl_line", "invoiced_vs_acct_revenue"),
          })
        : { status: "missing", pulseAmount: pulseInvoicedNet, accountingAmount: null, variance: null },
      staff_costs: hasPl
        ? classifyCrossCheckCell({
            pulseAmount: pulsePayrollStaff,
            accountingAmount: acctPayrollStaff,
            signoff: getSignoff(ym, "pnl_line", "staff_costs"),
          })
        : { status: "missing", pulseAmount: pulsePayrollStaff, accountingAmount: null, variance: null },
      subcontractors_phasing: hasPl
        ? classifyCrossCheckCell({
            pulseAmount: pulseContractorsTotal,
            accountingAmount: acctStaffContractors,
            isTimingExpected: Math.abs(subcontractorPhasingShift) > CROSS_CHECK_TOLERANCE,
            signoff: getSignoff(ym, "pnl_line", "subcontractors_phasing"),
          })
        : { status: "missing", pulseAmount: pulseContractorsTotal, accountingAmount: null, variance: null },
      direct_costs_billed: hasPl
        ? (useGpNo
            ? classifyCrossCheckCell({
                pulseAmount: 0,
                accountingAmount: acctDirectCostsWithAdj,
                isInformational: true,
              })
            : classifyCrossCheckCell({
                pulseAmount: pulseRecognisedDirect,
                accountingAmount: acctDirectCostsWithAdj,
                isTimingExpected: Math.abs(cosPhasingShift) > CROSS_CHECK_TOLERANCE,
                signoff: getSignoff(ym, "pnl_line", "direct_costs_billed"),
              }))
        : { status: "missing", pulseAmount: pulseRecognisedDirect, accountingAmount: null, variance: null },
      overheads_expenses: hasPl
        ? classifyCrossCheckCell({
            pulseAmount: pulseOhExpExclDep,
            accountingAmount: useGpNo ? round2_(acctOverheadsWithAdj + acctDirectCostsWithAdj) : acctOverheadsWithAdj,
            signoff: getSignoff(ym, "pnl_line", "overheads_expenses"),
          })
        : { status: "missing", pulseAmount: pulseOhExpExclDep, accountingAmount: null, variance: null },
      unmapped_accounts: {
        status: (pl?.unmappedAccounts?.length || 0) > 0 ? "unexplained_variance" : "aligned",
        count: pl?.unmappedAccounts?.length || 0,
        accounts: pl?.unmappedAccounts || [],
      },
    };

    // 4. Balance Sheet & Cash Anchors
    const pulseBankRec = pulseBankByYm[ym] || null;
    const hasPulseBank = pulseBankRec && Number.isFinite(Number(pulseBankRec.total_balance));
    const pulseBankTotal = hasPulseBank ? round2_(pulseBankRec.total_balance) : null;
    const pulseDividends = round2_(outgDivByYm[ym] || 0);

    // Compute AR as of month_end from accounting_invoices linked/matching Pulse (FX-converted)
    const monthEndIso = lastDayOfYm_(ym);
    let pulseArEstimated = 0;
    for (const ai of acctInvoices || []) {
      const st = String(ai.status || "").trim().toUpperCase();
      if (st === "DRAFT" || st === "DELETED" || st === "VOIDED" || st === "SUBMITTED") continue;
      const issIso = parseToIsoDate_(ai.issue_date);
      if (!issIso || issIso > monthEndIso) continue;
      const paidIso = parseToIsoDate_(ai.fully_paid_date);
      if (!paidIso || paidIso > monthEndIso) {
        const sign = String(ai.invoice_type || "").toUpperCase() === "ACCRECCREDIT" ? -1 : 1;
        const rawOutstanding = toNum_(ai.amount_due) > 0 && !paidIso ? ai.amount_due : ai.total;
        pulseArEstimated = round2_(pulseArEstimated + sign * convertInvoiceAmountToHome_(rawOutstanding, ai, isQbTool));
      }
    }

    const vatScheduleNet = round2_(toNum_(vatRows[isAccrualVat ? 8 : 22]?.[calIdx]));
    const vatActualRec = vatActualByYm[ym] || null;

    if (bs) {
      cells.closing_bank_balance = hasPulseBank
        ? classifyCrossCheckCell({
            pulseAmount: pulseBankTotal,
            accountingAmount: round2_(bs.bank_total),
            signoff: getSignoff(ym, "balance_sheet", "closing_bank_balance"),
          })
        : {
            status: "missing_pulse",
            pulseAmount: null,
            accountingAmount: round2_(bs.bank_total),
            variance: null,
          };

      const acctDivMov = round2_(bs.dividends_period_movement);
      const acctDlaMov = round2_(bs.dla_period_movement);
      const acctCombinedDrawings = round2_(acctDivMov + acctDlaMov);
      cells.dividends_and_drawings = {
        ...classifyCrossCheckCell({
          pulseAmount: pulseDividends,
          accountingAmount: acctDivMov,
          isTimingExpected: true,
          signoff: getSignoff(ym, "balance_sheet", "dividends_and_drawings"),
        }),
        accountingDlaMovement: acctDlaMov,
        accountingCombinedDrawings: acctCombinedDrawings,
        combinedVariance: round2_(pulseDividends - acctCombinedDrawings),
      };

      cells.trade_debtors_ar =
        bs.ar_total !== null && bs.ar_total !== undefined
          ? classifyCrossCheckCell({
              pulseAmount: pulseArEstimated,
              accountingAmount: round2_(bs.ar_total),
              signoff: getSignoff(ym, "balance_sheet", "trade_debtors_ar"),
            })
          : { status: "missing", pulseAmount: pulseArEstimated, accountingAmount: null, variance: null };

      cells.vat_position = {
        status: "info",
        pulseAmount: vatScheduleNet,
        accountingAmount: bs.vat_liability !== null && bs.vat_liability !== undefined ? round2_(bs.vat_liability) : null,
        variance: null,
        isReconciled: Boolean(vatActualRec?.is_reconciled),
        actualVat: vatActualRec
          ? round2_(isAccrualVat ? vatActualRec.accrual_vat_actual : vatActualRec.cash_vat_actual)
          : null,
      };
    } else {
      cells.closing_bank_balance = { status: "missing_bs", pulseAmount: pulseBankTotal, accountingAmount: null, variance: null };
      cells.dividends_and_drawings = { status: "missing_bs", pulseAmount: pulseDividends, accountingAmount: null, variance: null };
      cells.trade_debtors_ar = { status: "missing_bs", pulseAmount: pulseArEstimated, accountingAmount: null, variance: null };
      cells.vat_position = { status: "missing_bs", pulseAmount: vatScheduleNet, accountingAmount: null, variance: null };
    }

    const cfNonOpInc = !isYear0 && (cfRows[24] || cfRows[25])
      ? round2_(toNum_(cfRows[24]?.[calIdx]) + toNum_(cfRows[25]?.[calIdx]))
      : round2_(outgNonOpIncomeByYm[ym] || 0);
    const cfNonOpExp = !isYear0 && (cfRows[26] || cfRows[27])
      ? round2_(-(toNum_(cfRows[26]?.[calIdx]) + toNum_(cfRows[27]?.[calIdx])))
      : round2_(outgNonOpExpenseByYm[ym] || 0);

    // 5. Handled differently by design (informational footer)
    const handledDifferently = {
      corpTax: {
        pulseEstimate: pulseCorpTax,
        accountingPl: acctPlCorpTax,
        bsLiability: bs?.corp_tax_liability !== null && bs?.corp_tax_liability !== undefined ? round2_(bs.corp_tax_liability) : null,
      },
      depreciation: {
        pulseAmount: pulseDepreciation,
        accountingPl: acctPlDepreciation,
      },
      nonOperatingIncome: {
        pulseCashflow: cfNonOpInc,
        accountingPl: acctPlNonOpIncome,
      },
      nonOperatingExpenses: {
        pulseCashflow: cfNonOpExp,
        accountingPl: acctPlNonOpExpenses,
        reclassifiedFromStaff: staffReclassAmt,
      },
      nonOperatingNet: {
        pulseAmount: round2_(cfNonOpInc - cfNonOpExp),
        accountingPl: acctPlNonOpNet,
      },
      dlaMovement: {
        periodMovement: bs ? round2_(bs.dla_period_movement) : null,
        closingBalance: bs && bs.dla_balance !== null && bs.dla_balance !== undefined ? round2_(bs.dla_balance) : null,
      },
    };

    const nonInvoicePlRevDiff = round2_(acctPlRevenue - acctInvsSubTotal);
    const pulseVsAcctInvoicesDiff = round2_(pulseInvoicedNet - acctInvsSubTotal);
    const plIncomeAccounts = Object.values(pl?.incomeAccountsMap || {}).sort(
      (a, b) => Math.abs(b.amount) - Math.abs(a.amount)
    );

    drilldownsByYm[ym] = {
      ym,
      label,
      hasPl,
      hasBs: Boolean(bs),
      revPhasingJobs,
      invoicedRevenueDetail: {
        pulseInvoicedNet,
        accountingInvoicesNet: acctInvsSubTotal,
        pulseVsAcctInvoicesDiff,
        accountingPlRevenue: acctPlRevenue,
        nonInvoicePlRevenue: nonInvoicePlRevDiff,
        plIncomeAccounts,
        pulseInvoiceCount: monthPulseInvs.length,
        accountingInvoiceCount: acctInvsMonth.length,
        pulseInvoices: monthPulseInvs.slice(0, 50).map((i) => ({
          invoiceRef: i.invoice_ref,
          customerName: i.customerName,
          jobName: i.jobName,
          sendDate: i.send_date,
          amount: i.netAmount,
        })),
      },
      overheadCategoryRows,
      reclassifiedCosOverheads: pl?.reclassifiedCosOverheads || [],
      reconAdjustments: plAdjByYm[ym]?.items || [],
      reconAdjustmentsSummary: {
        total: reconAdjTotal,
        cosTotal: cosAdjTotal,
        overheadsTotal: ohAdjTotal,
        pulseScheduledDepreciation: pulseDepreciation,
      },
      staffDetail: {
        pulseTotalStaffRaw,
        pulsePayrollStaff,
        pulseContractorsOutgoings: outgContractors,
        pulseJobDirectCostsInStaff: pulseJobDirectInStaff,
        pulseContractorsTotal,
        pulseDivsInPl,
        pulseMakingUpCos,
        accountingPayrollStaffRaw: acctPayrollStaffRaw,
        accountingPayrollStaff: acctPayrollStaff,
        accountingContractors: acctStaffContractors,
        accountingTotalStaff: acctPlStaffTotal,
        accountingStaffAccounts: Object.values(pl?.staffAccountsMap || {}),
        staffNonOpReclassification: staffNonOpReclass
          ? {
              amount: staffReclassAmt,
              label: staffNonOpReclass.reason_tag || "Director lump-sum pension (non-operating)",
              note: staffNonOpReclass.note_text || "",
              savedBy: staffNonOpReclass.signed_off_by || "",
              savedAt: staffNonOpReclass.signed_off_at || "",
            }
          : null,
      },
      pulseStructuralDetail: {
        dividendsInLieuOfSalary: pulseDivsInPl,
        scheduledDepreciation: pulseDepreciation,
        makingUpCos: pulseMakingUpCos,
        totalStructuralDeductions: pulseStructuralDeductions,
      },
      unmappedAccounts: pl?.unmappedAccounts || [],
      bankAccountsComparison: {
        pulseTotal: pulseBankTotal,
        pulseAccounts: Array.isArray(pulseBankRec?.accounts) ? pulseBankRec.accounts : [],
        accountingTotal: bs ? round2_(bs.bank_total) : null,
        accountingAccounts: Array.isArray(bs?.bank_accounts_json) ? bs.bank_accounts_json : [],
      },
      dividendsComparison: {
        pulseDividends,
        accountingDividendsMovement: bs ? round2_(bs.dividends_period_movement) : null,
        accountingDlaMovement: bs ? round2_(bs.dla_period_movement) : null,
        accountingCombinedDrawings: bs
          ? round2_(toNum_(bs.dividends_period_movement) + toNum_(bs.dla_period_movement))
          : null,
        combinedVariance: bs
          ? round2_(pulseDividends - (toNum_(bs.dividends_period_movement) + toNum_(bs.dla_period_movement)))
          : null,
        accountingDlaBalance: bs?.dla_balance !== null && bs?.dla_balance !== undefined ? round2_(bs.dla_balance) : null,
        equityAccounts: Array.isArray(bs?.equity_accounts_json) ? bs.equity_accounts_json : [],
        likelyDlaCoded:
          Boolean(bs) &&
          Math.abs(pulseDividends - round2_(bs.dividends_period_movement)) > CROSS_CHECK_TOLERANCE &&
          Math.abs(pulseDividends - round2_(toNum_(bs.dividends_period_movement) + toNum_(bs.dla_period_movement))) <= CROSS_CHECK_TOLERANCE,
      },
    };

    monthsOut.push({
      ym,
      label,
      isYear0,
      hasPl,
      hasBs: Boolean(bs),
      cells,
      handledDifferently,
    });
  }

  // 6. Completed-Job Lifetime Check (recognised revenue vs invoiced fee on elapsed confirmed jobs)
  const latestClosedYm = closedMonthEntries.length > 0 ? closedMonthEntries[closedMonthEntries.length - 1].ym : "";
  const latestClosedEndIso = latestClosedYm ? lastDayOfYm_(latestClosedYm) : "";
  const fy1StartYm = calMonths[0]?.ym || "";
  const recognitionHorizonStartIso = fy1StartYm && /^\d{4}-\d{2}$/.test(fy1StartYm) ? `${fy1StartYm}-01` : "";
  const completedJobIssues = [];
  let completedJobsCheckedCount = 0;
  let excludedPreHorizonCount = 0;
  let awaitingInvoiceCount = 0;

  if (latestClosedEndIso && recognitions.length > 0) {
    for (const job of confirmedJobs || []) {
      if (job.no_end_date) continue;
      const endIso = parseToIsoDate_(job.end_date);
      if (!endIso || endIso > latestClosedEndIso) continue;

      const startIso = parseToIsoDate_(job.start_date);
      const jobInvs = pulseInvsByJob[job.id] || [];
      if (recognitionHorizonStartIso) {
        if (endIso < recognitionHorizonStartIso || (startIso && startIso < recognitionHorizonStartIso)) {
          excludedPreHorizonCount++;
          continue;
        }
        if (!startIso && !pulseLifetimeRecByJob[job.id]) {
          const realDates = jobInvs
            .filter((inv) => {
              const ref = String(inv.invoice_ref || "").trim();
              const st = String(inv.status || "").trim().toLowerCase();
              return !(Boolean(inv.is_placeholder) || isPlaceholderInvoice(ref) || st.includes("draft") || st.includes("unsent"));
            })
            .map((inv) => parseToIsoDate_(inv.send_date))
            .filter(Boolean);
          if (realDates.length > 0 && realDates.every((d) => d < recognitionHorizonStartIso)) {
            excludedPreHorizonCount++;
            continue;
          }
        }
      }

      completedJobsCheckedCount++;

      const lifetimeRec = round2_(pulseLifetimeRecByJob[job.id]?.rev || 0);
      let realFeeInvoiced = 0;
      let placeholderFutureFee = 0;
      for (const inv of jobInvs) {
        const ref = String(inv.invoice_ref || "").trim();
        const st = String(inv.status || "").trim().toLowerCase();
        const netFee = round2_(toNum_(inv.amount) - toNum_(inv.of_which_recharged));
        const isPh = Boolean(inv.is_placeholder) || isPlaceholderInvoice(ref) || st.includes("draft") || st.includes("unsent");
        if (isPh) placeholderFutureFee = round2_(placeholderFutureFee + netFee);
        else realFeeInvoiced = round2_(realFeeInvoiced + netFee);
      }

      const diff = round2_(lifetimeRec - realFeeInvoiced);
      if (Math.abs(diff) > CROSS_CHECK_TOLERANCE) {
        const itemKey = `job:${job.id}`;
        const signoff = getSignoff("LIFETIME", "job_lifetime", itemKey);
        const isCoveredByPlaceholder =
          placeholderFutureFee > 0 && Math.abs(diff - placeholderFutureFee) <= CROSS_CHECK_TOLERANCE;
        const cls = classifyCrossCheckCell({
          pulseAmount: lifetimeRec,
          accountingAmount: realFeeInvoiced,
          isTimingExpected: isCoveredByPlaceholder,
          signoff,
        });
        const finalStatus =
          isCoveredByPlaceholder && cls.status === "explained_timing" ? "awaiting_invoice" : cls.status;
        if (finalStatus === "awaiting_invoice") awaitingInvoiceCount++;
        completedJobIssues.push({
          jobId: job.id,
          itemKey,
          customerName: job.customer_name,
          jobName: job.job_name,
          projectCode: job.project_code,
          endDate: endIso,
          lifetimeRecognised: lifetimeRec,
          lifetimeInvoicedFee: realFeeInvoiced,
          placeholderFutureFee,
          variance: diff,
          status: finalStatus,
          signoff: cls.signoff,
          driftFromSignoff: cls.driftFromSignoff,
        });
      }
    }
  }
  completedJobIssues.sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance));

  // 7. Closed FY / Period Totals & Health Summary (scoped strictly to covered months)
  const totals = {
    operatingProfitResidual: 0,
    invoicedVsAcctRevenue: 0,
    staffCosts: 0,
    subcontractorsPhasing: 0,
    directCostsBilled: 0,
    overheadsExpenses: 0,
    pulseOpProfit: 0,
    expectedPulseOpProfit: 0,
    pulseInvoicedNet: 0,
    acctPlRevenue: 0,
    pulseDividends: 0,
    acctDividends: 0,
    acctDlaMovement: 0,
    acctCombinedDrawings: 0,
  };
  let alignedCount = 0;
  let signedOffCount = 0;
  let driftedSignoffCount = 0;
  let unexplainedCount = 0;
  let worstAbsVariance = 0;

  const auditCellKeys = [
    "operating_profit_residual",
    "invoiced_vs_acct_revenue",
    "staff_costs",
    "overheads_expenses",
    "closing_bank_balance",
    "dividends_and_drawings",
    "trade_debtors_ar",
  ];

  for (const m of monthsOut) {
    if (m.hasPl) {
      totals.pulseOpProfit = round2_(totals.pulseOpProfit + toNum_(m.cells.actual_pulse_op_profit?.pulseAmount));
      totals.expectedPulseOpProfit = round2_(totals.expectedPulseOpProfit + toNum_(m.cells.expected_pulse_op_profit?.pulseAmount));
      totals.operatingProfitResidual = round2_(totals.expectedPulseOpProfit - totals.pulseOpProfit);
      totals.pulseInvoicedNet = round2_(totals.pulseInvoicedNet + toNum_(m.cells.invoiced_vs_acct_revenue?.pulseAmount));
      totals.acctPlRevenue = round2_(totals.acctPlRevenue + toNum_(m.cells.invoiced_vs_acct_revenue?.accountingAmount));
      totals.invoicedVsAcctRevenue = round2_(totals.pulseInvoicedNet - totals.acctPlRevenue);
      totals.staffCosts = round2_(totals.staffCosts + toNum_(m.cells.staff_costs?.variance));
      totals.subcontractorsPhasing = round2_(totals.subcontractorsPhasing + toNum_(m.cells.subcontractors_phasing?.variance));
      totals.directCostsBilled = round2_(totals.directCostsBilled + toNum_(m.cells.direct_costs_billed?.variance));
      totals.overheadsExpenses = round2_(totals.overheadsExpenses + toNum_(m.cells.overheads_expenses?.variance));
    }
    if (m.hasBs) {
      totals.pulseDividends = round2_(totals.pulseDividends + toNum_(m.cells.dividends_and_drawings?.pulseAmount));
      totals.acctDividends = round2_(totals.acctDividends + toNum_(m.cells.dividends_and_drawings?.accountingAmount));
      totals.acctDlaMovement = round2_(totals.acctDlaMovement + toNum_(m.cells.dividends_and_drawings?.accountingDlaMovement));
      totals.acctCombinedDrawings = round2_(totals.acctDividends + totals.acctDlaMovement);
    }

    for (const k of auditCellKeys) {
      const c = m.cells[k];
      if (!c) continue;
      if (c.status === "aligned") alignedCount++;
      else if (c.status === "signed_off") signedOffCount++;
      else if (c.status === "drifted_since_signoff") {
        driftedSignoffCount++;
        worstAbsVariance = Math.max(worstAbsVariance, Math.abs(c.variance || 0));
      } else if (c.status === "unexplained_variance") {
        unexplainedCount++;
        worstAbsVariance = Math.max(worstAbsVariance, Math.abs(c.variance || 0));
      }
    }
    if ((m.cells.unmapped_accounts?.count || 0) > 0) {
      unexplainedCount++;
    }
  }

  let jobIssueUnexplainedOrDrifted = 0;
  for (const ji of completedJobIssues) {
    if (ji.status === "signed_off") signedOffCount++;
    else if (ji.status === "drifted_since_signoff") {
      driftedSignoffCount++;
      jobIssueUnexplainedOrDrifted++;
    } else if (ji.status === "unexplained_variance") {
      unexplainedCount++;
      jobIssueUnexplainedOrDrifted++;
    }
  }

  // 8. FY Calendar Boundaries & Comparison Period Summaries (Current FY, Last 12m, All closed)
  const fyStartMonth = fy1StartYm && /^\d{4}-\d{2}$/.test(fy1StartYm) ? Number(fy1StartYm.slice(5, 7)) : 4;
  let currentFyStartYm = "";
  let priorFyStartYm = "";
  let priorFyEndYm = "";
  let last12StartYm = "";
  if (latestClosedYm && /^\d{4}-\d{2}$/.test(latestClosedYm)) {
    const [ly, lm] = latestClosedYm.split("-").map(Number);
    const fyStartYr = lm >= fyStartMonth ? ly : ly - 1;
    currentFyStartYm = `${fyStartYr}-${String(fyStartMonth).padStart(2, "0")}`;
    priorFyStartYm = `${fyStartYr - 1}-${String(fyStartMonth).padStart(2, "0")}`;
    const priorEndDt = new Date(Date.UTC(fyStartYr, fyStartMonth - 2, 1));
    priorFyEndYm = `${priorEndDt.getUTCFullYear()}-${String(priorEndDt.getUTCMonth() + 1).padStart(2, "0")}`;
    const last12Dt = new Date(Date.UTC(ly, lm - 12, 1));
    last12StartYm = `${last12Dt.getUTCFullYear()}-${String(last12Dt.getUTCMonth() + 1).padStart(2, "0")}`;
  }
  const fyCalendarMeta = {
    fyStartMonth,
    currentFyStartYm,
    priorFyStartYm,
    priorFyEndYm,
    last12StartYm,
    latestClosedYm,
  };

  const buildPeriodSummary = (subset, cumSignoffKey = "") => {
    const list = Array.isArray(subset) ? subset : [];
    const plList = list.filter((m) => m.hasPl);
    const bsList = list.filter((m) => m.hasBs);
    const pDiv = round2_(bsList.reduce((s, m) => s + toNum_(m.cells.dividends_and_drawings?.pulseAmount), 0));
    const aDiv = round2_(bsList.reduce((s, m) => s + toNum_(m.cells.dividends_and_drawings?.accountingAmount), 0));
    const aDla = round2_(bsList.reduce((s, m) => s + toNum_(m.cells.dividends_and_drawings?.accountingDlaMovement), 0));
    const aComb = round2_(aDiv + aDla);
    const divVar = round2_(pDiv - aDiv);
    const combVar = round2_(pDiv - aComb);
    const divAligned = bsList.length === 0 || Math.abs(divVar) <= CROSS_CHECK_TOLERANCE || Math.abs(combVar) <= CROSS_CHECK_TOLERANCE;
    const cumSignoff = cumSignoffKey ? getSignoff(cumSignoffKey, "balance_sheet", "dividends_and_drawings") : null;
    let divStatus = bsList.length === 0 ? "missing_bs" : (divAligned ? "aligned" : "unexplained_variance");
    if (!divAligned && cumSignoff) {
      const targetVar = Math.abs(combVar) < Math.abs(divVar) ? combVar : divVar;
      const priorVar = toNum_(cumSignoff.signed_off_variance);
      divStatus = Math.abs(targetVar - priorVar) <= CROSS_CHECK_TOLERANCE ? "signed_off" : "drifted_since_signoff";
    }
    return {
      monthsCount: list.length,
      plCount: plList.length,
      bsCount: bsList.length,
      startYm: list[0]?.ym || "",
      endYm: list[list.length - 1]?.ym || "",
      dividends: {
        pulseDividends: pDiv,
        acctDividends: aDiv,
        acctDlaMovement: aDla,
        acctCombinedDrawings: aComb,
        variance: divVar,
        combinedVariance: combVar,
        matchedViaDla: bsList.length > 0 && Math.abs(divVar) > CROSS_CHECK_TOLERANCE && Math.abs(combVar) <= CROSS_CHECK_TOLERANCE,
        status: divStatus,
        signoff: cumSignoff,
      },
    };
  };

  const periodSummaries = {
    currentFy: buildPeriodSummary(currentFyStartYm ? monthsOut.filter((m) => m.ym >= currentFyStartYm && m.ym <= latestClosedYm) : []),
    last12m: buildPeriodSummary(
      last12StartYm ? monthsOut.filter((m) => m.ym >= last12StartYm && m.ym <= latestClosedYm) : [],
      "CUMULATIVE_12M"
    ),
    allClosed: buildPeriodSummary(monthsOut),
  };

  const hasSupportedTool = /^(xero|quickbooks|qb|qbo)$/i.test(accountingTool);

  let overallStatus = "aligned";
  if (!hasSupportedTool) overallStatus = "no_accounting_tool";
  else if (monthsOut.length === 0 || monthsOut.every((m) => !m.hasPl)) overallStatus = "missing_data";
  else if (unexplainedCount > 0 || driftedSignoffCount > 0) overallStatus = "needs_attention";
  else if (signedOffCount > 0) overallStatus = "signed_off";

  return {
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    accountingTool,
    currencySymbol: safeTki?.currency_symbol || "£",
    tolerance: CROSS_CHECK_TOLERANCE,
    includeYear0,
    latestClosedYm,
    fyCalendarMeta,
    periodSummaries,
    plLastSyncedAt,
    bsLastPulledAt,
    months: monthsOut,
    drilldownsByYm,
    completedJobAudit: {
      checkedCount: completedJobsCheckedCount,
      excludedPreHorizonCount,
      awaitingInvoiceCount,
      issueCount: jobIssueUnexplainedOrDrifted,
      issues: completedJobIssues,
    },
    totals,
    summary: {
      closedMonthsCount: monthsOut.length,
      plCoverageCount: monthsOut.filter((m) => m.hasPl).length,
      bsCoverageCount: monthsOut.filter((m) => m.hasBs).length,
      alignedCount,
      signedOffCount,
      driftedSignoffCount,
      unexplainedCount,
      worstAbsVariance: round2_(worstAbsVariance),
      status: overallStatus,
    },
  };
}

/**
 * Evaluates cross-check summaries across all active clients (for Admin Fleet Overview).
 */
export async function evaluateFleetCrossCheckSummary({ onlyActive = true, supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const { data: clients, error } = await sb
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targets = onlyActive ? (clients || []).filter(isActiveClientRow) : clients || [];

  const rows = await mapWithConcurrency(targets, 4, async (cl) => {
    try {
      const res = await evaluateClientAccountingCrossCheck(
        { clientId: cl.id, clientName: cl.client_name },
        { includeYear0: false, supabase: sb }
      );
      return {
        clientId: res.clientId,
        clientName: res.clientName,
        accountingTool: res.accountingTool,
        currencySymbol: res.currencySymbol,
        latestClosedYm: res.latestClosedYm,
        plLastSyncedAt: res.plLastSyncedAt,
        bsLastPulledAt: res.bsLastPulledAt,
        closedMonthsCount: res.summary.closedMonthsCount,
        plCoverageCount: res.summary.plCoverageCount,
        bsCoverageCount: res.summary.bsCoverageCount,
        alignedCount: res.summary.alignedCount,
        signedOffCount: res.summary.signedOffCount,
        driftedSignoffCount: res.summary.driftedSignoffCount,
        unexplainedCount: res.summary.unexplainedCount,
        completedJobIssues: res.completedJobAudit.issueCount,
        worstAbsVariance: res.summary.worstAbsVariance,
        status: res.summary.status,
        error: null,
      };
    } catch (err) {
      return {
        clientId: cl.id,
        clientName: cl.client_name,
        accountingTool: "",
        currencySymbol: "£",
        latestClosedYm: "",
        plLastSyncedAt: "",
        bsLastPulledAt: "",
        closedMonthsCount: 0,
        plCoverageCount: 0,
        bsCoverageCount: 0,
        alignedCount: 0,
        signedOffCount: 0,
        driftedSignoffCount: 0,
        unexplainedCount: 0,
        completedJobIssues: 0,
        worstAbsVariance: 0,
        status: "error",
        error: err?.message || String(err),
      };
    }
  });

  const summary = {
    totalClients: rows.length,
    alignedClients: rows.filter((r) => r.status === "aligned").length,
    signedOffClients: rows.filter((r) => r.status === "signed_off").length,
    needsAttentionClients: rows.filter((r) => r.status === "needs_attention").length,
    missingDataClients: rows.filter((r) => r.status === "missing_data" || r.status === "no_accounting_tool").length,
  };

  return { summary, clients: rows };
}
