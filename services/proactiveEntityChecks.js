/**
 * ============================================================================
 * PULSE PHASE 12 STAGE 1B: PURE RELATIONAL ENTITY PROACTIVE CHECKS ENGINE
 * ============================================================================
 * Evaluates all 21 remaining proactive checks and placeholder liveness checks
 * directly over typed relational Postgres entities (`pulse_jobs`,
 * `pulse_job_invoices`, `pulse_job_expenses`, `pulse_retainer_periods`,
 * `pulse_retainer_series`, `pulse_outgoing_items`, `pulse_contractor_entries`,
 * `pulse_employees`, `accounting_invoices`, `accounting_pl_lines`,
 * `pulse_automation_logs`, `pulse_master_sync_configs.script_properties`,
 * `tenant_key_info`) with ZERO 2D sparse grid projection and ZERO legacy
 * row/slot/3-FY caps (50 employees, 98 contractors, 99 expenses, 350 Outgoings
 * rows, 50 P&L quarantine rows, 350 PLFromApp rows, 3 slots/row, 36 months).
 *
 * Strictly 100% verbatim business logic parity with `proactiveChecks.js`
 * (`AGENTS.md` Rules 13, 14, 15).
 * ============================================================================
 */

import {
  isPlaceholderInvoice,
  isDraftInvoice,
  classifyRevenueMismatchInvoiceSlot,
  isPlaceholderExpense,
  isDraftExpense,
  toSheetDateFormat,
  toInputDateFormat,
  parseVariableRetainerTag,
  computeInclusiveRetainerMonths,
  isNoEndDateSentinel,
  resolveFixedRetainerPeriodTargetDirectCosts,
  resolveFixedRetainerPeriodTargetRevenue,
  resolveFixedRetainerPeriodRevenueOverride,
  DEFAULT_POST_MONTH_END_ALERT_DAYS,
  parsePostMonthEndAlertDays,
  buildAllocatedInvoiceRefVariants,
  matchesAllocatedInvoiceRef,
} from "../utils/helpers.js";
import { extractCreditNoteMetaFromInvoiceRow } from "./phase12SchemaStatus.js";
import { colIndexToLetter } from "./sheetUtils.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import { buildPhase8PlacedJobsList_ } from "./relationalJobsService.js";
import { computeFyCalendar } from "./tenantKeyInfoService.js";
import { colIdxToLetter, parseSalaryCellNum_ } from "./salariesService.js";
import { getEomPayrollRunTargetMonthsForClient_ } from "./eomTools.js";
import { detectPLSectionForAccount } from "./plQuarantineService.js";
import { serialToDate } from "./utils/sheetValueUtils.js";
import { parseSheetDate } from "../utils/helpers.js";
import { classifyRetroactiveOutgoingsYeJournalLink } from "../utils/yeJournalHelpers.js";
import { computeFixedRetainerPeriodRecognitionSnapshot_ } from "../utils/proactiveFinancialImpact.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/proactiveEntityChecks.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_IDX_BY_SHORT = Object.freeze({
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
});
const SALARIES_SUBCOL_KEYS = Object.freeze([
  "salary",
  "ee_nic",
  "er_nic",
  "student_loan",
  "ee_pension",
  "er_pension",
  "paye",
]);
const NUMERIC_JOB_SCALAR_COLS = new Set([8, 9, 10, 16, 17, 19, 32, 33, 39]);

// ---------------------------------------------------------------------------
// Shared Pure Helpers (100% verbatim match with proactiveChecks.js)
// ---------------------------------------------------------------------------

function isNonEmptyVal_(v) {
  return v !== "" && v !== null && v !== undefined;
}

function hasValStr_(v) {
  return v !== "" && v !== null && v !== undefined && String(v).trim() !== "";
}

function formatAccountingToolName_(rawTool) {
  const s = String(rawTool || "").trim();
  if (!s || /^none$/i.test(s) || /^n\/a$/i.test(s)) return "your accounting system";
  if (/xero/i.test(s)) return "Xero";
  if (/quickbooks|qbo/i.test(s)) return "QuickBooks";
  if (/freeagent/i.test(s)) return "FreeAgent";
  return s;
}

