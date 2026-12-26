/**
 * ============================================================================
 * 13-WEEK CASHFLOW POPOVER BUILDERS (`utils/weeklyCashflowPopoverHelper.js`)
 * ============================================================================
 * Pure JS, zero server-only imports — safe for browser components and Node tests.
 * Builds DeepDivePopover-compatible payloads for:
 *   - Weekly summary row cells (desktop 8-col, mobile 4-col, mobile summary card)
 *   - Individual weekly breakdown transactions (with job links & tax transfer labels)
 *   - Running balance progression cells
 * ============================================================================
 */

import {
  CashDeepDiveEngine,
  DeepDiveEngine,
  formatMoney,
  parseMoney,
} from "../services/deepDiveHelper.js";
import {
  buildWeeklyRunningBalanceRows,
  formatCashAdjustmentDisplayMeta,
  formatPulseDateDmy,
  formatPulseMonthYm,
} from "./cashflowHorizonAndBasisHelper.js";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

const TAX_CATEGORIES = new Set(["vat", "corp_tax", "nb_vat"]);
const TAX_TARGET_KEYS = new Set([
  "vat_adjustment",
  "corporation_tax_adjustment",
  "corp_tax_adjustment",
  "vatCash",
  "taxCash",
]);

const BANK_ROLE_LABELS = Object.freeze({
  operating: "Operating account",
  savings: "Savings account",
  tax_reserve: "Tax reserve account",
});

const PAYMENT_SOURCE_LABELS = Object.freeze({
  override: "Promised payment date override",
  predicted: "Predicted from customer payment history",
  terms: "Contractual payment terms",
});

const SALARY_LABEL_MAP = Object.freeze({
  "Net Payroll": "Net payroll",
});

function formatMonthPeriodLabel(ym) {
  if (!ym) return "";
  return formatPulseMonthYm(ym);
}

function formatWeekPeriodLabel(week) {
  if (!week) return "";
  if (week.startYmd && week.endYmd) {
    return `${formatPulseDateDmy(week.startYmd)} – ${formatPulseDateDmy(week.endYmd)}`;
  }
  return week.rangeLabel || week.label || "";
}

function formatSignedMoney(val, currencySymbol = "£", thousandsSeparator = ",") {
  const n = round2(Number(val) || 0);
  if (Math.abs(n) < 0.005) return formatMoney(0, 2, currencySymbol, thousandsSeparator);
  const formatted = formatMoney(Math.abs(n), 2, currencySymbol, thousandsSeparator);
  return n > 0 ? `+${formatted}` : `-${formatted}`;
}

function parseYmToTargetDate(ym) {
  const m = /^(\d{4})-(\d{2})/.exec(String(ym || "").trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, 1);
}

function isTaxTransferItem(item, isTransfersMode = false) {
  if (!item || typeof item !== "object") return false;
  if (item.isTaxTransfer === true) return true;
  if (!isTransfersMode) return false;
  const cat = String(item.category || "").trim();
  const targetKey = String(item.targetRowKey || "").trim();
  return TAX_CATEGORIES.has(cat) || TAX_TARGET_KEYS.has(targetKey);
}

/**
 * Ensures any tax transfer item includes the word "transfer" in its displayed
 * transaction label across both the 13-week breakdown table and popovers.
 */
export function resolveWeeklyItemDisplayLabel(item, { isTransfersMode = false } = {}) {
  const rawLabel = String(item?.label || "").trim();
  if (!isTaxTransferItem(item, isTransfersMode)) {
    return rawLabel || "Transaction";
  }
  const cat = String(item?.category || "").trim();
  if (cat === "vat") {
    return /transfer/i.test(rawLabel) ? rawLabel : "VAT transfer";
  }
  if (cat === "corp_tax") {
    return /transfer/i.test(rawLabel) ? rawLabel : "Corporation tax transfer";
  }
  if (cat === "nb_vat") {
    return /transfer/i.test(rawLabel) ? rawLabel : "New business VAT transfer";
  }
  if (!rawLabel) {
    const target = String(item?.targetRowKey || "").toLowerCase();
    return target.includes("vat") ? "VAT transfer adjustment" : "Corporation tax transfer adjustment";
  }
  return /transfer/i.test(rawLabel) ? rawLabel : `${rawLabel} (tax transfer)`;
}

function buildInvoiceTimingDetail(item) {
  const parts = [];
  if (item.dateYmd) parts.push(formatPulseDateDmy(item.dateYmd));
  if (item.invoiceRef) parts.push(item.invoiceRef);
  if (item.sendDateYmd) parts.push(`Sent ${formatPulseDateDmy(item.sendDateYmd)}`);
  if (item.hasActiveOverride || item.paymentDateSource === "override") {
    parts.push("Promised date override");
  } else if (item.paymentDateSource === "predicted" && Number.isFinite(Number(item.assumedDaysToPay))) {
    parts.push(`Predicted (${Math.round(Number(item.assumedDaysToPay))}d)`);
  } else if (Number.isFinite(Number(item.assumedDaysToPay))) {
    parts.push(`${Math.round(Number(item.assumedDaysToPay))}d terms`);
  }
  if (item.isPipeline && Number.isFinite(Number(item.rawLikelihoodPct))) {
    const effPct = Number.isFinite(Number(item.effectiveWeightPct)) ? Number(item.effectiveWeightPct) : Number(item.rawLikelihoodPct);
    parts.push(
      effPct !== Number(item.rawLikelihoodPct)
        ? `${item.rawLikelihoodPct}% pipeline (${effPct}% incl.)`
        : `${item.rawLikelihoodPct}% pipeline`
    );
  }
  if (item.isSandboxShifted && Number.isFinite(Number(item.sandboxShiftDays))) {
    const d = Math.round(Number(item.sandboxShiftDays));
    parts.push(`What-if shifted ${d > 0 ? `+${d}` : d}d`);
  }
  return parts.join(" · ");
}

function buildDirectCostDetail(item) {
  const parts = [];
  if (item.dateYmd) parts.push(formatPulseDateDmy(item.dateYmd));
  if (item.receivedDateYmd) parts.push(`Received ${formatPulseDateDmy(item.receivedDateYmd)}`);
  if (Number.isFinite(Number(item.assumedDaysToPay))) {
    parts.push(`${Math.round(Number(item.assumedDaysToPay))}d terms`);
  }
  if (item.vatApplicable) parts.push("Incl. VAT");
  if (item.isPipeline && Number.isFinite(Number(item.rawLikelihoodPct))) {
    parts.push(`${item.rawLikelihoodPct}% pipeline`);
  }
  return parts.join(" · ");
}

