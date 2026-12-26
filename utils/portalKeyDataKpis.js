/**
 * Client- & server-safe KPI calculation helpers for Pulse Key Data views:
 * - Expenses (Non-delivery overheads + largest overhead category)
 * - Salaries (Employer cost + folded-in Dividends)
 * - New business to find (Total, Remaining, Share of FY plan, Peak month gap)
 * - Cashflow forecast (Latest closing, This month's net movement, Lowest & Peak projected balances)
 *
 * Strictly zero server-only imports.
 */
import { parseMoney } from "../services/deepDiveHelper.js";
import { parseMonthLabelToYm, normalizeFyMatchKey } from "./portalUrlState.js";
import { parseBudgetDateToSerial } from "./budgetCalcHelper.js";
import {
  foldCommissionExpenseScope,
  isCommissionPhasingItem,
  isEmployeeCommissionItem,
} from "./commissionExpenseFolding.js";

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function clamp01(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function getTodayLocalIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatYmShortLabel(ym) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return String(ym || "");
  const [yStr, mStr] = String(ym).split("-");
  const mIdx = parseInt(mStr, 10) - 1;
  return `${SHORT_MONTHS[mIdx] || mStr} ${yStr.slice(-2)}`;
}

function addMonthsToYm(ym, delta) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return "";
  const [yStr, mStr] = String(ym).split("-");
  const total = parseInt(yStr, 10) * 12 + (parseInt(mStr, 10) - 1) + Number(delta || 0);
  const nextY = Math.floor(total / 12);
  const nextM = ((total % 12) + 12) % 12;
  return `${nextY}-${String(nextM + 1).padStart(2, "0")}`;
}

function resolveVatMultiplier(item, vatRate) {
  const raw = String(item?.vat ?? "Yes").trim().toLowerCase();
  if (raw === "no" || raw === "false" || raw === "0" || raw === "exempt") return 1;
  const rate = Number(vatRate);
  return Number.isFinite(rate) && rate >= 0 ? 1 + rate : 1.2;
}

function buildYmLocationMap(monthYms = {}, headers = {}) {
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
      const ym = String(yms[mIdx] || "").trim() || parseMonthLabelToYm(hdrs[mIdx]);
      if (ym && !ymLocation.has(ym)) {
        ymLocation.set(ym, { yr, mIdx, label: String(hdrs[mIdx] || "").trim() || formatYmShortLabel(ym) });
      }
    }
  }
  return { ymLocation, yearKeys };
}

/**
 * Returns true if any non-total dividend row contains a non-zero allocation across any FY.
 */
export function hasAnyDividendsData(dividendsList = [], thousandsSeparator = ",") {
  if (!Array.isArray(dividendsList) || dividendsList.length === 0) return false;
  for (const item of dividendsList) {
    if (!item || typeof item !== "object") continue;
    const nm = String(item.name || item.label || "").trim().toLowerCase();
    if (nm.includes("total")) continue;

    if (item.allocations && typeof item.allocations === "object") {
      for (const yrArr of Object.values(item.allocations)) {
        if (!Array.isArray(yrArr)) continue;
        for (const v of yrArr) {
          if (Math.abs(parseMoney(v, thousandsSeparator) || 0) >= 0.005) {
            return true;
          }
        }
      }
    }

    if (Array.isArray(item.monthlyAllocations)) {
      for (const v of item.monthlyAllocations) {
        if (Math.abs(parseMoney(v, thousandsSeparator) || 0) >= 0.005) {
          return true;
        }
      }
    }

    if (item.totals && typeof item.totals === "object") {
      for (const v of Object.values(item.totals)) {
        if (Math.abs(parseMoney(v, thousandsSeparator) || 0) >= 0.005) {
          return true;
        }
      }
    }

    if (item.totalAnnual !== undefined && Math.abs(parseMoney(item.totalAnnual, thousandsSeparator) || 0) >= 0.005) {
      return true;
    }
  }
  return false;
}

/**
 * Computes the 4 KPI cards for the Expenses screen, focused strictly on
 * non-delivery expenses (overheads):
 *   1. thisMonth       - Overheads this month (net, gross, active count, reconciled status, MoM delta vs prev month)
 *   2. nextMonth       - Next month overheads (net, gross, active count, delta vs this month)
 *   3. selectedFy      - Selected FY overheads (net, gross, avg/month, actuals vs forecast remaining)
 *   4. largestCategory - Largest overhead category in selected FY (name, net, share % of overheads, avg/month, active count)
 */
