import { resolveCalendarFyLabel } from "./fyLabelHelper.js";

const MONTH_INDEX_BY_SHORT = Object.freeze({
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
});

const ADDITIVE_SUMMARY_KEYS = [
  "totalCostBeforeEA",
  "employmentAllowanceUsage",
  "statutoryRecovery",
  "adjustedErNic",
  "totalDeliveryStaffCostPostEA",
  "totalNonDeliveryStaffCostPostEA",
  "totalDueHmrc",
  "totalLeavingBankPayroll",
  "totalLeavingBankHmrc",
  "totalLeavingBankPension",
  "totalLeavingBankMonth",
];

const PAYROLL_FIELD_KEYS = [
  "salary",
  "eeNic",
  "erNic",
  "studentLoan",
  "eePension",
  "erPension",
  "paye",
];

/**
 * Parses a numeric or formatted currency cell into a finite Number (0 for empty/dash).
 */
export function parseSalaryNum(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "").trim();
  if (!cleaned || cleaned === "-") return 0;
  const num = parseFloat(cleaned);
  if (!Number.isFinite(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
}

/**
 * Formats a number as 2-decimal signed currency (e.g., £1,234.56 or -£50.00).
 */
export function formatSignedCurrency(num, sym = "£") {
  const n = Number(num);
  if (!Number.isFinite(n)) return `${sym}0.00`;
  const rounded = Math.sign(n) * (Math.round(Math.abs(n) * 100 + 1e-7) / 100);
  if (rounded === 0) return `${sym}0.00`;
  const sign = rounded < 0 ? "-" : "";
  return `${sign}${sym}${Math.abs(rounded).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Formats a number as whole-unit signed currency (e.g., £12,000) for Dividends totals.
 */
export function formatWholeCurrency(num, sym = "£") {
  const n = Number(num);
  if (!Number.isFinite(n)) return `${sym}0`;
  const rounded = Math.round(n);
  if (rounded === 0) return `${sym}0`;
  const sign = rounded < 0 ? "-" : "";
  return `${sign}${sym}${Math.abs(rounded).toLocaleString("en-GB")}`;
}

function resolveEmployeeNumericField(ea, key) {
  const rawNum = ea?.numeric?.[key];
  if (typeof rawNum === "number" && Number.isFinite(rawNum)) {
    return rawNum;
  }
  return parseSalaryNum(ea?.[key]);
}

function resolveEmployeeNetNumeric(ea) {
  const rawNet = ea?.numeric?.netPayment;
  if (typeof rawNet === "number" && Number.isFinite(rawNet)) {
    return rawNet;
  }
  if (ea?.netPayment !== undefined && ea?.netPayment !== null && ea?.netPayment !== "") {
    return parseSalaryNum(ea.netPayment);
  }
  return (
    resolveEmployeeNumericField(ea, "salary") -
    resolveEmployeeNumericField(ea, "eeNic") -
    resolveEmployeeNumericField(ea, "studentLoan") -
    resolveEmployeeNumericField(ea, "eePension") -
    resolveEmployeeNumericField(ea, "paye")
  );
}

/**
 * Returns true if the employee row has a name and non-zero payroll amounts (or a forecast override).
 */
export function hasEmployeeMonthAmounts(ea) {
  if (!ea?.name || !String(ea.name).trim()) return false;
  if (ea.isForecastOverride) return true;
  return PAYROLL_FIELD_KEYS.some((k) => resolveEmployeeNumericField(ea, k) !== 0);
}

/**
 * Deduplicates, bounds-checks, and sorts selected month indices ascending.
 */
export function normalizeSelectedMonthIndices(indices, totalMonths, fallbackIdx = 0) {
  const count = Number.isInteger(totalMonths) ? totalMonths : 0;
  if (count <= 0) return [];
  const rawList = Array.isArray(indices) ? indices : [indices];
  const seen = new Set();
  for (const item of rawList) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 0 && n < count) {
      seen.add(n);
    }
  }
  if (seen.size === 0) {
    const safeFallback = Math.max(0, Math.min(count - 1, Number.isInteger(fallbackIdx) ? fallbackIdx : 0));
    return [safeFallback];
  }
  return Array.from(seen).sort((a, b) => a - b);
}

/**
 * Groups the loaded 36 months into Financial Year buckets with Q1-Q4 and actual/forecast presets.
 */
export function groupMonthsByFy(months = [], fyConfigs = []) {
  if (!Array.isArray(months) || months.length === 0) return [];

  const isoToFy = new Map();
  if (Array.isArray(fyConfigs)) {
    for (const fy of fyConfigs) {
      for (const mc of fy?.monthCols || []) {
        if (mc?.isoMonth) {
          isoToFy.set(mc.isoMonth, { fyIndex: fy.fyIndex, label: fy.label });
        }
      }
    }
  }

  const groupMap = new Map();
  months.forEach((m, globalIdx) => {
    const fallbackFyIdx = Math.floor(globalIdx / 12);
    const mapped = m?.isoMonth ? isoToFy.get(m.isoMonth) : null;
    const fyIndex = Number.isInteger(m?.fyIndex)
      ? m.fyIndex
      : mapped && Number.isInteger(mapped.fyIndex)
        ? mapped.fyIndex
        : fallbackFyIdx;
    const rawLabel =
      (m?.fyLabel && String(m.fyLabel).trim()) ||
      (mapped?.label && String(mapped.label).trim()) ||
      (fyConfigs?.[fyIndex]?.label && String(fyConfigs[fyIndex].label).trim()) ||
      `FY${fyIndex + 1}`;

    if (!groupMap.has(fyIndex)) {
      groupMap.set(fyIndex, {
        fyIndex,
        label: rawLabel,
        monthIndices: [],
        months: [],
        actualMonthIndices: [],
        forecastMonthIndices: [],
      });
    }
    const g = groupMap.get(fyIndex);
    g.monthIndices.push(globalIdx);
    g.months.push({ ...m, globalIdx });
    if (m?.isActualMonth) {
      g.actualMonthIndices.push(globalIdx);
    } else {
      g.forecastMonthIndices.push(globalIdx);
    }
  });

  return Array.from(groupMap.values())
    .sort((a, b) => a.fyIndex - b.fyIndex)
    .map((g) => {
      const quarters = [];
      for (let q = 0; q < 4; q += 1) {
        const slice = g.monthIndices.slice(q * 3, q * 3 + 3);
        if (slice.length > 0) {
          quarters.push({ label: `Q${q + 1}`, monthIndices: slice });
        }
      }
      return {
        ...g,
        label: resolveCalendarFyLabel({
          rawHeader: g.label,
          months: g.months,
          fallback: g.label,
        }),
        quarters,
      };
    });
}

/**
 * Formats a concise human-readable label and full tooltip for the selected month indices.
 */
export function formatPeriodLabel(months = [], selectedIndices = [], fyGroups = []) {
  const normalized = normalizeSelectedMonthIndices(selectedIndices, months.length, 0);
  if (normalized.length === 0) {
    return {
      shortLabel: "",
      fullTooltip: "",
      isSingle: true,
      isFullFy: false,
      matchedFyIndex: null,
      matchedFyLabel: null,
      isContiguous: true,
      monthCount: 0,
    };
  }

  const selected = normalized.map((i) => months[i]).filter(Boolean);
  const count = selected.length;

  if (count === 1) {
    const lbl = selected[0]?.label || "";
    return {
      shortLabel: lbl,
      fullTooltip: lbl,
      isSingle: true,
      isFullFy: false,
      matchedFyIndex: null,
      matchedFyLabel: null,
      isContiguous: true,
      monthCount: 1,
    };
  }

  const groups = Array.isArray(fyGroups) && fyGroups.length > 0 ? fyGroups : groupMonthsByFy(months);
  for (const fy of groups) {
    if (
      fy.monthIndices.length > 1 &&
      fy.monthIndices.length === count &&
      fy.monthIndices.every((idx, pos) => idx === normalized[pos])
    ) {
      const firstLbl = selected[0]?.label || "";
      const lastLbl = selected[count - 1]?.label || "";
      return {
        shortLabel: `Full ${fy.label}`,
        fullTooltip: `${fy.label} (${firstLbl} – ${lastLbl}, ${count} months)`,
        isSingle: false,
        isFullFy: true,
        matchedFyIndex: fy.fyIndex,
        matchedFyLabel: fy.label,
        isContiguous: true,
        monthCount: count,
      };
    }
  }

  const isContiguous = normalized.every((idx, pos) => pos === 0 || idx === normalized[pos - 1] + 1);
  if (isContiguous) {
    const firstLbl = selected[0]?.label || "";
    const lastLbl = selected[count - 1]?.label || "";
    const label = `${firstLbl} – ${lastLbl} (${count} months)`;
    return {
      shortLabel: label,
      fullTooltip: selected.map((m) => m.label).join(", "),
      isSingle: false,
      isFullFy: false,
      matchedFyIndex: null,
      matchedFyLabel: null,
      isContiguous: true,
      monthCount: count,
    };
  }

  const labels = selected.map((m) => m.label).filter(Boolean);
  const fullTooltip = labels.join(", ");
  const shortLabel =
    count <= 3
      ? labels.join(" + ")
      : `${labels[0]} + ${labels[1]} + ${count - 2} more (${count} months)`;

  return {
    shortLabel,
    fullTooltip,
    isSingle: false,
    isFullFy: false,
    matchedFyIndex: null,
    matchedFyLabel: null,
    isContiguous: false,
    monthCount: count,
  };
}

function parseMonthYearFromMonthObj(m) {
  if (m?.isoMonth) {
    const match = String(m.isoMonth).trim().match(/^(\d{4})-(\d{2})$/);
    if (match) {
      return { year: parseInt(match[1], 10), month1: parseInt(match[2], 10) };
    }
  }
  if (m?.label) {
    const match = String(m.label).trim().match(/^([A-Za-z]{3})\s*'?(\d{2,4})$/);
    if (match) {
      const mIdx = MONTH_INDEX_BY_SHORT[match[1].toLowerCase()];
      if (mIdx !== undefined) {
        let yr = parseInt(match[2], 10);
        if (yr < 100) yr += 2000;
        return { year: yr, month1: mIdx + 1 };
      }
    }
  }
  return null;
}

/**
 * Detects whether a set of selected months spans across an April UK tax-year reset.
 */
export function detectTaxYearSpan(selectedMonths = []) {
  const earliestLabel = selectedMonths[0]?.label || "";
  const taxYears = new Set();
  for (const m of selectedMonths) {
    const ym = parseMonthYearFromMonthObj(m);
    if (!ym) continue;
    const ukTaxYear = ym.month1 >= 4 ? ym.year : ym.year - 1;
    taxYears.add(ukTaxYear);
  }
  return {
    spansTaxYears: taxYears.size > 1,
    earliestLabel,
    openingMonthLabel: earliestLabel,
    taxYearCount: taxYears.size,
  };
}

function buildEmpKey(ea, fallbackIdx = 0) {
  return ea?.employeeUuid || (ea?.sheetRow ? `row_${ea.sheetRow}` : `idx_${ea?.employeeIndex ?? fallbackIdx}`);
}

function buildMixedTypeSummary(actualCount, forecastOverrideCount, forecastCount) {
  const parts = [];
  if (actualCount > 0) parts.push(`${actualCount} actual`);
  if (forecastOverrideCount > 0) parts.push(`${forecastOverrideCount} edited`);
  if (forecastCount > 0) parts.push(`${forecastCount} forecast`);
  return parts.join(" · ");
}

/**
 * Aggregates employee amounts, 3-tier footer totals, net payment totals, and financial/bank summaries
 * across any single or multi-month selection.
 */
export function aggregateSelectedMonths(months = [], selectedIndices = [], { currencySym = "£" } = {}) {
  if (!Array.isArray(months) || months.length === 0) return null;
  const normalized = normalizeSelectedMonthIndices(selectedIndices, months.length, 0);
  const selectedMonths = normalized.map((i) => months[i]).filter(Boolean);
  if (selectedMonths.length === 0) return null;

  if (selectedMonths.length === 1) {
    const m = selectedMonths[0];
    return {
      isMultiMonth: false,
      selectedIndices: normalized,
      selectedMonths,
      month: m,
      colTotals: m.colTotals,
      netPaymentTotals: m.netPaymentTotals,
      summary: m.summary,
      summaryNum: m.summaryNum || null,
      eaBfMeta: null,
      employeeAmounts: m.employeeAmounts || [],
      periodStatus: m.isActualMonth ? "actual" : "forecast",
      actualMonthCount: m.isActualMonth ? 1 : 0,
      forecastMonthCount: m.isActualMonth ? 0 : 1,
      editedForecastMonthCount: !m.isActualMonth && m.hasForecastOverrides ? 1 : 0,
      partialActualMonthLabels: [],
    };
  }

  let actualMonthCount = 0;
  let forecastMonthCount = 0;
  let editedForecastMonthCount = 0;
  const partialActualMonthLabels = [];

  for (const m of selectedMonths) {
    if (m.isActualMonth) {
      actualMonthCount += 1;
      const hasForecastRow = (m.employeeAmounts || []).some((ea) => hasEmployeeMonthAmounts(ea) && !ea.isActual);
      if (hasForecastRow && m.label) {
        partialActualMonthLabels.push(m.label);
      }
    } else {
      forecastMonthCount += 1;
      if (m.hasForecastOverrides) {
        editedForecastMonthCount += 1;
      }
    }
  }

  const periodStatus =
    actualMonthCount === selectedMonths.length
      ? "actual"
      : forecastMonthCount === selectedMonths.length
        ? "forecast"
        : "mixed";

  // Employee aggregation
  const empAccMap = new Map();
  const empRowByMonth = new Map();

  selectedMonths.forEach((m) => {
    const monthLookup = new Map();
    for (const ea of m.employeeAmounts || []) {
      const k = buildEmpKey(ea, ea?.employeeIndex);
      monthLookup.set(k, ea);
      if (!ea?.name || !String(ea.name).trim()) continue;
      if (!empAccMap.has(k)) {
        empAccMap.set(k, {
          rowKey: k,
          employeeIndex: ea.employeeIndex ?? empAccMap.size,
          sheetRow: ea.sheetRow ?? null,
          employeeUuid: ea.employeeUuid || null,
          name: ea.name,
          sums: {
            salary: 0,
            eeNic: 0,
            erNic: 0,
            studentLoan: 0,
            eePension: 0,
            erPension: 0,
            paye: 0,
            netPayment: 0,
          },
          actualCount: 0,
          forecastOverrideCount: 0,
          forecastCount: 0,
          activeMonthCount: 0,
          hasAnyAmounts: false,
          hasTemporaryAdjustment: false,
          temporaryAdjustmentSummaries: [],
          statutoryRecoveryAmount: 0,
        });
      }
      const acc = empAccMap.get(k);
      if (ea.hasTemporaryAdjustment) {
        acc.hasTemporaryAdjustment = true;
        const lbl = String(ea.temporaryAdjustmentSummary || "").trim();
        if (lbl && !acc.temporaryAdjustmentSummaries.includes(lbl)) {
          acc.temporaryAdjustmentSummaries.push(lbl);
        }
      }
      if (Number.isFinite(Number(ea.statutoryRecoveryAmount))) {
        acc.statutoryRecoveryAmount += Number(ea.statutoryRecoveryAmount);
      }
      if (hasEmployeeMonthAmounts(ea)) {
        acc.hasAnyAmounts = true;
        acc.activeMonthCount += 1;
        for (const fk of PAYROLL_FIELD_KEYS) {
          acc.sums[fk] += resolveEmployeeNumericField(ea, fk);
        }
        acc.sums.netPayment += resolveEmployeeNetNumeric(ea);
        if (ea.isActual) acc.actualCount += 1;
        else if (ea.isForecastOverride) acc.forecastOverrideCount += 1;
        else acc.forecastCount += 1;
      }
    }
    empRowByMonth.set(m.monthIndex, monthLookup);
  });

  const sortedAccs = Array.from(empAccMap.values()).sort((a, b) => a.employeeIndex - b.employeeIndex);
  const employeeAmounts = sortedAccs.map((acc) => {
    const monthlyBreakdown = selectedMonths.map((m) => {
      const ea = empRowByMonth.get(m.monthIndex)?.get(acc.rowKey) || null;
      const eaHasAmt = ea ? hasEmployeeMonthAmounts(ea) : false;
      const netVal = ea ? resolveEmployeeNetNumeric(ea) : 0;
      const zeroStr = formatSignedCurrency(0, currencySym);
      return {
        monthIndex: m.monthIndex,
        label: m.label,
        isoMonth: m.isoMonth || null,
        salary: ea?.salary || zeroStr,
        eeNic: ea?.eeNic || zeroStr,
        erNic: ea?.erNic || zeroStr,
        studentLoan: ea?.studentLoan || zeroStr,
        eePension: ea?.eePension || zeroStr,
        erPension: ea?.erPension || zeroStr,
        paye: ea?.paye || zeroStr,
        netPayment: ea?.netPayment || formatSignedCurrency(netVal, currencySym),
        isActual: Boolean(ea?.isActual),
        isForecastOverride: Boolean(ea?.isForecastOverride),
        type: ea?.type || (ea?.isActual ? "actual" : ea?.isForecastOverride ? "forecast_override" : "forecast"),
        hasAmounts: eaHasAmt,
        hasTemporaryAdjustment: Boolean(ea?.hasTemporaryAdjustment),
        temporaryAdjustmentSummary: ea?.temporaryAdjustmentSummary || "",
        statutoryRecoveryAmount: Number(ea?.statutoryRecoveryAmount) || 0,
      };
    });

    const activeTotal = acc.actualCount + acc.forecastOverrideCount + acc.forecastCount;
    let aggType = "forecast";
    if (activeTotal > 0) {
      if (acc.actualCount === activeTotal) aggType = "actual";
      else if (acc.forecastOverrideCount === activeTotal) aggType = "forecast_override";
      else if (acc.forecastCount === activeTotal) aggType = "forecast";
      else aggType = "mixed";
    }

    return {
      employeeIndex: acc.employeeIndex,
      sheetRow: acc.sheetRow,
      employeeUuid: acc.employeeUuid,
      name: acc.name,
      isActual: aggType === "actual",
      isForecastOverride: aggType === "forecast_override",
      type: aggType,
      typeSummary: aggType === "mixed" ? buildMixedTypeSummary(acc.actualCount, acc.forecastOverrideCount, acc.forecastCount) : "",
      activeMonthCount: acc.activeMonthCount,
      hasAnyAmounts: acc.hasAnyAmounts,
      hasTemporaryAdjustment: acc.hasTemporaryAdjustment,
      temporaryAdjustmentSummary: acc.temporaryAdjustmentSummaries.join("; "),
      statutoryRecoveryAmount: Math.round(acc.statutoryRecoveryAmount * 100) / 100,
      salary: formatSignedCurrency(acc.sums.salary, currencySym),
      eeNic: formatSignedCurrency(acc.sums.eeNic, currencySym),
      erNic: formatSignedCurrency(acc.sums.erNic, currencySym),
      studentLoan: formatSignedCurrency(acc.sums.studentLoan, currencySym),
      eePension: formatSignedCurrency(acc.sums.eePension, currencySym),
      erPension: formatSignedCurrency(acc.sums.erPension, currencySym),
      paye: formatSignedCurrency(acc.sums.paye, currencySym),
      netPayment: formatSignedCurrency(acc.sums.netPayment, currencySym),
      numeric: { ...acc.sums },
      monthlyBreakdown,
    };
  });

  // 3-tier column totals + net payment totals
  const colTotals = { all: [], delivery: [], nonDelivery: [] };
  const netPaymentTotals = {};

  for (const tier of ["all", "delivery", "nonDelivery"]) {
    const colSums = [0, 0, 0, 0, 0, 0, 0];
    let netSum = 0;

    for (const m of selectedMonths) {
      const numArr = m.colTotalsNum?.[tier];
      const fmtArr = m.colTotals?.[tier];
      for (let i = 0; i < 7; i += 1) {
        const raw = numArr?.[i];
        colSums[i] += typeof raw === "number" && Number.isFinite(raw) ? raw : parseSalaryNum(fmtArr?.[i]);
      }

      const rawNet = m.netPaymentTotalsNum?.[tier];
      if (typeof rawNet === "number" && Number.isFinite(rawNet)) {
        netSum += rawNet;
      } else if (m.netPaymentTotals?.[tier] !== undefined && m.netPaymentTotals?.[tier] !== null && m.netPaymentTotals?.[tier] !== "") {
        netSum += parseSalaryNum(m.netPaymentTotals[tier]);
      } else {
        const getColVal = (idx) => {
          const r = numArr?.[idx];
          return typeof r === "number" && Number.isFinite(r) ? r : parseSalaryNum(fmtArr?.[idx]);
        };
        netSum += getColVal(0) - getColVal(1) - getColVal(3) - getColVal(4) - getColVal(6);
      }
    }

    colTotals[tier] = colSums.map((val) => formatSignedCurrency(val, currencySym));
    netPaymentTotals[tier] = formatSignedCurrency(netSum, currencySym);
  }

  // Summary aggregation (10 additive metrics + point-in-time opening EA b/f)
  const summary = {};
  for (const key of ADDITIVE_SUMMARY_KEYS) {
    let sum = 0;
    for (const m of selectedMonths) {
      const raw = m.summaryNum?.[key];
      sum += typeof raw === "number" && Number.isFinite(raw) ? raw : parseSalaryNum(m.summary?.[key]);
    }
    summary[key] = formatSignedCurrency(sum, currencySym);
  }

  const firstMonth = selectedMonths[0];
  summary.employmentAllowanceBf =
    firstMonth?.summary?.employmentAllowanceBf && String(firstMonth.summary.employmentAllowanceBf).trim() !== ""
      ? firstMonth.summary.employmentAllowanceBf
      : formatSignedCurrency(firstMonth?.summaryNum?.employmentAllowanceBf ?? 0, currencySym);

  return {
    isMultiMonth: true,
    selectedIndices: normalized,
    selectedMonths,
    month: null,
    colTotals,
    netPaymentTotals,
    summary,
    eaBfMeta: detectTaxYearSpan(selectedMonths),
    employeeAmounts,
    periodStatus,
    actualMonthCount,
    forecastMonthCount,
    editedForecastMonthCount,
    partialActualMonthLabels,
  };
}

/**
 * Computes totals across the selected months for the Dividends in lieu of salary section,
 * spanning all FYs in `dividends.fyConfigs` and identifying highlighted cells in `currentFy`.
 */
export function computeDividendsSelectedTotals(dividends, selectedMonths = [], currentFy = null, sym = "£") {
  const selectedIsoSet = new Set();
  const selectedLabelSet = new Set();
  for (const m of selectedMonths || []) {
    if (m?.isoMonth) selectedIsoSet.add(String(m.isoMonth).trim());
    if (m?.label) selectedLabelSet.add(String(m.label).trim().toLowerCase());
  }

  const isMonthMatched = (divMonth) => {
    if (!divMonth) return false;
    if (divMonth.isoMonth && selectedIsoSet.size > 0) {
      return selectedIsoSet.has(String(divMonth.isoMonth).trim());
    }
    if (divMonth.label) {
      return selectedLabelSet.has(String(divMonth.label).trim().toLowerCase());
    }
    return false;
  };

  let sum118 = 0;
  let sum119 = 0;
  let sumDel = 0;
  let sumNonDel = 0;
  let matchedCount = 0;
  let inCurrentFyCount = 0;
  let hasAnyRow119Data = Boolean(currentFy?.row119?.hasData);

  const selectedCurrentFyIdxSet = new Set();
  const selectedKeySet = new Set();

  for (const fy of dividends?.fyConfigs || []) {
    const isCurrent = Boolean(currentFy && fy.fyIndex === currentFy.fyIndex);
    const cols = fy.monthCols || [];
    for (let idx = 0; idx < cols.length; idx += 1) {
      const mc = cols[idx];
      const cell118 = fy.row118?.months?.[idx];
      const cell119 = fy.row119?.months?.[idx];
      const cellDel = fy.totalsDelivery?.months?.[idx];
      const cellNonDel = fy.totalsNonDelivery?.months?.[idx];

      if (!isMonthMatched(mc || cell118)) continue;

      matchedCount += 1;
      if (isCurrent) {
        inCurrentFyCount += 1;
        selectedCurrentFyIdxSet.add(idx);
        const mk = mc?.isoMonth || mc?.colLetter || String(idx);
        selectedKeySet.add(mk);
      }

      const v118 = parseSalaryNum(cell118?.value);
      const v119 = parseSalaryNum(cell119?.value);
      if (v119 !== 0 || fy.row119?.hasData) hasAnyRow119Data = true;
      sum118 += v118;
      sum119 += v119;
      sumDel += parseSalaryNum(cellDel?.value);
      sumNonDel += parseSalaryNum(cellNonDel?.value);
    }
  }

  return {
    selectedCurrentFyIdxSet,
    selectedKeySet,
    matchedCount,
    inCurrentFyCount,
    outsideCurrentFyCount: Math.max(0, matchedCount - inCurrentFyCount),
    hasAnyRow119Data,
    row118Total: formatWholeCurrency(sum118, sym),
    row119Total: formatWholeCurrency(sum119, sym),
    deliveryTotal: formatWholeCurrency(sumDel, sym),
    nonDeliveryTotal: formatWholeCurrency(sumNonDel, sym),
  };
}

/**
 * Normalizes a 7-column payroll amount tuple into a stable signature string for
 * standing future override detection.
 * @param {any[]} amounts7
 * @returns {string}
 */
export function buildPayrollOverrideSignature(amounts7) {
  return Array.from({ length: 7 }, (_, i) => {
    const n = parseSalaryNum(amounts7?.[i]);
    const r = Math.round(n * 100) / 100;
    return r === 0 ? "0" : String(r);
  }).join("|");
}

/**
 * Detects standing future sheet-level salary overrides (e.g. an overseas EoR employee
 * with identical flat 7-column override figures pre-filled across multiple consecutive
 * current/future months) when zero other employees have non-standing payroll actuals
 * in those months.
 *
 * Returns a `Set<string>` of `${empKey}::${ym}` entries that should be treated as
 * forecast overrides rather than payroll actuals.
 *
 * @param {{
 *   employeeOverrideSigsByYm?: Map<string, Map<string, string>> | Record<string, Record<string, string>>,
 *   allIsoMonths?: string[],
 *   currentCalendarYm?: string,
 * }} [opts]
 * @returns {Set<string>}
 */
export function computeStandingFutureSheetOverrideMap({
  employeeOverrideSigsByYm = new Map(),
  allIsoMonths = [],
  currentCalendarYm = "",
} = {}) {
  /** @type {Set<string>} */
  const inferred = new Set();
  const now = new Date();
  const curYm =
    typeof currentCalendarYm === "string" && /^\d{4}-\d{2}$/.test(currentCalendarYm.trim())
      ? currentCalendarYm.trim()
      : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

  /** @type {Map<string, Map<string, string>>} */
  const empMap = new Map();
  /** @type {Set<string>} */
  const monthSet = new Set();
  for (const ym of Array.isArray(allIsoMonths) ? allIsoMonths : []) {
    if (typeof ym === "string" && /^\d{4}-\d{2}$/.test(ym)) monthSet.add(ym);
  }

  const addEntry = (empKey, ym, sig) => {
    if (!empKey || !ym || !/^\d{4}-\d{2}$/.test(ym) || typeof sig !== "string" || !sig) return;
    monthSet.add(ym);
    if (!empMap.has(empKey)) empMap.set(empKey, new Map());
    empMap.get(empKey).set(ym, sig);
  };

  if (employeeOverrideSigsByYm instanceof Map) {
    for (const [empKey, inner] of employeeOverrideSigsByYm.entries()) {
      if (inner instanceof Map) {
        for (const [ym, sig] of inner.entries()) addEntry(String(empKey), String(ym), String(sig));
      } else if (inner && typeof inner === "object") {
        for (const [ym, sig] of Object.entries(inner)) addEntry(String(empKey), String(ym), String(sig));
      }
    }
  } else if (employeeOverrideSigsByYm && typeof employeeOverrideSigsByYm === "object") {
    for (const [empKey, inner] of Object.entries(employeeOverrideSigsByYm)) {
      if (!inner || typeof inner !== "object") continue;
      for (const [ym, sig] of Object.entries(inner)) addEntry(String(empKey), String(ym), String(sig));
    }
  }

  const sortedMonths = Array.from(monthSet).sort();
  if (sortedMonths.length === 0 || empMap.size === 0) return inferred;

  const monthPos = new Map();
  sortedMonths.forEach((ym, idx) => monthPos.set(ym, idx));

  const candidatePairs = new Set();
  /** @type {Map<string, string[]>} */
  const untaggedByYm = new Map();

  for (const [empKey, ymSigs] of empMap.entries()) {
    for (const [ym, sig] of ymSigs.entries()) {
      if (ym < curYm) continue;
      if (!untaggedByYm.has(ym)) untaggedByYm.set(ym, []);
      untaggedByYm.get(ym).push(empKey);

      const pos = monthPos.get(ym);
      const prevYm = pos > 0 ? sortedMonths[pos - 1] : null;
      const nextYm = pos < sortedMonths.length - 1 ? sortedMonths[pos + 1] : null;
      const matchesNextFuture = Boolean(nextYm && nextYm > curYm && ymSigs.get(nextYm) === sig);
      const matchesPrevStanding = Boolean(ym > curYm && prevYm && prevYm >= curYm && ymSigs.get(prevYm) === sig);
      if (matchesNextFuture || matchesPrevStanding) {
        candidatePairs.add(`${empKey}::${ym}`);
      }
    }
  }

  for (const [ym, empKeys] of untaggedByYm.entries()) {
    if (empKeys.length === 0) continue;
    if (empKeys.every((ek) => candidatePairs.has(`${ek}::${ym}`))) {
      for (const ek of empKeys) {
        inferred.add(`${ek}::${ym}`);
      }
    }
  }

  return inferred;
}
