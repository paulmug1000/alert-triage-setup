/**
 * Pure dual-bucket direct-costs & Income-mode net-income row synthesis helpers
 * for `PortalNBToFindView.jsx`.
 */

/**
 * Resolves Wave 10 dual contractor / pass-through percentages and visibility
 * flags from an NB to Find detail payload.
 */
export function resolveNbToFindDualBucketState({
  activeDetail,
  isRevenueMode,
  isPassThroughCosts,
  parsedDirectCostsPct,
  directCostsPctStr,
  dcTerm,
}) {
  const useDirectContractorCosts =
    typeof activeDetail?.useDirectContractorCosts === "boolean"
      ? activeDetail.useDirectContractorCosts
      : typeof activeDetail?.settings?.useDirectContractorCosts === "boolean"
        ? activeDetail.settings.useDirectContractorCosts
        : Boolean(isRevenueMode && !isPassThroughCosts);
  const useDirectPassthroughCosts =
    typeof activeDetail?.useDirectPassthroughCosts === "boolean"
      ? activeDetail.useDirectPassthroughCosts
      : typeof activeDetail?.settings?.useDirectPassthroughCosts === "boolean"
        ? activeDetail.settings.useDirectPassthroughCosts
        : Boolean(isPassThroughCosts);
  const hasBothDcBuckets = Boolean(useDirectContractorCosts && useDirectPassthroughCosts);
  const isPassThroughOnly = Boolean(!useDirectContractorCosts && useDirectPassthroughCosts);
  const hasAnyDcBucket = Boolean(useDirectContractorCosts || useDirectPassthroughCosts);
  const rawContrRatio = activeDetail?.contractorPctRatio ?? activeDetail?.settings?.contractorPctRatio;
  const rawPtRatio = activeDetail?.passthroughPctRatio ?? activeDetail?.settings?.passthroughPctRatio;
  const hasExplicitContrRatio = rawContrRatio !== null && rawContrRatio !== undefined && String(rawContrRatio).trim() !== "" && Number.isFinite(Number(rawContrRatio));
  const hasExplicitPtRatio = rawPtRatio !== null && rawPtRatio !== undefined && String(rawPtRatio).trim() !== "" && Number.isFinite(Number(rawPtRatio));
  const contractorPctRatio = hasExplicitContrRatio
    ? Number(rawContrRatio)
    : useDirectContractorCosts && !useDirectPassthroughCosts
      ? parsedDirectCostsPct / 100
      : 0;
  const passthroughPctRatio = hasExplicitPtRatio
    ? Number(rawPtRatio)
    : isPassThroughOnly
      ? parsedDirectCostsPct / 100
      : 0;
  const directContractorCostsPctStr =
    activeDetail?.directContractorCostsPct ??
    activeDetail?.settings?.directContractorCostsPct ??
    `${Math.round(contractorPctRatio * 10000) / 100}%`;
  const directPassthroughCostsPctStr =
    activeDetail?.directPassthroughCostsPct ??
    activeDetail?.settings?.directPassthroughCostsPct ??
    `${Math.round(passthroughPctRatio * 10000) / 100}%`;
  const effectiveTotalDcPct = hasBothDcBuckets
    ? Math.round((contractorPctRatio + passthroughPctRatio) * 10000) / 100
    : isPassThroughOnly
      ? Math.round(passthroughPctRatio * 10000) / 100
      : useDirectContractorCosts && !useDirectPassthroughCosts
        ? Math.round(contractorPctRatio * 10000) / 100
        : parsedDirectCostsPct;
  const effectiveTotalDcPctStr = `${effectiveTotalDcPct}%`;
  const isDcManualMode = effectiveTotalDcPct === 0;
  const hasExplicitV10Flags =
    typeof activeDetail?.useDirectContractorCosts === "boolean" ||
    typeof activeDetail?.settings?.useDirectContractorCosts === "boolean" ||
    typeof activeDetail?.useDirectPassthroughCosts === "boolean" ||
    typeof activeDetail?.settings?.useDirectPassthroughCosts === "boolean";
  const showDirectCostsRow = hasExplicitV10Flags
    ? Boolean(hasAnyDcBucket || !isDcManualMode)
    : Boolean(isRevenueMode || hasAnyDcBucket || !isDcManualMode);
  const rowDPillText = isDcManualMode
    ? "Manual amounts (0%)"
    : hasBothDcBuckets
      ? `${directContractorCostsPctStr} contractor + ${directPassthroughCostsPctStr} pass-through (${effectiveTotalDcPctStr} total)`
      : isPassThroughOnly
        ? `${directPassthroughCostsPctStr} of gross revenue`
        : useDirectContractorCosts && !useDirectPassthroughCosts
          ? `${directContractorCostsPctStr} of revenue`
          : `${directCostsPctStr} of revenue`;
  return {
    useDirectContractorCosts,
    useDirectPassthroughCosts,
    hasBothDcBuckets,
    isPassThroughOnly,
    hasAnyDcBucket,
    contractorPctRatio,
    passthroughPctRatio,
    directContractorCostsPctStr,
    directPassthroughCostsPctStr,
    effectiveTotalDcPct,
    effectiveTotalDcPctStr,
    isDcManualMode,
    showDirectCostsRow,
    rowDPillText,
    dcTerm,
  };
}

/**
 * Checks whether Row D holds any non-zero value in an open month and builds the
 * synthesized net-income row (`Row 18 - Row 19`) for Income + pass-through mode.
 */