export function computeExpensesOverheadsKpis({
  expenses = [],
  allExpenses = null,
  commissionsMeta = null,
  monthYms = {},
  headers = {},
  reconciledMonths = {},
  selectedYear = 1,
  fyLabel = "",
  vatRate = 0.2,
  thousandsSeparator = ",",
  todayYmd = getTodayLocalIsoDate(),
  getItemAllocations = null,
  useGrossProfitMethod = "Yes",
} = {}) {
  const useGpNo = String(useGrossProfitMethod || "Yes").trim().toLowerCase() === "no";
  const expensesList = Array.isArray(expenses) ? expenses : [];
  const expensesIndexByRef = new Map();
  expensesList.forEach((it, idx) => {
    if (it && typeof it === "object") expensesIndexByRef.set(it, idx);
  });

  const getOverheadShare = (item) => {
    if (!item || typeof item !== "object") return 0;
    const nm = String(item.name ?? item.category ?? "").trim().toLowerCase();
    const rn = Number(item.rowNumber ?? item.sheetRow ?? item.sheet_row_num);
    if (rn === 225 || rn === 226) return 0;
    if (/^recharged expenses\s*\((forecast|recovery)\)$/i.test(nm) || nm === "recharged expenses recovery") {
      return 0;
    }
    if (item.isSystemRow && !isCommissionPhasingItem(item) && !isEmployeeCommissionItem(item)) {
      return 0;
    }
    if (useGpNo) return 1;
    const hasExplicitDelPct = item.deliveryPct !== undefined && item.deliveryPct !== null && String(item.deliveryPct).trim() !== "";
    if (hasExplicitDelPct) {
      const pctNum = parseFloat(String(item.deliveryPct).replace(/%/g, "").trim());
      if (Number.isFinite(pctNum)) return Math.max(0, 1 - clamp01(pctNum / 100));
    }
    return item.isDelivery ? 0 : 1;
  };

  const sourceList = Array.isArray(allExpenses) && allExpenses.length > 0 ? allExpenses : expensesList;
  const overheadItems = sourceList.filter((item) => getOverheadShare(item) > 0.0001);

  const curYmd = String(todayYmd || getTodayLocalIsoDate()).slice(0, 10);
  const currentYm = /^\d{4}-\d{2}/.test(curYmd) ? curYmd.slice(0, 7) : "";
  const prevYm = currentYm ? addMonthsToYm(currentYm, -1) : "";
  const nextYm = currentYm ? addMonthsToYm(currentYm, 1) : "";

  const { ymLocation } = buildYmLocationMap(monthYms, headers);

  const resolveAllocs = (item, yr, fallbackIdx) => {
    if (typeof getItemAllocations === "function") {
      const mappedIdx = expensesIndexByRef.has(item) ? expensesIndexByRef.get(item) : fallbackIdx;
      return getItemAllocations(item, yr, mappedIdx) || [];
    }
    return item?.allocations?.[yr] || item?.monthlyAllocations || [];
  };

  const foldedByYearCache = new Map();
  const getFoldedOverheadsForYear = (yr) => {
    if (foldedByYearCache.has(yr)) return foldedByYearCache.get(yr);
    const yrHeaders = headers?.[yr] || monthYms?.[yr] || [];
    const mCount = Math.max(1, yrHeaders.length || 12);
    const yrPeriodYms = Array.from({ length: mCount }, (_, m) =>
      String(monthYms?.[yr]?.[m] || "").trim() || parseMonthLabelToYm(headers?.[yr]?.[m]) || null
    );

    const itemVectors = overheadItems.map((item, idx) => {
      const allocs = resolveAllocs(item, yr, idx);
      const ohShare = getOverheadShare(item);
      const vec = Array.from({ length: mCount }, (_, m) => (parseMoney(allocs?.[m], thousandsSeparator) || 0) * ohShare);
      return { item, vec };
    });

    const folded = foldCommissionExpenseScope({
      items: itemVectors.map((iv) => iv.item),
      periodCount: mCount,
      periodYms: yrPeriodYms,
      commissionsMeta,
      getMonthlyBaseline: (item) => {
        const hit = itemVectors.find((iv) => iv.item === item);
        return hit ? hit.vec : [];
      },
      hasItemTransactions: () => false,
    });

    const rows = [];
    for (const reg of folded.regularItems) {
      const vatMult = resolveVatMultiplier(reg.item, vatRate);
      rows.push({
        name: String(reg.item.name || reg.item.category || "Overhead").trim() || "Overhead",
        netMonthly: reg.monthly,
        grossMonthly: reg.monthly.map((v) => v * vatMult),
      });
    }
    if (folded.mode === "employee_only") {
      rows.push({
        name: "Employee commissions",
        netMonthly: folded.empCommMonthly,
        grossMonthly: [...folded.empCommMonthly],
      });
    } else if (folded.mode === "multi_external_unphased") {
      for (const ext of folded.activeExt) {
        const vatMult = resolveVatMultiplier(ext.item, vatRate);
        rows.push({
          name: ext.name,
          netMonthly: ext.baseline,
          grossMonthly: ext.baseline.map((v) => v * vatMult),
        });
      }
    } else if (folded.mode === "single_external") {
      const ext = folded.activeExt[0];
      const vatMult = resolveVatMultiplier(ext.item, vatRate);
      rows.push({
        name: ext.name,
        netMonthly: ext.netValues,
        grossMonthly: ext.baseline.map((v, m) => v * vatMult + (ext.attributedPhasing[m] || 0)),
      });
    } else if (folded.mode === "unified_commissions") {
      rows.push({
        name: "Commissions",
        netMonthly: folded.unifiedNetValues,
        grossMonthly: Array.from({ length: mCount }, (_, m) => {
          let g = 0;
          for (const ext of folded.activeExt) {
            g += (ext.baseline[m] || 0) * resolveVatMultiplier(ext.item, vatRate);
          }
          g += (folded.empCommMonthly[m] || 0) + (folded.totalPhasing[m] || 0);
          return g;
        }),
      });
    }

    foldedByYearCache.set(yr, rows);
    return rows;
  };

  const computeCalendarMonthSummary = (targetYm) => {
    const loc = targetYm ? ymLocation.get(targetYm) : null;
    if (!loc) {
      return {
        ym: targetYm,
        label: formatYmShortLabel(targetYm),
        inWindow: false,
        isReconciled: false,
        netAmount: 0,
        grossAmount: 0,
        activeCount: 0,
      };
    }
    const { yr, mIdx } = loc;
    const isReconciled = Boolean(reconciledMonths?.[yr]?.[mIdx]);
    let netAmount = 0;
    let grossAmount = 0;
    let activeCount = 0;

    const foldedRows = getFoldedOverheadsForYear(yr);
    foldedRows.forEach((row) => {
      const val = Number(row.netMonthly?.[mIdx]) || 0;
      const gVal = Number(row.grossMonthly?.[mIdx]) || 0;
      if (Math.abs(val) < 0.005 && Math.abs(gVal) < 0.005) return;
      if (Math.abs(val) >= 0.005) activeCount += 1;
      netAmount += val;
      grossAmount += gVal;
    });

    return {
      ym: targetYm,
      label: formatYmShortLabel(targetYm),
      inWindow: true,
      isReconciled,
      netAmount: round2(netAmount),
      grossAmount: round2(grossAmount),
      activeCount,
    };
  };

  const prevMonthSummary = computeCalendarMonthSummary(prevYm);
  const thisMonthRaw = computeCalendarMonthSummary(currentYm);
  const nextMonthRaw = computeCalendarMonthSummary(nextYm);

  const deltaVsPrevNet =
    thisMonthRaw.inWindow && prevMonthSummary.inWindow
      ? round2(thisMonthRaw.netAmount - prevMonthSummary.netAmount)
      : 0;
  const deltaVsPrevPct =
    thisMonthRaw.inWindow && prevMonthSummary.inWindow && Math.abs(prevMonthSummary.netAmount) >= 0.005
      ? Math.round((deltaVsPrevNet / Math.abs(prevMonthSummary.netAmount)) * 100)
      : null;

  const thisMonth = {
    ...thisMonthRaw,
    prevMonthInWindow: prevMonthSummary.inWindow,
    prevMonthLabel: prevMonthSummary.label,
    deltaVsPrevNet,
    deltaVsPrevPct,
  };

  const deltaNet =
    thisMonthRaw.inWindow && nextMonthRaw.inWindow
      ? round2(nextMonthRaw.netAmount - thisMonthRaw.netAmount)
      : 0;
  const deltaPct =
    thisMonthRaw.inWindow && nextMonthRaw.inWindow && Math.abs(thisMonthRaw.netAmount) >= 0.005
      ? Math.round((deltaNet / Math.abs(thisMonthRaw.netAmount)) * 100)
      : null;

  const nextMonth = {
    ...nextMonthRaw,
    deltaNet,
    deltaPct,
  };

  // Selected FY overheads & largest category
  const fyHeaders = headers?.[selectedYear] || monthYms?.[selectedYear] || [];
  const fyMonthCount = Math.max(1, fyHeaders.length || 12);
  let fyNet = 0;
  let fyGross = 0;
  let actualsNet = 0;
  let forecastNet = 0;
  let activeCount = 0;
  let reconciledMonthCount = 0;

  for (let mIdx = 0; mIdx < fyMonthCount; mIdx++) {
    if (reconciledMonths?.[selectedYear]?.[mIdx]) {
      reconciledMonthCount += 1;
    }
  }
  const forecastMonthCount = Math.max(0, fyMonthCount - reconciledMonthCount);

  const categoryTotals = [];
  const selectedYearFolded = getFoldedOverheadsForYear(selectedYear);
  selectedYearFolded.forEach((row) => {
    let rowFyNet = 0;

    for (let mIdx = 0; mIdx < fyMonthCount; mIdx++) {
      const val = Number(row.netMonthly?.[mIdx]) || 0;
      const gVal = Number(row.grossMonthly?.[mIdx]) || 0;
      if (Math.abs(val) < 0.005 && Math.abs(gVal) < 0.005) continue;
      rowFyNet += val;
      fyNet += val;
      fyGross += gVal;
      if (reconciledMonths?.[selectedYear]?.[mIdx]) {
        actualsNet += val;
      } else {
        forecastNet += val;
      }
    }

    if (Math.abs(rowFyNet) >= 0.005) {
      activeCount += 1;
    }
    if (rowFyNet >= 0.005) {
      categoryTotals.push({
        name: row.name,
        netAmount: round2(rowFyNet),
      });
    }
  });

  const roundedFyNet = round2(fyNet);
  const resolvedFyLabel = fyLabel || `FY${selectedYear}`;

  const selectedFy = {
    year: selectedYear,
    fyLabel: resolvedFyLabel,
    netAmount: roundedFyNet,
    grossAmount: round2(fyGross),
    avgMonthlyNet: round2(roundedFyNet / fyMonthCount),
    actualsNet: round2(actualsNet),
    forecastNet: round2(forecastNet),
    activeCount,
    reconciledMonthCount,
    forecastMonthCount,
  };

  categoryTotals.sort((a, b) => {
    if (Math.abs(b.netAmount - a.netAmount) >= 0.005) {
      return b.netAmount - a.netAmount;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  const topCat = categoryTotals[0] || null;
  const largestCategory = topCat
    ? {
        fyLabel: resolvedFyLabel,
        name: topCat.name,
        netAmount: topCat.netAmount,
        sharePct:
          Math.abs(roundedFyNet) >= 0.005
            ? Math.round((topCat.netAmount / roundedFyNet) * 100)
            : 0,
        avgMonthlyNet: round2(topCat.netAmount / fyMonthCount),
        activeCategoryCount: activeCount,
        hasData: true,
      }
    : {
        fyLabel: resolvedFyLabel,
        name: "",
        netAmount: 0,
        sharePct: 0,
        avgMonthlyNet: 0,
        activeCategoryCount: activeCount,
        hasData: false,
      };

  return {
    thisMonth,
    nextMonth,
    selectedFy,
    largestCategory,
  };
}

function readEmployeeField(emp, cellIdx, rawKey, /** @type {any} */ fallback = "") {
  if (Array.isArray(emp?.cells) && emp.cells[cellIdx] !== undefined) {
    return emp.cells[cellIdx];
  }
  if (emp && emp[rawKey] !== undefined) {
    return emp[rawKey];
  }
  return fallback;
}

/**
 * Computes the 4 KPI cards for the combined Salaries & Dividends screen:
 *   1. activeTeam    - Current headcount, total FTE, delivery vs non-delivery split, starters/leavers/former
 *   2. thisMonth     - This month's employer payroll cost + dividends, and MoM delta to next month
 *   3. selectedFy    - Selected FY employer payroll + dividends, monthly avg, active rules/adjustments
 *   4. deliverySplit - Selected FY delivery vs non-delivery people cost (employer salaries + dividends) & FTE split
 *
 * Fail-closed for Senior (Restricted) users: returns null when `isSeniorRestricted` is true.
 */
export function computeSalariesAndDividendsKpis({
  employees = [],
  outgoingsMeta = null,
  dividends = [],
  monthYms = {},
  headers = {},
  selectedYear = 1,
  fyLabel = "",
  salaryIncreaseRuleCount = 0,
  tempAdjustmentCount = 0,
  thousandsSeparator = ",",
  todayYmd = getTodayLocalIsoDate(),
  isSeniorRestricted = false,
  useGrossProfitMethod = "Yes",
} = {}) {
  if (isSeniorRestricted) return null;
  const useGpNo = String(useGrossProfitMethod || "Yes").trim().toLowerCase() === "no";

  const curYmd = String(todayYmd || getTodayLocalIsoDate()).slice(0, 10);
  const currentYm = /^\d{4}-\d{2}/.test(curYmd) ? curYmd.slice(0, 7) : "";
  const nextYm = currentYm ? addMonthsToYm(currentYm, 1) : "";
  const todaySerial = parseBudgetDateToSerial(curYmd);

  let activeCount = 0;
  let totalFte = 0;
  let deliveryCount = 0;
  let nonDeliveryCount = 0;
  let deliveryFte = 0;
  let nonDeliveryFte = 0;
  let upcomingStarterCount = 0;
  let upcomingLeaverCount = 0;
  let formerCount = 0;
  let annualBasePayroll = 0;

  const empList = Array.isArray(employees) ? employees : [];
  for (const emp of empList) {
    if (!emp || emp.isSystemCommissionRow) continue;
    const empName = String(readEmployeeField(emp, 0, "name", "")).trim();
    if (!empName || empName.toLowerCase() === "hide") continue;

    const rawStart = readEmployeeField(emp, 4, "startDate", "");
    const rawEnd = readEmployeeField(emp, 5, "endDate", "");
    const startSerial = parseBudgetDateToSerial(rawStart);
    const endSerial = parseBudgetDateToSerial(rawEnd);

    const isFormer =
      typeof emp.isFormer === "boolean"
        ? emp.isFormer
        : Boolean(endSerial !== null && todaySerial !== null && endSerial < todaySerial);

    if (isFormer) {
      formerCount += 1;
      continue;
    }

    const isUpcomingStarter = Boolean(
      startSerial !== null && todaySerial !== null && startSerial > todaySerial
    );
    if (isUpcomingStarter) {
      upcomingStarterCount += 1;
      continue;
    }

    activeCount += 1;
    if (endSerial !== null && todaySerial !== null && endSerial >= todaySerial) {
      upcomingLeaverCount += 1;
    }

    const rawSalary = readEmployeeField(emp, 2, "fteSalaryNum", 0);
    const fteSalaryNum =
      typeof rawSalary === "number" && Number.isFinite(rawSalary)
        ? rawSalary
        : parseMoney(rawSalary, thousandsSeparator) || 0;
    const rawFte = readEmployeeField(emp, 3, "fte", "1.00");
    const fteNum = parseFloat(String(rawFte || "1").trim());
    const safeFte = Number.isFinite(fteNum) && fteNum >= 0 ? fteNum : 1;
    const rawDel = readEmployeeField(emp, 6, "deliveryPct", "0%");
    const delPctNum = parseFloat(String(rawDel || "0").replace(/%/g, "").trim());
    const delFrac = Number.isFinite(delPctNum) ? clamp01(delPctNum / 100) : 0;

    annualBasePayroll += fteSalaryNum * safeFte;
    totalFte += safeFte;
    deliveryFte += safeFte * delFrac;
    nonDeliveryFte += safeFte * (1 - delFrac);
    if (delFrac > 0) {
      deliveryCount += 1;
    } else {
      nonDeliveryCount += 1;
    }
  }

  const safeDividends = Array.isArray(dividends)
    ? dividends.filter(
        (d) => d && !String(d.name || d.label || "").trim().toLowerCase().includes("total")
      )
    : [];

  const getMonthEmployerAndDiv = (yr, mIdx) => {
    let salDel = Number(outgoingsMeta?.salariesDel?.[yr - 1]?.[mIdx]) || 0;
    let salNonDel = Number(outgoingsMeta?.salariesNonDel?.[yr - 1]?.[mIdx]) || 0;
    const salariesTotal = salDel + salNonDel;
    if (useGpNo && totalFte > 0 && salNonDel === 0 && nonDeliveryFte > 0) {
      const delRatio = clamp01(deliveryFte / totalFte);
      salDel = salariesTotal * delRatio;
      salNonDel = salariesTotal - salDel;
    }

    let divDel = 0;
    let divNonDel = 0;
    for (const item of safeDividends) {
      const allocs = item.allocations?.[yr] || (yr === 1 ? item.monthlyAllocations : null) || [];
      const val = parseMoney(allocs?.[mIdx], thousandsSeparator) || 0;
      if (Math.abs(val) < 0.005) continue;
      const pctNum = parseFloat(String(item.deliveryPct || "0").replace(/%/g, "").trim());
      const frac = Number.isFinite(pctNum) ? clamp01(pctNum / 100) : 0;
      divDel += val * frac;
      divNonDel += val * (1 - frac);
    }
    const dividendsTotal = divDel + divNonDel;
    return {
      salDel,
      salNonDel,
      salariesTotal,
      divDel,
      divNonDel,
      dividendsTotal,
      totalDel: salDel + divDel,
      totalNonDel: salNonDel + divNonDel,
      total: salariesTotal + dividendsTotal,
    };
  };

  const { ymLocation } = buildYmLocationMap(monthYms, headers);

  const curLoc = currentYm ? ymLocation.get(currentYm) : null;
  const nextLoc = nextYm ? ymLocation.get(nextYm) : null;

  const curData = curLoc ? getMonthEmployerAndDiv(curLoc.yr, curLoc.mIdx) : null;
  const nextData = nextLoc ? getMonthEmployerAndDiv(nextLoc.yr, nextLoc.mIdx) : null;

  const curTotal = curData ? round2(curData.total) : 0;
  const nextTotal = nextData ? round2(nextData.total) : 0;
  const deltaToNext = curLoc && nextLoc ? round2(nextTotal - curTotal) : 0;
  const deltaToNextPct =
    curLoc && nextLoc && Math.abs(curTotal) >= 0.005
      ? Math.round((deltaToNext / Math.abs(curTotal)) * 100)
      : null;

  const thisMonth = {
    ym: currentYm,
    label: formatYmShortLabel(currentYm),
    inWindow: Boolean(curLoc),
    total: curTotal,
    salariesTotal: curData ? round2(curData.salariesTotal) : 0,
    dividendsTotal: curData ? round2(curData.dividendsTotal) : 0,
    nextMonthInWindow: Boolean(nextLoc),
    nextMonthLabel: formatYmShortLabel(nextYm),
    nextMonthTotal: nextTotal,
    deltaToNext,
    deltaToNextPct,
  };

  // Selected FY employer salaries + dividends + delivery split
  const fyHeaders = headers?.[selectedYear] || monthYms?.[selectedYear] || [];
  const fyMonthCount = Math.max(1, fyHeaders.length || 12);
  let fySalariesTotal = 0;
  let fyDividendsTotal = 0;
  let fyDeliveryTotal = 0;
  let fyNonDeliveryTotal = 0;

  for (let mIdx = 0; mIdx < fyMonthCount; mIdx++) {
    const m = getMonthEmployerAndDiv(selectedYear, mIdx);
    fySalariesTotal += m.salariesTotal;
    fyDividendsTotal += m.dividendsTotal;
    fyDeliveryTotal += m.totalDel;
    fyNonDeliveryTotal += m.totalNonDel;
  }

  const fyTotal = round2(fySalariesTotal + fyDividendsTotal);
  const roundedDel = round2(fyDeliveryTotal);
  const roundedNonDel = round2(fyNonDeliveryTotal);
  const deliverySharePct =
    Math.abs(fyTotal) >= 0.005 ? Math.round((roundedDel / fyTotal) * 100) : 0;
  const nonDeliverySharePct =
    Math.abs(fyTotal) >= 0.005 ? Math.max(0, 100 - deliverySharePct) : 0;

  const resolvedFyLabel = fyLabel || `FY${selectedYear}`;

  return {
    activeTeam: {
      activeCount,
      totalFte: round1(totalFte),
      deliveryCount,
      nonDeliveryCount,
      deliveryFte: round1(deliveryFte),
      nonDeliveryFte: round1(nonDeliveryFte),
      upcomingStarterCount,
      upcomingLeaverCount,
      formerCount,
      annualBasePayroll: round2(annualBasePayroll),
    },
    thisMonth,
    selectedFy: {
      year: selectedYear,
      fyLabel: resolvedFyLabel,
      total: fyTotal,
      salariesTotal: round2(fySalariesTotal),
      dividendsTotal: round2(fyDividendsTotal),
      avgMonthly: round2(fyTotal / fyMonthCount),
      salaryIncreaseRuleCount: Number(salaryIncreaseRuleCount) || 0,
      tempAdjustmentCount: Number(tempAdjustmentCount) || 0,
      annualBasePayroll: round2(annualBasePayroll),
    },
    deliverySplit: {
      year: selectedYear,
      fyLabel: resolvedFyLabel,
      deliveryTotal: roundedDel,
      nonDeliveryTotal: roundedNonDel,
      deliverySharePct,
      nonDeliverySharePct,
      deliveryFte: round1(deliveryFte),
      nonDeliveryFte: round1(nonDeliveryFte),
    },
  };
}

function isYear0PerfEntry(y) {
  if (!y || typeof y !== "object") return true;
  if (y.isYear0 === true || y.id === "hist" || y.id === "year0" || y.yearIndex === 0) return true;
  const lbl = String(y.fyLabel || y.displayTitle || y.name || "").toLowerCase();
  return lbl.includes("year 0") || lbl.includes("year0") || lbl.includes("historical");
}

function findPerformanceYearForNb({ performanceData, selectedNbYms = [], fyLabel = "" }) {
  const years = Array.isArray(performanceData?.years) ? performanceData.years : [];
  if (years.length === 0) return null;

  const nonZeroYears = years.filter((y) => !isYear0PerfEntry(y));
  if (nonZeroYears.length === 0) return null;

  const cleanNbYms = (Array.isArray(selectedNbYms) ? selectedNbYms : []).filter((ym) =>
    /^\d{4}-\d{2}$/.test(String(ym || ""))
  );
  if (cleanNbYms.length > 0) {
    const nbYmSet = new Set(cleanNbYms);
    for (const y of nonZeroYears) {
      const perfMonths = Array.isArray(y.months) ? y.months : [];
      const matchesYm = perfMonths.some((m) => {
        const ym =
          (typeof m === "object" && m?.ym) ||
          parseMonthLabelToYm(typeof m === "string" ? m : m?.label || "");
        return Boolean(ym && nbYmSet.has(ym));
      });
      if (matchesYm) return y;
    }
  }

  const targetKey = normalizeFyMatchKey(fyLabel);
  if (targetKey) {
    const labelMatch = nonZeroYears.find(
      (y) => normalizeFyMatchKey(y.fyLabel || y.displayTitle || y.name) === targetKey
    );
    if (labelMatch) return labelMatch;
  }

  return null;
}

function extractPerformanceTotalPlanRevenue(perfYear, thousandsSeparator = ",") {
  const rows = Array.isArray(perfYear?.rows) ? perfYear.rows : [];
  if (rows.length === 0) return 0;

  const findExact = (preds) => {
    for (const pred of preds) {
      const match = rows.find((r) => pred(String(r?.label || "").toLowerCase().trim()));
      if (match) return match;
    }
    return null;
  };

  const totalRevRow = findExact([
    (l) => l === "total income" || l === "total revenue" || l === "total turnover",
    (l) => l.startsWith("total income") || l.startsWith("total revenue") || l.startsWith("total turnover"),
    (l) => (l === "income" || l === "revenue" || l === "turnover") && !l.includes("confirmed") && !l.includes("pipeline"),
    (l) => (l.includes("total income") || l.includes("total revenue")) && !l.includes("confirmed") && !l.includes("pipeline"),
  ]);

  if (!totalRevRow) return 0;

  if (totalRevRow.total !== undefined && totalRevRow.total !== null && String(totalRevRow.total).trim() !== "") {
    return parseMoney(totalRevRow.total, thousandsSeparator) || 0;
  }

  if (Array.isArray(totalRevRow.monthlyMath) && totalRevRow.monthlyMath.some((v) => typeof v === "number")) {
    return totalRevRow.monthlyMath.reduce((acc, m, idx) => {
      if (typeof m === "number" && Number.isFinite(m)) return acc + m;
      return acc + (parseMoney(totalRevRow.monthlyValues?.[idx], thousandsSeparator) || 0);
    }, 0);
  }

  if (Array.isArray(totalRevRow.monthlyValues)) {
    return totalRevRow.monthlyValues.reduce(
      (acc, v) => acc + (parseMoney(v, thousandsSeparator) || 0),
      0
    );
  }

  return 0;
}

/**
 * Computes the 4 KPI cards for the New business to find screen:
 *   1. totalToFind  - Total NB target for selected FY, active months, avg per active month, net contribution
 *   2. remaining    - Remaining NB to find from current calendar month through FY end (+ this/next month)
 *   3. shareOfPlan  - NB to find as % of total FY revenue/income plan (+ confirmed & weighted pipeline)
 *   4. peakMonth    - Highest single remaining month gap (or full FY peak if past/future), plus next 3 months
 */
export function computeNbToFindKpis({
  nbData = null,
  performanceData = null,
  selectedYear = 1,
  fyLabel = "",
  thousandsSeparator = ",",
  todayYmd = getTodayLocalIsoDate(),
  exactMonthAmounts = null,
  exactDirectCostAmounts = null,
  exactFyTotal = undefined,
  exactDcTotal = undefined,
} = {}) {
  if (!nbData) return null;

  const allocations = nbData.allocations?.[selectedYear] || nbData.monthlyAllocations || [];
  const directCosts = nbData.directCosts?.[selectedYear] || nbData.monthlyDirectCosts || [];
  const headers = nbData.headers?.[selectedYear] || [];
  const rawYms = nbData.monthYms?.[selectedYear] || [];
  const monthCount = Math.max(headers.length, allocations.length, rawYms.length, 1);

  const curYmd = String(todayYmd || getTodayLocalIsoDate()).slice(0, 10);
  const currentYm = /^\d{4}-\d{2}/.test(curYmd) ? curYmd.slice(0, 7) : "";
  const nextYm = currentYm ? addMonthsToYm(currentYm, 1) : "";

  const monthEntries = [];
  let totalTarget = 0;
  let totalDirectCosts = 0;
  let activeMonthCount = 0;

  for (let mIdx = 0; mIdx < monthCount; mIdx++) {
    const label = String(headers[mIdx] || "").trim();
    const ym = String(rawYms[mIdx] || "").trim() || parseMonthLabelToYm(label);
    const val =
      Array.isArray(exactMonthAmounts) && mIdx < exactMonthAmounts.length && Number.isFinite(Number(exactMonthAmounts[mIdx]))
        ? Number(exactMonthAmounts[mIdx])
        : (parseMoney(allocations[mIdx], thousandsSeparator) || 0);
    const dcVal =
      Array.isArray(exactDirectCostAmounts) && mIdx < exactDirectCostAmounts.length && Number.isFinite(Number(exactDirectCostAmounts[mIdx]))
        ? Number(exactDirectCostAmounts[mIdx])
        : (parseMoney(directCosts[mIdx], thousandsSeparator) || 0);

    totalTarget += val;
    totalDirectCosts += dcVal;
    if (val > 0.005) activeMonthCount += 1;

    monthEntries.push({
      mIdx,
      ym,
      label: label || formatYmShortLabel(ym),
      amount: round2(val),
      directCost: round2(dcVal),
    });
  }

  const validYms = monthEntries.map((m) => m.ym).filter((ym) => /^\d{4}-\d{2}$/.test(ym));
  const firstYm = validYms[0] || "";
  const lastYm = validYms[validYms.length - 1] || "";

  const isFutureFy = Boolean(currentYm && firstYm && firstYm > currentYm);
  const isPastFy = Boolean(currentYm && lastYm && lastYm < currentYm);
  const isCurrentFy = Boolean(currentYm && firstYm && lastYm && currentYm >= firstYm && currentYm <= lastYm);

  const roundedTotal = Number.isFinite(exactFyTotal) ? round2(exactFyTotal) : round2(totalTarget);
  const roundedDirectCosts = Number.isFinite(exactDcTotal) ? round2(exactDcTotal) : round2(totalDirectCosts);
  const resolvedFyLabel = fyLabel || `FY${selectedYear}`;
  const avgMonthly = round2(roundedTotal / monthCount);
  const avgPerActiveMonth = activeMonthCount > 0 ? round2(roundedTotal / activeMonthCount) : 0;

  const totalToFind = {
    fyLabel: resolvedFyLabel,
    amount: roundedTotal,
    directCosts: roundedDirectCosts,
    netContribution: round2(roundedTotal - roundedDirectCosts),
    activeMonthCount,
    avgPerActiveMonth,
    avgMonthly,
    isRevenueMode: Boolean(nbData.isRevenueMode),
  };

  // Remaining to find
  let remainingEntries = [];
  if (isPastFy) {
    remainingEntries = [];
  } else if (isFutureFy) {
    remainingEntries = monthEntries;
  } else if (currentYm) {
    remainingEntries = monthEntries.filter((m) => m.ym && m.ym >= currentYm);
  } else {
    remainingEntries = monthEntries;
  }

  const remSet = new Set(remainingEntries);
  const priorAmount = round2(
    monthEntries.reduce((acc, m) => (remSet.has(m) ? acc : acc + m.amount), 0)
  );
  const remainingAmount =
    !isPastFy && Number.isFinite(exactFyTotal)
      ? Math.abs(priorAmount) < 0.005
        ? roundedTotal
        : round2(Math.max(0, roundedTotal - priorAmount))
      : round2(remainingEntries.reduce((acc, m) => acc + m.amount, 0));
  const remainingMonthCount = remainingEntries.length;
  const remainingWithTargetCount = remainingEntries.filter((m) => m.amount > 0.005).length;

  let windowBadge = resolvedFyLabel;
  if (isPastFy) {
    windowBadge = "Year closed";
  } else if (isFutureFy) {
    windowBadge = "Full year";
  } else if (remainingEntries.length === 1) {
    windowBadge = remainingEntries[0].label || formatYmShortLabel(remainingEntries[0].ym);
  } else if (remainingEntries.length > 1) {
    const firstRem = remainingEntries[0];
    const lastRem = remainingEntries[remainingEntries.length - 1];
    const firstLbl = firstRem.label || formatYmShortLabel(firstRem.ym);
    const lastLbl = lastRem.label || formatYmShortLabel(lastRem.ym);
    windowBadge = firstLbl && lastLbl ? `${firstLbl} – ${lastLbl}` : resolvedFyLabel;
  }

  const thisMonthEntry = currentYm ? monthEntries.find((m) => m.ym === currentYm) : null;
  const nextMonthEntry = nextYm ? monthEntries.find((m) => m.ym === nextYm) : null;

  // Also check next FY month 0 if nextYm rolls into next FY
  let nextMonthAmount = nextMonthEntry ? nextMonthEntry.amount : 0;
  let nextMonthLabel = nextMonthEntry ? nextMonthEntry.label : formatYmShortLabel(nextYm);
  if (!nextMonthEntry && nextYm && isCurrentFy) {
    const { ymLocation } = buildYmLocationMap(nbData.monthYms || {}, nbData.headers || {});
    const nextLoc = ymLocation.get(nextYm);
    if (nextLoc) {
      const nextAllocs = nbData.allocations?.[nextLoc.yr] || [];
      nextMonthAmount = round2(parseMoney(nextAllocs[nextLoc.mIdx], thousandsSeparator) || 0);
      nextMonthLabel = nextLoc.label;
    }
  }

  const remaining = {
    amount: remainingAmount,
    windowBadge,
    thisMonthAmount: thisMonthEntry ? thisMonthEntry.amount : 0,
    thisMonthLabel: thisMonthEntry ? thisMonthEntry.label : formatYmShortLabel(currentYm),
    nextMonthAmount,
    nextMonthLabel,
    remainingMonthCount,
    remainingWithTargetCount,
    isCurrentFy,
    isFutureFy,
    isPastFy,
  };

  // Share of FY plan
  const matchedPerfYear = findPerformanceYearForNb({
    performanceData,
    selectedNbYms: monthEntries.map((m) => m.ym),
    fyLabel: resolvedFyLabel,
  });
  const totalPlanRevenue = round2(extractPerformanceTotalPlanRevenue(matchedPerfYear, thousandsSeparator));
  const hasPlanData = totalPlanRevenue > 0.005;
  const sharePct = hasPlanData ? Math.round((roundedTotal / totalPlanRevenue) * 100) : null;
  const securedAndPipeline = hasPlanData ? Math.max(0, round2(totalPlanRevenue - roundedTotal)) : 0;

  const shareOfPlan = {
    fyLabel: resolvedFyLabel,
    hasPlanData,
    sharePct,
    totalPlanRevenue,
    securedAndPipeline,
  };

  // Peak month gap + next 3 months
  const peakScope = remainingEntries.length > 0 ? remainingEntries : monthEntries;
  let peakEntry = null;
  for (const m of peakScope) {
    if (!peakEntry || m.amount > peakEntry.amount) {
      peakEntry = m;
    }
  }
  const peakAmount = peakEntry ? peakEntry.amount : 0;
  const peakLabel = peakEntry ? peakEntry.label : "";
  const peakSharePct = roundedTotal > 0.005 ? Math.round((peakAmount / roundedTotal) * 100) : 0;

  let next3MonthsTotal = 0;
  if (isCurrentFy && currentYm) {
    const { ymLocation } = buildYmLocationMap(nbData.monthYms || {}, nbData.headers || {});
    for (let offset = 0; offset < 3; offset++) {
      const targetYm = addMonthsToYm(currentYm, offset);
      const loc = ymLocation.get(targetYm);
      if (!loc) continue;
      const arr = nbData.allocations?.[loc.yr] || [];
      next3MonthsTotal += parseMoney(arr[loc.mIdx], thousandsSeparator) || 0;
    }
    next3MonthsTotal = round2(next3MonthsTotal);
  }

  const peakMonth = {
    amount: peakAmount,
    monthLabel: peakLabel,
    isRemainingScope: remainingEntries.length > 0,
    next3MonthsTotal,
    peakSharePct,
    avgMonthly,
    hasGap: peakAmount > 0.005,
  };

  return {
    totalToFind,
    remaining,
    shareOfPlan,
    peakMonth,
  };
}

/**
 * Computes the 4 KPI summary cards for CashflowView:
 * 1. Latest closing (first column in the rolling window)
 * 2. This month's net movement (resolved current calendar month, with inflows/outflows when reconciled)
 * 3. Lowest projected balance (current or future months only, excluding prior months)
 * 4. Peak projected balance (across the rolling window)
 */
export function computePortalCashflowKpis({
  rollingMonths = [],
  rollingMonthKeys = [],
  currentMonth = "",
  currentMonthIdx = null,
  exclClosingNums = [],
  inclClosingNums = [],
  exclRawNet = [],
  inclRawNet = [],
  exclDetailRawSeries = [],
  inclDetailRawSeries = [],
  activeClosingNums = null,
  activeRawNet = null,
  activeDetailRawSeries = null,
  activeBasisLabel = "",
  reserveThreshold = null,
  todayYmd = "",
} = {}) {
  const hasCustomActive = Array.isArray(activeClosingNums) && activeClosingNums.length > 0;
  const hasExcl = Array.isArray(exclClosingNums) && exclClosingNums.length > 0;
  const series = hasCustomActive
    ? activeClosingNums
    : hasExcl
      ? exclClosingNums
      : Array.isArray(inclClosingNums)
        ? inclClosingNums
        : [];
  const count = series.length;
  if (count === 0) return null;

  const basisLabel = activeBasisLabel || (hasExcl ? "excl. pipeline" : "incl. pipeline");
  const resolvedYms = Array.from({ length: count }, (_, i) => {
    const keyYm = String(rollingMonthKeys?.[i] || "").trim();
    if (/^\d{4}-\d{2}$/.test(keyYm)) return keyYm;
    return parseMonthLabelToYm(rollingMonths?.[i]) || "";
  });

  const rawToday = String(todayYmd || "").trim();
  const todayYm = /^\d{4}-\d{2}/.test(rawToday)
    ? rawToday.slice(0, 7)
    : getTodayLocalIsoDate().slice(0, 7);

  let currentIdx = resolvedYms.indexOf(todayYm);
  if (currentIdx === -1) {
    currentIdx = resolvedYms.findIndex((ym) => ym && ym > todayYm);
  }
  if (currentIdx === -1) {
    const cmLabel = String(currentMonth || "").trim();
    if (cmLabel) {
      const cmYm = parseMonthLabelToYm(cmLabel);
      if (cmYm) {
        currentIdx = resolvedYms.indexOf(cmYm);
      }
      if (currentIdx === -1) {
        const cmLower = cmLabel.toLowerCase();
        currentIdx = Array.from({ length: count }, (_, i) =>
          String(rollingMonths?.[i] || "").trim().toLowerCase()
        ).indexOf(cmLower);
      }
    }
  }
  if (currentIdx === -1) {
    if (Number.isInteger(currentMonthIdx) && currentMonthIdx >= 0) {
      currentIdx = Math.min(count - 1, currentMonthIdx > 0 ? 1 : 0);
    } else {
      currentIdx = count > 1 ? 1 : 0;
    }
  }

  const netSeries = Array.isArray(activeRawNet)
    ? activeRawNet
    : hasExcl
      ? Array.isArray(exclRawNet)
        ? exclRawNet
        : []
      : Array.isArray(inclRawNet)
        ? inclRawNet
        : [];
  const netAmount = round2(Number(netSeries[currentIdx]) || 0);

  const detailRawSeries = Array.isArray(activeDetailRawSeries)
    ? activeDetailRawSeries
    : hasExcl
      ? Array.isArray(exclDetailRawSeries)
        ? exclDetailRawSeries
        : []
      : Array.isArray(inclDetailRawSeries)
        ? inclDetailRawSeries
        : [];

  let inflowsRaw = 0;
  let outflowsRaw = 0;
  for (const rowVals of detailRawSeries) {
    if (!Array.isArray(rowVals)) continue;
    const v = Number(rowVals[currentIdx]);
    if (!Number.isFinite(v)) continue;
    if (v > 0) inflowsRaw += v;
    else if (v < 0) outflowsRaw += Math.abs(v);
  }
  const inflows = round2(inflowsRaw);
  const outflows = round2(outflowsRaw);
  const hasInflowOutflow =
    detailRawSeries.length > 0 && Math.abs(inflows - outflows - netAmount) <= 1;

  let minBalance = Number(series[currentIdx]) || 0;
  let minIdx = currentIdx;
  for (let i = currentIdx + 1; i < count; i++) {
    const v = Number(series[i]) || 0;
    if (v < minBalance) {
      minBalance = v;
      minIdx = i;
    }
  }

  let maxBalance = Number(series[0]) || 0;
  let maxIdx = 0;
  for (let i = 1; i < count; i++) {
    const v = Number(series[i]) || 0;
    if (v > maxBalance) {
      maxBalance = v;
      maxIdx = i;
    }
  }

  const cleanReserve =
    reserveThreshold !== null && reserveThreshold !== undefined && Number.isFinite(Number(reserveThreshold)) && Number(reserveThreshold) > 0
      ? round2(Number(reserveThreshold))
      : null;
  let reserve = null;
  if (cleanReserve !== null) {
    let firstBreachIdx = -1;
    for (let i = currentIdx; i < count; i++) {
      if ((Number(series[i]) || 0) < cleanReserve) {
        firstBreachIdx = i;
        break;
      }
    }
    reserve = {
      threshold: cleanReserve,
      headroom: round2(minBalance - cleanReserve),
      isBreached: minBalance < cleanReserve,
      firstBreachMonthLabel: firstBreachIdx >= 0 ? rollingMonths[firstBreachIdx] || "" : null,
    };
  }

  return {
    basisLabel,
    currentIdx,
    latestClosing: (() => {
      const latestIdx = currentIdx > 0 ? currentIdx - 1 : 0;
      const firstYm = Array.isArray(rollingMonthKeys) ? String(rollingMonthKeys[latestIdx] || "").trim() : "";
      const todayYm = typeof todayYmd === "string" && /^\d{4}-\d{2}/.test(todayYmd) ? todayYmd.slice(0, 7) : "";
      const isFutureHorizon = Boolean(firstYm && todayYm && firstYm >= todayYm && currentIdx === 0);
      return {
        amount: round2(Number(series[latestIdx]) || 0),
        monthLabel: rollingMonths[latestIdx] || "",
        index: latestIdx,
        ...(isFutureHorizon ? { isProjectedHorizonStart: true } : {}),
      };
    })(),
    thisMonthNet: {
      amount: netAmount,
      inflows,
      outflows,
      hasInflowOutflow,
      monthLabel: rollingMonths[currentIdx] || "",
      index: currentIdx,
    },
    lowestProjected: {
      amount: round2(minBalance),
      monthLabel: rollingMonths[minIdx] || "",
      index: minIdx,
    },
    peakProjected: {
      amount: round2(maxBalance),
      monthLabel: rollingMonths[maxIdx] || "",
      index: maxIdx,
    },
    ...(reserve ? { reserve } : {}),
  };
}
