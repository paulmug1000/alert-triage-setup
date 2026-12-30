/**
 * ============================================================================
 * CONTRACTOR RELATED EXPENSES SERVICE (Option B context lookup)
 * ============================================================================
 * Server-only helper + triage API handler for `get_contractor_related_expenses`.
 * Finds bills/direct costs matching a contractor name inside a +/- N month
 * window outside that contractor's target month row:
 *   1. Unassigned accounting bills (`accounting_direct_costs`)
 *   2. Confirmed / Pipeline job direct costs (`pulse_job_expenses`)
 *   3. Bills assigned under a different contractor row (`pulse_contractor_entries`)
 *
 * Strictly server-only (AGENTS.md Rules 13 & 15).
 * ============================================================================
 */

import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadIgnoredAccountingItemsForClient } from "./ignoredAccountingItemsService.js";
import { extractSheetIdFromUrl } from "./sheetsClient.js";
import { resolveLiveSessionUser } from "./authService.js";
import { unwrapSheetId } from "./userPermissions.js";
import { isPlaceholderExpense, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import {
  normalizeDirectCostAppIdKey,
  parseInvoiceDateToYmd,
} from "../utils/portalDirectCostsHelpers.js";
import {
  buildIgnoredItemsLookup,
  findIgnoredAccountingItemMatch,
} from "../utils/ignoredAccountingItemsHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/contractorRelatedExpensesService.js must never run in browser code."
  );
}

