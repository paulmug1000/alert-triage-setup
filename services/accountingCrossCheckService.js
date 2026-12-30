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

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { extractFreeAgentIdFromUrl, fetchFreeAgentCategories, fetchFreeAgentPaginated_ } from "./freeagentService.js";
import { fetchSageLedgerAccounts, fetchSagePaginated_ } from "./sageService.js";
import { isQuickBooksAccountingTool, isSupportedAccountingTool, toCanonicalForeignPerHomeRateFromSage } from "../utils/accountingProviderRegistry.js";
import { checkPhase12Stage2SchemaStatus, extractCreditNoteMetaFromInvoiceRow, readEntityMetaField } from "./phase12SchemaStatus.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import {
  checkCrossCheckSchemaStatus,
  isMissingCrossCheckSchemaError,
  loadClientBalanceSheetSnapshots,
  pullNativeBalanceSheetSnapshots,
} from "./accountingBalanceSheetPullService.js";
import {
  pullNativeProfitAndLoss,
  pullHistoricalMonthsProfitAndLossArchive,
} from "./nativeAccountingPullService.js";
import {
  isInvalidPlExpenseLabel,
  normalizePlCategoryKey,
  CASHFLOW_ONLY_RECON_CATEGORIES,
} from "./utils/plCategoryHelpers.js";
import { isActiveClientRow, isPlaceholderInvoice, mapWithConcurrency } from "../utils/helpers.js";
import { colIdxForMonth36, evalSafeArithmeticFormula_ } from "./calcEngine/outgoingsCalc.js";
import { computeSalariesRollups } from "./calcEngine/salariesCalc.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { resolveBrokerTokenInProcess } from "./brokerTokenService.js";
import { assertValidQBRealmId } from "./nativeConnectorUtils.js";
import { loadClientYeJournalTreatments } from "./yeJournalTreatmentsService.js";
import { loadIgnoredAccountingItemsForClient } from "./ignoredAccountingItemsService.js";
import { buildIgnoredItemsLookup, findIgnoredAccountingItemMatch } from "../utils/ignoredAccountingItemsHelpers.js";
import { parseFyStartMonth1 } from "../utils/depreciationTreatmentHelpers.js";
import { computeEffectiveYeJournalDeltasByYm } from "../utils/yeJournalHelpers.js";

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
  const { data: cfgRow, error: cfgErr } = await sb
    .from("system_config")
    .select("value")
    .eq("key", cfgKey)
    .maybeSingle();
  if (cfgErr) {
    throw new Error(`cross-check signoffs fallback query failed: ${cfgErr.message}`);
  }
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
  const { error: cfgErr } = await sb
    .from("system_config")
    .upsert({ key: cfgKey, value: JSON.stringify(filtered), updated_at: nowIso }, { onConflict: "key" });
  if (cfgErr) {
    throw new Error(`system_config cross-check signoff upsert failed: ${cfgErr.message}`);
  }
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
    const { error: cfgErr } = await sb
      .from("system_config")
      .upsert(
        { key: cfgKey, value: JSON.stringify(filtered), updated_at: new Date().toISOString() },
        { onConflict: "key" }
      );
    if (cfgErr) {
      throw new Error(`system_config cross-check signoff clear failed: ${cfgErr.message}`);
    }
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
  const addEntry = (val) => {
    const str = String(val || "").trim();
    if (!str) return;
    exact.add(str.toLowerCase());
    const nkPlain = normalizePlCategoryKey(str, { fromCoa: false });
    if (nkPlain) norm.add(nkPlain);
    const nkCoa = normalizePlCategoryKey(str, { fromCoa: true });
    if (nkCoa) norm.add(nkCoa);
  };
  for (const item of Array.isArray(arr) ? arr : []) {
    const s = String(item || "").trim();
    if (!s) continue;
    addEntry(s);
    const dupParts = s.split(/\s+[-–]\s+/);
    if (dupParts.length === 2 && dupParts[0].trim().toLowerCase() === dupParts[1].trim().toLowerCase()) {
      addEntry(dupParts[0]);
    }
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

export function convertInvoiceAmountToHome_(rawAmt, ai, isQbTool = false) {
  const rateRaw = parseFloat(ai?.currency_rate);
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
  const amt = toNum_(rawAmt);
  return round2_(isQbTool ? amt * rate : amt / rate);
}

// ============================================================================
// INVOICE SYNC & PAYROLL COMPONENT COMPARISON HELPERS
// ============================================================================

export function parseCreditNoteMeta_(ai) {
  const typeUpper = String(ai?.invoice_type || "").trim().toUpperCase();
  const isCreditNoteType = typeUpper === "ACCRECCREDIT" || typeUpper === "CREDITMEMO";
  const meta = extractCreditNoteMetaFromInvoiceRow(ai);
  const isCreditNote = Boolean(isCreditNoteType || meta?.isCreditNote || toNum_(ai?.sub_total) < -0.004);
  const allocatedInvoiceNumbers = Array.isArray(meta?.allocatedInvoiceNumbers)
    ? meta.allocatedInvoiceNumbers.map((x) => String(x || "").trim()).filter(Boolean)
    : [];
  return { isCreditNote, allocatedInvoiceNumbers };
}

export function signedAcctInvAmount_(rawVal, ai) {
  const n = toNum_(rawVal);
  const typeUpper = String(ai?.invoice_type || "").trim().toUpperCase();
  if (typeUpper === "ACCRECCREDIT" || typeUpper === "CREDITMEMO") {
    return n > 0 ? -n : n;
  }
  return n;
}

export function normalizeInvRefKeys_(rawRef) {
  const exact = String(rawRef || "").trim().toLowerCase();
  const stripped = exact
    .replace(/^(inv|cn|cr|partner-com)[-_:\s]*/i, "")
    .replace(/[^a-z0-9]/g, "");
  const right4 = stripped.length >= 4 ? stripped.slice(-4) : "";
  return { exact, stripped, right4 };
}

function normalizeContactTokens_(name) {
  const raw = String(name || "")
    .toLowerCase()
    .replace(/\b(ltd|limited|inc|llc|pty|co|plc|gmbh|srl|uk|dba)\b/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .trim();
  const tokens = raw.split(/\s+/).filter((t) => t.length >= 3);
  return { raw, tokens };
}

export function contactNamesOverlap_(nameA, nameB) {
  const a = normalizeContactTokens_(nameA);
  const b = normalizeContactTokens_(nameB);
  if (!a.raw || !b.raw) return false;
  if (a.raw === b.raw) return true;
  if (a.raw.length >= 4 && (b.raw.includes(a.raw) || a.raw.includes(b.raw))) return true;
  return a.tokens.some((tok) => b.tokens.includes(tok));
}

export function buildMonthInvoiceComparison_(
  monthPulseInvs = [],
  acctInvsMonth = [],
  isQbTool = false,
  { ignoredInvLookup = null, invFormatRule = "" } = {}
) {
  const pulseGroupMap = createSafeMap_();
  const pulseGroups = [];
  let unkeyedCounter = 0;

  for (const inv of monthPulseInvs || []) {
    const rawRef = String(inv.invoice_ref || "").trim();
    const rk = normalizeInvRefKeys_(rawRef);
    const groupKey = rk.exact ? `ref:${rk.exact}` : `idx:${unkeyedCounter++}`;
    if (!PROTOTYPE_KEYS.has(groupKey) && rk.exact && pulseGroupMap[groupKey]) {
      const g = pulseGroupMap[groupKey];
      g.amount = round2_(g.amount + toNum_(inv.netAmount));
      g.sliceCount += 1;
      if (!g.accountingInvoiceId && inv.accounting_invoice_id) g.accountingInvoiceId = inv.accounting_invoice_id;
      if (inv.jobName && !g.jobNames.includes(inv.jobName)) g.jobNames.push(inv.jobName);
    } else {
      const grp = {
        groupKey,
        invoiceRef: rawRef,
        customerName: String(inv.customerName || "").trim(),
        jobName: String(inv.jobName || "").trim(),
        jobNames: inv.jobName ? [String(inv.jobName).trim()] : [],
        sendDate: String(inv.send_date || "").trim(),
        amount: round2_(toNum_(inv.netAmount)),
        accountingInvoiceId: inv.accounting_invoice_id || null,
        sliceCount: 1,
        refKeys: rk,
      };
      if (!PROTOTYPE_KEYS.has(groupKey) && rk.exact) pulseGroupMap[groupKey] = grp;
      pulseGroups.push(grp);
    }
  }

  const acctList = (acctInvsMonth || []).map((ai, idx) => {
    const rawSub = signedAcctInvAmount_(ai.sub_total, ai);
    const rawNum = String(ai.invoice_number || "").trim();
    const { isCreditNote, allocatedInvoiceNumbers } = parseCreditNoteMeta_(ai);
    return {
      idx,
      id: ai.id || null,
      externalId: String(ai.external_id || "").trim(),
      invoiceNumber: rawNum,
      contactName: String(ai.contact_name || "").trim(),
      issueDate: parseToIsoDate_(ai.issue_date) || String(ai.issue_date || ""),
      status: String(ai.status || "").trim(),
      invoiceType: String(ai.invoice_type || "").trim(),
      isCreditNote,
      allocatedInvoiceNumbers,
      currencyCode: String(ai.currency_code || "").trim(),
      amountOriginal: round2_(rawSub),
      amountHome: round2_(convertInvoiceAmountToHome_(rawSub, ai, isQbTool)),
      refKeys: normalizeInvRefKeys_(rawNum),
    };
  });

  const matchedPulseIdx = new Set();
  const matchedAcctIdx = new Set();
  const amountMismatches = [];

  const recordMatch = (pIdx, aIdx) => {
    matchedPulseIdx.add(pIdx);
    matchedAcctIdx.add(aIdx);
    const p = pulseGroups[pIdx];
    const a = acctList[aIdx];
    const diff = round2_(p.amount - a.amountHome);
    if (Math.abs(diff) > 0.05) {
      amountMismatches.push({
        invoiceNumber: a.invoiceNumber || p.invoiceRef,
        pulseRef: p.invoiceRef,
        contactName: a.contactName || p.customerName,
        jobName: p.jobNames.join(" / "),
        sendDate: p.sendDate || a.issueDate,
        pulseAmount: p.amount,
        accountingAmount: a.amountHome,
        variance: diff,
      });
    }
  };

  // Pass 1: Direct accounting_invoice_id
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    const p = pulseGroups[pIdx];
    if (!p.accountingInvoiceId) continue;
    const aIdx = acctList.findIndex((a, idx) => !matchedAcctIdx.has(idx) && a.id && a.id === p.accountingInvoiceId);
    if (aIdx !== -1) recordMatch(pIdx, aIdx);
  }

  // Pass 2: Exact or stripped ref match
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    if (matchedPulseIdx.has(pIdx)) continue;
    const p = pulseGroups[pIdx];
    if (!p.refKeys.exact && !p.refKeys.stripped) continue;
    const candidates = [];
    for (let aIdx = 0; aIdx < acctList.length; aIdx++) {
      if (matchedAcctIdx.has(aIdx)) continue;
      const a = acctList[aIdx];
      if ((p.amount < -0.005) !== (a.isCreditNote || a.amountHome < -0.005)) continue;
      const exactMatch = p.refKeys.exact && a.refKeys.exact && p.refKeys.exact === a.refKeys.exact;
      const strippedMatch = p.refKeys.stripped && a.refKeys.stripped && p.refKeys.stripped === a.refKeys.stripped;
      if (exactMatch || strippedMatch) candidates.push(aIdx);
    }
    if (candidates.length > 0) {
      candidates.sort((i, j) => Math.abs(p.amount - acctList[i].amountHome) - Math.abs(p.amount - acctList[j].amountHome));
      recordMatch(pIdx, candidates[0]);
    }
  }

  // Pass 3: Right4 ref match
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    if (matchedPulseIdx.has(pIdx)) continue;
    const p = pulseGroups[pIdx];
    if (!p.refKeys.right4) continue;
    const candidates = [];
    for (let aIdx = 0; aIdx < acctList.length; aIdx++) {
      if (matchedAcctIdx.has(aIdx)) continue;
      const a = acctList[aIdx];
      if ((p.amount < -0.005) !== (a.isCreditNote || a.amountHome < -0.005)) continue;
      if (!a.refKeys.right4 || a.refKeys.right4 !== p.refKeys.right4) continue;
      const amtOk = Math.abs(p.amount - a.amountHome) <= 1.0;
      const nameOk = contactNamesOverlap_(p.customerName, a.contactName);
      if (amtOk || nameOk) candidates.push({ aIdx, score: (amtOk ? 2 : 0) + (nameOk ? 1 : 0) });
    }
    if (candidates.length === 0) {
      const strictRight4 = [];
      for (let aIdx = 0; aIdx < acctList.length; aIdx++) {
        if (!matchedAcctIdx.has(aIdx) && acctList[aIdx].refKeys.right4 === p.refKeys.right4) strictRight4.push(aIdx);
      }
      if (strictRight4.length === 1) candidates.push({ aIdx: strictRight4[0], score: 0 });
    }
    if (candidates.length > 0) {
      candidates.sort((c1, c2) => {
        if (c2.score !== c1.score) return c2.score - c1.score;
        return Math.abs(p.amount - acctList[c1.aIdx].amountHome) - Math.abs(p.amount - acctList[c2.aIdx].amountHome);
      });
      recordMatch(pIdx, candidates[0].aIdx);
    }
  }

  // Pass 4: Exact amount + overlapping contact/customer name (handles custom refs like Shop-46296)
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    if (matchedPulseIdx.has(pIdx)) continue;
    const p = pulseGroups[pIdx];
    const candidates = [];
    for (let aIdx = 0; aIdx < acctList.length; aIdx++) {
      if (matchedAcctIdx.has(aIdx)) continue;
      const a = acctList[aIdx];
      if (Math.abs(p.amount - a.amountHome) <= 0.05 && contactNamesOverlap_(p.customerName, a.contactName)) {
        candidates.push(aIdx);
      }
    }
    if (candidates.length > 0) recordMatch(pIdx, candidates[0]);
  }

  const accountingOnlyInvoices = [];
  let ignoredAccountingOnlyCount = 0;
  let ignoredAccountingOnlyTotal = 0;
  for (let aIdx = 0; aIdx < acctList.length; aIdx++) {
    if (matchedAcctIdx.has(aIdx)) continue;
    const a = acctList[aIdx];
    const ignoredMatch = ignoredInvLookup
      ? findIgnoredAccountingItemMatch(ignoredInvLookup, a, invFormatRule)
      : null;
    if (ignoredMatch) {
      ignoredAccountingOnlyCount += 1;
      ignoredAccountingOnlyTotal = round2_(ignoredAccountingOnlyTotal + a.amountHome);
    }
    accountingOnlyInvoices.push({
      id: a.id,
      invoiceNumber: a.invoiceNumber || "(No number)",
      contactName: a.contactName,
      issueDate: a.issueDate,
      status: a.status,
      isCreditNote: a.isCreditNote,
      allocatedInvoiceNumbers: a.allocatedInvoiceNumbers,
      currencyCode: a.currencyCode,
      amountOriginal: a.amountOriginal,
      amountHome: a.amountHome,
      ...(ignoredMatch
        ? {
            isIgnoredInPulse: true,
            ignoreReason: ignoredMatch.ignoreReason || "",
            ignoredAt: ignoredMatch.ignoredAt || "",
            ignoredBy: ignoredMatch.ignoredByName || ignoredMatch.ignoredBy || "",
          }
        : {}),
    });
  }
  accountingOnlyInvoices.sort((a, b) => Math.abs(b.amountHome) - Math.abs(a.amountHome));

  const pulseOnlyInvoices = [];
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    if (matchedPulseIdx.has(pIdx)) continue;
    const p = pulseGroups[pIdx];
    pulseOnlyInvoices.push({
      invoiceRef: p.invoiceRef || "(No ref)",
      customerName: p.customerName,
      jobName: p.jobNames.join(" / "),
      sendDate: p.sendDate,
      amount: p.amount,
      isCreditNote: p.amount < -0.005,
      sliceCount: p.sliceCount,
    });
  }
  pulseOnlyInvoices.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  amountMismatches.sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance));

  return {
    matchedCount: matchedAcctIdx.size,
    accountingOnlyInvoices: accountingOnlyInvoices.slice(0, 50),
    pulseOnlyInvoices: pulseOnlyInvoices.slice(0, 50),
    amountMismatches: amountMismatches.slice(0, 50),
    ignoredAccountingOnlyCount,
    ignoredAccountingOnlyTotal,
  };
}

