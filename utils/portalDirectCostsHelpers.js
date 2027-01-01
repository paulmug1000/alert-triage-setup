import {
  isPlaceholderExpense,
  canonicalizeExpenseStatus,
  classifyExpenseCategory,
  getExpenseSourceTypeInfo,
  getTodayLocalIsoDate,
  isNoEndDateSentinel,
  normalizePeriodDirectCostOverridesMap,
  resolveFixedRetainerPeriodTargetDirectCosts,
} from "./helpers.js";
import { compileSearchQuery, matchesCompiledSearchQuery } from "./searchHelpers.js";
import { isContractorCategoryHeader } from "./contractorCategoriesHelpers.js";
import { buildIgnoredItemsLookup, findIgnoredAccountingItemMatch } from "./ignoredAccountingItemsHelpers.js";
import { resolveExpensePaymentDates, normalizeApPaymentRunConfig } from "./expensePaymentDateEngine.js";
import { normalizeExpenseCostCategory } from "./directCostCategoryHelper.js";
import { parseMoney, extractDirectCostVendorInfo } from "../services/deepDiveHelper.js";
import {
  parseInvoiceDateToYmd,
  formatInvoiceDateDdMmmYy,
  formatJobDateRangeLabel,
  addDaysToYmd,
  diffDaysBetweenYmd,
  getDefaultMonthBounds,
  computeCurrentFyBounds,
  resolveDateWindowBounds,
  isAllDatesActionFilter,
} from "./portalInvoicesHelpers.js";