export function buildNbToFindNetIncomeState({
  isRevenueMode,
  useDirectPassthroughCosts,
  passthroughPctRatio,
  isPassThroughOnly,
  dcTerm,
  monthHeaders,
  monthActiveFlags,
  nbOutputMonths,
  directCostMonths,
  thousandsSeparator,
  formatGBP,
  parseNbAmount,
  activeMode,
  fyRow18,
  nbOutputTotal,
  isDcManualMode,
  fyRow23,
  directCostTotal,
}) {
  const toNum = (m) =>
    m?.numericValue !== undefined && Number.isFinite(Number(m.numericValue))
      ? Number(m.numericValue)
      : parseNbAmount(m?.displayOverride ?? m?.value, thousandsSeparator);
  const rowDHasNonZero = directCostMonths.some((m, idx) => {
    if (String(monthActiveFlags[idx]?.value || "Yes").toLowerCase() === "no") return false;
    const n = toNum(m);
    return Number.isFinite(n) && Math.abs(n) >= 0.005;
  });
  const isIncomeWithPassthrough = Boolean(
    !isRevenueMode && useDirectPassthroughCosts && (passthroughPctRatio > 0 || rowDHasNonZero)
  );
  const rowDLabelText =
    isIncomeWithPassthrough || isPassThroughOnly
      ? "Direct pass-through costs"
      : `Estimated ${dcTerm} on new business`;
  if (!isIncomeWithPassthrough) {
    return { isIncomeWithPassthrough: false, nbNetIncomeRow: null, rowDLabelText };
  }
  let sumMonths = 0;
  const months = monthHeaders.map((_, idx) => {
    if (String(monthActiveFlags[idx]?.value || "Yes").toLowerCase() === "no") {
      return { value: formatGBP(0), numericValue: 0, isClosed: true };
    }
    const netNum = Math.max(0, (toNum(nbOutputMonths[idx]) || 0) - (toNum(directCostMonths[idx]) || 0));
    sumMonths += netNum;
    return { value: formatGBP(netNum), numericValue: netNum, isClosed: false };
  });
  const r18TotRaw =
    activeMode !== "manual" && Number.isFinite(fyRow18?.numericTotal)
      ? Number(fyRow18.numericTotal)
      : parseNbAmount(nbOutputTotal, thousandsSeparator);
  const r19TotRaw =
    !isDcManualMode && Number.isFinite(fyRow23?.numericTotal)
      ? Number(fyRow23.numericTotal)
      : parseNbAmount(directCostTotal, thousandsSeparator);
  const hasClosedMonth = monthActiveFlags.some((f) => String(f?.value || "Yes").toLowerCase() === "no");
  const netTotal =
    !hasClosedMonth && Number.isFinite(r18TotRaw) && Number.isFinite(r19TotRaw)
      ? Math.max(0, r18TotRaw - r19TotRaw)
      : sumMonths;
  return {
    isIncomeWithPassthrough: true,
    nbNetIncomeRow: { months, total: formatGBP(netTotal), numericTotal: netTotal },
    rowDLabelText,
  };
}

/**
 * Extracts exact numeric series & FY totals (using the synthesized net-income
 * row when Income + pass-through mode is active) and computes KPI summaries.
 */
export function buildNbToFindKpisForDetail({
  showKpis,
  nbData,
  performanceData,
  selectedYear,
  fyLabels,
  thousandsSeparator,
  activeDetail,
  activeMode,
  fyRow18,
  isIncomeWithPassthrough,
  nbNetIncomeRow,
  nbOutputMonths,
  directCostMonths,
  nbOutputTotal,
  directCostTotal,
  parseMoney,
  computeNbToFindKpis,
}) {
  if (!showKpis || !nbData) return null;
  const toExactArr = (arr) =>
    Array.isArray(arr) && arr.length > 0
      ? arr.map((m) => {
          if (m?.isClosed && m?.displayOverride !== undefined) return parseMoney(m.displayOverride, thousandsSeparator) || 0;
          if (m?.numericValue !== undefined && Number.isFinite(Number(m.numericValue))) return Number(m.numericValue);
          return parseMoney(m?.displayOverride ?? m?.value, thousandsSeparator) || 0;
        })
      : undefined;
  const exactMonthAmounts =
    isIncomeWithPassthrough && nbNetIncomeRow
      ? nbNetIncomeRow.months.map((m) => m.numericValue)
      : toExactArr(nbOutputMonths);
  const exactDirectCostAmounts = toExactArr(directCostMonths);
  const exactFyTotal =
    isIncomeWithPassthrough && nbNetIncomeRow
      ? nbNetIncomeRow.numericTotal
      : activeDetail
        ? (activeMode !== "manual" && Number.isFinite(fyRow18?.numericTotal)
            ? Number(fyRow18.numericTotal)
            : parseMoney(nbOutputTotal, thousandsSeparator))
        : undefined;
  const exactDcTotal = activeDetail ? parseMoney(directCostTotal, thousandsSeparator) : undefined;
  return computeNbToFindKpis({
    nbData,
    performanceData,
    selectedYear,
    fyLabel: fyLabels?.[selectedYear] || `FY${selectedYear}`,
    thousandsSeparator,
    exactMonthAmounts,
    exactDirectCostAmounts,
    exactFyTotal: Number.isFinite(exactFyTotal) ? exactFyTotal : undefined,
    exactDcTotal: Number.isFinite(exactDcTotal) ? exactDcTotal : undefined,
  });
}
