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

import { isPlaceholderInvoice, isDraftInvoice, classifyRevenueMismatchInvoiceSlot, toSheetDateFormat, parseVariableRetainerTag, computeInclusiveRetainerMonths, isNoEndDateSentinel, resolveFixedRetainerPeriodTargetDirectCosts, resolveFixedRetainerPeriodTargetRevenue, resolveFixedRetainerPeriodRevenueOverride, DEFAULT_POST_MONTH_END_ALERT_DAYS, parsePostMonthEndAlertDays, buildAllocatedInvoiceRefVariants, parseAutoLogTimestampMs } from "../utils/helpers.js";
import { extractCreditNoteMetaFromInvoiceRow } from "./phase12SchemaStatus.js";
import { extractJobInvoiceOriginalSendDate } from "./invoiceTimingSchemaStatus.js";
import { extractJobExpenseOriginalReceivedDate } from "./apTimingAndAllocationsSchemaStatus.js";
import { colIndexToLetter } from "./sheetUtils.js";
import { buildPhase8PlacedJobsList_ } from "./relationalJobsService.js";
import { parseSalaryCellNum_ } from "./salariesService.js";
import { serialToDate } from "./utils/sheetValueUtils.js";
import { computeFixedRetainerPeriodRecognitionSnapshot_ } from "../utils/proactiveFinancialImpact.js";
import { readRetainerPeriodLifecycle } from "../utils/retainerLifecycleEngine.js";
import { classifyPossibleRetainerInvoiceMatch, buildPossibleRetainerMatchDetailText } from "../utils/retainerPossibleMatchHelpers.js";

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

import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";

import { computeFyCalendar } from "./tenantKeyInfoService.js";

import { getEomPayrollRunTargetMonthsForClient_ } from "./eomTools.js";
import { detectPLSectionForAccount } from "./plQuarantineService.js";

import { parseSheetDate } from "../utils/helpers.js";
import { classifyRetroactiveOutgoingsYeJournalLink } from "../utils/yeJournalHelpers.js";
import { pickTypedOverRawValue } from "./utils/sheetPrimitives.js";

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
  if (/\bsage\b/i.test(s)) return "Sage";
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
  const hasRawKey = Object.prototype.hasOwnProperty.call(rawScalars, k);
  const rawVal = hasRawKey ? rawScalars[k] : undefined;
  const hasNonEmptyRaw = hasRawKey && rawVal !== "" && rawVal !== null && rawVal !== undefined;
  /** @type {any} */ let val = "";
  if (Object.prototype.hasOwnProperty.call(scalarFallback, colIdx)) {
    const typedVal = scalarFallback[colIdx];
    const typedNum = typedVal !== "" && typedVal !== null && typedVal !== undefined ? Number(typedVal) : NaN;
    if (NUMERIC_JOB_SCALAR_COLS.has(colIdx) && typeof rawVal === "number" && Number.isFinite(rawVal) && Number.isFinite(typedNum) && Math.abs(Math.round(rawVal * 100) / 100 - Math.round(typedNum * 100) / 100) < 1e-6) {
      val = rawVal;
    } else {
      val = pickTypedOverRawValue({ typedVal, rawVal, hasRaw: hasNonEmptyRaw, isDateCol: colIdx === 3 || colIdx === 37 || colIdx === 38, suppressZeroWithoutRaw: colIdx === 17 || colIdx === 32 || colIdx === 33 });
    }
  } else if (hasRawKey) {
    val = rawVal ?? "";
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

function pickEntityCell_(typedVal, rawVal, isNumeric = false) {
  const hasTyped = typedVal !== undefined && typedVal !== null && String(typedVal).trim() !== "";
  if (!hasTyped) return rawVal ?? "";
  if (isNumeric && rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "") {
    const tNum = parseMoney_(typedVal);
    const rNum = parseMoney_(rawVal);
    if (Number.isFinite(tNum) && Number.isFinite(rNum) && Math.abs(Math.round(rNum * 100) - Math.round(tNum * 100)) < 1e-4) {
      return rawVal;
    }
  }
  return typedVal;
}

function normalizeInvoiceEntity_(inv, rowOffset, slotIndex, baseRow) {
  const rawCells = Array.isArray(inv?.raw_cells) ? inv.raw_cells : [];
  const amountRaw = pickEntityCell_(inv?.amount, rawCells[0], true);
  const refRaw = pickEntityCell_(inv?.invoice_ref, rawCells[1]);
  const sendDateRaw = pickEntityCell_(inv?.send_date, rawCells[2]);
  const daysToPayRaw = pickEntityCell_(inv?.days_to_pay, rawCells[3], true);
  const statusRaw = pickEntityCell_(inv?.status, rawCells[4]);
  const rechargedRaw = pickEntityCell_(inv?.of_which_recharged, rawCells[5], true);
  const costMonthRaw = pickEntityCell_(inv?.cost_month, rawCells[6]);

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
    originalSendDate: extractJobInvoiceOriginalSendDate(inv),
    daysToPayRaw,
    status: String(statusRaw ?? "").trim(),
    rechargedRaw,
    rechargedNum: parseMoney_(rechargedRaw),
    costMonth: String(costMonthRaw ?? "").trim(),
    hasSlotData: hasValStr_(amountRaw) || hasValStr_(refRaw) || hasValStr_(statusRaw),
    fieldNotes: inv?.field_notes && typeof inv.field_notes === "object" ? inv.field_notes : null,
  };
}