const MONTH_NAMES_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const UUID_WITH_OPT_SUFFIX_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-L[a-zA-Z0-9_]+|-\d{1,3}|-part\d+)?$/i;
const QB_ID_WITH_OPT_SUFFIX_REGEX = /^\d{1,30}(?:-L[a-zA-Z0-9_]+|-\d{1,3}|-part\d+)?$/i;
const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "of",
  "expense",
  "expenses",
  "invoice",
  "bill",
  "contractor",
  "placeholder",
  "entry",
  "payment",
  "fee",
  "fees",
  "recharged",
  "services",
  "service",
  "uk",
]);
const EXCLUDED_STATUSES = new Set(["void", "voided", "deleted", "cancelled", "canceled"]);
const MAX_BUCKET_ITEMS = 25;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return fallback;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeBillDetailsObj(rawBd) {
  if (!rawBd) return null;
  if (typeof rawBd === "string") {
    try {
      const parsed = JSON.parse(rawBd);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof rawBd === "object" && !Array.isArray(rawBd) ? rawBd : null;
}

function normalizeProviderForCost(accountingTool = "", externalId = "", billDetails = null) {
  const fromBd = String(billDetails?.provider || "").trim().toLowerCase();
  if (fromBd === "xero" || fromBd === "quickbooks" || fromBd === "freeagent" || fromBd === "sage") return fromBd;
  const t = String(accountingTool || "").trim().toLowerCase();
  if (t.includes("xero")) return "xero";
  if (t.includes("quickbooks") || t === "qb") return "quickbooks";
  if (t.includes("freeagent")) return "freeagent";
  if (t.includes("sage")) return "sage";
  const ext = String(externalId || "").replace(/^'/, "").trim();
  if (/^FA[-_]/i.test(ext)) return "freeagent";
  if (/^SAGE[-_]/i.test(ext)) return "sage";
  if (UUID_WITH_OPT_SUFFIX_REGEX.test(ext)) return "xero";
  if (QB_ID_WITH_OPT_SUFFIX_REGEX.test(ext)) return "quickbooks";
  return "";
}

function normalizeAccountingDirectCostDbRow(rec, accountingTool = "", baseCurrency = "GBP") {
  const bd = normalizeBillDetailsObj(rec?.bill_details) || {};
  const externalId = String(rec?.external_id ?? "").replace(/^'/, "").trim();
  const provider = normalizeProviderForCost(accountingTool, externalId, bd);
  const isQuickBooks = provider === "quickbooks";

  const rateRaw = parseNum(bd.parentTotals?.currencyRate ?? rec?.currency_rate, 1);
  const currencyRate = rateRaw > 0 ? rateRaw : 1;
  const currencyCode =
    String(bd.parentTotals?.currencyCode || rec?.currency_code || baseCurrency)
      .replace(/^'/, "")
      .trim()
      .toUpperCase() || baseCurrency;

  // QB ExchangeRate is GBP-per-foreign-unit (native * rate = GBP) and table stores native;
  // Xero CurrencyRate is foreign-units-per-GBP (native / rate = GBP) and table stores GBP.
  const toGbp = (val) =>
    isQuickBooks ? round2((Number(val) || 0) * currencyRate) : round2((Number(val) || 0) / currencyRate);

  const rawNet = round2(parseNum(rec?.net_amount, 0));
  const rawVat = round2(parseNum(rec?.vat_amount, 0));
  const rawGross = round2(parseNum(rec?.gross_amount, 0) || rawNet + rawVat);

  const netAmountGbp = isQuickBooks ? toGbp(rawNet) : rawNet;
  const vatAmountGbp = isQuickBooks ? toGbp(rawVat) : rawVat;
  const grossAmountGbp = isQuickBooks ? toGbp(rawGross) : rawGross;

  const entityType = String(bd.entityType || rec?.source_type || "").trim().toUpperCase();
  const isCreditNote = Boolean(
    entityType.includes("CREDIT") ||
    netAmountGbp < -0.005 ||
    grossAmountGbp < -0.005
  );

  return {
    id: rec.id,
    externalId,
    costType: String(rec.cost_type || "").trim(),
    sourceType: String(bd.entityType || rec?.source_type || "").trim(),
    supplierName: String(
      bd.supplierName ||
      (String(rec.supplier_name || "").trim() !== String(rec.description || "").trim() ? rec.supplier_name : "") ||
      ""
    ).replace(/^'/, "").trim(),
    description: String(rec.description || "").replace(/^'/, "").trim(),
    accountName: String(rec.account_name || "").replace(/^'/, "").trim(),
    txnDate: String(rec.txn_date || "").replace(/^'/, "").trim(),
    paidDate: String(rec.paid_date || "").replace(/^'/, "").trim(),
    status: String(rec.status || "").replace(/^'/, "").trim(),
    reference: String(rec.reference || "").replace(/^'/, "").trim(),
    currencyCode,
    currencyRate,
    netAmountGbp,
    vatAmountGbp,
    grossAmountGbp,
    isCreditNote,
  };
}

function isExcludedStatus(status) {
  const s = String(status || "").trim().toLowerCase();
  if (!s) return false;
  if (EXCLUDED_STATUSES.has(s)) return true;
  return s.includes("void") || s.includes("deleted") || s.includes("cancelled") || s.includes("canceled");
}

function formatShortMonthFromYm(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return String(ym || "").trim();
  const idx = parseInt(m[2], 10) - 1;
  if (idx < 0 || idx > 11) return String(ym || "").trim();
  return `${MONTH_NAMES_SHORT[idx]} ${m[1].slice(-2)}`;
}

function parseYmInput(rawPeriodYm = "", fallbackLabel = "") {
  for (const candidate of [rawPeriodYm, fallbackLabel]) {
    const s = String(candidate || "").trim();
    if (!s) continue;
    const isoMatch = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(s);
    if (isoMatch) {
      const mo = parseInt(isoMatch[2], 10);
      if (mo >= 1 && mo <= 12) return `${isoMatch[1]}-${String(mo).padStart(2, "0")}`;
    }
    const textMatch = /^([A-Za-z]{3,9})[\s\-_,']*(\d{2,4})$/.exec(s);
    if (textMatch) {
      const shortMon = textMatch[1].slice(0, 3).toLowerCase();
      const idx = MONTH_NAMES_SHORT.findIndex((x) => x.toLowerCase() === shortMon);
      if (idx >= 0) {
        let yr = parseInt(textMatch[2], 10);
        if (yr < 100) yr += 2000;
        if (yr >= 1990 && yr <= 2100) {
          return `${yr}-${String(idx + 1).padStart(2, "0")}`;
        }
      }
    }
  }
  return "";
}

function extractYmFromDateString(rawDate) {
  const ymd = parseInvoiceDateToYmd(rawDate);
  if (ymd && /^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    return { ymd, ym: ymd.slice(0, 7) };
  }
  const directYm = parseYmInput(rawDate);
  if (directYm) {
    return { ymd: `${directYm}-01`, ym: directYm };
  }
  return { ymd: "", ym: "" };
}

function extractBlockAppIdsFromRawNote(rawNote) {
  const s = String(rawNote || "").trim();
  if (!s || !/\{App\s*ID:/i.test(s)) return [];
  const out = [];
  const parts = s.split(/(?=\{App\s*ID:)/i);
  for (const part of parts) {
    const m = part.match(/\{App\s*ID:\s*([^}]*)\}/i);
    if (m && m[1]) {
      const id = m[1].trim();
      if (id) out.push(id);
    }
  }
  return out;
}

export function normalizeContractorNameForMatch(rawName) {
  return String(rawName || "")
    .replace(/^['"`]+/, "")
    .toLowerCase()
    .replace(/\b(ltd|limited|llp|llc|plc|inc|corp)\b/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractSignificantTokens(normalizedStr) {
  if (!normalizedStr) return [];
  return String(normalizedStr)
    .split(" ")
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

export function matchesContractorCandidate(
  contractorName,
  { supplierName = "", description = "", reference = "" } = {}
) {
  const target = normalizeContractorNameForMatch(contractorName);
  const targetTokens = extractSignificantTokens(target);
  if (!target || targetTokens.length === 0) return false;

  const sup = normalizeContractorNameForMatch(supplierName);
  if (sup) {
    if (sup === target) return true;
    if (target.length >= 4 && sup.includes(target)) return true;
    if (sup.length >= 4 && target.includes(sup)) return true;
    const supTokens = extractSignificantTokens(sup);
    if (supTokens.length > 0) {
      if (
        targetTokens.length >= 2 &&
        targetTokens.every((t) => supTokens.some((st) => st === t || (t.length >= 4 && st.startsWith(t))))
      ) {
        return true;
      }
      if (targetTokens.length === 1 && targetTokens[0].length >= 4 && supTokens.includes(targetTokens[0])) {
        return true;
      }
    }
  }

  // Fallback against description + reference (strict token equality prevents "Ed" -> "Edited")
  const haystack = normalizeContractorNameForMatch(`${description || ""} ${reference || ""}`);
  if (!haystack) return false;
  const hayTokens = extractSignificantTokens(haystack);
  if (hayTokens.length === 0) return false;
  if (targetTokens.length >= 2 && targetTokens.every((t) => hayTokens.includes(t))) {
    return true;
  }
  if (targetTokens.length === 1 && targetTokens[0].length >= 4 && hayTokens.includes(targetTokens[0])) {
    return true;
  }
  return false;
}

export function computeMonthWindowBounds(periodYm, windowMonths = 2, fallbackLabel = "") {
  const targetPeriodYm = parseYmInput(periodYm, fallbackLabel);
  const clamped = Math.max(1, Math.min(6, Math.round(Number(windowMonths) || 2)));
  if (!targetPeriodYm) {
    return { targetPeriodYm: "", windowStartYm: "", windowEndYm: "", windowLabel: "" };
  }
  const [yrStr, moStr] = targetPeriodYm.split("-");
  const yr = parseInt(yrStr, 10);
  const moIdx = parseInt(moStr, 10) - 1;
  const fmtYm = (delta) => {
    const d = new Date(Date.UTC(yr, moIdx + delta, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  };
  const windowStartYm = fmtYm(-clamped);
  const windowEndYm = fmtYm(clamped);
  return {
    targetPeriodYm,
    windowStartYm,
    windowEndYm,
    windowLabel: `${formatShortMonthFromYm(windowStartYm)} – ${formatShortMonthFromYm(windowEndYm)}`,
  };
}

function isYmInWindow(ym, windowStartYm, windowEndYm) {
  if (!windowStartYm || !windowEndYm) return true;
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return false;
  return ym >= windowStartYm && ym <= windowEndYm;
}

function jobOverlapsYm(job, targetYm) {
  if (!job || !targetYm || !/^\d{4}-\d{2}$/.test(targetYm)) return false;
  const start = extractYmFromDateString(job.start_date).ym;
  const end = extractYmFromDateString(job.end_date).ym;
  if (!start && !end) return false;
  if (start && end) return start <= targetYm && targetYm <= end;
  if (start && !end) return start <= targetYm;
  return targetYm <= end;
}

export function classifyContractorRelatedExpenses({
  contractorName = "",
  periodYm = "",
  monthLabel = "",
  windowMonths = 2,
  outgoingItemUuid = "",
  excludeAppIds = [],
  accountingDirectCosts = [],
  jobExpenses = [],
  jobs = [],
  contractorEntries = [],
  outgoingItems = [],
  ignoredDirectCosts = [],
  accountingTool = "",
  currencySymbol = "£",
  currencyCode = "GBP",
  isSysAdmin = false,
} = {}) {
  const cleanContractor = String(contractorName || "").trim();
  const { targetPeriodYm, windowStartYm, windowEndYm, windowLabel } = computeMonthWindowBounds(
    periodYm,
    windowMonths,
    monthLabel
  );

  if (!cleanContractor) {
    return {
      contractorName: "",
      targetPeriodYm,
      windowStartYm,
      windowEndYm,
      windowLabel,
      currencySymbol,
      currencyCode,
      unassignedBills: [],
      jobDirectCosts: [],
      otherContractorRows: [],
      totalFound: 0,
    };
  }

  const normalizedAcctRows = (Array.isArray(accountingDirectCosts) ? accountingDirectCosts : []).map((rec) =>
    normalizeAccountingDirectCostDbRow(rec, accountingTool, currencyCode)
  );

  const acctById = new Map();
  const acctByAppId = new Map();
  for (const row of normalizedAcctRows) {
    if (row.id) acctById.set(row.id, row);
    const k = normalizeDirectCostAppIdKey(row.externalId);
    if (k && !acctByAppId.has(k)) acctByAppId.set(k, row);
  }

  const jobById = new Map();
  for (const j of Array.isArray(jobs) ? jobs : []) {
    if (j?.id) jobById.set(j.id, j);
  }

  const outgoingItemById = new Map();
  for (const oi of Array.isArray(outgoingItems) ? outgoingItems : []) {
    if (oi?.id) outgoingItemById.set(oi.id, oi);
  }

  const ignoredLookup = buildIgnoredItemsLookup(ignoredDirectCosts, "direct_cost");

  const jobAssignedKeys = new Set();
  for (const exp of Array.isArray(jobExpenses) ? jobExpenses : []) {
    if (isExcludedStatus(exp?.status)) continue;
    const rawId = String(exp?.external_app_id || "").trim();
    if (!rawId || exp?.is_placeholder || isPlaceholderExpense(rawId, exp?.description, exp?.status)) continue;
    const key = normalizeDirectCostAppIdKey(rawId);
    if (key) jobAssignedKeys.add(key);
  }

  const outgoingsAssignedKeys = new Set();
  for (const rawEx of Array.isArray(excludeAppIds) ? excludeAppIds : []) {
    const key = normalizeDirectCostAppIdKey(rawEx);
    if (key && !isPlaceholderExpense(rawEx)) outgoingsAssignedKeys.add(key);
  }
  for (const ce of Array.isArray(contractorEntries) ? contractorEntries : []) {
    if (isExcludedStatus(ce?.status)) continue;
    const extId = String(ce?.external_app_id || "").trim();
    if (extId && !ce?.is_placeholder && !isPlaceholderExpense(extId, ce?.description, ce?.status)) {
      const key = normalizeDirectCostAppIdKey(extId);
      if (key) outgoingsAssignedKeys.add(key);
    }
    for (const blkId of extractBlockAppIdsFromRawNote(ce?.raw_block)) {
      if (!isPlaceholderExpense(blkId)) {
        const key = normalizeDirectCostAppIdKey(blkId);
        if (key) outgoingsAssignedKeys.add(key);
      }
    }
  }

  // Bucket 1: Unassigned accounting bills
  const unassignedBills = [];
  for (const acct of normalizedAcctRows) {
    if (isExcludedStatus(acct.status)) continue;
    if (!acct.externalId) continue;
    const key = normalizeDirectCostAppIdKey(acct.externalId);
    if (!key) continue;
    if (jobAssignedKeys.has(key) || outgoingsAssignedKeys.has(key)) continue;
    if (
      findIgnoredAccountingItemMatch(ignoredLookup, {
        itemKey: acct.externalId,
        externalId: acct.externalId,
        accountingRecordId: acct.id,
      })
    ) {
      continue;
    }
    if (
      !matchesContractorCandidate(cleanContractor, {
        supplierName: acct.supplierName,
        description: acct.description,
        reference: acct.reference,
      })
    ) {
      continue;
    }
    const { ymd, ym } = extractYmFromDateString(acct.txnDate);
    if (!isYmInWindow(ym, windowStartYm, windowEndYm)) continue;
    unassignedBills.push({
      appId: acct.externalId,
      supplierName: acct.supplierName || "",
      description: acct.description || "",
      accountName: acct.accountName || "",
      reference: acct.reference || "",
      amount: acct.netAmountGbp,
      vatAmount: acct.vatAmountGbp,
      grossAmount: acct.grossAmountGbp,
      txnDate: acct.txnDate || "",
      paidDate: acct.paidDate || "",
      status: acct.status || "",
      periodYm: ym,
      isCreditNote: acct.isCreditNote,
      inTargetMonth: Boolean(targetPeriodYm && ym === targetPeriodYm),
      _sortYmd: ymd || "",
    });
  }
  unassignedBills.sort((a, b) => {
    if (a.inTargetMonth !== b.inTargetMonth) return a.inTargetMonth ? -1 : 1;
    return String(b._sortYmd || "").localeCompare(String(a._sortYmd || ""));
  });
  const finalUnassignedBills = unassignedBills.slice(0, MAX_BUCKET_ITEMS).map(({ _sortYmd, ...rest }) => rest);

  // Bucket 2: Confirmed / Pipeline job direct costs
  const jobDirectCosts = [];
  for (const exp of Array.isArray(jobExpenses) ? jobExpenses : []) {
    const job = jobById.get(exp?.job_id);
    if (!job) continue;
    if (isExcludedStatus(exp?.status)) continue;
    const amt = round2(parseNum(exp?.amount, 0));
    if (Math.abs(amt) <= 0.005) continue;

    const appId = String(exp?.external_app_id || "").trim();
    const normKey = normalizeDirectCostAppIdKey(appId);
    const linkedAcct =
      (exp?.accounting_direct_cost_id && acctById.get(exp.accounting_direct_cost_id)) ||
      (normKey && acctByAppId.get(normKey)) ||
      null;

    const supplierName = String(linkedAcct?.supplierName || "").trim();
    const desc = String(exp?.description || linkedAcct?.description || "").trim();
    const ref = String(linkedAcct?.reference || "").trim();
    if (!matchesContractorCandidate(cleanContractor, { supplierName, description: desc, reference: ref })) {
      continue;
    }

    const fromRec = extractYmFromDateString(exp?.received_date);
    const fromAcct = linkedAcct ? extractYmFromDateString(linkedAcct.txnDate) : { ymd: "", ym: "" };
    const itemYm = fromRec.ym || fromAcct.ym || "";
    const sortYmd = fromRec.ymd || fromAcct.ymd || "";
    const inWindow = itemYm
      ? isYmInWindow(itemYm, windowStartYm, windowEndYm)
      : jobOverlapsYm(job, targetPeriodYm);
    if (!inWindow) continue;

    const isPlaceholder = Boolean(exp?.is_placeholder || isPlaceholderExpense(appId, desc, exp?.status));
    const entry = {
      id: exp.id || null,
      appId,
      isPlaceholder,
      supplierName,
      description: desc,
      amount: amt,
      recDate: String(exp?.received_date || linkedAcct?.txnDate || "").trim(),
      status: String(exp?.status || linkedAcct?.status || "").trim(),
      jobId: job.id,
      jobName: String(job.job_name || "").trim(),
      customerName: String(job.customer_name || "").trim(),
      projectCode: String(job.project_code || "").trim(),
      tabType: String(job.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed",
      periodYm: itemYm,
      inTargetMonth: Boolean(targetPeriodYm && (itemYm === targetPeriodYm || (!itemYm && jobOverlapsYm(job, targetPeriodYm)))),
      _sortYmd: sortYmd,
    };
    if (isSysAdmin && job.sheet_row_num) {
      entry.sheetRow = job.sheet_row_num;
    }
    jobDirectCosts.push(entry);
  }
  jobDirectCosts.sort((a, b) => {
    if (a.inTargetMonth !== b.inTargetMonth) return a.inTargetMonth ? -1 : 1;
    return String(b._sortYmd || "").localeCompare(String(a._sortYmd || ""));
  });
  const finalJobDirectCosts = jobDirectCosts.slice(0, MAX_BUCKET_ITEMS).map(({ _sortYmd, ...rest }) => rest);

  // Bucket 3: Bills assigned under a different contractor row in Outgoings
  const normTargetContractor = normalizeContractorNameForMatch(cleanContractor);
  const otherContractorRows = [];
  for (const ce of Array.isArray(contractorEntries) ? contractorEntries : []) {
    if (!ce?.outgoing_item_id) continue;
    if (outgoingItemUuid && ce.outgoing_item_id === outgoingItemUuid) continue;
    const parentItem = outgoingItemById.get(ce.outgoing_item_id);
    const parentName = String(parentItem?.name || "").trim();
    if (!parentName) continue;
    if (normalizeContractorNameForMatch(parentName) === normTargetContractor) continue;
    if (isExcludedStatus(ce?.status)) continue;

    const appId = String(ce?.external_app_id || "").trim();
    const desc = String(ce?.description || "").trim();
    if (ce?.is_placeholder || isPlaceholderExpense(appId, desc, ce?.status)) continue;

    const normKey = normalizeDirectCostAppIdKey(appId);
    const linkedAcct =
      (ce?.accounting_direct_cost_id && acctById.get(ce.accounting_direct_cost_id)) ||
      (normKey && acctByAppId.get(normKey)) ||
      null;

    const supplierName = String(linkedAcct?.supplierName || "").trim();
    const ref = String(linkedAcct?.reference || "").trim();
    if (!matchesContractorCandidate(cleanContractor, { supplierName, description: desc || linkedAcct?.description || "", reference: ref })) {
      continue;
    }

    const entryYm = parseYmInput(ce?.period_ym) || extractYmFromDateString(ce?.received_date || linkedAcct?.txnDate).ym;
    if (!isYmInWindow(entryYm, windowStartYm, windowEndYm)) continue;

    otherContractorRows.push({
      appId,
      contractorRowName: parentName,
      periodYm: entryYm,
      monthLabel: formatShortMonthFromYm(entryYm),
      description: desc || linkedAcct?.description || "",
      amount: round2(parseNum(ce?.amount, linkedAcct?.netAmountGbp || 0)),
      recDate: String(ce?.received_date || linkedAcct?.txnDate || "").trim(),
      payDate: String(ce?.payment_date || linkedAcct?.paidDate || "").trim(),
      status: String(ce?.status || linkedAcct?.status || "").trim(),
      inTargetMonth: Boolean(targetPeriodYm && entryYm === targetPeriodYm),
    });
  }
  otherContractorRows.sort((a, b) => {
    if (a.inTargetMonth !== b.inTargetMonth) return a.inTargetMonth ? -1 : 1;
    return String(b.periodYm || "").localeCompare(String(a.periodYm || ""));
  });
  const finalOtherContractorRows = otherContractorRows.slice(0, MAX_BUCKET_ITEMS);

  return {
    contractorName: cleanContractor,
    targetPeriodYm,
    windowStartYm,
    windowEndYm,
    windowLabel,
    currencySymbol,
    currencyCode,
    unassignedBills: finalUnassignedBills,
    jobDirectCosts: finalJobDirectCosts,
    otherContractorRows: finalOtherContractorRows,
    totalFound: finalUnassignedBills.length + finalJobDirectCosts.length + finalOtherContractorRows.length,
  };
}

function resolveCurrencyMeta(tki) {
  const rawCurr = String(tki?.primary_currency || "").trim().toUpperCase();
  const rawSym = String(tki?.currency_symbol || "").trim();
  let currencySymbol = rawSym || "£";
  if (currencySymbol.toUpperCase() === "EUR" || currencySymbol === "€") currencySymbol = "€";
  else if (currencySymbol.toUpperCase() === "USD" || currencySymbol === "$") currencySymbol = "$";
  else if (currencySymbol.toUpperCase() === "GBP" || currencySymbol === "£") currencySymbol = "£";
  else if (rawCurr === "EUR") currencySymbol = "€";
  else if (rawCurr === "USD") currencySymbol = "$";
  else if (rawCurr === "GBP") currencySymbol = "£";
  const currencyCode = rawCurr || (currencySymbol === "€" ? "EUR" : currencySymbol === "$" ? "USD" : "GBP");
  return { currencySymbol, currencyCode };
}

export async function handleGetContractorRelatedExpenses(req, res) {
  const {
    clientId = "",
    clientSheetId = "",
    clientName = "",
    contractorName = "",
    periodYm = "",
    monthLabel = "",
    outgoingItemUuid = "",
    windowMonths = 2,
    excludeAppIds = [],
  } = req.body || {};

  const cleanContractor = String(contractorName || "").trim().slice(0, 200);
  if (!cleanContractor) {
    return res.status(400).json({ success: false, error: "Missing contractorName" });
  }

  const boundedExcludeAppIds = Array.isArray(excludeAppIds)
    ? excludeAppIds.slice(0, 100).map((v) => String(v || "").trim()).filter(Boolean)
    : [];

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res));
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  const isSysAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));

  try {
    const cleanSheetId = clientSheetId
      ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId)
      : "";
    const sbCtx = await resolveSupabaseSheetContext({
      ...(clientId ? { clientId: String(clientId).trim() } : {}),
      ...(cleanSheetId ? { spreadsheetId: cleanSheetId } : {}),
      ...(clientName ? { clientName: String(clientName).trim() } : {}),
    }).catch(() => null);

    if (!sbCtx?.clientId || !isSupabaseConfigured()) {
      const empty = classifyContractorRelatedExpenses({
        contractorName: cleanContractor,
        periodYm,
        monthLabel,
        windowMonths,
        isSysAdmin,
      });
      return res.status(200).json({ success: true, ...empty });
    }

    const supabase = getSupabaseAdmin();
    if (!supabase) {
      const empty = classifyContractorRelatedExpenses({
        contractorName: cleanContractor,
        periodYm,
        monthLabel,
        windowMonths,
        isSysAdmin,
      });
      return res.status(200).json({ success: true, ...empty });
    }

    const [
      tki,
      ignoredDirectCosts,
      accountingDirectCosts,
      jobExpenses,
      jobs,
      contractorEntries,
      outgoingItems,
    ] = await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
      loadIgnoredAccountingItemsForClient(sbCtx.clientId, { itemType: "direct_cost" }).catch(() => []),
      fetchAllPagedRows(() =>
        supabase
          .from("accounting_direct_costs")
          .select("id, external_id, cost_type, source_type, supplier_name, description, account_code, account_name, txn_date, due_date, paid_date, net_amount, vat_amount, gross_amount, amount_paid, amount_due, status, reference, currency_code, currency_rate, bill_details")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      ).then((r) => (Array.isArray(r?.data) ? r.data : [])).catch(() => []),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_expenses")
          .select("id, job_id, accounting_direct_cost_id, description, amount, vat_applicable, received_date, days_to_pay, status, external_app_id, is_placeholder")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      ).then((r) => (Array.isArray(r?.data) ? r.data : [])).catch(() => []),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select("id, tab_type, customer_name, job_name, project_code, start_date, end_date, sheet_row_num")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      ).then((r) => (Array.isArray(r?.data) ? r.data : [])).catch(() => []),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_contractor_entries")
          .select("id, outgoing_item_id, accounting_direct_cost_id, period_ym, external_app_id, amount, description, received_date, payment_date, status, is_placeholder, raw_block")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      ).then((r) => (Array.isArray(r?.data) ? r.data : [])).catch(() => []),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_outgoing_items")
          .select("id, name, section, sheet_row_num")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      ).then((r) => (Array.isArray(r?.data) ? r.data : [])).catch(() => []),
    ]);

    const { currencySymbol, currencyCode } = resolveCurrencyMeta(tki);
    const accountingTool = String(tki?.accounting_tool || "").trim();

    const result = classifyContractorRelatedExpenses({
      contractorName: cleanContractor,
      periodYm,
      monthLabel,
      windowMonths,
      outgoingItemUuid: String(outgoingItemUuid || "").trim(),
      excludeAppIds: boundedExcludeAppIds,
      accountingDirectCosts,
      jobExpenses,
      jobs,
      contractorEntries,
      outgoingItems,
      ignoredDirectCosts,
      accountingTool,
      currencySymbol,
      currencyCode,
      isSysAdmin,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error("get_contractor_related_expenses error:", err);
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: isSysAdmin
        ? (err?.message || "Failed to load related contractor expenses.")
        : sanitizeSpreadsheetTerms(err?.message || "Failed to load related contractor expenses."),
    });
  }
}