function classifyAccountingPayrollBucket_(accountName) {
  const s = String(accountName || "").trim();
  if (!s) return "otherPayroll";
  if (/\b(profit\s*share|bonus\s*accrual)\b/i.test(s)) {
    return "profitShareAccrual";
  }
  if (
    /^tax(?:es)?$/i.test(s) ||
    /\b(ni|nic|national\s+insurance|social\s+security|payroll\s+tax(?:es)?|employer'?s?\s+ni|employment\s+allowance|ni\s+allowance|employer\s+allowance)\b/i.test(s)
  ) {
    return "employerNi";
  }
  if (/\b(pensions?|superannuation|401k|retirement)\b/i.test(s)) {
    return "employerPension";
  }
  if (/\b(salar(?:y|ies)?|wages?|payroll|directors?|bonus(?:es)?|commissions?|holiday|statutory|ssp|smp|pay)\b/i.test(s)) {
    return "grossSalaries";
  }
  return "otherPayroll";
}

function buildPayrollComponentComparison_({
  salRollup = null,
  pulsePayrollStaff = 0,
  accountingStaffAccounts = [],
  staffReclassAmt = 0,
  staffReclassLabel = "",
  pulseProfitShareAccrual = 0,
  pulseProfitShareRelease = 0,
  profitSharePct = 0,
} = {}) {
  const acctBuckets = {
    grossSalaries: 0,
    employerNi: 0,
    employerPension: 0,
    profitShareAccrual: 0,
    otherPayroll: 0,
  };
  for (const sa of accountingStaffAccounts || []) {
    if (sa?.kind !== "payroll") continue;
    const b = classifyAccountingPayrollBucket_(sa.accountName);
    acctBuckets[b] = round2_(acctBuckets[b] + toNum_(sa.amount));
  }

  if (!salRollup) {
    return {
      hasPulseBreakdown: false,
      eaClaimed: 0,
      eaRemaining: 0,
      pulseErNiGross: 0,
      rows: [],
    };
  }

  const pulseGrossSalaries = round2_(salRollup.totals?.salary || 0);
  const pulseErNiGross = round2_(salRollup.totals?.er_nic || 0);
  const eaClaimed = round2_(salRollup.eaClaimed || 0);
  const eaClaimedIsActual = Boolean(salRollup.eaClaimedIsActual);
  const eaAvailable = round2_(salRollup.eaAvailable || 0);
  const eaRemaining = round2_(salRollup.eaRemaining || 0);
  const pulseErNiNet = round2_(
    salRollup.erNicPayable !== undefined ? salRollup.erNicPayable : pulseErNiGross - eaClaimed
  );
  const pulseErPension = round2_(salRollup.totals?.er_pension || 0);
  const psAccrual = round2_(pulseProfitShareAccrual);
  const psRelease = round2_(pulseProfitShareRelease);
  const pulseProfitShareNet = round2_(psAccrual - psRelease);
  const pulseComputed = round2_(pulseGrossSalaries + pulseErNiNet + pulseErPension);
  const pulseOther = round2_(toNum_(pulsePayrollStaff) - pulseComputed - pulseProfitShareNet);

  const suggestedEaAmount = Math.max(0, round2_(pulseErNiGross - acctBuckets.employerNi));
  const hasEaSuggestion =
    pulseErNiGross > 0.01 &&
    acctBuckets.employerNi >= -0.01 &&
    acctBuckets.employerNi <= pulseErNiGross + 1.0 &&
    Math.abs(pulseErNiNet - acctBuckets.employerNi) > 0.5 &&
    Math.abs(suggestedEaAmount - eaClaimed) > 0.5;
  const eaSuggestion = hasEaSuggestion
    ? {
        impliedEaAmount: suggestedEaAmount,
        currentPulseEaClaimed: eaClaimed,
        varianceDelta: round2_(pulseErNiNet - acctBuckets.employerNi),
        accountingEmployerNi: round2_(acctBuckets.employerNi),
        pulseErNiGross,
      }
    : null;

  const rows = [
    {
      key: "gross_salaries",
      label: "Gross salaries (employees & directors)",
      pulseAmount: pulseGrossSalaries,
      accountingAmount: round2_(acctBuckets.grossSalaries),
      variance: round2_(pulseGrossSalaries - acctBuckets.grossSalaries),
      note: "",
    },
    {
      key: "employer_ni",
      label: "Employer NI (net of Employment Allowance)",
      pulseAmount: pulseErNiNet,
      accountingAmount: round2_(acctBuckets.employerNi),
      variance: round2_(pulseErNiNet - acctBuckets.employerNi),
      note:
        eaClaimed > 0.005 || eaClaimedIsActual
          ? `Pulse gross NI ${pulseErNiGross.toFixed(2)} less ${eaClaimed.toFixed(2)} Employment Allowance (${eaClaimedIsActual ? "actual" : "modelled"}; ${eaRemaining.toFixed(2)} remaining)`
          : "",
    },
    {
      key: "employer_pension",
      label: "Employer pension",
      pulseAmount: pulseErPension,
      accountingAmount: round2_(acctBuckets.employerPension),
      variance: round2_(pulseErPension - acctBuckets.employerPension),
      note: "",
    },
  ];

  if (Math.abs(psAccrual) > 0.02 || Math.abs(psRelease) > 0.02 || Math.abs(acctBuckets.profitShareAccrual) > 0.02) {
    let psNote = "";
    if (Math.abs(psAccrual) > 0.02 && Math.abs(psRelease) > 0.02) {
      psNote = `Pulse accrual ${psAccrual.toFixed(2)} less ${psRelease.toFixed(2)} accrual release`;
    } else if (Math.abs(psRelease) > 0.02) {
      psNote = `Pulse accrual release −${psRelease.toFixed(2)}`;
    } else if (Math.abs(psAccrual) > 0.02 && toNum_(profitSharePct) > 0) {
      psNote = `Pulse ${Math.round(toNum_(profitSharePct) * 100)}% profit share accrual`;
    }
    rows.push({
      key: "profit_share_accrual",
      label: "Profit share / bonus accrual & release",
      pulseAmount: pulseProfitShareNet,
      accountingAmount: round2_(acctBuckets.profitShareAccrual),
      variance: round2_(pulseProfitShareNet - acctBuckets.profitShareAccrual),
      note: psNote,
    });
  }

  if (Math.abs(pulseOther) > 0.02 || Math.abs(acctBuckets.otherPayroll) > 0.02) {
    rows.push({
      key: "other_payroll",
      label: "Other payroll / overrides",
      pulseAmount: pulseOther,
      accountingAmount: round2_(acctBuckets.otherPayroll),
      variance: round2_(pulseOther - acctBuckets.otherPayroll),
      note: "",
    });
  }

  if (toNum_(staffReclassAmt) > 0) {
    const rAmt = round2_(staffReclassAmt);
    rows.push({
      key: "reclass_non_op",
      label: staffReclassLabel || "Reclassified to non-operating",
      pulseAmount: 0,
      accountingAmount: round2_(-rAmt),
      variance: rAmt,
      note: "Moved out of operating payroll",
    });
  }

  return {
    hasPulseBreakdown: true,
    eaClaimed,
    eaClaimedIsActual,
    eaAvailable,
    eaRemaining,
    pulseErNiGross,
    eaSuggestion,
    rows,
  };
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
  tki = /** @type {Record<string, any>} */ ({}),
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

      const isExplicitSubcontractorAccount_ = (accLabel) =>
        isContrDirectCostsMode &&
        /\b(sub[\s-]?contractors?|freelanc(?:er|e)s?)\b/i.test(String(accLabel || "")) &&
        !/\b(salar(?:y|ies)?|wages?|ni|nic|national\s+insurance|pensions?|directors?|payroll)\b/i.test(
          String(accLabel || "")
        );

      let bucket = null;
      let pulseMatch = null;
      if (matchesCategorySet_(label, revSet)) bucket = "revenue";
      else if (matchesCategorySet_(label, corpTaxSet)) bucket = "corpTax";
      else if (matchesCategorySet_(label, depSet) || /\bdepreciation\b/i.test(label)) bucket = "depreciation";
      else if (matchesCategorySet_(label, cosStaffSet) || matchesCategorySet_(label, nonCosStaffSet)) {
        if (matchesCategorySet_(label, contractorSet) || isExplicitSubcontractorAccount_(label)) {
          bucket = "staffContractors";
        } else {
          bucket = matchesCategorySet_(label, cosStaffSet) ? "cosStaff" : "nonCosStaff";
        }
      } else if (matchesCategorySet_(label, contractorSet)) {
        bucket = isContrDirectCostsMode ? "staffContractors" : "contractorsAndPassthrough";
      } else if (matchesCategorySet_(label, passthroughSet)) bucket = "contractorsAndPassthrough";
      else if (matchesCategorySet_(label, nonOpIncSet)) bucket = "nonOpIncome";
      else if (matchesCategorySet_(label, nonOpExpSet)) bucket = "nonOpExpenses";
      else if (matchesCategorySet_(label, ignoreSet)) bucket = "ignored";
      else if (secBucket === "income") bucket = "unmapped_income";
      else if (secBucket === "other_income") bucket = "nonOpIncome";
      else if (secBucket === "tax") bucket = "corpTax";
      else {
        pulseMatch = matchPulseExpenseDelivery_(label, pulseExpenseDeliveryMap);
        if (pulseMatch) {
          bucket = "pulse_delivery_split";
        } else if (secBucket === "other_expense") {
          bucket = "nonOpExpenses";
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
  { includeYear0 = false, forceIncludeYm = "", nowDate = new Date(), supabase = null } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const cleanForceYm = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(forceIncludeYm || "").trim())
    ? String(forceIncludeYm).trim()
    : "";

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

  const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
  const ccAcctInvCols = p12Status.creditNoteMetaReady
    ? "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, credit_note_meta, payments, raw_row"
    : "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, payments, raw_row";
  const ccEmpCols = p12Status.employeesMetadataReady
    ? "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, metadata, raw_scalars, custom_formulas, field_formulas"
    : "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, raw_scalars, custom_formulas, field_formulas";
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
    bankReconPeriodsRes,
    bankBalancesRes,
    vatActualsRes,
    vatSchedulesRes,
    cashflowLinesRes,
    bsSnapshots,
    signoffs,
    employeesRes,
    nbToFindRes,
    yeTreatments,
    ignoredItemsAll,
  ] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => ({})),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => ({})),
    sb
      .from("pulse_financial_statements")
      .select("statement_type, row_index, line_label, fy1_months, fy2_months, fy3_months, fy_months_by_index")
      .eq("client_id", ctx.clientId)
      .in("statement_type", ["dashboard", "performance"])
      .limit(500),
    includeYear0 || Boolean(cleanForceYm)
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
        .select(ccAcctInvCols)
        .eq("client_id", ctx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
    ),
    fetchAllPages_(() =>
      sb
        .from("accounting_direct_costs")
        .select("id, external_id, cost_type, supplier_name, account_name, txn_date, net_amount, vat_amount, gross_amount, currency_rate, bill_details")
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
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_outgoing_items")
        .select("id, sheet_row_num, section, name, delivery_pct, is_system_row, monthly_amounts, monthly_ym_amounts, raw_scalars")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPages_(() =>
      sb
        .from("pulse_pl_adjustments")
        .select("id, month_key, period_ym, account_name, amount, updated_at")
        .eq("client_id", ctx.clientId)
        .order("line_order", { ascending: true })
    ).catch(() => []),
    sb
      .from("bank_recon_periods")
      .select("month_key, iso_month, pl_adds_json, updated_at")
      .eq("client_id", ctx.clientId)
      .limit(200)
      .then((r) => r, () => ({ data: [] })),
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
    sb
      .from("pulse_employees")
      .select(ccEmpCols)
      .eq("client_id", ctx.clientId)
      .order("sheet_row_num", { ascending: true })
      .limit(500)
      .then((r) => r)
      .catch(() => ({ data: [] })),
    sb
      .from("pulse_nb_to_find")
      .select("salaries_rollups")
      .eq("client_id", ctx.clientId)
      .maybeSingle()
      .then((r) => r)
      .catch(() => ({ data: null })),
    loadClientYeJournalTreatments(ctx, { supabase: sb }).catch(() => []),
    loadIgnoredAccountingItemsForClient(ctx.clientId, { supabase: sb }).catch(() => []),
  ]);

  const ignoredInvoices = (ignoredItemsAll || []).filter((it) => it.itemType === "invoice");
  const ignoredDirectCosts = (ignoredItemsAll || []).filter((it) => it.itemType === "direct_cost");
  const safeTki = tki || {};
  const ccInvFormatRule = String(
    safeTki?.automation_config?.invoiceNumberFormatting ||
    /** @type {any} */ (connCfg)?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
    ""
  ).trim();
  const ignoredInvLookup = buildIgnoredItemsLookup(ignoredInvoices || [], "invoice", ccInvFormatRule);
  const fyCount = Math.max(3, Number(safeTki?.fy_count) || 3);
  const fyCalendar = computeFyCalendar(safeTki?.fy_start_date || "", { fyCount });
  const currentLondonYm = getLondonCurrentYm_(nowDate);
  const rawSalRollupsMeta =
    nbToFindRes?.data?.salaries_rollups && typeof nbToFindRes.data.salaries_rollups === "object"
      ? nbToFindRes.data.salaries_rollups
      : {};
  const eaActualsByYm =
    rawSalRollupsMeta?.eaActualsByYm && typeof rawSalRollupsMeta.eaActualsByYm === "object"
      ? rawSalRollupsMeta.eaActualsByYm
      : {};
  const eaOpeningBalance =
    rawSalRollupsMeta?.eaOpeningBalance !== undefined && rawSalRollupsMeta?.eaOpeningBalance !== null
      ? rawSalRollupsMeta.eaOpeningBalance
      : null;

  const liveSalaryIncreaseRules = Array.isArray(rawSalRollupsMeta?.salaryIncreaseRules)
    ? rawSalRollupsMeta.salaryIncreaseRules
    : [];

  const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(sb).catch(() => ({ schemaReady: false }));
  const liveEmployeeAdjustments = adjStatus.schemaReady
    ? await Promise.resolve(
        sb
          .from("pulse_employee_adjustments")
          .select("id, client_id, scope, employee_id, sheet_row_num, adjustment_type, label, start_date, end_date, enabled, config")
          .eq("client_id", ctx.clientId)
          .eq("scope", "live")
          .eq("enabled", true)
          .limit(500)
      ).then((r) => (Array.isArray(r?.data) ? r.data : []), () => [])
    : [];
  const statutoryRecoveryActualsByYm =
    rawSalRollupsMeta?.statutoryRecoveryActualsByYm &&
    typeof rawSalRollupsMeta.statutoryRecoveryActualsByYm === "object"
      ? rawSalRollupsMeta.statutoryRecoveryActualsByYm
      : {};

  let salariesResult = null;
  const pulseEmployees = Array.isArray(employeesRes?.data) ? employeesRes.data : [];
  let liveEmployeeTerms = [];
  if (pulseEmployees.length > 0 && Array.isArray(fyCalendar?.months) && fyCalendar.months.length > 0) {
    try {
      const { loadClientEmployeeTermsBundle } = await import("./employeeTermsAndDividendsSchemaStatus.js");
      const etb = await loadClientEmployeeTermsBundle(sb, ctx.clientId).catch(() => ({ terms: [] }));
      liveEmployeeTerms = Array.isArray(etb?.terms) ? etb.terms : [];
      salariesResult = computeSalariesRollups({
        employees: pulseEmployees,
        employeeTerms: liveEmployeeTerms,
        tenantKeyInfo: safeTki,
        fyCalendar,
        eaActualsByYm,
        eaOpeningBalance,
        salaryIncreaseRules: liveSalaryIncreaseRules,
        employeeAdjustments: liveEmployeeAdjustments,
        statutoryRecoveryActualsByYm,
      });
    } catch {
      salariesResult = null;
    }
  }

  const empCommPhasingDeltaByYm = createSafeMap_();
  const hasPhasedSysCommRow = pulseEmployees.some(
    (e) => e?.raw_scalars?._isSystemCommissionRow && e?.raw_scalars?._commissionPhasingActive
  );
  if (salariesResult && hasPhasedSysCommRow) {
    try {
      const salSubKeys = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
      const actualSplitByBucketYm = { delivery: createSafeMap_(), non_delivery: createSafeMap_() };
      for (const emp of pulseEmployees) {
        if (!emp || emp?.raw_scalars?._isSystemCommissionRow) continue;
        const splitMap = emp?.raw_scalars?._payrollCommissionSplitByYm;
        if (!splitMap || typeof splitMap !== "object" || Array.isArray(splitMap)) continue;
        const delFrac = Math.max(0, Math.min(1, toNum_(emp.delivery_pct)));
        for (const [sYm, rec] of Object.entries(splitMap)) {
          if (!/^\d{4}-\d{2}$/.test(sYm) || PROTOTYPE_KEYS.has(sYm)) continue;
          const d7 = Array.isArray(rec?.delta7) ? rec.delta7.map((v) => round2_(toNum_(v))) : null;
          if (!d7 || d7.length < 7) continue;
          const del7 = d7.map((v) => round2_(v * delFrac));
          const nonDel7 = d7.map((v, k) => round2_(v - del7[k]));
          if (!actualSplitByBucketYm.delivery[sYm]) actualSplitByBucketYm.delivery[sYm] = [0, 0, 0, 0, 0, 0, 0];
          if (!actualSplitByBucketYm.non_delivery[sYm]) actualSplitByBucketYm.non_delivery[sYm] = [0, 0, 0, 0, 0, 0, 0];
          for (let k = 0; k < 7; k++) {
            actualSplitByBucketYm.delivery[sYm][k] = round2_(actualSplitByBucketYm.delivery[sYm][k] + del7[k]);
            actualSplitByBucketYm.non_delivery[sYm][k] = round2_(actualSplitByBucketYm.non_delivery[sYm][k] + nonDel7[k]);
          }
        }
      }

      const payoutEmployees = pulseEmployees.map((emp) => {
        if (!readEntityMetaField(emp, "_isSystemCommissionRow")) return emp;
        const bKey =
          readEntityMetaField(emp, "_commissionDeliveryBucket") === "non_delivery" || toNum_(emp.delivery_pct) < 0.5
            ? "non_delivery"
            : "delivery";
        const splitBucket = actualSplitByBucketYm[bKey] || createSafeMap_();
        const rawActMeta = readEntityMetaField(emp, "_actualCommissionByYm");
        const actMeta = rawActMeta && typeof rawActMeta === "object" ? rawActMeta : {};
        const nextYmOv = createSafeMap_();
        const yms = new Set([...Object.keys(splitBucket), ...Object.keys(actMeta)]);
        for (const aYm of yms) {
          if (!/^\d{4}-\d{2}$/.test(aYm) || PROTOTYPE_KEYS.has(aYm)) continue;
          const vals7 =
            splitBucket[aYm] ||
            (Array.isArray(actMeta[aYm]?.vals7) ? actMeta[aYm].vals7.map((v) => round2_(toNum_(v))) : null);
          if (!vals7) continue;
          for (let k = 0; k < 7; k++) {
            nextYmOv[`${aYm}:${salSubKeys[k]}`] = round2_(toNum_(vals7[k]));
          }
        }
        return {
          ...emp,
          monthly_ym_overrides: nextYmOv,
          monthly_overrides: {},
          custom_formulas: {},
          field_formulas: {},
        };
      });

      const payoutSalRes = computeSalariesRollups({
        employees: payoutEmployees,
        employeeTerms: liveEmployeeTerms,
        tenantKeyInfo: safeTki,
        fyCalendar,
        eaActualsByYm,
        eaOpeningBalance,
        salaryIncreaseRules: liveSalaryIncreaseRules,
        employeeAdjustments: liveEmployeeAdjustments,
        statutoryRecoveryActualsByYm,
      });

      const phasedRolls = Array.isArray(salariesResult?.monthlyRollups) ? salariesResult.monthlyRollups : [];
      const payoutRolls = Array.isArray(payoutSalRes?.monthlyRollups) ? payoutSalRes.monthlyRollups : [];
      for (let i = 0; i < phasedRolls.length; i++) {
        const mrP = phasedRolls[i];
        const mrB = payoutRolls[i];
        if (!mrP?.ym) continue;
        const phasedNet = round2_(toNum_(mrP.netDeliveryStaffCost) + toNum_(mrP.netNonDeliveryStaffCost));
        const payoutNet = round2_(toNum_(mrB?.netDeliveryStaffCost) + toNum_(mrB?.netNonDeliveryStaffCost));
        const d = round2_(phasedNet - payoutNet);
        if (Math.abs(d) >= 0.005) empCommPhasingDeltaByYm[mrP.ym] = d;
      }
    } catch {
      // Best-effort bridge; leave empCommPhasingDeltaByYm empty if payroll inputs incomplete
    }
  }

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
  // When `forceIncludeYm` is supplied (e.g. EoM Cross check), include that month even if still marked Forecast.
  const calMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const perfFlags = perfRows[2] || [];
  const closedMonthEntries = [];
  for (let m = 0; m < calMonths.length; m++) {
    const ym = calMonths[m]?.ym;
    if (!ym) continue;
    const rawFlag = String(perfFlags[m] ?? "").trim();
    const flag = rawFlag.toLowerCase();
    const isForced = Boolean(cleanForceYm && ym === cleanForceYm);
    if (!isForced && (ym >= currentLondonYm || flag !== "actual")) continue;
    closedMonthEntries.push({
      ym,
      label: formatYmShortLabel_(ym),
      calIdx: m,
      isYear0: false,
      isActualFlag: flag === "actual",
      periodFlag: rawFlag || (flag === "actual" ? "Actual" : "Forecast"),
    });
  }

  // Optional Year 0 closed months (12 months before FY1 start; auto-enabled if forceIncludeYm precedes FY1)
  const fy1StartCandidate = calMonths[0]?.ym || "";
  const effectiveIncludeYear0 = Boolean(
    includeYear0 || (cleanForceYm && fy1StartCandidate && /^\d{4}-\d{2}$/.test(fy1StartCandidate) && cleanForceYm < fy1StartCandidate)
  );
  const year0ByRow = createSafeMap_();
  if (effectiveIncludeYear0 && Array.isArray(year0Res?.data)) {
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
        const isForcedY0 = Boolean(cleanForceYm && ym === cleanForceYm);
        if (ym < currentLondonYm || isForcedY0) {
          y0Entries.push({
            ym,
            label: formatYmShortLabel_(ym),
            calIdx: 12 - i,
            isYear0: true,
            isActualFlag: true,
            periodFlag: "Year 0",
          });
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
    plHeaders: /** @type {any} */ (connCfg)?.pl_headers || [],
    year0PlHeaders: /** @type {any} */ (connCfg)?.year0_pl_headers || [],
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
  const acctCostByExtKey = new Map();
  for (const dc of acctDirectCosts || []) {
    acctCostById[dc.id] = dc;
    const extKey = String(dc.external_id || "").replace(/^['#]+/, "").trim().toLowerCase();
    if (extKey && !acctCostByExtKey.has(extKey)) acctCostByExtKey.set(extKey, dc);
    const ym = parseToYm_(dc.txn_date);
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    if (!acctCostsByYm[ym]) acctCostsByYm[ym] = [];
    acctCostsByYm[ym].push(dc);
  }

  // Group permanently ignored direct-cost bills by month for Direct Costs / Subcontractors drilldowns
  const isQbToolEarly = isQuickBooksAccountingTool(String(safeTki?.accounting_tool || /** @type {any} */ (connCfg)?.accounting_tool || "").trim());
  const ignoredDirectCostsByYm = createSafeMap_();
  for (const item of ignoredDirectCosts || []) {
    if (!item) continue;
    const extKey = String(item.externalId || item.itemKey || "").replace(/^['#]+/, "").trim().toLowerCase();
    const live =
      (item.accountingRecordId && acctCostById[item.accountingRecordId]) ||
      (extKey ? acctCostByExtKey.get(extKey) : null) ||
      null;
    const rawDate = live?.txn_date || item.txnDate || "";
    const ym = parseToYm_(rawDate);
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    const liveNetRaw = toNum_(live?.net_amount);
    const liveRateRaw = parseFloat(live?.currency_rate);
    const liveRate = Number.isFinite(liveRateRaw) && liveRateRaw > 0 ? liveRateRaw : 1;
    const liveNetHome = isQbToolEarly ? liveNetRaw * liveRate : liveNetRaw;
    const amountHome = round2_(
      Math.abs(toNum_(item.netAmount)) > 0.005 ? toNum_(item.netAmount) : liveNetHome
    );
    if (!ignoredDirectCostsByYm[ym]) ignoredDirectCostsByYm[ym] = [];
    ignoredDirectCostsByYm[ym].push({
      id: item.id || item.itemKey,
      displayRef: item.displayRef || item.itemKey,
      supplierName: String(live?.supplier_name || item.partyName || "").trim() || "Unknown supplier",
      description: String(item.description || "").trim(),
      accountName: String(live?.account_name || "").trim(),
      txnDate: parseToIsoDate_(rawDate) || String(rawDate || ""),
      amountHome,
      costSubtype: item.costSubtype || "",
      isCreditNote: Boolean(item.isCreditNote || amountHome < -0.005),
      ignoreReason: item.ignoreReason || "",
      ignoredAt: item.ignoredAt || "",
      ignoredBy: item.ignoredByName || item.ignoredBy || "",
    });
  }
  for (const ymKey of Object.keys(ignoredDirectCostsByYm)) {
    ignoredDirectCostsByYm[ymKey].sort((a, b) => Math.abs(b.amountHome) - Math.abs(a.amountHome));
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

  const totalRealPulseInvs = Object.values(pulseInvsByYm).reduce((s, arr) => s + arr.length, 0);
  const totalActiveAcctInvs = Object.values(acctInvsByYm).reduce((s, arr) => s + arr.length, 0);
  const isSummaryRevenueMode =
    totalRealPulseInvs === 0 && totalActiveAcctInvs === 0 && (confirmedJobs || []).length > 0;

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
  const outgProfitShareReleaseByYm = createSafeMap_();
  const outgDepCosByYm = createSafeMap_();
  const outgDepOhByYm = createSafeMap_();
  const outgNonOpIncomeByYm = createSafeMap_();
  const outgNonOpExpenseByYm = createSafeMap_();
  const outgExpByYmCat = createSafeMap_();
  const outgCommPhasingOhByYm = createSafeMap_();
  const outgEmpCommCosByYm = createSafeMap_();
  const outgEmpCommOhByYm = createSafeMap_();
  const isCommissionPhasingItem_ = (item) => {
    if (!item || typeof item !== "object") return false;
    if (item?.raw_scalars?._isCommissionPhasingRow) return true;
    const nm = String(item?.name || "").trim().toLowerCase();
    return nm === "commission phasing" || nm === "commission phasing (non-delivery)";
  };
  const isEmployeeCommissionExpenseItem_ = (item) => {
    if (!item || typeof item !== "object") return false;
    if (item?.raw_scalars?._isEmployeeCommissionExpenseRow) return true;
    const nm = String(item?.name || "").trim();
    return /^employee commissions(?:\s*\((?:non-delivery|delivery)\))?$/i.test(nm);
  };
  const outgExpDelPctByNormCat = createSafeMap_();

  for (const item of outgoingItemsRes?.data || []) {
    const sec = String(item.section || "").trim().toLowerCase();
    const rn = Number(item.sheet_row_num);
    const isMakingUpCosRow = rn === 111 || (sec === "making_up_cos" && Boolean(item.is_system_row));
    const isProfitShareReleaseRow =
      rn === 238 || /profit\s+share\s+accrual\s+release/i.test(String(item.name || ""));
    const isDividendRow = !item.is_system_row && (sec === "dividend" || sec === "dividends");
    const isContractorRow = !item.is_system_row && (sec === "contractor" || sec === "contractors");
    const isExpenseRow = !item.is_system_row && (sec === "expense" || sec === "expenses");
    const isNonOpIncomeRow = !item.is_system_row && sec === "non_op_income";
    const isNonOpExpenseRow = !item.is_system_row && sec === "non_op_expense";
    if (
      !isMakingUpCosRow &&
      !isProfitShareReleaseRow &&
      !isDividendRow &&
      !isContractorRow &&
      !isExpenseRow &&
      !isNonOpIncomeRow &&
      !isNonOpExpenseRow
    ) continue;

    if (isExpenseRow && !isDepreciationLabel_(item.name) && !isCommissionPhasingItem_(item) && !isEmployeeCommissionExpenseItem_(item)) {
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
      } else if (isProfitShareReleaseRow) {
        outgProfitShareReleaseByYm[ym] = round2_((outgProfitShareReleaseByYm[ym] || 0) + amt);
      } else if (isNonOpIncomeRow) {
        outgNonOpIncomeByYm[ym] = round2_((outgNonOpIncomeByYm[ym] || 0) + amt);
      } else if (isNonOpExpenseRow) {
        outgNonOpExpenseByYm[ym] = round2_((outgNonOpExpenseByYm[ym] || 0) + amt);
      } else if (isExpenseRow) {
        const nk = normalizePlCategoryKey(item.name) || String(item.name || "").toLowerCase();
        const delPct = useGpNo ? 0 : Math.max(0, Math.min(1, toNum_(item.delivery_pct)));
        if (isCommissionPhasingItem_(item)) {
          const ohPart = round2_(amt * (1 - delPct));
          if (Math.abs(ohPart) >= 0.005) {
            outgCommPhasingOhByYm[ym] = round2_((outgCommPhasingOhByYm[ym] || 0) + ohPart);
          }
        } else if (isEmployeeCommissionExpenseItem_(item)) {
          const cosPart = round2_(amt * delPct);
          const ohPart = round2_(amt - cosPart);
          if (Math.abs(cosPart) >= 0.005) {
            outgEmpCommCosByYm[ym] = round2_((outgEmpCommCosByYm[ym] || 0) + cosPart);
          }
          if (Math.abs(ohPart) >= 0.005) {
            outgEmpCommOhByYm[ym] = round2_((outgEmpCommOhByYm[ym] || 0) + ohPart);
          }
        } else if (isDepreciationLabel_(item.name)) {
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

  // Resolve freshest recon P&L adjustments per month_key (fall back / supersede with newer bank_recon_periods.pl_adds_json)
  const adjGroupsByMk = new Map();
  for (const adj of plAdjustments || []) {
    const mk = String(adj.month_key || adj.period_ym || "").trim() || "__default__";
    if (!adjGroupsByMk.has(mk)) adjGroupsByMk.set(mk, { maxUpdatedAt: "", items: [] });
    const grp = adjGroupsByMk.get(mk);
    const ts = String(adj.updated_at || "");
    if (ts > grp.maxUpdatedAt) grp.maxUpdatedAt = ts;
    grp.items.push(adj);
  }
  for (const period of bankReconPeriodsRes?.data || []) {
    const mk = String(period?.month_key || "").trim();
    if (!mk || !Array.isArray(period?.pl_adds_json)) continue;
    const grp = adjGroupsByMk.get(mk);
    const periodTs = String(period.updated_at || "");
    if (!grp || (periodTs && (!grp.maxUpdatedAt || periodTs > grp.maxUpdatedAt))) {
      const isoPrefix = /^\d{4}-\d{2}/.test(String(period.iso_month || ""))
        ? String(period.iso_month).slice(0, 7)
        : parseToYm_(mk);
      adjGroupsByMk.set(mk, {
        maxUpdatedAt: periodTs,
        items: period.pl_adds_json.map((entry) => ({
          month_key: mk,
          period_ym: isoPrefix,
          account_name: entry?.accountName || "",
          amount: entry?.amount ?? 0,
        })),
      });
    }
  }
  const effectivePlAdjustments = [];
  for (const grp of adjGroupsByMk.values()) {
    effectivePlAdjustments.push(...grp.items);
  }

  // Recon P&L adjustments grouped by YYYY-MM (split CoS vs Overheads, exclude depreciation)
  const plAdjByYm = createSafeMap_();
  for (const adj of effectivePlAdjustments) {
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

    if (!plAdjByYm[ym]) {
      plAdjByYm[ym] = { total: 0, cosTotal: 0, overheadsTotal: 0, overheadsByNormCat: createSafeMap_(), items: [] };
    }
    const amt = round2_(toNum_(adj.amount));
    const cosPart = round2_(amt * delPct);
    const ohPart = round2_(amt - cosPart);
    plAdjByYm[ym].total = round2_(plAdjByYm[ym].total + amt);
    plAdjByYm[ym].cosTotal = round2_(plAdjByYm[ym].cosTotal + cosPart);
    plAdjByYm[ym].overheadsTotal = round2_(plAdjByYm[ym].overheadsTotal + ohPart);
    if (Math.abs(ohPart) >= 0.005 && nk && !PROTOTYPE_KEYS.has(nk)) {
      if (!plAdjByYm[ym].overheadsByNormCat[nk]) {
        plAdjByYm[ym].overheadsByNormCat[nk] = { name: accLabel, amount: 0 };
      }
      plAdjByYm[ym].overheadsByNormCat[nk].amount = round2_(
        plAdjByYm[ym].overheadsByNormCat[nk].amount + ohPart
      );
    }
    plAdjByYm[ym].items.push({ accountName: accLabel, amount: amt, bucket: cosPart !== 0 && ohPart === 0 ? "cos" : "overheads" });
  }

  // Year-end / reversing manual journal treatment deltas grouped by YYYY-MM
  const yeFyStartM1 = parseFyStartMonth1(safeTki?.fy_start_date || "");
  const yeDeltas = computeEffectiveYeJournalDeltasByYm(yeTreatments || [], { fyStartMonth1: yeFyStartM1 });
  const yeAdjByYm = createSafeMap_();
  for (const [ym, catDeltaMap] of Object.entries(yeDeltas?.netPlDeltaByYmAndCat || {})) {
    if (!ym || PROTOTYPE_KEYS.has(ym) || !catDeltaMap || typeof catDeltaMap !== "object") continue;
    for (const [nk, rawDelta] of Object.entries(catDeltaMap)) {
      if (!nk || PROTOTYPE_KEYS.has(nk)) continue;
      const amt = round2_(toNum_(rawDelta));
      if (Math.abs(amt) < 0.005) continue;
      let delPct = 0;
      if (!useGpNo) {
        if (Object.prototype.hasOwnProperty.call(outgExpDelPctByNormCat, nk)) {
          delPct = outgExpDelPctByNormCat[nk];
        } else if (
          matchesCategorySet_(nk, otherCosSetTki) ||
          matchesCategorySet_(nk, passthroughSetTki) ||
          matchesCategorySet_(nk, contractorSetTki)
        ) {
          delPct = 1;
        }
      }
      if (!yeAdjByYm[ym]) {
        yeAdjByYm[ym] = { total: 0, cosTotal: 0, overheadsTotal: 0, overheadsByNormCat: createSafeMap_() };
      }
      const cosPart = round2_(amt * delPct);
      const ohPart = round2_(amt - cosPart);
      yeAdjByYm[ym].total = round2_(yeAdjByYm[ym].total + amt);
      yeAdjByYm[ym].cosTotal = round2_(yeAdjByYm[ym].cosTotal + cosPart);
      yeAdjByYm[ym].overheadsTotal = round2_(yeAdjByYm[ym].overheadsTotal + ohPart);
      if (Math.abs(ohPart) >= 0.005) {
        yeAdjByYm[ym].overheadsByNormCat[nk] = round2_((yeAdjByYm[ym].overheadsByNormCat[nk] || 0) + ohPart);
      }
    }
  }
  // B02a-F7: Include depreciation YE journal backout/spread deltas in yeAdjByYm
  for (const [ym, rawDepDelta] of Object.entries(yeDeltas?.depreciationNetDeltaByYm || {})) {
    if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
    const amt = round2_(toNum_(rawDepDelta));
    if (Math.abs(amt) < 0.005) continue;
    if (!yeAdjByYm[ym]) {
      yeAdjByYm[ym] = { total: 0, cosTotal: 0, overheadsTotal: 0, overheadsByNormCat: createSafeMap_() };
    }
    yeAdjByYm[ym].total = round2_(yeAdjByYm[ym].total + amt);
    yeAdjByYm[ym].overheadsTotal = round2_(yeAdjByYm[ym].overheadsTotal + amt);
    yeAdjByYm[ym].overheadsByNormCat.depreciation = round2_((yeAdjByYm[ym].overheadsByNormCat.depreciation || 0) + amt);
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
  const isQbTool = isQuickBooksAccountingTool(accountingTool);
  const profitSharePct = toNum_(safeTki?.profit_share_pct);
  const profitShareNone =
    String(safeTki?.profit_share_accrual || "None").trim().toLowerCase() === "none";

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
    const outgEmpCommCos = !isYear0 ? round2_(outgEmpCommCosByYm[ym] || 0) : 0;
    const outgEmpCommOh = !isYear0 ? round2_(outgEmpCommOhByYm[ym] || 0) : 0;
    const outgEmpCommTotal = round2_(outgEmpCommCos + outgEmpCommOh);
    const pulsePayrollStaff = round2_(pulseTotalStaffRaw - pulseDivsInPl - pulseContractorsTotal - pulseMakingUpCos);
    const pulsePayrollStaffForAcct = round2_(pulsePayrollStaff + outgEmpCommTotal);
    const pulseOhExpExclDep = round2_(pulseOhExp - pulseDepOh);
    const pulseOhExpForAcct = round2_(pulseOhExpExclDep - outgEmpCommOh);

    // 2. Pulse Invoiced Revenue in month (FX-converted to home currency)
    const monthPulseInvs = pulseInvsByYm[ym] || [];
    const pulseInvoicedNet = round2_(monthPulseInvs.reduce((s, inv) => s + inv.netAmount, 0));
    const acctInvsMonth = acctInvsByYm[ym] || [];
    const acctInvsSubTotal = round2_(
      acctInvsMonth.reduce((s, ai) => {
        const signedSub = signedAcctInvAmount_(ai.sub_total, ai);
        return s + convertInvoiceAmountToHome_(signedSub, ai, isQbTool);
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
    const yeAdjTotal = round2_(yeAdjByYm[ym]?.total || 0);
    const yeCosDelta = round2_(yeAdjByYm[ym]?.cosTotal || 0);
    const yeOhDelta = round2_(yeAdjByYm[ym]?.overheadsTotal || 0);
    const acctDirectCostsWithAdj = round2_(acctPlDirectCosts + cosAdjTotal + yeCosDelta);
    const acctOverheadsWithAdj = round2_(acctPlOverheads + ohAdjTotal + yeOhDelta);

    const computedAcctOpProfit = round2_(acctPlRevenue - acctPlDirectCosts - acctPlStaffTotal - acctPlOverheads);
    const computedAcctNetProfit = hasPl
      ? (pl.reportedNetProfit !== null
          ? pl.reportedNetProfit
          : round2_(computedAcctOpProfit - acctPlDepreciation + acctPlNonOpNet - acctPlCorpTax))
      : 0;
    const structuralExclusions = round2_(computedAcctOpProfit - computedAcctNetProfit);

    // 3. Phasing & Structural Bridges
    const pulseRevComparisonBase = isSummaryRevenueMode ? pulseRecognisedRev : pulseInvoicedNet;
    const revPhasingShift = isSummaryRevenueMode ? 0 : round2_(pulseRecognisedRev - pulseInvoicedNet);
    const pulseRecognisedDirect = useGpNo ? 0 : round2_(pulseCosDirect - pulseDepCos - outgEmpCommCos);
    const cosPhasingShift = useGpNo
      ? 0
      : round2_(acctDirectCostsWithAdj - pulseRecognisedDirect);
    const subcontractorPhasingShift = round2_(acctStaffContractors - pulseContractorsTotal);
    const outgCommPhasingOh = round2_(outgCommPhasingOhByYm[ym] || 0);
    const empCommPhasingDelta = round2_(empCommPhasingDeltaByYm[ym] || 0);
    const commissionPhasingBridge = round2_(-outgCommPhasingOh - empCommPhasingDelta);
    const pulseStructuralDeductions = round2_(-(pulseDivsInPl + pulseDepreciation + pulseMakingUpCos));
    const expectedPulseOpProfit = hasPl
      ? round2_(computedAcctOpProfit + revPhasingShift + cosPhasingShift + subcontractorPhasingShift + commissionPhasingBridge - reconAdjTotal - yeAdjTotal + pulseStructuralDeductions)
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

    // Drill-down: overhead category comparison (combining Accounting P&L + Overhead Recon adj)
    const pulseCats = outgExpByYmCat[ym] || createSafeMap_();
    const acctCats = pl?.categoryAmounts || createSafeMap_();
    const reconOhCats = plAdjByYm[ym]?.overheadsByNormCat || createSafeMap_();
    const yeOhCats = yeAdjByYm[ym]?.overheadsByNormCat || createSafeMap_();
    const allCatKeys = new Set([
      ...Object.keys(pulseCats),
      ...Object.keys(acctCats),
      ...Object.keys(reconOhCats),
      ...Object.keys(yeOhCats),
    ]);
    const overheadCategoryRows = [];
    for (const ck of allCatKeys) {
      const pAmt = round2_(pulseCats[ck]?.amount || 0);
      const aPlAmt = round2_(acctCats[ck]?.amount || 0);
      const rAdjAmt = round2_(reconOhCats[ck]?.amount || 0);
      const yAdjAmt = round2_(yeOhCats[ck] || 0);
      const aCombinedAmt = round2_(aPlAmt + rAdjAmt + yAdjAmt);
      const diff = round2_(pAmt - aCombinedAmt);
      if (Math.abs(pAmt) > 0.01 || Math.abs(aPlAmt) > 0.01 || Math.abs(rAdjAmt) > 0.01 || Math.abs(yAdjAmt) > 0.01) {
        overheadCategoryRows.push({
          category: pulseCats[ck]?.name || acctCats[ck]?.name || reconOhCats[ck]?.name || ck,
          pulseAmount: pAmt,
          accountingPlAmount: aPlAmt,
          reconAdjustmentAmount: rAdjAmt,
          yeJournalAdjustmentAmount: yAdjAmt,
          accountingAmount: aCombinedAmt,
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
      commission_phasing_bridge: classifyCrossCheckCell({
        pulseAmount: commissionPhasingBridge,
        accountingAmount: 0,
        isTimingExpected: true,
        signoff: getSignoff(ym, "profit_bridge", "commission_phasing_bridge"),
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
            pulseAmount: pulseRevComparisonBase,
            accountingAmount: acctPlRevenue,
            signoff: getSignoff(ym, "pnl_line", "invoiced_vs_acct_revenue"),
          })
        : { status: "missing", pulseAmount: pulseRevComparisonBase, accountingAmount: null, variance: null },
      staff_costs: hasPl
        ? classifyCrossCheckCell({
            pulseAmount: pulsePayrollStaffForAcct,
            accountingAmount: acctPayrollStaff,
            isTimingExpected: Math.abs(empCommPhasingDelta) > CROSS_CHECK_TOLERANCE,
            signoff: getSignoff(ym, "pnl_line", "staff_costs"),
          })
        : { status: "missing", pulseAmount: pulsePayrollStaffForAcct, accountingAmount: null, variance: null },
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
            pulseAmount: pulseOhExpForAcct,
            accountingAmount: useGpNo ? round2_(acctOverheadsWithAdj + acctDirectCostsWithAdj) : acctOverheadsWithAdj,
            isTimingExpected: Math.abs(outgCommPhasingOh) > CROSS_CHECK_TOLERANCE,
            signoff: getSignoff(ym, "pnl_line", "overheads_expenses"),
          })
        : { status: "missing", pulseAmount: pulseOhExpForAcct, accountingAmount: null, variance: null },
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
        const payList = Array.isArray(ai.payments) ? ai.payments : [];
        let rawOutstanding;
        if (payList.length > 0) {
          let settledByMonthEnd = 0;
          for (const p of payList) {
            const pIso = parseToIsoDate_(p?.date || p?.Date || p?.paymentDate || p?.PaymentDate);
            if (pIso && pIso <= monthEndIso) {
              settledByMonthEnd = round2_(settledByMonthEnd + Math.abs(toNum_(p?.amount ?? p?.Amount)));
            }
          }
          const totAbs = Math.abs(toNum_(ai.total));
          rawOutstanding = Math.max(0, round2_(totAbs - settledByMonthEnd));
        } else {
          rawOutstanding = Math.abs(toNum_(ai.amount_due)) > 0.005 && !paidIso ? ai.amount_due : ai.total;
        }
        const signedOut = signedAcctInvAmount_(rawOutstanding, ai);
        pulseArEstimated = round2_(pulseArEstimated + convertInvoiceAmountToHome_(signedOut, ai, isQbTool));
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
    const invSyncComp = buildMonthInvoiceComparison_(monthPulseInvs, acctInvsMonth, isQbTool, {
      ignoredInvLookup,
      invFormatRule: ccInvFormatRule,
    });
    const acctStaffAccountsList = Object.values(pl?.staffAccountsMap || {});
    const salRollup = !isYear0 && calIdx >= 0 ? salariesResult?.monthlyRollups?.[calIdx] || null : null;
    const pulseProfitShareRelease = !isYear0 ? round2_(outgProfitShareReleaseByYm[ym] || 0) : 0;
    const pulseProfitShareAccrual =
      !isYear0 && !profitShareNone && profitSharePct > 0 && profitSharePct < 1 && Math.abs(pulsePayrollStaff) > 0.01
        ? round2_(pulseOpProfit * (profitSharePct / (1 - profitSharePct)))
        : 0;
    const payrollComponentComparison = buildPayrollComponentComparison_({
      salRollup,
      pulsePayrollStaff,
      accountingStaffAccounts: acctStaffAccountsList,
      staffReclassAmt,
      staffReclassLabel: staffNonOpReclass?.reason_tag || "",
      pulseProfitShareAccrual,
      pulseProfitShareRelease,
      profitSharePct,
    });

    const monthIgnoredDirectCosts = ignoredDirectCostsByYm[ym] || [];
    const ignoredDirectCostsTotal = round2_(
      monthIgnoredDirectCosts.reduce((s, r) => s + (Number(r.amountHome) || 0), 0)
    );

    drilldownsByYm[ym] = {
      ym,
      label,
      isActualFlag: entry.isActualFlag !== false,
      periodFlag: entry.periodFlag || "Actual",
      hasPl,
      hasBs: Boolean(bs),
      revPhasingJobs,
      ignoredDirectCosts: monthIgnoredDirectCosts.slice(0, 50),
      ignoredDirectCostsSummary: {
        count: monthIgnoredDirectCosts.length,
        total: ignoredDirectCostsTotal,
      },
      invoicedRevenueDetail: {
        isSummaryRevenueMode,
        pulseRecognisedRevenue: pulseRecognisedRev,
        pulseComparisonAmount: pulseRevComparisonBase,
        pulseInvoicedNet,
        accountingInvoicesNet: acctInvsSubTotal,
        pulseVsAcctInvoicesDiff,
        accountingPlRevenue: acctPlRevenue,
        nonInvoicePlRevenue: nonInvoicePlRevDiff,
        plIncomeAccounts,
        matchedCount: invSyncComp.matchedCount,
        accountingOnlyInvoices: invSyncComp.accountingOnlyInvoices,
        pulseOnlyInvoices: invSyncComp.pulseOnlyInvoices,
        amountMismatches: invSyncComp.amountMismatches,
        ignoredAccountingOnlyCount: invSyncComp.ignoredAccountingOnlyCount || 0,
        ignoredAccountingOnlyTotal: invSyncComp.ignoredAccountingOnlyTotal || 0,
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
        pulseProfitShareAccrual,
        pulseProfitShareRelease,
        accountingPayrollStaffRaw: acctPayrollStaffRaw,
        accountingPayrollStaff: acctPayrollStaff,
        accountingContractors: acctStaffContractors,
        accountingTotalStaff: acctPlStaffTotal,
        accountingStaffAccounts: acctStaffAccountsList,
        payrollComponentComparison,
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
      isActualFlag: entry.isActualFlag !== false,
      periodFlag: entry.periodFlag || "Actual",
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

  if (latestClosedEndIso && recognitions.length > 0 && !isSummaryRevenueMode) {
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

  const hasSupportedTool = /^(xero|quickbooks|qb|qbo|freeagent|sage)$/i.test(accountingTool);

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
    isSummaryRevenueMode,
    latestClosedYm,
    fyCalendarMeta,
    periodSummaries,
    plLastSyncedAt,
    bsLastPulledAt,
    months: monthsOut,
    drilldownsByYm,
    completedJobAudit: {
      isSummaryRevenueMode,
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

/**
 * Inspects `PLFromApp` lines and `pl_headers` for rolling-window staleness,
 * malformed/out-of-order headers, historical Col 0 overwrites, or Income total mismatches.
 */
export function detectPlFromAppAnomalies_(
  plLines = [],
  plHeaders = [],
  { latestClosedYm = "", currentLondonYm = "" } = {}
) {
  const plRows = (plLines || []).filter((r) => String(r?.source_tab || "PLFromApp") === "PLFromApp");
  const reasons = [];
  if (plRows.length === 0) {
    reasons.push("PLFromApp has no rows");
    return { needsRefresh: true, reasons };
  }

  const hdrs = Array.isArray(plHeaders) ? plHeaders : [];
  const monthHdrs = hdrs.slice(1);
  const parsedYms = monthHdrs.map((h) => parseToYm_(h));
  let isOrdered = parsedYms.length === 12 && parsedYms.every((ym) => /^\d{4}-\d{2}$/.test(ym));
  if (isOrdered) {
    for (let i = 1; i < parsedYms.length; i++) {
      if (parsedYms[i] <= parsedYms[i - 1]) {
        isOrdered = false;
        break;
      }
    }
  }
  if (hdrs.length !== 13 || !isOrdered) {
    reasons.push("PLFromApp headers malformed or out of order");
  }

  const lastHdrYm = parsedYms.filter(Boolean).sort().slice(-1)[0] || "";
  const minExpectedYm = currentLondonYm || latestClosedYm;
  if (minExpectedYm && (!lastHdrYm || lastHdrYm < minExpectedYm)) {
    reasons.push("PLFromApp rolling window is stale");
  } else if (latestClosedYm && parsedYms.length > 0 && !parsedYms.includes(latestClosedYm) && (!lastHdrYm || lastHdrYm < latestClosedYm)) {
    reasons.push("PLFromApp missing latest closed month");
  }

  let col0EqCol10Count = 0;
  let nonZeroCol0Or10Count = 0;
  for (const r of plRows) {
    if (String(r?.row_kind || "account").toLowerCase() !== "account") continue;
    const m = Array.isArray(r?.monthly_amounts) ? r.monthly_amounts : [];
    if (m.length >= 11) {
      const c0 = toNum_(m[0]);
      const c10 = toNum_(m[10]);
      if (Math.abs(c0) > 0.01 || Math.abs(c10) > 0.01) {
        nonZeroCol0Or10Count++;
        if (Math.abs(c0) > 0.01 && Math.abs(c0 - c10) < 0.005) {
          col0EqCol10Count++;
        }
      }
    }
  }
  const col0EqRatio = nonZeroCol0Or10Count > 0 ? col0EqCol10Count / nonZeroCol0Or10Count : 0;
  if (col0EqCol10Count >= 5 && col0EqRatio >= 0.3) {
    reasons.push("PLFromApp Col 0 duplicates Col 10 (historical single-month overwrite)");
  }

  const sortedPl = [...plRows].sort((a, b) => Number(a?.sheet_row_num || 0) - Number(b?.sheet_row_num || 0));
  const numCols = Math.max(0, monthHdrs.length);
  if (numCols > 0) {
    let inIncome = false;
    const incomeSums = new Array(numCols).fill(0);
    let totalIncomeRow = null;
    for (const r of sortedPl) {
      const rk = String(r?.row_kind || "account").toLowerCase();
      const lbl = String(r?.account_name || "").trim().toLowerCase();
      if (rk === "section") {
        inIncome = lbl === "income" || lbl === "trading income" || lbl === "turnover";
        continue;
      }
      if (inIncome && rk === "account") {
        const m = Array.isArray(r?.monthly_amounts) ? r.monthly_amounts : [];
        for (let i = 0; i < numCols; i++) incomeSums[i] += toNum_(m[i]);
      }
      if (inIncome && rk === "total") {
        totalIncomeRow = r;
        inIncome = false;
      }
    }
    if (totalIncomeRow) {
      const tm = Array.isArray(totalIncomeRow.monthly_amounts) ? totalIncomeRow.monthly_amounts : [];
      const hasMismatch = incomeSums.some((s, i) => Math.abs(s - toNum_(tm[i])) > 1.0);
      if (hasMismatch) {
        reasons.push("PLFromApp Total Income does not match sum of Income rows");
      }
    }
  }

  return { needsRefresh: reasons.length > 0, reasons };
}

/**
 * Refreshes missing Balance Sheet snapshots, missing historical P&L months
 * (`CrossCheckPLArchive`), and any anomalous `PLFromApp` rolling grids across
 * active clients (or an optional explicit subset).
 */
export async function refreshFleetMissingCrossCheckData({
  onlyActive = true,
  forcePlClients = [],
  forceBs = false,
  clientIds = null,
  maxDurationMs = 180_000,
  concurrency = 3,
  nowDate = new Date(),
  supabase = null,
} = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const { data: clients, error } = await sb
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  let targets = onlyActive ? (clients || []).filter(isActiveClientRow) : clients || [];
  if (Array.isArray(clientIds) && clientIds.length > 0) {
    const idSet = new Set(clientIds.map((x) => String(x || "").trim()).filter(Boolean));
    targets = targets.filter((c) => idSet.has(c.id));
  }

  const forcePlSet = new Set(
    (Array.isArray(forcePlClients) ? forcePlClients : []).map((x) => String(x || "").trim().toLowerCase()).filter(Boolean)
  );
  const currentLondonYm = getLondonCurrentYm_(nowDate);
  const deadlineMs = Date.now() + Math.max(5_000, Number(maxDurationMs) || 180_000);
  const safeConcurrency = Math.max(1, Math.min(8, Number(concurrency) || 3));
  let deferredCount = 0;

  const results = await mapWithConcurrency(targets, safeConcurrency, async (cl) => {
    const ctx = {
      clientId: cl.id,
      clientName: cl.client_name,
      connectorPullMode: cl?.metadata?.connector_pull_mode || "native",
      masterComputeMode: cl?.metadata?.master_compute_mode || "native",
      comparisonExecMode: cl?.metadata?.comparison_exec_mode || "relational",
    };
    const item = {
      clientId: cl.id,
      clientName: cl.client_name,
      accountingTool: "",
      skipped: false,
      skipReason: "",
      plRefreshed: false,
      plReasons: [],
      bsRefreshed: false,
      bsSnapshotsCount: 0,
      historicalPlMonthsFetched: 0,
      warnings: [],
      error: null,
    };

    if (Date.now() >= deadlineMs) {
      deferredCount += 1;
      item.skipped = true;
      item.skipReason = "Deferred due to request time budget";
      return item;
    }

    try {
      const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
  const ccAcctInvCols = p12Status.creditNoteMetaReady
    ? "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, credit_note_meta, payments, raw_row"
    : "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, payments, raw_row";
  const ccEmpCols = p12Status.employeesMetadataReady
    ? "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, metadata, raw_scalars, custom_formulas, field_formulas"
    : "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, raw_scalars, custom_formulas, field_formulas";
  const [tki, connCfg, plLines, preEval] = await Promise.all([
        loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => ({})),
        loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => ({})),
        fetchAllPages_(() =>
          sb
            .from("accounting_pl_lines")
            .select("source_tab, sheet_row_num, row_kind, account_name, monthly_amounts")
            .eq("client_id", ctx.clientId)
            .eq("source_tab", "PLFromApp")
            .order("sheet_row_num", { ascending: true })
        ).catch(() => []),
        evaluateClientAccountingCrossCheck(ctx, { includeYear0: false, nowDate, supabase: sb }),
      ]);

      const tool = String(tki?.accounting_tool || preEval?.accountingTool || "None").trim();
      item.accountingTool = tool;
      const hasSupportedTool = isSupportedAccountingTool(tool);
      if (!hasSupportedTool) {
        item.skipped = true;
        item.skipReason = "Unsupported or unlinked accounting tool";
        return item;
      }

      const closedCount = Number(preEval?.summary?.closedMonthsCount || 0);
      if (closedCount === 0 && (plLines || []).length > 0) {
        item.skipped = true;
        item.skipReason = "No closed historical months marked Actual";
        return item;
      }

      const plAnomaly = detectPlFromAppAnomalies_(plLines, /** @type {any} */ (connCfg)?.pl_headers || [], {
        latestClosedYm: preEval?.latestClosedYm || "",
        currentLondonYm,
      });
      const isForcedPl =
        forcePlSet.has(String(cl.id || "").toLowerCase()) ||
        forcePlSet.has(String(cl.client_name || "").toLowerCase());

      if (plAnomaly.needsRefresh || isForcedPl) {
        item.plReasons = isForcedPl && plAnomaly.reasons.length === 0 ? ["Forced P&L refresh"] : plAnomaly.reasons;
        /** @type {any} */
        const plRes = await pullNativeProfitAndLoss(ctx, { persistToDb: true, nowDate }).catch((e) => ({
          success: false,
          lastError: e?.message || String(e),
        }));
        if (plRes?.success) {
          item.plRefreshed = true;
        } else {
          item.warnings.push(`P&L refresh failed: ${plRes?.lastError || plRes?.error || "Unknown error"}`);
        }
      }

      const bsCoverage = Number(preEval?.summary?.bsCoverageCount || 0);
      if (forceBs || bsCoverage < closedCount) {
        /** @type {any} */
        const bsRes = await pullNativeBalanceSheetSnapshots(ctx, {
          persistToDb: true,
          force: true,
          includeYear0: false,
          nowDate,
        }).catch((e) => ({
          success: false,
          lastError: e?.message || String(e),
        }));
        if (bsRes?.success) {
          item.bsRefreshed = true;
          item.bsSnapshotsCount = Number(bsRes.snapshotsCount || 0);
        } else if (!bsRes?.skipped) {
          item.warnings.push(`Balance sheet refresh failed: ${bsRes?.lastError || bsRes?.reason || "Unknown error"}`);
        }
      }

      const midEval = item.plRefreshed
        ? await evaluateClientAccountingCrossCheck(ctx, { includeYear0: false, nowDate, supabase: sb })
        : preEval;
      const missingPlYms = (midEval?.months || []).filter((m) => !m.hasPl).map((m) => m.ym);
      if (missingPlYms.length > 0) {
        /** @type {any} */
        const histRes = await pullHistoricalMonthsProfitAndLossArchive(ctx, missingPlYms, {
          persistToDb: true,
        }).catch((e) => ({
          success: false,
          lastError: e?.message || String(e),
        }));
        if (histRes?.success) {
          item.historicalPlMonthsFetched = Array.isArray(histRes.fetchedMonths) ? histRes.fetchedMonths.length : 0;
        } else {
          item.warnings.push(`Historical P&L archive failed: ${histRes?.lastError || "Unknown error"}`);
        }
      }
    } catch (err) {
      item.error = err?.message || String(err);
      item.warnings.push(item.error);
    }
    return item;
  });

  const warnings = [];
  let clientsRefreshed = 0;
  let plRefreshedCount = 0;
  let bsRefreshedCount = 0;
  let totalBsSnapshots = 0;
  let totalHistoricalPlMonths = 0;

  for (const r of results) {
    if (r.plRefreshed || r.bsRefreshed || r.historicalPlMonthsFetched > 0) clientsRefreshed++;
    if (r.plRefreshed) plRefreshedCount++;
    if (r.bsRefreshed) bsRefreshedCount++;
    totalBsSnapshots += r.bsSnapshotsCount || 0;
    totalHistoricalPlMonths += r.historicalPlMonthsFetched || 0;
    for (const w of r.warnings || []) {
      warnings.push(`${r.clientName}: ${w}`);
    }
  }

  return {
    totalProcessed: results.length - deferredCount,
    totalEligible: results.length,
    partial: deferredCount > 0,
    deferredCount,
    clientsRefreshed,
    plRefreshedCount,
    bsRefreshedCount,
    totalBsSnapshots,
    totalHistoricalPlMonths,
    warnings,
    results,
  };
}

// ============================================================================
// ON-DEMAND LIVE ACCOUNTING NON-INVOICE REVENUE INSPECTOR
// ============================================================================

async function fetchJsonSafe_(doFetch, url, options, isRealFetch) {
  const maxRetries = 2;
  const maxTotalSleepMs = 12_000;
  let totalSleptMs = 0;
  let lastResp = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const opts = isRealFetch && !options.signal ? { ...options, signal: AbortSignal.timeout(12000) } : options;
    let resp = null;
    try {
      resp = await doFetch(url, opts);
    } catch (err) {
      if (attempt === maxRetries) throw err;
      const waitMs = Math.min(4000, 1000 * Math.pow(2, attempt));
      if (totalSleptMs + waitMs > maxTotalSleepMs) throw err;
      await new Promise((r) => setTimeout(r, waitMs));
      totalSleptMs += waitMs;
      continue;
    }
    lastResp = resp;
    const status = Number(resp.status || 0);
    if ((status === 429 || status === 502 || status === 503 || status === 504) && attempt < maxRetries) {
      let waitMs = Math.min(5000, 1200 * Math.pow(2, attempt));
      try {
        const ra = resp.headers?.get ? resp.headers.get("retry-after") : resp.headers?.["retry-after"];
        const sec = parseFloat(String(ra || "").trim());
        if (Number.isFinite(sec) && sec > 0) {
          waitMs = Math.min(8000, Math.max(500, Math.round(sec * 1000) + 250));
        }
      } catch { }
      if (totalSleptMs + waitMs <= maxTotalSleepMs) {
        await new Promise((r) => setTimeout(r, waitMs));
        totalSleptMs += waitMs;
        continue;
      }
    }
    break;
  }
  const resp = lastResp;
  const text = typeof resp?.text === "function" ? await resp.text() : "";
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  } else if (typeof resp?.json === "function") {
    data = await resp.json().catch(() => null);
  }
  return { ok: Boolean(resp?.ok), status: Number(resp?.status || 0), data };
}

/**
 * Inspects live Xero / QBO non-invoice revenue transactions (CreditNotes, ManualJournals,
 * direct RECEIVE bank transactions / SalesReceipts) and invoice lines coded outside P&L revenue
 * for a specific closed `YYYY-MM` month.
 */
export async function inspectAccountingNonInvoiceRevenueEntries(
  ctxOrClientId,
  { periodYm = undefined, supabase = null, fetchImpl = null, tokenOverride = null } = {}
) {
  const cleanYm = String(periodYm || "").trim();
  if (!/^\d{4}-\d{2}$/.test(cleanYm)) {
    throw new Error("Valid periodYm (YYYY-MM) is required.");
  }

  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  let ctx = null;
  if (ctxOrClientId && typeof ctxOrClientId === "object" && ctxOrClientId.clientId) {
    ctx = { clientId: ctxOrClientId.clientId, clientName: ctxOrClientId.clientName || "" };
  } else {
    const needle = String(ctxOrClientId || "").trim();
    if (!needle) throw new Error("clientId or clientName is required.");
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(needle);
    const { data: cl } = await sb
      .from("clients")
      .select("id, client_name")
      [isUuid ? "eq" : "ilike"](isUuid ? "id" : "client_name", isUuid ? needle : escapeIlikeLocal_(needle))
      .limit(1)
      .maybeSingle();
    if (!cl?.id) throw new Error("Client not found.");
    ctx = { clientId: cl.id, clientName: cl.client_name };
  }

  const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
  const ccAcctInvCols = p12Status.creditNoteMetaReady
    ? "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, credit_note_meta, payments, raw_row"
    : "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, payments, raw_row";
  const ccEmpCols = p12Status.employeesMetadataReady
    ? "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, metadata, raw_scalars, custom_formulas, field_formulas"
    : "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, raw_scalars, custom_formulas, field_formulas";
  const [tki, acctInvoices] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => ({})),
    fetchAllPages_(() =>
      sb
        .from("accounting_invoices")
        .select("id, external_id, invoice_number, contact_name, issue_date, status, invoice_type, sub_total, currency_code, currency_rate, record_kind, line_items")
        .eq("client_id", ctx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
    ).catch(() => []),
  ]);

  const safeTki = tki || {};
  const accountingTool = String(safeTki?.accounting_tool || "None").trim();
  const isQbTool = isQuickBooksAccountingTool(accountingTool);
  const isXeroTool = /^xero$/i.test(accountingTool);
  const isFreeAgentTool = /^freeagent$/i.test(accountingTool);
  const isSageTool = /^sage$/i.test(accountingTool);

  const syncedCnExtIds = new Set();
  const syncedCnMonthRefs = new Set();
  for (const ai of acctInvoices || []) {
    const st = String(ai.status || "").trim().toUpperCase();
    if (st === "DRAFT" || st === "DELETED" || st === "VOIDED" || st === "SUBMITTED") continue;
    const typeUpper = String(ai.invoice_type || "").trim().toUpperCase();
    const isCn = typeUpper === "ACCRECCREDIT" || typeUpper === "CREDITMEMO" || toNum_(ai.sub_total) < -0.004;
    if (!isCn) continue;
    if (ai.external_id) syncedCnExtIds.add(String(ai.external_id).trim());
    if (parseToYm_(ai.issue_date) === cleanYm) {
      const refUpper = String(ai.invoice_number || "").trim().toUpperCase();
      if (refUpper) {
        syncedCnMonthRefs.add(refUpper);
        syncedCnMonthRefs.add(refUpper.replace(/^CN[-_:\s]*/i, ""));
      }
    }
  }

  if (!isQbTool && !isXeroTool && !isFreeAgentTool && !isSageTool) {
    throw new Error("Client does not have a Xero, QuickBooks, FreeAgent, or Sage connection configured.");
  }

  const toolKey = isQbTool ? "quickbooks" : isFreeAgentTool ? "freeagent" : isSageTool ? "sage" : "xero";
  const accMap =
    safeTki?.accounting_category_mappings && typeof safeTki.accounting_category_mappings === "object"
      ? safeTki.accounting_category_mappings
      : {};
  const revSet = buildCategorySet_(accMap.revenue || []);
  const nonOpIncSet = buildCategorySet_(accMap.nonOperatingIncome || []);
  const ignoreSet = buildCategorySet_(accMap.ignore || []);

  const tokenRes = tokenOverride ? { status: 200, body: tokenOverride } : await resolveBrokerTokenInProcess(ctx, toolKey);
  const accessToken = tokenRes?.status === 200 ? tokenRes?.body?.accessToken : null;
  if (!accessToken) {
    throw new Error(`Accounting OAuth token unavailable for ${accountingTool} (${tokenRes?.status || "error"}).`);
  }

  const isRealFetch = !fetchImpl;
  const doFetch = fetchImpl || fetch;
  const firstDay = `${cleanYm}-01`;
  const lastDay = lastDayOfYm_(cleanYm);
  const [yrStr, moStr, ddStr] = lastDay.split("-");
  const yr = Number(yrStr);
  const mo = Number(moStr);
  const lastDd = Number(ddStr);

  const entries = [];
  const warnings = [];
  const revCodeMap = createSafeMap_();
  const revIdSet = new Set();

  if (isXeroTool) {
    const tenantId = String(safeTki?.key_info_extra?.xeroTenantId || safeTki?.xero_tenant_id || tokenRes?.body?.tenantId || "").trim();
    if (!tenantId) throw new Error("Missing Xero Tenant ID.");

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "xero-tenant-id": tenantId,
      Accept: "application/json",
    };

    const dateFilter = `Date%3e%3dDateTime(${yr},${mo},1)%20AND%20Date%3c%3dDateTime(${yr},${mo},${lastDd})`;
    const fetchXeroPagedList_ = async (baseUrl, listKey, maxPages = 20) => {
      const items = [];
      let lastResp = { ok: true, status: 200 };
      for (let page = 1; page <= maxPages; page++) {
        const sep = baseUrl.includes("?") ? "&" : "?";
        const resp = await fetchJsonSafe_(
          doFetch,
          `${baseUrl}${sep}page=${page}`,
          { method: "GET", headers, redirect: "manual" },
          isRealFetch
        );
        lastResp = resp;
        if (!resp.ok) {
          if (page === 1) return { ok: false, status: resp.status, items: [] };
          warnings.push(`${listKey} pagination stopped on page ${page} (HTTP ${resp.status})`);
          break;
        }
        const batch = Array.isArray(resp.data?.[listKey]) ? resp.data[listKey] : [];
        items.push(...batch);
        if (batch.length < 100) break;
      }
      return { ok: true, status: lastResp.status || 200, items };
    };
    const [accResp, cnResp, mjResp, btResp] = await Promise.all([
      fetchJsonSafe_(
        doFetch,
        `https://api.xero.com/api.xro/2.0/Accounts?where=Class%3d%3d%22REVENUE%22`,
        { method: "GET", headers, redirect: "manual" },
        isRealFetch
      ),
      fetchXeroPagedList_(
        `https://api.xero.com/api.xro/2.0/CreditNotes?where=Type%3d%3d%22ACCRECCREDIT%22%20AND%20${dateFilter}&order=Date%20ASC`,
        "CreditNotes"
      ).then((r) => ({ ok: r.ok, status: r.status, data: { CreditNotes: r.items } })),
      fetchXeroPagedList_(
        `https://api.xero.com/api.xro/2.0/ManualJournals?where=Status%3d%3d%22POSTED%22%20AND%20${dateFilter}&order=Date%20ASC`,
        "ManualJournals"
      ).then((r) => ({ ok: r.ok, status: r.status, data: { ManualJournals: r.items } })),
      fetchXeroPagedList_(
        `https://api.xero.com/api.xro/2.0/BankTransactions?where=Type%3d%3d%22RECEIVE%22%20AND%20${dateFilter}&order=Date%20ASC`,
        "BankTransactions"
      ).then((r) => ({ ok: r.ok, status: r.status, data: { BankTransactions: r.items } })),
    ]);

    if (accResp.ok) {
      for (const acc of accResp.data?.Accounts || []) {
        const code = String(acc.Code || "").trim();
        const name = String(acc.Name || "").trim();
        if (code && name && !PROTOTYPE_KEYS.has(code)) revCodeMap[code] = name;
      }
    } else {
      warnings.push(`Chart of accounts returned HTTP ${accResp.status}`);
    }

    if (cnResp.ok) {
      for (const cn of cnResp.data?.CreditNotes || []) {
        const st = String(cn.Status || "").trim().toUpperCase();
        if (st === "VOIDED" || st === "DELETED" || st === "DRAFT") continue;
        const cnExtId = String(cn.CreditNoteID || "").trim();
        const cnRefUpper = String(cn.CreditNoteNumber || "").trim().toUpperCase();
        const cnStripped = cnRefUpper.replace(/^CN[-_:\s]*/i, "");
        if (
          (cnExtId && syncedCnExtIds.has(cnExtId)) ||
          (cnRefUpper && syncedCnMonthRefs.has(cnRefUpper)) ||
          (cnStripped && syncedCnMonthRefs.has(cnStripped))
        ) {
          continue;
        }
        const rate = parseFloat(cn.CurrencyRate);
        const homeSub = convertInvoiceAmountToHome_(cn.SubTotal, { currency_rate: Number.isFinite(rate) && rate > 0 ? rate : 1 }, false);
        const plEffect = round2_(-homeSub);
        if (Math.abs(plEffect) < 0.005) continue;
        const allocInvs = (cn.Allocations || []).map((a) => a?.Invoice?.InvoiceNumber).filter(Boolean);
        const lineDesc = String(cn.LineItems?.[0]?.Description || "").trim();
        entries.push({
          date: parseToIsoDate_(cn.DateString || cn.Date) || firstDay,
          type: "Credit note",
          reference: String(cn.CreditNoteNumber || "").trim() || "Credit note",
          contactOrNarration: String(cn.Contact?.Name || "").trim() || "Customer credit note",
          accountName: String(cn.LineItems?.[0]?.AccountCode ? revCodeMap[cn.LineItems[0].AccountCode] || cn.LineItems[0].AccountCode : "Sales").trim(),
          description: allocInvs.length > 0 ? `Applied to ${allocInvs.join(", ")}` : lineDesc.slice(0, 140),
          amount: plEffect,
        });
      }
    } else {
      warnings.push(`Credit notes returned HTTP ${cnResp.status}`);
    }

    if (mjResp.ok) {
      for (const mj of mjResp.data?.ManualJournals || []) {
        if (String(mj.Status || "").trim().toUpperCase() !== "POSTED") continue;
        const dt = parseToIsoDate_(mj.DateString || mj.Date) || firstDay;
        for (const line of mj.JournalLines || []) {
          const ac = String(line.AccountCode || "").trim();
          const accName = String(line.AccountName || (ac && !PROTOTYPE_KEYS.has(ac) ? revCodeMap[ac] : "") || "").trim();
          const isRevCode = ac && !PROTOTYPE_KEYS.has(ac) && Boolean(revCodeMap[ac]);
          const isRevName = accName && matchesCategorySet_(accName, revSet);
          if (!isRevCode && !isRevName) continue;
          if (accName && (matchesCategorySet_(accName, nonOpIncSet) || matchesCategorySet_(accName, ignoreSet))) continue;
          const plEffect = round2_(-toNum_(line.LineAmount));
          if (Math.abs(plEffect) < 0.005) continue;
          entries.push({
            date: dt,
            type: "Manual journal",
            reference: String(mj.ManualJournalID || "").slice(0, 8),
            contactOrNarration: String(mj.Narration || "Manual journal").trim(),
            accountName: accName || ac,
            description: String(line.Description || "").trim().slice(0, 140),
            amount: plEffect,
          });
        }
      }
    } else if (mjResp.status === 401 || mjResp.status === 403) {
      warnings.push("Xero token lacks journal read scope (accounting.journals.read) — manual journals skipped");
    } else {
      warnings.push(`Manual journals returned HTTP ${mjResp.status}`);
    }

    if (btResp.ok) {
      for (const bt of btResp.data?.BankTransactions || []) {
        const st = String(bt.Status || "").trim().toUpperCase();
        if (st === "DELETED" || st === "VOIDED") continue;
        const dt = parseToIsoDate_(bt.DateString || bt.Date) || firstDay;
        const rate = parseFloat(bt.CurrencyRate);
        const rateObj = { currency_rate: Number.isFinite(rate) && rate > 0 ? rate : 1 };
        const isInclusive = String(bt.LineAmountTypes || "").trim().toLowerCase() === "inclusive";
        for (const li of bt.LineItems || []) {
          const ac = String(li.AccountCode || "").trim();
          const accName = String(ac && !PROTOTYPE_KEYS.has(ac) ? revCodeMap[ac] : "").trim();
          const isRevCode = ac && !PROTOTYPE_KEYS.has(ac) && Boolean(revCodeMap[ac]);
          const isRevName = accName && matchesCategorySet_(accName, revSet);
          if (!isRevCode && !isRevName) continue;
          if (accName && (matchesCategorySet_(accName, nonOpIncSet) || matchesCategorySet_(accName, ignoreSet))) continue;
          const rawNet = isInclusive ? toNum_(li.LineAmount) - toNum_(li.TaxAmount) : toNum_(li.LineAmount);
          const plEffect = convertInvoiceAmountToHome_(rawNet, rateObj, false);
          if (Math.abs(plEffect) < 0.005) continue;
          entries.push({
            date: dt,
            type: "Direct bank receipt",
            reference: String(bt.Reference || "").trim() || "Bank receive",
            contactOrNarration: String(bt.Contact?.Name || "Bank receipt").trim(),
            accountName: accName || ac,
            description: String(li.Description || "").trim().slice(0, 140),
            amount: plEffect,
          });
        }
      }
    } else {
      warnings.push(`Bank transactions returned HTTP ${btResp.status}`);
    }
  } else if (isQbTool) {
    const rawRealmId = String(safeTki?.key_info_extra?.qbRealmId || safeTki?.qb_realm_id || tokenRes?.body?.realmId || "").trim();
    const realmId = assertValidQBRealmId(rawRealmId);
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    };
    const qbQuery = (sql) =>
      fetchJsonSafe_(
        doFetch,
        `https://quickbooks.api.intuit.com/v3/company/${realmId}/query?query=${encodeURIComponent(sql)}&minorversion=65`,
        { method: "GET", headers, redirect: "manual" },
        isRealFetch
      );

    const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
  const ccAcctInvCols = p12Status.creditNoteMetaReady
    ? "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, credit_note_meta, payments, raw_row"
    : "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, payments, raw_row";
  const ccEmpCols = p12Status.employeesMetadataReady
    ? "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, metadata, raw_scalars, custom_formulas, field_formulas"
    : "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, raw_scalars, custom_formulas, field_formulas";
  const [accResp, cmResp, srResp, jeResp] = await Promise.all([
      qbQuery(`SELECT Id, Name, AccountType FROM Account WHERE AccountType IN ('Income', 'Other Income') MAXRESULTS 500`),
      qbQuery(`SELECT * FROM CreditMemo WHERE TxnDate >= '${firstDay}' AND TxnDate <= '${lastDay}' MAXRESULTS 500`),
      qbQuery(`SELECT * FROM SalesReceipt WHERE TxnDate >= '${firstDay}' AND TxnDate <= '${lastDay}' MAXRESULTS 500`),
      qbQuery(`SELECT * FROM JournalEntry WHERE TxnDate >= '${firstDay}' AND TxnDate <= '${lastDay}' MAXRESULTS 500`),
    ]);

    if (accResp.ok) {
      for (const acc of accResp.data?.QueryResponse?.Account || []) {
        const idStr = String(acc.Id || "").trim();
        const name = String(acc.Name || "").trim();
        if (idStr && name && !PROTOTYPE_KEYS.has(idStr)) {
          revCodeMap[idStr] = name;
          if (String(acc.AccountType || "").trim() === "Income" && !matchesCategorySet_(name, nonOpIncSet) && !matchesCategorySet_(name, ignoreSet)) {
            revIdSet.add(idStr);
          }
        }
      }
    } else {
      warnings.push(`QBO Accounts query returned HTTP ${accResp.status}`);
    }

    if (cmResp.ok) {
      for (const cm of cmResp.data?.QueryResponse?.CreditMemo || []) {
        const cmId = String(cm.Id || "").trim();
        const cmExtId = cmId ? `CM-${cmId}` : "";
        const cmRefUpper = String(cm.DocNumber || "").trim().toUpperCase();
        const cmStripped = cmRefUpper.replace(/^CN[-_:\s]*/i, "");
        if (
          (cmExtId && syncedCnExtIds.has(cmExtId)) ||
          (cmId && syncedCnExtIds.has(cmId)) ||
          (cmRefUpper && syncedCnMonthRefs.has(cmRefUpper)) ||
          (cmStripped && syncedCnMonthRefs.has(cmStripped))
        ) {
          continue;
        }
        const rate = parseFloat(cm.ExchangeRate);
        const homeAmt = convertInvoiceAmountToHome_(cm.TotalAmt, { currency_rate: Number.isFinite(rate) && rate > 0 ? rate : 1 }, true);
        const netExTax = round2_(-(homeAmt - convertInvoiceAmountToHome_(cm.TxnTaxDetail?.TotalTax || 0, { currency_rate: Number.isFinite(rate) && rate > 0 ? rate : 1 }, true)));
        if (Math.abs(netExTax) < 0.005) continue;
        entries.push({
          date: String(cm.TxnDate || firstDay),
          type: "Credit memo",
          reference: String(cm.DocNumber || "").trim() || "Credit memo",
          contactOrNarration: String(cm.CustomerRef?.name || "Customer credit memo").trim(),
          accountName: "Income",
          description: String(cm.CustomerMemo?.value || cm.Line?.[0]?.Description || "").trim().slice(0, 140),
          amount: netExTax,
        });
      }
    } else {
      warnings.push(`QBO CreditMemos query returned HTTP ${cmResp.status}`);
    }

    if (srResp.ok) {
      for (const sr of srResp.data?.QueryResponse?.SalesReceipt || []) {
        const rate = parseFloat(sr.ExchangeRate);
        const homeAmt = convertInvoiceAmountToHome_(sr.TotalAmt, { currency_rate: Number.isFinite(rate) && rate > 0 ? rate : 1 }, true);
        const netExTax = round2_(homeAmt - convertInvoiceAmountToHome_(sr.TxnTaxDetail?.TotalTax || 0, { currency_rate: Number.isFinite(rate) && rate > 0 ? rate : 1 }, true));
        if (Math.abs(netExTax) < 0.005) continue;
        entries.push({
          date: String(sr.TxnDate || firstDay),
          type: "Sales receipt",
          reference: String(sr.DocNumber || "").trim() || "Sales receipt",
          contactOrNarration: String(sr.CustomerRef?.name || "Sales receipt").trim(),
          accountName: "Income",
          description: String(sr.Line?.[0]?.Description || "").trim().slice(0, 140),
          amount: netExTax,
        });
      }
    } else {
      warnings.push(`QBO SalesReceipts query returned HTTP ${srResp.status}`);
    }

    if (jeResp.ok) {
      for (const je of jeResp.data?.QueryResponse?.JournalEntry || []) {
        const rate = parseFloat(je.ExchangeRate);
        const rateObj = { currency_rate: Number.isFinite(rate) && rate > 0 ? rate : 1 };
        for (const line of je.Line || []) {
          const det = line.JournalEntryLineDetail;
          if (!det) continue;
          const accId = String(det.AccountRef?.value || "").trim();
          const accName = String(det.AccountRef?.name || (accId && !PROTOTYPE_KEYS.has(accId) ? revCodeMap[accId] : "") || "").trim();
          if (!revIdSet.has(accId) && !(accName && matchesCategorySet_(accName, revSet))) continue;
          const sign = String(det.PostingType || "").toLowerCase() === "credit" ? 1 : -1;
          const plEffect = round2_(sign * convertInvoiceAmountToHome_(line.Amount, rateObj, true));
          if (Math.abs(plEffect) < 0.005) continue;
          entries.push({
            date: String(je.TxnDate || firstDay),
            type: "Manual journal",
            reference: String(je.DocNumber || je.Id || "").trim(),
            contactOrNarration: String(je.PrivateNote || "Journal entry").trim(),
            accountName: accName || accId,
            description: String(line.Description || "").trim().slice(0, 140),
            amount: plEffect,
          });
        }
      }
    } else {
      warnings.push(`QBO JournalEntry query returned HTTP ${jeResp.status}`);
    }
  } else if (isFreeAgentTool) {
    const [catData, creditNotes, journalSets] = await Promise.all([
      fetchFreeAgentCategories(accessToken, { fetchImpl: isRealFetch ? null : doFetch }).catch(() => null),
      fetchFreeAgentPaginated_({
        pathOrUrl: `/credit_notes?from_date=${encodeURIComponent(firstDay)}&to_date=${encodeURIComponent(lastDay)}`,
        accessToken,
        collectionKey: "credit_notes",
        label: "FreeAgent CrossCheck CreditNotes",
        fetchImpl: isRealFetch ? null : doFetch,
      }).catch((err) => {
        warnings.push(`FreeAgent credit notes query failed: ${err?.message || err}`);
        return [];
      }),
      fetchFreeAgentPaginated_({
        pathOrUrl: `/journal_sets?from_date=${encodeURIComponent(firstDay)}&to_date=${encodeURIComponent(lastDay)}`,
        accessToken,
        collectionKey: "journal_sets",
        label: "FreeAgent CrossCheck Journals",
        fetchImpl: isRealFetch ? null : doFetch,
      }).catch((err) => {
        warnings.push(`FreeAgent journal sets query failed: ${err?.message || err}`);
        return [];
      }),
    ]);

    for (const c of catData?.all || []) {
      const code = String(c.displayCode || c.code || "").trim();
      const name = String(c.name || "").trim();
      if (code && name && !PROTOTYPE_KEYS.has(code)) {
        revCodeMap[code] = name;
        if (c.group === "INCOME" && !matchesCategorySet_(name, nonOpIncSet) && !matchesCategorySet_(name, ignoreSet)) {
          revIdSet.add(code);
        }
      }
    }

    for (const cn of creditNotes || []) {
      const faCnStatus = String(cn?.status || "").trim().toUpperCase();
      if (faCnStatus === "DRAFT" || faCnStatus === "VOID" || faCnStatus === "VOIDED" || faCnStatus === "DELETED" || faCnStatus === "CANCELLED") {
        continue;
      }
      const cnId = extractFreeAgentIdFromUrl(cn?.url);
      const cnExtId = cnId ? `FA-CN-${cnId}` : "";
      const cnRefUpper = String(cn?.reference || "").trim().toUpperCase();
      const cnStripped = cnRefUpper.replace(/^CN[-_:\s]*/i, "");
      if (
        (cnExtId && syncedCnExtIds.has(cnExtId)) ||
        (cnRefUpper && syncedCnMonthRefs.has(cnRefUpper)) ||
        (cnStripped && syncedCnMonthRefs.has(cnStripped))
      ) {
        continue;
      }
      const faRate = parseFloat(String(cn?.exchange_rate ?? 1));
      const mult = Number.isFinite(faRate) && faRate > 0 ? faRate : 1;
      const netExTax = round2_(-Math.abs((Number(cn?.net_value) || 0) * mult));
      if (Math.abs(netExTax) < 0.005) continue;
      entries.push({
        date: String(cn?.dated_on || firstDay).slice(0, 10),
        type: "Credit note",
        reference: String(cn?.reference || `CN-${cnId}`).trim() || "Credit note",
        contactOrNarration: String(cn?.contact_name || "Customer credit note").trim(),
        accountName: "Income",
        description: String(cn?.comments || "").trim().slice(0, 140),
        amount: netExTax,
      });
    }

    for (const js of journalSets || []) {
      const jnlId = extractFreeAgentIdFromUrl(js?.url);
      const txnDate = String(js?.dated_on || firstDay).slice(0, 10);
      for (const je of js?.journal_entries || []) {
        const catEntry = je?.category ? catData?.byUrl?.get(String(je.category).trim()) : null;
        if (!catEntry || catEntry.group !== "INCOME") continue;
        if (!revIdSet.has(catEntry.displayCode) && !matchesCategorySet_(catEntry.name, revSet)) continue;
        // FreeAgent journal_entries debit_value: negative = credit (income +), positive = debit (income -)
        const debitVal = Number(je?.debit_value) || 0;
        const plEffect = round2_(-debitVal);
        if (Math.abs(plEffect) < 0.005) continue;
        entries.push({
          date: txnDate,
          type: "Manual journal",
          reference: `JNL-${jnlId}`,
          contactOrNarration: String(js?.description || "Journal set").trim(),
          accountName: catEntry.displayName || catEntry.name,
          description: String(je?.description || js?.description || "").trim().slice(0, 140),
          amount: plEffect,
        });
      }
    }
  } else if (isSageTool) {
    const bizId = String(safeTki?.key_info_extra?.sageBusinessId || tokenRes?.body?.tenantId || "").trim();
    const [ledgerData, creditNotes, journalList] = await Promise.all([
      fetchSageLedgerAccounts(accessToken, { businessId: bizId, fetchImpl: isRealFetch ? null : doFetch }).catch(() => null),
      fetchSagePaginated_({
        pathOrUrl: `/sales_credit_notes?from_date=${encodeURIComponent(firstDay)}&to_date=${encodeURIComponent(lastDay)}&attributes=all`,
        accessToken,
        businessId: bizId,
        label: "Sage CrossCheck CreditNotes",
        fetchImpl: isRealFetch ? null : doFetch,
      }).catch((err) => {
        warnings.push(`Sage credit notes query failed: ${err?.message || err}`);
        return [];
      }),
      fetchSagePaginated_({
        pathOrUrl: `/journals?from_date=${encodeURIComponent(firstDay)}&to_date=${encodeURIComponent(lastDay)}&attributes=all`,
        accessToken,
        businessId: bizId,
        label: "Sage CrossCheck Journals",
        fetchImpl: isRealFetch ? null : doFetch,
      }).catch((err) => {
        warnings.push(`Sage journals query failed: ${err?.message || err}`);
        return [];
      }),
    ]);

    for (const c of ledgerData?.all || []) {
      const code = String(c.displayCode || c.code || "").trim();
      const name = String(c.name || "").trim();
      if (code && name && !PROTOTYPE_KEYS.has(code)) {
        revCodeMap[code] = name;
        if (c.group === "INCOME" && !matchesCategorySet_(name, nonOpIncSet) && !matchesCategorySet_(name, ignoreSet)) {
          revIdSet.add(code);
        }
      }
    }

    for (const cn of creditNotes || []) {
      const sageCnStatus = String(cn?.status?.id || cn?.status || "").trim().toUpperCase();
      if (sageCnStatus === "DRAFT" || sageCnStatus === "VOID" || sageCnStatus === "VOIDED" || sageCnStatus === "DELETED" || sageCnStatus === "PROFORMA") {
        continue;
      }
      const cnId = String(cn?.id || "").trim();
      const cnExtId = cnId ? `SAGE-CN-${cnId}` : "";
      const cnRefUpper = String(cn?.credit_note_number || cn?.displayed_as || "").trim().toUpperCase();
      const cnStripped = cnRefUpper.replace(/^CN[-_:\s]*/i, "");
      if (
        (cnExtId && syncedCnExtIds.has(cnExtId)) ||
        (cnRefUpper && syncedCnMonthRefs.has(cnRefUpper)) ||
        (cnStripped && syncedCnMonthRefs.has(cnStripped))
      ) {
        continue;
      }
      const canonicalRate = toCanonicalForeignPerHomeRateFromSage(cn?.exchange_rate, cn?.inverse_exchange_rate);
      const netExTax = round2_(-Math.abs(Number(cn?.base_currency_net_amount ?? ((Number(cn?.net_amount) || 0) / canonicalRate)) || 0));
      if (Math.abs(netExTax) < 0.005) continue;
      entries.push({
        date: String(cn?.date || firstDay).slice(0, 10),
        type: "Credit note",
        reference: String(cn?.credit_note_number || `CN-${cnId}`).trim(),
        contactOrNarration: String(cn?.contact_name || cn?.contact?.displayed_as || "Customer credit note").trim(),
        accountName: "Income",
        description: String(cn?.reference || "").trim().slice(0, 140),
        amount: netExTax,
      });
    }

    for (const jnl of journalList || []) {
      const jnlId = String(jnl?.id || "").trim();
      const txnDate = String(jnl?.date || firstDay).slice(0, 10);
      for (const jl of jnl?.journal_lines || []) {
        const laId = String(jl?.ledger_account?.id || jl?.ledger_account_id || "").trim();
        const laEntry = laId ? ledgerData?.byId?.get(laId) : null;
        if (!laEntry || laEntry.group !== "INCOME") continue;
        if (!revIdSet.has(laEntry.displayCode) && !matchesCategorySet_(laEntry.name, revSet)) continue;
        // Credit increases income (+), debit reduces income (-)
        const plEffect = round2_((Number(jl?.credit) || 0) - (Number(jl?.debit) || 0));
        if (Math.abs(plEffect) < 0.005) continue;
        entries.push({
          date: txnDate,
          type: "Manual journal",
          reference: String(jnl?.reference || `JNL-${jnlId}`).trim(),
          contactOrNarration: String(jnl?.description || "Journal").trim(),
          accountName: laEntry.displayName || laEntry.name,
          description: String(jl?.details || jnl?.description || "").trim().slice(0, 140),
          amount: plEffect,
        });
      }
    }
  }

  // Flag stored accounting_invoices in this month coded to non-operating / ignored accounts
  const hasRevCodeCatalog = Object.keys(revCodeMap).length > 0;
  for (const ai of acctInvoices || []) {
    const st = String(ai.status || "").trim().toUpperCase();
    if (st === "DRAFT" || st === "DELETED" || st === "VOIDED" || st === "SUBMITTED") continue;
    const invYm = parseToYm_(ai.issue_date);
    if (invYm !== cleanYm) continue;
    const signedVal = signedAcctInvAmount_(1, ai);
    const items = Array.isArray(ai.line_items) ? ai.line_items : [];
    for (const li of items) {
      const ac = String(li?.ac || "").trim();
      const an = String(li?.an || (ac && !PROTOTYPE_KEYS.has(ac) ? revCodeMap[ac] : "") || "").trim();
      if (!an && !ac) continue;
      // Match parseAccountingPlByYm precedence: explicit `revenue` mapping wins over `ignore` section labels (e.g. "Sales")
      const isExplicitRev = Boolean(an && matchesCategorySet_(an, revSet));
      if (isExplicitRev) continue;
      const isExplicitExcluded = Boolean(an && (matchesCategorySet_(an, nonOpIncSet) || matchesCategorySet_(an, ignoreSet)));
      const isNonRevAccountCode = Boolean(hasRevCodeCatalog && ac && !PROTOTYPE_KEYS.has(ac) && !revCodeMap[ac]);
      if (!isExplicitExcluded && !isNonRevAccountCode) continue;
      const plExclusion = round2_(-signedVal * convertInvoiceAmountToHome_(li?.a, ai, isQbTool));
      if (Math.abs(plExclusion) < 0.005) continue;
      entries.push({
        date: parseToIsoDate_(ai.issue_date) || firstDay,
        type: "Invoice coded outside P&L revenue",
        reference: String(ai.invoice_number || "").trim() || "(No number)",
        contactOrNarration: String(ai.contact_name || "").trim(),
        accountName: an || ac,
        description: String(li?.d || "").trim().slice(0, 140),
        amount: plExclusion,
      });
    }
  }

  entries.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));

  return {
    success: true,
    tool: accountingTool,
    periodYm: cleanYm,
    entries,
    entriesTotal: round2_(entries.reduce((s, e) => s + e.amount, 0)),
    warnings,
  };
}