export {
  parseInvoiceDateToYmd,
  formatInvoiceDateDdMmmYy,
  formatJobDateRangeLabel,
  addDaysToYmd,
  diffDaysBetweenYmd,
  computeCurrentFyBounds,
  resolveDateWindowBounds,
  isAllDatesActionFilter,
};

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FULL_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const MONTH_NAME_TO_NUM = {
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

export function formatYmFullMonthLabel(ymdOrYm) {
  const m = /^(\d{4})-(\d{2})/.exec(String(ymdOrYm || "").trim());
  if (!m) return "";
  const mo = parseInt(m[2], 10);
  if (mo < 1 || mo > 12) return "";
  return `${FULL_MONTHS[mo - 1]} ${m[1]}`;
}

function formatPeriodFullMonthRangeLabel_(startYmVal, rowInterval = 1) {
  const interval = Math.max(1, Number(rowInterval) || 1);
  const sYr = Math.floor(startYmVal / 12);
  const sMo = ((startYmVal % 12) + 12) % 12;
  if (interval <= 1) {
    return `${FULL_MONTHS[sMo]} ${sYr}`;
  }
  const endYmVal = startYmVal + interval - 1;
  const eYr = Math.floor(endYmVal / 12);
  const eMo = ((endYmVal % 12) + 12) % 12;
  if (sYr === eYr) {
    return `${FULL_MONTHS[sMo]}–${FULL_MONTHS[eMo]} ${sYr}`;
  }
  return `${FULL_MONTHS[sMo]} ${sYr}–${FULL_MONTHS[eMo]} ${eYr}`;
}

function parseTrailingMonthYearToYm_(jobName) {
  const raw = String(jobName || "").trim();
  const m = /[-–]\s*([A-Za-z]+)\s+(\d{4})\s*$/.exec(raw);
  if (!m) return "";
  const moNum = MONTH_NAME_TO_NUM[m[1].toLowerCase()];
  if (!moNum) return "";
  return `${m[2]}-${String(moNum).padStart(2, "0")}`;
}

export const ALLOWED_DIRECT_COST_FILTERS = Object.freeze([
  "all",
  "none",
  "received",
  "partPaid",
  "paid",
  "overdue",
  "overdueToReceive",
  "unassigned",
  "awaiting",
  "attention",
]);

export const ALLOWED_DIRECT_COST_SORTS = Object.freeze([
  "vendorAsc",
  "vendorDesc",
  "descriptionAsc",
  "descriptionDesc",
  "jobNameAsc",
  "jobNameDesc",
  "amountAsc",
  "amountDesc",
  "statusAsc",
  "statusDesc",
  "recDateAsc",
  "recDateDesc",
  "daysToPayAsc",
  "daysToPayDesc",
  "paymentDateAsc",
  "paymentDateDesc",
]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function normalizeDirectCostAppIdKey(appId) {
  return String(appId || "")
    .replace(/^['#]+/, "")
    .trim()
    .toLowerCase();
}

export function isAutoPlaceholderExpenseId(appId) {
  const s = String(appId || "").trim().toUpperCase();
  return s.startsWith("PLACE");
}

function isInternalAppIdText(str) {
  const s = String(str || "").replace(/^['#]+/, "").trim();
  if (!s) return true;
  if (/^(?:PLACE|MANUAL|UNRECON)[-_A-Z0-9]*$/i.test(s)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-L[a-zA-Z0-9_]+|-\d{1,3}|-part\d+)?$/i.test(s)) {
    return true;
  }
  return false;
}

function parseDaysNumber(rawDays, fallback = 30) {
  if (rawDays === null || rawDays === undefined || rawDays === "") return fallback;
  const cleaned = String(rawDays).replace(/[^\d.-]/g, "").trim();
  if (!cleaned) return fallback;
  const n = parseInt(cleaned, 10);
  if (!Number.isFinite(n) || n < 0 || n > 3650) return fallback;
  return n;
}

function parseYesNoVat(vatVal, defaultYes = true) {
  const s = String(vatVal ?? "").trim().toLowerCase();
  if (!s) return defaultYes;
  return s !== "no" && s !== "false" && s !== "0";
}

function resolveDisplayJobName(job) {
  const metaSeries = String(job?.varRetainerMeta?.seriesName || "").trim();
  if (metaSeries) return metaSeries;
  const raw = String(job?.jobName || "").trim();
  if (job?.isVariableRetainer) {
    return raw.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim() || raw;
  }
  return raw;
}

export function resolvePortalDirectCostCanonicalStatus({
  isPlaceholder = false,
  slotStatuses = [],
  acctStatus = "",
  amountPaid = 0,
  amountDue = 0,
  paidDate = "",
  isCreditNote = false,
  hasBalanceTranche = false,
} = {}) {
  const normalizedAcct = String(acctStatus || "").trim().toUpperCase();
  const normalizedSlots = (slotStatuses || [])
    .map((s) => canonicalizeExpenseStatus(s))
    .filter(Boolean);

  if (isPlaceholder) {
    if (normalizedSlots.some((s) => s === "Paid")) return "Paid";
    if (normalizedSlots.some((s) => s.toLowerCase().includes("part-paid"))) return "Part-paid";
    if (normalizedSlots.some((s) => s === "Received")) return "Received";
    return "None";
  }

  if (
    hasBalanceTranche ||
    normalizedSlots.some((s) => s.toLowerCase().includes("part-paid")) ||
    (!isCreditNote && Math.abs(Number(amountPaid) || 0) > 0.01 && Math.abs(Number(amountDue) || 0) > 0.01)
  ) {
    const allSlotsPaid =
      normalizedSlots.length > 0 &&
      normalizedSlots.every((s) => s === "Paid" || s.toLowerCase().includes("part-paid (paid)"));
    if (
      normalizedAcct === "PAID" ||
      (allSlotsPaid && Math.abs(Number(amountDue) || 0) <= 0.01 && !hasBalanceTranche)
    ) {
      return "Paid";
    }
    return "Part-paid";
  }

  if (
    normalizedAcct === "PAID" ||
    (Boolean(paidDate) && Math.abs(Number(amountDue) || 0) <= 0.01) ||
    normalizedSlots.some((s) => s === "Paid")
  ) {
    return "Paid";
  }

  if (
    normalizedAcct === "AUTHORISED" ||
    normalizedAcct === "AUTHORIZED" ||
    normalizedAcct === "SUBMITTED" ||
    normalizedAcct === "DRAFT" ||
    normalizedAcct === "OPEN" ||
    normalizedAcct === "AWAITING PAYMENT" ||
    normalizedAcct === "RECEIVED" ||
    normalizedSlots.some((s) => s === "Received") ||
    normalizedAcct !== ""
  ) {
    return "Received";
  }

  return normalizedSlots.length > 0 ? "Received" : "None";
}

function buildDirectCostLabels({
  matchedAcct = null,
  slotDesc = "",
  rawSlotVendor = "",
  isPlaceholder = false,
  isPassThrough = false,
}) {
  const acctSupplier = String(matchedAcct?.supplierName || "").trim();
  const acctDesc = String(matchedAcct?.description || "").trim();
  const acctLineSummary = String(matchedAcct?.lineSummary || "").trim();
  const acctRef = String(matchedAcct?.reference || "").trim();
  const acctAccountName = String(matchedAcct?.accountName || "").trim();
  const cleanSlotDesc = String(slotDesc || "").trim();

  // When legacy/grid ingestion copied combined "Supplier (Bill desc)" into both supplier_name and description,
  // let extractDirectCostVendorInfo split the trailing "(...)" cleanly rather than treating the whole string as vendor.
  const isDuplicatedCombinedSupplier = Boolean(
    acctSupplier &&
    acctDesc &&
    acctSupplier.toLowerCase() === acctDesc.toLowerCase() &&
    /^.+\s*\([^()]+\)$/.test(acctSupplier)
  );
  const explicitVendorInput = (isDuplicatedCombinedSupplier ? "" : acctSupplier) || rawSlotVendor;

  const vendorInfo = extractDirectCostVendorInfo(
    {
      vendor: explicitVendorInput,
      desc: cleanSlotDesc || acctDesc,
      costType: isPassThrough ? "pass_through" : (matchedAcct?.costType || ""),
    },
    isPassThrough
  );

  let supplier = vendorInfo.hasVendor ? vendorInfo.vendor : "";
  if (isInternalAppIdText(supplier)) supplier = "";
  if (isPlaceholder && /^placeholder(?:\s+entry)?$/i.test(supplier)) supplier = "";

  if (isPlaceholder) {
    const isGenericAutoPlaceholderDesc =
      !cleanSlotDesc ||
      /^placeholder(?:\s+entry)?(?:\s*-\s*(?:auto|manual|project\s+direct\s+cost|retainer\s+direct\s+cost))?$/i.test(cleanSlotDesc) ||
      isInternalAppIdText(cleanSlotDesc);
    const meaningfulDesc = isGenericAutoPlaceholderDesc ? "" : cleanSlotDesc;
    return {
      supplier,
      displayDescription: meaningfulDesc || "Placeholder cost",
      secondaryDescription: "",
      reference: "",
      lineSummary: "",
      accountName: "",
    };
  }

  let primaryDesc =
    acctLineSummary ||
    vendorInfo.billDesc ||
    (cleanSlotDesc && cleanSlotDesc.toLowerCase() !== supplier.toLowerCase() ? cleanSlotDesc : "") ||
    (acctDesc && acctDesc.toLowerCase() !== supplier.toLowerCase() ? acctDesc : "") ||
    acctRef ||
    acctAccountName ||
    "";

  if (isInternalAppIdText(primaryDesc)) primaryDesc = acctRef || acctAccountName || "";

  let secondaryDesc = "";
  if (acctRef && primaryDesc && acctRef.toLowerCase() !== primaryDesc.toLowerCase() && !isInternalAppIdText(acctRef)) {
    secondaryDesc = acctRef;
  } else if (
    acctAccountName &&
    primaryDesc &&
    acctAccountName.toLowerCase() !== primaryDesc.toLowerCase() &&
    !isInternalAppIdText(acctAccountName)
  ) {
    secondaryDesc = acctAccountName;
  }

  if (!supplier && primaryDesc) {
    // Keep supplier clean when only a description/vendor string exists on manual items
    supplier = cleanSlotDesc || acctDesc || "";
    if (isInternalAppIdText(supplier)) supplier = "";
  }

  return {
    supplier,
    displayDescription: primaryDesc || (supplier ? "" : "Direct cost"),
    secondaryDescription: secondaryDesc,
    reference: isInternalAppIdText(acctRef) ? "" : acctRef,
    lineSummary: acctLineSummary,
    accountName: acctAccountName,
  };
}

/**
 * Assembles the unified, deduplicated Portal Direct Costs list from Confirmed jobs,
 * Pipeline jobs (real non-placeholder bills only), and relational `accounting_direct_costs`
 * (including unassigned bills matching the tenant's direct costs mode and excluding bills
 * already assigned to Monthly Contractors rows on Outgoings).
 */
export function assembleUnifiedPortalDirectCosts({
  confirmedJobs = [],
  pipelineJobs = [],
  accountingDirectCosts = [],
  outgoingsAppIdSet = new Set(),
  directCostsMode = "Pass-through",
  contractorCategories = [],
  passThroughCategories = [],
  excludeDeleted = true,
  tenantVatRate = 0.2,
  tenantCurrencyCode = "GBP",
  thousandsSeparator = ",",
  todayYmd = getTodayLocalIsoDate(),
  pulseStartYmd = "",
  ignoredDirectCosts = [],
  apPaymentRunConfig = null,
  stalePushDays = null,
} = {}) {
  const normalizedApRunCfg = normalizeApPaymentRunConfig(apPaymentRunConfig);
  const cleanToday = parseInvoiceDateToYmd(todayYmd) || getTodayLocalIsoDate();
  const cleanPulseStart = parseInvoiceDateToYmd(pulseStartYmd);
  const baseCurrency = String(tenantCurrencyCode || "GBP").trim().toUpperCase() || "GBP";
  const safeVatRate = Number.isFinite(Number(tenantVatRate)) ? Math.max(0, Number(tenantVatRate)) : 0.2;
  const ignoredDcLookup = buildIgnoredItemsLookup(ignoredDirectCosts, "direct_cost");
  const effMode =
    String(directCostsMode || "Pass-through").trim().toLowerCase().includes("pass")
      ? "Pass-through"
      : "Contractors";
  const isPassThroughMode = effMode === "Pass-through";

  const outgoingsKeys = new Set();
  if (outgoingsAppIdSet instanceof Set || Array.isArray(outgoingsAppIdSet)) {
    for (const k of outgoingsAppIdSet) {
      const norm = normalizeDirectCostAppIdKey(k);
      if (norm) outgoingsKeys.add(norm);
    }
  }

  // 1. Index accounting direct costs (skipping VOIDED / DELETED when configured)
  const visibleAcctRows = [];
  const acctById = new Map();
  const acctByAppIdKey = new Map();

  for (const rawAcct of accountingDirectCosts || []) {
    if (!rawAcct) continue;
    const upperSt = String(rawAcct.status || "").trim().toUpperCase();
    if (excludeDeleted && (upperSt === "VOIDED" || upperSt === "DELETED")) continue;

    const cleanExtId = String(rawAcct.externalId ?? rawAcct.external_id ?? "").replace(/^['#]+/, "").trim();
    const normKey = normalizeDirectCostAppIdKey(cleanExtId);

    const normRec = {
      ...rawAcct,
      id: rawAcct.id || null,
      externalId: cleanExtId,
      appIdKey: normKey,
      costType: rawAcct.costType ?? rawAcct.cost_type ?? "",
      sourceType: String(rawAcct.sourceType ?? rawAcct.source_type ?? "").trim(),
      supplierName: String(rawAcct.supplierName ?? rawAcct.supplier_name ?? "").trim(),
      description: String(rawAcct.description ?? "").trim(),
      accountCode: String(rawAcct.accountCode ?? rawAcct.account_code ?? "").trim(),
      accountName: String(rawAcct.accountName ?? rawAcct.account_name ?? "").trim(),
      txnDate: rawAcct.txnDate ?? rawAcct.txn_date ?? "",
      dueDate: rawAcct.dueDate ?? rawAcct.due_date ?? "",
      paidDate: rawAcct.paidDate ?? rawAcct.paid_date ?? "",
      reference: String(rawAcct.reference ?? "").trim(),
      currencyCode: String(rawAcct.currencyCode ?? rawAcct.currency_code ?? baseCurrency).trim().toUpperCase() || baseCurrency,
      currencyRate: Number(rawAcct.currencyRate ?? rawAcct.currency_rate ?? 1) || 1,
      status: String(rawAcct.status ?? "").trim(),
      netAmountGbp: Number(rawAcct.netAmountGbp ?? rawAcct.net_amount ?? 0) || 0,
      vatAmountGbp: Number(rawAcct.vatAmountGbp ?? rawAcct.vat_amount ?? 0) || 0,
      grossAmountGbp: Number(rawAcct.grossAmountGbp ?? rawAcct.gross_amount ?? 0) || 0,
      amountPaidGbp: Number(rawAcct.amountPaidGbp ?? rawAcct.amount_paid ?? 0) || 0,
      amountDueGbp: Number(rawAcct.amountDueGbp ?? rawAcct.amount_due ?? 0) || 0,
      nativeNetAmount: Number(rawAcct.nativeNetAmount ?? rawAcct.net_amount ?? 0) || 0,
      nativeGrossAmount: Number(rawAcct.nativeGrossAmount ?? rawAcct.gross_amount ?? 0) || 0,
      lineSummary: String(rawAcct.lineSummary || "").trim(),
      lineCount: Number(rawAcct.lineCount || 0),
      billLines: Array.isArray(rawAcct.billLines) ? rawAcct.billLines : [],
      overridePaymentDate: String(rawAcct.overridePaymentDate ?? rawAcct.override_payment_date ?? "").trim(),
      overrideNote: String(rawAcct.overrideNote ?? rawAcct.override_note ?? "").trim(),
      overrideStatus: String(rawAcct.overrideStatus ?? rawAcct.override_status ?? "").trim(),
      isCreditNote: Boolean(rawAcct.isCreditNote),
    };

    visibleAcctRows.push(normRec);
    if (normRec.id) acctById.set(String(normRec.id), normRec);
    if (normKey && !acctByAppIdKey.has(normKey)) acctByAppIdKey.set(normKey, normRec);
  }

  const matchedAcctIds = new Set();
  const matchedAppKeys = new Set();
  const realCostGroups = new Map();
  const placeholderItems = [];
  const jobCostStatsMap = new Map(); // jobStatsKey -> { committedDirectCosts, siblingIds }

  const getAcctGroupKey = (acct, fallbackAppKey = "") => {
    if (acct?.id) return `acct:${acct.id}`;
    if (acct?.appIdKey) return `appid:${acct.appIdKey}`;
    return `appid:${fallbackAppKey}`;
  };

  // Precompute Variable Retainer series full date bounds (matching PortalInvoicesView)
  const varSeriesRowsMap = new Map();
  for (const job of confirmedJobs || []) {
    if (!job?.isVariableRetainer) continue;
    const sKey = `${String(job.client || "").trim().toLowerCase()}|||${resolveDisplayJobName(job).toLowerCase()}`;
    if (!varSeriesRowsMap.has(sKey)) varSeriesRowsMap.set(sKey, []);
    varSeriesRowsMap.get(sKey).push(job);
  }
  const varSeriesBoundsMap = new Map();
  for (const [sKey, mList] of varSeriesRowsMap.entries()) {
    const sorted = [...mList].sort((a, b) => {
      const ya = parseInvoiceDateToYmd(a.startDate);
      const yb = parseInvoiceDateToYmd(b.startDate);
      if (ya && yb && ya !== yb) return ya < yb ? -1 : 1;
      if (ya && !yb) return -1;
      if (!ya && yb) return 1;
      return (a.rowNumber || 0) - (b.rowNumber || 0);
    });
    const firstM = sorted[0];
    const lastM = sorted[sorted.length - 1];
    const meta = lastM.varRetainerMeta || firstM.varRetainerMeta || {};
    const seriesStartDate = parseInvoiceDateToYmd(firstM.startDate);
    const seriesNoEndDate = Boolean(
      meta.noEndDate ||
      isNoEndDateSentinel(meta.endDate) ||
      (!meta.endDate && (lastM.noEndDate || isNoEndDateSentinel(lastM.endDate)))
    );
    const seriesEndDate = seriesNoEndDate
      ? "No end date"
      : (parseInvoiceDateToYmd(meta.endDate) || parseInvoiceDateToYmd(lastM.endDate));
    varSeriesBoundsMap.set(sKey, {
      startDate: seriesStartDate,
      endDate: seriesEndDate,
      noEndDate: seriesNoEndDate,
    });
  }

  let manualSeq = 0;

  const processJobList = (jobs, isPipeline) => {
    for (const job of jobs || []) {
      if (!job) continue;
      const rawExps = Array.isArray(job.directExpenses) ? job.directExpenses : [];
      const jStatsKey = String(job.jobUuid || job.id || `${job.type}:${job.rowNumber}:${job.jobName}`);
      let committedDirectCosts = 0;
      const committedByRowOffset = new Map();

      for (let slotIdx = 0; slotIdx < rawExps.length; slotIdx++) {
        const exp = rawExps[slotIdx];
        if (!exp) continue;

        const rawDesc = String(exp.desc ?? exp.description ?? "").trim();
        const rawAppId = String(exp.appId || "").replace(/^['#]+/, "").trim();
        const rawStatus = canonicalizeExpenseStatus(exp.status || "");
        const slotAmt = parseMoney(exp.amount, thousandsSeparator) || 0;
        const slotRecYmd = parseInvoiceDateToYmd(exp.recDate || exp.sendDate || exp.date);
        const slotDaysRaw = exp.days !== null && exp.days !== undefined && String(exp.days).trim() !== ""
          ? parseDaysNumber(exp.days, null)
          : null;
        const slotDays = slotDaysRaw;
        const slotVatYes = parseYesNoVat(exp.vat, true);

        const isPlaceholder =
          typeof exp.isPlaceholder === "boolean" && !rawAppId
            ? exp.isPlaceholder
            : isPlaceholderExpense(rawAppId, rawDesc, rawStatus);

        // Pipeline jobs: ONLY include real bills (exclude placeholders / blank slots)
        if (isPipeline && isPlaceholder) {
          continue;
        }

        // Skip completely empty slots on Confirmed jobs
        if (!rawDesc && !rawAppId && Math.abs(slotAmt) < 0.005 && !slotRecYmd) {
          continue;
        }

        const parentRowNumForSlot = Number(job.rowNumber) || 0;
        const childRowNumForSlot = Number(exp.childRowNum) || 0;
        const derivedRowOffset =
          exp.rowOffset !== null && exp.rowOffset !== undefined && exp.rowOffset !== "" && Number.isFinite(Number(exp.rowOffset))
            ? Number(exp.rowOffset)
            : (exp.isChild && childRowNumForSlot > parentRowNumForSlot && parentRowNumForSlot > 0
              ? childRowNumForSlot - parentRowNumForSlot
              : null);

        if (!isPlaceholder && rawStatus.toLowerCase() !== "draft") {
          committedDirectCosts = round2(committedDirectCosts + slotAmt);
          const slotRowOff = derivedRowOffset !== null ? derivedRowOffset : 0;
          committedByRowOffset.set(slotRowOff, round2((committedByRowOffset.get(slotRowOff) || 0) + slotAmt));
        }

        const rawSlotCostCat = String(exp.costCategory ?? exp.cost_category ?? exp.field_notes?._costCategory ?? exp.cell_notes?._costCategory ?? "").trim();
        const slotRecord = {
          slotIndex: slotIdx,
          desc: rawDesc,
          amount: slotAmt,
          vat: slotVatYes ? "Yes" : "No",
          recDate: slotRecYmd,
          days: slotDays,
          status: rawStatus || "None",
          appId: rawAppId,
          vendor: String(exp.vendor || "").trim(),
          costType: String(exp.costType || "").trim(),
          ...(rawSlotCostCat ? { costCategory: normalizeExpenseCostCategory(rawSlotCostCat) } : {}),
          slotOverridePaymentDate: String(exp.overridePaymentDate || exp.override_payment_date || "").trim(),
          slotOverrideNote: String(exp.overrideNote || exp.override_note || "").trim(),
          slotOverrideStatus: String(exp.overrideStatus || exp.override_status || "").trim(),
          isChild: Boolean(exp.isChild),
          ...(childRowNumForSlot > 0 ? { childRowNum: childRowNumForSlot } : {}),
          rowOffset: derivedRowOffset,
          expenseUuid: exp.expenseUuid || null,
          accountingDirectCostId: exp.accountingDirectCostId || null,
        };

        if (isPlaceholder) {
          placeholderItems.push({ job, slot: slotRecord });
          continue;
        }

        const normKey = normalizeDirectCostAppIdKey(rawAppId);
        const matchedAcct =
          (exp.accountingDirectCostId && acctById.get(String(exp.accountingDirectCostId))) ||
          (normKey ? acctByAppIdKey.get(normKey) : null) ||
          null;

        if (matchedAcct) {
          if (matchedAcct.id) matchedAcctIds.add(String(matchedAcct.id));
          if (matchedAcct.appIdKey) matchedAppKeys.add(matchedAcct.appIdKey);
        }
        if (normKey) matchedAppKeys.add(normKey);

        const groupKey = matchedAcct
          ? getAcctGroupKey(matchedAcct, normKey)
          : normKey
            ? `appid:${normKey}`
            : `manual:${jStatsKey}:${slotIdx}:${manualSeq++}`;

        if (!realCostGroups.has(groupKey)) {
          realCostGroups.set(groupKey, {
            id: groupKey,
            matchedAcct: matchedAcct || null,
            rawAppIds: new Set(),
            jobEntriesMap: new Map(),
            slotStatuses: [],
            hasBalanceTranche: false,
            firstRecDate: "",
            firstDays: null,
            balanceDays: null,
            primaryExpenseUuid: null,
            slotVendor: "",
          });
        }

        const grp = realCostGroups.get(groupKey);
        if (matchedAcct && !grp.matchedAcct) grp.matchedAcct = matchedAcct;
        if (rawAppId) grp.rawAppIds.add(rawAppId);
        if (rawStatus) grp.slotStatuses.push(rawStatus);
        if (rawStatus.toLowerCase().includes("balance")) {
          grp.hasBalanceTranche = true;
          grp.balanceDays = slotDays;
        }
        if (slotRecYmd && !grp.firstRecDate) grp.firstRecDate = slotRecYmd;
        if (grp.firstDays === null) grp.firstDays = slotDays;
        if (!grp.primaryExpenseUuid && slotRecord.expenseUuid) grp.primaryExpenseUuid = slotRecord.expenseUuid;
        if (!grp.slotVendor && slotRecord.vendor) grp.slotVendor = slotRecord.vendor;

        if (!grp.jobEntriesMap.has(jStatsKey)) {
          grp.jobEntriesMap.set(jStatsKey, {
            job,
            slots: [],
            allocatedNetAmount: 0,
            paidSlotAmount: 0,
            balanceSlotAmount: 0,
          });
        }
        const je = grp.jobEntriesMap.get(jStatsKey);
        je.slots.push(slotRecord);
        je.allocatedNetAmount = round2(je.allocatedNetAmount + slotAmt);
        if (rawStatus.toLowerCase().includes("balance")) {
          je.balanceSlotAmount = round2(je.balanceSlotAmount + slotAmt);
        } else if (rawStatus.toLowerCase().includes("part-paid") || rawStatus === "Paid") {
          je.paidSlotAmount = round2(je.paidSlotAmount + slotAmt);
        }
      }

      jobCostStatsMap.set(jStatsKey, {
        committedDirectCosts,
        committedByRowOffset,
        siblingIds: [],
      });
    }
  };

  processJobList(confirmedJobs, false);
  processJobList(pipelineJobs, true);

  const unifiedRows = [];
  const contractorOnlyUnassignedRows = [];
  const seriesSiblingMap = new Map();

  // Precompute per-month Variable Retainer budget/committed summaries for month-grouped views
  const varSeriesPeriodByYmMap = new Map();
  for (const [sKey, mList] of varSeriesRowsMap.entries()) {
    const byYm = new Map();
    const sorted = [...mList].sort((a, b) => {
      const ya = parseInvoiceDateToYmd(a.startDate);
      const yb = parseInvoiceDateToYmd(b.startDate);
      if (ya && yb && ya !== yb) return ya < yb ? -1 : 1;
      return (a.rowNumber || 0) - (b.rowNumber || 0);
    });
    for (const m of sorted) {
      const ymd = parseInvoiceDateToYmd(m.startDate);
      const ym = (ymd ? ymd.slice(0, 7) : "") || parseTrailingMonthYearToYm_(m.jobName);
      if (!ym) continue;
      const mDc = Number.isFinite(Number(m.dcNum))
        ? Number(m.dcNum)
        : (parseMoney(m.directCosts, thousandsSeparator) || 0);
      const hasMetaBaseDc =
        m.varRetainerMeta?.baseDC !== undefined &&
        m.varRetainerMeta?.baseDC !== null &&
        Number.isFinite(Number(m.varRetainerMeta.baseDC));
      const baseDc = round2(hasMetaBaseDc ? Number(m.varRetainerMeta.baseDC) : mDc);
      const isOverridden = Boolean(
        m.varRetainerMeta?.overrideDc || (hasMetaBaseDc && Math.abs(mDc - baseDc) > 0.005)
      );
      const mStatsKey = String(m.jobUuid || m.id || `${m.type}:${m.rowNumber}:${m.jobName}`);
      const mCommitted = round2(jobCostStatsMap.get(mStatsKey)?.committedDirectCosts || 0);
      if (byYm.has(ym)) {
        const prev = byYm.get(ym);
        prev.basePeriodBudget = round2(prev.basePeriodBudget + baseDc);
        prev.effectivePeriodBudget = round2(prev.effectivePeriodBudget + mDc);
        prev.periodCommittedDirectCosts = round2(prev.periodCommittedDirectCosts + mCommitted);
        prev.periodRemainingBudget = round2(prev.effectivePeriodBudget - prev.periodCommittedDirectCosts);
        prev.isPeriodOverridden = prev.isPeriodOverridden || isOverridden;
      } else {
        const yrMo = /^(\d{4})-(\d{2})$/.exec(ym);
        const shortLabel = yrMo ? `${SHORT_MONTHS[parseInt(yrMo[2], 10) - 1]} ${yrMo[1]}` : ym;
        byYm.set(ym, {
          isVariableRetainerPeriod: true,
          periodYm: ym,
          periodLabel: shortLabel,
          periodFullLabel: formatYmFullMonthLabel(ym) || shortLabel,
          basePeriodBudget: baseDc,
          effectivePeriodBudget: round2(mDc),
          isPeriodOverridden: isOverridden,
          periodCommittedDirectCosts: mCommitted,
          periodRemainingBudget: round2(mDc - mCommitted),
        });
      }
    }
    varSeriesPeriodByYmMap.set(
      sKey,
      [...byYm.values()].sort((a, b) => a.periodYm.localeCompare(b.periodYm))
    );
  }

  const SHORT_MONTHS_PERIOD = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const currentMonthYm = cleanToday.slice(0, 7);

  const formatRetainerToDateRangeLabel_ = (firstLabel, lastLabel) => {
    const startPart = String(firstLabel || "").split("–")[0].trim();
    const endPart = String(lastLabel || "").split("–").pop().trim();
    if (!startPart || startPart === endPart) return startPart || endPart;
    const m1 = /^([A-Za-z]{3})\s+(\d{4})$/.exec(startPart);
    const m2 = /^([A-Za-z]{3})\s+(\d{4})$/.exec(endPart);
    if (m1 && m2 && m1[2] === m2[2]) {
      return `${m1[1]}–${m2[1]} ${m1[2]}`;
    }
    return `${startPart}–${endPart}`;
  };

  const formatYmMonthLabel_ = (ymdOrYm) => {
    const m = /^(\d{4})-(\d{2})/.exec(String(ymdOrYm || "").trim());
    if (!m) return "";
    const mo = parseInt(m[2], 10);
    if (mo < 1 || mo > 12) return "";
    return `${SHORT_MONTHS_PERIOD[mo - 1]} ${m[1]}`;
  };

  const buildFixedRetainerPeriodSummaries_ = (job, baseMonthlyDc, committedByRowOffset) => {
    const isFixedRet =
      String(job.projectRetainer || "").toLowerCase().includes("retainer") &&
      !job.isVariableRetainer &&
      !job.isVariableRetainerSeries;
    if (!isFixedRet || String(job.type || "Confirmed") !== "Confirmed") return null;

    const rawInvs = Array.isArray(job.invoices) ? job.invoices : [];
    const childRowNums = Array.isArray(job.childRowNumbers) ? job.childRowNumbers : [];
    const rawExps = Array.isArray(job.directExpenses) ? job.directExpenses : [];
    const overridesMap = normalizePeriodDirectCostOverridesMap(job.periodDirectCostOverrides);
    const parentRowNum = Number(job.rowNumber) || 0;

    // Determine all child period rowOffsets (1..N)
    const offsetSet = new Set();
    for (let i = 0; i < childRowNums.length; i++) {
      const diff = Number(childRowNums[i]) - parentRowNum;
      offsetSet.add(Number.isInteger(diff) && diff >= 1 ? diff : i + 1);
    }
    for (const inv of rawInvs) {
      if (inv?.isChild && Number(inv.childRowNum) > parentRowNum && parentRowNum > 0) {
        offsetSet.add(Number(inv.childRowNum) - parentRowNum);
      }
    }
    for (const ex of rawExps) {
      if (Number.isInteger(Number(ex?.rowOffset)) && Number(ex.rowOffset) >= 1) {
        offsetSet.add(Number(ex.rowOffset));
      }
    }
    for (const ov of Object.values(overridesMap)) {
      if (Number.isInteger(Number(ov?.rowOffset)) && Number(ov.rowOffset) >= 1) {
        offsetSet.add(Number(ov.rowOffset));
      }
    }
    if (offsetSet.size === 0 && (rawInvs.length > 0 || rawExps.length > 0)) {
      offsetSet.add(0);
    }

    const sortedOffsets = [...offsetSet].sort((a, b) => a - b);
    if (sortedOffsets.length === 0) return null;

    const startYmd = parseInvoiceDateToYmd(job.startDate);
    const startMatch = startYmd ? /^(\d{4})-(\d{2})-/.exec(startYmd) : null;
    const baseYmVal = startMatch
      ? parseInt(startMatch[1], 10) * 12 + (parseInt(startMatch[2], 10) - 1)
      : null;
    const revNum = Number.isFinite(Number(job.revNum)) ? Number(job.revNum) : (parseMoney(job.revenue, thousandsSeparator) || 0);

    const periodSummaries = [];
    let cumMonths = 0;
    for (let idx = 0; idx < sortedOffsets.length; idx++) {
      const rOff = sortedOffsets[idx];
      const pIdx = rOff === 0 ? 0 : rOff - 1;
      const periodInv = rawInvs.find((inv) => {
        if (!inv) return false;
        if (rOff === 0) return !inv.isChild;
        if (inv.isChild && parentRowNum > 0 && Number(inv.childRowNum) - parentRowNum === rOff) return true;
        return false;
      }) || rawInvs[idx] || null;
      const invAmt = periodInv ? (parseMoney(periodInv.amount, thousandsSeparator) || 0) : 0;
      const invRech = periodInv ? (parseMoney(periodInv.ofWhichRechgd, thousandsSeparator) || 0) : 0;
      const netInv = Math.max(0, invAmt - invRech);
      const rowInterval = revNum > 0 && netInv > 0 ? Math.max(1, Math.round(netInv / revNum)) : 1;

      let periodYm = "";
      let periodLabel = rOff === 0 ? "Period 1" : `Period ${rOff}`;
      let periodFullLabel = periodLabel;
      if (baseYmVal !== null) {
        const sYmVal = baseYmVal + cumMonths;
        const eYmVal = sYmVal + rowInterval - 1;
        cumMonths += rowInterval;
        const sYr = Math.floor(sYmVal / 12);
        const sMo = ((sYmVal % 12) + 12) % 12;
        const eYr = Math.floor(eYmVal / 12);
        const eMo = ((eYmVal % 12) + 12) % 12;
        periodYm = `${sYr}-${String(sMo + 1).padStart(2, "0")}`;
        periodLabel =
          rowInterval > 1
            ? `${SHORT_MONTHS_PERIOD[sMo]} ${sYr}–${SHORT_MONTHS_PERIOD[eMo]} ${eYr}`
            : `${SHORT_MONTHS_PERIOD[sMo]} ${sYr}`;
        periodFullLabel = formatPeriodFullMonthRangeLabel_(sYmVal, rowInterval);
      } else {
        cumMonths += rowInterval;
      }

      const ovEntry = job.periodDirectCostOverrides?.[String(pIdx)] || null;
      const hasActiveInv = Boolean(periodInv && invAmt > 0);
      const target = resolveFixedRetainerPeriodTargetDirectCosts({
        baseMonthlyDirectCosts: baseMonthlyDc,
        rowInterval,
        hasActivePeriodInvoice: hasActiveInv,
        jobExtraFields: Object.keys(overridesMap).length > 0 ? { _periodDirectCostOverrides: overridesMap } : null,
        periodIndex: pIdx,
        rowOffset: rOff,
        periodYm: ovEntry?.ym || periodYm,
      });

      const periodCommitted = round2(committedByRowOffset?.get(rOff) || 0);
      periodSummaries.push({
        periodIndex: pIdx,
        rowOffset: rOff,
        periodYm: ovEntry?.ym || periodYm,
        periodLabel,
        periodFullLabel,
        retainerPeriodId: ovEntry?.retainerPeriodId || null,
        rowInterval,
        basePeriodBudget: target.baseTargetDirectCosts,
        effectivePeriodBudget: target.targetDirectCosts,
        isPeriodOverridden: target.isOverridden,
        periodCommittedDirectCosts: periodCommitted,
        periodRemainingBudget: round2(target.targetDirectCosts - periodCommitted),
      });
    }
    return periodSummaries;
  };

  const attachJobSummary = (je) => {
    const { job } = je;
    const jStatsKey = String(job.jobUuid || job.id || `${job.type}:${job.rowNumber}:${job.jobName}`);
    const rawMonthlyDc = Number.isFinite(Number(job.dcNum))
      ? Number(job.dcNum)
      : (parseMoney(job.directCosts, thousandsSeparator) || 0);
    const stats = jobCostStatsMap.get(jStatsKey) || { committedDirectCosts: 0, committedByRowOffset: new Map() };
    const isFixedRetainer =
      String(job.projectRetainer || "").toLowerCase().includes("retainer") &&
      !job.isVariableRetainer &&
      !job.isVariableRetainerSeries;
    const fixedRetainerPeriods = buildFixedRetainerPeriodSummaries_(job, rawMonthlyDc, stats.committedByRowOffset);
    const dcNum =
      fixedRetainerPeriods && fixedRetainerPeriods.length > 0
        ? round2(fixedRetainerPeriods.reduce((sum, p) => sum + (p.effectivePeriodBudget || 0), 0))
        : rawMonthlyDc;
    const remainingBudget = round2(dcNum - stats.committedDirectCosts);
    const firstSlotRowOffset =
      je.slots && je.slots.length > 0 && je.slots[0]?.rowOffset !== null && je.slots[0]?.rowOffset !== undefined && Number.isFinite(Number(je.slots[0]?.rowOffset))
        ? Number(je.slots[0].rowOffset)
        : null;
    const firstSlotRecYm = je.slots?.[0]?.recDate ? String(je.slots[0].recDate).slice(0, 7) : "";
    let matchedPeriodSummary = fixedRetainerPeriods
      ? (firstSlotRowOffset !== null
          ? fixedRetainerPeriods.find((p) => p.rowOffset === firstSlotRowOffset) || null
          : null) ||
        (/^\d{4}-\d{2}$/.test(firstSlotRecYm)
          ? fixedRetainerPeriods.find((p) => p.periodYm === firstSlotRecYm) || null
          : null) ||
        (fixedRetainerPeriods.length === 1 ? fixedRetainerPeriods[0] : null)
      : null;

    const jobMonthStartYmd = parseInvoiceDateToYmd(job.startDate);
    const seriesKey = job.isVariableRetainer
      ? `${String(job.client || "").trim().toLowerCase()}|||${resolveDisplayJobName(job).toLowerCase()}`
      : "";
    const seriesBounds = seriesKey ? varSeriesBoundsMap.get(seriesKey) : null;
    const varSeriesPeriods = seriesKey ? varSeriesPeriodByYmMap.get(seriesKey) || null : null;
    const startDate = seriesBounds ? seriesBounds.startDate : jobMonthStartYmd;
    const noEndDate = seriesBounds
      ? seriesBounds.noEndDate
      : Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate));
    const endDate = noEndDate
      ? "No end date"
      : (seriesBounds ? seriesBounds.endDate : parseInvoiceDateToYmd(job.endDate));
    const dateRangeLabel = formatJobDateRangeLabel({ startDate, endDate, noEndDate });

    let varPeriodLabel = "";
    let linkedPeriodYm = "";
    let linkedMonthFullLabel = "";
    let retainerToDateSummary = null;
    if (isFixedRetainer && fixedRetainerPeriods && fixedRetainerPeriods.length > 0) {
      const elapsedPeriods = fixedRetainerPeriods.filter(
        (p) => p.periodYm && /^\d{4}-\d{2}$/.test(p.periodYm) && p.periodYm <= currentMonthYm
      );
      if (elapsedPeriods.length > 0) {
        const budgetToDate = round2(elapsedPeriods.reduce((s, p) => s + (p.effectivePeriodBudget || 0), 0));
        const committedToDate = round2(elapsedPeriods.reduce((s, p) => s + (p.periodCommittedDirectCosts || 0), 0));
        retainerToDateSummary = {
          periodCount: elapsedPeriods.length,
          monthCount: elapsedPeriods.reduce((s, p) => s + Math.max(1, Number(p.rowInterval) || 1), 0),
          rangeLabel: formatRetainerToDateRangeLabel_(
            elapsedPeriods[0].periodLabel,
            elapsedPeriods[elapsedPeriods.length - 1].periodLabel
          ),
          budgetToDate,
          committedToDate,
          remainingToDate: round2(budgetToDate - committedToDate),
        };
      }
      linkedPeriodYm = matchedPeriodSummary?.periodYm || (/^\d{4}-\d{2}$/.test(firstSlotRecYm) ? firstSlotRecYm : "");
      if (Array.isArray(je.slots) && je.slots.length > 1) {
        const distinctLabels = [];
        for (const sl of je.slots) {
          const slOff =
            sl?.rowOffset !== null && sl?.rowOffset !== undefined && Number.isFinite(Number(sl?.rowOffset))
              ? Number(sl.rowOffset)
              : null;
          const slYm = sl?.recDate ? String(sl.recDate).slice(0, 7) : "";
          const slMatched =
            (slOff !== null ? fixedRetainerPeriods.find((p) => p.rowOffset === slOff) || null : null) ||
            (/^\d{4}-\d{2}$/.test(slYm) ? fixedRetainerPeriods.find((p) => p.periodYm === slYm) || null : null);
          const lbl = slMatched?.periodFullLabel || formatYmFullMonthLabel(slYm);
          if (lbl && !distinctLabels.includes(lbl)) distinctLabels.push(lbl);
        }
        linkedMonthFullLabel = distinctLabels.length > 0
          ? distinctLabels.join(", ")
          : (matchedPeriodSummary?.periodFullLabel || formatYmFullMonthLabel(firstSlotRecYm));
      } else {
        linkedMonthFullLabel = matchedPeriodSummary?.periodFullLabel || formatYmFullMonthLabel(firstSlotRecYm);
      }
    } else if (isFixedRetainer) {
      linkedPeriodYm = (/^\d{4}-\d{2}$/.test(firstSlotRecYm) ? firstSlotRecYm : "") || (jobMonthStartYmd ? jobMonthStartYmd.slice(0, 7) : "");
      linkedMonthFullLabel = formatYmFullMonthLabel(linkedPeriodYm);
    } else if (job.isVariableRetainer && String(job.type || "Confirmed") === "Confirmed") {
      const varYm = (jobMonthStartYmd ? jobMonthStartYmd.slice(0, 7) : "") || parseTrailingMonthYearToYm_(job.jobName);
      varPeriodLabel = formatYmMonthLabel_(varYm || jobMonthStartYmd);
      if (varYm) {
        linkedPeriodYm = varYm;
        linkedMonthFullLabel = formatYmFullMonthLabel(varYm) || varPeriodLabel;
        const hasMetaBaseDc =
          job.varRetainerMeta?.baseDC !== undefined &&
          job.varRetainerMeta?.baseDC !== null &&
          Number.isFinite(Number(job.varRetainerMeta.baseDC));
        const varBaseDc = round2(hasMetaBaseDc ? Number(job.varRetainerMeta.baseDC) : rawMonthlyDc);
        const varIsOverridden = Boolean(
          job.varRetainerMeta?.overrideDc || (hasMetaBaseDc && Math.abs(rawMonthlyDc - varBaseDc) > 0.005)
        );
        matchedPeriodSummary = /** @type {any} */ ({
          isVariableRetainerPeriod: true,
          periodYm: varYm,
          periodLabel: varPeriodLabel || varYm,
          periodFullLabel: formatYmFullMonthLabel(varYm) || varPeriodLabel || varYm,
          basePeriodBudget: varBaseDc,
          effectivePeriodBudget: round2(rawMonthlyDc),
          isPeriodOverridden: varIsOverridden,
          periodCommittedDirectCosts: round2(stats.committedDirectCosts),
          periodRemainingBudget: round2(rawMonthlyDc - stats.committedDirectCosts),
        });
      }
      const siblings = [...(varSeriesRowsMap.get(seriesKey) || [job])].sort((a, b) => {
        const ya = parseInvoiceDateToYmd(a.startDate);
        const yb = parseInvoiceDateToYmd(b.startDate);
        if (ya && yb && ya !== yb) return ya < yb ? -1 : 1;
        return (a.rowNumber || 0) - (b.rowNumber || 0);
      });
      const elapsedMonths = siblings.filter((m) => {
        const ymd = parseInvoiceDateToYmd(m.startDate);
        return ymd && ymd.slice(0, 7) <= currentMonthYm;
      });
      if (elapsedMonths.length > 0) {
        const firstLabel = formatYmMonthLabel_(parseInvoiceDateToYmd(elapsedMonths[0].startDate));
        const lastLabel = formatYmMonthLabel_(parseInvoiceDateToYmd(elapsedMonths[elapsedMonths.length - 1].startDate));
        let budgetToDate = 0;
        let committedToDate = 0;
        for (const m of elapsedMonths) {
          const mBudget = Number.isFinite(Number(m.dcNum))
            ? Number(m.dcNum)
            : (parseMoney(m.directCosts, thousandsSeparator) || 0);
          const mStatsKey = String(m.jobUuid || m.id || `${m.type}:${m.rowNumber}:${m.jobName}`);
          const mCommitted = jobCostStatsMap.get(mStatsKey)?.committedDirectCosts || 0;
          budgetToDate += mBudget;
          committedToDate += mCommitted;
        }
        budgetToDate = round2(budgetToDate);
        committedToDate = round2(committedToDate);
        retainerToDateSummary = {
          periodCount: elapsedMonths.length,
          monthCount: elapsedMonths.length,
          rangeLabel: formatRetainerToDateRangeLabel_(firstLabel, lastLabel),
          budgetToDate,
          committedToDate,
          remainingToDate: round2(budgetToDate - committedToDate),
        };
      }
    } else if (job.isVariableRetainer) {
      const varYm = (jobMonthStartYmd ? jobMonthStartYmd.slice(0, 7) : "") || parseTrailingMonthYearToYm_(job.jobName);
      if (varYm) {
        linkedPeriodYm = varYm;
        linkedMonthFullLabel = formatYmFullMonthLabel(varYm);
      }
    }

    return {
      jobId: job.id || jStatsKey,
      statsKey: jStatsKey,
      seriesKey,
      jobUuid: job.jobUuid || null,
      retainerSeriesId: job.retainerSeriesId || null,
      rowNumber: job.rowNumber ?? null,
      type: job.type || "Confirmed",
      client: job.client || "",
      jobName: String(job.jobName || "").trim(),
      displayJobName: resolveDisplayJobName(job),
      projectRetainer: job.projectRetainer || "Project",
      isFixedRetainer,
      isVariableRetainer: Boolean(job.isVariableRetainer),
      projectCode: job.projectCode || "",
      startDate,
      endDate,
      noEndDate,
      dateRangeLabel,
      vat: job.vat || "Yes",
      monthlyDcNum: rawMonthlyDc,
      dcNum,
      ...(fixedRetainerPeriods ? { fixedRetainerPeriods } : {}),
      ...(varSeriesPeriods ? { varSeriesPeriods } : {}),
      ...(matchedPeriodSummary ? { matchedPeriodSummary } : {}),
      ...(varPeriodLabel ? { varPeriodLabel } : {}),
      ...(linkedPeriodYm ? { linkedPeriodYm } : {}),
      ...(linkedMonthFullLabel ? { linkedMonthFullLabel } : {}),
      ...(retainerToDateSummary ? { retainerToDateSummary } : {}),
      committedDirectCosts: stats.committedDirectCosts,
      remainingBudget,
      allocatedNetAmount: je.allocatedNetAmount,
      paidSlotAmount: je.paidSlotAmount,
      balanceSlotAmount: je.balanceSlotAmount,
      slots: je.slots,
    };
  };

  const finalizeDirectCostRow = ({
    id,
    matchedAcct,
    rawAppId,
    isPlaceholder,
    isAutoPlaceholderFlag,
    isUnassigned,
    jobEntries,
    slotStatuses,
    hasBalanceTranche,
    slotRecDate,
    slotDays,
    balanceDays,
    primaryExpenseUuid,
    slotDesc = "",
    slotVendor = "",
    targetArr = null,
  }) => {
    const attachedJobs = (jobEntries || []).map(attachJobSummary);
    const isMultiJobSplit = attachedJobs.length > 1;
    const cleanAppId = String(matchedAcct?.externalId || rawAppId || "").replace(/^['#]+/, "").trim();

    const currencyCode = String(matchedAcct?.currencyCode || baseCurrency).toUpperCase();
    const currencyRate = Number(matchedAcct?.currencyRate || 1) > 0 ? Number(matchedAcct?.currencyRate || 1) : 1;
    const isForeignCurrency = Boolean(matchedAcct && currencyCode !== baseCurrency && currencyRate !== 1);

    const slotTotalNet = round2(attachedJobs.reduce((s, aj) => s + (aj.allocatedNetAmount || 0), 0));

    let netAmount = 0;
    let vatAmount = 0;
    let grossAmount = 0;
    let vatEstimated = false;
    let nativeNetAmount = 0;
    let nativeGrossAmount = 0;
    let acctPaidGross = 0;
    let acctDueGross = 0;

    if (matchedAcct) {
      const subBase = round2(Number(matchedAcct.netAmountGbp ?? 0));
      const taxBase = round2(Number(matchedAcct.vatAmountGbp ?? 0));
      const totBase = round2(Number(matchedAcct.grossAmountGbp ?? 0));
      netAmount = subBase !== 0 ? subBase : round2(totBase - taxBase);
      vatAmount = taxBase;
      grossAmount = totBase !== 0 ? totBase : round2(netAmount + vatAmount);
      nativeNetAmount = round2(Number(matchedAcct.nativeNetAmount ?? netAmount));
      nativeGrossAmount = round2(Number(matchedAcct.nativeGrossAmount ?? grossAmount));
      acctPaidGross = round2(Number(matchedAcct.amountPaidGbp ?? 0));
      acctDueGross = round2(Number(matchedAcct.amountDueGbp ?? 0));
    } else {
      netAmount = slotTotalNet;
      vatAmount = round2(
        attachedJobs.reduce((sum, aj) => {
          const allNoVat = (aj.slots || []).length > 0 && (aj.slots || []).every((sl) => String(sl.vat || "Yes").toLowerCase() === "no");
          return sum + (allNoVat ? 0 : (aj.allocatedNetAmount || 0) * safeVatRate);
        }, 0)
      );
      grossAmount = round2(netAmount + vatAmount);
      nativeNetAmount = netAmount;
      nativeGrossAmount = grossAmount;
      vatEstimated = true;
    }

    const isCreditNote = Boolean(
      !isPlaceholder &&
      (matchedAcct?.isCreditNote ||
        String(matchedAcct?.costType || "").toUpperCase().includes("CREDIT") ||
        netAmount < -0.005 ||
        grossAmount < -0.005)
    );

    const acctRecYmd = parseInvoiceDateToYmd(matchedAcct?.txnDate);
    const acctDueYmd = parseInvoiceDateToYmd(matchedAcct?.dueDate);
    const acctPaidYmd = parseInvoiceDateToYmd(matchedAcct?.paidDate);

    const status = resolvePortalDirectCostCanonicalStatus({
      isPlaceholder,
      slotStatuses,
      acctStatus: matchedAcct?.status || "",
      amountPaid: acctPaidGross,
      amountDue: acctDueGross,
      paidDate: acctPaidYmd,
      isCreditNote,
      hasBalanceTranche,
    });

    let paidNetAmount = 0;
    let balanceNetAmount = netAmount;
    let paidGrossAmount = 0;
    let balanceGrossAmount = grossAmount;

    if (isCreditNote) {
      if (status === "Paid") {
        paidNetAmount = netAmount;
        balanceNetAmount = 0;
        paidGrossAmount = grossAmount;
        balanceGrossAmount = 0;
      } else if (
        matchedAcct &&
        Math.abs(grossAmount) > 0.01 &&
        Math.abs(acctPaidGross) > 0.01 &&
        Math.abs(acctDueGross) > 0.01
      ) {
        const ratio = Math.min(1, Math.max(0, Math.abs(acctPaidGross) / Math.abs(grossAmount)));
        paidGrossAmount = -Math.abs(acctPaidGross);
        balanceGrossAmount = round2(grossAmount - paidGrossAmount);
        paidNetAmount = round2(netAmount * ratio);
        balanceNetAmount = round2(netAmount - paidNetAmount);
      } else {
        paidNetAmount = 0;
        balanceNetAmount = netAmount;
        paidGrossAmount = 0;
        balanceGrossAmount = grossAmount;
      }
    } else if (status === "Paid") {
      paidNetAmount = netAmount;
      balanceNetAmount = 0;
      paidGrossAmount = grossAmount;
      balanceGrossAmount = 0;
    } else if (status === "Part-paid") {
      const slotPaidSum = round2(attachedJobs.reduce((s, aj) => s + (aj.paidSlotAmount || 0), 0));
      const slotBalSum = round2(attachedJobs.reduce((s, aj) => s + (aj.balanceSlotAmount || 0), 0));
      if (matchedAcct && Math.abs(grossAmount) > 0.01 && acctPaidGross > 0) {
        const ratio = Math.min(1, Math.max(0, acctPaidGross / grossAmount));
        paidGrossAmount = acctPaidGross;
        balanceGrossAmount = round2(Math.max(0, grossAmount - acctPaidGross));
        paidNetAmount = round2(netAmount * ratio);
        balanceNetAmount = round2(Math.max(0, netAmount - paidNetAmount));
      } else if (slotPaidSum > 0 && Math.abs(slotPaidSum + slotBalSum - netAmount) <= 0.05) {
        paidNetAmount = slotPaidSum;
        balanceNetAmount = round2(Math.max(0, netAmount - slotPaidSum));
        const ratio = netAmount > 0 ? paidNetAmount / netAmount : 0;
        paidGrossAmount = round2(grossAmount * ratio);
        balanceGrossAmount = round2(Math.max(0, grossAmount - paidGrossAmount));
      } else if (slotPaidSum > 0) {
        paidNetAmount = Math.min(netAmount, slotPaidSum);
        balanceNetAmount = round2(Math.max(0, netAmount - paidNetAmount));
        const ratio = netAmount > 0 ? paidNetAmount / netAmount : 0;
        paidGrossAmount = round2(grossAmount * ratio);
        balanceGrossAmount = round2(Math.max(0, grossAmount - paidGrossAmount));
      }
    }

    const percentPaid =
      status === "Paid"
        ? 100
        : netAmount > 0.005
          ? Math.min(100, Math.max(0, round2((paidNetAmount / netAmount) * 100)))
          : 0;

    const recDate = acctRecYmd || slotRecDate || "";
    const isPrePulse = Boolean(cleanPulseStart && recDate && recDate < cleanPulseStart);
    const isWithinPassThroughLookback = (() => {
      if (!isPrePulse || !isPassThroughMode || !isUnassigned || !cleanPulseStart || !recDate) return false;
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(cleanPulseStart);
      if (!m) return false;
      const d = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 4, parseInt(m[3], 10)));
      const floorYmd = d.toISOString().slice(0, 10);
      return recDate >= floorYmd;
    })();
    const effectiveTermsDays = (() => {
      if (hasBalanceTranche && balanceDays !== null) return balanceDays;
      if (slotDays !== null && slotDays !== undefined) return slotDays;
      if (recDate && acctDueYmd) {
        const diff = diffDaysBetweenYmd(recDate, acctDueYmd);
        if (diff !== null && diff >= 0 && diff <= 365) return diff;
      }
      return 30;
    })();

    let daysToPay = effectiveTermsDays;
    let paymentDate = "";
    let paymentDateKind = "";

    if (status === "Paid") {
      if (acctPaidYmd) {
        paymentDate = acctPaidYmd;
        paymentDateKind = "actual";
        const actualDays = recDate ? diffDaysBetweenYmd(recDate, acctPaidYmd) : null;
        if (actualDays !== null && actualDays >= 0) {
          daysToPay = actualDays;
        }
      } else if (recDate) {
        paymentDate = addDaysToYmd(recDate, effectiveTermsDays);
        paymentDateKind = "actual";
      }
    } else {
      if (attachedJobs.length > 0 && recDate) {
        paymentDate = addDaysToYmd(recDate, effectiveTermsDays);
        paymentDateKind = "due";
      } else if (acctDueYmd) {
        paymentDate = acctDueYmd;
        paymentDateKind = "due";
      } else if (recDate) {
        paymentDate = addDaysToYmd(recDate, effectiveTermsDays);
        paymentDateKind = "due";
      }
    }

    const termsDueDate = acctDueYmd || (recDate ? addDaysToYmd(recDate, effectiveTermsDays) : "");
    const slotOverrideDate = String(
      matchedAcct?.overridePaymentDate ||
        attachedJobs.find((aj) => aj?.slotOverridePaymentDate)?.slotOverridePaymentDate ||
        ""
    ).trim();
    const slotOverrideNote = String(
      matchedAcct?.overrideNote ||
        attachedJobs.find((aj) => aj?.slotOverrideNote)?.slotOverrideNote ||
        ""
    ).trim();
    const slotOverrideStatus = String(
      matchedAcct?.overrideStatus ||
        attachedJobs.find((aj) => aj?.slotOverrideStatus)?.slotOverrideStatus ||
        ""
    ).trim();
    let paymentDateSource = status === "Paid" ? "actual" : "terms";
    let hasActiveOverride = false;
    let hasLapsedOverride = false;
    let overrideStatusOut = slotOverrideStatus;
    let isOverdue = false;
    let overdueDays = 0;

    const shouldApplyApTiming =
      status !== "Paid" &&
      (Boolean(slotOverrideDate) || normalizedApRunCfg.mode !== "terms");

    if (shouldApplyApTiming) {
      const resolvedAp = resolveExpensePaymentDates({
        status,
        isCreditNote,
        receivedDateYmd: recDate,
        termsDueDateYmd: termsDueDate,
        termsDays: effectiveTermsDays,
        acctDueDateYmd: acctDueYmd,
        acctPaidDateYmd: acctPaidYmd,
        defaultDaysToPay: effectiveTermsDays,
        apPaymentRunConfig: normalizedApRunCfg,
        overridePaymentDateYmd: slotOverrideDate,
        overrideNote: slotOverrideNote,
        overrideStatus: slotOverrideStatus,
        todayYmd: cleanToday,
        rollPastDueToFuture: true,
        existingDaysToPay: effectiveTermsDays,
        hasAttachedSlot: attachedJobs.length > 0,
        ...(stalePushDays !== null && stalePushDays !== undefined ? { stalePushDays } : {}),
      });
      paymentDate = resolvedAp.effectivePaymentDateYmd || paymentDate;
      daysToPay = resolvedAp.effectiveDaysToPay;
      paymentDateSource = resolvedAp.paymentDateSource;
      overrideStatusOut = resolvedAp.overrideStatus;
      hasActiveOverride = resolvedAp.hasActiveOverride;
      hasLapsedOverride = resolvedAp.hasLapsedOverride;
      isOverdue = resolvedAp.isOverdue;
      overdueDays = resolvedAp.overdueDays;
    } else if (!isCreditNote && (status === "Received" || status === "Part-paid") && paymentDate && paymentDate < cleanToday) {
      const diff = diffDaysBetweenYmd(paymentDate, cleanToday);
      if (diff !== null && diff > 0) {
        isOverdue = true;
        overdueDays = diff;
      }
    }

    let isOverdueToReceive = false;
    let overdueToReceiveDays = 0;
    if (!isCreditNote && status === "None" && recDate && recDate < cleanToday) {
      const diff = diffDaysBetweenYmd(recDate, cleanToday);
      if (diff !== null && diff > 0) {
        isOverdueToReceive = true;
        overdueToReceiveDays = diff;
      }
    }

    const labelParts = buildDirectCostLabels({
      matchedAcct,
      slotDesc,
      rawSlotVendor: slotVendor,
      isPlaceholder,
      isPassThrough: isPassThroughMode,
    });

    const sourceType = String(matchedAcct?.sourceType || "").trim();
    const sourceTypeInfo = sourceType ? getExpenseSourceTypeInfo(sourceType) : null;
    const jobNamesJoined = attachedJobs.map((aj) => aj.displayJobName || aj.jobName).filter(Boolean).join(", ");
    const rowSearchText = [
      isPlaceholder ? (isAutoPlaceholderFlag ? "placeholder - auto" : "placeholder - manual") : "",
      labelParts.supplier,
      labelParts.displayDescription,
      labelParts.secondaryDescription,
      labelParts.reference,
      labelParts.accountName,
      slotDesc,
      jobNamesJoined,
      ...attachedJobs.flatMap((aj) => [aj.client, aj.jobName, aj.dateRangeLabel || "", aj.projectCode]),
      isUnassigned ? (isPrePulse ? "pre-pulse" : "unassigned") : (isPrePulse ? "pre-pulse" : ""),
      isCreditNote ? "credit note" : "",
      sourceTypeInfo?.isNonBill ? `${sourceTypeInfo.label} not a bill` : "",
      status === "None" ? "not received" : "",
      hasActiveOverride ? "custom" : "",
      hasLapsedOverride ? "missed" : "",
      slotOverrideNote,
      status,
      currencyCode,
      String(netAmount),
      String(grossAmount),
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();

    const rowObj = {
      id,
      appId: cleanAppId,
      appIdKey: normalizeDirectCostAppIdKey(cleanAppId),
      isPlaceholder: Boolean(isPlaceholder),
      isAutoPlaceholder: Boolean(isAutoPlaceholderFlag),
      isUnassigned: Boolean(isUnassigned),
      isPrePulse,
      isWithinPassThroughLookback,
      isCreditNote,
      sourceType,
      isMultiJobSplit,
      hasAccountingMatch: Boolean(matchedAcct),
      accountingDirectCostId: matchedAcct?.id || null,
      primaryExpenseUuid: primaryExpenseUuid || null,
      supplier: labelParts.supplier,
      displayDescription: labelParts.displayDescription,
      secondaryDescription: labelParts.secondaryDescription,
      rawDescription: String(matchedAcct?.description || slotDesc || "").trim(),
      reference: labelParts.reference,
      lineSummary: labelParts.lineSummary,
      lineCount: Number(matchedAcct?.lineCount || 0),
      billLines: Array.isArray(matchedAcct?.billLines) ? matchedAcct.billLines : [],
      accountName: labelParts.accountName,
      accountingStatus: String(matchedAcct?.status || "").trim(),
      netAmount,
      vatAmount,
      grossAmount,
      vatEstimated,
      paidNetAmount,
      balanceNetAmount,
      paidGrossAmount,
      balanceGrossAmount,
      percentPaid,
      currencyCode,
      currencyRate,
      isForeignCurrency,
      nativeNetAmount,
      nativeGrossAmount,
      status,
      recDate,
      daysToPay,
      termsDays: effectiveTermsDays,
      paymentDate,
      paymentDateKind,
      paymentDateSource,
      termsDueDate,
      overridePaymentDate: slotOverrideDate,
      overrideNote: slotOverrideNote,
      overrideStatus: overrideStatusOut,
      hasActiveOverride,
      hasLapsedOverride,
      dueDate: acctDueYmd,
      paidDate: acctPaidYmd,
      isOverdue,
      overdueDays,
      isOverdueToReceive,
      overdueToReceiveDays,
      attachedJobs,
      costCategory: (() => {
        const slotCats = new Set(
          (jobEntries || []).flatMap((je) => (je?.slots || []).map((sl) => (sl?.costCategory ? normalizeExpenseCostCategory(sl.costCategory) : "")).filter(Boolean))
        );
        if (slotCats.has("contractor") && slotCats.has("passthrough")) return "both";
        if (slotCats.has("passthrough")) return "passthrough";
        if (slotCats.has("contractor")) return "contractor";
        if (matchedAcct) {
          const cls = classifyExpenseCategory(matchedAcct.accountName, contractorCategories, passThroughCategories, isPassThroughMode ? "Pass-through" : "Contractors");
          return cls.expenseCategoryType === "passthrough" ? "passthrough" : "contractor";
        }
        return isPassThroughMode ? "passthrough" : "contractor";
      })(),
      siblingItemIdsByJob: {},
      _searchText: rowSearchText,
    };

    const dest = Array.isArray(targetArr) ? targetArr : unifiedRows;
    dest.push(rowObj);

    if (dest === unifiedRows) {
      for (const aj of attachedJobs) {
        const stats = jobCostStatsMap.get(aj.statsKey);
        if (stats && !stats.siblingIds.includes(rowObj.id)) {
          stats.siblingIds.push(rowObj.id);
        }
        if (aj.seriesKey) {
          if (!seriesSiblingMap.has(aj.seriesKey)) seriesSiblingMap.set(aj.seriesKey, []);
          const list = seriesSiblingMap.get(aj.seriesKey);
          if (!list.includes(rowObj.id)) list.push(rowObj.id);
        }
      }
    }
  };

  // Emit grouped real job-linked direct costs
  for (const grp of realCostGroups.values()) {
    const firstJe = Array.from(grp.jobEntriesMap.values())[0];
    const firstSlotDesc = firstJe?.slots?.[0]?.desc || "";
    const rawAppFallback = Array.from(grp.rawAppIds)[0] || "";
    finalizeDirectCostRow({
      id: grp.id,
      matchedAcct: grp.matchedAcct,
      rawAppId: rawAppFallback,
      isPlaceholder: false,
      isAutoPlaceholderFlag: false,
      isUnassigned: false,
      jobEntries: Array.from(grp.jobEntriesMap.values()),
      slotStatuses: grp.slotStatuses,
      hasBalanceTranche: grp.hasBalanceTranche,
      slotRecDate: grp.firstRecDate,
      slotDays: grp.firstDays,
      balanceDays: grp.balanceDays,
      primaryExpenseUuid: grp.primaryExpenseUuid,
      slotDesc: firstSlotDesc,
      slotVendor: grp.slotVendor,
    });
  }

  // Disambiguate generic placeholder direct-cost rows on the same job without hiding or merging any slots
  const SHORT_MONTHS_DC = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const isGenericPlaceholderSlotDesc_ = (d) => {
    const clean = String(d || "").trim();
    return (
      !clean ||
      /^placeholder(?:\s+entry)?(?:\s*-\s*(?:auto|manual|project\s+direct\s+cost|retainer\s+direct\s+cost))?$/i.test(clean) ||
      isInternalAppIdText(clean)
    );
  };
  const placeholderGroupsByJob = new Map();
  for (let i = 0; i < placeholderItems.length; i++) {
    const { job, slot } = placeholderItems[i];
    if (!isGenericPlaceholderSlotDesc_(slot.desc)) continue;
    const gKey = String(job.jobUuid || job.id || `${job.type}:${job.rowNumber}:${job.jobName}`);
    if (!placeholderGroupsByJob.has(gKey)) placeholderGroupsByJob.set(gKey, []);
    placeholderGroupsByJob.get(gKey).push({ idx: i, job, slot });
  }
  const placeholderLabelOverrides = new Map();
  for (const entries of placeholderGroupsByJob.values()) {
    const sampleJob = entries[0].job;
    const isFixedRet =
      String(sampleJob.projectRetainer || "").toLowerCase().includes("retainer") &&
      !sampleJob.isVariableRetainer &&
      !sampleJob.isVariableRetainerSeries;
    if (entries.length < 2 && !(isFixedRet && entries[0].slot.rowOffset >= 1)) continue;
    const startYmd = isFixedRet ? parseInvoiceDateToYmd(sampleJob.startDate) : "";
    const startMatch = startYmd ? /^(\d{4})-(\d{2})-/.exec(startYmd) : null;
    if (isFixedRet && startMatch) {
      const baseYm = parseInt(startMatch[1], 10) * 12 + (parseInt(startMatch[2], 10) - 1);
      entries.forEach((entry, pos) => {
        const off = entry.slot.rowOffset !== null && entry.slot.rowOffset >= 1 ? entry.slot.rowOffset - 1 : pos;
        const ymVal = baseYm + off;
        const yr = Math.floor(ymVal / 12);
        const mo = ((ymVal % 12) + 12) % 12;
        placeholderLabelOverrides.set(entry.idx, `Placeholder cost (${SHORT_MONTHS_DC[mo]} ${yr})`);
      });
    } else {
      entries.forEach((entry, pos) => {
        placeholderLabelOverrides.set(entry.idx, `Placeholder cost (tranche ${pos + 1} of ${entries.length})`);
      });
    }
  }

  // Emit placeholder direct-cost slots from Confirmed jobs
  for (let i = 0; i < placeholderItems.length; i++) {
    const { job, slot } = placeholderItems[i];
    const jStatsKey = String(job.jobUuid || job.id || `${job.type}:${job.rowNumber}:${job.jobName}`);
    const phId = `ph:${slot.expenseUuid || `${jStatsKey}:${slot.slotIndex}`}:${i}`;
    const isAutoPh = isAutoPlaceholderExpenseId(slot.appId);
    const labelOverride = placeholderLabelOverrides.get(i) || "";

    finalizeDirectCostRow({
      id: phId,
      matchedAcct: null,
      rawAppId: slot.appId,
      isPlaceholder: true,
      isAutoPlaceholderFlag: isAutoPh,
      isUnassigned: false,
      jobEntries: [
        {
          job,
          slots: [slot],
          allocatedNetAmount: slot.amount,
          paidSlotAmount: 0,
          balanceSlotAmount: slot.amount,
        },
      ],
      slotStatuses: [slot.status],
      hasBalanceTranche: false,
      slotRecDate: slot.recDate,
      slotDays: slot.days,
      balanceDays: null,
      primaryExpenseUuid: slot.expenseUuid,
      slotDesc: labelOverride || slot.desc || "",
      slotVendor: slot.vendor || "",
    });
  }

  // Emit unassigned accounting direct cost bills
  for (const acct of visibleAcctRows) {
    if (acct.id && matchedAcctIds.has(String(acct.id))) continue;
    if (acct.appIdKey && matchedAppKeys.has(acct.appIdKey)) continue;
    // Exclude bills already assigned to Monthly contractor rows on Outgoings
    if (acct.appIdKey && outgoingsKeys.has(acct.appIdKey)) continue;
    // Suppress permanently ignored direct cost bills from unassigned inbox & KPIs
    if (findIgnoredAccountingItemMatch(ignoredDcLookup, acct)) continue;

    // In Pass-through mode, route pass-through bills to main items and contractor-category bills to unassignedContractorItems
    let targetArr = unifiedRows;
    if (isPassThroughMode) {
      const hasCategoryRules =
        (contractorCategories && contractorCategories.length > 0) ||
        (passThroughCategories && passThroughCategories.length > 0);
      if (hasCategoryRules) {
        const cls = classifyExpenseCategory(
          acct.accountName,
          contractorCategories,
          passThroughCategories,
          "Pass-through"
        );
        if (cls.expenseCategoryType !== "passthrough") {
          targetArr = contractorOnlyUnassignedRows;
        }
      } else if (String(acct.costType || "").trim().toLowerCase() === "contractor") {
        targetArr = contractorOnlyUnassignedRows;
      }
    }

    finalizeDirectCostRow({
      id: `unassigned:${acct.id || acct.appIdKey || (targetArr === unifiedRows ? unifiedRows.length : contractorOnlyUnassignedRows.length)}`,
      matchedAcct: acct,
      rawAppId: acct.externalId,
      isPlaceholder: false,
      isAutoPlaceholderFlag: false,
      isUnassigned: true,
      jobEntries: [],
      slotStatuses: [],
      hasBalanceTranche: false,
      slotRecDate: "",
      slotDays: null,
      balanceDays: null,
      primaryExpenseUuid: null,
      targetArr,
    });
  }

  for (const row of unifiedRows) {
    for (const aj of row.attachedJobs) {
      const seriesList = aj.seriesKey ? seriesSiblingMap.get(aj.seriesKey) : null;
      const directList = jobCostStatsMap.get(aj.statsKey)?.siblingIds || [];
      row.siblingItemIdsByJob[aj.jobId] = seriesList && seriesList.length > 0 ? seriesList : directList;
    }
  }

  const jobEntriesCount = unifiedRows.filter((r) => !r.isUnassigned && r.attachedJobs.length > 0).length;
  const jobContractorEntriesCount = unifiedRows.filter(
    (r) => !r.isUnassigned && r.attachedJobs.length > 0 && String(r.costCategory || "contractor").toLowerCase() !== "passthrough"
  ).length;
  const unassignedCount = unifiedRows.filter((r) => Boolean(r.isUnassigned)).length;
  const hasPrePulseItems = unifiedRows.some((r) => Boolean(r.isPrePulse));

  return {
    items: unifiedRows,
    unassignedContractorItems: isPassThroughMode
      ? contractorOnlyUnassignedRows
      : unifiedRows.filter((r) => Boolean(r.isUnassigned)),
    jobEntriesCount,
    jobContractorEntriesCount,
    unassignedCount,
    hasPrePulseItems,
  };
}

export function computePortalDirectCostsKpis(
  items = [],
  {
    period = "thisMonth",
    from = "",
    to = "",
    fyStartYmd = "",
    fyEndYmd = "",
    todayYmd = getTodayLocalIsoDate(),
    includePrePulse = false,
  } = {}
) {
  const b = getDefaultMonthBounds(todayYmd);
  const windowBounds = resolveDateWindowBounds({ period, from, to, fyStartYmd, fyEndYmd, todayYmd: b.todayYmd });

  const card1UsePeriod = Boolean(windowBounds.isBounded && period !== "thisMonth");
  const card1From = card1UsePeriod ? windowBounds.fromYmd : b.monthStartYmd;
  const card1To = card1UsePeriod ? windowBounds.toYmd : b.monthEndYmd;

  let realNet = 0;
  let realGross = 0;
  let realCount = 0;
  let placeholderNet = 0;
  let placeholderGross = 0;
  let placeholderCount = 0;

  let awaitingNet = 0;
  let awaitingGross = 0;
  let awaitingCount = 0;

  let overdueNet = 0;
  let overdueGross = 0;
  let overdueCount = 0;
  let oldestOverdueDays = 0;

  let overdueToReceiveNet = 0;
  let overdueToReceiveCount = 0;
  let unassignedNet = 0;
  let unassignedCount = 0;

  for (const item of items || []) {
    if (!item) continue;
    if (!includePrePulse && item.isPrePulse) continue;

    if (item.recDate && (!card1From || item.recDate >= card1From) && (!card1To || item.recDate <= card1To)) {
      if (item.status === "Received" || item.status === "Part-paid" || item.status === "Paid") {
        realNet = round2(realNet + (Number(item.netAmount) || 0));
        realGross = round2(realGross + (Number(item.grossAmount) || 0));
        realCount++;
      } else if (item.status === "None") {
        placeholderNet = round2(placeholderNet + (Number(item.netAmount) || 0));
        placeholderGross = round2(placeholderGross + (Number(item.grossAmount) || 0));
        placeholderCount++;
      }
    }

    if (!item.isCreditNote && (item.status === "Received" || item.status === "Part-paid")) {
      const balNet = Number(item.balanceNetAmount ?? item.netAmount) || 0;
      const balGross = Number(item.balanceGrossAmount ?? item.grossAmount) || 0;
      if (balNet > 0.005 || balGross > 0.005) {
        awaitingNet = round2(awaitingNet + balNet);
        awaitingGross = round2(awaitingGross + balGross);
        awaitingCount++;
      }
    }

    if (item.isOverdue) {
      overdueNet = round2(overdueNet + (Number(item.balanceNetAmount ?? item.netAmount) || 0));
      overdueGross = round2(overdueGross + (Number(item.balanceGrossAmount ?? item.grossAmount) || 0));
      overdueCount++;
      if ((Number(item.overdueDays) || 0) > oldestOverdueDays) {
        oldestOverdueDays = Number(item.overdueDays) || 0;
      }
    }

    if (item.isOverdueToReceive) {
      overdueToReceiveNet = round2(overdueToReceiveNet + (Number(item.netAmount) || 0));
      overdueToReceiveCount++;
    }
    if (item.isUnassigned && !item.isPrePulse) {
      unassignedNet = round2(unassignedNet + (Number(item.netAmount) || 0));
      unassignedCount++;
    }
  }

  return {
    periodSpend: {
      title: card1UsePeriod ? "Costs in period" : "Costs this month",
      subtitle: card1UsePeriod
        ? windowBounds.label
        : `${SHORT_MONTHS[parseInt(b.monthStartYmd.split("-")[1], 10) - 1]} ${b.monthStartYmd.slice(0, 4)}`,
      netAmount: round2(realNet + placeholderNet),
      grossAmount: round2(realGross + placeholderGross),
      count: realCount + placeholderCount,
      billedNet: realNet,
      billedGross: realGross,
      billedCount: realCount,
      placeholderNet,
      placeholderGross,
      placeholderCount,
      totalCount: realCount + placeholderCount,
      fromYmd: card1From,
      toYmd: card1To,
    },
    awaitingPayment: {
      title: "Awaiting payment",
      netAmount: awaitingNet,
      grossAmount: awaitingGross,
      count: awaitingCount,
    },
    overdue: {
      title: "Overdue",
      netAmount: overdueNet,
      grossAmount: overdueGross,
      count: overdueCount,
      oldestDays: oldestOverdueDays,
    },
    needsAttention: {
      title: "Needs attention",
      overdueToReceiveCount,
      overdueToReceiveNet,
      unassignedCount,
      unassignedNet,
      totalCount: overdueToReceiveCount + unassignedCount,
    },
  };
}

export function matchesPortalDirectCostFilter(item, filter = "all") {
  if (!item) return false;
  switch (filter) {
    case "none":
      return item.status === "None";
    case "received":
      return item.status === "Received";
    case "partPaid":
      return item.status === "Part-paid";
    case "paid":
      return item.status === "Paid";
    case "overdue":
      return Boolean(item.isOverdue);
    case "overdueToReceive":
      return Boolean(item.isOverdueToReceive);
    case "unassigned":
      return Boolean(item.isUnassigned && !item.isPrePulse);
    case "awaiting":
      return Boolean(!item.isCreditNote && (item.status === "Received" || item.status === "Part-paid"));
    case "attention":
      return Boolean(item.isOverdueToReceive || (item.isUnassigned && !item.isPrePulse));
    case "all":
    default:
      return true;
  }
}

export function isAllDatesDirectCostFilter(filter) {
  const f = String(filter || "");
  return f === "overdue" || f === "overdueToReceive" || f === "unassigned" || f === "awaiting" || f === "attention" || isAllDatesActionFilter(f);
}

export function comparePortalDirectCosts(a, b, sort = "recDateAsc") {
  const dir = sort.endsWith("Desc") ? -1 : 1;
  const col = sort.replace(/(Asc|Desc)$/, "");

  const cmpStr = (sa, sb) => String(sa || "").localeCompare(String(sb || ""), undefined, { sensitivity: "base", numeric: true });
  const cmpNum = (na, nb) => (Number(na) || 0) - (Number(nb) || 0);
  const cmpDate = (da, db) => {
    if (!da && !db) return 0;
    if (!da) return 1;
    if (!db) return -1;
    return da < db ? -1 : da > db ? 1 : 0;
  };

  let res = 0;
  switch (col) {
    case "vendor":
      res = cmpStr(a.supplier || a.displayDescription, b.supplier || b.displayDescription) * dir;
      break;
    case "description":
      res = cmpStr(a.displayDescription || a.reference, b.displayDescription || b.reference) * dir;
      break;
    case "jobName": {
      const ja = a.isUnassigned ? "zzz_unassigned" : a.attachedJobs.map((j) => j.displayJobName || j.jobName).join(", ");
      const jb = b.isUnassigned ? "zzz_unassigned" : b.attachedJobs.map((j) => j.displayJobName || j.jobName).join(", ");
      res = cmpStr(ja, jb) * dir;
      break;
    }
    case "amount":
      res = cmpNum(a.netAmount, b.netAmount) * dir;
      break;
    case "status": {
      const rank = { Overdue: 0, "Part-paid": 1, Received: 2, None: 3, Paid: 4 };
      const ra = a.isOverdue ? rank.Overdue : (rank[a.status] ?? 9);
      const rb = b.isOverdue ? rank.Overdue : (rank[b.status] ?? 9);
      res = (ra - rb) * dir;
      break;
    }
    case "daysToPay":
      res = cmpNum(a.daysToPay, b.daysToPay) * dir;
      break;
    case "paymentDate": {
      const dRes = cmpDate(a.paymentDate, b.paymentDate);
      res = (!a.paymentDate || !b.paymentDate) ? dRes : dRes * dir;
      break;
    }
    case "recDate":
    default: {
      const dRes = cmpDate(a.recDate, b.recDate);
      res = (!a.recDate || !b.recDate) ? dRes : dRes * dir;
      break;
    }
  }

  if (res !== 0) return res;
  const tieDate = cmpDate(a.recDate, b.recDate);
  if (tieDate !== 0) return tieDate;
  return cmpStr(a.supplier || a.displayDescription, b.supplier || b.displayDescription);
}

function matchesRecDateRange(recDateYmd, fromYmd, toYmd) {
  if (!fromYmd && !toYmd) return true;
  if (!recDateYmd) return true;
  if (fromYmd && recDateYmd < fromYmd) return false;
  if (toYmd && recDateYmd > toYmd) return false;
  return true;
}

export function filterAndSortPortalDirectCosts(
  items = [],
  {
    filter = "all",
    period = "thisMonth",
    from = "",
    to = "",
    q = "",
    sort = "recDateAsc",
    fyStartYmd = "",
    fyEndYmd = "",
    todayYmd = getTodayLocalIsoDate(),
    includePrePulse = false,
  } = {}
) {
  const widenAllDates = isAllDatesDirectCostFilter(filter);
  const windowBounds = widenAllDates
    ? { fromYmd: "", toYmd: "" }
    : resolveDateWindowBounds({ period, from, to, fyStartYmd, fyEndYmd, todayYmd });
  const parsedQ = compileSearchQuery(q);

  const filtered = (items || []).filter((it) => {
    if (!includePrePulse && it?.isPrePulse) return false;
    if (!matchesPortalDirectCostFilter(it, filter)) return false;
    if (!widenAllDates && !matchesRecDateRange(it.recDate, windowBounds.fromYmd, windowBounds.toYmd)) {
      return false;
    }
    if (!parsedQ.isEmpty && !matchesCompiledSearchQuery(it._searchText || "", parsedQ, { numericAmounts: [it.netAmount, it.grossAmount, it.balanceNetAmount, it.balanceGrossAmount, it.nativeNetAmount, it.nativeGrossAmount] })) {
      return false;
    }
    return true;
  });

  filtered.sort((a, b) => comparePortalDirectCosts(a, b, sort));
  return filtered;
}

export function findAllTimeDirectCostMonthStartAnchorIndex(
  items = [],
  { sort = "recDateAsc", todayYmd = getTodayLocalIsoDate() } = {}
) {
  if (!Array.isArray(items) || items.length === 0) return -1;
  const { monthStartYmd, monthEndYmd } = getDefaultMonthBounds(todayYmd);

  if (sort === "recDateDesc") {
    const inCurrentMonthIdx = items.findIndex(
      (it) => it?.recDate && it.recDate <= monthEndYmd && it.recDate >= monthStartYmd
    );
    if (inCurrentMonthIdx >= 0) return inCurrentMonthIdx;
    const beforeMonthIdx = items.findIndex((it) => it?.recDate && it.recDate < monthStartYmd);
    return beforeMonthIdx >= 0 ? beforeMonthIdx : 0;
  }

  const onOrAfterMonthStartIdx = items.findIndex(
    (it) => it?.recDate && it.recDate >= monthStartYmd
  );
  if (onOrAfterMonthStartIdx >= 0) return onOrAfterMonthStartIdx;

  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.recDate) return i;
  }
  return 0;
}

function parseYmFromHeaderLabel(label) {
  const raw = String(label || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  const m = raw.match(/([a-zA-Z]{3})[\s'\-]*(\d{2,4})/);
  if (!m) return "";
  const mIdx = SHORT_MONTHS.findIndex((x) => x.toLowerCase() === m[1].toLowerCase());
  if (mIdx === -1) return "";
  let yr = parseInt(m[2], 10);
  if (!Number.isFinite(yr)) return "";
  if (yr < 100) yr += 2000;
  return `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
}

function formatYmShortLabel(ym) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return String(ym || "");
  const [yStr, mStr] = String(ym).split("-");
  const mIdx = parseInt(mStr, 10) - 1;
  return `${SHORT_MONTHS[mIdx] || mStr} ${yStr}`;
}

function addMonthsToYm(ym, delta) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return "";
  const [yStr, mStr] = String(ym).split("-");
  const total = parseInt(yStr, 10) * 12 + (parseInt(mStr, 10) - 1) + Number(delta || 0);
  const nextY = Math.floor(total / 12);
  const nextM = ((total % 12) + 12) % 12;
  return `${nextY}-${String(nextM + 1).padStart(2, "0")}`;
}

function resolveContractorVatMultiplier(item, vatRate) {
  const raw = String(item?.vat ?? "Yes").trim().toLowerCase();
  if (raw === "no" || raw === "false" || raw === "0" || raw === "exempt") return 1;
  const rate = Number(vatRate);
  return Number.isFinite(rate) && rate >= 0 ? 1 + rate : 1.2;
}

function resolveContractorDeliveryFraction(item) {
  const raw = String(item?.deliveryPct ?? "").trim();
  if (raw !== "") {
    const pct = parseFloat(raw.replace(/%/g, ""));
    if (Number.isFinite(pct)) {
      return Math.max(0, Math.min(1, pct / 100));
    }
  }
  if (item?.isDelivery === true) return 1;
  if (item?.isDelivery === false) return 0;
  return 1;
}

function summarizeMonthBlocks(blocks, cellNet, isMonthReconciled, thousandsSeparator) {
  const clean = Array.isArray(blocks)
    ? blocks.filter((b) => !String(b?.appId || "").startsWith("UNRECON-GAP"))
    : [];
  if (clean.length === 0) {
    if (isMonthReconciled) {
      return { billedNet: cellNet, placeholderNet: 0 };
    }
    return { billedNet: 0, placeholderNet: cellNet };
  }
  let rawBilled = 0;
  for (const b of clean) {
    if (!isPlaceholderExpense(b?.appId, b?.description, b?.status)) {
      rawBilled += parseMoney(b?.amount, thousandsSeparator) || 0;
    }
  }
  const billedNet = round2(Math.max(0, Math.min(cellNet, rawBilled)));
  const placeholderNet = round2(Math.max(0, cellNet - billedNet));
  return { billedNet, placeholderNet };
}

/**
 * Computes the 4 Option A KPI summaries for the Monthly contractors view.
 *
 * Cards:
 *   1. thisMonth     - Costs this month (net, gross, active count, billed vs placeholder)
 *   2. nextMonth     - Next month forecast (net, gross, active count, MoM delta vs thisMonth)
 *   3. selectedFy    - Selected FY total (net, gross, avg/month, actuals vs forecast remaining)
 *   4. deliverySplit - Delivery vs non-delivery in selected FY (delivery net & %, non-delivery net, headcount split)
 */
export function computeMonthlyContractorsKpis({
  contractors = [],
  monthYms = {},
  headers = {},
  reconciledMonths = {},
  selectedYear = 1,
  fyLabel = "",
  vatRate = 0.2,
  thousandsSeparator = ",",
  todayYmd = getTodayLocalIsoDate(),
  getItemAllocations = null,
  getItemBlocks = null,
} = {}) {
  const list = (Array.isArray(contractors) ? contractors : []).filter((it) => !isContractorCategoryHeader(it));
  const curYmd = String(todayYmd || getTodayLocalIsoDate()).slice(0, 10);
  const currentYm = /^\d{4}-\d{2}/.test(curYmd) ? curYmd.slice(0, 7) : "";
  const nextYm = currentYm ? addMonthsToYm(currentYm, 1) : "";

  const yearKeys = Array.from(
    new Set([
      ...Object.keys(monthYms || {}).map(Number),
      ...Object.keys(headers || {}).map(Number),
    ])
  )
    .filter((n) => Number.isInteger(n) && n >= 1)
    .sort((a, b) => a - b);

  const ymLocation = new Map();
  for (const yr of yearKeys) {
    const yms = monthYms?.[yr] || [];
    const hdrs = headers?.[yr] || [];
    const len = Math.max(yms.length, hdrs.length);
    for (let mIdx = 0; mIdx < len; mIdx++) {
      const ym = String(yms[mIdx] || "").trim() || parseYmFromHeaderLabel(hdrs[mIdx]);
      if (ym && !ymLocation.has(ym)) {
        ymLocation.set(ym, { yr, mIdx });
      }
    }
  }

  const computeCalendarMonthSummary = (targetYm) => {
    const loc = targetYm ? ymLocation.get(targetYm) : null;
    if (!loc) {
      return {
        ym: targetYm,
        label: formatYmShortLabel(targetYm),
        netAmount: 0,
        grossAmount: 0,
        activeCount: 0,
        billedNet: 0,
        placeholderNet: 0,
        inWindow: false,
      };
    }
    const { yr, mIdx } = loc;
    const isMonthReconciled = Boolean(reconciledMonths?.[yr]?.[mIdx]);
    let netAmount = 0;
    let grossAmount = 0;
    let activeCount = 0;
    let billedNet = 0;
    let placeholderNet = 0;

    list.forEach((item, idx) => {
      const allocs =
        typeof getItemAllocations === "function"
          ? getItemAllocations(item, yr, idx)
          : item?.allocations?.[yr] || item?.monthlyAllocations || [];
      const val = parseMoney(allocs?.[mIdx], thousandsSeparator) || 0;
      if (Math.abs(val) < 0.005) return;
      activeCount += 1;
      netAmount += val;
      grossAmount += val * resolveContractorVatMultiplier(item, vatRate);
      const blocks =
        typeof getItemBlocks === "function"
          ? getItemBlocks(item, yr, idx, mIdx)
          : item?.monthlyBlocks?.[yr]?.[mIdx];
      const split = summarizeMonthBlocks(blocks, val, isMonthReconciled, thousandsSeparator);
      billedNet += split.billedNet;
      placeholderNet += split.placeholderNet;
    });

    return {
      ym: targetYm,
      label: formatYmShortLabel(targetYm),
      netAmount: round2(netAmount),
      grossAmount: round2(grossAmount),
      activeCount,
      billedNet: round2(billedNet),
      placeholderNet: round2(placeholderNet),
      inWindow: true,
    };
  };

  const thisMonth = computeCalendarMonthSummary(currentYm);
  const nextMonthRaw = computeCalendarMonthSummary(nextYm);
  const deltaNet =
    thisMonth.inWindow && nextMonthRaw.inWindow
      ? round2(nextMonthRaw.netAmount - thisMonth.netAmount)
      : 0;
  const deltaPct =
    thisMonth.inWindow && nextMonthRaw.inWindow && Math.abs(thisMonth.netAmount) >= 0.005
      ? Math.round((deltaNet / thisMonth.netAmount) * 100)
      : null;

  const nextMonth = {
    ...nextMonthRaw,
    deltaNet,
    deltaPct,
  };

  // Selected FY metrics & delivery split
  const fyHeaders = headers?.[selectedYear] || monthYms?.[selectedYear] || [];
  const fyMonthCount = Math.max(1, fyHeaders.length || 12);
  let fyNet = 0;
  let fyGross = 0;
  let fyActualsNet = 0;
  let fyForecastNet = 0;
  let fyActiveCount = 0;
  let deliveryNet = 0;
  let nonDeliveryNet = 0;
  let deliveryCount = 0;
  let nonDeliveryCount = 0;

  list.forEach((item, idx) => {
    const allocs =
      typeof getItemAllocations === "function"
        ? getItemAllocations(item, selectedYear, idx)
        : item?.allocations?.[selectedYear] || item?.monthlyAllocations || [];
    const vatMult = resolveContractorVatMultiplier(item, vatRate);
    const delivFrac = resolveContractorDeliveryFraction(item);

    let rowFyNet = 0;
    for (let mIdx = 0; mIdx < 12; mIdx++) {
      const val = parseMoney(allocs?.[mIdx], thousandsSeparator) || 0;
      if (Math.abs(val) < 0.005) continue;
      rowFyNet += val;
      fyNet += val;
      fyGross += val * vatMult;

      const isMonthReconciled = Boolean(reconciledMonths?.[selectedYear]?.[mIdx]);
      const blocks =
        typeof getItemBlocks === "function"
          ? getItemBlocks(item, selectedYear, idx, mIdx)
          : item?.monthlyBlocks?.[selectedYear]?.[mIdx];
      const split = summarizeMonthBlocks(blocks, val, isMonthReconciled, thousandsSeparator);
      fyActualsNet += split.billedNet;
      fyForecastNet += split.placeholderNet;
    }

    if (Math.abs(rowFyNet) >= 0.005) {
      fyActiveCount += 1;
      deliveryNet += rowFyNet * delivFrac;
      nonDeliveryNet += rowFyNet * (1 - delivFrac);
      if (delivFrac >= 0.5) {
        deliveryCount += 1;
      } else {
        nonDeliveryCount += 1;
      }
    }
  });

  const roundedFyNet = round2(fyNet);
  const roundedDeliveryNet = round2(deliveryNet);
  const roundedNonDeliveryNet = round2(nonDeliveryNet);
  const deliverySharePct =
    Math.abs(roundedFyNet) >= 0.005
      ? Math.round((roundedDeliveryNet / roundedFyNet) * 100)
      : 0;

  const selectedFy = {
    year: selectedYear,
    fyLabel: fyLabel || `FY${selectedYear}`,
    netAmount: roundedFyNet,
    grossAmount: round2(fyGross),
    avgMonthlyNet: round2(roundedFyNet / fyMonthCount),
    actualsNet: round2(fyActualsNet),
    forecastNet: round2(fyForecastNet),
    activeCount: fyActiveCount,
  };

  const deliverySplit = {
    year: selectedYear,
    fyLabel: fyLabel || `FY${selectedYear}`,
    deliveryNet: roundedDeliveryNet,
    nonDeliveryNet: roundedNonDeliveryNet,
    deliverySharePct,
    deliveryCount,
    nonDeliveryCount,
  };

  return {
    thisMonth,
    nextMonth,
    selectedFy,
    deliverySplit,
  };
}

/**
 * Computes the read-only "Making up CoS" summary row for the Pulse Portal Contractors table.
 * Normalizes target % (handling fraction decimals like 0.55 -> 55% without IEEE-754 noise)
 * and resolves monthly amounts for the selected 1-indexed financial year, honoring hard-zero overrides.
 */
export function computePortalMakingUpCosRow({
  outgoingsMeta = null,
  selectedYear = 1,
  monthCount = 12,
  thousandsSeparator = ",",
} = {}) {
  const rawPct = outgoingsMeta?.makingUpCosPct;
  let pct100 = 0;
  if (rawPct !== null && rawPct !== undefined && rawPct !== "") {
    if (typeof rawPct === "number") {
      if (Number.isFinite(rawPct)) {
        pct100 = Math.abs(rawPct) <= 1 ? rawPct * 100 : rawPct;
      }
    } else {
      const str = String(rawPct).trim();
      if (str) {
        const hasPct = str.includes("%");
        const parsedPct = parseFloat(str.replace(/[%,\s]/g, ""));
        if (Number.isFinite(parsedPct)) {
          pct100 = hasPct ? parsedPct : (Math.abs(parsedPct) <= 1 ? parsedPct * 100 : parsedPct);
        }
      }
    }
  }
  const targetPct = Math.round(Math.max(0, pct100) * 1000) / 1000;
  const targetPctLabel = `${targetPct}%`;

  const yearIdx = Math.max(0, (Number(selectedYear) || 1) - 1);
  const count = Math.max(0, Number(monthCount) || 12);
  const baseYearArr = Array.isArray(outgoingsMeta?.makingUpCosBase?.[yearIdx])
    ? outgoingsMeta.makingUpCosBase[yearIdx]
    : [];
  const hardZeroYearArr = Array.isArray(outgoingsMeta?.makingUpCosHardZero?.[yearIdx])
    ? outgoingsMeta.makingUpCosHardZero[yearIdx]
    : [];

  const monthlyAmounts = [];
  const hardZeroMonths = [];
  for (let mIdx = 0; mIdx < count; mIdx++) {
    const isHardZero = Boolean(hardZeroYearArr[mIdx]);
    const raw = baseYearArr[mIdx];
    const parsed = typeof raw === "number" && Number.isFinite(raw) ? raw : parseMoney(raw, thousandsSeparator);
    const amount = isHardZero ? 0 : (Number.isFinite(parsed) ? round2(parsed) : 0);
    monthlyAmounts.push(amount);
    hardZeroMonths.push(isHardZero);
  }

  const fyTotal = round2(monthlyAmounts.reduce((sum, v) => sum + v, 0));
  const hasNonZeroSelectedFy = monthlyAmounts.some((v) => Math.abs(v) >= 0.005);
  const hasNonZeroAnyFy =
    Array.isArray(outgoingsMeta?.makingUpCosBase) &&
    outgoingsMeta.makingUpCosBase.some(
      (yrArr) =>
        Array.isArray(yrArr) &&
        yrArr.some((v) => {
          const val = typeof v === "number" && Number.isFinite(v) ? v : parseMoney(v, thousandsSeparator);
          return Number.isFinite(val) && Math.abs(val) >= 0.005;
        })
    );

  const shouldShow = targetPct > 0 || hasNonZeroSelectedFy;
  const hasAnyActiveMakingUpCos = targetPct > 0 || hasNonZeroAnyFy;

  return {
    shouldShow,
    hasAnyActiveMakingUpCos,
    targetPct,
    targetPctLabel,
    monthlyAmounts,
    hardZeroMonths,
    fyTotal,
  };
}

/**
 * Formats a contractor's delivery % and VAT status for inline display when expanded.
 */
export function resolveContractorDisplayMeta(item) {
  let pctNum = null;
  const rawDel = item?.deliveryPct;

  if (rawDel !== null && rawDel !== undefined && String(rawDel).trim() !== "") {
    if (typeof rawDel === "number" && Number.isFinite(rawDel)) {
      pctNum = rawDel > 0 && rawDel <= 1 ? rawDel * 100 : rawDel;
    } else {
      const str = String(rawDel).trim();
      const hasPct = str.includes("%");
      const parsed = parseFloat(str.replace(/[%,\s]/g, ""));
      if (Number.isFinite(parsed)) {
        pctNum = !hasPct && parsed > 0 && parsed <= 1 && str.includes(".") ? parsed * 100 : parsed;
      }
    }
  }

  if (pctNum === null || !Number.isFinite(pctNum)) {
    pctNum = item?.isDelivery === false ? 0 : 100;
  }

  const clamped = Math.max(0, Math.min(100, pctNum));
  const roundedPct = Math.round(clamped * 100) / 100;
  const deliveryPctLabel = `${roundedPct}%`;
  const deliveryLabel = `Delivery: ${deliveryPctLabel}`;

  const vatSource =
    item?.vat !== undefined && item?.vat !== null && String(item.vat).trim() !== ""
      ? item.vat
      : item?.vatFlag !== undefined && item?.vatFlag !== null && String(item.vatFlag).trim() !== ""
        ? item.vatFlag
        : "Yes";
  const rawVat = String(vatSource).trim().toLowerCase();
  const isVatRegistered = !["no", "n", "false", "0", "exempt"].includes(rawVat);
  const vatLabel = isVatRegistered ? "VAT registered" : "No VAT";

  return {
    deliveryPct: roundedPct,
    deliveryPctLabel,
    deliveryLabel,
    isDelivery: roundedPct > 0,
    isVatRegistered,
    vatLabel,
  };
}

/**
 * Groups sibling direct costs on a job/retainer by their authoritative linked month
 * (retainer period month for Fixed/Variable retainers, received date month for Projects),
 * sorted in ascending month and ascending received-date order.
 */
export function buildDirectCostsByMonthGroups(siblingItems = [], attJob = null, currentItemId = "") {
  const periodMetaByYm = new Map();
  const metaList = attJob?.isFixedRetainer
    ? (Array.isArray(attJob?.fixedRetainerPeriods) ? attJob.fixedRetainerPeriods : [])
    : attJob?.isVariableRetainer
      ? (Array.isArray(attJob?.varSeriesPeriods) ? attJob.varSeriesPeriods : [])
      : [];
  for (const pm of metaList) {
    if (pm?.periodYm && /^\d{4}-\d{2}$/.test(pm.periodYm)) {
      periodMetaByYm.set(pm.periodYm, pm);
    }
  }

  const buckets = new Map();
  const pushEntry = (ymRaw, entry) => {
    const monthKey = ymRaw && /^\d{4}-\d{2}$/.test(ymRaw) ? ymRaw : "undated";
    if (!buckets.has(monthKey)) buckets.set(monthKey, []);
    buckets.get(monthKey).push(entry);
  };

  for (const sib of siblingItems || []) {
    if (!sib) continue;
    const attached = Array.isArray(sib.attachedJobs) ? sib.attachedJobs : [];
    const sibRecYm = sib.recDate && /^\d{4}-\d{2}/.test(String(sib.recDate)) ? String(sib.recDate).slice(0, 7) : "";

    if (attJob?.isVariableRetainer && attJob?.seriesKey) {
      const matchingAjs = attached.filter((aj) => aj?.seriesKey === attJob.seriesKey);
      const targets = matchingAjs.length > 0 ? matchingAjs : (attached[0] ? [attached[0]] : [null]);
      for (const aj of targets) {
        const ym =
          aj?.linkedPeriodYm ||
          aj?.matchedPeriodSummary?.periodYm ||
          sibRecYm ||
          "undated";
        const useAlloc =
          (matchingAjs.length > 1 || attached.length > 1) &&
          aj &&
          Number.isFinite(Number(aj.allocatedNetAmount));
        pushEntry(ym, {
          item: sib,
          displayNetAmount: round2(useAlloc ? Number(aj.allocatedNetAmount) : Number(sib.netAmount || 0)),
          slotIndex: aj?.slots?.[0]?.slotIndex ?? 0,
        });
      }
    } else if (attJob?.isFixedRetainer) {
      const aj = attached.find((x) => x?.jobId === attJob?.jobId) || attached[0] || null;
      const ym =
        aj?.matchedPeriodSummary?.periodYm ||
        aj?.linkedPeriodYm ||
        sibRecYm ||
        "undated";
      const useAlloc = attached.length > 1 && aj && Number.isFinite(Number(aj.allocatedNetAmount));
      pushEntry(ym, {
        item: sib,
        displayNetAmount: round2(useAlloc ? Number(aj.allocatedNetAmount) : Number(sib.netAmount || 0)),
        slotIndex: aj?.slots?.[0]?.slotIndex ?? 0,
      });
    } else {
      const aj = attached.find((x) => x?.jobId === attJob?.jobId) || attached[0] || null;
      const useAlloc = attached.length > 1 && aj && Number.isFinite(Number(aj.allocatedNetAmount));
      pushEntry(sibRecYm || "undated", {
        item: sib,
        displayNetAmount: round2(useAlloc ? Number(aj.allocatedNetAmount) : Number(sib.netAmount || 0)),
        slotIndex: aj?.slots?.[0]?.slotIndex ?? 0,
      });
    }
  }

  const sortedKeys = [...buckets.keys()].sort((a, b) => {
    if (a === "undated" && b !== "undated") return 1;
    if (b === "undated" && a !== "undated") return -1;
    return a.localeCompare(b);
  });

  const groups = sortedKeys.map((monthKey) => {
    const entries = [...(buckets.get(monthKey) || [])].sort((a, b) => {
      const aDate = /^\d{4}-\d{2}-\d{2}$/.test(String(a.item?.recDate || "")) ? String(a.item.recDate) : "";
      const bDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.item?.recDate || "")) ? String(b.item.recDate) : "";
      if (aDate && bDate && aDate !== bDate) return aDate < bDate ? -1 : 1;
      if (aDate && !bDate) return -1;
      if (!aDate && bDate) return 1;
      const aPh = Boolean(a.item?.isPlaceholder);
      const bPh = Boolean(b.item?.isPlaceholder);
      if (aPh !== bPh) return aPh ? 1 : -1;
      if ((a.slotIndex || 0) !== (b.slotIndex || 0)) return (a.slotIndex || 0) - (b.slotIndex || 0);
      return String(a.item?.id || "").localeCompare(String(b.item?.id || ""));
    });

    const periodMeta = monthKey !== "undated" ? periodMetaByYm.get(monthKey) || null : null;
    const totalNetAmount = round2(entries.reduce((s, e) => s + (Number(e.displayNetAmount) || 0), 0));
    const committedNetAmount = round2(
      entries.reduce(
        (s, e) =>
          s +
          (!e.item?.isPlaceholder && String(e.item?.status || "").toLowerCase() !== "draft"
            ? Number(e.displayNetAmount) || 0
            : 0),
        0
      )
    );

    return {
      monthKey,
      monthLabel:
        periodMeta?.periodFullLabel ||
        (monthKey === "undated" ? "Undated" : formatYmFullMonthLabel(monthKey) || monthKey),
      entries,
      totalNetAmount,
      committedNetAmount,
      periodBudget: periodMeta ? round2(periodMeta.effectivePeriodBudget || 0) : null,
      isActiveMonth: false,
    };
  });

  let activeMonthKey = "";
  if (attJob?.linkedPeriodYm) {
    const linkedGrp = groups.find(
      (g) => g.monthKey === attJob.linkedPeriodYm && g.entries.some((e) => e.item?.id === currentItemId)
    );
    if (linkedGrp) activeMonthKey = linkedGrp.monthKey;
  }
  if (!activeMonthKey && currentItemId) {
    const curGrp = groups.find((g) => g.entries.some((e) => e.item?.id === currentItemId));
    if (curGrp) activeMonthKey = curGrp.monthKey;
  }
  if (!activeMonthKey && attJob?.linkedPeriodYm && groups.some((g) => g.monthKey === attJob.linkedPeriodYm)) {
    activeMonthKey = attJob.linkedPeriodYm;
  }
  if (!activeMonthKey && groups.length > 0) {
    activeMonthKey = groups[0].monthKey;
  }

  for (const g of groups) {
    g.isActiveMonth = g.monthKey === activeMonthKey;
  }

  return { groups, activeMonthKey };
}