function parseConfirmedDate_(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;

  if (typeof val === "number" && Number.isFinite(val)) {
    const utc = new Date(Math.round((val - 25569) * 86400 * 1000));
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }

  const s = String(val).trim();
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * 86400 * 1000));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const mIdx = MONTH_IDX_BY_SHORT[m[2].toLowerCase()];
    if (mIdx !== undefined) {
      const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
      return new Date(yr, mIdx, parseInt(m[1], 10));
    }
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function parseMoney_(val) {
  if (val === "" || val === null || val === undefined) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const n = parseFloat(String(val).replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function hasNonZeroMoney_(val) {
  if (val === undefined || val === null || val === "") return false;
  if (typeof val === "number") return Number.isFinite(val) && Math.abs(val) > 0.001;
  const s = String(val).trim();
  if (!s) return false;
  const n = parseFloat(s.replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) && Math.abs(n) > 0.001;
}

function fmtDateShort_(d) {
  if (!d || isNaN(d.getTime())) return "";
  return `${d.getDate()}-${MONTHS_SHORT[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

function formatYmLabel_(ym) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return String(ym || "");
  const yr = parseInt(ym.slice(0, 4), 10);
  const mo = parseInt(ym.slice(5, 7), 10) - 1;
  if (mo < 0 || mo > 11) return String(ym);
  return `${MONTHS_SHORT[mo]} ${String(yr).slice(-2)}`;
}

function parseYmFromHeaderLabel_(rawHdr) {
  if (rawHdr === null || rawHdr === undefined || rawHdr === "") return "";
  if (typeof rawHdr === "number" && Number.isFinite(rawHdr) && rawHdr > 20000 && rawHdr < 100000) {
    const dt = serialToDate(rawHdr);
    if (dt && !Number.isNaN(dt.getTime())) {
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(rawHdr).trim();
  if (/^\d{4}-\d{2}/.test(s)) return s.slice(0, 7);
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ser = parseFloat(s);
    if (ser > 20000 && ser < 100000) {
      const dt = serialToDate(ser);
      if (dt && !Number.isNaN(dt.getTime())) {
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }
  const m = s.match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s'-]*(\d{2,4})$/i);
  if (m) {
    const mIdx = MONTH_IDX_BY_SHORT[m[1].toLowerCase().slice(0, 3)];
    const yr = m[2].length === 2 ? `20${m[2]}` : m[2];
    if (mIdx !== undefined) return `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
  }
  return "";
}

function normalizePersonName_(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDeliveryFraction_(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === "") return 1;
  if (typeof rawVal === "number") {
    return rawVal > 1 ? rawVal / 100 : Math.max(0, rawVal);
  }
  const s = String(rawVal).trim();
  const n = parseSalaryCellNum_(s.replace("%", ""));
  if (s.includes("%") || n > 1) return Math.max(0, n / 100);
  return Math.max(0, n);
}

function buildStableJobKey_(clientNameRow, jobName, projectCode, startVal, endVal) {
  const base =
    String(clientNameRow || "").trim().toLowerCase() +
    "|" +
    String(jobName || "").trim().toLowerCase();
  const code = String(projectCode || "").trim();
  if (code) return base + "|code:" + code.toLowerCase();
  const fmtPart = (v) => {
    if (!v) return "";
    const d = v instanceof Date ? v : parseConfirmedDate_(v);
    if (!d) return String(v).trim().toLowerCase();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  };
  return base + "|dates:" + fmtPart(startVal) + ":" + fmtPart(endVal);
}

function inferFrequency_(sortedDates) {
  if (sortedDates.length < 2) return 30;
  const gaps = [];
  for (let i = 1; i < sortedDates.length; i++) {
    gaps.push(Math.round((sortedDates[i].getTime() - sortedDates[i - 1].getTime()) / 86400000));
  }
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  const standards = [30, 60, 90, 180, 365];
  let closest = standards[0];
  let minDiff = Math.abs(median - standards[0]);
  for (let j = 1; j < standards.length; j++) {
    const diff = Math.abs(median - standards[j]);
    if (diff < minDiff) {
      minDiff = diff;
      closest = standards[j];
    }
  }
  return closest;
}

function isFixedRetainerJob_(jobEntity) {
  const jt = String(jobEntity.jobType || "").trim().toLowerCase();
  if (!jt.includes("retainer")) return false;
  return !parseVariableRetainerTag(jobEntity.unevenSplit);
}

function isVariableRetainerJob_(jobEntity) {
  const jt = String(jobEntity.jobType || "").trim().toLowerCase();
  if (!jt.includes("retainer")) return false;
  return Boolean(parseVariableRetainerTag(jobEntity.unevenSplit));
}

export const FX_RETAINER_TOLERANCE_PCT = 0.10;

/**
 * Normalizes a currency code or symbol string to an uppercase 3-letter ISO code.
 */
export function normalizeProactiveCurrencyCode_(raw, fallback = "GBP") {
  const s = String(raw ?? "").trim();
  if (!s) return fallback;
  const up = s.toUpperCase();
  if (up === "£" || up === "GBP" || /POUND/i.test(s)) return "GBP";
  if (up === "$" || up === "USD" || /US\s*DOLLAR/i.test(s)) return "USD";
  if (up === "€" || up === "EUR" || /EURO/i.test(s)) return "EUR";
  if (up === "CAD" || up === "C$" || up === "CA$") return "CAD";
  if (up === "AUD" || up === "A$" || up === "AU$") return "AUD";
  if (/^[A-Z]{3}$/.test(up)) return up;
  return fallback;
}

/**
 * Resolves the tenant's base accounting currency code from `sharedData`.
 */
export function resolveProactiveBaseCurrency_(sharedData) {
  return normalizeProactiveCurrencyCode_(
    sharedData?.baseCurrency ||
      sharedData?.relationalBundle?.tenantKeyInfo?.primary_currency ||
      sharedData?.relationalBundle?.tenantKeyInfo?.currency_symbol,
    "GBP"
  );
}

function stripInvoiceRefPrefix_(rawRef) {
  return String(rawRef ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(?:inv|si)[-\s#/_]*/i, "");
}

function addCurrencyToIndexMap_(map, key, code) {
  if (!key || !code || PROTOTYPE_KEYS.has(key)) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(code);
}

/**
 * Builds an invoice currency lookup index from relational `accounting_invoices`
 * (or legacy `invFromAppData` 2D grid rows when present).
 */
export function buildAccountingInvoiceCurrencyIndex_(sharedData) {
  const byId = new Map();
  const byContactExactRef = new Map();
  const byContactStrippedRef = new Map();
  const byExactRef = new Map();
  const byStrippedRef = new Map();

  const register_ = (id, contactName, invNum, currencyRaw) => {
    const code = normalizeProactiveCurrencyCode_(currencyRaw, "");
    if (!code) return;
    if (id) byId.set(String(id), code);
    const exactRef = String(invNum ?? "").trim().toLowerCase();
    if (!exactRef) return;
    const strippedRef = stripInvoiceRefPrefix_(exactRef);
    const contactNorm = String(contactName ?? "").trim().toLowerCase();
    if (contactNorm) {
      addCurrencyToIndexMap_(byContactExactRef, `${contactNorm}::${exactRef}`, code);
      if (strippedRef.length >= 2) {
        addCurrencyToIndexMap_(byContactStrippedRef, `${contactNorm}::${strippedRef}`, code);
      }
    }
    addCurrencyToIndexMap_(byExactRef, exactRef, code);
    if (strippedRef.length >= 2) {
      addCurrencyToIndexMap_(byStrippedRef, strippedRef, code);
    }
  };

  const relInvoices = Array.isArray(sharedData?.relationalBundle?.accountingInvoices)
    ? sharedData.relationalBundle.accountingInvoices
    : Array.isArray(sharedData?.accountingInvoices)
      ? sharedData.accountingInvoices
      : [];
  for (const row of relInvoices) {
    if (!row || typeof row !== "object") continue;
    const rawCurr =
      row.currency_code ??
      row.currencyCode ??
      (Array.isArray(row.raw_row) ? row.raw_row[16] : "");
    register_(row.id, row.contact_name ?? row.contactName, row.invoice_number ?? row.invoiceNumber, rawCurr);
  }

  const grid = Array.isArray(sharedData?.invFromAppData) ? sharedData.invFromAppData : [];
  if (grid.length > 1 && Array.isArray(grid[0])) {
    const normHdr = (h) => String(h ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    const hdrs = grid[0].map(normHdr);
    const findCol = (cands) => {
      for (const c of cands) {
        const idx = hdrs.indexOf(c);
        if (idx >= 0) return idx;
      }
      return -1;
    };
    const cContact = findCol(["contactname", "contact", "customer", "client"]);
    const cNum = findCol(["invoicenumber", "invoiceno", "number", "ref", "reference"]);
    const cCurr = findCol(["currencycode", "currency"]);
    if (cNum >= 0 && cCurr >= 0) {
      for (let i = 1; i < grid.length; i++) {
        const r = grid[i];
        if (!Array.isArray(r)) continue;
        register_(null, cContact >= 0 ? r[cContact] : "", r[cNum], r[cCurr]);
      }
    }
  }

  return {
    byId,
    byContactExactRef,
    byContactStrippedRef,
    byExactRef,
    byStrippedRef,
  };
}

/**
 * Returns true when at least one non-placeholder invoice in `invoices` resolves
 * to a foreign currency (`currencyCode !== baseCurrency`) in `fxIndex`.
 */
export function hasForeignCurrencyRetainerInvoice_(
  invoices = [],
  customerName = "",
  fxIndex = null,
  baseCurrency = "GBP"
) {
  if (!fxIndex || !Array.isArray(invoices) || invoices.length === 0) return false;
  const baseNorm = normalizeProactiveCurrencyCode_(baseCurrency, "GBP");
  const contactNorm = String(customerName ?? "").trim().toLowerCase();

  for (const inv of invoices) {
    if (!inv || typeof inv !== "object") continue;
    const amt = Number(inv.amountNum ?? parseMoney_(inv.amountRaw ?? inv.amount));
    if (!(Math.abs(amt) > 0.005)) continue;
    const refRaw = inv.invoiceRef ?? inv.invoice_ref ?? "";
    const statusRaw = inv.status ?? "";
    if (isPlaceholderInvoice(refRaw, statusRaw)) continue;

    let matchedCodes = null;
    const linkedId = inv.accountingInvoiceId || inv.accounting_invoice_id || null;
    if (linkedId && fxIndex.byId?.has(String(linkedId))) {
      matchedCodes = [fxIndex.byId.get(String(linkedId))];
    } else {
      const exactRef = String(refRaw).trim().toLowerCase();
      if (exactRef) {
        const strippedRef = stripInvoiceRefPrefix_(exactRef);
        if (contactNorm && fxIndex.byContactExactRef?.has(`${contactNorm}::${exactRef}`)) {
          matchedCodes = fxIndex.byContactExactRef.get(`${contactNorm}::${exactRef}`);
        } else if (
          contactNorm &&
          strippedRef.length >= 2 &&
          fxIndex.byContactStrippedRef?.has(`${contactNorm}::${strippedRef}`)
        ) {
          matchedCodes = fxIndex.byContactStrippedRef.get(`${contactNorm}::${strippedRef}`);
        } else if (fxIndex.byExactRef?.has(exactRef)) {
          matchedCodes = fxIndex.byExactRef.get(exactRef);
        } else if (strippedRef.length >= 2 && fxIndex.byStrippedRef?.has(strippedRef)) {
          matchedCodes = fxIndex.byStrippedRef.get(strippedRef);
        }
      }
    }

    if (matchedCodes) {
      for (const c of matchedCodes) {
        if (c && c !== baseNorm) return true;
      }
    }
  }
  return false;
}

/**
 * Returns true when a fixed-retainer period should be skipped by `revenue_mismatch`:
 *   1. The period has not started yet (`periodStartDate > today`), OR
 *   2. The period contains no Sent/Paid non-placeholder invoice and no due/overdue
 *      Draft invoice (`sendDate <= today` or missing `sendDate`).
 */
export function isFutureOrUnstartedDraftRetainerPeriod_(periodStartDate, invoices = [], today = new Date()) {
  if (periodStartDate instanceof Date && !isNaN(periodStartDate.getTime())) {
    if (periodStartDate > today) return true;
  }
  let hasActionableInvoice = false;
  for (const inv of Array.isArray(invoices) ? invoices : []) {
    if (!inv || typeof inv !== "object") continue;
    const amt = Number(inv.amountNum ?? parseMoney_(inv.amountRaw ?? inv.amount));
    if (!(amt > 0.005)) continue;
    const refRaw = String(inv.invoiceRef ?? inv.invoice_ref ?? "").trim();
    const statusRaw = String(inv.status ?? "").trim();
    if (isPlaceholderInvoice(refRaw, statusRaw)) continue;
    if (!isDraftInvoice(refRaw, statusRaw)) {
      hasActionableInvoice = true;
      break;
    }
    const sd = parseConfirmedDate_(inv.sendDateRaw ?? inv.send_date ?? "");
    if (!sd || sd <= today) {
      hasActionableInvoice = true;
      break;
    }
  }
  return !hasActionableInvoice;
}

// ---------------------------------------------------------------------------
// Typed Job, Child-Period, Invoice & Expense Entity Normalizer
// ---------------------------------------------------------------------------

function resolveJobScalar_(job, colIdx, scalarFallback) {
  const rawScalars =
    job?.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
  const k = String(colIdx);
  let val = "";
  if (Object.prototype.hasOwnProperty.call(rawScalars, k)) {
    val = rawScalars[k] ?? "";
  } else if (
    Object.prototype.hasOwnProperty.call(scalarFallback, colIdx) &&
    isNonEmptyVal_(scalarFallback[colIdx]) &&
    !((colIdx === 17 || colIdx === 32 || colIdx === 33) && Number(scalarFallback[colIdx]) === 0)
  ) {
    val = scalarFallback[colIdx];
  }
  if (
    NUMERIC_JOB_SCALAR_COLS.has(colIdx) &&
    typeof val === "string" &&
    /^\s*-?\d+(?:\.\d+)?\s*$/.test(val)
  ) {
    return Number(val);
  }
  return val;
}

function normalizeInvoiceEntity_(inv, rowOffset, slotIndex, baseRow) {
  const rawCells = Array.isArray(inv?.raw_cells) ? inv.raw_cells : [];
  const hasRaw = rawCells.length > 0;
  const amountRaw = hasRaw ? (rawCells[0] ?? "") : (inv?.amount ?? "");
  const refRaw = hasRaw ? (rawCells[1] ?? "") : (inv?.invoice_ref ?? "");
  const sendDateRaw = hasRaw ? (rawCells[2] ?? "") : (inv?.send_date ?? "");
  const daysToPayRaw = hasRaw ? (rawCells[3] ?? "") : (inv?.days_to_pay ?? "");
  const statusRaw = hasRaw ? (rawCells[4] ?? "") : (inv?.status ?? "");
  const rechargedRaw = hasRaw ? (rawCells[5] ?? "") : (inv?.of_which_recharged ?? "");
  const costMonthRaw = hasRaw ? (rawCells[6] ?? "") : (inv?.cost_month ?? "");

  const effRowOffset = Number.isInteger(rowOffset) && rowOffset >= 0 ? rowOffset : (Number(inv?.row_offset) || 0);
  const effSlotIndex = Number.isInteger(slotIndex) && slotIndex >= 0
    ? slotIndex
    : (Number.isInteger(Number(inv?.slot_index)) && inv?.slot_index !== null && inv?.slot_index !== ""
      ? Number(inv.slot_index)
      : 0);

  return {
    id: inv?.id || null,
    jobId: inv?.job_id || null,
    retainerPeriodId: inv?.retainer_period_id || null,
    accountingInvoiceId: inv?.accounting_invoice_id || null,
    rowOffset: effRowOffset,
    slotIndex: effSlotIndex,
    slotNum: effSlotIndex + 1,
    effectiveRowNum: Number.isInteger(baseRow) ? baseRow + effRowOffset : null,
    isPlaceholderFlag: Boolean(inv?.is_placeholder),
    amountRaw,
    amountNum: parseMoney_(amountRaw),
    invoiceRef: String(refRaw ?? "").trim(),
    sendDateRaw,
    daysToPayRaw,
    status: String(statusRaw ?? "").trim(),
    rechargedRaw,
    rechargedNum: parseMoney_(rechargedRaw),
    costMonth: String(costMonthRaw ?? "").trim(),
    hasSlotData: hasValStr_(amountRaw) || hasValStr_(refRaw) || hasValStr_(statusRaw),
  };
}

function normalizeExpenseEntity_(exp, rowOffset, slotIndex, baseRow) {
  const rawCells = Array.isArray(exp?.raw_cells) ? exp.raw_cells : [];
  const hasRaw = rawCells.length > 0;
  const descRaw = hasRaw ? (rawCells[0] ?? "") : (exp?.description ?? "");
  const amountRaw = hasRaw ? (rawCells[1] ?? "") : (exp?.amount ?? "");
  const vatRaw = hasRaw ? (rawCells[2] ?? "") : (exp?.vat_applicable ?? "");
  const recDateRaw = hasRaw ? (rawCells[3] ?? "") : (exp?.received_date ?? "");
  const daysToPayRaw = hasRaw ? (rawCells[4] ?? "") : (exp?.days_to_pay ?? "");
  const statusRaw = hasRaw ? (rawCells[5] ?? "") : (exp?.status ?? "");
  const appIdRaw = hasRaw ? (rawCells[6] ?? "") : (exp?.external_app_id ?? "");

  const effRowOffset = Number.isInteger(rowOffset) && rowOffset >= 0 ? rowOffset : (Number(exp?.row_offset) || 0);
  const effSlotIndex = Number.isInteger(slotIndex) && slotIndex >= 0
    ? slotIndex
    : (Number.isInteger(Number(exp?.slot_index)) && exp?.slot_index !== null && exp?.slot_index !== ""
      ? Number(exp.slot_index)
      : 0);

  return {
    id: exp?.id || null,
    jobId: exp?.job_id || null,
    retainerPeriodId: exp?.retainer_period_id || null,
    rowOffset: effRowOffset,
    slotIndex: effSlotIndex,
    slotNum: effSlotIndex + 1,
    effectiveRowNum: Number.isInteger(baseRow) ? baseRow + effRowOffset : null,
    isPlaceholderFlag: Boolean(exp?.is_placeholder),
    description: String(descRaw ?? "").trim(),
    amountRaw,
    amountNum: parseMoney_(amountRaw),
    vatApplicable: String(vatRaw ?? "").trim(),
    receivedDateRaw: recDateRaw,
    daysToPayRaw,
    status: String(statusRaw ?? "").trim(),
    externalAppId: String(appIdRaw ?? "").trim(),
    hasSlotData: hasValStr_(descRaw) || hasValStr_(amountRaw) || hasValStr_(appIdRaw),
  };
}

function buildPlacedTabJobEntities_(
  tabName,
  jobs,
  invoicesByJobId,
  expensesByJobId,
  retainerPeriodsByJobId,
  seriesById,
  bridgeLayoutByEntityKey
) {
  if (!Array.isArray(jobs) || jobs.length === 0) return [];
  const placedJobs = buildPhase8PlacedJobsList_({
    jobs,
    invoicesByJobId: invoicesByJobId instanceof Map ? invoicesByJobId : new Map(),
    expensesByJobId: expensesByJobId instanceof Map ? expensesByJobId : new Map(),
    retainerPeriodsByJobId: retainerPeriodsByJobId instanceof Map ? retainerPeriodsByJobId : new Map(),
    seriesById: seriesById instanceof Map ? seriesById : new Map(),
    bridgeLayoutByEntityKey: bridgeLayoutByEntityKey instanceof Map ? bridgeLayoutByEntityKey : new Map(),
    tabName,
  });

  const entities = [];
  for (const pj of placedJobs) {
    const { job, baseRow, maxChild, periods, mappedInvMeta, mappedExpMeta } = pj;
    const scalarFallback = {
      0: job.customer_name || "",
      1: job.job_name || "",
      2: job.project_code || "",
      3: job.date_confirmed || "",
      4: job.lead_source || "",
      30: job.uneven_split || "",
      32: job.revenue ?? "",
      33: job.direct_costs ?? "",
      34: job.vat_applicable || "",
      35: job.job_type || "",
      36: job.product_line || "",
      37: job.start_date || "",
      38: job.end_date || "",
      39: job.likelihood_pct ?? "",
      107: job.copied_to_confirmed || "",
    };
    if (job.is_job_costing) {
      if (
        (scalarFallback[32] === "" ||
          scalarFallback[32] === undefined ||
          scalarFallback[32] === null ||
          Number(scalarFallback[32]) === 0) &&
        job.jc_job_revenue !== null &&
        job.jc_job_revenue !== undefined &&
        Number(job.jc_job_revenue) !== 0
      ) {
        scalarFallback[32] = job.jc_job_revenue;
      }
      if (!scalarFallback[37] && job.jc_start_date) scalarFallback[37] = job.jc_start_date;
      if (!scalarFallback[38] && job.jc_end_date) scalarFallback[38] = job.jc_end_date;
      scalarFallback[10] = job.jc_contractor_costs ?? "";
      scalarFallback[16] = job.jc_external_costs ?? "";
      scalarFallback[17] = job.recharged_expenses ?? "";
    } else if (tabName === "Confirmed") {
      scalarFallback[17] = job.recharged_expenses ?? "";
    }

    const customerNameRaw = resolveJobScalar_(job, 0, scalarFallback);
    const jobNameRaw = resolveJobScalar_(job, 1, scalarFallback);
    const projectCodeRaw = resolveJobScalar_(job, 2, scalarFallback);
    const rechargedRaw = resolveJobScalar_(job, 17, scalarFallback);
    const unevenSplitRaw = resolveJobScalar_(job, 30, scalarFallback);
    const revenueRaw = resolveJobScalar_(job, 32, scalarFallback);
    const directCostsRaw = resolveJobScalar_(job, 33, scalarFallback);
    const jobTypeRaw = resolveJobScalar_(job, 35, scalarFallback);
    const startRaw = resolveJobScalar_(job, 37, scalarFallback);
    const endRaw = resolveJobScalar_(job, 38, scalarFallback);
    const likelihoodRaw = resolveJobScalar_(job, 39, scalarFallback);
    const copiedToConfRaw = resolveJobScalar_(job, 107, scalarFallback);

    // Include ALL placed invoices & expenses (zero 3-slot cap)
    const invEntities = [];
    const seenInvIds = new Set();
    for (const m of mappedInvMeta || []) {
      const e = normalizeInvoiceEntity_(m.item, m.rowOffset, m.slotIndex, baseRow);
      if (e.id) seenInvIds.add(e.id);
      invEntities.push(e);
    }
    const rawJobInvs =
      invoicesByJobId instanceof Map && job.id ? (invoicesByJobId.get(job.id) || []) : [];
    for (let idx = 0; idx < rawJobInvs.length; idx++) {
      const raw = rawJobInvs[idx];
      if (raw?.id && seenInvIds.has(raw.id)) continue;
      invEntities.push(normalizeInvoiceEntity_(raw, raw?.row_offset, raw?.slot_index, baseRow));
    }

    const expEntities = [];
    const seenExpIds = new Set();
    for (const m of mappedExpMeta || []) {
      const e = normalizeExpenseEntity_(m.item, m.rowOffset, m.slotIndex, baseRow);
      if (e.id) seenExpIds.add(e.id);
      expEntities.push(e);
    }
    const rawJobExps =
      expensesByJobId instanceof Map && job.id ? (expensesByJobId.get(job.id) || []) : [];
    for (let idx = 0; idx < rawJobExps.length; idx++) {
      const raw = rawJobExps[idx];
      if (raw?.id && seenExpIds.has(raw.id)) continue;
      expEntities.push(normalizeExpenseEntity_(raw, raw?.row_offset, raw?.slot_index, baseRow));
    }

    // Build parent bucket (rowOffset 0) and child buckets (rowOffset 1..maxOffset)
    const parentInvoices = invEntities.filter((i) => i.rowOffset === 0);
    const parentExpenses = expEntities.filter((e) => e.rowOffset === 0);
    const childOffsetsSet = new Set();
    const effMaxChild = Math.max(0, Number(maxChild) || 0);
    for (let off = 1; off <= effMaxChild; off++) childOffsetsSet.add(off);
    for (const i of invEntities) if (i.rowOffset >= 1) childOffsetsSet.add(i.rowOffset);
    for (const e of expEntities) if (e.rowOffset >= 1) childOffsetsSet.add(e.rowOffset);
    const sortedChildOffsets = Array.from(childOffsetsSet).sort((a, b) => a - b);

    const childBuckets = sortedChildOffsets.map((off) => ({
      rowOffset: off,
      sheetRow: baseRow + off,
      invoices: invEntities.filter((i) => i.rowOffset === off),
      expenses: expEntities.filter((e) => e.rowOffset === off),
    }));

    // Track logical row positions for compatibility with legacy collectJobRows_ spans
    const entity = {
      id: job.id || null,
      tabName,
      rawJob: job,
      baseRow,
      maxChild: effMaxChild,
      customerName: String(customerNameRaw ?? "").trim(),
      jobName: String(jobNameRaw ?? "").trim(),
      projectCode: String(projectCodeRaw ?? "").trim(),
      rechargedRaw,
      unevenSplit: String(unevenSplitRaw ?? "").trim(),
      revenueRaw,
      directCostsRaw,
      jobType: String(jobTypeRaw ?? "").trim(),
      startRaw,
      endRaw,
      likelihoodRaw,
      copiedToConfirmed: String(copiedToConfRaw ?? "").trim(),
      periodCount: Array.isArray(periods) ? periods.length : 0,
      allInvoices: invEntities,
      allExpenses: expEntities,
      parentInvoices,
      parentExpenses,
      childBuckets,
      isLegacyBlankChild:
        !hasNonZeroMoney_(rechargedRaw) &&
        !hasNonZeroMoney_(revenueRaw) &&
        !startRaw &&
        !endRaw,
    };
    entities.push(entity);
  }

  // Merge any consecutive legacy unlinked child rows (matching collectJobRows_ verbatim)
  const merged = [];
  for (let i = 0; i < entities.length; i++) {
    const cur = entities[i];
    if (
      merged.length > 0 &&
      cur.isLegacyBlankChild &&
      cur.customerName &&
      cur.jobName &&
      cur.customerName.toLowerCase() === merged[merged.length - 1].customerName.toLowerCase() &&
      cur.jobName.toLowerCase() === merged[merged.length - 1].jobName.toLowerCase()
    ) {
      const parent = merged[merged.length - 1];
      parent.childBuckets.push({
        rowOffset: cur.baseRow - parent.baseRow,
        sheetRow: cur.baseRow,
        invoices: cur.allInvoices,
        expenses: cur.allExpenses,
      });
      parent.allInvoices.push(...cur.allInvoices);
      parent.allExpenses.push(...cur.allExpenses);
      continue;
    }
    merged.push(cur);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Outgoings & Contractor Entries Entity Normalizer (Uncapped rows & N FYs)
// ---------------------------------------------------------------------------

const SECTION_ROW_RANGES = Object.freeze({
  contractor: [12, 109],
  making_up_cos: [110, 110],
  dividend: [117, 118],
  expense: [125, 223],
  non_op_income: [261, 271],
  non_op_expense: [281, 291],
});

function buildProactiveOutgoingEntitiesFromBundle_(bundle) {
  const outgoingItems = Array.isArray(bundle?.outgoingItems) ? bundle.outgoingItems : [];
  if (outgoingItems.length === 0) return [];

  const outLookup = bundle?.ymLookups?.Outgoings || null;
  const colToYm = outLookup?.colToYm instanceof Map ? outLookup.colToYm : new Map();
  const ymToCol = outLookup?.ymToCol instanceof Map ? outLookup.ymToCol : new Map();
  const contractorEntriesByItemId =
    bundle?.contractorEntriesByItemId instanceof Map
      ? bundle.contractorEntriesByItemId
      : new Map();

  // Compute virtual placed row numbers strictly for legacy cellCoord compatibility on in-cap rows
  const placedRowByItemId = new Map();
  const occupiedRows = new Set();
  const unpinnedItems = [];
  for (const it of outgoingItems) {
    const r0 =
      it?.sheet_row_num !== null && it?.sheet_row_num !== undefined
        ? Number(it.sheet_row_num) - 1
        : NaN;
    if (Number.isInteger(r0) && r0 >= 1) {
      occupiedRows.add(r0);
      placedRowByItemId.set(it, r0 + 1);
    } else {
      unpinnedItems.push(it);
    }
  }
  for (const it of unpinnedItems) {
    const sec = String(it?.section || "expense").trim().toLowerCase();
    const [rMin, rMax] = SECTION_ROW_RANGES[sec] || [125, 223];
    let slot = -1;
    for (let cand = rMin; cand <= rMax; cand++) {
      if (!occupiedRows.has(cand)) {
        slot = cand;
        break;
      }
    }
    if (slot !== -1) {
      occupiedRows.add(slot);
      placedRowByItemId.set(it, slot + 1);
    } else {
      placedRowByItemId.set(it, null);
    }
  }

  const entities = [];
  for (const it of outgoingItems) {
    const rawScalars =
      it?.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
    const nameRaw = Object.prototype.hasOwnProperty.call(rawScalars, "0")
      ? rawScalars["0"]
      : it?.name;
    const name = String(nameRaw ?? "").trim();
    const section = String(it?.section || "expense").trim().toLowerCase();
    const placedRowNum = placedRowByItemId.get(it) ?? null;

    // Collect ALL months across legacy col-keyed AND semantic YYYY-MM maps (no 36-month cap)
    const amountByYm = new Map();
    const noteByYm = new Map();

    const legacyMonthly =
      it?.monthly_amounts && typeof it.monthly_amounts === "object" ? it.monthly_amounts : {};
    for (const [k, v] of Object.entries(legacyMonthly)) {
      if (PROTOTYPE_KEYS.has(k) || !isNonEmptyVal_(v)) continue;
      const c = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
      if (Number.isInteger(c) && colToYm.has(c)) {
        amountByYm.set(colToYm.get(c), v);
      }
    }
    const semMonthly =
      it?.monthly_ym_amounts && typeof it.monthly_ym_amounts === "object"
        ? it.monthly_ym_amounts
        : {};
    for (const [ym, v] of Object.entries(semMonthly)) {
      if (PROTOTYPE_KEYS.has(ym) || !/^\d{4}-\d{2}$/.test(ym) || !isNonEmptyVal_(v)) continue;
      amountByYm.set(ym, v);
    }

    const legacyNotes =
      it?.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};
    for (const [k, v] of Object.entries(legacyNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !v) continue;
      const c = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
      if (Number.isInteger(c) && colToYm.has(c)) {
        noteByYm.set(colToYm.get(c), String(v));
      }
    }
    const fieldNotes =
      it?.field_notes && typeof it.field_notes === "object" ? it.field_notes : {};
    for (const [fnKey, fnVal] of Object.entries(fieldNotes)) {
      if (!fnVal || PROTOTYPE_KEYS.has(fnKey)) continue;
      if (fnKey.startsWith("ym:")) {
        const ym = fnKey.slice(3);
        if (/^\d{4}-\d{2}$/.test(ym)) noteByYm.set(ym, String(fnVal));
      }
    }

    // Group pulse_contractor_entries by period_ym (supports pure-entity rows with no cell note string)
    const entriesByYm = new Map();
    const rawEntries = it?.id ? (contractorEntriesByItemId.get(it.id) || []) : [];
    for (const ce of rawEntries) {
      let ym = String(ce?.period_ym || "").trim();
      if (!/^\d{4}-\d{2}$/.test(ym) && ce?.sheet_col_idx != null) {
        const mapped = colToYm.get(Number(ce.sheet_col_idx));
        if (mapped) ym = mapped;
      }
      if (!/^\d{4}-\d{2}$/.test(ym)) continue;
      if (!entriesByYm.has(ym)) entriesByYm.set(ym, []);
      entriesByYm.get(ym).push(ce);
    }

    const allYms = new Set([...amountByYm.keys(), ...noteByYm.keys(), ...entriesByYm.keys()]);
    const months = [];
    for (const ym of Array.from(allYms).sort()) {
      const colIdx = ymToCol.has(ym) ? ymToCol.get(ym) : null;
      const monthHeader = formatYmLabel_(ym);
      const cellCoord =
        Number.isInteger(colIdx) && Number.isInteger(placedRowNum) && placedRowNum >= 2
          ? `${colIndexToLetter(colIdx + 1)}${placedRowNum}`
          : `${it.id || name}:${ym}`;
      const rawAmt = amountByYm.has(ym) ? amountByYm.get(ym) : "";
      const note = noteByYm.get(ym) || "";
      const entries = entriesByYm.get(ym) || [];

      months.push({
        ym,
        colIdx,
        monthHeader,
        cellCoord,
        rawAmount: rawAmt,
        amountNum: parseMoney_(rawAmt),
        note,
        entries,
      });
    }

    entities.push({
      id: it?.id || null,
      name,
      normName: normalizePersonName_(name),
      section,
      sheetRowNum: placedRowNum,
      rawItem: it,
      amountByYm,
      months,
    });
  }

  return entities;
}

function extractNoteBlocksFromMonth_(monthObj) {
  if (monthObj.note && /\{App ID:/i.test(monthObj.note)) {
    return monthObj.note
      .split(/(?=\{App ID:)/i)
      .map((b) => b.trim())
      .filter(Boolean);
  }
  const blocks = [];
  if (monthObj.note && monthObj.note.trim()) {
    blocks.push(monthObj.note.trim());
  }
  for (const ce of monthObj.entries || []) {
    if (ce?.raw_block && String(ce.raw_block).trim()) {
      blocks.push(String(ce.raw_block).trim());
    } else if (ce) {
      const appId = String(ce.external_app_id || "").trim();
      const amt = Number(ce.amount || 0);
      const st = String(ce.status || "").trim();
      const rec = String(ce.received_date || "").trim();
      const pay = String(ce.payment_date || "").trim();
      const desc = String(ce.description || "").trim();
      if (appId || st || ce.is_placeholder) {
        blocks.push(
          `{App ID: ${appId}}{Amt: £${amt.toFixed(2)}}{Status: ${st}}{Rec date: ${rec}}{Pay date: ${pay}}{Description: ${desc}}`
        );
      }
    }
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Lazy Cached Entity Bundle Accessor
// ---------------------------------------------------------------------------

export function getProactiveEntitiesFromBundle(bundle) {
  if (!bundle || typeof bundle !== "object") {
    return { confirmedJobs: [], pipelineJobs: [], outgoingItems: [] };
  }
  if (bundle._cachedProactiveEntities) return bundle._cachedProactiveEntities;

  const confBridge = bundle.bridgeByTab?.Confirmed || new Map();
  const pipeBridge = bundle.bridgeByTab?.Pipeline || new Map();
  const seriesById = bundle.seriesById instanceof Map ? bundle.seriesById : new Map();

  const confirmedJobs = buildPlacedTabJobEntities_(
    "Confirmed",
    bundle.confirmedJobs || [],
    bundle.invoicesByJobId,
    bundle.expensesByJobId,
    bundle.retainerPeriodsByJobId,
    seriesById,
    confBridge
  );
  const pipelineJobs = buildPlacedTabJobEntities_(
    "Pipeline",
    bundle.pipelineJobs || [],
    bundle.invoicesByJobId,
    bundle.expensesByJobId,
    bundle.retainerPeriodsByJobId,
    seriesById,
    pipeBridge
  );
  const outgoingItems = buildProactiveOutgoingEntitiesFromBundle_(bundle);

  const entities = { confirmedJobs, pipelineJobs, outgoingItems };
  bundle._cachedProactiveEntities = entities;
  return entities;
}

// ---------------------------------------------------------------------------
// Invoice / Expense Slot Aggregators over Entity Lists (Uncapped 1:N)
// ---------------------------------------------------------------------------

function sumEntityInvBreakdown_(invoices = []) {
  let total = 0;
  let rechargedTotal = 0;
  let actualTotal = 0;
  let actualRechargedTotal = 0;
  let manualPlaceholderCount = 0;
  let manualPlaceholderTotal = 0;
  let manualPlaceholderRecharged = 0;
  let autoPlaceholderCount = 0;
  let autoPlaceholderTotal = 0;
  let autoPlaceholderRecharged = 0;

  for (const inv of invoices) {
    const amt = inv.amountNum;
    const rech = inv.rechargedNum;
    total += amt;
    rechargedTotal += rech;
    if (Math.abs(amt) > 0.004 || Math.abs(rech) > 0.004) {
      const cls = classifyRevenueMismatchInvoiceSlot(inv.invoiceRef, inv.status);
      if (cls.isManualPlaceholder) {
        manualPlaceholderCount++;
        manualPlaceholderTotal += amt;
        manualPlaceholderRecharged += rech;
      } else if (cls.isAutoPlaceholder) {
        autoPlaceholderCount++;
        autoPlaceholderTotal += amt;
        autoPlaceholderRecharged += rech;
      } else {
        actualTotal += amt;
        actualRechargedTotal += rech;
      }
    }
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  total = r2(total);
  rechargedTotal = r2(rechargedTotal);
  const feeTotal = r2(total - rechargedTotal);
  actualTotal = r2(actualTotal);
  actualRechargedTotal = r2(actualRechargedTotal);
  const actualFeeTotal = r2(actualTotal - actualRechargedTotal);
  manualPlaceholderTotal = r2(manualPlaceholderTotal);
  manualPlaceholderRecharged = r2(manualPlaceholderRecharged);
  const manualPlaceholderFeeTotal = r2(manualPlaceholderTotal - manualPlaceholderRecharged);
  autoPlaceholderTotal = r2(autoPlaceholderTotal);
  autoPlaceholderRecharged = r2(autoPlaceholderRecharged);
  return {
    total,
    rechargedTotal,
    feeTotal,
    actualTotal,
    actualRechargedTotal,
    actualFeeTotal,
    manualPlaceholderCount,
    manualPlaceholderTotal,
    manualPlaceholderRecharged,
    manualPlaceholderFeeTotal,
    autoPlaceholderCount,
    autoPlaceholderTotal,
    autoPlaceholderRecharged,
  };
}

function sumEntityRealInvAmounts_(invoices = []) {
  let total = 0;
  let rechargedTotal = 0;
  let draftCount = 0;
  let draftTotal = 0;
  let draftRechargedTotal = 0;
  for (const inv of invoices) {
    const ref = inv.invoiceRef;
    if (!ref || isPlaceholderInvoice(ref)) continue;
    if (!isNonEmptyVal_(inv.amountRaw)) continue;
    const amt = inv.amountNum;
    const rechAmt = inv.rechargedNum;
    const status = inv.status.toLowerCase();
    const isDraftOrUnsent = !status || status.includes("draft") || status.includes("unsent");
    const isRealSentOrPaid =
      !isDraftOrUnsent &&
      (status === "sent" || /\bsent\b/.test(status) || status.includes("paid") || status.includes("overdue"));
    if (isRealSentOrPaid) {
      total += amt;
      rechargedTotal += rechAmt;
    } else {
      draftCount++;
      draftTotal += amt;
      draftRechargedTotal += rechAmt;
    }
  }
  total = Math.round(total * 100) / 100;
  rechargedTotal = Math.round(rechargedTotal * 100) / 100;
  const netFeeTotal = Math.max(0, Math.round((total - rechargedTotal) * 100) / 100);
  draftTotal = Math.round(draftTotal * 100) / 100;
  draftRechargedTotal = Math.round(draftRechargedTotal * 100) / 100;
  return { total, rechargedTotal, netFeeTotal, draftCount, draftTotal, draftRechargedTotal };
}

function collectSentDatesFromInvoices_(invoices = [], out = []) {
  for (const inv of invoices) {
    const st = inv.status.toLowerCase();
    const isReal = st === "sent" || st === "paid" || st.includes("paid") || st.includes("sent");
    if (!isReal || !inv.sendDateRaw) continue;
    const d = parseConfirmedDate_(inv.sendDateRaw);
    if (d) out.push(d);
  }
  return out;
}

function sumEntityExpAmounts_(expenses = []) {
  let total = 0;
  for (const exp of expenses) {
    if (!isNonEmptyVal_(exp.amountRaw)) continue;
    total += exp.amountNum;
  }
  return total;
}

export function isCreditNoteInvoiceSlot_(inv) {
  if (!inv || typeof inv !== "object") return false;
  const amt = Number(inv.amountNum ?? parseMoney_(inv.amountRaw ?? inv.amount));
  return Number.isFinite(amt) && amt < -0.004;
}

function stripCreditOrInvoiceRefPrefix_(rawRef) {
  return String(rawRef ?? "")
    .replace(/^'/, "")
    .trim()
    .replace(/^#/, "")
    .toLowerCase()
    .replace(/^(?:cn|cr|inv|si)[-\s#/_]*/i, "");
}

function addCreditNoteMetaToMap_(map, key, meta) {
  if (!key || !meta || PROTOTYPE_KEYS.has(key)) return;
  if (!map.has(key)) map.set(key, meta);
}

/**
 * Builds a lookup index mapping credit notes in `accounting_invoices` (or legacy
 * `invFromAppData`) to `{ allocatedInvoiceNumbers, allocatedInvoiceIds }`.
 */
export function buildCreditNoteAllocationIndex_(sharedData) {
  const byId = new Map();
  const byContactExactRef = new Map();
  const byContactStrippedRef = new Map();
  const byExactRef = new Map();
  const byStrippedRef = new Map();

  const relInvoices = Array.isArray(sharedData?.relationalBundle?.accountingInvoices)
    ? sharedData.relationalBundle.accountingInvoices
    : Array.isArray(sharedData?.accountingInvoices)
      ? sharedData.accountingInvoices
      : [];

  // Map accounting invoice DB id / external_id -> invoice_number so allocatedInvoiceIds resolve to slot refs
  const invNumByExtOrDbId = new Map();
  for (const row of relInvoices) {
    if (!row || typeof row !== "object") continue;
    const invNum = String(row.invoice_number ?? row.invoiceNumber ?? "").trim();
    if (!invNum) continue;
    if (row.id) invNumByExtOrDbId.set(String(row.id).trim().toLowerCase(), invNum);
    if (row.external_id) invNumByExtOrDbId.set(String(row.external_id).trim().toLowerCase(), invNum);
    if (row.externalId) invNumByExtOrDbId.set(String(row.externalId).trim().toLowerCase(), invNum);
  }

  const register_ = (row) => {
    if (!row || typeof row !== "object") return;
    const cnMeta = extractCreditNoteMetaFromInvoiceRow(row);
    const invType = String(row.invoice_type ?? row.invoiceType ?? (Array.isArray(row.raw_row) ? row.raw_row[4] : "") ?? "").trim().toUpperCase();
    const isCn = invType === "ACCRECCREDIT" || invType === "CREDITMEMO" || Boolean(cnMeta?.isCreditNote);
    if (!isCn) return;

    const allocNumsSet = new Set();
    const allocIdsSet = new Set();
    for (const n of Array.isArray(cnMeta?.allocatedInvoiceNumbers) ? cnMeta.allocatedInvoiceNumbers : []) {
      const clean = String(n ?? "").trim();
      if (clean) allocNumsSet.add(clean);
    }
    for (const idVal of Array.isArray(cnMeta?.allocatedInvoiceIds) ? cnMeta.allocatedInvoiceIds : []) {
      const cleanId = String(idVal ?? "").trim();
      if (!cleanId) continue;
      allocIdsSet.add(cleanId);
      const mappedNo = invNumByExtOrDbId.get(cleanId.toLowerCase());
      if (mappedNo) allocNumsSet.add(mappedNo);
    }
    if (allocNumsSet.size === 0 && allocIdsSet.size === 0) return;

    const meta = {
      allocatedInvoiceNumbers: Array.from(allocNumsSet),
      allocatedInvoiceIds: Array.from(allocIdsSet),
    };

    if (row.id) byId.set(String(row.id), meta);
    const rawNum = String(row.invoice_number ?? row.invoiceNumber ?? (Array.isArray(row.raw_row) ? row.raw_row[2] : "") ?? "").trim();
    const exactRef = rawNum.replace(/^'/, "").replace(/^#/, "").toLowerCase();
    if (!exactRef) return;
    const strippedRef = stripCreditOrInvoiceRefPrefix_(exactRef);
    const contactNorm = String(row.contact_name ?? row.contactName ?? (Array.isArray(row.raw_row) ? row.raw_row[1] : "") ?? "").trim().toLowerCase();

    if (contactNorm) {
      addCreditNoteMetaToMap_(byContactExactRef, `${contactNorm}::${exactRef}`, meta);
      if (strippedRef.length >= 2) {
        addCreditNoteMetaToMap_(byContactStrippedRef, `${contactNorm}::${strippedRef}`, meta);
      }
    }
    addCreditNoteMetaToMap_(byExactRef, exactRef, meta);
    if (strippedRef.length >= 2) {
      addCreditNoteMetaToMap_(byStrippedRef, strippedRef, meta);
    }
  };

  for (const row of relInvoices) register_(row);

  return { byId, byContactExactRef, byContactStrippedRef, byExactRef, byStrippedRef };
}

function lookupCreditNoteAllocMeta_(inv, customerName, cnAllocIndex) {
  if (!cnAllocIndex || !inv) return null;
  const linkedId = inv.accountingInvoiceId || inv.accounting_invoice_id || null;
  if (linkedId && cnAllocIndex.byId?.has(String(linkedId))) {
    return cnAllocIndex.byId.get(String(linkedId));
  }
  const exactRef = String(inv.invoiceRef ?? inv.invoice_ref ?? "").replace(/^'/, "").trim().replace(/^#/, "").toLowerCase();
  if (!exactRef) return null;
  const strippedRef = stripCreditOrInvoiceRefPrefix_(exactRef);
  const contactNorm = String(customerName ?? "").trim().toLowerCase();
  if (contactNorm && cnAllocIndex.byContactExactRef?.has(`${contactNorm}::${exactRef}`)) {
    return cnAllocIndex.byContactExactRef.get(`${contactNorm}::${exactRef}`);
  }
  if (contactNorm && strippedRef.length >= 2 && cnAllocIndex.byContactStrippedRef?.has(`${contactNorm}::${strippedRef}`)) {
    return cnAllocIndex.byContactStrippedRef.get(`${contactNorm}::${strippedRef}`);
  }
  if (cnAllocIndex.byExactRef?.has(exactRef)) {
    return cnAllocIndex.byExactRef.get(exactRef);
  }
  if (strippedRef.length >= 2 && cnAllocIndex.byStrippedRef?.has(strippedRef)) {
    return cnAllocIndex.byStrippedRef.get(strippedRef);
  }
  return null;
}

/**
 * Clones fixed-retainer child buckets and logically re-attributes credit notes
 * whose `credit_note_meta` unambiguously points to a positive invoice on a
 * single sibling child bucket of the same retainer job. Also marks original
 * buckets that contained ONLY negative credit note slot(s) (`isCreditNoteOnlyOriginal`).
 */
export function resolveEffectiveFixedRetainerChildBuckets_(childBuckets = [], customerName = "", cnAllocIndex = null) {
  if (!Array.isArray(childBuckets) || childBuckets.length === 0) return [];

  const posBucketIdxsByRefVariant = new Map();
  const posBucketIdxsByAcctId = new Map();
  const addPosIdx_ = (map, key, idx) => {
    if (!key || PROTOTYPE_KEYS.has(key)) return;
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(idx);
  };

  const effectiveBuckets = childBuckets.map((cb, ci) => {
    const invs = Array.isArray(cb?.invoices) ? cb.invoices : [];
    const nonEmptyInvs = invs.filter((inv) => {
      if (!inv || typeof inv !== "object") return false;
      const amt = Number(inv.amountNum ?? parseMoney_(inv.amountRaw ?? inv.amount));
      const rech = Number(inv.rechargedNum ?? parseMoney_(inv.rechargedRaw ?? inv.of_which_recharged));
      const ref = String(inv.invoiceRef ?? inv.invoice_ref ?? "").trim();
      const st = String(inv.status ?? "").trim();
      return Math.abs(amt) > 0.004 || Math.abs(rech) > 0.004 || Boolean(ref) || Boolean(st);
    });
    const hasCn = nonEmptyInvs.some((inv) => isCreditNoteInvoiceSlot_(inv));
    const isCreditNoteOnlyOriginal = hasCn && nonEmptyInvs.every((inv) => isCreditNoteInvoiceSlot_(inv));

    for (const inv of invs) {
      if (!inv || isCreditNoteInvoiceSlot_(inv)) continue;
      const ref = String(inv.invoiceRef ?? inv.invoice_ref ?? "").trim();
      if (!ref || isPlaceholderInvoice(ref, inv.status)) continue;
      const variants = buildAllocatedInvoiceRefVariants([ref]);
      for (const v of variants) addPosIdx_(posBucketIdxsByRefVariant, v, ci);
      const acctId = String(inv.accountingInvoiceId || inv.accounting_invoice_id || "").trim().toLowerCase();
      if (acctId) addPosIdx_(posBucketIdxsByAcctId, acctId, ci);
    }

    return {
      ...cb,
      originalIndex: ci,
      isCreditNoteOnlyOriginal,
      invoices: [...invs],
    };
  });

  if (!cnAllocIndex) return effectiveBuckets;

  const moves = [];
  for (let ci = 0; ci < effectiveBuckets.length; ci++) {
    const srcInvs = effectiveBuckets[ci].invoices;
    for (let si = 0; si < srcInvs.length; si++) {
      const inv = srcInvs[si];
      if (!isCreditNoteInvoiceSlot_(inv)) continue;
      const meta = lookupCreditNoteAllocMeta_(inv, customerName, cnAllocIndex);
      if (!meta) continue;

      const targetBuckets = new Set();
      if (Array.isArray(meta.allocatedInvoiceNumbers) && meta.allocatedInvoiceNumbers.length > 0) {
        const variants = buildAllocatedInvoiceRefVariants(meta.allocatedInvoiceNumbers);
        for (const v of variants) {
          const hit = posBucketIdxsByRefVariant.get(v);
          if (hit) {
            for (const bIdx of hit) targetBuckets.add(bIdx);
          }
        }
      }
      if (Array.isArray(meta.allocatedInvoiceIds)) {
        for (const rawId of meta.allocatedInvoiceIds) {
          const cleanId = String(rawId || "").trim().toLowerCase();
          const hit = cleanId ? posBucketIdxsByAcctId.get(cleanId) : null;
          if (hit) {
            for (const bIdx of hit) targetBuckets.add(bIdx);
          }
        }
      }

      if (targetBuckets.size === 1) {
        const targetCi = targetBuckets.values().next().value;
        if (targetCi !== ci) {
          moves.push({ fromCi: ci, toCi: targetCi, inv });
        }
      }
    }
  }

  if (moves.length > 0) {
    const movedSet = new Set(moves.map((m) => m.inv));
    for (let ci = 0; ci < effectiveBuckets.length; ci++) {
      if (effectiveBuckets[ci].invoices.some((inv) => movedSet.has(inv))) {
        effectiveBuckets[ci].invoices = effectiveBuckets[ci].invoices.filter((inv) => !movedSet.has(inv));
      }
    }
    for (const m of moves) {
      effectiveBuckets[m.toCi].invoices.push(m.inv);
    }
  }

  return effectiveBuckets;
}

function detectEntityPeriodMultiplier_(invoices = [], monthlyRevenue = 0) {
  if (!monthlyRevenue || monthlyRevenue <= 0) return 1;
  let totalInvAmt = 0;
  let positiveInvAmt = 0;
  for (const inv of invoices) {
    if (isNonEmptyVal_(inv.amountRaw)) {
      const feePart = inv.amountNum - inv.rechargedNum;
      totalInvAmt += inv.amountNum < -0.004 ? feePart : Math.max(0, feePart);
      if (feePart > 0) positiveInvAmt += feePart;
    }
  }
  const effectiveAmt = totalInvAmt > 0.005 ? totalInvAmt : positiveInvAmt;
  if (effectiveAmt <= 0.005) return 1;
  return Math.max(1, Math.round(effectiveAmt / monthlyRevenue));
}

const RETAINER_LINE_KEYWORD_RE = /retainer|ongoing|support|maintenance|monthly|management/i;
const BRIDGE_GUARD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DUP_MONTH_ENDED_CUTOFF_MS = 180 * 24 * 60 * 60 * 1000;

function addLineItemsToIndexMap_(map, key, items) {
  if (!key || !Array.isArray(items) || items.length === 0) return;
  const list = map.get(key) || [];
  list.push(items);
  map.set(key, list);
}

/**
 * Builds a lookup index for `accounting_invoices.line_items` (compact `{ a, d, r, ac, an }`
 * or verbose `{ amountGbp, description, isRecharged, accountCode, accountName }`).
 */
export function buildAccountingInvoiceLineItemsIndex_(sharedData) {
  const byId = new Map();
  const byContactExactRef = new Map();
  const byContactStrippedRef = new Map();
  const byExactRef = new Map();
  const byStrippedRef = new Map();

  const relInvoices = Array.isArray(sharedData?.relationalBundle?.accountingInvoices)
    ? sharedData.relationalBundle.accountingInvoices
    : Array.isArray(sharedData?.accountingInvoices)
      ? sharedData.accountingInvoices
      : [];

  for (const row of relInvoices) {
    if (!row || typeof row !== "object") continue;
    const rawItems = Array.isArray(row.line_items)
      ? row.line_items
      : (Array.isArray(row.lineItems) ? row.lineItems : null);
    if (!rawItems || rawItems.length === 0) continue;
    if (row.id) byId.set(String(row.id), rawItems);
    const exactRef = String(row.invoice_number ?? row.invoiceNumber ?? "").trim().toLowerCase();
    if (!exactRef) continue;
    const strippedRef = stripInvoiceRefPrefix_(exactRef);
    const contactNorm = String(row.contact_name ?? row.contactName ?? "").trim().toLowerCase();
    if (contactNorm) {
      addLineItemsToIndexMap_(byContactExactRef, `${contactNorm}::${exactRef}`, rawItems);
      if (strippedRef.length >= 2) {
        addLineItemsToIndexMap_(byContactStrippedRef, `${contactNorm}::${strippedRef}`, rawItems);
      }
    }
    addLineItemsToIndexMap_(byExactRef, exactRef, rawItems);
    if (strippedRef.length >= 2) {
      addLineItemsToIndexMap_(byStrippedRef, strippedRef, rawItems);
    }
  }

  return { byId, byContactExactRef, byContactStrippedRef, byExactRef, byStrippedRef };
}

export function lookupAccountingInvoiceLineItems_(inv, customerName, lineItemsIndex) {
  if (!inv) return null;
  if (Array.isArray(inv.lineItems) && inv.lineItems.length > 0) return inv.lineItems;
  if (Array.isArray(inv.line_items) && inv.line_items.length > 0) return inv.line_items;
  if (!lineItemsIndex) return null;
  if (inv.accountingInvoiceId && lineItemsIndex.byId.has(String(inv.accountingInvoiceId))) {
    return lineItemsIndex.byId.get(String(inv.accountingInvoiceId));
  }
  const exactRef = String(inv.invoiceRef || "").trim().toLowerCase();
  if (!exactRef) return null;
  const strippedRef = stripInvoiceRefPrefix_(exactRef);
  const contactNorm = String(customerName || "").trim().toLowerCase();
  if (contactNorm) {
    const exactHits = lineItemsIndex.byContactExactRef.get(`${contactNorm}::${exactRef}`);
    if (exactHits && exactHits.length === 1) return exactHits[0];
    if (strippedRef.length >= 2) {
      const strippedHits = lineItemsIndex.byContactStrippedRef.get(`${contactNorm}::${strippedRef}`);
      if (strippedHits && strippedHits.length === 1) return strippedHits[0];
    }
  }
  const globalExact = lineItemsIndex.byExactRef.get(exactRef);
  if (globalExact && globalExact.length === 1) return globalExact[0];
  if (strippedRef.length >= 2) {
    const globalStripped = lineItemsIndex.byStrippedRef.get(strippedRef);
    if (globalStripped && globalStripped.length === 1) return globalStripped[0];
  }
  return null;
}

function normalizeAccountingLineItem_(item) {
  if (!item || typeof item !== "object") return null;
  const rawAmt = item.a ?? item.amountGbp ?? item.amount_gbp ?? item.amount ?? item.lineAmount ?? 0;
  const amtNum = typeof rawAmt === "number" ? rawAmt : parseMoney_(rawAmt);
  if (!Number.isFinite(amtNum)) return null;
  const description = String(item.d ?? item.description ?? "").trim();
  const isRecharged = Boolean(item.r ?? item.isRecharged ?? item.is_recharged ?? item.recharged);
  const accountCode = String(item.ac ?? item.accountCode ?? item.account_code ?? "").trim();
  const accountName = String(item.an ?? item.accountName ?? item.account_name ?? "").trim();
  return {
    amount: Math.round(amtNum * 100) / 100,
    description,
    isRecharged,
    accountCode,
    accountName,
  };
}

function buildSuggestedExtraLabel_(extraLines = []) {
  const firstDesc = extraLines
    .map((l) => String(l.description || "").replace(/\s+/g, " ").trim())
    .find(Boolean);
  if (!firstDesc) return "Additional hours";
  return firstDesc.length > 60 ? `${firstDesc.slice(0, 57).trim()}...` : firstDesc;
}

/**
 * Inspects an invoice's accounting line items against the expected monthly retainer fee
 * to detect mixed invoices (retainer line(s) + extra ad-hoc line(s)).
 */
export function analyzeRetainerInvoiceMixedLines_(lineItems, monthlyRetainerFee, { tolerance = 1.0 } = {}) {
  const r2 = (n) => Math.round(n * 100) / 100;
  const fee = Number(monthlyRetainerFee);
  const tol = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 1.0;
  const normalized = (Array.isArray(lineItems) ? lineItems : [])
    .map(normalizeAccountingLineItem_)
    .filter((l) => l && Math.abs(l.amount) > 0.004);
  const feeLines = normalized.filter((l) => !l.isRecharged);
  const totalFee = r2(feeLines.reduce((sum, l) => sum + l.amount, 0));

  const empty = {
    isMixedRetainerInvoice: false,
    matchType: null,
    lineCount: feeLines.length,
    totalFee,
    retainerTotal: 0,
    extraTotal: 0,
    lines: feeLines,
    retainerLines: [],
    extraLines: [],
    suggestedExtraLabel: "",
  };
  if (feeLines.length < 2 || !Number.isFinite(fee) || fee <= 0) return empty;
  if (totalFee <= fee + tol) return empty;

  const isKwMatch = (l) => RETAINER_LINE_KEYWORD_RE.test(`${l.description} ${l.accountName}`);

  let matchedIndices = null;
  let matchType = null;

  // Pass 1: single line matching monthly retainer fee
  const singleMatches = [];
  for (let i = 0; i < feeLines.length; i++) {
    if (Math.abs(feeLines[i].amount - fee) <= tol) singleMatches.push(i);
  }
  if (singleMatches.length > 0) {
    singleMatches.sort((a, b) => (isKwMatch(feeLines[b]) ? 1 : 0) - (isKwMatch(feeLines[a]) ? 1 : 0));
    matchedIndices = [singleMatches[0]];
    matchType = "single_line";
  }

  // Pass 2: subset sum match (size 2..min(n-1, 4) when n <= 12)
  if (!matchedIndices && feeLines.length <= 12) {
    let bestCombo = null;
    let bestScore = -1;
    const maxK = Math.min(feeLines.length - 1, 4);
    const search = (startIdx, k, picked, sum) => {
      if (picked.length === k) {
        if (Math.abs(sum - fee) <= tol) {
          const score = picked.reduce((acc, idx) => acc + (isKwMatch(feeLines[idx]) ? 1 : 0), 0);
          if (score > bestScore) {
            bestScore = score;
            bestCombo = [...picked];
          }
        }
        return;
      }
      for (let i = startIdx; i <= feeLines.length - (k - picked.length); i++) {
        picked.push(i);
        search(i + 1, k, picked, sum + feeLines[i].amount);
        picked.pop();
      }
    };
    for (let k = 2; k <= maxK && !bestCombo; k++) {
      search(0, k, [], 0);
    }
    if (bestCombo) {
      matchedIndices = bestCombo;
      matchType = "subset";
    }
  }

  if (!matchedIndices || matchedIndices.length === 0) return empty;
  const matchedSet = new Set(matchedIndices);
  const retainerLines = [];
  const extraLines = [];
  for (let i = 0; i < feeLines.length; i++) {
    if (matchedSet.has(i)) retainerLines.push(feeLines[i]);
    else extraLines.push(feeLines[i]);
  }
  const retainerTotal = r2(retainerLines.reduce((sum, l) => sum + l.amount, 0));
  const extraTotal = r2(extraLines.reduce((sum, l) => sum + l.amount, 0));
  if (extraLines.length === 0 || extraTotal <= tol) return empty;

  // Guard against genuine multi-month retainer invoices broken into 1 retainer line per month
  const allExtraAreRetainerMonths =
    extraLines.every(
      (l) =>
        Math.abs(l.amount - fee) <= tol &&
        (isKwMatch(l) ||
          (retainerLines.length === 1 &&
            l.description &&
            l.description.toLowerCase() === retainerLines[0].description.toLowerCase()))
    ) &&
    Math.abs(totalFee - Math.round(totalFee / fee) * fee) <= tol;
  if (allExtraAreRetainerMonths) return empty;

  return {
    isMixedRetainerInvoice: true,
    matchType,
    lineCount: feeLines.length,
    totalFee,
    retainerTotal,
    extraTotal,
    lines: feeLines,
    retainerLines,
    extraLines,
    suggestedExtraLabel: buildSuggestedExtraLabel_(extraLines),
  };
}

function pickPrimaryPositiveBucketInvoice_(invoices = []) {
  const realPositive = invoices.filter(
    (inv) =>
      inv &&
      inv.invoiceRef &&
      !isPlaceholderInvoice(inv.invoiceRef, inv.status) &&
      Number(inv.amountNum) > 0.005
  );
  if (realPositive.length > 0) {
    return realPositive.slice().sort((a, b) => Number(b.amountNum) - Number(a.amountNum))[0];
  }
  const anyPositive = invoices.filter((inv) => inv && Number(inv.amountNum) > 0.005);
  if (anyPositive.length > 0) {
    return anyPositive.slice().sort((a, b) => Number(b.amountNum) - Number(a.amountNum))[0];
  }
  return null;
}

function sumBucketFeeAmount_(invoices = []) {
  let totalInvAmt = 0;
  let positiveInvAmt = 0;
  for (const inv of invoices) {
    if (isNonEmptyVal_(inv.amountRaw)) {
      const feePart = inv.amountNum - inv.rechargedNum;
      totalInvAmt += inv.amountNum < -0.004 ? feePart : Math.max(0, feePart);
      if (feePart > 0) positiveInvAmt += feePart;
    }
  }
  return totalInvAmt > 0.005 ? totalInvAmt : positiveInvAmt;
}

/**
 * Resolves the billing-period schedule across a fixed retainer's child buckets,
 * tightening multi-month multiplier inference against mixed line items,
 * contract overflow, and minority outlier invoices while preserving genuine
 * quarterly/bi-monthly retainers (even when `seriesInterval === 1`).
 */
export function resolveFixedRetainerChildSchedule_({
  effectiveBuckets = [],
  feeBudget = 0,
  startDate = null,
  endDate = null,
  jobEndFinite = false,
  seriesInterval = 1,
  retainerDurMode = "Raw date rounding",
  customerName = "",
  lineItemsIndex = null,
  periodsForJob = null,
  jobExtraFields = null,
  periodRevenueOverridesByRow = null,
} = {}) {
  const effSeriesInterval = Math.max(1, Number(seriesInterval) || 1);
  const contractMonths =
    startDate && jobEndFinite && endDate
      ? Math.max(1, computeInclusiveRetainerMonths(startDate, endDate, retainerDurMode || "Raw date rounding"))
      : null;

  const activeDrafts = [];
  for (let ci = 0; ci < effectiveBuckets.length; ci++) {
    const cb = effectiveBuckets[ci];
    if (!cb || cb.isCreditNoteOnlyOriginal) continue;
    const rawMult = detectEntityPeriodMultiplier_(cb.invoices, feeBudget);
    const effFee = sumBucketFeeAmount_(cb.invoices);
    const nonIntegerMultiple =
      feeBudget > 0 &&
      effFee > feeBudget * 1.01 &&
      Math.abs(effFee - Math.round(effFee / feeBudget) * feeBudget) > Math.max(1.0, feeBudget * 0.01);

    const matchedPeriod = Array.isArray(periodsForJob)
      ? (periodsForJob.find((p) => {
          const metaOff = Number(p?.metadata?.sourceRowOffset);
          return (Number.isInteger(metaOff) && metaOff === cb.rowOffset) || Number(p?.period_index) === ci;
        }) || null)
      : null;

    const legacyOv =
      periodRevenueOverridesByRow && typeof periodRevenueOverridesByRow === "object"
        ? periodRevenueOverridesByRow[cb.sheetRow]
        : undefined;
    const ovCheck = resolveFixedRetainerPeriodRevenueOverride({
      period: matchedPeriod,
      jobExtraFields,
      periodIndex: matchedPeriod ? Number(matchedPeriod.period_index) : ci,
      rowOffset: cb.rowOffset,
      periodYm: matchedPeriod?.period_ym || "",
    });
    const hasMatchingPeriodOverride =
      (ovCheck.overridden && ovCheck.amount > feeBudget * 1.01) ||
      (typeof legacyOv === "number" && Number.isFinite(legacyOv) && legacyOv > feeBudget * 1.01);

    let mixedLines = null;
    const primaryInv = pickPrimaryPositiveBucketInvoice_(cb.invoices);
    if (primaryInv && feeBudget > 0 && effFee > feeBudget + 1.0) {
      const rawLineItems = lookupAccountingInvoiceLineItems_(primaryInv, customerName, lineItemsIndex);
      if (rawLineItems) {
        const analysis = analyzeRetainerInvoiceMixedLines_(rawLineItems, feeBudget);
        if (analysis.isMixedRetainerInvoice) {
          mixedLines = analysis;
        }
      }
    }
    if (!mixedLines && feeBudget > 0 && effFee > feeBudget + 1.0) {
      for (const inv of cb.invoices) {
        if (!inv || inv === primaryInv) continue;
        const rawLineItems = lookupAccountingInvoiceLineItems_(inv, customerName, lineItemsIndex);
        if (!rawLineItems) continue;
        const analysis = analyzeRetainerInvoiceMixedLines_(rawLineItems, feeBudget);
        if (analysis.isMixedRetainerInvoice) {
          mixedLines = analysis;
          break;
        }
      }
    }

    activeDrafts.push({
      ci,
      cb,
      rawMult,
      effFee,
      nonIntegerMultiple,
      matchedPeriod,
      hasMatchingPeriodOverride,
      mixedLines,
      primaryInv,
    });
  }

  const totalRawMult = activeDrafts.reduce((sum, b) => sum + b.rawMult, 0);
  const activeBucketCount = activeDrafts.length;
  const causesContractOverflow = contractMonths !== null && totalRawMult > contractMonths;

  const baseStartYmVal = startDate ? startDate.getFullYear() * 12 + startDate.getMonth() : 0;
  let cumulativePrevMonths = 0;
  let shiftedPeriodsCount = 0;
  const entries = [];

  for (let idx = 0; idx < activeDrafts.length; idx++) {
    const b = activeDrafts[idx];
    let singleMonthSiblings = 0;
    let multiMonthSiblings = 0;
    for (let j = 0; j < activeDrafts.length; j++) {
      if (j === idx) continue;
      if (activeDrafts[j].rawMult === 1) singleMonthSiblings++;
      else if (activeDrafts[j].rawMult > 1) multiMonthSiblings++;
    }
    const minorityOutlierInMonthlyRetainer =
      singleMonthSiblings >= 2 && singleMonthSiblings > multiMonthSiblings;
    const isSuspectMultiMonth =
      b.rawMult > 1 &&
      effSeriesInterval <= 1 &&
      !b.hasMatchingPeriodOverride &&
      (
        Boolean(b.mixedLines?.isMixedRetainerInvoice) ||
        causesContractOverflow ||
        minorityOutlierInMonthlyRetainer ||
        (b.nonIntegerMultiple && contractMonths !== null && activeBucketCount >= contractMonths)
      );

    const expectedMult = isSuspectMultiMonth ? 1 : b.rawMult;
    if (isSuspectMultiMonth) shiftedPeriodsCount++;

    const schedStartYmVal = baseStartYmVal + cumulativePrevMonths;
    cumulativePrevMonths += expectedMult;
    const startYr = Math.floor(schedStartYmVal / 12);
    const startMo0 = ((schedStartYmVal % 12) + 12) % 12;
    const endYmVal = schedStartYmVal + expectedMult - 1;
    const endYr = Math.floor(endYmVal / 12);
    const endMo0 = ((endYmVal % 12) + 12) % 12;
    const periodStartDate = new Date(startYr, startMo0, 1);
    periodStartDate.setHours(0, 0, 0, 0);
    const endMonthDate = new Date(endYr, endMo0 + 1, 0);
    endMonthDate.setHours(0, 0, 0, 0);
    const periodYm = `${startYr}-${String(startMo0 + 1).padStart(2, "0")}`;
    const periodLabel = expectedMult > 1
      ? `${MONTHS_SHORT[startMo0]} ${startYr}–${MONTHS_SHORT[endMo0]} ${endYr}`
      : `${MONTHS_SHORT[startMo0]} ${startYr}`;

    const periodTarget = resolveFixedRetainerPeriodTargetRevenue({
      baseMonthlyRevenue: feeBudget,
      rowInterval: expectedMult,
      period: b.matchedPeriod,
      jobExtraFields,
      periodIndex: b.matchedPeriod ? Number(b.matchedPeriod.period_index) : b.ci,
      rowOffset: b.cb.rowOffset,
      periodYm: b.matchedPeriod?.period_ym || periodYm,
    });

    entries.push({
      ci: b.ci,
      cb: b.cb,
      rawMult: b.rawMult,
      expectedMult,
      mult: expectedMult,
      isSuspectMultiMonth,
      effFee: b.effFee,
      nonIntegerMultiple: b.nonIntegerMultiple,
      matchedPeriod: b.matchedPeriod,
      hasMatchingPeriodOverride: b.hasMatchingPeriodOverride,
      mixedLines: b.mixedLines,
      primaryInv: b.primaryInv,
      periodStartDate,
      endMonthDate,
      startYr,
      startMo0,
      endYr,
      endMo0,
      periodYm,
      periodLabel,
      periodTarget,
    });
  }

  const genuineMulti = entries.find((e) => !e.isSuspectMultiMonth && e.expectedMult > 1);
  const expectedCadence = effSeriesInterval > 1 ? effSeriesInterval : (genuineMulti ? genuineMulti.expectedMult : 1);
  const scheduleOverflow = contractMonths !== null && totalRawMult > contractMonths;
  const overflowMonths = scheduleOverflow ? totalRawMult - contractMonths : 0;

  return {
    entries,
    contractMonths,
    contractEndYmVal: endDate && jobEndFinite ? endDate.getFullYear() * 12 + endDate.getMonth() : null,
    totalRawMult,
    totalRecognizedMonths: cumulativePrevMonths,
    scheduleOverflow,
    overflowMonths,
    shiftedPeriodsCount,
    expectedCadence,
  };
}

function getRetainerCommissionSummary_(bundle, job) {
  const jobComms =
    bundle?.commissionsByJobId instanceof Map && job?.id
      ? (bundle.commissionsByJobId.get(job.id) || [])
      : [];
  const seriesId = job?.rawJob?.retainer_series_id;
  const seriesComms =
    bundle?.commissionsBySeriesId instanceof Map && seriesId
      ? (bundle.commissionsBySeriesId.get(seriesId) || [])
      : [];
  const seen = new Set();
  const pctComms = [];
  for (const c of [...jobComms, ...seriesComms]) {
    if (!c || (c.id && seen.has(c.id))) continue;
    if (c.id) seen.add(c.id);
    if (c.calc_basis === "fixed_amount") continue;
    const rate = Number(c.rate_pct);
    if (!Number.isFinite(rate) || rate <= 0) continue;
    pctComms.push(c);
  }
  const summary = pctComms
    .map((c) => {
      const rateNum = Math.round(Number(c.rate_pct) * 100) / 100;
      const payee = String(c.payee_display_name || "commission").trim();
      return `${rateNum}% ${payee}`;
    })
    .join(", ");
  return {
    hasRetainerCommission: pctComms.length > 0,
    retainerCommissionSummary: summary,
    count: pctComms.length,
  };
}

function parseLogEntryAgeMs_(entry, nowMs) {
  const rawTs = String(entry?.timestampFormatted || entry?.createdAt || "").trim();
  if (!rawTs) return null;
  const d = parseConfirmedDate_(rawTs);
  if (d && !isNaN(d.getTime())) return nowMs - d.getTime();
  const iso = Date.parse(rawTs);
  if (Number.isFinite(iso)) return nowMs - iso;
  return null;
}

function resolveSeriesIntervalForJob_(bundle, job) {
  const seriesId = job?.rawJob?.retainer_series_id;
  const ser = seriesId && bundle?.seriesById instanceof Map ? bundle.seriesById.get(seriesId) : null;
  const raw = Number(ser?.billing_interval_months);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

// ---------------------------------------------------------------------------
// 10 Pure-Entity Job / Invoice / Expense Checks
// ---------------------------------------------------------------------------

export function findPossibleRetainerInvoiceFromEntities_(
  endClientName,
  expectedDate,
  bundle,
  currentJobEntity = null
) {
  try {
    const invData = Array.isArray(bundle?.invCompCandidateRows)
      ? bundle.invCompCandidateRows
      : [];
    if (invData.length === 0 || !expectedDate) return null;

    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const sameJobRefs = new Set();
    if (currentJobEntity) {
      for (const inv of currentJobEntity.allInvoices || []) {
        if (inv.invoiceRef && !isPlaceholderInvoice(inv.invoiceRef)) {
          sameJobRefs.add(inv.invoiceRef.toUpperCase());
        }
      }
    }

    const windowMs = 7 * 24 * 60 * 60 * 1000;
    const expectedTime = expectedDate.getTime();
    const targetClientLower = String(endClientName || "").toLowerCase();

    const candidates = [];
    for (const row of invData) {
      const invClient = String(row?.[0] || "").trim();
      if (invClient.toLowerCase() !== targetClientLower) continue;
      const sentVal = row?.[6];
      if (!sentVal) continue;
      const sentDate = parseConfirmedDate_(sentVal);
      if (!sentDate || isNaN(sentDate.getTime())) continue;
      if (Math.abs(sentDate.getTime() - expectedTime) > windowMs) continue;

      const invoiceNo = String(row?.[5] || "").trim();
      if (invoiceNo && sameJobRefs.has(invoiceNo.toUpperCase())) continue;
      const invoiceAmt = parseMoney_(row?.[2]);
      const totalExclVAT = parseMoney_(row?.[3]);
      const vatAmount = parseMoney_(row?.[4]);
      const status = String(row?.[9] || "").trim();
      candidates.push({
        invoiceNo,
        amount: totalExclVAT > 0 ? totalExclVAT : invoiceAmt,
        sentDate,
        vatAmount,
        status,
      });
    }
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const aReal =
        String(a.status || "").toLowerCase() === "sent" ||
        String(a.status || "").toLowerCase() === "paid";
      const bReal =
        String(b.status || "").toLowerCase() === "sent" ||
        String(b.status || "").toLowerCase() === "paid";
      if (aReal !== bReal) return aReal ? -1 : 1;
      return Math.abs(a.sentDate.getTime() - expectedTime) - Math.abs(b.sentDate.getTime() - expectedTime);
    });
    const best = candidates[0];

    const result = {
      invoiceNo: best.invoiceNo,
      amount: best.amount,
      sentDate: fmtDateShort_(best.sentDate),
      vatAmount: best.vatAmount || 0,
      status: best.status || "",
      confidence: "medium",
      attachedToRow: null,
    };

    if (best.invoiceNo && confirmedJobs.length > 0) {
      let matchedJob = null;
      let matchedInv = null;
      for (const job of confirmedJobs) {
        const hit = job.allInvoices.find((i) => i.invoiceRef === best.invoiceNo);
        if (hit) {
          matchedJob = job;
          matchedInv = hit;
          break;
        }
      }
      if (!matchedInv) {
        result.confidence = "high";
      } else {
        result.attachedToRow = matchedInv.effectiveRowNum || matchedJob.baseRow;
        const attachedJobInvCount = matchedJob.allInvoices.filter((i) => Boolean(i.invoiceRef)).length;
        if (attachedJobInvCount === 1 && matchedJob.startRaw && matchedJob.endRaw) {
          const jStart = parseConfirmedDate_(matchedJob.startRaw);
          const jEnd = parseConfirmedDate_(matchedJob.endRaw);
          if (jStart && jEnd) {
            const sendMonth = best.sentDate.getMonth();
            const sendYear = best.sentDate.getFullYear();
            const lastDayOfMonth = new Date(sendYear, sendMonth + 1, 0).getDate();
            if (
              jStart.getDate() === 1 &&
              jStart.getMonth() === sendMonth &&
              jStart.getFullYear() === sendYear &&
              jEnd.getDate() === lastDayOfMonth &&
              jEnd.getMonth() === sendMonth &&
              jEnd.getFullYear() === sendYear
            ) {
              result.confidence = "high";
            }
          }
        }
      }
    }
    return result;
  } catch {
    return null;
  }
}

export async function checkRetainerInvoicesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    if (confirmedJobs.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const retainerDurationMode = sharedData?.retainerDurationMode || "Raw date rounding";
    const varRetainerGroups = Object.create(null);

    for (const job of confirmedJobs) {
      const jobTypeLower = job.jobType.toLowerCase();
      if (!jobTypeLower.includes("retainer")) continue;
      if (!job.revenueRaw || !job.startRaw || !job.endRaw) continue;
      if (!job.jobName) continue;

      const vrMeta = parseVariableRetainerTag(job.unevenSplit);
      if (vrMeta) {
        const sKey = (vrMeta.seriesName || job.jobName).toLowerCase();
        const cKey = job.customerName.toLowerCase();
        if (!PROTOTYPE_KEYS.has(cKey) && !PROTOTYPE_KEYS.has(sKey)) {
          const gKey = `${cKey}|||${sKey}`;
          if (!Object.prototype.hasOwnProperty.call(varRetainerGroups, gKey)) {
            varRetainerGroups[gKey] = [];
          }
          varRetainerGroups[gKey].push({ job, vrMeta });
        }
        continue;
      }

      const endDate = parseConfirmedDate_(job.endRaw);
      if (!endDate) continue;
      const startDate = parseConfirmedDate_(job.startRaw);

      const sentInvoices = [];
      collectSentDatesFromInvoices_(job.parentInvoices, sentInvoices);
      for (const cb of job.childBuckets) {
        collectSentDatesFromInvoices_(cb.invoices, sentInvoices);
      }

      const contractMonths = startDate
        ? computeInclusiveRetainerMonths(startDate, endDate, retainerDurationMode)
        : 1;
      const monthlyRevenue = parseMoney_(job.revenueRaw);
      const totalContractValue = monthlyRevenue * contractMonths;
      const totalInvoiced = sumEntityRealInvAmounts_(job.allInvoices).netFeeTotal;

      if (
        job.childBuckets.length === 0 &&
        totalContractValue > 0 &&
        totalInvoiced >= totalContractValue - 0.01
      ) {
        continue;
      }

      const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
      const parsedChildDates = job.childBuckets.map((cb) => {
        const slot0 = cb.invoices.find((i) => i.slotIndex === 0) || cb.invoices[0];
        return slot0 ? parseConfirmedDate_(slot0.sendDateRaw) : null;
      });
      const validChildDates = parsedChildDates.filter(Boolean);
      const childNetAmts = job.childBuckets
        .map((cb) => sumEntityInvBreakdown_(cb.invoices).total)
        .filter((a) => a > 0);

      let intervalMonths = 1;
      if (jobTypeLower.includes("quarter")) {
        intervalMonths = 3;
      } else if (
        jobTypeLower.includes("semi-annual") ||
        jobTypeLower.includes("semiannual") ||
        jobTypeLower.includes("half")
      ) {
        intervalMonths = 6;
      } else if (jobTypeLower.includes("annual") || jobTypeLower.includes("year")) {
        intervalMonths = 12;
      } else if (jobTypeLower.includes("bi-month") || jobTypeLower.includes("bimonth")) {
        intervalMonths = 2;
      } else {
        const matchedMult =
          monthlyRevenue > 0 && childNetAmts.length > 0
            ? [2, 3, 6, 12].find((m) =>
              childNetAmts.every((a) => Math.abs(a / monthlyRevenue - m) <= 0.15)
            )
            : 0;
        if (matchedMult && (validChildDates.length < 2 || matchedMult >= 3)) {
          intervalMonths = matchedMult;
        } else if (validChildDates.length >= 2) {
          const sortedDates = [...validChildDates].sort((a, b) => a.getTime() - b.getTime());
          const cDiffs = [];
          for (let di = 0; di < sortedDates.length - 1; di++) {
            const cDiff =
              sortedDates[di + 1].getFullYear() * 12 +
              sortedDates[di + 1].getMonth() -
              (sortedDates[di].getFullYear() * 12 + sortedDates[di].getMonth());
            if (cDiff > 0) cDiffs.push(cDiff);
          }
          if (cDiffs.length > 0) {
            const counts = Object.create(null);
            let maxC = 0;
            for (const v of cDiffs) {
              counts[v] = (counts[v] || 0) + 1;
              if (counts[v] > maxC) {
                maxC = counts[v];
                intervalMonths = v;
              }
            }
          }
        }
      }
      const expectedPeriodAmount = Math.round(monthlyRevenue * intervalMonths * 100) / 100;

      let anchorChildIdx = -1;
      let anchorMonthVal = null;
      for (let m = job.childBuckets.length - 1; m >= 0; m--) {
        const d = parsedChildDates[m];
        if (!d) continue;
        const mVal = d.getFullYear() * 12 + d.getMonth();
        if (mVal > currentMonthVal) {
          anchorChildIdx = m;
          anchorMonthVal = mVal;
          break;
        }
      }
      if (anchorChildIdx === -1) {
        for (let m = 0; m < job.childBuckets.length; m++) {
          const d = parsedChildDates[m];
          const slot0 =
            job.childBuckets[m].invoices.find((i) => i.slotIndex === 0) ||
            job.childBuckets[m].invoices[0];
          const ref1 = slot0?.invoiceRef || "";
          if (d && ref1 && !isPlaceholderInvoice(ref1)) {
            anchorChildIdx = m;
            anchorMonthVal = d.getFullYear() * 12 + d.getMonth();
            break;
          }
        }
      }

      const periodsForRetJob = sharedData?.relationalBundle?.retainerPeriodsByJobId instanceof Map
        ? (sharedData.relationalBundle.retainerPeriodsByJobId.get(job.id) || [])
        : [];
      let hasUnsentScheduled = false;
      let unsentSendDate = null;
      let unsentExpectedPeriodAmount = expectedPeriodAmount;
      for (let k = 0; k < job.childBuckets.length; k++) {
        const cb = job.childBuckets[k];
        const rowHasRealInv = cb.invoices.some(
          (i) => i.invoiceRef && !isPlaceholderInvoice(i.invoiceRef)
        );
        if (rowHasRealInv) continue;

        const matchedRetPeriod =
          periodsForRetJob.find((p) => {
            const metaOff = Number(p?.metadata?.sourceRowOffset);
            return (Number.isInteger(metaOff) && metaOff === cb.rowOffset) || Number(p?.period_index) === k;
          }) || null;
        const firstBucketInv = cb.invoices.find((i) => i.slotIndex === 0) || cb.invoices[0] || null;
        const schedBucketYm = (() => {
          if (matchedRetPeriod?.period_ym && /^\d{4}-\d{2}$/.test(matchedRetPeriod.period_ym)) return matchedRetPeriod.period_ym;
          let mVal = null;
          if (anchorChildIdx !== -1 && anchorMonthVal !== null) mVal = anchorMonthVal - (anchorChildIdx - k) * intervalMonths;
          else if (startDate) mVal = startDate.getFullYear() * 12 + startDate.getMonth() + k * intervalMonths;
          if (mVal === null) return "";
          const yr = Math.floor(mVal / 12);
          const mo = ((mVal % 12) + 12) % 12;
          return `${yr}-${String(mo + 1).padStart(2, "0")}`;
        })();
        const periodRevTarget = resolveFixedRetainerPeriodTargetRevenue({
          baseMonthlyRevenue: monthlyRevenue,
          rowInterval: intervalMonths,
          period: matchedRetPeriod,
          jobExtraFields: job.rawJob?.extra_fields,
          periodIndex: matchedRetPeriod ? Number(matchedRetPeriod.period_index) : k,
          rowOffset: cb.rowOffset,
          periodYm: schedBucketYm,
        });
        if (periodRevTarget.isOverridden && periodRevTarget.targetRevenue <= 0.005) continue;
        if (periodRevTarget.isOverridden && firstBucketInv && firstBucketInv.amountNum <= 0.005) continue;

        for (const inv of cb.invoices) {
          if (!inv.sendDateRaw || (inv.invoiceRef && !isPlaceholderInvoice(inv.invoiceRef))) continue;
          const rawSentDate2 = parseConfirmedDate_(inv.sendDateRaw);
          if (!rawSentDate2) continue;

          let effectiveSendDate2 = rawSentDate2;
          if (inv.slotIndex === 0) {
            let schedMonthVal = null;
            if (anchorChildIdx !== -1 && anchorMonthVal !== null) {
              schedMonthVal = anchorMonthVal - (anchorChildIdx - k) * intervalMonths;
            } else if (startDate) {
              schedMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() + k * intervalMonths;
            }
            const rawMonthVal = rawSentDate2.getFullYear() * 12 + rawSentDate2.getMonth();
            if (schedMonthVal !== null && rawMonthVal > schedMonthVal) {
              const schedYear = Math.floor(schedMonthVal / 12);
              const schedMonth0 = ((schedMonthVal % 12) + 12) % 12;
              const maxDay = new Date(schedYear, schedMonth0 + 1, 0).getDate();
              effectiveSendDate2 = new Date(schedYear, schedMonth0, Math.min(28, maxDay));
            }
          }

          if (effectiveSendDate2 < today) {
            hasUnsentScheduled = true;
            unsentSendDate = effectiveSendDate2;
            unsentExpectedPeriodAmount = periodRevTarget.isOverridden
              ? periodRevTarget.targetRevenue
              : expectedPeriodAmount;
            break;
          }
        }
        if (hasUnsentScheduled) break;
      }

      const clientNameRow = job.customerName;
      const jobName = job.jobName;
      if (hasUnsentScheduled) {
        sentInvoices.sort((a, b) => a.getTime() - b.getTime());
        const lastRealSent = sentInvoices.length > 0 ? sentInvoices[sentInvoices.length - 1] : null;
        const possibleMatch1 = findPossibleRetainerInvoiceFromEntities_(
          clientNameRow,
          unsentSendDate,
          bundle,
          job
        );
        let detail1 = `${clientNameRow} - ${jobName}: invoice was scheduled for ${fmtDateShort_(unsentSendDate)} but has no reference number - it may not have been sent yet.`;
        let possibleMatchCase1 = "";
        if (possibleMatch1) {
          const match1Status = String(possibleMatch1.status || "").toLowerCase();
          const match1IsReal = match1Status === "sent" || match1Status === "paid";
          if (match1IsReal) {
            const match1Differs = Math.abs(possibleMatch1.amount - unsentExpectedPeriodAmount) > 0.01;
            possibleMatchCase1 = match1Differs ? "changed" : "matches";
            if (match1Differs) {
              detail1 += `\nPossible match: invoice ${possibleMatch1.invoiceNo} for £${possibleMatch1.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch1.sentDate} (confidence: ${possibleMatch1.confidence})${possibleMatch1.attachedToRow ? " - already attached to a confirmed job in Pulse" : " - not yet attached to any confirmed job"}. This may mean the retainer value has changed.`;
            } else {
              detail1 += `\nInvoice ${possibleMatch1.invoiceNo} for £${possibleMatch1.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch1.sentDate}, matching the expected retainer amount${possibleMatch1.attachedToRow ? " - already attached to a confirmed job in Pulse." : ", but not yet attached to this confirmed job."}`;
            }
          } else {
            possibleMatchCase1 = "draft";
            detail1 += `\nNote: invoice ${possibleMatch1.invoiceNo} for £${possibleMatch1.amount.toFixed(2)}${possibleMatch1.attachedToRow ? " already exists on a confirmed job in Pulse" : " already exists"} but is still marked "${possibleMatch1.status || "unsent"}" - it likely just needs sending.`;
          }
        }
        const expectedDateStr1 = unsentSendDate ? fmtDateShort_(unsentSendDate) : "";
        alerts.push({
          alertType: "retainer_invoice",
          alertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}|${expectedDateStr1}`,
          legacyAlertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}`,
          heading: "Retainer invoice not sent",
          detail: detail1,
          jobName,
          endClientName: clientNameRow,
          confirmedRow: job.baseRow,
          stableJobKey: `${clientNameRow}|${jobName}`,
          revenue: String(job.revenueRaw || ""),
          startDate: startDate ? fmtDateShort_(startDate) : "",
          endDate: fmtDateShort_(endDate),
          lastInvoiceDate: lastRealSent ? fmtDateShort_(lastRealSent) : "",
          expectedByDate: expectedDateStr1,
          possibleMatchInvoiceNo: possibleMatch1?.invoiceNo || "",
          possibleMatchAmount: String(possibleMatch1?.amount || ""),
          possibleMatchSentDate: possibleMatch1?.sentDate || "",
          possibleMatchVatAmount: String(possibleMatch1?.vatAmount || 0),
          possibleMatchStatus: possibleMatch1?.status || "",
          possibleMatchConfidence: possibleMatch1?.confidence || "",
          possibleMatchConfirmedRow: possibleMatch1?.attachedToRow ? String(possibleMatch1.attachedToRow) : "",
          possibleMatchCase: possibleMatchCase1,
        });
        continue;
      }

      if (sentInvoices.length === 0) continue;

      sentInvoices.sort((a, b) => a.getTime() - b.getTime());
      const lastInvoice = sentInvoices[sentInvoices.length - 1];
      let frequencyDays = 30;
      if (sentInvoices.length >= 2) {
        frequencyDays = inferFrequency_(sentInvoices);
      } else if (monthlyRevenue > 0) {
        let firstInvAmt = sumEntityRealInvAmounts_(job.parentInvoices).netFeeTotal;
        if (firstInvAmt <= 0) {
          for (const cb of job.childBuckets) {
            const cbReal = sumEntityRealInvAmounts_(cb.invoices).netFeeTotal;
            if (cbReal > 0) {
              firstInvAmt = cbReal;
              break;
            }
          }
        }
        if (firstInvAmt > 0) {
          const ratio = Math.round(firstInvAmt / monthlyRevenue);
          if (ratio >= 2) {
            const standards = [30, 60, 90, 180, 365];
            const targetDays = ratio * 30;
            let closest2 = standards[0];
            let minDiff2 = Math.abs(targetDays - standards[0]);
            for (let si = 1; si < standards.length; si++) {
              const diff2 = Math.abs(targetDays - standards[si]);
              if (diff2 < minDiff2) {
                minDiff2 = diff2;
                closest2 = standards[si];
              }
            }
            frequencyDays = closest2;
          }
        }
      }

      const expectedBy = new Date(lastInvoice.getTime() + (frequencyDays + 5) * 86400000);
      expectedBy.setHours(0, 0, 0, 0);
      const nextPeriodStart = new Date(lastInvoice.getTime() + frequencyDays * 86400000);

      const isArrearsSchedule = Boolean(
        startDate &&
        validChildDates.length > 0 &&
        validChildDates[0].getTime() >
          new Date(startDate.getFullYear(), startDate.getMonth() + intervalMonths, 0, 23, 59, 59).getTime()
      );
      const effectiveEndForSchedule = isArrearsSchedule
        ? new Date(endDate.getFullYear(), endDate.getMonth() + intervalMonths + 1, 0, 23, 59, 59)
        : endDate;

      const contractFullyInvoiced =
        totalContractValue > 0 && totalInvoiced >= totalContractValue - 0.01;
      const expectedTotalPeriods =
        startDate && intervalMonths > 0 ? Math.max(1, Math.ceil(contractMonths / intervalMonths)) : 0;
      const sentInvoiceRowCount =
        (sumEntityRealInvAmounts_(job.parentInvoices).netFeeTotal > 0 ? 1 : 0) +
        job.childBuckets.filter((cb) => sumEntityRealInvAmounts_(cb.invoices).netFeeTotal > 0).length;
      const pausedPeriodCount = job.childBuckets.filter((cb, idx) => {
        if (cb.invoices.some((i) => i.invoiceRef && !isPlaceholderInvoice(i.invoiceRef))) return false;
        const matchedP =
          periodsForRetJob.find((p) => {
            const metaOff = Number(p?.metadata?.sourceRowOffset);
            return (Number.isInteger(metaOff) && metaOff === cb.rowOffset) || Number(p?.period_index) === idx;
          }) || null;
        const t = resolveFixedRetainerPeriodTargetRevenue({
          baseMonthlyRevenue: monthlyRevenue,
          rowInterval: intervalMonths,
          period: matchedP,
          jobExtraFields: job.rawJob?.extra_fields,
          periodIndex: matchedP ? Number(matchedP.period_index) : idx,
          rowOffset: cb.rowOffset,
          periodYm: matchedP?.period_ym || "",
        });
        return t.isOverridden && t.targetRevenue <= 0.005;
      }).length;
      const allExpectedPeriodsSent =
        expectedTotalPeriods > 0 && sentInvoiceRowCount + pausedPeriodCount >= expectedTotalPeriods;

      if (
        today > expectedBy &&
        effectiveEndForSchedule > nextPeriodStart &&
        !contractFullyInvoiced &&
        !allExpectedPeriodsSent
      ) {
        const possibleMatch2 = findPossibleRetainerInvoiceFromEntities_(
          clientNameRow,
          expectedBy,
          bundle,
          job
        );
        let detail2 = `${clientNameRow} - ${jobName}, last invoice sent ${fmtDateShort_(lastInvoice)}, next one had been expected by ${fmtDateShort_(expectedBy)}. Check whether retainer has ended.`;
        let possibleMatchCase = "";
        if (possibleMatch2) {
          const match2Status = String(possibleMatch2.status || "").toLowerCase();
          const match2IsReal = match2Status === "sent" || match2Status === "paid";
          if (match2IsReal) {
            const match2Differs = Math.abs(possibleMatch2.amount - expectedPeriodAmount) > 0.01;
            possibleMatchCase = match2Differs ? "changed" : "matches";
            if (match2Differs) {
              detail2 += `\nPossible match: invoice ${possibleMatch2.invoiceNo} for £${possibleMatch2.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch2.sentDate} (confidence: ${possibleMatch2.confidence})${possibleMatch2.attachedToRow ? " - already attached to a confirmed job in Pulse" : " - not yet attached to any confirmed job"}. This may mean the retainer value has changed.`;
            } else {
              detail2 += `\nInvoice ${possibleMatch2.invoiceNo} for £${possibleMatch2.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch2.sentDate}, matching the expected retainer amount${possibleMatch2.attachedToRow ? " - already attached to a confirmed job in Pulse." : ", but not yet attached to this confirmed job."}`;
            }
          } else {
            possibleMatchCase = "draft";
            detail2 += `\nNote: invoice ${possibleMatch2.invoiceNo} for £${possibleMatch2.amount.toFixed(2)}${possibleMatch2.attachedToRow ? " already exists on a confirmed job in Pulse" : " already exists"} but is still marked "${possibleMatch2.status || "unsent"}" - it likely just needs sending.`;
          }
        }
        const expectedDateStr2 = fmtDateShort_(expectedBy);
        alerts.push({
          alertType: "retainer_invoice",
          alertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}|${expectedDateStr2}`,
          legacyAlertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}`,
          heading: "Retainer job expected invoice not sent",
          detail: detail2,
          jobName,
          endClientName: clientNameRow,
          confirmedRow: job.baseRow,
          stableJobKey: `${clientNameRow}|${jobName}`,
          revenue: String(job.revenueRaw || ""),
          startDate: startDate ? fmtDateShort_(startDate) : "",
          endDate: fmtDateShort_(endDate),
          frequencyDays,
          lastInvoiceDate: fmtDateShort_(lastInvoice),
          expectedByDate: expectedDateStr2,
          possibleMatchInvoiceNo: possibleMatch2?.invoiceNo || "",
          possibleMatchAmount: String(possibleMatch2?.amount || ""),
          possibleMatchSentDate: possibleMatch2?.sentDate || "",
          possibleMatchVatAmount: String(possibleMatch2?.vatAmount || 0),
          possibleMatchStatus: possibleMatch2?.status || "",
          possibleMatchConfidence: possibleMatch2?.confidence || "",
          possibleMatchConfirmedRow: possibleMatch2?.attachedToRow ? String(possibleMatch2.attachedToRow) : "",
          possibleMatchCase,
        });
      }
    }

    for (const groupItems of Object.values(varRetainerGroups)) {
      for (const { job, vrMeta } of groupItems) {
        const realInvCount = job.allInvoices.filter(
          (i) => i.invoiceRef && !isPlaceholderInvoice(i.invoiceRef)
        ).length;
        if (realInvCount > 0) continue;

        const mStart = parseConfirmedDate_(job.startRaw);
        const mEnd = parseConfirmedDate_(job.endRaw);
        if (!mStart || !mEnd) continue;

        const firstParentInv =
          job.parentInvoices.find((i) => i.slotIndex === 0) || job.parentInvoices[0];
        let expectedSendDate = firstParentInv ? parseConfirmedDate_(firstParentInv.sendDateRaw) : null;
        if (!expectedSendDate) {
          const day = Math.min(
            vrMeta.sendDay || 28,
            new Date(mStart.getFullYear(), mStart.getMonth() + 1, 0).getDate()
          );
          expectedSendDate = new Date(mStart.getFullYear(), mStart.getMonth(), day);
        }
        if (expectedSendDate >= today) continue;

        const clientNameRow = job.customerName;
        const jobName = job.jobName;
        const monthlyRevenue = parseMoney_(job.revenueRaw);
        const possibleMatch = findPossibleRetainerInvoiceFromEntities_(
          clientNameRow,
          expectedSendDate,
          bundle,
          job
        );
        let detail = `${clientNameRow} - ${jobName}: invoice was scheduled for ${fmtDateShort_(expectedSendDate)} but has no reference number - it may not have been sent yet.`;
        let possibleMatchCase = "";
        if (possibleMatch) {
          const mStatus = String(possibleMatch.status || "").toLowerCase();
          const mIsReal = mStatus === "sent" || mStatus === "paid";
          if (mIsReal) {
            const mDiffers = Math.abs(possibleMatch.amount - monthlyRevenue) > 0.01;
            possibleMatchCase = mDiffers ? "changed" : "matches";
            detail += mDiffers
              ? `\nPossible match: invoice ${possibleMatch.invoiceNo} for £${possibleMatch.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch.sentDate} (confidence: ${possibleMatch.confidence})${possibleMatch.attachedToRow ? " - already attached to a confirmed job in Pulse" : " - not yet attached to any confirmed job"}.`
              : `\nInvoice ${possibleMatch.invoiceNo} for £${possibleMatch.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch.sentDate}, matching the expected amount${possibleMatch.attachedToRow ? " - already attached to a confirmed job in Pulse." : ", but not yet attached to this confirmed job."}`;
          } else {
            possibleMatchCase = "draft";
            detail += `\nNote: invoice ${possibleMatch.invoiceNo} for £${possibleMatch.amount.toFixed(2)}${possibleMatch.attachedToRow ? " already exists on a confirmed job in Pulse" : " already exists"} but is still marked "${possibleMatch.status || "unsent"}" - it likely just needs sending.`;
          }
        }
        const expectedDateStr = fmtDateShort_(expectedSendDate);
        alerts.push({
          alertType: "retainer_invoice",
          alertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}|${expectedDateStr}`,
          legacyAlertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}`,
          heading: "Retainer invoice not sent",
          detail,
          jobName,
          endClientName: clientNameRow,
          confirmedRow: job.baseRow,
          stableJobKey: `${clientNameRow}|${jobName}`,
          revenue: String(job.revenueRaw || ""),
          startDate: fmtDateShort_(mStart),
          endDate: fmtDateShort_(mEnd),
          expectedByDate: expectedDateStr,
          isVariableRetainer: true,
          possibleMatchInvoiceNo: possibleMatch?.invoiceNo || "",
          possibleMatchAmount: String(possibleMatch?.amount || ""),
          possibleMatchSentDate: possibleMatch?.sentDate || "",
          possibleMatchVatAmount: String(possibleMatch?.vatAmount || 0),
          possibleMatchStatus: possibleMatch?.status || "",
          possibleMatchConfidence: possibleMatch?.confidence || "",
          possibleMatchConfirmedRow: possibleMatch?.attachedToRow ? String(possibleMatch.attachedToRow) : "",
          possibleMatchCase,
        });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkRevenueMismatchFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const { confirmedJobs } = getProactiveEntitiesFromBundle(sharedData?.relationalBundle);
    if (confirmedJobs.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const fxIndex = buildAccountingInvoiceCurrencyIndex_(sharedData);
    const cnAllocIndex = buildCreditNoteAllocationIndex_(sharedData);
    const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);
    const baseCurrency = resolveProactiveBaseCurrency_(sharedData);
    const TOLERANCE = 1.00;
    const r2 = (n) => Math.round(n * 100) / 100;

    for (const job of confirmedJobs) {
      if ((!hasValStr_(job.revenueRaw) && !hasValStr_(job.rechargedRaw)) || !job.startRaw || !job.endRaw) {
        continue;
      }

      const feeBudget = r2(parseMoney_(job.revenueRaw));
      const rechargedBudget = r2(parseMoney_(job.rechargedRaw));
      const billableBudget = r2(feeBudget + rechargedBudget);
      const isRetainer = job.jobType.toLowerCase().includes("retainer");
      const isFixedRetainer = isFixedRetainerJob_(job);
      const isVarRetainer = isVariableRetainerJob_(job);
      const jobTypeLabel = isRetainer ? "Retainer" : "Project";

      if (billableBudget <= 0) {
        const bd0 = sumEntityInvBreakdown_(job.allInvoices);
        if (bd0.total > 0) {
          const stableKey0 = buildStableJobKey_(
            job.customerName,
            job.jobName,
            job.projectCode,
            job.startRaw,
            job.endRaw
          );
          alerts.push({
            alertType: "revenue_mismatch",
            alertKey: `revenue_mismatch|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|rev:0.00|inv:${bd0.total.toFixed(2)}`,
            legacyAlertKey: `revenue_mismatch|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}`,
            stableJobKey: stableKey0,
            ...(job.id ? { jobUuid: job.id } : {}),
            rechargedOnlyMismatch: false,
            heading: "Revenue / total invoiced mismatch",
            detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: revenue = £0.00 but total invoiced (incl. placeholders) = £${bd0.total.toFixed(2)} - job revenue appears to be missing or not yet set.`,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            jobType: jobTypeLabel,
            isRetainer,
            ...(isVarRetainer ? { isVariableRetainer: true } : {}),
            recognitionSource: "job_budget",
            recognisedRevenue: "0.00",
            endDate: job.endRaw ? toSheetDateFormat(job.endRaw) : "",
            revenue: "0.00",
            feeRevenue: "0.00",
            rechargedExpenses: "0.00",
            billableBudget: "0.00",
            totalInvoiced: bd0.total.toFixed(2),
            feeInvoiced: bd0.feeTotal.toFixed(2),
            rechargedInvoiced: bd0.rechargedTotal.toFixed(2),
            manualPlaceholderCount: bd0.manualPlaceholderCount,
            manualPlaceholderTotal: bd0.manualPlaceholderTotal.toFixed(2),
            manualPlaceholderFee: bd0.manualPlaceholderFeeTotal.toFixed(2),
            manualPlaceholderRecharged: bd0.manualPlaceholderRecharged.toFixed(2),
            autoPlaceholderCount: bd0.autoPlaceholderCount,
            autoPlaceholderTotal: bd0.autoPlaceholderTotal.toFixed(2),
            actualTotalInvoiced: bd0.actualTotal.toFixed(2),
            actualFeeInvoiced: bd0.actualFeeTotal.toFixed(2),
            actualRechargedInvoiced: bd0.actualRechargedTotal.toFixed(2),
            diff: bd0.total.toFixed(2),
            rechargedDiff: bd0.rechargedTotal.toFixed(2),
            metadata: {
              jobClient: job.customerName,
              endClientName: job.customerName,
              jobName: job.jobName,
              projectCode: job.projectCode,
              confirmedRow: job.baseRow,
              ...(job.id ? { jobUuid: job.id } : {}),
              jobType: jobTypeLabel,
              isRetainer,
              ...(isVarRetainer ? { isVariableRetainer: true } : {}),
              recognitionSource: "job_budget",
              recognisedRevenue: "0.00",
            },
          });
        }
        continue;
      }

      const startDate = parseConfirmedDate_(job.startRaw);
      if (startDate && startDate > today) continue;
      if (!job.jobName) continue;
      if (isFixedRetainer) {
        const directCostsAmt = parseMoney_(job.directCostsRaw);
        const allBd = sumEntityInvBreakdown_(job.allInvoices);
        const rechargedDiffRet = r2(allBd.rechargedTotal - rechargedBudget);
        const stableKeyRet = buildStableJobKey_(
          job.customerName,
          job.jobName,
          job.projectCode,
          job.startRaw,
          job.endRaw
        );
        if ((rechargedBudget > 0.01 || allBd.rechargedTotal > 0.01) && Math.abs(rechargedDiffRet) > TOLERANCE) {
          alerts.push({
            alertType: "revenue_mismatch",
            alertKey: `revenue_mismatch|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|rech:${rechargedBudget.toFixed(2)}|rechInv:${allBd.rechargedTotal.toFixed(2)}`,
            legacyAlertKey: `revenue_mismatch|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}`,
            stableJobKey: stableKeyRet,
            ...(job.id ? { jobUuid: job.id } : {}),
            rechargedOnlyMismatch: true,
            heading: "Revenue / recharged expenses mismatch",
            detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: invoiced recharged expenses (£${allBd.rechargedTotal.toFixed(2)}) do not match job recharged expenses (£${rechargedBudget.toFixed(2)}) - difference of £${Math.abs(rechargedDiffRet).toFixed(2)}`,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            jobType: "Retainer",
            isRetainer: true,
            recognitionSource: "job_budget",
            recognisedRevenue: feeBudget.toFixed(2),
            endDate: job.endRaw ? toSheetDateFormat(job.endRaw) : "",
            revenue: billableBudget.toFixed(2),
            feeRevenue: feeBudget.toFixed(2),
            rechargedExpenses: rechargedBudget.toFixed(2),
            billableBudget: billableBudget.toFixed(2),
            totalInvoiced: allBd.total.toFixed(2),
            feeInvoiced: allBd.feeTotal.toFixed(2),
            rechargedInvoiced: allBd.rechargedTotal.toFixed(2),
            manualPlaceholderCount: allBd.manualPlaceholderCount,
            manualPlaceholderTotal: allBd.manualPlaceholderTotal.toFixed(2),
            manualPlaceholderFee: allBd.manualPlaceholderFeeTotal.toFixed(2),
            manualPlaceholderRecharged: allBd.manualPlaceholderRecharged.toFixed(2),
            autoPlaceholderCount: allBd.autoPlaceholderCount,
            autoPlaceholderTotal: allBd.autoPlaceholderTotal.toFixed(2),
            actualTotalInvoiced: allBd.actualTotal.toFixed(2),
            actualFeeInvoiced: allBd.actualFeeTotal.toFixed(2),
            actualRechargedInvoiced: allBd.actualRechargedTotal.toFixed(2),
            diff: Math.abs(rechargedDiffRet).toFixed(2),
            rechargedDiff: Math.abs(rechargedDiffRet).toFixed(2),
            metadata: {
              jobClient: job.customerName,
              endClientName: job.customerName,
              jobName: job.jobName,
              projectCode: job.projectCode,
              confirmedRow: job.baseRow,
              ...(job.id ? { jobUuid: job.id } : {}),
              jobType: "Retainer",
              isRetainer: true,
              recognitionSource: "job_budget",
              recognisedRevenue: feeBudget.toFixed(2),
            },
          });
        }

        if (startDate && job.childBuckets.length > 0) {
          const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
          const jobEndDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
          const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
          const periodsForJob = sharedData?.relationalBundle?.retainerPeriodsByJobId instanceof Map
            ? (sharedData.relationalBundle.retainerPeriodsByJobId.get(job.id) || [])
            : [];
          const effectiveBuckets = resolveEffectiveFixedRetainerChildBuckets_(
            job.childBuckets,
            job.customerName,
            cnAllocIndex
          );
          const schedule = resolveFixedRetainerChildSchedule_({
            effectiveBuckets,
            feeBudget,
            startDate,
            endDate: jobEndDate,
            jobEndFinite,
            seriesInterval: resolveSeriesIntervalForJob_(sharedData?.relationalBundle, job),
            retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
            customerName: job.customerName,
            lineItemsIndex,
            periodsForJob,
            jobExtraFields: job.rawJob?.extra_fields,
          });
          const commInfo = getRetainerCommissionSummary_(sharedData?.relationalBundle, job);
          for (const entry of schedule.entries) {
            const {
              ci,
              cb,
              expectedMult: mult,
              periodStartDate,
              endMonthDate,
              periodYm,
              periodLabel,
              matchedPeriod,
              periodTarget,
              mixedLines,
              primaryInv,
            } = entry;
            if (jobEndFinite && periodStartDate > jobEndDate) continue;
            const cbBd = sumEntityInvBreakdown_(cb.invoices);
            if (isFutureOrUnstartedDraftRetainerPeriod_(periodStartDate, cb.invoices, today)) continue;
            const isFxPeriod = hasForeignCurrencyRetainerInvoice_(cb.invoices, job.customerName, fxIndex, baseCurrency);
            const periodTolerance = isFxPeriod
              ? Math.max(TOLERANCE, r2(periodTarget.targetRevenue * FX_RETAINER_TOLERANCE_PCT))
              : TOLERANCE;
            if (cbBd.feeTotal - periodTarget.targetRevenue > periodTolerance && cbBd.actualFeeTotal > 0.005) {
              const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
                periodInvoices: cb.invoices,
                periodExpenses: cb.expenses,
                baseMonthlyRevenue: feeBudget,
                baseMonthlyDirectCosts: directCostsAmt,
                rowInterval: mult,
              });
              const overDiff = r2(cbBd.feeTotal - periodTarget.targetRevenue);
              const periodStableKey = `${stableKeyRet}|period:${periodYm}`;
              const periodIdxResolved = matchedPeriod ? Number(matchedPeriod.period_index) : ci;
              const endStr = fmtDateShort_(endMonthDate);
              const isMixed = Boolean(mixedLines?.isMixedRetainerInvoice);
              const heading = isMixed
                ? "Retainer invoice includes extra ad-hoc items"
                : "Retainer period revenue / invoiced mismatch";
              const detailSuffix = isMixed
                ? ` (invoice ${primaryInv?.invoiceRef || ""} splits into £${mixedLines.retainerTotal.toFixed(2)} retainer + £${mixedLines.extraTotal.toFixed(2)} extra ad-hoc items)`
                : (schedule.scheduleOverflow ? ` — billing schedule overflows contract by ${schedule.overflowMonths} month${schedule.overflowMonths === 1 ? "" : "s"}` : "");
              const primaryInvSendDate = primaryInv?.sendDateRaw ? toSheetDateFormat(primaryInv.sendDateRaw) : "";
              const primaryInvDaysToPay =
                primaryInv?.daysToPayRaw !== "" && primaryInv?.daysToPayRaw !== null && primaryInv?.daysToPayRaw !== undefined
                  ? String(primaryInv.daysToPayRaw)
                  : "";
              alerts.push({
                alertType: "revenue_mismatch",
                alertKey: `revenue_mismatch|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|period:${periodYm}|rev:${periodTarget.targetRevenue.toFixed(2)}|inv:${cbBd.feeTotal.toFixed(2)}`,
                legacyAlertKey: `revenue_mismatch|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|period:${periodYm}`,
                stableJobKey: periodStableKey,
                ...(job.id ? { jobUuid: job.id } : {}),
                ...(matchedPeriod?.id ? { retainerPeriodId: matchedPeriod.id } : {}),
                jobType: "Retainer",
                isRetainer: true,
                isFixedRetainerPeriod: true,
                ...recSnap,
                periodIndex: periodIdxResolved,
                rowOffset: cb.rowOffset,
                periodYm,
                periodLabel,
                ...(isMixed ? { mixedRetainerSplit: mixedLines } : {}),
                primaryInvoiceRef: primaryInv?.invoiceRef || "",
                primaryJobInvoiceId: primaryInv?.id || "",
                primaryInvoiceSendDate: primaryInvSendDate,
                primaryInvoiceDaysToPay: primaryInvDaysToPay,
                primaryInvoiceStatus: primaryInv?.status || "",
                hasRetainerCommission: commInfo.hasRetainerCommission,
                retainerCommissionSummary: commInfo.retainerCommissionSummary,
                scheduleOverflow: schedule.scheduleOverflow,
                overflowMonths: schedule.overflowMonths,
                shiftedPeriodsCount: schedule.shiftedPeriodsCount,
                contractMonths: schedule.contractMonths,
                totalRecognizedMonths: schedule.totalRecognizedMonths,
                rechargedOnlyMismatch: false,
                heading,
                detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} (${periodLabel}): expected period fee = £${periodTarget.targetRevenue.toFixed(2)}, invoiced fee = £${cbBd.feeTotal.toFixed(2)} - over-billed by £${overDiff.toFixed(2)}${detailSuffix}`,
                jobName: job.jobName,
                endClientName: job.customerName,
                projectCode: job.projectCode,
                confirmedRow: cb.sheetRow,
                endDate: endStr,
                revenue: periodTarget.targetRevenue.toFixed(2),
                feeRevenue: periodTarget.targetRevenue.toFixed(2),
                rechargedExpenses: "0.00",
                billableBudget: periodTarget.targetRevenue.toFixed(2),
                totalInvoiced: cbBd.feeTotal.toFixed(2),
                feeInvoiced: cbBd.feeTotal.toFixed(2),
                rechargedInvoiced: "0.00",
                manualPlaceholderCount: cbBd.manualPlaceholderCount,
                manualPlaceholderTotal: cbBd.manualPlaceholderTotal.toFixed(2),
                manualPlaceholderFee: cbBd.manualPlaceholderFeeTotal.toFixed(2),
                manualPlaceholderRecharged: cbBd.manualPlaceholderRecharged.toFixed(2),
                autoPlaceholderCount: cbBd.autoPlaceholderCount,
                autoPlaceholderTotal: cbBd.autoPlaceholderTotal.toFixed(2),
                actualTotalInvoiced: cbBd.actualFeeTotal.toFixed(2),
                actualFeeInvoiced: cbBd.actualFeeTotal.toFixed(2),
                actualRechargedInvoiced: "0.00",
                diff: overDiff.toFixed(2),
                rechargedDiff: "0.00",
                metadata: {
                  jobClient: job.customerName,
                  endClientName: job.customerName,
                  jobName: job.jobName,
                  projectCode: job.projectCode,
                  confirmedRow: cb.sheetRow,
                  ...(job.id ? { jobUuid: job.id } : {}),
                  ...(matchedPeriod?.id ? { retainerPeriodId: matchedPeriod.id } : {}),
                  jobType: "Retainer",
                  isRetainer: true,
                  isFixedRetainerPeriod: true,
                  ...recSnap,
                  periodIndex: periodIdxResolved,
                  rowOffset: cb.rowOffset,
                  periodYm,
                  periodLabel,
                  ...(isMixed ? { mixedRetainerSplit: mixedLines } : {}),
                  primaryInvoiceRef: primaryInv?.invoiceRef || "",
                  primaryJobInvoiceId: primaryInv?.id || "",
                  primaryInvoiceSendDate: primaryInvSendDate,
                  primaryInvoiceDaysToPay: primaryInvDaysToPay,
                  primaryInvoiceStatus: primaryInv?.status || "",
                  hasRetainerCommission: commInfo.hasRetainerCommission,
                  retainerCommissionSummary: commInfo.retainerCommissionSummary,
                  scheduleOverflow: schedule.scheduleOverflow,
                  overflowMonths: schedule.overflowMonths,
                  shiftedPeriodsCount: schedule.shiftedPeriodsCount,
                  contractMonths: schedule.contractMonths,
                  totalRecognizedMonths: schedule.totalRecognizedMonths,
                  endDate: endStr,
                  revenue: periodTarget.targetRevenue.toFixed(2),
                  feeRevenue: periodTarget.targetRevenue.toFixed(2),
                  billableBudget: periodTarget.targetRevenue.toFixed(2),
                  totalInvoiced: cbBd.feeTotal.toFixed(2),
                  feeInvoiced: cbBd.feeTotal.toFixed(2),
                  diff: overDiff.toFixed(2),
                  stableJobKey: periodStableKey,
                },
              });
            }
          }
        }
        continue;
      }

      const bd = sumEntityInvBreakdown_(job.allInvoices);
      if (bd.total === 0) continue;

      const billableDiff = r2(bd.total - billableBudget);
      const rechargedDiff = r2(bd.rechargedTotal - rechargedBudget);
      const isFxRetainer = isRetainer && hasForeignCurrencyRetainerInvoice_(job.allInvoices, job.customerName, fxIndex, baseCurrency);
      const billableTol = isFxRetainer
        ? Math.max(TOLERANCE, r2(billableBudget * FX_RETAINER_TOLERANCE_PCT))
        : TOLERANCE;
      if (Math.abs(billableDiff) <= billableTol && Math.abs(rechargedDiff) <= TOLERANCE) continue;

      let detail;
      if (Math.abs(billableDiff) > billableTol) {
        const budgetDesc =
          rechargedBudget > 0
            ? `billable budget = £${billableBudget.toFixed(2)} (£${feeBudget.toFixed(2)} fee + £${rechargedBudget.toFixed(2)} recharged)`
            : `revenue = £${billableBudget.toFixed(2)}`;
        const invDesc =
          bd.rechargedTotal > 0 || rechargedBudget > 0
            ? `total invoiced (incl. placeholders) = £${bd.total.toFixed(2)} (£${bd.feeTotal.toFixed(2)} fee + £${bd.rechargedTotal.toFixed(2)} recharged)`
            : `total invoiced (incl. placeholders) = £${bd.total.toFixed(2)}`;
        detail = `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: ${budgetDesc}, ${invDesc} - difference of £${Math.abs(billableDiff).toFixed(2)}`;
      } else {
        detail = `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: total invoiced (£${bd.total.toFixed(2)}) matches billable budget (£${billableBudget.toFixed(2)}), but invoiced recharged expenses (£${bd.rechargedTotal.toFixed(2)}) do not match job recharged expenses (£${rechargedBudget.toFixed(2)}) - difference of £${Math.abs(rechargedDiff).toFixed(2)}`;
      }

      const baseAlertKey = `revenue_mismatch|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|rev:${billableBudget.toFixed(2)}|inv:${bd.total.toFixed(2)}`;
      const isRechOnly = Math.abs(billableDiff) <= billableTol && Math.abs(rechargedDiff) > TOLERANCE;
      const alertKey = isRechOnly
        ? `${baseAlertKey}|rech:${rechargedBudget.toFixed(2)}|rechInv:${bd.rechargedTotal.toFixed(2)}`
        : baseAlertKey;
      const reportedDiff = Math.abs(billableDiff) > billableTol ? Math.abs(billableDiff) : Math.abs(rechargedDiff);
      const stableKey = buildStableJobKey_(
        job.customerName,
        job.jobName,
        job.projectCode,
        job.startRaw,
        job.endRaw
      );

      alerts.push({
        alertType: "revenue_mismatch",
        alertKey,
        legacyAlertKey: `revenue_mismatch|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}`,
        stableJobKey: stableKey,
        ...(job.id ? { jobUuid: job.id } : {}),
        rechargedOnlyMismatch: isRechOnly,
        heading: "Revenue / total invoiced mismatch",
        detail,
        jobName: job.jobName,
        endClientName: job.customerName,
        projectCode: job.projectCode,
        confirmedRow: job.baseRow,
        jobType: jobTypeLabel,
        isRetainer,
        ...(isVarRetainer ? { isVariableRetainer: true } : {}),
        recognitionSource: "job_budget",
        recognisedRevenue: feeBudget.toFixed(2),
        endDate: job.endRaw ? toSheetDateFormat(job.endRaw) : "",
        revenue: billableBudget.toFixed(2),
        feeRevenue: feeBudget.toFixed(2),
        rechargedExpenses: rechargedBudget.toFixed(2),
        billableBudget: billableBudget.toFixed(2),
        totalInvoiced: bd.total.toFixed(2),
        feeInvoiced: bd.feeTotal.toFixed(2),
        rechargedInvoiced: bd.rechargedTotal.toFixed(2),
        manualPlaceholderCount: bd.manualPlaceholderCount,
        manualPlaceholderTotal: bd.manualPlaceholderTotal.toFixed(2),
        manualPlaceholderFee: bd.manualPlaceholderFeeTotal.toFixed(2),
        manualPlaceholderRecharged: bd.manualPlaceholderRecharged.toFixed(2),
        autoPlaceholderCount: bd.autoPlaceholderCount,
        autoPlaceholderTotal: bd.autoPlaceholderTotal.toFixed(2),
        actualTotalInvoiced: bd.actualTotal.toFixed(2),
        actualFeeInvoiced: bd.actualFeeTotal.toFixed(2),
        actualRechargedInvoiced: bd.actualRechargedTotal.toFixed(2),
        diff: reportedDiff.toFixed(2),
        rechargedDiff: Math.abs(rechargedDiff).toFixed(2),
        metadata: {
          jobClient: job.customerName,
          endClientName: job.customerName,
          jobName: job.jobName,
          projectCode: job.projectCode,
          confirmedRow: job.baseRow,
          ...(job.id ? { jobUuid: job.id } : {}),
          jobType: jobTypeLabel,
          isRetainer,
          ...(isVarRetainer ? { isVariableRetainer: true } : {}),
          recognitionSource: "job_budget",
          recognisedRevenue: feeBudget.toFixed(2),
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkDirectCostsMismatchFromEntities_(clientName, sharedData) {
  const alerts = [];
  const tabName = "Confirmed";
  try {
    const { confirmedJobs } = getProactiveEntitiesFromBundle(sharedData?.relationalBundle);
    if (confirmedJobs.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const TOLERANCE = 1.00;

    for (const job of confirmedJobs) {
      if (!job.revenueRaw || !job.startRaw || !job.endRaw) continue;
      const directCostsAmt = parseMoney_(job.directCostsRaw);
      if (directCostsAmt <= 0) continue;

      const startDate = parseConfirmedDate_(job.startRaw);
      if (startDate && startDate > today) continue;
      if (!job.jobName) continue;

      const revenueAmt = parseMoney_(job.revenueRaw);
      const isRetainer = job.jobType.toLowerCase().includes("retainer");
      const isFixedRetainer = isFixedRetainerJob_(job);
      const isVarRetainer = isVariableRetainerJob_(job);
      const jobTypeLabel = isRetainer ? "Retainer" : "Project";

      if (!isFixedRetainer) {
        const totalExpenses = sumEntityExpAmounts_(job.allExpenses);
        if (totalExpenses === 0) continue;
        const diff = Math.abs(totalExpenses - directCostsAmt);
        if (diff > TOLERANCE) {
          alerts.push({
            alertType: "direct_costs_mismatch",
            alertKey: `direct_costs_mismatch|${clientName}|${job.customerName}|${job.jobName}|${tabName}${job.projectCode ? `|${job.projectCode}` : ""}|budget:${directCostsAmt.toFixed(2)}|exp:${totalExpenses.toFixed(2)}`,
            legacyAlertKey: `direct_costs_mismatch|${clientName}|${job.customerName}|${job.jobName}|${tabName}${job.projectCode ? `|${job.projectCode}` : ""}`,
            heading: "Direct costs / total expenses mismatch",
            detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} [${tabName} jobs]: direct cost budget = £${directCostsAmt.toFixed(2)}, total expenses (incl. placeholders) = £${totalExpenses.toFixed(2)} - difference of £${diff.toFixed(2)}`,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            jobType: jobTypeLabel,
            isRetainer,
            ...(isVarRetainer ? { isVariableRetainer: true } : {}),
            recognitionSource: "job_budget",
            recognisedDirectCosts: directCostsAmt.toFixed(2),
            tab: tabName,
            endDate: job.endRaw ? toSheetDateFormat(job.endRaw) : "",
            directCosts: directCostsAmt.toFixed(2),
            totalExpenses: totalExpenses.toFixed(2),
            diff: diff.toFixed(2),
          });
        }
      } else if (job.childBuckets.length === 0) {
        const parentExp = sumEntityExpAmounts_(job.parentExpenses);
        if (parentExp === 0) continue;
        const diffA = Math.abs(parentExp - directCostsAmt);
        if (diffA > TOLERANCE) {
          alerts.push({
            alertType: "direct_costs_mismatch",
            alertKey: `direct_costs_mismatch|${clientName}|${job.customerName}|${job.jobName}|${tabName}${job.projectCode ? `|${job.projectCode}` : ""}|budget:${directCostsAmt.toFixed(2)}|exp:${parentExp.toFixed(2)}`,
            legacyAlertKey: `direct_costs_mismatch|${clientName}|${job.customerName}|${job.jobName}|${tabName}${job.projectCode ? `|${job.projectCode}` : ""}`,
            heading: "Direct costs / total expenses mismatch",
            detail: `${job.customerName} | ${job.jobName} [retainer] [${tabName} jobs]: direct cost budget = £${directCostsAmt.toFixed(2)}, total expenses = £${parentExp.toFixed(2)} - difference of £${diffA.toFixed(2)}`,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            jobType: "Retainer",
            isRetainer: true,
            recognitionSource: "job_budget",
            recognisedDirectCosts: directCostsAmt.toFixed(2),
            tab: tabName,
            endDate: job.endRaw ? toSheetDateFormat(job.endRaw) : "",
            directCosts: directCostsAmt.toFixed(2),
            totalExpenses: parentExp.toFixed(2),
            diff: diffA.toFixed(2),
          });
        }
      } else {
        const periodsForJob = sharedData?.relationalBundle?.retainerPeriodsByJobId instanceof Map
          ? (sharedData.relationalBundle.retainerPeriodsByJobId.get(job.id) || [])
          : [];
        const rawEndIsNoEndDc = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
        const jobEndDateDc = !rawEndIsNoEndDc ? parseConfirmedDate_(job.endRaw) : null;
        const jobEndFiniteDc = Boolean(jobEndDateDc && jobEndDateDc.getFullYear() < 2035);
        const startDateDc = job.startRaw ? parseConfirmedDate_(job.startRaw) : null;
        const scheduleDc = resolveFixedRetainerChildSchedule_({
          effectiveBuckets: job.childBuckets,
          feeBudget: revenueAmt,
          startDate: startDateDc,
          endDate: jobEndDateDc,
          jobEndFinite: jobEndFiniteDc,
          seriesInterval: resolveSeriesIntervalForJob_(sharedData?.relationalBundle, job),
            retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
          customerName: job.customerName,
          lineItemsIndex: buildAccountingInvoiceLineItemsIndex_(sharedData),
          periodsForJob,
          jobExtraFields: job.rawJob?.extra_fields,
        });
        for (const entryDc of scheduleDc.entries) {
          const { ci, cb, expectedMult: mult, matchedPeriod } = entryDc;
          const childExp = sumEntityExpAmounts_(cb.expenses);
          if (childExp === 0) continue;
          const hasActiveInv = cb.invoices.some((i) => i.amountNum > 0);
          const periodTarget = resolveFixedRetainerPeriodTargetDirectCosts({
            baseMonthlyDirectCosts: directCostsAmt,
            rowInterval: mult,
            hasActivePeriodInvoice: hasActiveInv,
            period: matchedPeriod,
            jobExtraFields: job.rawJob?.extra_fields,
            periodIndex: matchedPeriod ? Number(matchedPeriod.period_index) : ci,
            rowOffset: cb.rowOffset,
            periodYm: matchedPeriod?.period_ym || "",
          });
          const expectedForRow = periodTarget.targetDirectCosts;
          const diffC = Math.abs(childExp - expectedForRow);
          if (diffC > TOLERANCE) {
            const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
              periodInvoices: cb.invoices,
              periodExpenses: cb.expenses,
              baseMonthlyRevenue: revenueAmt,
              baseMonthlyDirectCosts: directCostsAmt,
              rowInterval: mult,
            });
            const exp0 = cb.expenses.find((e) => e.slotIndex === 0) || cb.expenses[0];
            const txId = exp0?.externalAppId || "";
            const expDate = String(exp0?.receivedDateRaw || "").trim();
            const suffix = txId || expDate || `child-${ci}`;
            alerts.push({
              alertType: "direct_costs_mismatch",
              alertKey: `direct_costs_mismatch|${clientName}|${job.customerName}|${job.jobName}|${tabName}|${suffix}${job.projectCode ? `|${job.projectCode}` : ""}|exp:${childExp.toFixed(2)}|expected:${expectedForRow.toFixed(2)}`,
              legacyAlertKey: `direct_costs_mismatch|${clientName}|${job.customerName}|${job.jobName}|${tabName}|${suffix}${job.projectCode ? `|${job.projectCode}` : ""}`,
              heading: "Direct costs / total expenses mismatch",
              detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} [retainer] [${tabName} jobs]: £${childExp.toFixed(2)} expenses, expected £${expectedForRow.toFixed(2)} (${mult}× monthly budget of £${directCostsAmt.toFixed(2)}) - diff £${diffC.toFixed(2)}`,
              jobName: job.jobName,
              endClientName: job.customerName,
              projectCode: job.projectCode,
              confirmedRow: cb.sheetRow,
              jobType: "Retainer",
              isRetainer: true,
              isFixedRetainerPeriod: true,
              ...recSnap,
              tab: tabName,
              endDate: job.endRaw ? toSheetDateFormat(job.endRaw) : "",
              childExp: childExp.toFixed(2),
              expectedForRow: expectedForRow.toFixed(2),
              directCosts: directCostsAmt.toFixed(2),
            });
          }
        }
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkPipelineConfirmedOverlapFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const { confirmedJobs, pipelineJobs } = getProactiveEntitiesFromBundle(sharedData?.relationalBundle);
    if (confirmedJobs.length === 0 || pipelineJobs.length === 0) return alerts;

    const pipeByCode = Object.create(null);
    const pipeByJob = Object.create(null);
    for (const pj of pipelineJobs) {
      if (!pj.customerName && !pj.jobName && !pj.projectCode) continue;
      const pipeInfo = {
        sheetRow: pj.baseRow,
        likelihood: String(pj.likelihoodRaw ?? "").trim(),
        copiedToConf: pj.copiedToConfirmed,
        jobName: pj.jobName,
        clientName: pj.customerName,
        projectCode: pj.projectCode,
      };
      if (pj.projectCode) pipeByCode[pj.projectCode.toLowerCase()] = pipeInfo;
      if (pj.customerName && pj.jobName) {
        pipeByJob[`${pj.customerName.toLowerCase()}|||${pj.jobName.toLowerCase()}`] = pipeInfo;
      }
    }

    for (const cj of confirmedJobs) {
      if (!cj.revenueRaw || !cj.startRaw || !cj.jobName) continue;
      let pipeMatch = null;
      if (cj.projectCode) pipeMatch = pipeByCode[cj.projectCode.toLowerCase()] || null;
      if (!pipeMatch && cj.customerName && cj.jobName) {
        pipeMatch = pipeByJob[`${cj.customerName.toLowerCase()}|||${cj.jobName.toLowerCase()}`] || null;
      }
      if (!pipeMatch) continue;

      const matchLikelihood = String(pipeMatch.likelihood ?? "").trim();
      const pLikeNum = matchLikelihood !== "" ? Number(matchLikelihood.replace(/%/g, "")) : NaN;
      const likelihoodIs0 =
        matchLikelihood === "0%" ||
        matchLikelihood === "0" ||
        (Number.isFinite(pLikeNum) && pLikeNum === 0);
      const copiedIsYes = pipeMatch.copiedToConf.toLowerCase() === "yes";
      if (likelihoodIs0 || copiedIsYes) continue;

      const confRevenueAmt = parseMoney_(cj.revenueRaw);
      const detail = `Job found in both confirmed and pipeline jobs, but the pipeline entry is not closed out.\nConfirmed jobs: client: ${cj.customerName}, job: ${cj.jobName}${cj.projectCode ? `, project code: ${cj.projectCode}` : ""}${cj.jobType ? `, type: ${cj.jobType}` : ""}${confRevenueAmt > 0 ? `, revenue: £${confRevenueAmt.toFixed(2)}` : ""}.\nPipeline jobs: likelihood: ${pipeMatch.likelihood || "(blank)"}, "Copied to confirmed?": ${pipeMatch.copiedToConf || "(blank)"}.\nExpected fix: set Pipeline likelihood to 0% OR mark "Copied to confirmed?" as Yes.`;

      alerts.push({
        alertType: "pipeline_confirmed_overlap",
        alertKey: `pipeline_confirmed_overlap|${clientName}|${cj.customerName}|${cj.projectCode || cj.jobName}|cRow:${cj.baseRow}|pRow:${pipeMatch.sheetRow}|pLike:${pipeMatch.likelihood || ""}|pCopied:${pipeMatch.copiedToConf || ""}`,
        legacyAlertKey: `pipeline_confirmed_overlap|${clientName}|${cj.customerName}|${cj.projectCode || cj.jobName}`,
        heading: "Job in both Pipeline and Confirmed - Pipeline not closed out",
        detail,
        jobName: cj.jobName,
        endClientName: cj.customerName,
        projectCode: cj.projectCode,
        confirmedRow: cj.baseRow,
        pipelineRow: pipeMatch.sheetRow,
        likelihood: pipeMatch.likelihood,
        copiedToConf: pipeMatch.copiedToConf,
        jobType: cj.jobType,
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkUninvoicedNewJobsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const { confirmedJobs } = getProactiveEntitiesFromBundle(sharedData?.relationalBundle);
    if (confirmedJobs.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const oneMonthAgo = new Date(today);
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
    const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;

    for (const job of confirmedJobs) {
      if ((!job.revenueRaw && !job.rechargedRaw) || !job.startRaw) continue;
      const revenueAmt = parseMoney_(job.revenueRaw);
      const rechargedAmt = parseMoney_(job.rechargedRaw);
      const billableAmt = Math.round((revenueAmt + rechargedAmt) * 100) / 100;
      if (billableAmt <= 0) continue;

      const startDate = parseConfirmedDate_(job.startRaw);
      if (!startDate || startDate > oneMonthAgo) continue;

      const isRetainer = job.jobType.toLowerCase().includes("retainer");
      if (isVariableRetainerJob_(job)) continue;

      const endDate = job.endRaw ? parseConfirmedDate_(job.endRaw) : null;
      const isCompletedPastGrace =
        !isRetainer && endDate && today.getTime() - endDate.getTime() > TWO_WEEKS_MS;
      if (isCompletedPastGrace) continue;
      if (!job.jobName) continue;

      const hasRealInvoice = job.allInvoices.some(
        (inv) =>
          inv.invoiceRef &&
          !isPlaceholderInvoice(inv.invoiceRef) &&
          (inv.amountNum > 0 || inv.rechargedNum > 0)
      );
      if (hasRealInvoice) continue;

      const isRetainerJob = isRetainer || job.childBuckets.length > 0;
      if (isRetainerJob && job.childBuckets.length > 0) {
        const firstChildSlot0 =
          job.childBuckets[0].invoices.find((i) => i.slotIndex === 0) ||
          job.childBuckets[0].invoices[0];
        const firstChildDate = firstChildSlot0
          ? parseConfirmedDate_(firstChildSlot0.sendDateRaw)
          : null;
        if (firstChildDate && today.getTime() <= firstChildDate.getTime() + 5 * 86400000) {
          const secondChildSlot0 =
            job.childBuckets.length > 1
              ? job.childBuckets[1].invoices.find((i) => i.slotIndex === 0) ||
                job.childBuckets[1].invoices[0]
              : null;
          const secondChildDate = secondChildSlot0
            ? parseConfirmedDate_(secondChildSlot0.sendDateRaw)
            : null;
          if (!secondChildDate || firstChildDate.getTime() < secondChildDate.getTime()) {
            continue;
          }
        }
      }

      const resolvedJobType = isRetainerJob ? "Retainer" : "Project";
      const stableKey = buildStableJobKey_(
        job.customerName,
        job.jobName,
        job.projectCode,
        job.startRaw,
        job.endRaw
      );
      const formattedEndDate = endDate
        ? fmtDateShort_(endDate)
        : job.endRaw
          ? String(job.endRaw).trim()
          : "";

      alerts.push({
        alertType: "uninvoiced_new_job",
        alertKey: `uninvoiced_new_job|${clientName}|${job.customerName || ""}|${stableKey}|rev:${billableAmt.toFixed(2)}`,
        legacyAlertKey: `uninvoiced_new_job|${clientName}|${job.customerName || ""}|${stableKey}`,
        stableJobKey: stableKey,
        heading: "Job started over a month ago with no invoices sent",
        detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: job started ${fmtDateShort_(startDate)}${formattedEndDate ? `, ends ${formattedEndDate}` : ""} (over a month ago)${rechargedAmt > 0 ? ` with £${billableAmt.toFixed(2)} billable (£${revenueAmt.toFixed(2)} fee + £${rechargedAmt.toFixed(2)} recharged)` : ""} but no real invoices have been recorded yet.`,
        jobName: job.jobName,
        endClientName: job.customerName,
        projectCode: job.projectCode,
        confirmedRow: job.baseRow,
        revenue: billableAmt.toFixed(2),
        feeRevenue: revenueAmt.toFixed(2),
        rechargedExpenses: rechargedAmt.toFixed(2),
        billableBudget: billableAmt.toFixed(2),
        startDate: fmtDateShort_(startDate),
        endDate: formattedEndDate,
        jobType: resolvedJobType,
        isRetainer: isRetainerJob,
        metadata: {
          jobClient: job.customerName,
          jobName: job.jobName,
          endClientName: job.customerName,
          projectCode: job.projectCode,
          confirmedRow: job.baseRow,
          revenue: billableAmt.toFixed(2),
          feeRevenue: revenueAmt.toFixed(2),
          rechargedExpenses: rechargedAmt.toFixed(2),
          billableBudget: billableAmt.toFixed(2),
          startDate: fmtDateShort_(startDate),
          endDate: formattedEndDate,
          stableJobKey: stableKey,
          jobType: resolvedJobType,
          isRetainer: isRetainerJob,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkUninvoicedRevenueFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const { confirmedJobs } = getProactiveEntitiesFromBundle(sharedData?.relationalBundle);
    if (confirmedJobs.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(
      sharedData?.postMonthEndAlertDays ?? sharedData?.relationalBundle?.masterMeta?.postMonthEndAlertDays,
      DEFAULT_POST_MONTH_END_ALERT_DAYS
    );
    const postMonthEndMs = graceDays * 24 * 60 * 60 * 1000;
    const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
    const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
    const fxIndex = buildAccountingInvoiceCurrencyIndex_(sharedData);
    const cnAllocIndex = buildCreditNoteAllocationIndex_(sharedData);
    const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);
    const baseCurrency = resolveProactiveBaseCurrency_(sharedData);
    const TOLERANCE = 1.00;
    const r2 = (n) => Math.round(n * 100) / 100;

    for (const job of confirmedJobs) {
      if ((!job.revenueRaw && !job.rechargedRaw) || !job.startRaw) continue;
      if (!job.jobName) continue;

      const revenueAmt = parseMoney_(job.revenueRaw);
      const directCostsAmt = parseMoney_(job.directCostsRaw);
      const rechargedAmt = parseMoney_(job.rechargedRaw);
      const billableAmt = r2(revenueAmt + rechargedAmt);
      const isRetainer = job.jobType.toLowerCase().includes("retainer");
      const isFixedRet = isFixedRetainerJob_(job);
      const isVarRet = isVariableRetainerJob_(job);
      const stableKey = buildStableJobKey_(
        job.customerName,
        job.jobName,
        job.projectCode,
        job.startRaw,
        job.endRaw
      );

      if (isFixedRet) {
        const startDate = parseConfirmedDate_(job.startRaw);
        const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
        const jobEndDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
        const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);

        if (job.childBuckets.length === 0) {
          if (!jobEndFinite || today.getTime() - jobEndDate.getTime() <= postMonthEndMs) continue;
          const hasNonPlaceholderInv = job.parentInvoices.some(
            (i) => i.invoiceRef && !isPlaceholderInvoice(i.invoiceRef, i.status)
          );
          if (!hasNonPlaceholderInv) continue;
          const periodTarget = resolveFixedRetainerPeriodTargetRevenue({
            baseMonthlyRevenue: revenueAmt,
            rowInterval: 1,
            jobExtraFields: job.rawJob?.extra_fields,
            periodIndex: 0,
            rowOffset: 0,
          });
          if (periodTarget.targetRevenue <= 0.005) continue;
          const invSums = sumEntityRealInvAmounts_(job.parentInvoices);
          const totalRealFee = Math.max(0, r2(invSums.total - invSums.rechargedTotal));
          const uninvoicedFee = r2(periodTarget.targetRevenue - totalRealFee);
          const isFxPeriod = hasForeignCurrencyRetainerInvoice_(job.parentInvoices, job.customerName, fxIndex, baseCurrency);
          const periodTolerance = isFxPeriod
            ? Math.max(TOLERANCE, r2(periodTarget.targetRevenue * FX_RETAINER_TOLERANCE_PCT))
            : TOLERANCE;
          if (uninvoicedFee > periodTolerance) {
            const draftNote = invSums.draftCount > 0
              ? ` Note: ${invSums.draftCount} invoice(s) totalling £${invSums.draftTotal.toFixed(2)} are still Draft (not yet sent).`
              : "";
            const endStr = fmtDateShort_(jobEndDate);
            alerts.push({
              alertType: "uninvoiced_revenue",
              alertKey: `uninvoiced_revenue|${clientName}|${job.customerName || ""}|${stableKey}|uninv:${uninvoicedFee.toFixed(2)}|rev:${periodTarget.targetRevenue.toFixed(2)}|drafts:${invSums.draftCount}`,
              legacyAlertKey: `uninvoiced_revenue|${clientName}|${job.customerName || ""}|${stableKey}`,
              stableJobKey: stableKey,
              ...(job.id ? { jobUuid: job.id } : {}),
              jobType: "Retainer",
              isRetainer: true,
              recognitionSource: "job_budget",
              recognisedRevenue: periodTarget.targetRevenue.toFixed(2),
              heading: "Completed retainer has uninvoiced revenue",
              detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: retainer ended ${endStr}, expected fee = £${periodTarget.targetRevenue.toFixed(2)}, real sent/paid invoiced = £${totalRealFee.toFixed(2)} - £${uninvoicedFee.toFixed(2)} uninvoiced.${draftNote}`,
              jobName: job.jobName,
              endClientName: job.customerName,
              projectCode: job.projectCode,
              confirmedRow: job.baseRow,
              revenue: periodTarget.targetRevenue.toFixed(2),
              feeRevenue: periodTarget.targetRevenue.toFixed(2),
              rechargedExpenses: "0.00",
              billableBudget: periodTarget.targetRevenue.toFixed(2),
              totalInvoiced: totalRealFee.toFixed(2),
              feeInvoiced: totalRealFee.toFixed(2),
              rechargedInvoiced: "0.00",
              uninvoicedFee: uninvoicedFee.toFixed(2),
              uninvoicedRecharged: "0.00",
              endDate: endStr,
              uninvoicedAmount: uninvoicedFee.toFixed(2),
              draftCount: String(invSums.draftCount),
              draftTotal: invSums.draftTotal.toFixed(2),
              metadata: {
                jobClient: job.customerName,
                jobName: job.jobName,
                endClientName: job.customerName,
                projectCode: job.projectCode,
                confirmedRow: job.baseRow,
                ...(job.id ? { jobUuid: job.id } : {}),
                jobType: "Retainer",
                isRetainer: true,
                recognitionSource: "job_budget",
                recognisedRevenue: periodTarget.targetRevenue.toFixed(2),
                revenue: periodTarget.targetRevenue.toFixed(2),
                feeRevenue: periodTarget.targetRevenue.toFixed(2),
                rechargedExpenses: "0.00",
                billableBudget: periodTarget.targetRevenue.toFixed(2),
                totalInvoiced: totalRealFee.toFixed(2),
                feeInvoiced: totalRealFee.toFixed(2),
                rechargedInvoiced: "0.00",
                uninvoicedFee: uninvoicedFee.toFixed(2),
                uninvoicedRecharged: "0.00",
                endDate: endStr,
                uninvoicedAmount: uninvoicedFee.toFixed(2),
                draftCount: String(invSums.draftCount),
                draftTotal: invSums.draftTotal.toFixed(2),
                stableJobKey: stableKey,
              },
            });
          }
          continue;
        }

        if (!startDate) continue;
        const periodsForJob = sharedData?.relationalBundle?.retainerPeriodsByJobId instanceof Map
          ? (sharedData.relationalBundle.retainerPeriodsByJobId.get(job.id) || [])
          : [];
        const effectiveBuckets = resolveEffectiveFixedRetainerChildBuckets_(
          job.childBuckets,
          job.customerName,
          cnAllocIndex
        );
        const scheduleUninv = resolveFixedRetainerChildSchedule_({
          effectiveBuckets,
          feeBudget: revenueAmt,
          startDate,
          endDate: jobEndDate,
          jobEndFinite,
          seriesInterval: resolveSeriesIntervalForJob_(sharedData?.relationalBundle, job),
            retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
          customerName: job.customerName,
          lineItemsIndex,
          periodsForJob,
          jobExtraFields: job.rawJob?.extra_fields,
        });
        const lastScheduledEntry = scheduleUninv.entries[scheduleUninv.entries.length - 1] || null;
        const lastScheduledIdx = lastScheduledEntry ? lastScheduledEntry.ci : -1;

        for (const entryUninv of scheduleUninv.entries) {
          const {
            ci,
            cb,
            expectedMult: mult,
            periodStartDate,
            endMonthDate: monthEndDate,
            periodYm,
            periodLabel,
            matchedPeriod,
          } = entryUninv;
          if (jobEndFinite && periodStartDate > jobEndDate) continue;
          const isLastPeriod = ci === lastScheduledIdx;
          const periodEndDate = isLastPeriod && jobEndFinite && jobEndDate > monthEndDate
            ? jobEndDate
            : monthEndDate;
          if (today.getTime() - periodEndDate.getTime() <= postMonthEndMs) continue;

          // Only alert here when at least one non-placeholder invoice/draft exists on the period;
          // wholly unsent periods remain solely owned by `retainer_invoice`.
          const hasNonPlaceholderInv = cb.invoices.some(
            (i) => i.invoiceRef && !isPlaceholderInvoice(i.invoiceRef, i.status)
          );
          if (!hasNonPlaceholderInv) continue;

          const periodTarget = resolveFixedRetainerPeriodTargetRevenue({
            baseMonthlyRevenue: revenueAmt,
            rowInterval: mult,
            period: matchedPeriod,
            jobExtraFields: job.rawJob?.extra_fields,
            periodIndex: matchedPeriod ? Number(matchedPeriod.period_index) : ci,
            rowOffset: cb.rowOffset,
            periodYm: matchedPeriod?.period_ym || periodYm,
          });
          if (periodTarget.targetRevenue <= 0.005) continue;

          const invSums = sumEntityRealInvAmounts_(cb.invoices);
          const totalRealFee = Math.max(0, r2(invSums.total - invSums.rechargedTotal));
          const uninvoicedFee = r2(periodTarget.targetRevenue - totalRealFee);
          const isFxPeriod = hasForeignCurrencyRetainerInvoice_(cb.invoices, job.customerName, fxIndex, baseCurrency);
          const periodTolerance = isFxPeriod
            ? Math.max(TOLERANCE, r2(periodTarget.targetRevenue * FX_RETAINER_TOLERANCE_PCT))
            : TOLERANCE;
          if (uninvoicedFee > periodTolerance) {
            const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
              periodInvoices: cb.invoices,
              periodExpenses: cb.expenses,
              baseMonthlyRevenue: revenueAmt,
              baseMonthlyDirectCosts: directCostsAmt,
              rowInterval: mult,
            });
            const draftNote = invSums.draftCount > 0
              ? ` Note: ${invSums.draftCount} invoice(s) totalling £${invSums.draftTotal.toFixed(2)} have a reference but are still Draft (not yet sent) - these are not counted as invoiced.`
              : "";
            const endStr = fmtDateShort_(periodEndDate);
            const periodStableKey = `${stableKey}|period:${periodYm}`;
            const periodIdxResolved = matchedPeriod ? Number(matchedPeriod.period_index) : ci;
            alerts.push({
              alertType: "uninvoiced_revenue",
              alertKey: `uninvoiced_revenue|${clientName}|${job.customerName || ""}|${periodStableKey}|uninv:${uninvoicedFee.toFixed(2)}|rev:${periodTarget.targetRevenue.toFixed(2)}|drafts:${invSums.draftCount}`,
              legacyAlertKey: `uninvoiced_revenue|${clientName}|${job.customerName || ""}|${periodStableKey}`,
              stableJobKey: periodStableKey,
              ...(job.id ? { jobUuid: job.id } : {}),
              ...(matchedPeriod?.id ? { retainerPeriodId: matchedPeriod.id } : {}),
              jobType: "Retainer",
              isRetainer: true,
              isFixedRetainerPeriod: true,
              ...recSnap,
              periodIndex: periodIdxResolved,
              rowOffset: cb.rowOffset,
              periodYm,
              periodLabel,
              baseMonthlyRevenue: revenueAmt.toFixed(2),
              heading: "Completed retainer period has uninvoiced revenue",
              detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} (${periodLabel}): period ended ${endStr}, expected fee = £${periodTarget.targetRevenue.toFixed(2)}, real sent/paid invoiced (excl. placeholders and drafts) = £${totalRealFee.toFixed(2)} - £${uninvoicedFee.toFixed(2)} uninvoiced.${draftNote}`,
              jobName: job.jobName,
              endClientName: job.customerName,
              projectCode: job.projectCode,
              confirmedRow: cb.sheetRow,
              revenue: periodTarget.targetRevenue.toFixed(2),
              feeRevenue: periodTarget.targetRevenue.toFixed(2),
              rechargedExpenses: "0.00",
              billableBudget: periodTarget.targetRevenue.toFixed(2),
              totalInvoiced: totalRealFee.toFixed(2),
              feeInvoiced: totalRealFee.toFixed(2),
              rechargedInvoiced: "0.00",
              uninvoicedFee: uninvoicedFee.toFixed(2),
              uninvoicedRecharged: "0.00",
              endDate: endStr,
              uninvoicedAmount: uninvoicedFee.toFixed(2),
              draftCount: String(invSums.draftCount),
              draftTotal: invSums.draftTotal.toFixed(2),
              metadata: {
                jobClient: job.customerName,
                jobName: job.jobName,
                endClientName: job.customerName,
                projectCode: job.projectCode,
                confirmedRow: cb.sheetRow,
                ...(job.id ? { jobUuid: job.id } : {}),
                ...(matchedPeriod?.id ? { retainerPeriodId: matchedPeriod.id } : {}),
                jobType: "Retainer",
                isRetainer: true,
                isFixedRetainerPeriod: true,
                ...recSnap,
                periodIndex: periodIdxResolved,
                rowOffset: cb.rowOffset,
                periodYm,
                periodLabel,
                baseMonthlyRevenue: revenueAmt.toFixed(2),
                revenue: periodTarget.targetRevenue.toFixed(2),
                feeRevenue: periodTarget.targetRevenue.toFixed(2),
                rechargedExpenses: "0.00",
                billableBudget: periodTarget.targetRevenue.toFixed(2),
                totalInvoiced: totalRealFee.toFixed(2),
                feeInvoiced: totalRealFee.toFixed(2),
                rechargedInvoiced: "0.00",
                uninvoicedFee: uninvoicedFee.toFixed(2),
                uninvoicedRecharged: "0.00",
                endDate: endStr,
                uninvoicedAmount: uninvoicedFee.toFixed(2),
                draftCount: String(invSums.draftCount),
                draftTotal: invSums.draftTotal.toFixed(2),
                stableJobKey: periodStableKey,
              },
            });
          }
        }
        continue;
      }

      if (isVarRet) {
        const endDate = job.endRaw ? parseConfirmedDate_(job.endRaw) : null;
        if (!endDate || today.getTime() - endDate.getTime() <= postMonthEndMs) continue;
        const hasNonPlaceholderInv = job.allInvoices.some(
          (i) => i.invoiceRef && !isPlaceholderInvoice(i.invoiceRef, i.status)
        );
        if (!hasNonPlaceholderInv) continue;
        const invSums = sumEntityRealInvAmounts_(job.allInvoices);
        const totalRealFee = Math.max(0, r2(invSums.total - invSums.rechargedTotal));
        const uninvoiced = r2(billableAmt - invSums.total);
        const uninvoicedFee = Math.max(0, r2(revenueAmt - totalRealFee));
        const uninvoicedRecharged = Math.max(0, r2(rechargedAmt - invSums.rechargedTotal));
        const isFxRet = hasForeignCurrencyRetainerInvoice_(job.allInvoices, job.customerName, fxIndex, baseCurrency);
        const retTolerance = isFxRet
          ? Math.max(TOLERANCE, r2(billableAmt * FX_RETAINER_TOLERANCE_PCT))
          : TOLERANCE;
        if (uninvoiced > retTolerance) {
          const draftNote = invSums.draftCount > 0
            ? ` Note: ${invSums.draftCount} invoice(s) totalling £${invSums.draftTotal.toFixed(2)} have a reference but are still Draft (not yet sent) - these are not counted as invoiced.`
            : "";
          const billableBreakdown = rechargedAmt > 0
            ? `billable = £${billableAmt.toFixed(2)} (£${revenueAmt.toFixed(2)} fee + £${rechargedAmt.toFixed(2)} recharged)`
            : `revenue = £${revenueAmt.toFixed(2)}`;
          const endStr = fmtDateShort_(endDate);
          alerts.push({
            alertType: "uninvoiced_revenue",
            alertKey: `uninvoiced_revenue|${clientName}|${job.customerName || ""}|${stableKey}|uninv:${uninvoiced.toFixed(2)}|rev:${billableAmt.toFixed(2)}|drafts:${invSums.draftCount}`,
            legacyAlertKey: `uninvoiced_revenue|${clientName}|${job.customerName || ""}|${stableKey}`,
            stableJobKey: stableKey,
            ...(job.id ? { jobUuid: job.id } : {}),
            jobType: "Retainer",
            isRetainer: true,
            isVariableRetainer: true,
            recognitionSource: "job_budget",
            recognisedRevenue: revenueAmt.toFixed(2),
            heading: "Completed retainer month has uninvoiced revenue",
            detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: month ended ${endStr}, ${billableBreakdown}, real sent/paid invoiced (excl. placeholders and drafts) = £${invSums.total.toFixed(2)} - £${uninvoiced.toFixed(2)} uninvoiced.${draftNote}`,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            revenue: billableAmt.toFixed(2),
            feeRevenue: revenueAmt.toFixed(2),
            rechargedExpenses: rechargedAmt.toFixed(2),
            billableBudget: billableAmt.toFixed(2),
            totalInvoiced: invSums.total.toFixed(2),
            feeInvoiced: totalRealFee.toFixed(2),
            rechargedInvoiced: invSums.rechargedTotal.toFixed(2),
            uninvoicedFee: uninvoicedFee.toFixed(2),
            uninvoicedRecharged: uninvoicedRecharged.toFixed(2),
            endDate: endStr,
            uninvoicedAmount: uninvoiced.toFixed(2),
            draftCount: String(invSums.draftCount),
            draftTotal: invSums.draftTotal.toFixed(2),
            metadata: {
              jobClient: job.customerName,
              jobName: job.jobName,
              endClientName: job.customerName,
              projectCode: job.projectCode,
              confirmedRow: job.baseRow,
              ...(job.id ? { jobUuid: job.id } : {}),
              jobType: "Retainer",
              isRetainer: true,
              isVariableRetainer: true,
              recognitionSource: "job_budget",
              recognisedRevenue: revenueAmt.toFixed(2),
              revenue: billableAmt.toFixed(2),
              feeRevenue: revenueAmt.toFixed(2),
              rechargedExpenses: rechargedAmt.toFixed(2),
              billableBudget: billableAmt.toFixed(2),
              totalInvoiced: invSums.total.toFixed(2),
              feeInvoiced: totalRealFee.toFixed(2),
              rechargedInvoiced: invSums.rechargedTotal.toFixed(2),
              uninvoicedFee: uninvoicedFee.toFixed(2),
              uninvoicedRecharged: uninvoicedRecharged.toFixed(2),
              endDate: endStr,
              uninvoicedAmount: uninvoiced.toFixed(2),
              draftCount: String(invSums.draftCount),
              draftTotal: invSums.draftTotal.toFixed(2),
              stableJobKey: stableKey,
            },
          });
        }
        continue;
      }

      if (isRetainer) continue;

      const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
      const endDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
      const endDateFinite = Boolean(endDate && endDate.getFullYear() < 2035);
      const startDate = parseConfirmedDate_(job.startRaw);
      const invSums = sumEntityRealInvAmounts_(job.allInvoices);
      const totalRealFee = Math.max(0, r2(invSums.total - invSums.rechargedTotal));
      const uninvoiced = r2(billableAmt - invSums.total);
      const uninvoicedFee = Math.max(0, r2(revenueAmt - totalRealFee));
      const uninvoicedRecharged = Math.max(0, r2(rechargedAmt - invSums.rechargedTotal));

      let triggerKind = "";
      let displayEndDate = endDateFinite ? fmtDateShort_(endDate) : "No end date";
      if (endDateFinite && today.getTime() - endDate.getTime() > TWO_WEEKS_MS) {
        triggerKind = "completed";
      } else if (!endDateFinite) {
        if (!startDate) continue;
        let latestAnchor = startDate;
        for (const inv of job.allInvoices) {
          const sd = parseConfirmedDate_(inv.sendDateRaw);
          if (sd && sd > latestAnchor) latestAnchor = sd;
        }
        const hasRealSentOrPaid = invSums.total > 0.005;
        if (hasRealSentOrPaid && today.getTime() - latestAnchor.getTime() > SIXTY_DAYS_MS) {
          triggerKind = "open_ended";
        } else {
          continue;
        }
      } else {
        // Ongoing project with finite future end_date: check explicit manual/draft overdue milestones
        let overdueMilestoneAmt = 0;
        for (const inv of job.allInvoices) {
          const ref = String(inv.invoiceRef || "").trim();
          const st = String(inv.status || "").trim();
          if (/^PLACE-INV/i.test(ref)) continue;
          const isExplicitDraft = isDraftInvoice(ref, st) && Boolean(ref) && !isPlaceholderInvoice(ref, st);
          const cls = classifyRevenueMismatchInvoiceSlot(ref, st);
          const isExplicitManual = cls.isManualPlaceholder && (Boolean(ref) || Boolean(st));
          if (!isExplicitDraft && !isExplicitManual) continue;
          const sd = parseConfirmedDate_(inv.sendDateRaw);
          if (sd && today.getTime() - sd.getTime() > TWO_WEEKS_MS && inv.amountNum > 0.005) {
            overdueMilestoneAmt = r2(overdueMilestoneAmt + inv.amountNum);
          }
        }
        if (overdueMilestoneAmt > TOLERANCE) {
          triggerKind = "overdue_milestone";
        } else {
          continue;
        }
      }

      if (uninvoiced > TOLERANCE) {
        const draftNote =
          invSums.draftCount > 0
            ? ` Note: ${invSums.draftCount} invoice(s) totalling £${invSums.draftTotal.toFixed(2)} have a reference but are still Draft (not yet sent) - these are not counted as invoiced.`
            : "";
        const billableBreakdown =
          rechargedAmt > 0
            ? `billable = £${billableAmt.toFixed(2)} (£${revenueAmt.toFixed(2)} fee + £${rechargedAmt.toFixed(2)} recharged)`
            : `revenue = £${revenueAmt.toFixed(2)}`;
        const heading =
          triggerKind === "open_ended"
            ? "Open-ended job has uninvoiced revenue"
            : triggerKind === "overdue_milestone"
              ? "Ongoing job has overdue unbilled milestone"
              : "Completed job has uninvoiced revenue";
        const statusPhrase =
          triggerKind === "open_ended"
            ? "open-ended job has had no invoicing activity for over 60 days"
            : triggerKind === "overdue_milestone"
              ? `milestone invoice date is over 14 days overdue (job ends ${displayEndDate})`
              : `job ended ${displayEndDate}`;

        alerts.push({
          alertType: "uninvoiced_revenue",
          alertKey: `uninvoiced_revenue|${clientName}|${job.customerName || ""}|${stableKey}|uninv:${uninvoiced.toFixed(2)}|rev:${billableAmt.toFixed(2)}|drafts:${invSums.draftCount}`,
          legacyAlertKey: `uninvoiced_revenue|${clientName}|${job.customerName || ""}|${stableKey}`,
          stableJobKey: stableKey,
          jobType: "Project",
          isRetainer: false,
          recognitionSource: "job_budget",
          recognisedRevenue: revenueAmt.toFixed(2),
          ...(triggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
          ...(triggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
          heading,
          detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: ${statusPhrase}, ${billableBreakdown}, real sent/paid invoiced (excl. placeholders and drafts) = £${invSums.total.toFixed(2)} - £${uninvoiced.toFixed(2)} uninvoiced.${draftNote}`,
          jobName: job.jobName,
          endClientName: job.customerName,
          projectCode: job.projectCode,
          confirmedRow: job.baseRow,
          ...(job.id ? { jobUuid: job.id } : {}),
          revenue: billableAmt.toFixed(2),
          feeRevenue: revenueAmt.toFixed(2),
          rechargedExpenses: rechargedAmt.toFixed(2),
          billableBudget: billableAmt.toFixed(2),
          totalInvoiced: invSums.total.toFixed(2),
          feeInvoiced: totalRealFee.toFixed(2),
          rechargedInvoiced: invSums.rechargedTotal.toFixed(2),
          uninvoicedFee: uninvoicedFee.toFixed(2),
          uninvoicedRecharged: uninvoicedRecharged.toFixed(2),
          endDate: displayEndDate,
          uninvoicedAmount: uninvoiced.toFixed(2),
          draftCount: String(invSums.draftCount),
          draftTotal: invSums.draftTotal.toFixed(2),
          metadata: {
            jobClient: job.customerName,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            ...(job.id ? { jobUuid: job.id } : {}),
            jobType: "Project",
            isRetainer: false,
            recognitionSource: "job_budget",
            recognisedRevenue: revenueAmt.toFixed(2),
            ...(triggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
            ...(triggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
            revenue: billableAmt.toFixed(2),
            feeRevenue: revenueAmt.toFixed(2),
            rechargedExpenses: rechargedAmt.toFixed(2),
            billableBudget: billableAmt.toFixed(2),
            totalInvoiced: invSums.total.toFixed(2),
            feeInvoiced: totalRealFee.toFixed(2),
            rechargedInvoiced: invSums.rechargedTotal.toFixed(2),
            uninvoicedFee: uninvoicedFee.toFixed(2),
            uninvoicedRecharged: uninvoicedRecharged.toFixed(2),
            endDate: displayEndDate,
            uninvoicedAmount: uninvoiced.toFixed(2),
            draftCount: String(invSums.draftCount),
            draftTotal: invSums.draftTotal.toFixed(2),
            stableJobKey: stableKey,
          },
        });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

export async function checkDeletedInvoicesFromEntities_(
  clientName,
  clientSheetId,
  masterSheetId,
  sharedData,
  filterCandidatesFn,
  loadActiveRefsFn
) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    let candidateRefs = [];
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: bundle?.clientName || clientName,
      spreadsheetId: clientSheetId || masterSheetId,
    }).catch(() => null);

    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const disc = await loadRelationalDiscrepancies(sbCtx, {
          domain: "inv",
          side: "pulse_vs_app",
          onlyFlagged: true,
        });
        for (const dRow of disc?.rows || []) {
          const ref = String(dRow.pulse_snapshot?.invNo || dRow.entity_key || "").trim();
          if (!ref || isPlaceholderInvoice(ref) || !dRow.discrepancy_flags?.missing) continue;
          candidateRefs.push(ref);
        }
      } catch (relErr) {
        console.warn(`[checkDeletedInvoicesFromEntities_] Phase 7A failure (${clientName}):`, relErr?.message);
        sharedData?._failedProactiveTypes?.add?.("deleted_invoice");
        candidateRefs = [];
      }
    }
    if (candidateRefs.length === 0) return alerts;

    let activeRefs =
      sharedData?.activeAccountingInvRefs instanceof Set
        ? sharedData.activeAccountingInvRefs
        : bundle?.activeAccountingInvRefs instanceof Set
          ? bundle.activeAccountingInvRefs
          : null;
    if (!activeRefs && sbCtx?.clientId && sbCtx.masterMode === "supabase" && typeof loadActiveRefsFn === "function") {
      activeRefs = await loadActiveRefsFn(sbCtx);
    }
    if (activeRefs instanceof Set && activeRefs.size > 0 && typeof filterCandidatesFn === "function") {
      candidateRefs = filterCandidatesFn(candidateRefs, activeRefs);
      if (candidateRefs.length === 0) return alerts;
    }

    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const invIndex = new Map();
    for (const job of confirmedJobs) {
      const isRet = job.jobType.toLowerCase().includes("retainer");
      const isFixedRet = isFixedRetainerJob_(job);
      const isVarRet = isVariableRetainerJob_(job);
      const jobTypeLabel = isRet ? "Retainer" : "Project";
      for (const inv of job.allInvoices) {
        if (!inv.invoiceRef || invIndex.has(inv.invoiceRef)) continue;
        invIndex.set(inv.invoiceRef, {
          rowNum: inv.effectiveRowNum || job.baseRow || "",
          foundClientName: job.customerName,
          jobName: job.jobName,
          projectCode: job.projectCode,
          amount: inv.amountRaw,
          sentDate: inv.sendDateRaw,
          slotNum: inv.slotNum,
          jobType: jobTypeLabel,
          isRetainer: isRet,
          isVariableRetainer: isVarRet,
          isFixedRetainerPeriod: Boolean(isFixedRet && inv.rowOffset > 0),
        });
      }
    }

    const now = sharedData?.now instanceof Date ? sharedData.now : new Date();
    const bufferMs = 2 * 24 * 60 * 60 * 1000;
    const toolLabel = formatAccountingToolName_(sharedData?.accountingTool);

    for (const candidateRef of candidateRefs) {
      const found = invIndex.get(candidateRef);
      if (!found) continue;

      const sentDateObj = parseConfirmedDate_(found.sentDate);
      const sentDateValid = sentDateObj !== null;
      if (sentDateValid && now.getTime() - sentDateObj.getTime() < bufferMs) continue;

      const amountNum = parseMoney_(found.amount);
      const sentDateStr = sentDateValid
        ? `${String(sentDateObj.getDate()).padStart(2, "0")}-${MONTHS_SHORT[sentDateObj.getMonth()]}-${String(sentDateObj.getFullYear()).slice(-2)}`
        : String(found.sentDate || "(unknown)");
      const isCreditNote =
        amountNum < -0.005 || /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(String(candidateRef || "").trim());
      const docTitle = isCreditNote ? "Credit note" : "Invoice";
      const amtFmt =
        Math.abs(amountNum) > 0.005 ? `${amountNum < 0 ? "-" : ""}£${Math.abs(amountNum).toFixed(2)}` : "";
      const amtStr = Math.abs(amountNum) > 0.005 ? String(amountNum.toFixed(2)) : "";

      alerts.push({
        alertType: "deleted_invoice",
        alertKey: `deleted_invoice|${clientName}|${candidateRef}`,
        heading: isCreditNote
          ? "Credit note reference no longer found in accounting system"
          : "Invoice reference no longer found in accounting system",
        detail: `${docTitle} ${candidateRef} (${found.foundClientName}${found.jobName ? ` - ${found.jobName}` : ""}), ${isCreditNote ? "issued" : "sent"} ${sentDateStr}${amtFmt ? `, ${amtFmt}` : ""}, appears in Pulse confirmed jobs but no longer appears in the accounting system. It may have been deleted or voided - check ${toolLabel} directly.`,
        jobName: found.jobName,
        endClientName: found.foundClientName,
        projectCode: found.projectCode,
        confirmedRow: found.rowNum || "",
        stableJobKey: candidateRef,
        slotNum: found.slotNum,
        invoiceRef: candidateRef,
        amount: amtStr,
        sentDate: sentDateStr,
        accountingTool: toolLabel,
        jobType: found.jobType,
        isRetainer: found.isRetainer,
        ...(found.isVariableRetainer ? { isVariableRetainer: true } : {}),
        ...(found.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}),
        ...(isCreditNote ? { isCreditNote: true } : {}),
        metadata: {
          jobName: found.jobName,
          endClientName: found.foundClientName,
          projectCode: found.projectCode,
          confirmedRow: found.rowNum || "",
          stableJobKey: candidateRef,
          slotNum: found.slotNum,
          invoiceRef: candidateRef,
          amount: amtStr,
          sentDate: sentDateStr,
          accountingTool: toolLabel,
          jobType: found.jobType,
          isRetainer: found.isRetainer,
          ...(found.isVariableRetainer ? { isVariableRetainer: true } : {}),
          ...(found.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}),
          ...(isCreditNote ? { isCreditNote: true } : {}),
          clientName,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkJobStructureErrorsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    if (confirmedJobs.length === 0) return alerts;

    const phase8Meta = sharedData?._phase8Meta || bundle?._phase8Meta || null;
    const enforceSheetSlotLayout =
      !phase8Meta ||
      phase8Meta.clientMode === "sheet" ||
      phase8Meta.sheetBridgeMode === "live";

    for (const job of confirmedJobs) {
      if (
        !job.customerName ||
        !job.jobName ||
        (!hasValStr_(job.revenueRaw) && !hasValStr_(job.rechargedRaw)) ||
        !hasValStr_(job.startRaw) ||
        !hasValStr_(job.endRaw)
      ) {
        continue;
      }

      const isRetainer = job.jobType.toLowerCase().includes("retainer");
      const isVarRetainer = isVariableRetainerJob_(job);
      const isFixedRetainer = isFixedRetainerJob_(job);
      const hasChildren = job.childBuckets.length > 0;
      const problems = [];
      let hasAutoFixableLayoutIssue = false;
      let hasDomainIssue = false;
      let hasSheetLayoutIssue = false;

      const parsedStart = parseConfirmedDate_(job.startRaw);
      const parsedEnd = parseConfirmedDate_(job.endRaw);
      let isSingleMonth = false;

      if (parsedStart && parsedEnd) {
        if (parsedEnd.getTime() < parsedStart.getTime()) {
          problems.push(
            `Job end date (${fmtDateShort_(parsedEnd)}) is before start date (${fmtDateShort_(parsedStart)})`
          );
          hasDomainIssue = true;
        } else {
          const monthsDiff = computeInclusiveRetainerMonths(
            parsedStart,
            parsedEnd,
            sharedData?.retainerDurationMode || "Raw date rounding"
          );
          isSingleMonth = monthsDiff === 1;
        }
      }

      if (isFixedRetainer && !hasChildren && job.periodCount === 0 && !isSingleMonth) {
        problems.push(
          "Retainer job has no scheduled billing entries (single-entry retainers are not allowed)"
        );
        hasDomainIssue = true;
      }

      if (enforceSheetSlotLayout) {
        const visualRows = [
          { isParent: true, invoices: job.parentInvoices, expenses: job.parentExpenses },
          ...job.childBuckets.map((cb) => ({
            isParent: false,
            invoices: cb.invoices,
            expenses: cb.expenses,
          })),
        ];

        for (const vr of visualRows) {
          const invBySlot = [
            vr.invoices.find((i) => i.slotIndex === 0) || null,
            vr.invoices.find((i) => i.slotIndex === 1) || null,
            vr.invoices.find((i) => i.slotIndex === 2) || null,
          ];
          const expBySlot = [
            vr.expenses.find((e) => e.slotIndex === 0) || null,
            vr.expenses.find((e) => e.slotIndex === 1) || null,
            vr.expenses.find((e) => e.slotIndex === 2) || null,
          ];

          if (isFixedRetainer && (hasValStr_(invBySlot[1]?.amountRaw) || hasValStr_(invBySlot[2]?.amountRaw))) {
            const s1Ref = invBySlot[0]?.invoiceRef || "";
            const s2Ref = invBySlot[1]?.invoiceRef || "";
            const s3Ref = invBySlot[2]?.invoiceRef || "";
            const s1Stat = (invBySlot[0]?.status || "").toLowerCase();
            const s2Stat = (invBySlot[1]?.status || "").toLowerCase();
            const s3Stat = (invBySlot[2]?.status || "").toLowerCase();
            const isSlotCN = (inv) =>
              Boolean(inv) &&
              (inv.amountNum < -0.004 || /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(inv.invoiceRef));
            const s2Occ = hasValStr_(invBySlot[1]?.amountRaw);
            const s3Occ = hasValStr_(invBySlot[2]?.amountRaw);
            const isExtraSlotsCreditNotesOnly =
              (s2Occ || s3Occ) &&
              (!s2Occ || isSlotCN(invBySlot[1])) &&
              (!s3Occ || isSlotCN(invBySlot[2]));
            const isPartPayment =
              s1Stat.includes("part") ||
              s2Stat.includes("part") ||
              s3Stat.includes("part") ||
              (s2Ref && s1Ref && (s2Ref === s1Ref || s2Ref.startsWith(s1Ref) || s1Ref.startsWith(s2Ref))) ||
              (s3Ref && s1Ref && (s3Ref === s1Ref || s3Ref.startsWith(s1Ref) || s1Ref.startsWith(s3Ref)));
            if (!isPartPayment && !isExtraSlotsCreditNotesOnly) {
              problems.push(
                "Retainer has multiple invoices in the same period (only one invoice per period is allowed unless tracking part-payment installments)"
              );
              hasSheetLayoutIssue = true;
            }
          }

          if (isFixedRetainer && hasChildren && vr.isParent) {
            if (invBySlot.some((s) => s?.hasSlotData)) {
              problems.push("Retainer has scheduled billing entries but the parent job also holds an invoice");
              hasSheetLayoutIssue = true;
            }
            if (expBySlot.some((s) => s?.hasSlotData)) {
              problems.push("Retainer has scheduled billing entries but the parent job also holds a direct cost / expense");
              hasSheetLayoutIssue = true;
            }
          }

          if (invBySlot[1]?.hasSlotData && !invBySlot[0]?.hasSlotData) {
            problems.push("Invoice entry has a gap before a populated invoice");
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (invBySlot[2]?.hasSlotData && (!invBySlot[0]?.hasSlotData || !invBySlot[1]?.hasSlotData)) {
            problems.push("Invoice entry has a gap before a populated invoice");
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (expBySlot[1]?.hasSlotData && !expBySlot[0]?.hasSlotData) {
            problems.push("Expense entry has a gap before a populated expense");
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (expBySlot[2]?.hasSlotData && (!expBySlot[0]?.hasSlotData || !expBySlot[1]?.hasSlotData)) {
            problems.push("Expense entry has a gap before a populated expense");
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
        }

        if (!isFixedRetainer) {
          let firstEmptyInv = null;
          let firstAutoInv = null;
          let reportedInvGap = false;
          let reportedInvOrder = false;

          let firstEmptyExp = null;
          let firstAutoExp = null;
          let reportedExpGap = false;
          let reportedExpOrder = false;

          for (let jr = 0; jr < visualRows.length; jr++) {
            const vr = visualRows[jr];
            for (let sIdx = 0; sIdx < 3; sIdx++) {
              const inv = vr.invoices.find((i) => i.slotIndex === sIdx) || null;
              const invOccupied = Boolean(inv?.hasSlotData);
              const invRef = inv?.invoiceRef || "";
              const isAutoInv = invRef !== "" && /^(PLACE|MANUAL-INV|UNRECON-GAP)/i.test(invRef);
              const isRealInv = invRef !== "" && !isAutoInv && !isPlaceholderInvoice(invRef, inv?.status || "");

              if (!invOccupied) {
                if (!firstEmptyInv) firstEmptyInv = { jr };
              } else {
                if (firstEmptyInv && firstEmptyInv.jr !== jr && !reportedInvGap) {
                  problems.push("Empty invoice entry ahead of populated invoice");
                  reportedInvGap = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
                if (isAutoInv && !firstAutoInv) {
                  firstAutoInv = { jr };
                } else if (isRealInv && firstAutoInv && !reportedInvOrder) {
                  problems.push("Real invoice placed after an automatic placeholder");
                  reportedInvOrder = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
              }

              const exp = vr.expenses.find((e) => e.slotIndex === sIdx) || null;
              const expOccupied = Boolean(exp?.hasSlotData);
              const expDesc = exp?.description || "";
              const expSt = (exp?.status || "").toLowerCase();
              const expId = exp?.externalAppId || "";
              const isPaidExp = ["paid", "complete", "part-paid (paid)"].includes(expSt);
              const isAutoExp =
                !isPaidExp &&
                (/^(PLACE-EXP|PLACE-GAP|MANUAL-ENTRY|MANUAL-GAP|UNRECON-GAP)/i.test(expId) ||
                  (!expId && /^placeholder/i.test(expDesc)));
              const isRealExp = Boolean(
                (expId && !isAutoExp && !isPlaceholderExpense(expId, expDesc, expSt)) || isPaidExp
              );

              if (!expOccupied) {
                if (!firstEmptyExp) firstEmptyExp = { jr };
              } else {
                if (firstEmptyExp && firstEmptyExp.jr !== jr && !reportedExpGap) {
                  problems.push("Empty expense entry ahead of populated expense");
                  reportedExpGap = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
                if (isAutoExp && !firstAutoExp) {
                  firstAutoExp = { jr };
                } else if (isRealExp && firstAutoExp && !reportedExpOrder) {
                  problems.push("Real expense placed after an automatic placeholder");
                  reportedExpOrder = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
              }
            }
          }
        }
      }

      if (problems.length > 0) {
        const problemFootprint = Buffer.from(problems.join("; ")).toString("base64");
        const typeLabel = isVarRetainer ? "Variable Retainer" : isRetainer ? "Retainer" : "Project";
        const scope = hasSheetLayoutIssue ? (hasDomainIssue ? "mixed" : "sheet") : "domain";
        const sheetBridgeMode = phase8Meta?.sheetBridgeMode || null;
        const heading =
          !hasSheetLayoutIssue && hasDomainIssue
            ? "Job dates or retainer schedule need review"
            : "Job structure doesn't match expected invoice/expense layout";

        alerts.push({
          alertType: "job_structure_error",
          alertKey: `job_structure_error|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|${problemFootprint}`,
          heading,
          detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} (${typeLabel}): ${problems.join("; ")}`,
          jobName: job.jobName,
          endClientName: job.customerName,
          projectCode: job.projectCode,
          confirmedRow: job.baseRow,
          ...(job.id ? { jobUuid: job.id } : {}),
          isRetainer: isFixedRetainer,
          isVariableRetainer: isVarRetainer,
          canAutoTidy: hasAutoFixableLayoutIssue,
          scope,
          sheetBridgeMode,
          metadata: {
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            ...(job.id ? { jobUuid: job.id } : {}),
            isRetainer: isFixedRetainer,
            isVariableRetainer: isVarRetainer,
            clientName,
            canAutoTidy: hasAutoFixableLayoutIssue,
            scope,
            sheetBridgeMode,
          },
        });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

export async function checkDeletedExpensesFromEntities_(
  clientName,
  clientSheetId,
  masterSheetId,
  sharedData
) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const candidateExpenses = [];
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: bundle?.clientName || clientName,
      spreadsheetId: clientSheetId || masterSheetId,
    }).catch(() => null);

    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const disc = await loadRelationalDiscrepancies(sbCtx, {
          domain: "dir",
          side: "pulse_vs_app",
          onlyFlagged: true,
        });
        for (const dRow of disc?.rows || []) {
          if (!dRow.discrepancy_flags?.missing) continue;
          const p = dRow.pulse_snapshot || {};
          const appId = String(p.appId || dRow.entity_key || "").trim();
          if (!appId || isPlaceholderExpense(appId)) continue;
          const row0 = 5 + (Number(dRow.row_index) || 0);
          candidateExpenses.push({
            appId,
            recDateRaw: formatCellForDisplay("master", "DirComp", row0, 116, p.recDate ?? ""),
            jobClientD: String(p.client || "").trim(),
            jobNameD: String(p.job || "").trim(),
            description: String(p.desc || "").trim(),
            grossAmount: parseMoney_(p.gross),
          });
        }
      } catch (relErr) {
        console.warn(`[checkDeletedExpensesFromEntities_] Phase 7A failure (${clientName}):`, relErr?.message);
        sharedData?._failedProactiveTypes?.add?.("deleted_expense");
        return alerts;
      }
    }
    if (candidateExpenses.length === 0) return alerts;

    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const expIndex = new Map();
    for (const job of confirmedJobs) {
      const isRet = job.jobType.toLowerCase().includes("retainer");
      const isFixedRet = isFixedRetainerJob_(job);
      const isVarRet = isVariableRetainerJob_(job);
      const jobTypeLabel = isRet ? "Retainer" : "Project";
      for (const exp of job.allExpenses) {
        if (!exp.externalAppId || expIndex.has(exp.externalAppId)) continue;
        expIndex.set(exp.externalAppId, {
          foundRow: exp.effectiveRowNum || job.baseRow || null,
          foundSlot: exp.slotNum,
          jobType: jobTypeLabel,
          isRetainer: isRet,
          isVariableRetainer: isVarRet,
          isFixedRetainerPeriod: Boolean(isFixedRet && exp.rowOffset > 0),
        });
      }
    }

    const now = sharedData?.now instanceof Date ? sharedData.now : new Date();
    const bufferMs = 2 * 24 * 60 * 60 * 1000;
    const toolLabelExp = formatAccountingToolName_(sharedData?.accountingTool);

    for (const item of candidateExpenses) {
      const { appId, recDateRaw, jobClientD, jobNameD, description, grossAmount } = item;
      const recDateObj = recDateRaw instanceof Date ? recDateRaw : new Date(recDateRaw);
      const recDateValid = !isNaN(recDateObj.getTime());
      if (recDateValid && now.getTime() - recDateObj.getTime() < bufferMs) continue;

      const recDateStr = recDateValid
        ? `${String(recDateObj.getDate()).padStart(2, "0")}-${MONTHS_SHORT[recDateObj.getMonth()]}-${String(recDateObj.getFullYear()).slice(-2)}`
        : String(recDateRaw || "(unknown)");
      const hit = expIndex.get(appId) || null;
      const foundRow = hit?.foundRow ?? null;
      const foundSlot = hit?.foundSlot ?? null;
      const isOutgoings = !foundRow && jobClientD.toLowerCase() === "outgoings";

      alerts.push({
        alertType: "deleted_expense",
        alertKey: `deleted_expense|${clientName}|${appId}`,
        heading: "Expense reference no longer found in accounting system",
        detail: `Expense ${appId} (${jobClientD}${jobNameD ? ` - ${jobNameD}` : ""})${description ? `, ${description}` : ""}, received ${recDateStr}${grossAmount > 0 ? `, £${grossAmount.toFixed(2)}` : ""}${foundRow ? " in Pulse" : ""} but no longer appears in the accounting system. It may have been deleted or voided - check ${toolLabelExp} directly.`,
        jobName: jobNameD,
        endClientName: jobClientD,
        confirmedRow: foundRow || "",
        slotNum: foundSlot || null,
        stableJobKey: appId,
        description,
        amount: grossAmount || "",
        recDate: recDateStr,
        isOutgoings,
        accountingTool: toolLabelExp,
        ...(hit ? { jobType: hit.jobType, isRetainer: hit.isRetainer, ...(hit.isVariableRetainer ? { isVariableRetainer: true } : {}), ...(hit.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}) } : {}),
        metadata: {
          expRef: appId,
          confirmedRow: foundRow || null,
          slotNum: foundSlot || null,
          endClientName: jobClientD,
          jobName: jobNameD,
          description,
          amount: grossAmount || "",
          recDate: recDateStr,
          isOutgoings,
          accountingTool: toolLabelExp,
          ...(hit ? { jobType: hit.jobType, isRetainer: hit.isRetainer, ...(hit.isVariableRetainer ? { isVariableRetainer: true } : {}), ...(hit.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}) } : {}),
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkUnreceivedExpensesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const { confirmedJobs } = getProactiveEntitiesFromBundle(sharedData?.relationalBundle);
    if (confirmedJobs.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(
      sharedData?.postMonthEndAlertDays ?? sharedData?.relationalBundle?.masterMeta?.postMonthEndAlertDays,
      DEFAULT_POST_MONTH_END_ALERT_DAYS
    );
    const FIVE_DAYS_MS = graceDays * 24 * 60 * 60 * 1000;
    const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
    const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
    const TOLERANCE = 1.00;

    for (const job of confirmedJobs) {
      if (!job.revenueRaw || !job.startRaw) continue;
      const directCostsAmt = parseMoney_(job.directCostsRaw);
      if (directCostsAmt <= 0) continue;
      if (!job.jobName) continue;

      const isFixedRet = isFixedRetainerJob_(job);
      const stableKey = buildStableJobKey_(
        job.customerName,
        job.jobName,
        job.projectCode,
        job.startRaw,
        job.endRaw
      );

      if (isFixedRet) {
        const startDate = parseConfirmedDate_(job.startRaw);
        const rawEndIsNoEnd = isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
        const jobEndDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
        const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
        const revenueAmt = parseMoney_(job.revenueRaw);

        if (job.childBuckets.length === 0) {
          if (!jobEndFinite || today.getTime() - jobEndDate.getTime() <= FIVE_DAYS_MS) continue;
          const periodTarget = resolveFixedRetainerPeriodTargetDirectCosts({
            baseMonthlyDirectCosts: directCostsAmt,
            rowInterval: 1,
            hasActivePeriodInvoice: true,
            jobExtraFields: job.rawJob?.extra_fields,
            periodIndex: 0,
            rowOffset: 0,
          });
          if (periodTarget.targetDirectCosts <= 0) continue;

          let totalRealReceived = 0;
          let placeholderCount = 0;
          let placeholderTotal = 0;
          for (const exp of job.parentExpenses) {
            if (!isNonEmptyVal_(exp.amountRaw) || exp.amountNum === 0) continue;
            if (isPlaceholderExpense(exp.externalAppId, exp.description, exp.status)) {
              placeholderCount++;
              placeholderTotal += exp.amountNum;
            } else {
              totalRealReceived += exp.amountNum;
            }
          }
          const unreceived = Math.round((periodTarget.targetDirectCosts - totalRealReceived) * 100) / 100;
          if (unreceived > TOLERANCE) {
            const placeholderNote =
              placeholderCount > 0
                ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.`
                : "";
            const endStr = fmtDateShort_(jobEndDate);
            alerts.push({
              alertType: "unreceived_expenses",
              alertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${stableKey}|unrec:${unreceived.toFixed(2)}|budget:${periodTarget.targetDirectCosts.toFixed(2)}|ph:${placeholderCount}`,
              legacyAlertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${stableKey}`,
              stableJobKey: stableKey,
              jobUuid: job.id || undefined,
              jobType: "Retainer",
              isRetainer: true,
              recognitionSource: "job_budget",
              recognisedDirectCosts: periodTarget.targetDirectCosts.toFixed(2),
              heading: "Completed retainer has unreceived expenses",
              detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: job ended ${endStr}, direct cost budget = £${periodTarget.targetDirectCosts.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
              jobName: job.jobName,
              endClientName: job.customerName,
              projectCode: job.projectCode,
              confirmedRow: job.baseRow,
              directCosts: periodTarget.targetDirectCosts.toFixed(2),
              baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
              endDate: endStr,
              unreceivedAmount: String(unreceived.toFixed(2)),
              placeholderCount: String(placeholderCount),
              placeholderTotal: String(placeholderTotal.toFixed(2)),
              metadata: {
                jobClient: job.customerName,
                jobName: job.jobName,
                endClientName: job.customerName,
                projectCode: job.projectCode,
                confirmedRow: job.baseRow,
                jobUuid: job.id || undefined,
                jobType: "Retainer",
                isRetainer: true,
                recognitionSource: "job_budget",
                recognisedDirectCosts: periodTarget.targetDirectCosts.toFixed(2),
                directCosts: periodTarget.targetDirectCosts.toFixed(2),
                baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
                endDate: endStr,
                unreceivedAmount: String(unreceived.toFixed(2)),
                placeholderCount: String(placeholderCount),
                placeholderTotal: String(placeholderTotal.toFixed(2)),
                stableJobKey: stableKey,
              },
            });
          }
          continue;
        }

        if (!startDate) continue;
        const periodsForJob = sharedData?.relationalBundle?.retainerPeriodsByJobId instanceof Map
          ? (sharedData.relationalBundle.retainerPeriodsByJobId.get(job.id) || [])
          : [];
        const scheduleUnrec = resolveFixedRetainerChildSchedule_({
          effectiveBuckets: job.childBuckets,
          feeBudget: revenueAmt,
          startDate,
          endDate: jobEndDate,
          jobEndFinite,
          seriesInterval: resolveSeriesIntervalForJob_(sharedData?.relationalBundle, job),
            retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
          customerName: job.customerName,
          lineItemsIndex: buildAccountingInvoiceLineItemsIndex_(sharedData),
          periodsForJob,
          jobExtraFields: job.rawJob?.extra_fields,
        });

        for (const entryUnrec of scheduleUnrec.entries) {
          const {
            ci,
            cb,
            expectedMult: mult,
            endMonthDate: monthEndDate,
            periodYm,
            periodLabel,
            matchedPeriod,
          } = entryUnrec;
          const isLastPeriod = ci === job.childBuckets.length - 1;
          const periodEndDate =
            isLastPeriod && jobEndFinite && jobEndDate > monthEndDate
              ? jobEndDate
              : monthEndDate;

          if (today.getTime() - periodEndDate.getTime() <= FIVE_DAYS_MS) continue;

          const hasActiveInv = cb.invoices.some((i) => i.amountNum > 0);
          const periodTarget = resolveFixedRetainerPeriodTargetDirectCosts({
            baseMonthlyDirectCosts: directCostsAmt,
            rowInterval: mult,
            hasActivePeriodInvoice: hasActiveInv,
            period: matchedPeriod,
            jobExtraFields: job.rawJob?.extra_fields,
            periodIndex: matchedPeriod ? Number(matchedPeriod.period_index) : ci,
            rowOffset: cb.rowOffset,
            periodYm: matchedPeriod?.period_ym || periodYm,
          });
          if (periodTarget.targetDirectCosts <= 0) continue;

          let totalRealReceived = 0;
          let placeholderCount = 0;
          let placeholderTotal = 0;
          for (const exp of cb.expenses) {
            if (!isNonEmptyVal_(exp.amountRaw) || exp.amountNum === 0) continue;
            if (isPlaceholderExpense(exp.externalAppId, exp.description, exp.status)) {
              placeholderCount++;
              placeholderTotal += exp.amountNum;
            } else {
              totalRealReceived += exp.amountNum;
            }
          }

          const unreceived = Math.round((periodTarget.targetDirectCosts - totalRealReceived) * 100) / 100;
          if (unreceived > TOLERANCE) {
            const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
              periodInvoices: cb.invoices,
              periodExpenses: cb.expenses,
              baseMonthlyRevenue: revenueAmt,
              baseMonthlyDirectCosts: directCostsAmt,
              rowInterval: mult,
            });
            const placeholderNote =
              placeholderCount > 0
                ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.`
                : "";
            const endStr = fmtDateShort_(periodEndDate);
            const periodStableKey = `${stableKey}|period:${periodYm}`;
            const periodIdxResolved = matchedPeriod ? Number(matchedPeriod.period_index) : ci;
            alerts.push({
              alertType: "unreceived_expenses",
              alertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${periodStableKey}|unrec:${unreceived.toFixed(2)}|budget:${periodTarget.targetDirectCosts.toFixed(2)}|ph:${placeholderCount}`,
              legacyAlertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${periodStableKey}`,
              stableJobKey: periodStableKey,
              jobUuid: job.id || undefined,
              retainerPeriodId: matchedPeriod?.id || undefined,
              jobType: "Retainer",
              isRetainer: true,
              isFixedRetainerPeriod: true,
              ...recSnap,
              periodIndex: periodIdxResolved,
              rowOffset: cb.rowOffset,
              periodYm,
              periodLabel,
              baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
              heading: "Completed retainer period has unreceived expenses",
              detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} (${periodLabel}): period ended ${endStr}, direct cost budget = £${periodTarget.targetDirectCosts.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
              jobName: job.jobName,
              endClientName: job.customerName,
              projectCode: job.projectCode,
              confirmedRow: cb.sheetRow,
              directCosts: periodTarget.targetDirectCosts.toFixed(2),
              endDate: endStr,
              unreceivedAmount: String(unreceived.toFixed(2)),
              placeholderCount: String(placeholderCount),
              placeholderTotal: String(placeholderTotal.toFixed(2)),
              metadata: {
                jobClient: job.customerName,
                jobName: job.jobName,
                endClientName: job.customerName,
                projectCode: job.projectCode,
                confirmedRow: cb.sheetRow,
                jobUuid: job.id || undefined,
                retainerPeriodId: matchedPeriod?.id || undefined,
                jobType: "Retainer",
                isRetainer: true,
                isFixedRetainerPeriod: true,
                ...recSnap,
                periodIndex: periodIdxResolved,
                rowOffset: cb.rowOffset,
                periodYm,
                periodLabel,
                baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
                directCosts: periodTarget.targetDirectCosts.toFixed(2),
                endDate: endStr,
                unreceivedAmount: String(unreceived.toFixed(2)),
                placeholderCount: String(placeholderCount),
                placeholderTotal: String(placeholderTotal.toFixed(2)),
                stableJobKey: periodStableKey,
              },
            });
          }
        }
        continue;
      }

      const isVarRet = isVariableRetainerJob_(job);
      const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
      const endDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
      const endDateFinite = Boolean(endDate && endDate.getFullYear() < 2035);
      const startDate = parseConfirmedDate_(job.startRaw);

      let expTriggerKind = "";
      let displayEndDate = endDateFinite ? fmtDateShort_(endDate) : "No end date";
      if (isVarRet) {
        if (!endDateFinite || today.getTime() - endDate.getTime() <= FIVE_DAYS_MS) continue;
        expTriggerKind = "var_retainer";
      } else if (endDateFinite && today.getTime() - endDate.getTime() > TWO_WEEKS_MS) {
        expTriggerKind = "completed";
      } else if (!endDateFinite) {
        if (!startDate) continue;
        let latestAnchor = startDate;
        for (const exp of job.allExpenses) {
          const rd = parseConfirmedDate_(exp.receivedDateRaw);
          if (rd && rd > latestAnchor) latestAnchor = rd;
        }
        if (today.getTime() - latestAnchor.getTime() > SIXTY_DAYS_MS) {
          expTriggerKind = "open_ended";
        } else {
          continue;
        }
      } else {
        let overdueMilestoneAmt = 0;
        for (const exp of job.allExpenses) {
          if (!isNonEmptyVal_(exp.amountRaw) || exp.amountNum <= 0.005) continue;
          const idStr = String(exp.externalAppId || "").trim();
          const descStr = String(exp.description || "").trim();
          const stStr = String(exp.status || "").trim();
          if (/^PLACE-EXP/i.test(idStr)) continue;
          const hasExplicitMarker = Boolean(idStr || descStr || stStr);
          if (!hasExplicitMarker) continue;
          if (!isPlaceholderExpense(idStr, descStr, stStr) && !isDraftExpense(idStr, stStr)) continue;
          const rd = parseConfirmedDate_(exp.receivedDateRaw);
          if (rd && today.getTime() - rd.getTime() > TWO_WEEKS_MS) {
            overdueMilestoneAmt += exp.amountNum;
          }
        }
        if (overdueMilestoneAmt > TOLERANCE) {
          expTriggerKind = "overdue_milestone";
        } else {
          continue;
        }
      }

      let totalRealReceived = 0;
      let placeholderCount = 0;
      let placeholderTotal = 0;
      for (const exp of job.allExpenses) {
        if (!isNonEmptyVal_(exp.amountRaw) || exp.amountNum === 0) continue;
        if (isPlaceholderExpense(exp.externalAppId, exp.description, exp.status)) {
          placeholderCount++;
          placeholderTotal += exp.amountNum;
        } else {
          totalRealReceived += exp.amountNum;
        }
      }

      const unreceived = Math.round((directCostsAmt - totalRealReceived) * 100) / 100;
      if (unreceived > TOLERANCE) {
        const placeholderNote =
          placeholderCount > 0
            ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.`
            : "";
        const heading =
          expTriggerKind === "var_retainer"
            ? "Completed retainer month has unreceived expenses"
            : expTriggerKind === "open_ended"
              ? "Open-ended job has unreceived expenses"
              : expTriggerKind === "overdue_milestone"
                ? "Ongoing job has overdue expected direct cost"
                : "Completed job has unreceived expenses";
        const statusPhrase =
          expTriggerKind === "var_retainer"
            ? `month ended ${displayEndDate}`
            : expTriggerKind === "open_ended"
              ? "open-ended job has had no direct cost activity for over 60 days"
              : expTriggerKind === "overdue_milestone"
                ? `expected direct cost date is over 14 days overdue (job ends ${displayEndDate})`
                : `job ended ${displayEndDate}`;
        alerts.push({
          alertType: "unreceived_expenses",
          alertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${stableKey}|unrec:${unreceived.toFixed(2)}|budget:${directCostsAmt.toFixed(2)}|ph:${placeholderCount}`,
          legacyAlertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${stableKey}`,
          stableJobKey: stableKey,
          jobType: isVarRet ? "Retainer" : "Project",
          isRetainer: isVarRet,
          recognitionSource: "job_budget",
          recognisedDirectCosts: directCostsAmt.toFixed(2),
          ...(isVarRet ? { isVariableRetainer: true } : {}),
          ...(expTriggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
          ...(expTriggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
          heading,
          detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: ${statusPhrase}, direct cost budget = £${directCostsAmt.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
          jobName: job.jobName,
          endClientName: job.customerName,
          projectCode: job.projectCode,
          confirmedRow: job.baseRow,
          directCosts: directCostsAmt.toFixed(2),
          endDate: displayEndDate,
          unreceivedAmount: String(unreceived.toFixed(2)),
          placeholderCount: String(placeholderCount),
          placeholderTotal: String(placeholderTotal.toFixed(2)),
          metadata: {
            jobClient: job.customerName,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            jobType: isVarRet ? "Retainer" : "Project",
            isRetainer: isVarRet,
            recognitionSource: "job_budget",
            recognisedDirectCosts: directCostsAmt.toFixed(2),
            ...(isVarRet ? { isVariableRetainer: true } : {}),
            ...(expTriggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
            ...(expTriggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
            directCosts: directCostsAmt.toFixed(2),
            endDate: displayEndDate,
            unreceivedAmount: String(unreceived.toFixed(2)),
            placeholderCount: String(placeholderCount),
            placeholderTotal: String(placeholderTotal.toFixed(2)),
            stableJobKey: stableKey,
          },
        });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

// ---------------------------------------------------------------------------
// 4 Pure-Entity Outgoings / P&L Quarantine / Part-Paid / Salaries Checks
// ---------------------------------------------------------------------------

export function checkStaleUnreconGapExpensesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { outgoingItems } = getProactiveEntitiesFromBundle(bundle);
    if (outgoingItems.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(
      sharedData?.postMonthEndAlertDays ?? bundle?.masterMeta?.postMonthEndAlertDays,
      DEFAULT_POST_MONTH_END_ALERT_DAYS
    );
    const postMonthEndMs = graceDays * 24 * 60 * 60 * 1000;

    for (const item of outgoingItems) {
      const contractor = item.name;
      if (!contractor) continue;
      const contrLower = contractor.toLowerCase();
      if (contrLower === "contractors" || contrLower.startsWith("total") || contrLower.startsWith("=")) {
        continue;
      }
      const isContractorRow = String(item.section || "").toLowerCase() === "contractor";

      for (const mo of item.months) {
        if (hasValStr_(mo.rawAmount) && Math.abs(mo.amountNum) < 0.01) continue;
        const blocks = extractNoteBlocksFromMonth_(mo);
        if (blocks.length === 0) continue;

        let realReceivedTotal = 0;
        for (const blk of blocks) {
          const bId = blk.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const bDesc = blk.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const bSt = blk.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
          const bAmt = parseMoney_(blk.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
          if (["void", "deleted", "cancelled"].includes(bSt)) continue;
          if (!isPlaceholderExpense(bId, bDesc, bSt) && bAmt > 0.005) {
            realReceivedTotal += bAmt;
          }
        }
        realReceivedTotal = Math.round(realReceivedTotal * 100) / 100;

        const monthYm = mo.ym || parseYmFromHeaderLabel_(mo.monthHeader);
        let monthEndDate = null;
        if (/^\d{4}-\d{2}$/.test(monthYm)) {
          const yr = parseInt(monthYm.slice(0, 4), 10);
          const mo0 = parseInt(monthYm.slice(5, 7), 10) - 1;
          monthEndDate = new Date(yr, mo0 + 1, 0);
          monthEndDate.setHours(0, 0, 0, 0);
        }

        for (const block of blocks) {
          const appId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const upperRef = (appId || block).toUpperCase();
          const isGapBlock =
            upperRef.includes("UNRECON-GAP") ||
            upperRef.includes("PLACE-GAP") ||
            upperRef.includes("MANUAL-GAP");
          const isContractorPlaceholderBlock =
            !isGapBlock &&
            isContractorRow &&
            !upperRef.includes("PLACE-COMM") &&
            (upperRef.includes("PLACE-EXP") ||
              upperRef.includes("MANUAL-EXP") ||
              upperRef.includes("MANUAL-ENTRY"));

          if (!isGapBlock && !isContractorPlaceholderBlock) continue;

          const amtStr = block.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
          const amount = parseMoney_(amtStr);
          const status = block.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
          const recDateRaw = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const payDateRaw = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const desc = block.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";

          if (["paid", "complete", "received", "part-paid (paid)", "void", "deleted", "cancelled"].includes(status)) {
            continue;
          }
          if (amount < 0.01) continue;

          const recDate = parseConfirmedDate_(recDateRaw) || parseConfirmedDate_(mo.monthHeader) || monthEndDate;
          const dueAnchor =
            monthEndDate && recDate
              ? recDate > monthEndDate
                ? recDate
                : monthEndDate
              : recDate || monthEndDate;
          if (!dueAnchor) continue;

          const diffMs = today.getTime() - dueAnchor.getTime();
          if (diffMs > postMonthEndMs) {
            const daysOverdue = Math.floor(diffMs / (24 * 60 * 60 * 1000));
            const weeksAgo = Math.floor(daysOverdue / 7);
            const recDateFormatted = fmtDateShort_(recDate || dueAnchor);
            const cellCoord = mo.cellCoord;
            const prefix = isGapBlock ? "UNRECON-GAP" : "PLACE-EXP";
            const safeAppId =
              appId && appId !== "UNRECON-GAP"
                ? appId
                : `${prefix}-${mo.monthHeader}-${contractor.replace(/[^a-zA-Z0-9]/g, "")}-${cellCoord}`;
            const overdueDesc = daysOverdue < 14
              ? `${daysOverdue} days overdue`
              : `${weeksAgo} weeks ago - overdue`;
            const heading = isGapBlock
              ? "Overdue contractor balance"
              : "Unreceived contractor placeholder";
            const detail = isGapBlock
              ? `${contractor} (${mo.monthHeader ? `${mo.monthHeader}` : "Outgoings"}): balance [${appId || "Gap"}] of £${amount.toFixed(2)} has expected date ${recDateFormatted} (${overdueDesc}).`
              : `${contractor} (${mo.monthHeader ? `${mo.monthHeader}` : "Contractors"}): placeholder [${appId || "Placeholder"}] of £${amount.toFixed(2)} has expected date ${recDateFormatted} (${overdueDesc}).`;
            const cellBudgetTotal = mo.amountNum > 0.005 ? mo.amountNum : Math.round((realReceivedTotal + amount) * 100) / 100;

            alerts.push({
              alertType: "stale_unrecon_gap",
              alertKey: `stale_unrecon_gap|${clientName}|${safeAppId}|${recDateFormatted}`,
              legacyAlertKey: `stale_unrecon_gap|${clientName}|${safeAppId}`,
              heading,
              detail,
              contractor,
              jobName: contractor,
              endClientName: contractor,
              month: mo.monthHeader,
              cellCoord,
              appId,
              amount: amount.toFixed(2),
              recDate: recDateFormatted,
              daysOverdue: String(daysOverdue),
              weeksAgo: String(weeksAgo),
              isGapBlock,
              realReceivedTotal: realReceivedTotal.toFixed(2),
              cellBudgetTotal: cellBudgetTotal.toFixed(2),
              sourceTab: "Outgoings",
              rowNum: item.sheetRowNum || null,
              outgoingItemUuid: item.id || null,
              periodYm: monthYm,
              stableJobKey: safeAppId,
              metadata: {
                sourceTab: "Outgoings",
                contractor,
                jobName: contractor,
                endClientName: contractor,
                month: mo.monthHeader,
                cellCoord,
                appId,
                amount: amount.toFixed(2),
                recDate: recDateFormatted,
                payDate: payDateRaw,
                daysOverdue: String(daysOverdue),
                weeksAgo: String(weeksAgo),
                isGapBlock,
                realReceivedTotal: realReceivedTotal.toFixed(2),
                cellBudgetTotal: cellBudgetTotal.toFixed(2),
                description: desc || (isGapBlock ? "Manual/Unaccounted balance (Gap)" : "Unreceived placeholder entry"),
                rowNum: item.sheetRowNum || null,
                outgoingItemUuid: item.id || null,
                periodYm: monthYm,
                stableJobKey: safeAppId,
              },
            });
          }
        }
      }
    }
  } catch (e) {
    console.error(`Error in checkStaleUnreconGapExpensesFromEntities_ for ${clientName}:`, e.message);
  }
  return alerts;
}

export function checkPartPaidBalancesFromEntities_(clientName, clientSheetId, masterSheetId, sharedData) {
  const alerts = [];
  const normalizeInvoiceRefKey_ = (raw) => {
    const cleaned = String(raw ?? "").trim().toUpperCase().replace(/[\s\u00A0]/g, "");
    if (!cleaned) return "";
    const stripped = cleaned.replace(/^INV[-_]?/i, "");
    return stripped || cleaned;
  };
  const normalizeExpenseBaseId_ = (raw) =>
    String(raw || "").trim().replace(/-(?:bal|p\d+)$/i, "").trim().toLowerCase();

  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs, outgoingItems } = getProactiveEntitiesFromBundle(bundle);

    // 1. INVOICE PART-PAID BALANCES (all 1:N invoices, no 3-slot cap, no !clientSheetId guard)
    const jobRefTotals = new Map();
    const globalRefTotals = new Map();
    for (const job of confirmedJobs) {
      if (!job.customerName && !job.jobName) continue;
      for (const inv of job.allInvoices) {
        const normRef = normalizeInvoiceRefKey_(inv.invoiceRef);
        if (!normRef || inv.amountNum <= 0.005) continue;
        const jKey = `${job.customerName.toLowerCase()}|||${job.jobName.toLowerCase()}|||${normRef}`;
        const jb = jobRefTotals.get(jKey) || { total: 0, count: 0 };
        jb.total += inv.amountNum;
        jb.count += 1;
        jobRefTotals.set(jKey, jb);

        const gb = globalRefTotals.get(normRef) || { total: 0, count: 0 };
        gb.total += inv.amountNum;
        gb.count += 1;
        globalRefTotals.set(normRef, gb);
      }
    }

    for (const job of confirmedJobs) {
      if (!job.customerName && !job.jobName) continue;
      for (const inv of job.allInvoices) {
        const rawStatus = inv.status.toLowerCase();
        if (!rawStatus.includes("balance") || !rawStatus.includes("part")) continue;
        const balanceAmt = inv.amountNum;
        if (balanceAmt <= 0.005) continue;

        const refVal = inv.invoiceRef;
        const normRef = normalizeInvoiceRefKey_(refVal);
        const jobBucket = normRef
          ? jobRefTotals.get(`${job.customerName.toLowerCase()}|||${job.jobName.toLowerCase()}|||${normRef}`)
          : null;
        const globalBucket = normRef ? globalRefTotals.get(normRef) : null;
        let totalInvoiceAmt = null;
        if (jobBucket && jobBucket.count >= 2 && jobBucket.total > balanceAmt + 0.005) {
          totalInvoiceAmt = Math.round(jobBucket.total * 100) / 100;
        } else if (globalBucket && globalBucket.count >= 2 && globalBucket.total > balanceAmt + 0.005) {
          totalInvoiceAmt = Math.round(globalBucket.total * 100) / 100;
        }
        const totalAmountStr = totalInvoiceAmt !== null ? totalInvoiceAmt.toFixed(2) : "";

        const sendDateObj = parseConfirmedDate_(inv.sendDateRaw) || new Date();
        const daysToPay = parseInt(inv.daysToPayRaw, 10) || 0;
        const projectedDateObj = new Date(sendDateObj.getTime() + daysToPay * 86400000);
        const sendDateStr = fmtDateShort_(sendDateObj);
        const projectedDateStr = fmtDateShort_(projectedDateObj);
        const isoTargetDate = toInputDateFormat(projectedDateObj);
        const endClient = job.customerName || clientName;
        const displayRef = refVal
          ? refVal.toUpperCase().startsWith("INV")
            ? refVal
            : `INV-${refVal}`
          : "Unreferenced";
        const confRowNum = inv.effectiveRowNum || job.baseRow;
        const explanation = `Pulse has projected the remaining balance of £${balanceAmt.toFixed(2)} to be collected on ${projectedDateStr} based on the overdue mid-month collection rule (${daysToPay} days from send date). You can adjust this expected collection date below if agreed otherwise.`;

        alerts.push({
          alertType: "part_paid_balance",
          alertKey: `part_paid_balance|${clientName}|invoice|${confRowNum}|${inv.slotNum}|${refVal || "noref"}`,
          legacyAlertKey: `part_paid_balance|${clientName}|${refVal || confRowNum}`,
          heading: "Part-paid invoice balance",
          detail: `${endClient} | ${job.jobName}: invoice ${displayRef}${totalAmountStr ? ` (total £${totalAmountStr})` : ""} has an unpaid balance of £${balanceAmt.toFixed(2)}. Projected payment date: ${projectedDateStr}.`,
          itemType: "invoice",
          clientName,
          endClientName: endClient,
          jobName: job.jobName,
          confirmedRow: confRowNum,
          slot: inv.slotNum,
          ...(job.id ? { jobUuid: job.id } : {}),
          ...(inv.id ? { invoiceUuid: inv.id } : {}),
          ref: displayRef,
          rawRef: refVal,
          balanceAmount: balanceAmt.toFixed(2),
          ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
          sendDate: sendDateStr,
          daysToPay: String(daysToPay),
          targetDate: projectedDateStr,
          isoTargetDate,
          explanation,
          stableJobKey: `${endClient}|${job.jobName}`,
          metadata: {
            itemType: "invoice",
            clientName,
            endClientName: endClient,
            jobName: job.jobName,
            confirmedRow: confRowNum,
            slot: inv.slotNum,
            ...(job.id ? { jobUuid: job.id } : {}),
            ...(inv.id ? { invoiceUuid: inv.id } : {}),
            ref: displayRef,
            rawRef: refVal,
            balanceAmount: balanceAmt.toFixed(2),
            ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
            sendDate: sendDateStr,
            daysToPay: String(daysToPay),
            targetDate: projectedDateStr,
            isoTargetDate,
            explanation,
            clientSheetId,
            masterSheetId,
          },
        });
      }
    }

    // 2. EXPENSE PART-PAID BALANCES (all rows, all N FY months, no 350-row cap)
    for (const item of outgoingItems) {
      const contractor = item.name;
      if (
        !contractor ||
        contractor.toLowerCase() === "contractors" ||
        contractor.toLowerCase().startsWith("total")
      ) {
        continue;
      }

      const rowAppIdTotals = new Map();
      const blocksByMonth = [];
      for (const mo of item.months) {
        const blocks = extractNoteBlocksFromMonth_(mo);
        blocksByMonth.push({ mo, blocks });
        for (const sb of blocks) {
          const bAppId = sb.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const bBaseId = normalizeExpenseBaseId_(bAppId);
          if (!bBaseId) continue;
          const bAmt = parseMoney_(sb.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
          if (bAmt <= 0.005) continue;
          const bucket = rowAppIdTotals.get(bBaseId) || { total: 0, count: 0 };
          bucket.total += bAmt;
          bucket.count += 1;
          rowAppIdTotals.set(bBaseId, bucket);
        }
      }

      for (const { mo, blocks } of blocksByMonth) {
        const cellAppIdTotals = new Map();
        for (const b of blocks) {
          const bAppId = b.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const bBaseId = normalizeExpenseBaseId_(bAppId);
          if (!bBaseId) continue;
          const bAmt = parseMoney_(b.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
          if (bAmt <= 0.005) continue;
          const bucket = cellAppIdTotals.get(bBaseId) || { total: 0, count: 0 };
          bucket.total += bAmt;
          bucket.count += 1;
          cellAppIdTotals.set(bBaseId, bucket);
        }

        for (const block of blocks) {
          const status = block.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
          if (!status.includes("balance") || !status.includes("part")) continue;

          const appId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const amount = parseMoney_(block.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
          if (amount <= 0.005) continue;

          const baseId = normalizeExpenseBaseId_(appId);
          const cellBucket = baseId ? cellAppIdTotals.get(baseId) : null;
          const rowBucket = baseId ? rowAppIdTotals.get(baseId) : null;
          let matchedBucket = null;
          if (cellBucket && cellBucket.count >= 2 && cellBucket.total > amount + 0.005) {
            matchedBucket = cellBucket;
          } else if (rowBucket && rowBucket.count >= 2 && rowBucket.total > amount + 0.005) {
            matchedBucket = rowBucket;
          }
          const totalAmountStr = matchedBucket ? (Math.round(matchedBucket.total * 100) / 100).toFixed(2) : "";
          const recDateRaw = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const payDateRaw = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const cellCoord = mo.cellCoord;
          const explanation = `Pulse has projected this remaining expense balance of £${amount.toFixed(2)} to be paid on ${payDateRaw || "the estimated date"} based on the contractor monthly pay run rule (28th of the month, cutoff 20th). You can adjust this expected payment date below if agreed otherwise.`;

          alerts.push({
            alertType: "part_paid_balance",
            alertKey: `part_paid_balance|${clientName}|expense|${cellCoord}|${appId || "part"}`,
            legacyAlertKey: `part_paid_balance|${clientName}|expense|${cellCoord}`,
            heading: "Part-paid expense balance",
            detail: `${contractor} (Outgoings Cell ${cellCoord}): expense ${appId || ""}${totalAmountStr ? ` (total £${totalAmountStr})` : ""} has an unpaid balance of £${amount.toFixed(2)}. Projected payment date: ${payDateRaw || "estimated"}.`,
            itemType: "expense",
            clientName,
            endClientName: contractor,
            jobName: contractor,
            contractor,
            cellCoord,
            rowNum: item.sheetRowNum || null,
            ...(item.id ? { outgoingItemUuid: item.id } : {}),
            ...(mo.ym ? { periodYm: mo.ym } : {}),
            appId,
            balanceAmount: amount.toFixed(2),
            ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
            recDate: recDateRaw,
            targetDate: payDateRaw,
            isoTargetDate: toInputDateFormat(payDateRaw),
            explanation,
            stableJobKey: `${contractor}|${cellCoord}`,
            metadata: {
              itemType: "expense",
              clientName,
              endClientName: contractor,
              jobName: contractor,
              contractor,
              cellCoord,
              rowNum: item.sheetRowNum || null,
              ...(item.id ? { outgoingItemUuid: item.id } : {}),
              ...(mo.ym ? { periodYm: mo.ym } : {}),
              appId,
              balanceAmount: amount.toFixed(2),
              ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
              recDate: recDateRaw,
              targetDate: payDateRaw,
              isoTargetDate: toInputDateFormat(payDateRaw),
              explanation,
              clientSheetId,
              masterSheetId,
            },
          });
        }
      }
    }
  } catch (err) {
    console.error(`Error in checkPartPaidBalancesFromEntities_ for ${clientName}:`, err.message);
  }
  return alerts;
}

export function checkQuarantinedPLCategoriesFromEntities_(clientName, masterSheetId, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const quarantinedCats = Array.isArray(bundle?.quarantinedPlCategories)
      ? bundle.quarantinedPlCategories
      : [];
    if (quarantinedCats.length === 0) return alerts;

    const plFromAppRows = Array.isArray(bundle?.orderedPlFromAppColA)
      ? bundle.orderedPlFromAppColA
      : [];

    const logEntries = Array.isArray(bundle?.automationLogEntries)
      ? bundle.automationLogEntries
      : [];
    const logDetailsMap = new Map();
    for (let i = 0; i < Math.min(logEntries.length, 100); i++) {
      const logSummary = String(logEntries[i]?.summary || "").trim();
      const match = logSummary.match(/New P&L Category Quarantined:\s*"([^"]+)"/i);
      if (match) {
        const catName = match[1].trim();
        if (!logDetailsMap.has(catName.toLowerCase())) {
          logDetailsMap.set(catName.toLowerCase(), {
            timestamp: String(logEntries[i]?.timestampFormatted || ""),
            details: String(logEntries[i]?.details || "").trim(),
          });
        }
      }
    }

    for (const q of quarantinedCats) {
      const catName = q.name;
      const cleanCat = String(catName || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      const isOtherExpenses = /^other\s+expenses?$/i.test(cleanCat);
      const logInfo = logDetailsMap.get(catName.toLowerCase());
      const tsStr = logInfo?.timestamp || new Date().toISOString();
      const alertKey = `unmapped_pl_category|${clientName}|${catName}`;
      const sectionInfo = detectPLSectionForAccount(plFromAppRows, catName);
      const suggestedChoice = isOtherExpenses
        ? "non_delivery_expense"
        : sectionInfo?.suggestedClassification || "delivery_expense";

      alerts.push({
        alertType: "unmapped_pl_category",
        alertKey,
        legacyAlertKey: alertKey,
        severity: "actionable",
        category: "Expenses",
        heading: `Unmapped P&L category: "${catName}"`,
        title: `Unmapped P&L category: "${catName}"`,
        categoryName: catName,
        cleanName: catName,
        quarantineRow: q.rowNum,
        plSection: sectionInfo?.rawSection || null,
        plSectionType: sectionInfo?.sectionType || null,
        suggestedClassification: suggestedChoice,
        detail: `The nominal account "${catName}" was detected in the P&L report${sectionInfo?.sectionType ? ` under ${sectionInfo.sectionType}` : ""} but has not yet been classified. It has been temporarily quarantined to protect expenses from unverified accounts. Please choose how this account should be classified.`,
        clientName,
        timestamp: tsStr,
        metadata: {
          clientName,
          categoryName: catName,
          cleanName: catName,
          quarantineRow: q.rowNum,
          masterSheetId,
          timestamp: tsStr,
          logDetails: logInfo?.details || "",
          plSection: sectionInfo?.rawSection || null,
          plSectionType: sectionInfo?.sectionType || null,
          suggestedClassification: suggestedChoice,
        },
      });
    }
  } catch (e) {
    console.error(`Error in checkQuarantinedPLCategoriesFromEntities_ for ${clientName}:`, e.message);
    sharedData?._failedProactiveTypes?.add?.("unmapped_pl_category");
  }
  return alerts;
}

function collectEmployeeMonthlyBuckets_(emp, salLookup) {
  const rawScalars =
    emp?.raw_scalars && typeof emp.raw_scalars === "object" ? emp.raw_scalars : {};
  const fcOverrideMonths = new Set();
  if (rawScalars._forecastOverrideMonths && typeof rawScalars._forecastOverrideMonths === "object") {
    for (const ym of Object.keys(rawScalars._forecastOverrideMonths)) {
      if (!PROTOTYPE_KEYS.has(ym) && /^\d{4}-\d{2}$/.test(ym)) {
        fcOverrideMonths.add(ym);
      }
    }
  }

  const colToKey = salLookup?.colToKey instanceof Map ? salLookup.colToKey : new Map();
  const actualByYm = new Map();
  const forecastByYm = new Map();

  const putSub = (targetMap, ym, subKey, val, skipIfFcOv = false) => {
    if (!isNonEmptyVal_(val) || String(val).trim() === "") return;
    if (skipIfFcOv && fcOverrideMonths.has(ym)) return;
    if (!targetMap.has(ym)) {
      targetMap.set(ym, {
        hasAny: false,
        salary: 0,
        ee_nic: 0,
        er_nic: 0,
        student_loan: 0,
        ee_pension: 0,
        er_pension: 0,
        paye: 0,
      });
    }
    const bucket = targetMap.get(ym);
    bucket.hasAny = true;
    const normSub = String(subKey || "salary").toLowerCase();
    if (SALARIES_SUBCOL_KEYS.includes(normSub)) {
      bucket[normSub] = parseSalaryCellNum_(val);
    }
  };

  const applyMap = (rawMap, targetMap, skipIfFcOv = false, isLegacyColMap = false) => {
    if (!rawMap || typeof rawMap !== "object") return;
    for (const [k, v] of Object.entries(rawMap)) {
      if (PROTOTYPE_KEYS.has(k) || !isNonEmptyVal_(v)) continue;
      if (isLegacyColMap) {
        const c = parseInt(k, 10);
        if (!Number.isInteger(c) || c < 11) continue;
        const semKey = colToKey.get(c);
        if (!semKey) continue;
        const [ym, sub] = semKey.split(":");
        putSub(targetMap, ym, sub, v, skipIfFcOv);
      } else if (/^\d{4}-\d{2}$/.test(k)) {
        putSub(targetMap, k, "salary", v, skipIfFcOv);
      } else if (k.length > 8 && k[7] === ":") {
        const ym = k.slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(ym)) {
          putSub(targetMap, ym, k.slice(8), v, skipIfFcOv);
        }
      }
    }
  };

  // Legacy col-keyed maps first, then semantic YYYY-MM maps override (matching buildSalaryCheckData_)
  applyMap(emp?.monthly_overrides, actualByYm, true, true);
  applyMap(emp?.monthly_ym_overrides, actualByYm, true, false);
  applyMap(emp?.monthly_forecasts, forecastByYm, false, true);
  applyMap(emp?.monthly_ym_forecasts, forecastByYm, false, false);

  return { actualByYm, forecastByYm };
}

export async function checkSalaryForecastInActualMonthFromEntities_(
  clientName,
  clientSheetId,
  masterSheetId,
  sharedData,
  sheets
) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const employees = Array.isArray(bundle?.employees) ? bundle.employees : [];
    if (employees.length === 0) return alerts;

    const salLookup = bundle?.ymLookups?.Salaries || null;
    const tki = bundle?.tenantKeyInfo || null;
    const { outgoingItems } = getProactiveEntitiesFromBundle(bundle);

    // Build contractor totals by (normalized name, ym) across ALL contractors & ALL N FYs (no 98-row cap)
    const contractorAmtByNameYm = new Map();
    for (const item of outgoingItems) {
      if (item.section !== "contractor" && item.section !== "making_up_cos") continue;
      if (!item.normName) continue;
      for (const mo of item.months) {
        const amt = parseSalaryCellNum_(mo.rawAmount);
        if (!amt) continue;
        const k = `${item.normName}|${mo.ym}`;
        contractorAmtByNameYm.set(k, (contractorAmtByNameYm.get(k) || 0) + amt);
      }
    }

    const now = sharedData?.now instanceof Date ? sharedData.now : new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const minCheckMonthStart = new Date(now.getFullYear(), now.getMonth() - 3, 1);

    // Collect ALL employee monthly buckets across ALL employees (no 50-employee cap!)
    const empRecords = [];
    const candidateYmSet = new Set();
    if (salLookup?.baseYmToCol instanceof Map) {
      for (const ym of salLookup.baseYmToCol.keys()) candidateYmSet.add(ym);
    }
    if (tki?.fy_start_date) {
      const fyCount = Math.max(3, Number(tki.fy_count) || 3);
      const cal = computeFyCalendar(tki.fy_start_date, { fyCount });
      for (const m of cal?.months || []) {
        if (m?.ym) candidateYmSet.add(m.ym);
      }
    }

    for (const emp of employees) {
      const rawScalars =
        emp?.raw_scalars && typeof emp.raw_scalars === "object" ? emp.raw_scalars : {};
      const { actualByYm, forecastByYm } = collectEmployeeMonthlyBuckets_(emp, salLookup);
      const name = String(
        Object.prototype.hasOwnProperty.call(rawScalars, "0")
          ? rawScalars["0"]
          : (emp.employee_name || "")
      ).trim();
      if (!name || name.startsWith("Employee commissions (")) continue;

      for (const ym of actualByYm.keys()) candidateYmSet.add(ym);
      for (const ym of forecastByYm.keys()) candidateYmSet.add(ym);

      const role = String(
        Object.prototype.hasOwnProperty.call(rawScalars, "1")
          ? rawScalars["1"]
          : (emp.role_title || "")
      ).trim();
      const startRaw = Object.prototype.hasOwnProperty.call(rawScalars, "4")
        ? rawScalars["4"]
        : (emp.start_date || "");
      const endRaw = Object.prototype.hasOwnProperty.call(rawScalars, "5")
        ? rawScalars["5"]
        : (emp.end_date || "");
      const delRaw = Object.prototype.hasOwnProperty.call(rawScalars, "6")
        ? rawScalars["6"]
        : (emp.delivery_pct ?? "");
      const rawRowNum =
        emp.sheet_row_num !== null && emp.sheet_row_num !== undefined
          ? Number(emp.sheet_row_num)
          : NaN;

      empRecords.push({
        employeeUuid: emp.id || null,
        sheetRow: Number.isInteger(rawRowNum) && rawRowNum >= 4 && rawRowNum <= 53 ? rawRowNum : null,
        name,
        normName: normalizePersonName_(name),
        role,
        startRaw,
        endRaw,
        deliveryPct: Math.round(parseDeliveryFraction_(delRaw) * 100),
        actualByYm,
        forecastByYm,
      });
    }

    const sortedYms = Array.from(candidateYmSet).sort();
    const candidateMonths = [];
    for (const ym of sortedYms) {
      if (!/^\d{4}-\d{2}$/.test(ym)) continue;
      const year = parseInt(ym.slice(0, 4), 10);
      const monthIdx = parseInt(ym.slice(5, 7), 10) - 1;
      if (monthIdx < 0 || monthIdx > 11) continue;
      const monthStart = new Date(year, monthIdx, 1);
      if (monthStart < minCheckMonthStart) continue;

      const label = formatYmLabel_(ym);
      const nextMonth = new Date(year, monthIdx + 1, 1);
      const suggestedNextStartIso = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, "0")}-01`;

      let actualEmployeeCount = 0;
      const forecastOnlyEmployees = [];

      for (const rec of empRecords) {
        if (rec.actualByYm.get(ym)?.hasAny) {
          actualEmployeeCount++;
          continue;
        }
        const fc = rec.forecastByYm.get(ym);
        if (!fc) continue;
        const forecastEmployerCost = Math.round((fc.salary + fc.er_nic + fc.er_pension) * 100) / 100;
        if (
          Math.abs(forecastEmployerCost) <= 0.01 &&
          Math.abs(fc.ee_nic) <= 0.01 &&
          Math.abs(fc.paye) <= 0.01
        ) {
          continue;
        }

        const contractorAmount =
          Math.round((contractorAmtByNameYm.get(`${rec.normName}|${ym}`) || 0) * 100) / 100;
        const parsedStart = parseSheetDate(rec.startRaw);
        const parsedEnd = parseSheetDate(rec.endRaw);

        forecastOnlyEmployees.push({
          sheetRow: rec.sheetRow,
          employeeUuid: rec.employeeUuid,
          name: rec.name,
          role: rec.role,
          startDate: parsedStart ? toSheetDateFormat(parsedStart) : String(rec.startRaw || "").trim(),
          isoStartDate: parsedStart ? toInputDateFormat(parsedStart) : "",
          endDate: parsedEnd ? toSheetDateFormat(parsedEnd) : String(rec.endRaw || "").trim(),
          isoEndDate: parsedEnd ? toInputDateFormat(parsedEnd) : "",
          deliveryPct: rec.deliveryPct,
          forecastSalary: Math.round(fc.salary * 100) / 100,
          forecastErNic: Math.round(fc.er_nic * 100) / 100,
          forecastErPen: Math.round(fc.er_pension * 100) / 100,
          forecastEmployerCost,
          contractorAmount,
          suggestedNextStartIso,
        });
      }

      if (actualEmployeeCount < 1 || forecastOnlyEmployees.length === 0) continue;

      const subsequentMonth15th = new Date(year, monthIdx + 1, 15);
      const isOnOrAfter15thOfNextMonth = todayStart >= subsequentMonth15th;
      const baseCol = salLookup?.baseYmToCol?.get?.(ym);
      const colStartLetter = Number.isInteger(baseCol) ? colIdxToLetter(baseCol) : "";

      candidateMonths.push({
        targetMonthKey: ym,
        label,
        colStartLetter,
        actualEmployeeCount,
        forecastOnlyEmployees,
        isOnOrAfter15thOfNextMonth,
      });
    }

    if (candidateMonths.length === 0) return alerts;

    const monthsNeedingEomCheck = candidateMonths
      .filter((cm) => !cm.isOnOrAfter15thOfNextMonth)
      .map((cm) => cm.targetMonthKey);

    let payrollRunTargetMonths = new Set();
    if (monthsNeedingEomCheck.length > 0) {
      if (sharedData?.eomPayrollRunTargetMonths instanceof Set) {
        payrollRunTargetMonths = sharedData.eomPayrollRunTargetMonths;
      } else {
        payrollRunTargetMonths = await getEomPayrollRunTargetMonthsForClient_(
          sheets,
          clientName,
          monthsNeedingEomCheck
        );
      }
    }

    for (const cm of candidateMonths) {
      if (!payrollRunTargetMonths.has(cm.targetMonthKey) && !cm.isOnOrAfter15thOfNextMonth) {
        continue;
      }
      for (const emp of cm.forecastOnlyEmployees) {
        const contractorNote =
          emp.contractorAmount > 0
            ? ` Also has £${emp.contractorAmount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} recorded under Contractors in ${cm.label}.`
            : "";
        const rolePart = emp.role ? ` (${emp.role})` : "";
        const costFmt = emp.forecastEmployerCost.toLocaleString("en-GB", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        const explanation = `Salary actuals are recorded for ${cm.actualEmployeeCount} team member${cm.actualEmployeeCount !== 1 ? "s" : ""} in ${cm.label}, but ${emp.name} has no actuals entered so Pulse is still including £${costFmt} from forecast (Salary £${emp.forecastSalary.toFixed(2)}, Er NICs £${emp.forecastErNic.toFixed(2)}, Er pension £${emp.forecastErPen.toFixed(2)}).${contractorNote}`;

        alerts.push({
          alertType: "salary_forecast_in_actual_month",
          alertKey: `salary_forecast_in_actual_month|${clientName}|${emp.sheetRow ?? emp.employeeUuid ?? emp.name}|${cm.label}`,
          legacyAlertKey: `salary_forecast_in_actual_month|${clientName}|${emp.name}|${cm.label}`,
          heading: `${emp.name} still on salary forecast in ${cm.label}`,
          detail: `${emp.name}${rolePart} has no salary actuals recorded for ${cm.label} and is still contributing £${costFmt} from forecast.${contractorNote}`,
          explanation,
          clientName,
          employeeName: emp.name,
          employeeUuid: emp.employeeUuid || null,
          role: emp.role,
          monthLabel: cm.label,
          monthKey: cm.targetMonthKey,
          sheetRow: emp.sheetRow,
          colStartLetter: cm.colStartLetter,
          forecastSalary: emp.forecastSalary,
          forecastErNic: emp.forecastErNic,
          forecastErPen: emp.forecastErPen,
          forecastEmployerCost: emp.forecastEmployerCost,
          deliveryPct: emp.deliveryPct,
          startDate: emp.startDate,
          isoStartDate: emp.isoStartDate,
          suggestedNextStartIso: emp.suggestedNextStartIso,
          contractorAmount: emp.contractorAmount,
          actualEmployeeCount: cm.actualEmployeeCount,
          metadata: {
            clientName,
            clientSheetId,
            masterSheetId,
            employeeName: emp.name,
            employeeUuid: emp.employeeUuid || null,
            role: emp.role,
            monthLabel: cm.label,
            monthKey: cm.targetMonthKey,
            sheetRow: emp.sheetRow,
            colStartLetter: cm.colStartLetter,
            forecastSalary: emp.forecastSalary,
            forecastErNic: emp.forecastErNic,
            forecastErPen: emp.forecastErPen,
            forecastEmployerCost: emp.forecastEmployerCost,
            deliveryPct: emp.deliveryPct,
            startDate: emp.startDate,
            isoStartDate: emp.isoStartDate,
            suggestedNextStartIso: emp.suggestedNextStartIso,
            contractorAmount: emp.contractorAmount,
            actualEmployeeCount: cm.actualEmployeeCount,
            explanation,
          },
        });
      }
    }
  } catch (err) {
    console.error(`Error in checkSalaryForecastInActualMonthFromEntities_ for ${clientName}:`, err.message);
  }
  return alerts;
}

// ---------------------------------------------------------------------------
// 7 Pure-Entity AutoLog / Sync-Prop Checks
// ---------------------------------------------------------------------------

function getLogEntriesFromBundle_(sharedData) {
  const typed = sharedData?.relationalBundle?.automationLogEntries;
  if (Array.isArray(typed)) return typed;
  const legacy = Array.isArray(sharedData?.autoLogData) ? sharedData.autoLogData : [];
  return legacy.map((row) => ({
    timestampFormatted: row?.[0] instanceof Date ? row[0].toISOString() : String(row?.[0] || ""),
    category: String(row?.[1] || "").trim(),
    summary: String(row?.[2] || "").trim(),
    details: String(row?.[3] || ""),
  }));
}

function getScriptPropFromBundle_(sharedData, key) {
  const sp = sharedData?.scriptProperties || sharedData?.relationalBundle?.masterMeta?.scriptProperties;
  if (sp && typeof sp === "object" && Object.prototype.hasOwnProperty.call(sp, key)) {
    return sp[key];
  }
  return undefined;
}

function cleanAutoLogVal_(v) {
  if (!v) return "";
  let s = String(v).trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function normalizeAutoLogFieldName_(rawField) {
  const f = rawField.toLowerCase().trim();
  if (f.includes("day") || f.includes("extend")) return "invoice_days_to_pay";
  if (f.includes("paid date") || f.includes("fully paid")) return "invoice_paid_date";
  if (f.includes("client") || f.includes("customer")) return "client_name";
  if (f.includes("copied status") || f.includes("copied to conf")) return "copied_status";
  if (f.includes("revenue") || f.includes("amount")) return "amount";
  if (f.includes("status")) return "status";
  if (f.includes("date moved") || f.includes("sent date") || f.includes("invoice date")) return "invoice_date";
  return f.replace(/[^a-z0-9_]/g, "_");
}

function extractEntityFromAutoLogLine_(line) {
  const invMatch = line.match(/(?:Inv(?:oice)?\s*(?:#|no\.?)?\s*[:#]?\s*([A-Za-z0-9\-_]+))/i);
  let invNo = "";
  if (invMatch) {
    const candidate = invMatch[1].replace(/^#/, "").trim();
    if (candidate.toLowerCase() !== "s" && candidate.toLowerCase() !== "summary" && /\d/.test(candidate)) {
      invNo = candidate;
    }
  }
  const rowMatch = line.match(/Row\s*(\d+)/i);
  const rowNo = rowMatch ? rowMatch[1].trim() : "";
  let jobName = "";
  let endClientName = "";
  const clientJobMatch = line.match(
    /(?:Row\s*\d+,\s*|\(\s*)([^|\n]+)\s*\|\s*((?:[^,\n\-:()]+|\([^,\n\-:()]*\))+)/
  );
  if (clientJobMatch) {
    endClientName = clientJobMatch[1].trim();
    jobName = clientJobMatch[2].trim();
  }
  const slotMatch = line.match(/Slot\s*(\d+)/i);
  const slotNo = slotMatch ? slotMatch[1].trim() : "";
  return { invNo, rowNo, endClientName, jobName, slotNo };
}

function parseAutoLogLineTransitions_(line) {
  if (!line || !line.includes("->")) return [];
  const results = [];
  const matchedSpans = [];
  const seen = new Set();

  const recordMatch = (rawField, rawFrom, rawTo, span) => {
    const field = rawField.trim();
    const fromVal = cleanAutoLogVal_(rawFrom);
    const toVal = cleanAutoLogVal_(rawTo);
    if (field.length > 35 || !fromVal || !toVal || fromVal.toLowerCase() === toVal.toLowerCase()) {
      return;
    }
    const dedupKey = `${normalizeAutoLogFieldName_(field)}|${fromVal.toLowerCase()}|${toVal.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    results.push({ rawField: field, fromVal, toVal });
    if (span) matchedSpans.push(span);
  };

  const pQuoted =
    /(?:[-–•,\n:]|^)\s*([A-Za-z0-9\s()%#&/_]+?)\s*:\s*'((?:[^'\r\n]|'(?!\s*(?:->|[,;\r\n]|$)))+)'\s*->\s*'((?:[^'\r\n]|'(?!\s*(?:->|[,;\r\n]|$)))+)'(?=\s*(?:[\r\n,;]|$))/g;
  let m;
  while ((m = pQuoted.exec(line)) !== null) {
    recordMatch(m[1], m[2], m[3], [m.index, m.index + m[0].length]);
  }
  const pUnquoted =
    /(?:[-–•,\n:]|^)\s*([A-Za-z0-9\s()%#&/_]+?)\s*:\s*([^':\r\n]+?)\s*->\s*([^':\r\n;]+?)(?=\s*(?:[\r\n,;]|$))/g;
  while ((m = pUnquoted.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (matchedSpans.some(([qs, qe]) => start < qe && end > qs)) continue;
    recordMatch(m[1], m[2], m[3], [start, end]);
  }
  const p2 =
    /(?:[-–•,:\n]|^)\s*(Extended days|Date moved)\s+('?[^':\r\n]+?'?)\s*->\s*('?[^':\r\n;]+?'?)(?=\s*(?:[\r\n,;]|$))/gi;
  while ((m = p2.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (matchedSpans.some(([qs, qe]) => start < qe && end > qs)) continue;
    recordMatch(m[1], m[2], m[3], [start, end]);
  }
  return results;
}

export function checkCRMWipeFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData);
    const WARNING_TEXT = "WARNING: CRM wiped data blank!";
    for (const entry of entries) {
      const details = String(entry.details || "");
      if (!details.includes(WARNING_TEXT)) continue;
      const tsStr = String(entry.timestampFormatted || "");
      const jobMatch = details.match(/Job[:\s]+([^\n,]+)/i);
      const jobInfo = jobMatch ? jobMatch[1].trim() : "";
      alerts.push({
        alertType: "crm_wipe",
        alertKey: `crm_wipe|${clientName}|${tsStr}`,
        heading: "CRM data wipe warning",
        detail: `AutoLog entry at ${tsStr} contains: "${WARNING_TEXT}". Review CRM data for ${clientName}.`,
        timestamp: tsStr,
        sequenceType: String(entry.category || ""),
        summary: String(entry.summary || ""),
        jobInfo,
        detailsSnippet: details.slice(0, 300),
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkCrmSyncBlockedFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    let block = null;
    const rawDirect = getScriptPropFromBundle_(sharedData, "CRM_SYNC_SWING_BLOCK_JSON");
    if (rawDirect) {
      try {
        const parsed = typeof rawDirect === "string" ? JSON.parse(rawDirect) : rawDirect;
        if (parsed && typeof parsed === "object") block = parsed;
      } catch { /* ignore */ }
    }
    if (!block) {
      const entries = getLogEntriesFromBundle_(sharedData);
      for (const entry of entries) {
        if (String(entry.category || "").trim().toUpperCase() !== "CRM") continue;
        const details = String(entry.details || "");
        const marker = "[CRM Sync Guard] Sync paused:";
        const markerIdx = details.indexOf(marker);
        if (markerIdx !== -1) {
          const snippet = details.slice(markerIdx + marker.length, markerIdx + marker.length + 320);
          const m = snippet.match(
            /^\s*([^:\n]{1,60}?)\s+returned\s+(\d+)\s+jobs\s+vs\s+(\d+)\s+currently synced\s+\(([+\-]?\d+)\s+jobs,\s*([+\-]?\d+(?:\.\d+)?)%;\s*threshold\s+[^0-9]{0,4}(\d+(?:\.\d+)?)%\)/i
          );
          if (m) {
            block = {
              crmTool: String(m[1] || "CRM").trim(),
              incomingCount: Number(m[2]),
              existingCount: Number(m[3]),
              delta: Number(m[4]),
              pctChange: Number(m[5]),
              thresholdPct: Number(m[6]) || 25,
              blockedAt: String(entry.timestampFormatted || ""),
            };
          }
        }
        break;
      }
    }
    if (!block) return alerts;
    const existingCount = Number(block.existingCount);
    const incomingCount = Number(block.incomingCount);
    if (!Number.isFinite(existingCount) || !Number.isFinite(incomingCount)) return alerts;

    const crmTool = String(block.crmTool || "CRM").trim() || "CRM";
    const delta = incomingCount - existingCount;
    const pctChange = Number.isFinite(Number(block.pctChange))
      ? Number(block.pctChange)
      : Math.round((delta / Math.max(1, existingCount)) * 1000) / 10;
    const thresholdPct = Number(block.thresholdPct) || 25;
    const direction = delta < 0 ? "decrease" : "increase";
    const blockedAt = String(block.blockedAt || "");
    const sign = delta >= 0 ? "+" : "";

    alerts.push({
      alertType: "crm_sync_blocked",
      alertKey: `crm_sync_blocked|${clientName}|${crmTool}|${existingCount}|${incomingCount}`,
      heading: "CRM sync paused — large change in job count",
      detail: `${crmTool} sync was paused because the number of jobs changed from ${existingCount} to ${incomingCount} (${sign}${delta} jobs, ${sign}${pctChange}%), exceeding the ±${thresholdPct}% safety limit.`,
      crmTool,
      existingCount,
      incomingCount,
      delta,
      pctChange,
      thresholdPct,
      direction,
      blockedAt,
    });
  } catch { /* parity safe */ }
  return alerts;
}

export function checkCrmIllegalDataCorrectionsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const rawDirect = getScriptPropFromBundle_(sharedData, "CRM_ILLEGAL_DATA_CORRECTIONS_JSON");
    if (!rawDirect) return alerts;
    let items = null;
    try {
      const parsed = typeof rawDirect === "string" ? JSON.parse(rawDirect) : rawDirect;
      if (Array.isArray(parsed)) items = parsed;
    } catch { /* ignore */ }
    if (!Array.isArray(items) || items.length === 0) return alerts;

    const crmModeLower = String(
      sharedData?.crmMode || sharedData?.relationalBundle?.masterMeta?.crmMode || ""
    ).trim().toLowerCase();
    const formatRawDateCell_ = (val) => {
      if (val === null || val === undefined || val === "") return "";
      const s = String(val).trim().replace(/^'+/, "");
      if (/^\d{5}(\.\d+)?$/.test(s)) {
        const num = Math.floor(Number(s));
        if (num === 55153) return "No end date";
        if (num >= 20000 && num <= 65000) {
          const dt = new Date((num - 25569) * 86400000);
          return `${dt.getUTCDate()}-${MONTHS_SHORT[dt.getUTCMonth()]}-${String(dt.getUTCFullYear()).slice(-2)}`;
        }
      }
      return String(val).trim();
    };

    for (const entry of items) {
      if (!entry || typeof entry !== "object" || !entry.projectCode || !entry.rawFingerprint) continue;
      const endClientName = String(entry.clientName || "").trim();
      const jobName = String(entry.jobName || "").trim();
      const projectCode = String(entry.projectCode || "").trim();
      const crmTool = String(entry.crmTool || "CRM").trim() || "CRM";
      const stage = entry.stage === "Confirmed" ? "Confirmed" : "Pipeline";
      const status = entry.status === "paused_closed_month" ? "paused_closed_month" : "auto_corrected";
      if (crmModeLower === "pipeline" && status === "paused_closed_month" && entry.existingValues) {
        continue;
      }
      const confidence = entry.confidence === "low" ? "low" : "high";
      const issues = Array.isArray(entry.issues) ? entry.issues : [];
      const jobLabel = [endClientName, jobName].filter(Boolean).join(" | ") || projectCode;
      const rawValuesSrc = entry.rawValues || {};
      const formattedRawValues = {
        ...rawValuesSrc,
        startDate: formatRawDateCell_(rawValuesSrc.startDate),
        endDate: formatRawDateCell_(rawValuesSrc.endDate),
      };
      const heading =
        status === "paused_closed_month"
          ? `Confirmed date change paused (${entry.closedMonthLabel || "closed month"}) — ${jobLabel}`
          : confidence === "low"
            ? `CRM job details auto-corrected (low confidence) — ${jobLabel}`
            : `CRM job details auto-corrected — ${jobLabel}`;
      const detail =
        String(entry.reason || "").trim() ||
        `${crmTool} supplied invalid details for ${jobLabel} [${projectCode}].`;

      alerts.push({
        alertType: "crm_data_auto_corrected",
        alertKey: `crm_data_auto_corrected|${clientName}|${projectCode}|${entry.rawFingerprint}`,
        heading,
        detail,
        clientName,
        endClientName,
        jobName,
        projectCode,
        crmTool,
        stage,
        status,
        confidence,
        issues,
        rawValues: formattedRawValues,
        appliedValues: entry.appliedValues || {},
        existingValues: entry.existingValues || null,
        proposedValues: entry.proposedValues || null,
        closedMonthLabel: entry.closedMonthLabel || null,
        firstOpenMonthIso: entry.firstOpenMonthIso || null,
        firstOpenMonthLabel: entry.firstOpenMonthLabel || null,
        isRetainer: Boolean(entry.isRetainer),
        alternatives: Array.isArray(entry.alternatives) ? entry.alternatives : [],
        rawFingerprint: entry.rawFingerprint,
        detectedAt: entry.detectedAt || null,
        metadata: {
          clientName,
          endClientName,
          jobName,
          projectCode,
          crmTool,
          stage,
          status,
          confidence,
          issues,
          reason: detail,
          rawValues: formattedRawValues,
          appliedValues: entry.appliedValues || {},
          existingValues: entry.existingValues || null,
          proposedValues: entry.proposedValues || null,
          closedMonthLabel: entry.closedMonthLabel || null,
          firstOpenMonthIso: entry.firstOpenMonthIso || null,
          firstOpenMonthLabel: entry.firstOpenMonthLabel || null,
          isRetainer: Boolean(entry.isRetainer),
          alternatives: Array.isArray(entry.alternatives) ? entry.alternatives : [],
          rawFingerprint: entry.rawFingerprint,
          detectedAt: entry.detectedAt || null,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkRetainerShrinkBlockedFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData);
    const WARNING_FRAGMENT = "unable to trim excess child row";
    const seenRowNums = Object.create(null);

    for (const entry of entries) {
      const details = String(entry.details || "");
      if (!details.includes(WARNING_FRAGMENT)) continue;
      const rowMatch = details.match(/excess child row\s+(\d+)\s+for/i);
      const childRowNum = rowMatch ? parseInt(rowMatch[1], 10) : null;
      if (!childRowNum || seenRowNums[childRowNum]) continue;
      seenRowNums[childRowNum] = true;

      const jobMatch = details.match(/excess child row\s+\d+\s+for\s+([^.]+?)\s+due to actuals/i);
      const clientJobStr = jobMatch ? jobMatch[1].trim() : "";
      let endClientStr = "";
      let jobName = "";
      if (clientJobStr.includes(" | ")) {
        endClientStr = clientJobStr.slice(0, clientJobStr.indexOf(" | ")).trim();
        jobName = clientJobStr.slice(clientJobStr.indexOf(" | ") + 3).trim();
      } else {
        jobName = clientJobStr;
      }
      const tsStr = String(entry.timestampFormatted || "");

      alerts.push({
        alertType: "retainer_shrink_blocked",
        alertKey: `retainer_shrink_blocked|${clientName}|${endClientStr || "unknown"}|${jobName || clientJobStr}|row${childRowNum}${tsStr ? `|${tsStr}` : ""}`,
        legacyAlertKey: `retainer_shrink_blocked|${clientName}|${endClientStr || "unknown"}|${jobName || clientJobStr}|row${childRowNum}`,
        heading: "Retainer billing entry blocked from trimming - manual review needed",
        detail: `Retainer contract shrunk but the system was unable to automatically trim a scheduled retainer billing entry because it contains actuals (expenses or invoices already recorded).\nJob: ${clientJobStr || clientName}.\nThis entry falls outside the new contract period and cannot be removed automatically.\nAction required: manually review this entry in confirmed jobs and decide whether to keep, adjust, or remove it.\nFirst detected: ${tsStr ? tsStr.slice(0, 10) : "(unknown date)"}.`,
        jobName,
        endClientName: endClientStr,
        childRowNum,
        clientJobStr,
        timestamp: tsStr,
        confirmedRow: childRowNum,
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkAutoLogErrorsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData).slice(0, 100);
    const gasLocks = sharedData?.gasLocks || null;
    if (!entries.length && !gasLocks) return alerts;

    const errorRegex = /error:\s*([^\n\r]+)/i;
    const errorsBySignature = new Map();
    const normalizeSignature = (text) =>
      String(text || "")
        .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}[^\s]*/g, "")
        .replace(/;\s*started at\s+\d{1,2}:\d{2}/gi, "")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
        .slice(0, 80);

    for (const entry of entries) {
      const category = String(entry.category || "").trim();
      const summary = String(entry.summary || "").trim();
      const details = String(entry.details || "").trim();
      if (details.includes("[CRM Sync Guard]") || summary.toLowerCase().includes("crm sync paused")) {
        continue;
      }

      const detailsMatch = details.match(errorRegex);
      const summaryMatch = summary.match(errorRegex);
      let rawErrorText = "";
      if (detailsMatch && detailsMatch[1]?.trim()) {
        const detailsErr = detailsMatch[1].trim();
        const summaryErr = summaryMatch ? summaryMatch[1]?.trim() : "";
        rawErrorText = !summaryErr || detailsErr.length >= summaryErr.length ? detailsErr : summaryErr;
      } else if (summaryMatch && summaryMatch[1]?.trim()) {
        const summaryErr = summaryMatch[1].trim();
        if (details && !details.toLowerCase().includes(summaryErr.toLowerCase())) {
          rawErrorText = `${summaryErr} - ${details}`;
        } else if (details && details.length > summaryErr.length) {
          rawErrorText = details;
        } else {
          rawErrorText = summaryErr;
        }
      } else {
        const combined = `${summary}\n${details}`;
        const match = combined.match(errorRegex);
        if (match && match[1]?.trim()) rawErrorText = match[1].trim();
      }
      rawErrorText = rawErrorText.replace(/[\r\n]+/g, " ").trim();
      if (!rawErrorText) continue;

      const cleanSignature = normalizeSignature(rawErrorText);
      const tsStr = String(entry.timestampFormatted || "");
      const detailsText = (details || rawErrorText).slice(0, 500);
      if (!errorsBySignature.has(cleanSignature)) {
        errorsBySignature.set(cleanSignature, {
          latestTs: tsStr,
          count: 1,
          category,
          summary,
          errorText: rawErrorText,
          detailsSnippet: detailsText,
        });
      } else {
        errorsBySignature.get(cleanSignature).count += 1;
      }
    }

    if (gasLocks && typeof gasLocks === "object") {
      for (const lockKey of ["invoice", "expense", "crm"]) {
        const staleTimeout = gasLocks[lockKey]?.staleTimeout;
        if (!staleTimeout || !staleTimeout.errorText) continue;
        const cleanSig = normalizeSignature(staleTimeout.errorText);
        if (!errorsBySignature.has(cleanSig)) {
          errorsBySignature.set(cleanSig, {
            latestTs: staleTimeout.startedAt || new Date().toISOString(),
            count: 1,
            category: staleTimeout.category || lockKey.toUpperCase(),
            summary: staleTimeout.summary || "Error: Sequence Timeout",
            errorText: staleTimeout.errorText,
            detailsSnippet: `Error: ${staleTimeout.errorText}`,
          });
        }
      }
    }

    for (const [signature, info] of errorsBySignature.entries()) {
      const countNote = info.count > 1 ? ` (occurred ${info.count} times in last 100 logs)` : "";
      alerts.push({
        alertType: "autolog_error",
        alertKey: `autolog_error|${clientName}|${signature}`,
        legacyAlertKey: `autolog_error|${clientName}|${signature}`,
        heading: `Automation error${info.category ? ` in ${info.category}` : ""}`,
        detail: `Error in AutoLog: "${info.errorText}"${countNote}. Latest: ${info.latestTs || "recently"}.`,
        clientName,
        timestamp: info.latestTs,
        category: info.category,
        summary: info.summary,
        errorSnippet: info.errorText,
        occurrenceCount: String(info.count),
        detailsSnippet: info.detailsSnippet,
        rawSnippet: info.detailsSnippet,
      });
    }
  } catch (e) {
    console.error(`Error in checkAutoLogErrorsFromEntities_ for ${clientName}:`, e.message);
  }
  return alerts;
}

export function checkRetroactiveOutgoingsChangesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData).slice(0, 100);
    if (!entries.length) return alerts;
    const fyStartDateRaw =
      sharedData?.relationalBundle?.tenantKeyInfo?.fy_start_date ||
      sharedData?.keyInfo?.fy_start_date ||
      "";
    const seenSummaries = new Set();
    for (const entry of entries) {
      const summary = String(entry.summary || "").trim();
      const details = String(entry.details || "").trim();
      if (details.includes("[CRM Sync Guard]") || summary.toLowerCase().includes("crm sync paused")) {
        continue;
      }
      const isOutgoingsUpdate = summary.toLowerCase().startsWith("p&l outgoings updated:");
      const isBankTxnFallback =
        summary.toLowerCase().includes("bank transaction added from unreconciled") ||
        summary.toLowerCase().includes("bank transaction added from unrecon");
      if (isOutgoingsUpdate || isBankTxnFallback) {
        const dedupeKey = summary.toLowerCase();
        if (seenSummaries.has(dedupeKey)) continue;
        seenSummaries.add(dedupeKey);
        const tsStr = String(entry.timestampFormatted || "");
        const alertKey = `retroactive_outgoings_update|${clientName}|${summary}`;
        const yeLink = classifyRetroactiveOutgoingsYeJournalLink({ summary, details, fyStartDateRaw });
        alerts.push({
          alertType: "retroactive_outgoings_update",
          alertKey,
          legacyAlertKey: alertKey,
          severity: "info",
          category: "Expenses",
          heading: summary,
          title: summary,
          detail: details,
          clientName,
          timestamp: tsStr,
          metadata: {
            summary,
            details,
            timestamp: tsStr,
            ...(yeLink.isYeJournalDriven
              ? {
                  yeJournalOrigin: yeLink.yeJournalOrigin,
                  yeJournalLabel: yeLink.yeJournalLabel,
                  yeJournalPeriodYm: yeLink.yeJournalPeriodYm,
                }
              : {}),
          },
        });
      }
    }
  } catch (e) {
    console.error(`Error in checkRetroactiveOutgoingsChangesFromEntities_ for ${clientName}:`, e.message);
  }
  return alerts;
}

export function checkAutoLogInfiniteLoopsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData).slice(0, 100);
    if (!entries.length) return alerts;
    const chronological = [...entries].reverse();
    const transitionHistory = new Map();

    for (let r = 0; r < chronological.length; r++) {
      const entry = chronological[r];
      const category = String(entry.category || "").trim();
      const details = String(entry.details || "");
      const lines = details.split(/\r?\n/);
      const tsStr = String(entry.timestampFormatted || "");
      let currentContext = { invNo: "", rowNo: "", endClientName: "", jobName: "", slotNo: "" };

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const lineEntity = extractEntityFromAutoLogLine_(line);
        const isNewRow = Boolean(lineEntity.rowNo && lineEntity.rowNo !== currentContext.rowNo);
        const hasOwnEntityWithoutInv = Boolean(
          !lineEntity.invNo && (lineEntity.rowNo || lineEntity.endClientName || lineEntity.jobName)
        );
        if (isNewRow) {
          currentContext = { invNo: "", rowNo: "", endClientName: "", jobName: "", slotNo: "" };
        } else if (hasOwnEntityWithoutInv) {
          currentContext.invNo = "";
          currentContext.slotNo = "";
        }
        if (lineEntity.invNo) currentContext.invNo = lineEntity.invNo;
        if (lineEntity.rowNo) currentContext.rowNo = lineEntity.rowNo;
        if (lineEntity.endClientName) currentContext.endClientName = lineEntity.endClientName;
        if (lineEntity.jobName) currentContext.jobName = lineEntity.jobName;
        if (lineEntity.slotNo) currentContext.slotNo = lineEntity.slotNo;

        const transitions = parseAutoLogLineTransitions_(line);
        if (!transitions.length) continue;

        for (const t of transitions) {
          const invNo = lineEntity.invNo || currentContext.invNo;
          const rowNo = lineEntity.rowNo || currentContext.rowNo;
          const endClientName = lineEntity.endClientName || currentContext.endClientName;
          const jobName = lineEntity.jobName || currentContext.jobName;
          const entityKey = rowNo
            ? `row_${rowNo}`
            : invNo
              ? `inv_${invNo}`
              : jobName
                ? `job_${jobName.toLowerCase()}`
                : "unknown";
          if (entityKey === "unknown") continue;
          const displayEntity = invNo
            ? `Invoice #${invNo}${rowNo ? ` (Row ${rowNo})` : ""}`
            : rowNo
              ? `Row ${rowNo}${jobName ? ` (${jobName})` : ""}`
              : jobName || "Job";
          const normalizedField = normalizeAutoLogFieldName_(t.rawField);
          const key = `${entityKey}|${normalizedField}`;
          if (!transitionHistory.has(key)) transitionHistory.set(key, []);
          transitionHistory.get(key).push({
            runIndex: r,
            tsStr,
            category,
            line,
            rawField: t.rawField,
            fromVal: t.fromVal,
            toVal: t.toVal,
            displayEntity,
            endClientName: endClientName || "",
            jobName: jobName || "",
            rowNo: rowNo || "",
            invNo: invNo || "",
          });
        }
      }
    }

    for (const [key, history] of transitionHistory.entries()) {
      if (history.length < 2) continue;
      const completedOscillations = [];
      let i = history.length - 1;
      while (i >= 0) {
        const tEnd = history[i];
        let revIdx = -1;
        for (let j = i - 1; j >= 0; j--) {
          const tPrev = history[j];
          if (
            tPrev.fromVal.toLowerCase() === tEnd.toVal.toLowerCase() &&
            tPrev.toVal.toLowerCase() === tEnd.fromVal.toLowerCase()
          ) {
            revIdx = j;
            break;
          }
        }
        if (revIdx !== -1) {
          const tStart = history[revIdx];
          completedOscillations.push({
            tStart,
            tEnd,
            intraRun: tStart.runIndex === tEnd.runIndex,
          });
          i = revIdx - 1;
        } else {
          i--;
        }
      }
      completedOscillations.reverse();
      if (completedOscillations.length < 2) continue;

      const [, normalizedField] = key.split("|");
      const latestOsc = completedOscillations[completedOscillations.length - 1];
      const t1 = latestOsc.tStart;
      const t2 = latestOsc.tEnd;
      const allIntraRun = completedOscillations.every((o) => o.intraRun);
      const conflictType = allIntraRun ? "intra_run" : "inter_run";

      let suggestion = "";
      if (normalizedField === "invoice_days_to_pay" || normalizedField === "invoice_paid_date") {
        suggestion =
          "Likely caused by invoice having a pay date recorded without a 'Paid' status, causing payment terms to fight with the overdue date extender.";
      } else if (normalizedField === "client_name") {
        const isMultiInvoiceSlotConflict = completedOscillations.some(
          (o) =>
            o.tStart.category === "INVOICES" &&
            o.tEnd.category === "INVOICES" &&
            o.tStart.invNo &&
            o.tEnd.invNo &&
            o.tStart.invNo !== o.tEnd.invNo
        );
        suggestion = isMultiInvoiceSlotConflict
          ? "Likely caused by multiple linked invoices on the same job referencing different customer names in accounting software (Xero)."
          : "Likely caused by a naming mismatch between accounting software (Xero) and CRM.";
      } else if (normalizedField === "copied_status") {
        suggestion = "Likely caused by Pipeline source data reverting copied status.";
      }

      const transition1 = allIntraRun
        ? `${t1.rawField}: ${t1.fromVal} -> ${t1.toVal}`
        : `At ${t1.tsStr}: ${t1.rawField} '${t1.fromVal}' -> '${t1.toVal}'`;
      const transition2 = allIntraRun
        ? `${t2.rawField}: ${t2.fromVal} -> ${t2.toVal}`
        : `At ${t2.tsStr}: ${t2.rawField} '${t2.fromVal}' -> '${t2.toVal}'`;
      const hint = suggestion ? ` Possible cause: ${suggestion}` : "";
      const countNote = `${completedOscillations.length} full oscillations detected across recent runs`;

      alerts.push({
        alertType: "infinite_loop",
        alertKey: `infinite_loop|${clientName}|${key}`,
        legacyAlertKey: `infinite_loop|${clientName}|${key}`,
        heading: `Automation conflict: ${t2.displayEntity}`,
        detail: `The automation is fighting itself on ${t2.displayEntity} (${t2.rawField}). ${transition1} was reversed by ${transition2} (${countNote}).${hint}`,
        clientName,
        timestamp: t2.tsStr,
        jobName: t2.jobName || t1.jobName,
        endClientName: t2.endClientName || t1.endClientName,
        confirmedRow: t2.rowNo || t1.rowNo,
        invoiceNo: t2.invNo || t1.invNo,
        fieldName: t2.rawField,
        conflictType,
        transition1,
        transition2,
        suggestion,
        occurrenceCount: String(completedOscillations.length),
      });
    }
  } catch (e) {
    console.error(`Error in checkAutoLogInfiniteLoopsFromEntities_ for ${clientName}:`, e.message);
  }
  return alerts;
}

// ---------------------------------------------------------------------------
// Pure-Entity Placeholder Liveness Checks (Uncapped 1:N & N FYs)
// ---------------------------------------------------------------------------

function matchJobEntityForPlaceholderLine_(confirmedJobs, rowNum, clientNameLower, jobNameLower, rawJobNameLower) {
  const matchesNames = (j) => {
    if (j.customerName.toLowerCase() !== clientNameLower) return false;
    const jn = j.jobName.toLowerCase();
    return (
      jn === jobNameLower ||
      jn === rawJobNameLower ||
      (jobNameLower && jn.includes(jobNameLower)) ||
      (rawJobNameLower && jn.includes(rawJobNameLower))
    );
  };
  if (rowNum > 0) {
    const byRow = confirmedJobs.find(
      (j) =>
        matchesNames(j) &&
        (j.baseRow === rowNum || j.childBuckets.some((cb) => cb.sheetRow === rowNum))
    );
    if (byRow) return { job: byRow, matchedChildRow: byRow.baseRow === rowNum ? null : rowNum };
  }
  const byName = confirmedJobs.find(matchesNames);
  return byName ? { job: byName, matchedChildRow: null } : null;
}

export function isInvoicePlaceholderActiveFromEntities(line, bundle) {
  if (!line || !bundle) return true;
  if (!line.includes("[Confirmed]")) return true;

  const cMatch = line.match(
    /\[Confirmed\]\s*(?:Stale Invoice\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i
  );
  if (!cMatch) return true;
  const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
  const clientNameLower = cMatch[2].trim().toLowerCase();
  const rawJobNameLower = cMatch[3].trim().toLowerCase();
  const jobNameLower = rawJobNameLower.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
  const slotNum = parseInt(cMatch[4], 10);
  if (!slotNum || slotNum < 1) return true;

  const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
  if (confirmedJobs.length === 0) return true;

  const hit = matchJobEntityForPlaceholderLine_(
    confirmedJobs,
    rowNum,
    clientNameLower,
    jobNameLower,
    rawJobNameLower
  );
  if (!hit) return false;

  const wrapOff = Math.floor((slotNum - 1) / 3);
  const effSlotIdx = (slotNum - 1) % 3;
  const effRowOffset = hit.matchedChildRow
    ? hit.matchedChildRow - hit.job.baseRow
    : wrapOff;
  const targetInv =
    hit.job.allInvoices.find((i) => i.rowOffset === effRowOffset && i.slotIndex === effSlotIdx) ||
    hit.job.allInvoices.find((i) => i.slotIndex === slotNum - 1) ||
    null;
  if (!targetInv) return false;

  const currentRef = targetInv.invoiceRef;
  const currentAmt = String(targetInv.amountRaw ?? "").trim();
  const currentStatus = targetInv.status.toLowerCase();

  if (currentRef && !isPlaceholderInvoice(currentRef)) return false;
  if (currentStatus === "paid" || currentStatus === "sent") return false;
  if (!currentRef && (!currentAmt || currentAmt === "0" || currentAmt === "£0.00")) return false;
  return true;
}

export function isExpensePlaceholderActiveFromEntities(line, bundle) {
  if (!line || !bundle) return true;

  if (line.includes("[Confirmed]")) {
    const cMatch = line.match(
      /\[Confirmed\]\s*(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i
    );
    if (!cMatch) return true;
    const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
    const clientNameLower = cMatch[2].trim().toLowerCase();
    const rawJobNameLower = cMatch[3].trim().toLowerCase();
    const jobNameLower = rawJobNameLower.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
    const slotNum = parseInt(cMatch[4], 10);
    if (!slotNum || slotNum < 1) return true;

    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    if (confirmedJobs.length === 0) return true;

    const hit = matchJobEntityForPlaceholderLine_(
      confirmedJobs,
      rowNum,
      clientNameLower,
      jobNameLower,
      rawJobNameLower
    );
    if (!hit) return false;

    const wrapOff = Math.floor((slotNum - 1) / 3);
    const effSlotIdx = (slotNum - 1) % 3;
    const effRowOffset = hit.matchedChildRow
      ? hit.matchedChildRow - hit.job.baseRow
      : wrapOff;
    const targetExp =
      hit.job.allExpenses.find((e) => e.rowOffset === effRowOffset && e.slotIndex === effSlotIdx) ||
      hit.job.allExpenses.find((e) => e.slotIndex === slotNum - 1) ||
      null;
    if (!targetExp) return false;

    const currentId = targetExp.externalAppId;
    const currentAmt = String(targetExp.amountRaw ?? "").trim();
    const currentStatus = targetExp.status.toLowerCase();

    if (currentId && !isPlaceholderExpense(currentId)) return false;
    if (currentStatus === "received" || currentStatus === "paid") return false;
    if (!currentId && (!currentAmt || currentAmt === "0")) return false;
    return true;
  }

  if (line.includes("[Outgoings]")) {
    const oMatch = line.match(
      /\[Outgoings\]\s*(?:(?:([A-Za-z]{3}\s*\d{2,4})\s*[-–]\s*)?(.+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£[0-9.,]+\s*[-–]\s*)?Updated stale placeholder date|(?:Row\s*(\d+),\s*)?([^:]+):\s*Updated stale Placeholder\/Gap date)/i
    );
    if (!oMatch) return true;
    const monthLabel = (oMatch[1] || "").trim();
    const contractor = (oMatch[2] || oMatch[5] || "").trim().toLowerCase();
    const rowNum = parseInt(oMatch[3] || oMatch[4] || "0", 10);
    if (!contractor) return true;

    const hasPriorRec = /Rec:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    const hasPriorPay = /Pay:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    if ((/Rec:\s*->/i.test(line) || /Pay:\s*->/i.test(line)) && !hasPriorRec && !hasPriorPay) {
      return false;
    }

    const { outgoingItems } = getProactiveEntitiesFromBundle(bundle);
    let targetItem = null;
    if (rowNum > 0) {
      targetItem = outgoingItems.find(
        (it) => it.sheetRowNum === rowNum && it.name.toLowerCase() === contractor
      ) || null;
    }
    if (!targetItem) {
      targetItem = outgoingItems.find((it) => it.name.toLowerCase() === contractor) || null;
    }
    if (!targetItem) return false;

    const targetYm = monthLabel ? parseYmFromHeaderLabel_(monthLabel) : "";
    const monthsToInspect = targetYm
      ? targetItem.months.filter((m) => m.ym === targetYm)
      : targetItem.months;

    for (const mo of monthsToInspect) {
      if (Math.abs(mo.amountNum) < 0.001) continue;
      const blocks = extractNoteBlocksFromMonth_(mo);
      for (const blk of blocks) {
        if (
          blk.includes("PLACE-EXP") ||
          blk.includes("MANUAL-EXP") ||
          blk.includes("MANUAL-ENTRY") ||
          blk.includes("UNRECON-GAP") ||
          blk.includes("PLACE-GAP") ||
          blk.includes("MANUAL-GAP")
        ) {
          const st = (blk.match(/\{Status:\s*(.*?)\}/i)?.[1] || "").trim().toLowerCase();
          if (st !== "paid" && st !== "complete") return true;
        }
      }
    }
    return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// Uncapped P&L Quarantine Extractor (zero 50-row PLComp!B180:B229 ceiling)
// ---------------------------------------------------------------------------

function isQuarantineNameInvalid_(rawVal) {
  const val = String(rawVal ?? "").trim();
  if (!val) return true;
  const lower = val.toLowerCase();
  return (
    val.startsWith("#") ||
    lower.includes("#n/a") ||
    lower.includes("#ref!") ||
    lower.includes("#value!") ||
    lower.includes("#name?") ||
    lower.includes("#error!") ||
    lower === "extra ignore"
  );
}

/**
 * Extracts ALL quarantined P&L categories directly from `syncCfg.pl_comp_meta`
 * (without the legacy 50-row `180..229` ceiling or invoking `evaluateRelationalPLCompDirect`)
 * and `tki.accounting_category_mappings.quarantined`.
 */
export function extractUncappedQuarantinedPlCategories_(syncCfg = null, tki = null) {
  const out = [];
  const seen = new Set();
  const pushVal = (rawVal, rowNum) => {
    if (isQuarantineNameInvalid_(rawVal)) return;
    const trimmed = String(rawVal).trim();
    const norm = trimmed.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push({ name: trimmed, rowNum });
  };

  const plMeta = syncCfg?.pl_comp_meta || {};
  const seed = Array.isArray(plMeta.seedColsAtoE) ? plMeta.seedColsAtoE : [];
  for (let r0 = 179; r0 < seed.length; r0++) {
    pushVal(seed[r0]?.[1], r0 + 1);
  }
  if (Array.isArray(plMeta.extraCells)) {
    for (const cell of plMeta.extraCells) {
      if (!cell) continue;
      const r = Array.isArray(cell) ? cell[0] : cell.r;
      const c = Array.isArray(cell) ? cell[1] : cell.c;
      const v = Array.isArray(cell) ? cell[2] : cell.v;
      if (Number.isInteger(r) && r >= 179 && c === 1) {
        pushVal(v, r + 1);
      }
    }
  }
  const extraOverflowQ = plMeta?.quarantinedCategories;
  if (Array.isArray(extraOverflowQ)) {
    for (let i = 0; i < extraOverflowQ.length; i++) {
      pushVal(extraOverflowQ[i], 180 + seed.length + i);
    }
  }
  const extraQ = tki?.accounting_category_mappings?.quarantined;
  if (Array.isArray(extraQ)) {
    for (let i = 0; i < extraQ.length; i++) {
      pushVal(extraQ[i], 180 + seed.length + i);
    }
  }
  return out;
}

/**
 * Builds uncapped ordered `PLFromApp` column-A rows from `accounting_pl_lines`
 * (no 350-row cap, preserving `sheet_row_num == null` overflow lines).
 */
export function buildOrderedPlFromAppColA_(plLinesRows = []) {
  const filtered = (plLinesRows || []).filter(
    (row) => (row?.source_tab || "PLFromApp") === "PLFromApp"
  );
  const pinned = [];
  const unpinned = [];
  for (const row of filtered) {
    const r0 =
      row?.sheet_row_num !== null && row?.sheet_row_num !== undefined
        ? Number(row.sheet_row_num) - 1
        : NaN;
    const col0Val =
      Array.isArray(row?.raw_row) && row.raw_row.length > 0
        ? row.raw_row[0]
        : (row?.account_name || "");
    const val = col0Val === null || col0Val === undefined ? "" : col0Val;
    if (Number.isInteger(r0) && r0 >= 0) {
      pinned.push({ r0, val });
    } else {
      unpinned.push(val);
    }
  }
  const result = [];
  for (const p of pinned) {
    while (result.length <= p.r0) result.push([]);
    result[p.r0] = [p.val];
  }
  for (const val of unpinned) {
    result.push([val]);
  }
  return result;
}

export async function loadActiveAccountingInvRefsFallback_(sbCtx, formatRuleFn) {
  try {
    const supabase = getSupabaseAdmin();
    if (!supabase || !sbCtx?.clientId) return null;
    const cfg = await loadTenantConnectorConfig(sbCtx, { supabase, throwOnError: true });
    const f1Format = String(cfg?.inv_app_list_meta?.headerRows?.[0]?.[5] || "Full").trim();
    const refs = new Set();
    const addRef = (val) => {
      const s = String(val ?? "").replace(/^'/, "").trim().toLowerCase();
      if (!s) return;
      refs.add(s);
      const noHash = s.replace(/^#/, "");
      if (noHash) refs.add(noHash);
    };
    const PAGE_SIZE = 1000;
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from("accounting_invoices")
        .select("id, invoice_number, status")
        .eq("client_id", sbCtx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) return null;
      const rows = Array.isArray(data) ? data : [];
      for (const row of rows) {
        const st = String(row?.status || "").trim().toLowerCase();
        if (st === "deleted" || st === "voided") continue;
        addRef(row?.invoice_number);
        if (typeof formatRuleFn === "function") addRef(formatRuleFn(row?.invoice_number, f1Format));
      }
      if (rows.length < PAGE_SIZE) break;
    }
    return refs;
  } catch {
    return null;
  }
}

/**
 * Detects fixed-retainer billing schedule anomalies across 3 sub-checks:
 *   1. `schedule_overflow`: raw multi-month heuristic exceeds contract duration
 *      (suppressed when an over-billed `revenue_mismatch` already fires on the job).
 *   2. `duplicate_month_invoices`: 2+ distinct positive real invoices share the same
 *      calendar month on a monthly retainer (`expectedCadence === 1`).
 *   3. `full_month_date_shift`: `[Retainer Date Shift]` automation log entries from
 *      the last 30 days where an invoice's send date shifted by >= 25 days.
 */
export function checkRetainerScheduleAnomaliesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    const nowMs = today.getTime();
    today.setHours(0, 0, 0, 0);

    const cnAllocIndex = buildCreditNoteAllocationIndex_(sharedData);
    const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);
    const fxIndex = buildAccountingInvoiceCurrencyIndex_(sharedData);
    const baseCurrency = resolveProactiveBaseCurrency_(sharedData);
    const TOLERANCE = 1.00;
    const r2 = (n) => Math.round(n * 100) / 100;

    // Collect jobs that already trigger an over-billed revenue_mismatch so overflow doesn't double-alert
    const overBilledJobIds = new Set();
    const activeInvRefsOnJobs = new Map();

    for (const job of confirmedJobs) {
      for (const inv of job.allInvoices || []) {
        const ref = String(inv.invoiceRef || "").trim().toLowerCase();
        if (ref && !isPlaceholderInvoice(inv.invoiceRef, inv.status)) {
          const list = activeInvRefsOnJobs.get(ref) || [];
          list.push({ job, inv });
          activeInvRefsOnJobs.set(ref, list);
          const stripped = stripInvoiceRefPrefix_(ref);
          if (stripped && stripped !== ref) {
            const sList = activeInvRefsOnJobs.get(stripped) || [];
            sList.push({ job, inv });
            activeInvRefsOnJobs.set(stripped, sList);
          }
        }
      }

      if (!isFixedRetainerJob_(job)) continue;
      const feeBudget = r2(parseMoney_(job.revenueRaw));
      if (feeBudget <= 0 || !job.startRaw || !job.jobName) continue;
      const startDate = parseConfirmedDate_(job.startRaw);
      if (!startDate || startDate > today) continue;
      if (!Array.isArray(job.childBuckets) || job.childBuckets.length === 0) continue;

      const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
      const jobEndDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
      const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
      const periodsForJob = bundle?.retainerPeriodsByJobId instanceof Map
        ? (bundle.retainerPeriodsByJobId.get(job.id) || [])
        : [];
      const effectiveBuckets = resolveEffectiveFixedRetainerChildBuckets_(
        job.childBuckets,
        job.customerName,
        cnAllocIndex
      );
      const schedule = resolveFixedRetainerChildSchedule_({
        effectiveBuckets,
        feeBudget,
        startDate,
        endDate: jobEndDate,
        jobEndFinite,
        seriesInterval: resolveSeriesIntervalForJob_(bundle, job),
        retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
        customerName: job.customerName,
        lineItemsIndex,
        periodsForJob,
        jobExtraFields: job.rawJob?.extra_fields,
      });

      const stableKey = buildStableJobKey_(
        job.customerName,
        job.jobName,
        job.projectCode,
        job.startRaw,
        job.endRaw
      );

      let hasOverbilledRevMismatch = false;
      for (const entry of schedule.entries) {
        if (jobEndFinite && entry.periodStartDate > jobEndDate) continue;
        if (isFutureOrUnstartedDraftRetainerPeriod_(entry.periodStartDate, entry.cb.invoices, today)) continue;
        const cbBd = sumEntityInvBreakdown_(entry.cb.invoices);
        const isFxPeriod = hasForeignCurrencyRetainerInvoice_(entry.cb.invoices, job.customerName, fxIndex, baseCurrency);
        const periodTol = isFxPeriod
          ? Math.max(TOLERANCE, r2(entry.periodTarget.targetRevenue * FX_RETAINER_TOLERANCE_PCT))
          : TOLERANCE;
        if (cbBd.feeTotal - entry.periodTarget.targetRevenue > periodTol && cbBd.actualFeeTotal > 0.005) {
          hasOverbilledRevMismatch = true;
          if (job.id) overBilledJobIds.add(job.id);
          break;
        }
      }

      // Sub-check 1: schedule_overflow (fallback only when no revenue_mismatch fires)
      if (schedule.scheduleOverflow && !hasOverbilledRevMismatch) {
        const endYmStr = jobEndDate
          ? `${jobEndDate.getFullYear()}-${String(jobEndDate.getMonth() + 1).padStart(2, "0")}`
          : "";
        alerts.push({
          alertType: "retainer_schedule_anomaly",
          anomalyKind: "schedule_overflow",
          alertKey: `retainer_schedule_anomaly|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|schedule_overflow|${schedule.totalRawMult}vs${schedule.contractMonths}`,
          legacyAlertKey: `retainer_schedule_anomaly|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|schedule_overflow`,
          stableJobKey: `${stableKey}|sched:overflow`,
          ...(job.id ? { jobUuid: job.id } : {}),
          jobType: "Retainer",
          isRetainer: true,
          confirmedRow: job.baseRow,
          jobName: job.jobName,
          endClientName: job.customerName,
          projectCode: job.projectCode,
          periodYm: endYmStr,
          endDate: jobEndDate ? fmtDateShort_(jobEndDate) : "",
          contractMonths: schedule.contractMonths,
          inferredMonths: schedule.totalRawMult,
          overflowMonths: schedule.overflowMonths,
          heading: "Retainer billing schedule overflows contract duration",
          detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: inferred billing periods span ${schedule.totalRawMult} months across a ${schedule.contractMonths}-month contract (${schedule.overflowMonths} month${schedule.overflowMonths === 1 ? "" : "s"} past contract end). Review billing amounts for multi-month or combined invoices.`,
          metadata: {
            anomalyKind: "schedule_overflow",
            jobClient: job.customerName,
            endClientName: job.customerName,
            jobName: job.jobName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            ...(job.id ? { jobUuid: job.id } : {}),
            periodYm: endYmStr,
            contractMonths: schedule.contractMonths,
            inferredMonths: schedule.totalRawMult,
            overflowMonths: schedule.overflowMonths,
            jobType: "Retainer",
            isRetainer: true,
          },
        });
      }

      // Sub-check 2: duplicate_month_invoices (monthly retainers only, not ended > 180d ago)
      if (schedule.expectedCadence === 1) {
        if (jobEndFinite && nowMs - jobEndDate.getTime() > DUP_MONTH_ENDED_CUTOFF_MS) {
          continue;
        }
        const byMonth = new Map();
        for (const inv of job.allInvoices || []) {
          const ref = String(inv.invoiceRef || "").trim();
          if (!ref || isPlaceholderInvoice(ref, inv.status) || isDraftInvoice(inv.status)) continue;
          if (!(Number(inv.amountNum) > 0.005)) continue;
          const sentDt = inv.sendDateRaw ? parseConfirmedDate_(inv.sendDateRaw) : null;
          if (!sentDt || isNaN(sentDt.getTime())) continue;
          const ym = `${sentDt.getFullYear()}-${String(sentDt.getMonth() + 1).padStart(2, "0")}`;
          if (!byMonth.has(ym)) byMonth.set(ym, new Map());
          const refKey = ref.toLowerCase();
          if (!byMonth.get(ym).has(refKey)) {
            byMonth.get(ym).set(refKey, {
              ref,
              amount: r2(Number(inv.amountNum)),
              sendDate: fmtDateShort_(sentDt),
              sentTime: sentDt.getTime(),
              rowOffset: Number(inv.rowOffset || 0),
            });
          }
        }
        for (const [ym, invMap] of byMonth.entries()) {
          if (invMap.size < 2) continue;
          const items = Array.from(invMap.values());
          let hasCloseOrSameRowPair = false;
          for (let i = 0; i < items.length && !hasCloseOrSameRowPair; i++) {
            for (let j = i + 1; j < items.length; j++) {
              const a = items[i];
              const b = items[j];
              const dayGap = Math.abs(Math.round((a.sentTime - b.sentTime) / 86400000));
              if (a.rowOffset === b.rowOffset || dayGap < 21) {
                hasCloseOrSameRowPair = true;
                break;
              }
            }
          }
          if (!hasCloseOrSameRowPair) continue;
          const totalMonthAmt = r2(items.reduce((s, it) => s + it.amount, 0));
          const listStr = items.map((it) => `${it.ref} (£${it.amount.toFixed(2)})`).join(", ");
          const ymLabel = formatYmLabel_(ym);
          alerts.push({
            alertType: "retainer_schedule_anomaly",
            anomalyKind: "duplicate_month_invoices",
            alertKey: `retainer_schedule_anomaly|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|dup_month:${ym}|refs:${items.map((i) => i.ref.toLowerCase()).sort().join(",")}`,
            legacyAlertKey: `retainer_schedule_anomaly|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|dup_month:${ym}`,
            stableJobKey: `${stableKey}|dup_month:${ym}`,
            ...(job.id ? { jobUuid: job.id } : {}),
            jobType: "Retainer",
            isRetainer: true,
            confirmedRow: job.baseRow,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            periodYm: ym,
            periodLabel: ymLabel,
            duplicateInvoiceRefs: items.map((i) => i.ref),
            totalInvoiced: totalMonthAmt.toFixed(2),
            heading: "Multiple invoices in the same month on monthly retainer",
            detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} (${ymLabel}): ${items.length} separate invoices dated in the same month (${listStr}, total £${totalMonthAmt.toFixed(2)}). Check whether an extra ad-hoc invoice should be moved to a separate project.`,
            metadata: {
              anomalyKind: "duplicate_month_invoices",
              jobClient: job.customerName,
              endClientName: job.customerName,
              jobName: job.jobName,
              projectCode: job.projectCode,
              confirmedRow: job.baseRow,
              ...(job.id ? { jobUuid: job.id } : {}),
              periodYm: ym,
              periodLabel: ymLabel,
              duplicateInvoiceRefs: items.map((i) => i.ref),
              totalInvoiced: totalMonthAmt.toFixed(2),
              jobType: "Retainer",
              isRetainer: true,
            },
          });
        }
      }
    }

    // Sub-check 3: full_month_date_shift from recent [Retainer Date Shift] automation log entries (last 30d)
    const logEntries = getLogEntriesFromBundle_(sharedData);
    const seenShiftKeys = new Set();
    for (const entry of logEntries) {
      const text = `${entry.summary || ""} ${entry.details || ""}`;
      if (!text.includes("[Retainer Date Shift]")) continue;
      const ageMs = parseLogEntryAgeMs_(entry, nowMs);
      if (ageMs !== null && ageMs > BRIDGE_GUARD_MAX_AGE_MS) continue;
      const m = text.match(/\[Retainer Date Shift\]\s*Invoice\s+(\S+)\s+on\s+([^|(]+?)(?:\s*\|\s*([^(]+?))?(?:\s+\[([^\]]+)\])?\s*\(RowOffset\s+(\d+)\):\s*send date shifted by\s+(-?\d+)\s+days\s*\(([^)]+?)\s*->\s*([^)]+?)\)/i);
      if (!m) continue;
      const invRef = String(m[1] || "").trim();
      const endClientName = String(m[2] || "").trim();
      const jobName = String(m[3] || "").trim();
      const projectCode = String(m[4] || "").trim();
      const rowOffset = parseInt(m[5], 10);
      const shiftDays = parseInt(m[6], 10);
      const oldSent = String(m[7] || "").trim();
      const nextSent = String(m[8] || "").trim();
      const refNorm = invRef.toLowerCase();
      const strippedRef = stripInvoiceRefPrefix_(refNorm);
      const liveMatches = activeInvRefsOnJobs.get(refNorm) || activeInvRefsOnJobs.get(strippedRef) || [];
      if (liveMatches.length === 0) continue; // Auto-resolve if invoice no longer exists on active jobs
      const dedupeKey = `${refNorm}|${nextSent}`;
      if (seenShiftKeys.has(dedupeKey)) continue;
      seenShiftKeys.add(dedupeKey);
      const liveJob = liveMatches[0].job;
      alerts.push({
        alertType: "retainer_schedule_anomaly",
        anomalyKind: "full_month_date_shift",
        alertKey: `retainer_schedule_anomaly|${clientName}|${endClientName}|${jobName}${projectCode ? `|${projectCode}` : ""}|shift:${invRef}|${nextSent}`,
        legacyAlertKey: `retainer_schedule_anomaly|${clientName}|${endClientName}|${jobName}${projectCode ? `|${projectCode}` : ""}|shift:${invRef}`,
        ...(liveJob?.id ? { jobUuid: liveJob.id } : {}),
        jobType: "Retainer",
        isRetainer: true,
        confirmedRow: liveJob?.baseRow || null,
        jobName: liveJob?.jobName || jobName,
        endClientName: liveJob?.customerName || endClientName,
        projectCode: liveJob?.projectCode || projectCode,
        invoiceRef: invRef,
        rowOffset,
        shiftDays,
        timestamp: String(entry.timestampFormatted || ""),
        heading: "Retainer invoice send date shifted by a full month",
        detail: `${liveJob?.customerName || endClientName} | ${liveJob?.jobName || jobName}${projectCode ? ` [${projectCode}]` : ""}: invoice ${invRef} send date shifted by ${shiftDays} days (${oldSent} to ${nextSent}) to match accounting. Confirm this invoice belongs to the right billing period.`,
        metadata: {
          anomalyKind: "full_month_date_shift",
          jobClient: liveJob?.customerName || endClientName,
          endClientName: liveJob?.customerName || endClientName,
          jobName: liveJob?.jobName || jobName,
          projectCode: liveJob?.projectCode || projectCode,
          confirmedRow: liveJob?.baseRow || null,
          ...(liveJob?.id ? { jobUuid: liveJob.id } : {}),
          invoiceRef: invRef,
          rowOffset,
          shiftDays,
          oldSendDate: oldSent,
          newSendDate: nextSent,
          jobType: "Retainer",
          isRetainer: true,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

/**
 * Admin-only check surfacing recent `[Sheet Bridge Retainer Guard]` log entries
 * from inbound Google Sheet edits to retainer child invoice rows. Automatically
 * clears once the live invoice is removed, un-mixed, or no longer over-billed.
 */
export function checkSheetBridgeRetainerEditsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const nowMs = (sharedData?.now instanceof Date ? sharedData.now : new Date()).getTime();
    const cnAllocIndex = buildCreditNoteAllocationIndex_(sharedData);
    const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);
    const entries = getLogEntriesFromBundle_(sharedData);
    const seenKeys = new Set();

    for (const entry of entries) {
      const text = `${entry.summary || ""} ${entry.details || ""}`;
      if (!text.includes("[Sheet Bridge Retainer Guard]")) continue;
      const ageMs = parseLogEntryAgeMs_(entry, nowMs);
      if (ageMs !== null && ageMs > BRIDGE_GUARD_MAX_AGE_MS) continue;

      const m = text.match(/\[Sheet Bridge Retainer Guard\]\s*job=([^|]+)\|inv=([^|]+)\|off=(\d+)\|kind=([^|]+)\|client=([^|]+)\|name=([^|]+)(?:\|code=([^|]*))?(?:\|msg=(.+))?/i);
      if (!m) continue;
      const jobId = String(m[1] || "").trim();
      const invRef = String(m[2] || "").trim();
      const rowOffset = parseInt(m[3], 10);
      const editKind = String(m[4] || "").trim();
      const endClientName = String(m[5] || "").trim();
      const jobName = String(m[6] || "").trim();
      const projectCode = String(m[7] || "").trim();
      const msg = String(m[8] || "").trim();

      const dedupeKey = `${jobId}|${invRef.toLowerCase()}|${rowOffset}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const job = confirmedJobs.find((j) => j.id === jobId) || null;
      if (!job) continue;

      // Verify live condition still exists so alert auto-resolves once fixed
      const liveBucket = (job.childBuckets || []).find((b) => b.rowOffset === rowOffset) || null;
      const liveInv = liveBucket
        ? (liveBucket.invoices || []).find((i) => String(i.invoiceRef || "").trim().toLowerCase() === invRef.toLowerCase())
        : null;
      if (!liveInv) continue;

      const feeBudget = Math.round(parseMoney_(job.revenueRaw) * 100) / 100;
      const effectiveBuckets = resolveEffectiveFixedRetainerChildBuckets_(
        job.childBuckets,
        job.customerName,
        cnAllocIndex
      );
      const startDate = job.startRaw ? parseConfirmedDate_(job.startRaw) : null;
      const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
      const jobEndDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
      const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
      const periodsForJob = bundle?.retainerPeriodsByJobId instanceof Map
        ? (bundle.retainerPeriodsByJobId.get(job.id) || [])
        : [];
      const schedule = resolveFixedRetainerChildSchedule_({
        effectiveBuckets,
        feeBudget,
        startDate,
        endDate: jobEndDate,
        jobEndFinite,
        seriesInterval: resolveSeriesIntervalForJob_(bundle, job),
        retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
        customerName: job.customerName,
        lineItemsIndex,
        periodsForJob,
        jobExtraFields: job.rawJob?.extra_fields,
      });
      const schedEntry = schedule.entries.find((e) => e.cb.rowOffset === rowOffset) || null;
      const rawItems = lookupAccountingInvoiceLineItems_(liveInv, job.customerName, lineItemsIndex);
      const mixedAnalysis = rawItems ? analyzeRetainerInvoiceMixedLines_(rawItems, feeBudget) : null;
      const cbBd = liveBucket ? sumEntityInvBreakdown_(liveBucket.invoices) : { feeTotal: Number(liveInv.amountNum) || 0 };
      const stillOverbilled = feeBudget > 0 && cbBd.feeTotal > (schedEntry?.periodTarget?.targetRevenue ?? feeBudget) + 1.0;
      const stillMixed = Boolean(mixedAnalysis?.isMixedRetainerInvoice);
      const stillOverflow = Boolean(schedule.scheduleOverflow);
      if (!stillOverbilled && !stillMixed && !stillOverflow) continue;

      const commInfo = getRetainerCommissionSummary_(bundle, job);
      alerts.push({
        alertType: "sheet_bridge_retainer_edit",
        alertKey: `sheet_bridge_retainer_edit|${clientName}|${job.id}|${invRef}|off:${rowOffset}`,
        legacyAlertKey: `sheet_bridge_retainer_edit|${clientName}|${job.id}|${invRef}|off:${rowOffset}`,
        ...(job.id ? { jobUuid: job.id } : {}),
        jobType: "Retainer",
        isRetainer: true,
        isFixedRetainerPeriod: true,
        confirmedRow: liveBucket?.sheetRow || job.baseRow,
        rowOffset,
        jobName: job.jobName || jobName,
        endClientName: job.customerName || endClientName,
        projectCode: job.projectCode || projectCode,
        invoiceRef: invRef,
        primaryInvoiceRef: invRef,
        primaryJobInvoiceId: liveInv.id || "",
        primaryInvoiceSendDate: liveInv.sendDateRaw ? toSheetDateFormat(liveInv.sendDateRaw) : "",
        primaryInvoiceDaysToPay: liveInv.daysToPayRaw !== "" && liveInv.daysToPayRaw !== null && liveInv.daysToPayRaw !== undefined ? String(liveInv.daysToPayRaw) : "",
        primaryInvoiceStatus: liveInv.status || "",
        periodYm: schedEntry?.periodYm || "",
        periodLabel: schedEntry?.periodLabel || "",
        revenue: feeBudget.toFixed(2),
        feeRevenue: feeBudget.toFixed(2),
        totalInvoiced: cbBd.feeTotal.toFixed(2),
        feeInvoiced: cbBd.feeTotal.toFixed(2),
        diff: Math.max(0, Math.round((cbBd.feeTotal - feeBudget) * 100) / 100).toFixed(2),
        ...(stillMixed ? { mixedRetainerSplit: mixedAnalysis } : {}),
        hasRetainerCommission: commInfo.hasRetainerCommission,
        retainerCommissionSummary: commInfo.retainerCommissionSummary,
        editKind,
        timestamp: String(entry.timestampFormatted || ""),
        heading: "Direct sheet edit on retainer invoice",
        detail: msg || `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: invoice ${invRef} was edited directly in the Google Sheet on a retainer billing row (${editKind}).`,
        metadata: {
          jobClient: job.customerName || endClientName,
          endClientName: job.customerName || endClientName,
          jobName: job.jobName || jobName,
          projectCode: job.projectCode || projectCode,
          confirmedRow: liveBucket?.sheetRow || job.baseRow,
          rowOffset,
          ...(job.id ? { jobUuid: job.id } : {}),
          invoiceRef: invRef,
          primaryInvoiceRef: invRef,
          primaryJobInvoiceId: liveInv.id || "",
          primaryInvoiceSendDate: liveInv.sendDateRaw ? toSheetDateFormat(liveInv.sendDateRaw) : "",
          primaryInvoiceDaysToPay: liveInv.daysToPayRaw !== "" && liveInv.daysToPayRaw !== null && liveInv.daysToPayRaw !== undefined ? String(liveInv.daysToPayRaw) : "",
          primaryInvoiceStatus: liveInv.status || "",
          periodYm: schedEntry?.periodYm || "",
          periodLabel: schedEntry?.periodLabel || "",
          revenue: feeBudget.toFixed(2),
          feeRevenue: feeBudget.toFixed(2),
          totalInvoiced: cbBd.feeTotal.toFixed(2),
          feeInvoiced: cbBd.feeTotal.toFixed(2),
          ...(stillMixed ? { mixedRetainerSplit: mixedAnalysis } : {}),
          hasRetainerCommission: commInfo.hasRetainerCommission,
          retainerCommissionSummary: commInfo.retainerCommissionSummary,
          editKind,
          jobType: "Retainer",
          isRetainer: true,
          isFixedRetainerPeriod: true,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

/**
 * Detects duplicate Confirmed parent job entries (`>= 2` copies sharing the same
 * customer, job name, type, project code, start/end dates, and revenue) where
 * revenue is likely being double-counted.
 *
 * Zero-false-positive rule:
 *   - Skips any group where EVERY copy has >= 1 real accounting invoice ref
 *     (non-placeholder, non-draft, non-"9999") AND those invoice refs are
 *     pairwise disjoint across copies (e.g. separate monthly Airwallex charges).
 */
export function checkDuplicateConfirmedJobsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    if (!bundle) return alerts;
    const confirmedJobs = Array.isArray(bundle.jobsByTab?.Confirmed) ? bundle.jobsByTab.Confirmed : [];
    const invoicesByJobId = bundle.invoicesByJobId instanceof Map ? bundle.invoicesByJobId : new Map();

    const groups = new Map();
    for (const job of confirmedJobs) {
      if (!job || !job.id) continue;
      const cust = String(job.customer_name || "").trim();
      const jName = String(job.job_name || "").trim();
      if (!cust && !jName) continue;
      const rev = Math.round((parseMoney_(job.revenue) || 0) * 100) / 100;
      if (rev <= 0.01) continue;
      const jt = String(job.job_type || "").trim();
      const code = String(job.project_code || "").trim();
      const startDate = parseSheetDate(job.start_date);
      const endDate = parseSheetDate(job.end_date);
      const startKey = startDate ? toSheetDateFormat(startDate) : String(job.start_date || "").trim().toLowerCase();
      const endKey = endDate ? toSheetDateFormat(endDate) : String(job.end_date || "").trim().toLowerCase();
      const sig = [
        cust.toLowerCase(),
        jName.toLowerCase(),
        jt.toLowerCase(),
        code.toLowerCase(),
        startKey.toLowerCase(),
        endKey.toLowerCase(),
        rev.toFixed(2),
      ].join("|");
      if (!groups.has(sig)) groups.set(sig, []);
      groups.get(sig).push({
        job,
        cust,
        jName,
        jt,
        code,
        rev,
        dc: Math.round((parseMoney_(job.direct_costs) || 0) * 100) / 100,
        startDate,
        endDate,
        startDisplay: startDate ? toSheetDateFormat(startDate) : String(job.start_date || "").trim(),
        endDisplay: endDate ? toSheetDateFormat(endDate) : String(job.end_date || "").trim(),
      });
    }

    for (const [sig, items] of groups.entries()) {
      if (items.length < 2) continue;

      const realRefsByJob = items.map(({ job }) => {
        const invs = invoicesByJobId.get(job.id) || [];
        const refs = new Set();
        for (const inv of invs) {
          const ref = String(inv?.invoice_ref || "").trim();
          const st = String(inv?.status || "").trim();
          if (!ref || ref === "0" || ref === "9999") continue;
          if (isPlaceholderInvoice(ref, st) || isDraftInvoice(ref, st)) continue;
          refs.add(ref.toUpperCase());
        }
        return refs;
      });

      // If every copy has at least one real accounting invoice ref and all refs are pairwise disjoint, skip
      const allHaveReal = realRefsByJob.every((s) => s.size > 0);
      if (allHaveReal) {
        const seen = new Set();
        let hasOverlap = false;
        for (const s of realRefsByJob) {
          for (const ref of s) {
            if (seen.has(ref)) {
              hasOverlap = true;
              break;
            }
            seen.add(ref);
          }
          if (hasOverlap) break;
        }
        if (!hasOverlap) continue;
      }

      const first = items[0];
      const sortedItems = [...items].sort((a, b) => (Number(a.job.sheet_row_num) || 0) - (Number(b.job.sheet_row_num) || 0));
      const dupCount = sortedItems.length;
      const duplicatedRev = Math.round(first.rev * (dupCount - 1) * 100) / 100;
      const duplicatedDc = Math.round(first.dc * (dupCount - 1) * 100) / 100;
      const periodStr = first.startDisplay && first.endDisplay
        ? `${first.startDisplay} to ${first.endDisplay}`
        : (first.startDisplay || first.endDisplay || "");
      const hasSharedRef = allHaveReal;
      const reasonText = hasSharedRef
        ? "multiple entries reference the same invoice"
        : "at least one entry has only placeholder, draft, or missing invoice references";
      const rowNums = sortedItems.map((x) => Number(x.job.sheet_row_num) || 0).filter((n) => n >= 2);
      const isRet = first.jt.toLowerCase().includes("retainer");
      const jobIds = sortedItems.map((x) => x.job.id).sort();

      alerts.push({
        alertType: "duplicate_confirmed_job",
        alertKey: `duplicate_confirmed_job|${clientName}|${sig}|n:${dupCount}|ids:${jobIds.join(",")}`,
        legacyAlertKey: `duplicate_confirmed_job|${clientName}|${sig}`,
        heading: "Duplicate confirmed job entry is double-counting revenue",
        detail: `${first.cust} | ${first.jName}${first.code ? ` [${first.code}]` : ""} appears ${dupCount} times (${periodStr || "same dates"}, £${first.rev.toFixed(2)} ${isRet ? "per month" : "total"}) and ${reasonText}.`,
        jobName: first.jName,
        endClientName: first.cust,
        projectCode: first.code,
        confirmedRow: rowNums[0] || null,
        jobUuid: sortedItems[0].job.id,
        isRetainer: isRet,
        duplicateSignature: sig,
        duplicateCount: dupCount,
        revenue: first.rev.toFixed(2),
        directCosts: first.dc.toFixed(2),
        duplicatedRevenue: duplicatedRev.toFixed(2),
        duplicatedDirectCosts: duplicatedDc.toFixed(2),
        metadata: {
          jobName: first.jName,
          endClientName: first.cust,
          projectCode: first.code,
          confirmedRow: rowNums[0] || null,
          duplicateRows: rowNums,
          duplicateJobUuids: jobIds,
          duplicateSignature: sig,
          duplicateCount: dupCount,
          periodLabel: periodStr,
          jobType: isRet ? "Retainer" : "Project",
          isRetainer: isRet,
          revenue: first.rev.toFixed(2),
          directCosts: first.dc.toFixed(2),
          duplicatedRevenue: duplicatedRev.toFixed(2),
          duplicatedDirectCosts: duplicatedDc.toFixed(2),
          clientName,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}