function normalizeExpenseEntity_(exp, rowOffset, slotIndex, baseRow) {
  const rawCells = Array.isArray(exp?.raw_cells) ? exp.raw_cells : [];
  const descRaw = pickEntityCell_(exp?.description, rawCells[0]);
  const amountRaw = pickEntityCell_(exp?.amount, rawCells[1], true);
  const vatRaw = pickEntityCell_(exp?.vat_applicable, rawCells[2]);
  const recDateRaw = pickEntityCell_(exp?.received_date, rawCells[3]);
  const daysToPayRaw = pickEntityCell_(exp?.days_to_pay, rawCells[4], true);
  const statusRaw = pickEntityCell_(exp?.status, rawCells[5]);
  const appIdRaw = pickEntityCell_(exp?.external_app_id, rawCells[6]);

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
    originalReceivedDate: extractJobExpenseOriginalReceivedDate(exp) || null,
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

function addDescToIndexMap_(map, key, desc) {
  if (!key || !desc) return;
  const list = map.get(key) || [];
  if (!list.includes(desc)) list.push(desc);
  map.set(key, list);
}

function summarizeAccountingInvoiceDescription_(rawDesc, rawItems) {
  const direct = String(rawDesc ?? "").replace(/\s+/g, " ").trim();
  let combined = direct;
  if (!combined && Array.isArray(rawItems) && rawItems.length > 0) {
    const seen = new Set();
    const parts = [];
    for (const it of rawItems) {
      if (!it || typeof it !== "object") continue;
      const d = String(it.d ?? it.description ?? "").replace(/\s+/g, " ").trim();
      if (!d) continue;
      const dk = d.toLowerCase();
      if (seen.has(dk)) continue;
      seen.add(dk);
      parts.push(d);
    }
    combined = parts.join("; ");
  }
  if (!combined) return "";
  return combined.length > 180 ? `${combined.slice(0, 179).trim()}…` : combined;
}

/**
 * Builds a lookup index for `accounting_invoices.line_items` (compact `{ a, d, r, ac, an }`
 * or verbose `{ amountGbp, description, isRecharged, accountCode, accountName }`)
 * as well as accounting invoice descriptions.
 */
export function buildAccountingInvoiceLineItemsIndex_(sharedData) {
  const byId = new Map();
  const byContactExactRef = new Map();
  const byContactStrippedRef = new Map();
  const byExactRef = new Map();
  const byStrippedRef = new Map();
  const descById = new Map();
  const descByContactExactRef = new Map();
  const descByContactStrippedRef = new Map();
  const descByExactRef = new Map();
  const descByStrippedRef = new Map();

  const relInvoices = Array.isArray(sharedData?.relationalBundle?.accountingInvoices)
    ? sharedData.relationalBundle.accountingInvoices
    : Array.isArray(sharedData?.accountingInvoices)
      ? sharedData.accountingInvoices
      : [];

  for (const row of relInvoices) {
    if (!row || typeof row !== "object") continue;
    const rawItemsRaw = row.line_items ?? row.lineItems;
    let rawItems = Array.isArray(rawItemsRaw) ? rawItemsRaw : null;
    if (!rawItems && typeof rawItemsRaw === "string" && rawItemsRaw.trim()) {
      try {
        const parsedItems = JSON.parse(rawItemsRaw);
        if (Array.isArray(parsedItems)) rawItems = parsedItems;
      } catch {
        rawItems = null;
      }
    }
    const hasItems = Boolean(rawItems && rawItems.length > 0);
    const rowDesc = summarizeAccountingInvoiceDescription_(row.description, rawItems);
    if (!hasItems && !rowDesc) continue;

    if (row.id) {
      if (hasItems) byId.set(String(row.id), rawItems);
      if (rowDesc) descById.set(String(row.id), rowDesc);
    }
    const exactRef = String(row.invoice_number ?? row.invoiceNumber ?? "").trim().toLowerCase();
    if (!exactRef) continue;
    const strippedRef = stripInvoiceRefPrefix_(exactRef);
    const contactNorm = String(row.contact_name ?? row.contactName ?? "").trim().toLowerCase();
    if (contactNorm) {
      if (hasItems) addLineItemsToIndexMap_(byContactExactRef, `${contactNorm}::${exactRef}`, rawItems);
      if (rowDesc) addDescToIndexMap_(descByContactExactRef, `${contactNorm}::${exactRef}`, rowDesc);
      if (strippedRef.length >= 2) {
        if (hasItems) addLineItemsToIndexMap_(byContactStrippedRef, `${contactNorm}::${strippedRef}`, rawItems);
        if (rowDesc) addDescToIndexMap_(descByContactStrippedRef, `${contactNorm}::${strippedRef}`, rowDesc);
      }
    }
    if (hasItems) addLineItemsToIndexMap_(byExactRef, exactRef, rawItems);
    if (rowDesc) addDescToIndexMap_(descByExactRef, exactRef, rowDesc);
    if (strippedRef.length >= 2) {
      if (hasItems) addLineItemsToIndexMap_(byStrippedRef, strippedRef, rawItems);
      if (rowDesc) addDescToIndexMap_(descByStrippedRef, strippedRef, rowDesc);
    }
  }

  return {
    byId,
    byContactExactRef,
    byContactStrippedRef,
    byExactRef,
    byStrippedRef,
    descById,
    descByContactExactRef,
    descByContactStrippedRef,
    descByExactRef,
    descByStrippedRef,
  };
}

export function lookupAccountingInvoiceDescription_(inv, customerName, lineItemsIndex) {
  if (!inv) return "";
  const direct = summarizeAccountingInvoiceDescription_(inv.description, null);
  if (direct) return direct;
  if (lineItemsIndex) {
    if (inv.accountingInvoiceId && lineItemsIndex.descById?.has(String(inv.accountingInvoiceId))) {
      return lineItemsIndex.descById.get(String(inv.accountingInvoiceId)) || "";
    }
    const exactRef = String(inv.invoiceRef || "").trim().toLowerCase();
    if (exactRef) {
      const strippedRef = stripInvoiceRefPrefix_(exactRef);
      const contactNorm = String(customerName || "").trim().toLowerCase();
      if (contactNorm) {
        const exactHits = lineItemsIndex.descByContactExactRef?.get(`${contactNorm}::${exactRef}`);
        if (exactHits && exactHits.length === 1) return exactHits[0];
        if (strippedRef.length >= 2) {
          const strippedHits = lineItemsIndex.descByContactStrippedRef?.get(`${contactNorm}::${strippedRef}`);
          if (strippedHits && strippedHits.length === 1) return strippedHits[0];
        }
      }
      const globalExact = lineItemsIndex.descByExactRef?.get(exactRef);
      if (globalExact && globalExact.length === 1) return globalExact[0];
      if (strippedRef.length >= 2) {
        const globalStripped = lineItemsIndex.descByStrippedRef?.get(strippedRef);
        if (globalStripped && globalStripped.length === 1) return globalStripped[0];
      }
    }
  }
  const fallbackItems = lookupAccountingInvoiceLineItems_(inv, customerName, lineItemsIndex);
  if (fallbackItems) {
    return summarizeAccountingInvoiceDescription_("", fallbackItems);
  }
  return "";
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

const MULTI_MONTH_PHRASE_RE = /\b(quarterly|bi-?monthly|q[1-4]|(?:2|3|4|6|12|two|three|four|six)\s*months?)\b/i;
const MONTH_TOKEN_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi;

/**
 * ReDoS-safe check for invoice descriptions that explicitly cover multiple months
 * (e.g. "October, November and December", "January and February 2026", "Quarterly").
 * Lowercase "may" is skipped so modal verbs ("may vary") do not trigger false matches.
 */
export function hasExplicitMultiMonthDescription_(rawText) {
  const s = String(rawText || "").slice(0, 500).trim();
  if (!s) return false;
  if (MULTI_MONTH_PHRASE_RE.test(s)) return true;
  const seen = new Set();
  MONTH_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = MONTH_TOKEN_RE.exec(s)) !== null) {
    const token = match[0];
    if (token === "may") continue;
    seen.add(token.toLowerCase().slice(0, 3));
    if (seen.size >= 2) return true;
  }
  return false;
}