function formatJobDisplayLabel(item) {
  const cust = String(item?.customerName || "").trim();
  const job = String(item?.jobName || "").trim();
  if (cust && job) return `${cust} – ${job}`;
  return job || cust || String(item?.label || "").trim();
}

function buildAdjustmentItemDetail(item) {
  const parts = [];
  if (item.dateYmd) parts.push(formatPulseDateDmy(item.dateYmd));
  const meta = formatCashAdjustmentDisplayMeta({
    title: item.label,
    clientNote: item.clientNote,
    sourceKind: item.sourceKind,
    targetRowKey: item.targetRowKey,
  });
  if (meta.sourceBadge) parts.push(meta.sourceBadge);
  if (item.clientNote) parts.push(String(item.clientNote).trim());
  else if (item.subLabel && !/^Adjustment\s*\(/i.test(item.subLabel)) parts.push(item.subLabel);
  return parts.join(" · ");
}

function getSalariesBreakdownItems(periodYm, totalAmount, keyData, isSenior) {
  if (isSenior) {
    return [{ name: "Salaries outgoing", detail: "Monthly payroll", amount: round2(totalAmount) }];
  }
  const targetDate = parseYmToTargetDate(periodYm);
  const rawList =
    targetDate && keyData?.salaries
      ? CashDeepDiveEngine.getSalariesCash(targetDate, keyData.salaries, keyData)
      : [];
  const items = rawList
    .filter((r) => Math.abs(Number(r?.amount) || 0) >= 0.005)
    .map((r) => ({
      name: SALARY_LABEL_MAP[r.name] || r.name,
      amount: round2(Number(r.amount) || 0),
    }));
  if (items.length > 0) {
    const sum = round2(items.reduce((s, it) => s + it.amount, 0));
    const residual = round2(round2(totalAmount) - sum);
    if (Math.abs(residual) >= 0.02) {
      items.push({ name: "Forecast adjustment", amount: residual });
    }
    return items;
  }
  return [];
}

function getDividendsBreakdownItems(periodYm, totalAmount, keyData, isSenior) {
  if (isSenior) return [];
  const targetDate = parseYmToTargetDate(periodYm);
  const dividends = Array.isArray(keyData?.outgoings?.dividends) ? keyData.outgoings.dividends : [];
  if (!targetDate || dividends.length === 0) return [];
  const headersObj = keyData?.outgoings?.headers || {};
  const ymMap = CashDeepDiveEngine.getOutgoingsHeaderYmMap(headersObj);
  const hit = ymMap.get(`${targetDate.getFullYear()}-${targetDate.getMonth()}`);
  if (!hit) return [];
  const sep = keyData?.thousandsSeparator || ",";
  const items = [];
  for (const d of dividends) {
    const allocs =
      d?.rawAllocations?.[hit.y] ||
      d?.allocations?.[hit.y] ||
      d?.rawMonthlyAllocations ||
      d?.monthlyAllocations ||
      [];
    const rawVal = allocs[hit.c];
    const amt = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : parseMoney(rawVal, sep);
    if (Math.abs(amt) >= 0.005) {
      items.push({
        name: String(d.name || "Director dividend").trim(),
        amount: -round2(Math.abs(amt)),
      });
    }
  }
  if (items.length > 0) {
    const sum = round2(items.reduce((s, it) => s + it.amount, 0));
    const residual = round2(round2(totalAmount) - sum);
    if (Math.abs(residual) >= 0.02) {
      items.push({ name: "Forecast adjustment", amount: residual });
    }
  }
  return items;
}

/**
 * Converts a single weekly cashflow event into a DeepDivePopover-compatible item.
 */
export function formatWeeklyEventToPopoverItem(
  item,
  {
    currencySymbol = "£",
    thousandsSeparator = ",",
    isTransfersMode = false,
    isSenior = false,
  } = {}
) {
  const it = item && typeof item === "object" ? item : {};
  const amt = round2(Number(it.amount) || 0);
  const cat = String(it.category || "").trim();
  const isJobInvoice = (cat === "confirmed_in" || cat === "pipeline_in") && !it.isSandboxItem;
  const isJobDirectCost = cat === "direct_cost";

  if (isSenior && it.isSensitive && cat === "dividends") {
    return {
      name: "Salaries outgoing",
      detail: it.dateYmd ? formatPulseDateDmy(it.dateYmd) : "",
      amount: amt,
    };
  }

  if (isSenior && it.isSensitive && cat === "salaries") {
    return {
      name: "Salaries outgoing",
      detail: [it.dateYmd ? formatPulseDateDmy(it.dateYmd) : "", "Monthly payroll"]
        .filter(Boolean)
        .join(" · "),
      amount: amt,
    };
  }

  if (isJobInvoice) {
    const displayName = formatJobDisplayLabel(it) || String(it.label || "Customer invoice").trim();
    return {
      name: displayName,
      detail: buildInvoiceTimingDetail(it),
      amount: amt,
      ...(it.jobTarget ? { jobTarget: it.jobTarget } : {}),
    };
  }

  if (isJobDirectCost) {
    const vendorName = String(it.label || "Direct cost").trim();
    const jobLabel = formatJobDisplayLabel(it);
    return {
      isDirectCost: true,
      vendor: vendorName,
      name: vendorName,
      ...(jobLabel ? { jobLabel } : {}),
      detail: buildDirectCostDetail(it),
      amount: amt,
      ...(it.jobTarget ? { jobTarget: it.jobTarget } : {}),
    };
  }

  const label = resolveWeeklyItemDisplayLabel(it, { isTransfersMode });
  if (it.bucket === "adjustment") {
    return {
      name: label,
      detail: buildAdjustmentItemDetail(it),
      amount: amt,
    };
  }

  const parts = [];
  if (it.dateYmd) parts.push(formatPulseDateDmy(it.dateYmd));
  if (it.subLabel) {
    parts.push(it.subLabel);
  } else if (cat === "overhead" && it.timingDay) {
    parts.push(`Day ${it.timingDay}`);
  }
  if (it.vatApplicable && Number.isFinite(Number(it.vatAmount)) && Math.abs(Number(it.vatAmount)) >= 0.005) {
    parts.push(`Incl. VAT (${formatMoney(Math.abs(it.vatAmount), 2, currencySymbol, thousandsSeparator)})`);
  }
  return {
    name: label,
    detail: parts.join(" · "),
    amount: amt,
  };
}

function buildOpeningWeek0Popover(week, weeklyData, { isTransfersMode, currencySymbol, thousandsSeparator }) {
  const period = week?.startYmd ? `From ${formatPulseDateDmy(week.startYmd)}` : formatWeekPeriodLabel(week);
  const opening = round2(Number(week?.openingBalance ?? weeklyData?.summary?.openingBalance) || 0);
  const preToday = weeklyData?.preTodaySummary || null;
  const preTodayNet = preToday ? round2(Number(preToday.netMovement) || 0) : 0;
  const preTodayMonthOpening = preToday && Number.isFinite(Number(preToday.monthOpeningBalance))
    ? round2(Number(preToday.monthOpeningBalance))
    : opening;
  const hasPreTodayMove = Boolean(preToday && Math.abs(preTodayNet) >= 0.02);
  const preTodayDetail = preToday?.fromYmd && preToday?.throughYmd
    ? `${formatPulseDateDmy(preToday.fromYmd)} – ${formatPulseDateDmy(preToday.throughYmd)}`
    : "Settled items in current month";
  const pot = weeklyData?.bankPotSummary || null;
  const accounts = Array.isArray(pot?.includedAccounts) ? pot.includedAccounts : [];
  const monthSuffix = pot?.latestPeriodYm ? formatMonthPeriodLabel(pot.latestPeriodYm) : "";

  if (accounts.length > 0) {
    const items = accounts.map((a) => ({
      name: String(a.name || "Bank account").trim(),
      detail: [
        BANK_ROLE_LABELS[a.accountRole] || "Bank account",
        monthSuffix ? `Verified ${monthSuffix}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      amount: round2(Number(a.amount) || 0),
    }));
    const sum = round2(items.reduce((s, it) => s + it.amount, 0));
    const rollForwardDiff = round2(preTodayMonthOpening - sum);
    if (Math.abs(rollForwardDiff) >= 0.02) {
      items.push({ name: "Prior open forecast roll-forward", amount: rollForwardDiff });
    }
    if (hasPreTodayMove) {
      items.push({
        name: "Month-to-date cash movements",
        detail: preTodayDetail,
        amount: preTodayNet,
      });
    }
    const residual = round2(opening - round2(items.reduce((s, it) => s + it.amount, 0)));
    if (Math.abs(residual) >= 0.02) {
      items.push({ name: "Balance adjustment", amount: residual });
    }
    const taxReserveNote =
      isTransfersMode && Number(pot?.taxReserveCash) > 0.005
        ? [
            {
              key: "tax_reserve_note",
              isDivider: true,
              title: `Tax reserve balance (${formatMoney(pot.taxReserveCash, 2, currencySymbol, thousandsSeparator)}) held separately`,
            },
          ]
        : null;
    return {
      title: "Opening balance",
      period,
      total: opening,
      items: taxReserveNote ? [] : items,
      sections: taxReserveNote
        ? [
            {
              key: "included_accounts",
              title: `Included bank accounts (${items.length})`,
              amount: sum,
              isAccordion: true,
              defaultExpanded: true,
              items,
            },
            ...taxReserveNote,
          ]
        : null,
      jobTarget: null,
    };
  }

  const fallbackItems = [
    {
      name: "Opening cash balance",
      detail: monthSuffix ? `Anchored to ${monthSuffix}` : "Latest available balance",
      amount: hasPreTodayMove ? preTodayMonthOpening : opening,
    },
    ...(hasPreTodayMove
      ? [
          {
            name: "Month-to-date cash movements",
            detail: preTodayDetail,
            amount: preTodayNet,
          },
        ]
      : []),
  ];
  return {
    title: "Opening balance",
    period,
    total: opening,
    items: fallbackItems,
    sections: null,
    jobTarget: null,
  };
}

function buildMovementSection(key, title, bucketItems, opts, defaultExpanded = false) {
  const sum = round2(bucketItems.reduce((s, it) => s + (Number(it.amount) || 0), 0));
  return {
    key,
    title,
    amount: sum,
    isAccordion: true,
    defaultExpanded,
    items: bucketItems.map((it) => formatWeeklyEventToPopoverItem(it, opts)),
  };
}

function buildPayrollTaxSections(items, { keyData, isSenior, isTransfersMode, opts }) {
  const sections = [];
  items.forEach((it, idx) => {
    const cat = String(it.category || "").trim();
    const amt = round2(Number(it.amount) || 0);
    const label = resolveWeeklyItemDisplayLabel(it, { isTransfersMode });
    if (cat === "salaries" && isSenior) {
      sections.push({
        key: `sal_redacted_${idx}`,
        title: "Salaries outgoing",
        amount: amt,
        isAccordion: false,
      });
      return;
    }
    if (cat === "salaries" && !isSenior) {
      const subItems = getSalariesBreakdownItems(it.periodYm || it.dateYmd?.slice(0, 7), amt, keyData, false);
      if (subItems.length > 0) {
        sections.push({
          key: `sal_${it.id || idx}`,
          title: `${label} · ${formatPulseDateDmy(it.dateYmd)}`,
          amount: amt,
          isAccordion: true,
          defaultExpanded: items.length === 1,
          items: subItems,
        });
        return;
      }
      if (Number.isFinite(Number(it.baseAmount)) && Math.abs(Number(it.adjustmentAmount) || 0) >= 0.01) {
        sections.push({
          key: `sal_${it.id || idx}`,
          title: `${label} · ${formatPulseDateDmy(it.dateYmd)}`,
          amount: amt,
          isAccordion: true,
          defaultExpanded: items.length === 1,
          items: [
            { name: "Forecast payroll", amount: round2(it.baseAmount) },
            { name: "Forecast adjustment", amount: round2(it.adjustmentAmount) },
          ],
        });
        return;
      }
    }
    if (cat === "dividends" && !isSenior) {
      const subItems = getDividendsBreakdownItems(it.periodYm || it.dateYmd?.slice(0, 7), amt, keyData, false);
      if (subItems.length > 0) {
        sections.push({
          key: `div_${it.id || idx}`,
          title: `${label} · ${formatPulseDateDmy(it.dateYmd)}`,
          amount: amt,
          isAccordion: true,
          defaultExpanded: items.length === 1,
          items: subItems,
        });
        return;
      }
      if (Number.isFinite(Number(it.baseAmount)) && Math.abs(Number(it.adjustmentAmount) || 0) >= 0.01) {
        sections.push({
          key: `div_${it.id || idx}`,
          title: `${label} · ${formatPulseDateDmy(it.dateYmd)}`,
          amount: amt,
          isAccordion: true,
          defaultExpanded: items.length === 1,
          items: [
            { name: "Forecast dividends", amount: round2(it.baseAmount) },
            { name: "Forecast adjustment", amount: round2(it.adjustmentAmount) },
          ],
        });
        return;
      }
    }
    if ((cat === "vat" || cat === "corp_tax") && Number.isFinite(Number(it.baseAmount)) && Math.abs(Number(it.adjustmentAmount) || 0) >= 0.01) {
      sections.push({
        key: `tax_${it.id || idx}`,
        title: `${label} · ${formatPulseDateDmy(it.dateYmd)}`,
        amount: amt,
        isAccordion: true,
        defaultExpanded: items.length === 1,
        items: [
          {
            name: isTaxTransferItem(it, isTransfersMode) ? "Forecast transfer" : "Forecast tax payment",
            amount: round2(it.baseAmount),
          },
          { name: "Forecast adjustment", amount: round2(it.adjustmentAmount) },
        ],
      });
      return;
    }
    sections.push({
      key: `pt_${it.id || idx}`,
      title: `${label}${it.dateYmd ? ` · ${formatPulseDateDmy(it.dateYmd)}` : ""}`,
      amount: amt,
      isAccordion: false,
      items: [formatWeeklyEventToPopoverItem(it, opts)],
    });
  });
  return sections;
}

/**
 * Builds popover data for any summary column cell in the 13-week table
 * (desktop 8-column row, mobile 4-column row, or mobile expanded summary card).
 */
export function buildWeeklySummaryCellPopover({
  columnKey = undefined,
  week = undefined,
  weeks = [],
  weeklyData = null,
  keyData = null,
  reserveThreshold = null,
  isSenior = false,
  isTransfersMode = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
} = {}) {
  if (!week) return null;
  const effectiveTransfers = Boolean(isTransfersMode ?? weeklyData?.isTransfersMode);
  const opts = {
    currencySymbol,
    thousandsSeparator,
    isTransfersMode: effectiveTransfers,
    isSenior: Boolean(isSenior),
  };
  const period = formatWeekPeriodLabel(week);
  const allItems = Array.isArray(week.items) ? week.items : [];
  const inflowItems = allItems.filter((it) => it.bucket === "inflow");
  const payrollTaxItems = allItems.filter((it) => it.bucket === "payroll_tax");
  const supplierOverheadItems = allItems.filter((it) => it.bucket === "supplier_overhead");
  const adjustmentItems = allItems.filter((it) => it.bucket === "adjustment");
  const payrollTitle = effectiveTransfers ? "Payroll & tax transfers" : "Payroll & tax";

  if (columnKey === "opening") {
    const wIdx = Number(week.weekIndex) || 0;
    if (wIdx <= 0) {
      return buildOpeningWeek0Popover(week, weeklyData, opts);
    }
    const prevWeek = Array.isArray(weeks)
      ? weeks.find((w) => Number(w?.weekIndex) === wIdx - 1) || weeks[wIdx - 1]
      : null;
    if (!prevWeek) {
      return {
        title: "Opening balance",
        period,
        total: round2(Number(week.openingBalance) || 0),
        items: [{ name: "Opening balance", amount: round2(Number(week.openingBalance) || 0) }],
        sections: null,
        jobTarget: null,
      };
    }
    const pItems = Array.isArray(prevWeek.items) ? prevWeek.items : [];
    const pIn = pItems.filter((it) => it.bucket === "inflow");
    const pPt = pItems.filter((it) => it.bucket === "payroll_tax");
    const pSo = pItems.filter((it) => it.bucket === "supplier_overhead");
    const pAdj = pItems.filter((it) => it.bucket === "adjustment");
    const sections = [
      {
        key: "prev_open",
        title: `Previous week opening (${formatPulseDateDmy(prevWeek.startYmd)})`,
        amount: round2(Number(prevWeek.openingBalance) || 0),
        isAccordion: false,
      },
    ];
    if (pIn.length > 0) sections.push(buildMovementSection("prev_in", "Previous week inflows", pIn, opts));
    if (pPt.length > 0) sections.push(buildMovementSection("prev_pt", `Previous week ${payrollTitle.toLowerCase()}`, pPt, opts));
    if (pSo.length > 0) sections.push(buildMovementSection("prev_so", "Previous week suppliers & overheads", pSo, opts));
    if (pAdj.length > 0) sections.push(buildMovementSection("prev_adj", "Previous week adjustments", pAdj, opts));
    return {
      title: "Opening balance",
      period,
      total: round2(Number(week.openingBalance) || 0),
      items: [],
      sections,
      jobTarget: null,
    };
  }

  if (columnKey === "inflows") {
    return {
      title: "Inflows",
      period,
      total: round2(Number(week.inflows) || 0),
      items: inflowItems.map((it) => formatWeeklyEventToPopoverItem(it, opts)),
      sections: null,
      jobTarget: null,
    };
  }

  if (columnKey === "payroll_tax") {
    const sections = buildPayrollTaxSections(payrollTaxItems, {
      keyData,
      isSenior: Boolean(isSenior),
      isTransfersMode: effectiveTransfers,
      opts,
    });
    const hasExpandable = sections.some((s) => s.isAccordion);
    return {
      title: payrollTitle,
      period,
      total: round2(Number(week.payrollAndTaxOut) || 0),
      items: hasExpandable ? [] : payrollTaxItems.map((it) => formatWeeklyEventToPopoverItem(it, opts)),
      sections: hasExpandable ? sections : null,
      jobTarget: null,
    };
  }

  if (columnKey === "supplier_overhead") {
    const groupDefs = [
      { key: "direct_cost", title: "Direct costs", list: supplierOverheadItems.filter((i) => i.category === "direct_cost") },
      { key: "contractor", title: "Contractors", list: supplierOverheadItems.filter((i) => i.category === "contractor") },
      { key: "overhead", title: "Overheads", list: supplierOverheadItems.filter((i) => i.category === "overhead") },
      { key: "nb_direct_cost", title: "New business direct costs", list: supplierOverheadItems.filter((i) => i.category === "nb_direct_cost") },
    ];
    const usedIds = new Set(groupDefs.flatMap((g) => g.list.map((i) => i.id)));
    const otherList = supplierOverheadItems.filter((i) => !usedIds.has(i.id));
    if (otherList.length > 0) {
      groupDefs.push({ key: "other_so", title: "Other supplier costs", list: otherList });
    }
    const nonEmpty = groupDefs.filter((g) => g.list.length > 0);
    if (nonEmpty.length > 1) {
      return {
        title: "Suppliers & overheads",
        period,
        total: round2(Number(week.suppliersAndOverheadsOut) || 0),
        items: [],
        sections: nonEmpty.map((g) => buildMovementSection(g.key, `${g.title} (${g.list.length})`, g.list, opts, false)),
        jobTarget: null,
      };
    }
    return {
      title: "Suppliers & overheads",
      period,
      total: round2(Number(week.suppliersAndOverheadsOut) || 0),
      items: supplierOverheadItems.map((it) => formatWeeklyEventToPopoverItem(it, opts)),
      sections: null,
      jobTarget: null,
    };
  }

  if (columnKey === "outflows") {
    const combinedTotal = round2((Number(week.payrollAndTaxOut) || 0) + (Number(week.suppliersAndOverheadsOut) || 0));
    const sections = [];
    if (payrollTaxItems.length > 0) {
      sections.push(buildMovementSection("out_pt", `${payrollTitle} (${payrollTaxItems.length})`, payrollTaxItems, opts, true));
    }
    if (supplierOverheadItems.length > 0) {
      sections.push(buildMovementSection("out_so", `Suppliers & overheads (${supplierOverheadItems.length})`, supplierOverheadItems, opts, true));
    }
    return {
      title: "Total outflows",
      period,
      total: combinedTotal,
      items: [],
      sections: sections.length > 0 ? sections : null,
      jobTarget: null,
    };
  }

  if (columnKey === "adjustments") {
    return {
      title: "Adjustments",
      period,
      total: round2(Number(week.adjustmentsNet) || 0),
      items: adjustmentItems.map((it) => formatWeeklyEventToPopoverItem(it, opts)),
      sections: null,
      jobTarget: null,
    };
  }

  if (columnKey === "net") {
    const sections = [];
    if (inflowItems.length > 0) sections.push(buildMovementSection("net_in", `Inflows (${inflowItems.length})`, inflowItems, opts));
    if (payrollTaxItems.length > 0) sections.push(buildMovementSection("net_pt", `${payrollTitle} (${payrollTaxItems.length})`, payrollTaxItems, opts));
    if (supplierOverheadItems.length > 0) sections.push(buildMovementSection("net_so", `Suppliers & overheads (${supplierOverheadItems.length})`, supplierOverheadItems, opts));
    if (adjustmentItems.length > 0) sections.push(buildMovementSection("net_adj", `Adjustments (${adjustmentItems.length})`, adjustmentItems, opts));
    return {
      title: "Net weekly movement",
      period,
      total: round2(Number(week.netMovement) || 0),
      items: [],
      sections: sections.length > 0 ? sections : null,
      jobTarget: null,
    };
  }

  if (columnKey === "closing") {
    const sections = [
      {
        key: "close_open",
        title: `Opening balance (${formatPulseDateDmy(week.startYmd)})`,
        amount: round2(Number(week.openingBalance) || 0),
        isAccordion: false,
      },
    ];
    if (inflowItems.length > 0) sections.push(buildMovementSection("close_in", `Inflows (${inflowItems.length})`, inflowItems, opts));
    if (payrollTaxItems.length > 0) sections.push(buildMovementSection("close_pt", `${payrollTitle} (${payrollTaxItems.length})`, payrollTaxItems, opts));
    if (supplierOverheadItems.length > 0) sections.push(buildMovementSection("close_so", `Suppliers & overheads (${supplierOverheadItems.length})`, supplierOverheadItems, opts));
    if (adjustmentItems.length > 0) sections.push(buildMovementSection("close_adj", `Adjustments (${adjustmentItems.length})`, adjustmentItems, opts));
    return {
      title: "Closing balance",
      period,
      total: round2(Number(week.closingBalance) || 0),
      items: [],
      sections,
      jobTarget: null,
    };
  }

  if (columnKey === "low") {
    const bd = buildWeeklyRunningBalanceRows(week, { reserveThreshold });
    let lowIdx = bd.rows.findIndex((r) => r.isWeekLow);
    if (lowIdx === -1 && week.lowestDailyDate) {
      for (let i = bd.rows.length - 1; i >= 0; i--) {
        if (bd.rows[i].dateYmd <= week.lowestDailyDate) {
          lowIdx = i;
          break;
        }
      }
    }
    const lowDateStr = week.lowestDailyDate ? formatPulseDateDmy(week.lowestDailyDate) : formatPulseDateDmy(week.startYmd);
    const upToRows = lowIdx >= 0 ? bd.rows.slice(0, lowIdx + 1) : [];
    const laterRows = lowIdx >= 0 ? bd.rows.slice(lowIdx + 1) : bd.rows;
    const mapRow = (r) => {
      const base = formatWeeklyEventToPopoverItem(r, opts);
      const runNote = `Bal ${formatMoney(r.runningBalance, 2, currencySymbol, thousandsSeparator)}`;
      return {
        ...base,
        detail: [base.detail, runNote].filter(Boolean).join(" · "),
      };
    };
    /** @type {any[]} */
    const sections = [
      {
        key: "low_open",
        title: `Opening balance (${formatPulseDateDmy(week.startYmd)})`,
        amount: bd.openingBalance,
        isAccordion: false,
      },
    ];
    if (upToRows.length > 0) {
      sections.push({
        key: "low_through",
        title: `Movements through ${lowDateStr} (${upToRows.length})`,
        amount: round2(upToRows.reduce((s, r) => s + r.amount, 0)),
        isAccordion: true,
        defaultExpanded: true,
        items: upToRows.map(mapRow),
      });
    }
    if (laterRows.length > 0) {
      sections.push({ key: "low_later_div", isDivider: true, title: "Not included in intra-week low" });
      sections.push({
        key: "low_later",
        title: `Later in week (${laterRows.length})`,
        amount: round2(laterRows.reduce((s, r) => s + r.amount, 0)),
        isAccordion: true,
        defaultExpanded: false,
        items: laterRows.map(mapRow),
      });
    }
    return {
      title: "Intra-week low",
      period: week.lowestDailyDate ? `Low on ${lowDateStr}` : period,
      total: round2(Number(week.lowestDailyBalance) || 0),
      items: [],
      sections,
      jobTarget: null,
    };
  }

  return null;
}

/**
 * Builds a rich drill-down popover for an individual transaction row inside the
 * expanded 13-week breakdown.
 */
export function buildWeeklyItemPopover({
  item = undefined,
  week = null,
  weeklyData = null,
  keyData = null,
  taxBillMetaByMonth = null,
  isSenior = false,
  isTransfersMode = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
} = {}) {
  if (!item) return null;
  const effectiveTransfers = Boolean(isTransfersMode ?? weeklyData?.isTransfersMode);
  const amt = round2(Number(item.amount) || 0);
  const cat = String(item.category || "").trim();
  const period = item.dateYmd ? formatPulseDateDmy(item.dateYmd) : formatWeekPeriodLabel(week);
  const displayLabel = resolveWeeklyItemDisplayLabel(item, { isTransfersMode: effectiveTransfers });

  // 1) Confirmed / Pipeline job invoices
  if ((cat === "confirmed_in" || cat === "pipeline_in") && !item.isSandboxItem) {
    const hasVatSplit = Boolean(
      item.vatApplicable &&
        Number.isFinite(Number(item.netAmount)) &&
        Number.isFinite(Number(item.vatAmount)) &&
        Math.abs(Number(item.vatAmount)) >= 0.005
    );
    const jobName = formatJobDisplayLabel(item) || displayLabel;
    const timingLines = [];
    if (item.invoiceRef) timingLines.push(`Ref: ${item.invoiceRef}`);
    if (item.sendDateYmd) timingLines.push(`Issued ${formatPulseDateDmy(item.sendDateYmd)}`);
    if (item.status) timingLines.push(`Status: ${item.status}`);
    if (item.hasActiveOverride || item.paymentDateSource === "override") {
      timingLines.push(PAYMENT_SOURCE_LABELS.override);
    } else if (item.paymentDateSource === "predicted") {
      timingLines.push(
        Number.isFinite(Number(item.assumedDaysToPay))
          ? `${PAYMENT_SOURCE_LABELS.predicted} (${Math.round(Number(item.assumedDaysToPay))}d)`
          : PAYMENT_SOURCE_LABELS.predicted
      );
    } else if (Number.isFinite(Number(item.assumedDaysToPay))) {
      timingLines.push(`${PAYMENT_SOURCE_LABELS.terms} (${Math.round(Number(item.assumedDaysToPay))}d)`);
    }
    if (item.overrideNote) timingLines.push(`Note: ${item.overrideNote}`);
    if (item.isPipeline && Number.isFinite(Number(item.rawLikelihoodPct))) {
      const effPct = Number.isFinite(Number(item.effectiveWeightPct)) ? Number(item.effectiveWeightPct) : Number(item.rawLikelihoodPct);
      timingLines.push(
        effPct !== Number(item.rawLikelihoodPct)
          ? `Pipeline likelihood ${item.rawLikelihoodPct}% (included at ${effPct}%)`
          : `Weighted pipeline (${item.rawLikelihoodPct}% likelihood)`
      );
    }
    if (item.isSandboxShifted && Number.isFinite(Number(item.sandboxShiftDays))) {
      const d = Math.round(Number(item.sandboxShiftDays));
      const fromText = item.originalDateYmd ? ` from ${formatPulseDateDmy(item.originalDateYmd)}` : "";
      timingLines.push(`What-if shifted ${d > 0 ? `+${d}` : d}d${fromText}`);
    }

    const items = hasVatSplit
      ? [
          {
            name: jobName,
            detail: timingLines.join(" · "),
            amount: round2(item.netAmount),
            ...(item.jobTarget ? { jobTarget: item.jobTarget } : {}),
          },
          {
            name: "VAT",
            detail: "Applied to invoice",
            amount: round2(item.vatAmount),
          },
        ]
      : [
          {
            name: jobName,
            detail: timingLines.join(" · "),
            amount: amt,
            ...(item.jobTarget ? { jobTarget: item.jobTarget } : {}),
          },
        ];

    return {
      title: item.isPipeline ? "Pipeline invoice" : "Confirmed invoice",
      period,
      total: amt,
      items,
      sections: null,
      jobTarget: item.jobTarget || null,
    };
  }

  // 2) Job direct costs
  if (cat === "direct_cost") {
    const hasVatSplit = Boolean(
      item.vatApplicable &&
        Number.isFinite(Number(item.netAmount)) &&
        Number.isFinite(Number(item.vatAmount)) &&
        Math.abs(Number(item.vatAmount)) >= 0.005
    );
    const jobLabel = formatJobDisplayLabel(item);
    const detailParts = [];
    if (item.receivedDateYmd) detailParts.push(`Received ${formatPulseDateDmy(item.receivedDateYmd)}`);
    if (Number.isFinite(Number(item.assumedDaysToPay))) detailParts.push(`${Math.round(Number(item.assumedDaysToPay))}d terms`);
    if (item.status) detailParts.push(`Status: ${item.status}`);
    if (item.isPipeline && Number.isFinite(Number(item.rawLikelihoodPct))) {
      detailParts.push(`Pipeline (${item.rawLikelihoodPct}% likelihood)`);
    }
    const primary = {
      isDirectCost: true,
      vendor: item.description || displayLabel,
      name: item.description || displayLabel,
      ...(jobLabel ? { jobLabel } : {}),
      detail: detailParts.join(" · "),
      amount: hasVatSplit ? round2(item.netAmount) : amt,
      ...(item.jobTarget ? { jobTarget: item.jobTarget } : {}),
    };
    const items = hasVatSplit
      ? [
          primary,
          {
            name: "VAT",
            detail: "Applied to direct cost",
            amount: round2(item.vatAmount),
          },
        ]
      : [primary];
    return {
      title: "Direct cost payment",
      period,
      total: amt,
      items,
      sections: null,
      jobTarget: item.jobTarget || null,
    };
  }

  // 3) Contractor payment
  if (cat === "contractor") {
    const hasVatSplit = Boolean(
      item.vatApplicable &&
        Number.isFinite(Number(item.netAmount)) &&
        Number.isFinite(Number(item.vatAmount)) &&
        Math.abs(Number(item.vatAmount)) >= 0.005
    );
    const detailParts = [];
    if (item.description && item.description !== displayLabel) detailParts.push(item.description);
    if (item.receivedDateYmd) detailParts.push(`Received ${formatPulseDateDmy(item.receivedDateYmd)}`);
    if (item.status) detailParts.push(`Status: ${item.status}`);
    if (item.isPlaceholder) detailParts.push("Forecast entry");
    const items = hasVatSplit
      ? [
          { name: displayLabel, detail: detailParts.join(" · "), amount: round2(item.netAmount) },
          { name: "VAT", detail: "Applied to contractor payment", amount: round2(item.vatAmount) },
        ]
      : [{ name: displayLabel, detail: detailParts.join(" · ") || "Contractor payment", amount: amt }];
    return {
      title: "Contractor payment",
      period,
      total: amt,
      items,
      sections: null,
      jobTarget: null,
    };
  }

  // 4) Overhead expense
  if (cat === "overhead") {
    const hasVatSplit = Boolean(
      item.vatApplicable &&
        Number.isFinite(Number(item.netAmount)) &&
        Number.isFinite(Number(item.vatAmount)) &&
        Math.abs(Number(item.vatAmount)) >= 0.005
    );
    const monthLbl = item.periodYm ? formatMonthPeriodLabel(item.periodYm) : "";
    const monthTotalStr = Number.isFinite(Number(item.monthlyTotal))
      ? `${formatMoney(Math.abs(item.monthlyTotal), 2, currencySymbol, thousandsSeparator)}/mo`
      : "";
    let timingDesc = item.subLabel || "Scheduled overhead payment";
    if (item.timingMode === "manual_day") {
      timingDesc =
        item.timingDay === "last"
          ? "Scheduled for month-end"
          : `Scheduled payment day ${item.timingDay}`;
    } else if (item.timingMode === "single_day") {
      timingDesc = `Learned typical payment day ${item.timingDay}`;
    } else if (item.timingMode === "weekly_buckets") {
      timingDesc = `Historical pattern (${item.bucketWeightPct || 0}%${monthTotalStr ? ` of ${monthTotalStr}` : ""})`;
    } else if (item.timingMode === "spread") {
      timingDesc = `Even weekly spread (25%${monthTotalStr ? ` of ${monthTotalStr}` : ""})`;
    }
    const detail = [monthLbl, timingDesc].filter(Boolean).join(" · ");
    const items = hasVatSplit
      ? [
          { name: displayLabel, detail, amount: round2(item.netAmount) },
          { name: "VAT", detail: "Estimated VAT element", amount: round2(item.vatAmount) },
        ]
      : [{ name: displayLabel, detail, amount: amt }];
    return {
      title: "Overhead payment",
      period,
      total: amt,
      items,
      sections: null,
      jobTarget: null,
    };
  }

  // 5) Salaries & payroll
  if (cat === "salaries") {
    if (isSenior) {
      return {
        title: "Salaries outgoing",
        period,
        total: amt,
        items: [],
        sections: [{ key: "sal_redacted", title: "Salaries outgoing", amount: amt, isAccordion: false }],
        jobTarget: null,
      };
    }
    const ym = item.periodYm || String(item.dateYmd || "").slice(0, 7);
    const subItems = getSalariesBreakdownItems(ym, amt, keyData, false);
    if (subItems.length > 0) {
      return {
        title: "Salaries & payroll",
        period,
        total: amt,
        items: subItems,
        sections: null,
        jobTarget: null,
      };
    }
    const fallbackItems = [];
    if (Number.isFinite(Number(item.baseAmount))) {
      fallbackItems.push({
        name: "Forecast payroll",
        detail: item.timingDay ? `Typical day ${item.timingDay}` : "",
        amount: round2(item.baseAmount),
      });
    }
    if (Number.isFinite(Number(item.adjustmentAmount)) && Math.abs(Number(item.adjustmentAmount)) >= 0.01) {
      fallbackItems.push({
        name: "Forecast adjustment",
        amount: round2(item.adjustmentAmount),
      });
    }
    return {
      title: "Salaries & payroll",
      period,
      total: amt,
      items: fallbackItems.length > 0 ? fallbackItems : [{ name: displayLabel, detail: item.subLabel || "", amount: amt }],
      sections: null,
      jobTarget: null,
    };
  }

  // 6) Dividends (non-senior only)
  if (cat === "dividends") {
    if (isSenior) {
      return {
        title: "Salaries outgoing",
        period,
        total: amt,
        items: [],
        sections: [{ key: "sal_redacted", title: "Salaries outgoing", amount: amt, isAccordion: false }],
        jobTarget: null,
      };
    }
    const ym = item.periodYm || String(item.dateYmd || "").slice(0, 7);
    const subItems = getDividendsBreakdownItems(ym, amt, keyData, false);
    if (subItems.length > 0) {
      return {
        title: "Dividends as salary",
        period,
        total: amt,
        items: subItems,
        sections: null,
        jobTarget: null,
      };
    }
    const fallbackItems = [];
    if (Number.isFinite(Number(item.baseAmount))) {
      fallbackItems.push({
        name: "Forecast dividends",
        detail: item.timingDay ? `Typical day ${item.timingDay}` : "",
        amount: round2(item.baseAmount),
      });
    }
    if (Number.isFinite(Number(item.adjustmentAmount)) && Math.abs(Number(item.adjustmentAmount)) >= 0.01) {
      fallbackItems.push({
        name: "Forecast adjustment",
        amount: round2(item.adjustmentAmount),
      });
    }
    return {
      title: "Dividends as salary",
      period,
      total: amt,
      items: fallbackItems.length > 0 ? fallbackItems : [{ name: displayLabel, detail: item.subLabel || "", amount: amt }],
      sections: null,
      jobTarget: null,
    };
  }

  // 7) VAT / Corporation tax (transfers or standard payments)
  if (cat === "vat" || cat === "corp_tax") {
    const isTransfer = isTaxTransferItem(item, effectiveTransfers);
    const ym = item.periodYm || String(item.dateYmd || "").slice(0, 7);
    const monthMeta = ym && taxBillMetaByMonth ? taxBillMetaByMonth[ym] : null;
    const taxSlot = cat === "vat" ? monthMeta?.vat : monthMeta?.corpTax;
    const dayNote = item.timingDay ? `Typical day ${item.timingDay}` : "";
    const detailBase = [isTransfer ? "Tax reserve transfer" : "", dayNote].filter(Boolean).join(" · ");

    if (!isTransfer && taxSlot?.isActual) {
      return {
        title: displayLabel,
        period,
        total: amt,
        items: [
          {
            name: taxSlot.isSplit
              ? `${displayLabel} (confirmed instalment — ${taxSlot.periodLabel})`
              : `${displayLabel} (confirmed bill — ${taxSlot.periodLabel})`,
            detail: dayNote,
            amount: amt,
          },
        ],
        sections: null,
        jobTarget: null,
      };
    }

    const items = [];
    if (Number.isFinite(Number(item.baseAmount))) {
      items.push({
        name: isTransfer
          ? cat === "vat"
            ? "Forecast VAT transfer"
            : "Forecast corporation tax transfer"
          : cat === "vat"
            ? "Forecast VAT payment / receipt"
            : "Forecast corporation tax",
        detail: detailBase,
        amount: round2(item.baseAmount),
      });
    }
    if (Number.isFinite(Number(item.adjustmentAmount)) && Math.abs(Number(item.adjustmentAmount)) >= 0.01) {
      items.push({
        name: isTransfer ? "Transfer adjustment" : "Forecast adjustment",
        detail: formatMonthPeriodLabel(ym),
        amount: round2(item.adjustmentAmount),
      });
    }
    return {
      title: displayLabel,
      period,
      total: amt,
      items: items.length > 0 ? items : [{ name: displayLabel, detail: detailBase || item.subLabel || "", amount: amt }],
      sections: null,
      jobTarget: null,
    };
  }

  // 8) New business target lines
  if (cat === "nb_in" || cat === "nb_direct_cost" || cat === "nb_vat") {
    const isTransfer = cat === "nb_vat" && isTaxTransferItem(item, effectiveTransfers);
    const monthLbl = item.periodYm ? formatMonthPeriodLabel(item.periodYm) : "";
    const detail =
      cat === "nb_vat"
        ? [isTransfer ? "Tax reserve transfer" : "VAT settlement", item.timingDay ? `Typical day ${item.timingDay}` : "", monthLbl]
            .filter(Boolean)
            .join(" · ")
        : [
            monthLbl,
            Number.isFinite(Number(item.monthlyTotal))
              ? `25% weekly spread of ${formatMoney(Math.abs(item.monthlyTotal), 2, currencySymbol, thousandsSeparator)}/mo`
              : "Weekly spread",
          ]
            .filter(Boolean)
            .join(" · ");
    return {
      title: displayLabel,
      period,
      total: amt,
      items: [{ name: displayLabel, detail, amount: amt }],
      sections: null,
      jobTarget: null,
    };
  }

  // 9) Composable / What-if cashflow adjustments
  if (item.bucket === "adjustment") {
    const meta = formatCashAdjustmentDisplayMeta({
      title: displayLabel,
      clientNote: item.clientNote,
      sourceKind: item.sourceKind,
      targetRowKey: item.targetRowKey,
    });
    const detailParts = [];
    if (item.isSandboxItem || item.isSandboxShifted) {
      detailParts.push("Provisional what-if overlay (not saved)");
    } else if (meta.sourceBadge) {
      detailParts.push(meta.sourceBadge);
    }
    if (item.periodYm) detailParts.push(formatMonthPeriodLabel(item.periodYm));
    if (item.clientNote) detailParts.push(String(item.clientNote).trim());
    return {
      title: displayLabel,
      period,
      total: amt,
      items: [
        {
          name: displayLabel,
          detail: detailParts.join(" · ") || item.subLabel || "",
          amount: amt,
        },
      ],
      sections: null,
      jobTarget: null,
    };
  }

  return {
    title: displayLabel,
    period,
    total: amt,
    items: [
      {
        name: displayLabel,
        detail: item.subLabel || "",
        amount: amt,
      },
    ],
    sections: null,
    jobTarget: item.jobTarget || null,
  };
}

/**
 * Builds a popover showing how the running balance reached a given transaction row.
 */
export function buildWeeklyRunningBalancePopover({
  row = undefined,
  rowIndex = undefined,
  breakdown = undefined,
  week = undefined,
  isTransfersMode = false,
  isSenior = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
} = {}) {
  if (!row || !breakdown || !Array.isArray(breakdown.rows)) return null;
  const opts = {
    currencySymbol,
    thousandsSeparator,
    isTransfersMode: Boolean(isTransfersMode),
    isSenior: Boolean(isSenior),
  };
  const safeIdx = Math.max(0, Math.min(breakdown.rows.length - 1, Number(rowIndex) || 0));
  const slice = breakdown.rows.slice(0, safeIdx + 1);
  const netToHere = round2(slice.reduce((s, r) => s + (Number(r.amount) || 0), 0));
  const displayLabel = resolveWeeklyItemDisplayLabel(row, { isTransfersMode });
  return {
    title: "Running balance",
    period: row.dateYmd ? `${formatPulseDateDmy(row.dateYmd)} · after ${displayLabel}` : formatWeekPeriodLabel(week),
    total: round2(Number(row.runningBalance) || 0),
    items: [],
    sections: [
      {
        key: "rb_open",
        title: `Opening balance (${formatPulseDateDmy(week?.startYmd)})`,
        amount: round2(Number(breakdown.openingBalance) || 0),
        isAccordion: false,
      },
      {
        key: "rb_moves",
        title: `Movements up to this entry (${slice.length})`,
        amount: netToHere,
        isAccordion: true,
        defaultExpanded: true,
        items: slice.map((r) => {
          const base = formatWeeklyEventToPopoverItem(r, opts);
          return {
            ...base,
            detail: [base.detail, `Bal ${formatMoney(r.runningBalance, 2, currencySymbol, thousandsSeparator)}`]
              .filter(Boolean)
              .join(" · "),
          };
        }),
      },
    ],
    jobTarget: null,
    _meta: { netToHereText: formatSignedMoney(netToHere, currencySymbol, thousandsSeparator) },
  };
}