function hasMatchingForwardSendGap_(activeDrafts, idx, rawMult) {
  if (!Number.isInteger(rawMult) || rawMult < 2) return false;
  const curDt = parseConfirmedDate_(activeDrafts[idx]?.primaryInv?.sendDateRaw);
  const nextDt = parseConfirmedDate_(activeDrafts[idx + 1]?.primaryInv?.sendDateRaw);
  if (!curDt || !nextDt || Number.isNaN(curDt.getTime()) || Number.isNaN(nextDt.getTime())) {
    return false;
  }
  const monthGap = (nextDt.getFullYear() - curDt.getFullYear()) * 12 + (nextDt.getMonth() - curDt.getMonth());
  const daysGap = Math.round((nextDt.getTime() - curDt.getTime()) / 86400000);
  return monthGap >= rawMult && daysGap >= rawMult * 24;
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

  const hasNonEmptyBucketInv_ = (invs = []) =>
    Array.isArray(invs) &&
    invs.some((inv) => {
      if (!inv || typeof inv !== "object") return false;
      const amt = Number(inv.amountNum ?? parseMoney_(inv.amountRaw ?? inv.amount));
      const rech = Number(inv.rechargedNum ?? parseMoney_(inv.rechargedRaw ?? inv.of_which_recharged));
      const ref = String(inv.invoiceRef ?? inv.invoice_ref ?? "").trim();
      const st = String(inv.status ?? "").trim();
      const sd = String(inv.sendDateRaw ?? inv.send_date ?? "").trim();
      return Math.abs(amt) > 0.004 || Math.abs(rech) > 0.004 || Boolean(ref) || Boolean(st) || Boolean(sd);
    });
  const countNonEmptyBucketExps_ = (exps = []) =>
    Array.isArray(exps)
      ? exps.filter((e) => e && (isNonEmptyVal_(e.amountRaw) || Math.abs(Number(e.amountNum) || 0) > 0.004)).length
      : 0;

  const mergedBuckets = [];
  let lastRowExpCount = 0;
  for (let rawCi = 0; rawCi < effectiveBuckets.length; rawCi++) {
    const cb = effectiveBuckets[rawCi];
    if (!cb || cb.isCreditNoteOnlyOriginal) continue;
    const hasInv = hasNonEmptyBucketInv_(cb.invoices);
    const expCount = countNonEmptyBucketExps_(cb.expenses);
    // Skip completely empty sparse gap row_offsets (no invoice, no expense, no anchored period).
    if (!hasInv && expCount === 0 && !(Array.isArray(periodsForJob) && periodsForJob.some((p) => Number(p?.metadata?.sourceRowOffset) === cb.rowOffset))) continue;
    if (!hasInv && expCount > 0 && mergedBuckets.length > 0 && lastRowExpCount >= 3) {
      const prev = mergedBuckets[mergedBuckets.length - 1];
      prev.expenses = [...(Array.isArray(prev.expenses) ? prev.expenses : []), ...(Array.isArray(cb.expenses) ? cb.expenses : [])];
      lastRowExpCount = expCount;
      continue;
    }
    mergedBuckets.push({
      ...cb,
      expenses: Array.isArray(cb.expenses) ? [...cb.expenses] : [],
    });
    lastRowExpCount = expCount;
  }

  const activeDrafts = [];
  for (let ci = 0; ci < mergedBuckets.length; ci++) {
    const cb = mergedBuckets[ci];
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

    const primaryInvoiceDescription = primaryInv
      ? lookupAccountingInvoiceDescription_(primaryInv, customerName, lineItemsIndex)
      : "";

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
      primaryInvoiceDescription,
    });
  }

  const totalRawMult = activeDrafts.reduce((sum, b) => sum + b.rawMult, 0);
  const activeBucketCount = activeDrafts.length;
  const causesContractOverflow = contractMonths !== null && totalRawMult > contractMonths;

  const totalSingleMonth = activeDrafts.filter((d) => d.rawMult === 1).length;
  const totalMultiMonth = activeDrafts.filter((d) => d.rawMult > 1).length;
  const hasMinorityMultiMonthPattern =
    totalSingleMonth >= 2 && totalSingleMonth > totalMultiMonth;

  const baseStartYmVal = startDate ? startDate.getFullYear() * 12 + startDate.getMonth() : 0;
  let cumulativePrevMonths = 0;
  let cumulativeRawPrevMonths = 0;
  let shiftedPeriodsCount = 0;
  const entries = [];

  for (let idx = 0; idx < activeDrafts.length; idx++) {
    const b = activeDrafts[idx];
    const confirmedMultiMonthByEvidence =
      b.rawMult > 1 &&
      !b.nonIntegerMultiple &&
      !b.mixedLines?.isMixedRetainerInvoice &&
      !causesContractOverflow &&
      (
        hasMatchingForwardSendGap_(activeDrafts, idx, b.rawMult) ||
        hasExplicitMultiMonthDescription_(b.primaryInvoiceDescription)
      );
    const minorityOutlierInMonthlyRetainer =
      hasMinorityMultiMonthPattern && !confirmedMultiMonthByEvidence;
    const isSingleMonthOverride =
      b.hasMatchingPeriodOverride && effSeriesInterval <= 1 && !String(b.matchedPeriod?.billing_group_key || "").trim();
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
    const expectedMult = (isSingleMonthOverride || isSuspectMultiMonth) ? 1 : b.rawMult;
    if (isSuspectMultiMonth) shiftedPeriodsCount++;

    const mpYm = expectedMult === 1 && /^\d{4}-\d{2}$/.test(String(b.matchedPeriod?.period_ym || "").trim())
      ? String(b.matchedPeriod.period_ym).trim() : "";
    const mpYmVal = mpYm ? Number(mpYm.slice(0, 4)) * 12 + (Number(mpYm.slice(5, 7)) - 1) : null;
    const schedStartYmVal = mpYmVal !== null ? mpYmVal : baseStartYmVal + cumulativePrevMonths;
    cumulativePrevMonths = mpYmVal !== null ? (mpYmVal - baseStartYmVal) + 1 : cumulativePrevMonths + expectedMult;
    const calcStartYmVal = baseStartYmVal + cumulativeRawPrevMonths;
    cumulativeRawPrevMonths += b.rawMult;
    const calcStartYr = Math.floor(calcStartYmVal / 12);
    const calcStartMo0 = ((calcStartYmVal % 12) + 12) % 12;
    const calcEndYmVal = calcStartYmVal + b.rawMult - 1;
    const calcEndYr = Math.floor(calcEndYmVal / 12);
    const calcEndMo0 = ((calcEndYmVal % 12) + 12) % 12;
    const recognizedSpreadPeriodLabel = b.rawMult > 1
      ? `${MONTHS_SHORT[calcStartMo0]} ${calcStartYr}–${MONTHS_SHORT[calcEndMo0]} ${calcEndYr}`
      : `${MONTHS_SHORT[calcStartMo0]} ${calcStartYr}`;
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
      isExactRetainerMultiple: b.rawMult > 1 && !b.nonIntegerMultiple,
      effFee: b.effFee,
      nonIntegerMultiple: b.nonIntegerMultiple,
      matchedPeriod: b.matchedPeriod,
      hasMatchingPeriodOverride: b.hasMatchingPeriodOverride,
      mixedLines: b.mixedLines,
      primaryInv: b.primaryInv,
      primaryInvoiceDescription: b.primaryInvoiceDescription,
      recognizedSpreadPeriodLabel,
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
  const autoMs = parseAutoLogTimestampMs(rawTs);
  if (autoMs !== null && Number.isFinite(autoMs)) return nowMs - autoMs;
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
    const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);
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
      let unsentBucketIdx = -1;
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
        if (matchedRetPeriod) {
          const lc = readRetainerPeriodLifecycle(matchedRetPeriod);
          if (lc.periodStatus === "paused") continue;
          if (lc.billingGroupKey) {
            const siblingHasInv = job.childBuckets.some((otherCb, otherIdx) => {
              if (otherIdx === k) return false;
              const otherP = periodsForRetJob.find((p) => {
                const mOff = Number(p?.metadata?.sourceRowOffset);
                return (Number.isInteger(mOff) && mOff === otherCb.rowOffset) || Number(p?.period_index) === otherIdx;
              });
              if (!otherP) return false;
              const otherLc = readRetainerPeriodLifecycle(otherP);
              return otherLc.billingGroupKey === lc.billingGroupKey && otherCb.invoices.length > 0;
            });
            if (siblingHasInv) continue;
          }
        }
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
            const origParsed = inv.originalSendDate ? parseConfirmedDate_(inv.originalSendDate) : null;
            if (origParsed) {
              effectiveSendDate2 = origParsed;
            } else {
              let schedMonthVal = null;
              const ymMatch = /^(\d{4})-(\d{2})$/.exec(String(matchedRetPeriod?.period_ym || "").trim());
              if (ymMatch) {
                schedMonthVal = parseInt(ymMatch[1], 10) * 12 + (parseInt(ymMatch[2], 10) - 1);
              } else if (anchorChildIdx !== -1 && anchorMonthVal !== null) {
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
          }

          if (effectiveSendDate2 < today) {
            hasUnsentScheduled = true;
            unsentSendDate = effectiveSendDate2;
            unsentBucketIdx = k;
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
        const priorSentInvoices = unsentSendDate
          ? sentInvoices.filter((d) => d.getTime() < unsentSendDate.getTime())
          : sentInvoices;
        const lastRealSent = priorSentInvoices.length > 0 ? priorSentInvoices[priorSentInvoices.length - 1] : null;
        const possibleMatch1 = findPossibleRetainerInvoiceFromEntities_(
          clientNameRow,
          unsentSendDate,
          bundle,
          job
        );
        let detail1 = `${clientNameRow} - ${jobName}: invoice was scheduled for ${fmtDateShort_(unsentSendDate)} but has no reference number - it may not have been sent yet.`;
        let laterMisplacedNote = "";
        if (unsentBucketIdx >= 0 && unsentSendDate) {
          const nearWindowMs = 14 * 24 * 60 * 60 * 1000;
          for (let li = unsentBucketIdx + 1; li < job.childBuckets.length; li++) {
            const laterCb = job.childBuckets[li];
            for (const laterInv of laterCb.invoices) {
              if (!laterInv.invoiceRef || isPlaceholderInvoice(laterInv.invoiceRef)) continue;
              const stLow = String(laterInv.status || "").toLowerCase();
              if (stLow !== "sent" && stLow !== "paid" && !stLow.includes("part-paid")) continue;
              const laterDate = parseConfirmedDate_(laterInv.sendDateRaw);
              if (!laterDate) continue;
              if (Math.abs(laterDate.getTime() - unsentSendDate.getTime()) <= nearWindowMs) {
                laterMisplacedNote = `\nNote: invoice ${laterInv.invoiceRef} for £${laterInv.amountNum.toFixed(2)} (sent ${fmtDateShort_(laterDate)}) is attached to a later period on this retainer - check whether it belongs to this period.`;
                break;
              }
            }
            if (laterMisplacedNote) break;
          }
        }
        if (laterMisplacedNote) {
          detail1 += laterMisplacedNote;
        }
        const matchInfo1 = classifyPossibleRetainerInvoiceMatch({
          possibleMatch: possibleMatch1,
          expectedPeriodAmount: unsentExpectedPeriodAmount,
          rawLineItems: possibleMatch1 ? lookupAccountingInvoiceLineItems_({ invoiceRef: possibleMatch1.invoiceNo }, clientNameRow, lineItemsIndex) : null,
        });
        detail1 += buildPossibleRetainerMatchDetailText({ possibleMatch: possibleMatch1, classification: matchInfo1, clientNameRow, expectedLabel: "retainer amount", includeChangedHint: true });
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
          ...(job.id ? { jobUuid: job.id } : {}),
          ...(job.rawJob?.retainer_series_id ? { retainerSeriesId: job.rawJob.retainer_series_id } : {}),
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
          possibleMatchCase: matchInfo1.possibleMatchCase,
          ...(matchInfo1.retainerFeeAmount ? { possibleMatchRetainerFeeAmount: String(matchInfo1.retainerFeeAmount) } : {}),
          ...(matchInfo1.adjustmentAmount ? { possibleMatchAdjustmentAmount: String(matchInfo1.adjustmentAmount) } : {}),
          ...(matchInfo1.adjustmentSummary ? { possibleMatchAdjustmentSummary: matchInfo1.adjustmentSummary } : {}),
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
        if (matchedP) {
          const lc = readRetainerPeriodLifecycle(matchedP);
          if (lc.periodStatus === "paused") return true;
        }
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
        const matchInfo2 = classifyPossibleRetainerInvoiceMatch({
          possibleMatch: possibleMatch2,
          expectedPeriodAmount: expectedPeriodAmount,
          rawLineItems: possibleMatch2 ? lookupAccountingInvoiceLineItems_({ invoiceRef: possibleMatch2.invoiceNo }, clientNameRow, lineItemsIndex) : null,
        });
        detail2 += buildPossibleRetainerMatchDetailText({ possibleMatch: possibleMatch2, classification: matchInfo2, clientNameRow, expectedLabel: "retainer amount", includeChangedHint: true });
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
          ...(job.id ? { jobUuid: job.id } : {}),
          ...(job.rawJob?.retainer_series_id ? { retainerSeriesId: job.rawJob.retainer_series_id } : {}),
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
          possibleMatchCase: matchInfo2.possibleMatchCase,
          ...(matchInfo2.retainerFeeAmount ? { possibleMatchRetainerFeeAmount: String(matchInfo2.retainerFeeAmount) } : {}),
          ...(matchInfo2.adjustmentAmount ? { possibleMatchAdjustmentAmount: String(matchInfo2.adjustmentAmount) } : {}),
          ...(matchInfo2.adjustmentSummary ? { possibleMatchAdjustmentSummary: matchInfo2.adjustmentSummary } : {}),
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
        const matchInfoVar = classifyPossibleRetainerInvoiceMatch({
          possibleMatch,
          expectedPeriodAmount: monthlyRevenue,
          rawLineItems: possibleMatch ? lookupAccountingInvoiceLineItems_({ invoiceRef: possibleMatch.invoiceNo }, clientNameRow, lineItemsIndex) : null,
        });
        detail += buildPossibleRetainerMatchDetailText({ possibleMatch, classification: matchInfoVar, clientNameRow, expectedLabel: "amount", includeChangedHint: false });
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
          ...(job.id ? { jobUuid: job.id } : {}),
          ...(job.rawJob?.retainer_series_id ? { retainerSeriesId: job.rawJob.retainer_series_id } : {}),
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
          possibleMatchCase: matchInfoVar.possibleMatchCase,
          ...(matchInfoVar.retainerFeeAmount ? { possibleMatchRetainerFeeAmount: String(matchInfoVar.retainerFeeAmount) } : {}),
          ...(matchInfoVar.adjustmentAmount ? { possibleMatchAdjustmentAmount: String(matchInfoVar.adjustmentAmount) } : {}),
          ...(matchInfoVar.adjustmentSummary ? { possibleMatchAdjustmentSummary: matchInfoVar.adjustmentSummary } : {}),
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
              primaryInvoiceDescription,
              recognizedSpreadPeriodLabel,
              isExactRetainerMultiple,
            } = entry;
            if (jobEndFinite && periodStartDate > jobEndDate) continue;
            const cbBd = sumEntityInvBreakdown_(cb.invoices);
            if (isFutureOrUnstartedDraftRetainerPeriod_(periodStartDate, cb.invoices, today) && !mixedLines?.isMixedRetainerInvoice) continue;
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
              const recognizedMonthlyRevenue = recSnap.recognizedSpreadMonths > 0
                ? r2(parseFloat(String(recSnap.recognisedRevenue || 0)) / recSnap.recognizedSpreadMonths).toFixed(2)
                : recSnap.recognisedRevenue;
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
                baseMonthlyFee: feeBudget.toFixed(2),
                recognizedMonthlyRevenue,
                recognizedSpreadPeriodLabel: recognizedSpreadPeriodLabel || "",
                isExactRetainerMultiple: Boolean(isExactRetainerMultiple),
                periodIndex: periodIdxResolved,
                rowOffset: cb.rowOffset,
                periodYm,
                periodLabel,
                ...(isMixed ? { mixedRetainerSplit: mixedLines } : {}),
                primaryInvoiceRef: primaryInv?.invoiceRef || "",
                primaryInvoiceDescription: primaryInvoiceDescription || "",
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
                  baseMonthlyFee: feeBudget.toFixed(2),
                  recognizedMonthlyRevenue,
                  recognizedSpreadPeriodLabel: recognizedSpreadPeriodLabel || "",
                  isExactRetainerMultiple: Boolean(isExactRetainerMultiple),
                  periodIndex: periodIdxResolved,
                  rowOffset: cb.rowOffset,
                  periodYm,
                  periodLabel,
                  ...(isMixed ? { mixedRetainerSplit: mixedLines } : {}),
                  primaryInvoiceRef: primaryInv?.invoiceRef || "",
                  primaryInvoiceDescription: primaryInvoiceDescription || "",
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
            ...(job.id ? { jobUuid: job.id } : {}),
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
            ...(job.id ? { jobUuid: job.id } : {}),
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
            const periodYmDc = String(matchedPeriod?.period_ym || "").trim();
            const periodLabelDc = String(matchedPeriod?.period_label || periodYmDc || `Period ${ci + 1}`).trim();
            alerts.push({
              alertType: "direct_costs_mismatch",
              ...(job.id ? { jobUuid: job.id } : {}),
              ...(matchedPeriod?.id ? { retainerPeriodId: matchedPeriod.id } : {}),
              ...(periodYmDc ? { periodYm: periodYmDc } : {}),
              periodLabel: periodLabelDc,
              rowSuffix: suffix,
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
        id: pj.id || null,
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
        ...(cj.id ? { jobUuid: cj.id } : {}),
        ...(pipeMatch.id ? { pipelineJobUuid: pipeMatch.id } : {}),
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
    const graceDays = parsePostMonthEndAlertDays(sharedData?.postMonthEndAlertDays ?? sharedData?.relationalBundle?.masterMeta?.postMonthEndAlertDays, DEFAULT_POST_MONTH_END_ALERT_DAYS);
    const postEndGraceMs = graceDays * 24 * 60 * 60 * 1000;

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
        !isRetainer && endDate && today.getTime() - endDate.getTime() > postEndGraceMs;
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
          ? (parseConfirmedDate_(firstChildSlot0.originalSendDate) || parseConfirmedDate_(firstChildSlot0.sendDateRaw))
          : null;
        if (firstChildDate && Math.round((today.getTime() - firstChildDate.getTime()) / 86400000) <= graceDays) {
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
        ...(job.id ? { jobUuid: job.id } : {}),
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
          ...(job.id ? { jobUuid: job.id } : {}),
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
      let earliestOverdueMilestoneDate = null;
      let displayEndDate = endDateFinite ? fmtDateShort_(endDate) : "No end date";
      if (endDateFinite && Math.round((today.getTime() - endDate.getTime()) / 86400000) > graceDays) {
        triggerKind = "completed";
      } else if (!endDateFinite) {
        if (!startDate) continue;
        let latestAnchor = startDate;
        for (const inv of job.allInvoices) {
          if (/^PLACE-INV/i.test(String(inv.invoiceRef || "").trim())) continue;
          const sd = parseConfirmedDate_(inv.originalSendDate) || parseConfirmedDate_(inv.sendDateRaw);
          if (sd && sd > latestAnchor) latestAnchor = sd;
        }
        const hasRealSentOrPaid = invSums.total > 0.005;
        if (hasRealSentOrPaid && Math.round((today.getTime() - latestAnchor.getTime()) / 86400000) > 60) {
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
          const sd = parseConfirmedDate_(inv.originalSendDate) || parseConfirmedDate_(inv.sendDateRaw);
          if (sd && Math.round((today.getTime() - sd.getTime()) / 86400000) > graceDays && inv.amountNum > 0.005) {
            overdueMilestoneAmt = r2(overdueMilestoneAmt + inv.amountNum);
            if (!earliestOverdueMilestoneDate || sd < earliestOverdueMilestoneDate) earliestOverdueMilestoneDate = sd;
          }
        }
        if (overdueMilestoneAmt > TOLERANCE) {
          triggerKind = "overdue_milestone";
        } else {
          continue;
        }
      }

      if (uninvoiced > TOLERANCE) {
        const overdueMilestoneDateStr = earliestOverdueMilestoneDate ? fmtDateShort_(earliestOverdueMilestoneDate) : "";
        const draftNote = invSums.draftCount > 0 ? ` Note: ${invSums.draftCount} invoice(s) totalling £${invSums.draftTotal.toFixed(2)} have a reference but are still Draft (not yet sent) - these are not counted as invoiced.` : "";
        const billableBreakdown = rechargedAmt > 0 ? `billable = £${billableAmt.toFixed(2)} (£${revenueAmt.toFixed(2)} fee + £${rechargedAmt.toFixed(2)} recharged)` : `revenue = £${revenueAmt.toFixed(2)}`;
        const heading = triggerKind === "open_ended" ? "Open-ended job has uninvoiced revenue" : triggerKind === "overdue_milestone" ? "Ongoing job has overdue unbilled milestone" : "Completed job has uninvoiced revenue";
        const statusPhrase = triggerKind === "open_ended"
          ? "open-ended job has had no invoicing activity for over 60 days"
          : triggerKind === "overdue_milestone"
            ? graceDays === 0
              ? `milestone invoice date${overdueMilestoneDateStr ? ` (${overdueMilestoneDateStr})` : ""} is overdue (job ends ${displayEndDate})`
              : `milestone invoice date${overdueMilestoneDateStr ? ` (${overdueMilestoneDateStr})` : ""} is over ${graceDays} ${graceDays === 1 ? "day" : "days"} overdue (job ends ${displayEndDate})`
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
          ...(triggerKind === "overdue_milestone" && overdueMilestoneDateStr ? { overdueMilestoneDate: overdueMilestoneDateStr } : {}),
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
            ...(triggerKind === "overdue_milestone" && overdueMilestoneDateStr ? { overdueMilestoneDate: overdueMilestoneDateStr } : {}),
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

export { BRIDGE_GUARD_MAX_AGE_MS, DUP_MONTH_ENDED_CUTOFF_MS, MONTHS_SHORT, PROTOTYPE_KEYS, SALARIES_SUBCOL_KEYS, buildStableJobKey_, extractNoteBlocksFromMonth_, fmtDateShort_, formatAccountingToolName_, formatYmLabel_, getRetainerCommissionSummary_, hasValStr_, isFixedRetainerJob_, isNonEmptyVal_, isVariableRetainerJob_, normalizePersonName_, parseConfirmedDate_, parseDeliveryFraction_, parseLogEntryAgeMs_, parseMoney_, parseYmFromHeaderLabel_, resolveSeriesIntervalForJob_, stripInvoiceRefPrefix_, sumEntityInvBreakdown_ };

export {
  buildOrderedPlFromAppColA_,
  checkAutoLogErrorsFromEntities_,
  checkAutoLogInfiniteLoopsFromEntities_,
  checkCRMWipeFromEntities_,
  checkCrmIllegalDataCorrectionsFromEntities_,
  checkCrmSyncBlockedFromEntities_,
  checkDeletedExpensesFromEntities_,
  checkDeletedInvoicesFromEntities_,
  checkDuplicateConfirmedJobsFromEntities_,
  checkJobStructureErrorsFromEntities_,
  checkPartPaidBalancesFromEntities_,
  checkQuarantinedPLCategoriesFromEntities_,
  checkRetainerScheduleAnomaliesFromEntities_,
  checkRetainerShrinkBlockedFromEntities_,
  checkRetroactiveOutgoingsChangesFromEntities_,
  checkSalaryForecastInActualMonthFromEntities_,
  checkSheetBridgeRetainerEditsFromEntities_,
  checkStaleUnreconGapExpensesFromEntities_,
  checkUnreceivedExpensesFromEntities_,
  extractUncappedQuarantinedPlCategories_,
  isExpensePlaceholderActiveFromEntities,
  isInvoicePlaceholderActiveFromEntities,
  loadActiveAccountingInvRefsFallback_,
} from "./proactiveEntitySecondaryChecks.js";
