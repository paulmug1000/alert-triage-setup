// Extracted verbatim from components/BudgetView.jsx (portalOverviewModel & tableRows).

import { hasNBToFindInBudget, hasNBToFindInPerformance, parseMoney } from "../../services/deepDiveHelper";
import { useMemo } from "react";
import { POST_TAX_PROFIT_ACCENT, POST_TAX_PROFIT_BAR_BG } from "../portal/BelowOperatingProfitToggle";

export function computePortalOverviewModel({
  allFYData,
  canManageBudget,
  canViewSalaries,
  data,
  effectiveDirectCostsMode,
  effectiveFyIdx,
  effectiveIsRevMode,
  hasTypedPortalBudget,
  isSeniorRestricted,
  keyData,
  portalMathVals,
  portalRawVals,
  thousandsSeparator,
}) {
    if (canManageBudget || !data || data.hasBudget === false) return null;
    if (!hasTypedPortalBudget && portalRawVals.length === 0) return null;
    const cleanStr = (s) => String(s || "").toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
    const yearMonthOffset = 6 + effectiveFyIdx * 15;
    const resolveLegacyRowPosition = (legacyIdx, fallbackLabel = "", excludeTerms = []) => {
      let effectiveIdx = legacyIdx;
      const matchesRow = (r) => {
        const lbl = cleanStr(r?.[0]);
        if (!lbl) return false;
        if (excludeTerms.some((term) => lbl.includes(cleanStr(term)))) return false;
        if (lbl.includes(cleanStr(fallbackLabel))) return true;
        if (cleanStr(fallbackLabel) === "total costs of sale" && lbl.includes("total cost of sales")) return true;
        return false;
      };
      if (fallbackLabel && (!portalRawVals[legacyIdx] || !matchesRow(portalRawVals[legacyIdx]))) {
        const foundIdx = portalRawVals.findIndex((r) => matchesRow(r));
        if (foundIdx !== -1) effectiveIdx = foundIdx;
      }
      return effectiveIdx;
    };
    const findTypedBudgetRow = (metricKey, fallbackLabel = "", excludeTerms = []) => {
      const typedRows = data?.years?.[effectiveFyIdx]?.rows;
      if (!Array.isArray(typedRows) || typedRows.length === 0) return null;
      const matchesTyped = (r) => {
        const lbl = cleanStr(r?.label);
        if (!lbl) return false;
        if (excludeTerms.some((term) => lbl.includes(cleanStr(term)))) return false;
        if (lbl.includes(cleanStr(fallbackLabel))) return true;
        if (cleanStr(fallbackLabel) === "total costs of sale" && lbl.includes("total cost of sales")) return true;
        return false;
      };
      if (metricKey) {
        const exactByKey = typedRows.find((r) => r?.metricKey === metricKey);
        if (exactByKey && (!fallbackLabel || matchesTyped(exactByKey) || exactByKey.metricKey === metricKey)) {
          return exactByKey;
        }
      }
      return fallbackLabel ? typedRows.find((r) => matchesTyped(r)) || null : null;
    };
    const isBudgetRowMasked = (metricKey, legacyIdx, fallbackLabel = "") => {
      const typedRow = findTypedBudgetRow(metricKey, fallbackLabel);
      if (typedRow) {
        if (typedRow.isRedacted) return true;
        for (let m = 0; m < 12; m++) {
          const rawCell = String(typedRow.values?.[m] ?? "").trim();
          const mathCell = typedRow.mathValues?.[m];
          const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : false;
          if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
        }
        return true;
      }
      const idx = resolveLegacyRowPosition(legacyIdx, fallbackLabel);
      const r = portalRawVals[idx];
      if (!r) return Boolean(isSeniorRestricted);
      for (let m = 0; m < 12; m++) {
        const rawCell = String(r?.[yearMonthOffset + m] ?? "").trim();
        const mathCell = portalMathVals?.[idx]?.[yearMonthOffset + m];
        const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : (String(mathCell ?? "").trim() !== "" && !isNaN(parseFloat(mathCell)));
        if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
      }
      return true;
    };
    const getRowData = (metricKey, legacyIdx, fallbackLabel = "", excludeTerms = []) => {
      const typedRow = findTypedBudgetRow(metricKey, fallbackLabel, excludeTerms);
      if (typedRow) {
        const row = [];
        let total = 0;
        for (let m = 0; m < 12; m++) {
          let val = parseFloat(typedRow.mathValues?.[m]);
          if (isNaN(val)) val = parseMoney(typedRow.values?.[m], thousandsSeparator);
          row.push(val);
          total += val;
        }
        row.push(total);
        return row;
      }
      const effectiveIdx = resolveLegacyRowPosition(legacyIdx, fallbackLabel, excludeTerms);
      if (effectiveIdx === null || !portalRawVals[effectiveIdx]) return new Array(13).fill(0);
      const row = [];
      let total = 0;
      for (let m = 0; m < 12; m++) {
        let val = parseFloat(portalMathVals?.[effectiveIdx]?.[yearMonthOffset + m]);
        if (isNaN(val)) val = parseMoney(portalRawVals?.[effectiveIdx]?.[yearMonthOffset + m], thousandsSeparator);
        row.push(val);
        total += val;
      }
      row.push(total);
      return row;
    };

    const conf = getRowData(effectiveIsRevMode ? "confirmed_revenue" : "confirmed_income", effectiveIsRevMode ? 4 : 20, effectiveIsRevMode ? "confirmed revenue" : "confirmed income");
    const pipe = getRowData(effectiveIsRevMode ? "pipeline_revenue" : "pipeline_income", effectiveIsRevMode ? 5 : 21, effectiveIsRevMode ? "pipeline revenue" : "pipeline income");
    const nb = getRowData(effectiveIsRevMode ? "nb_to_find_revenue" : "nb_to_find_income", effectiveIsRevMode ? 6 : 22, "new business to find");
    const hasPassThroughRow = effectiveIsRevMode && effectiveDirectCostsMode === "Pass-through";
    const staffDel = getRowData("staff_costs_delivery", 28, "staff costs - delivery");
    const dirCosts = hasPassThroughRow ? getRowData("direct_costs_cos", 29, "pass-through costs") : new Array(13).fill(0);
    const expDel = getRowData("other_expenses_delivery", hasPassThroughRow ? 30 : 29, "other expenses - delivery");
    const isNoGrossProfitMode = Boolean(
      keyData?.outgoingsMeta?.useGrossProfitMethod === false ||
        String(keyData?.outgoingsMeta?.useGrossProfitMethod || "").trim().toLowerCase() === "no" ||
        data?.breakdown?.useGpMethod === false ||
        data?.years?.[effectiveFyIdx]?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings") ||
        allFYData?.years?.some((y) => y?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")) ||
        portalRawVals?.some((r) => String(r?.[0] || "").toLowerCase().trim() === "total outgoings")
    );
    const staffNonDel = getRowData("staff_costs_non_delivery", 39, isNoGrossProfitMode ? "staff costs" : "staff costs - non-delivery");
    const expNonDel = getRowData("other_expenses_non_delivery", 40, isNoGrossProfitMode ? "other expenses" : "other expenses - non-delivery");
    const preTotalCoS = getRowData("total_cos", 32, "total costs of sale");
    const preGp = getRowData("gross_profit", 34, "gross profit", ["%", "margin"]);
    const preTotalOverheads = getRowData("total_overheads", 42, isNoGrossProfitMode ? "total outgoings" : "total overheads");
    const preOpProfit = getRowData("operating_profit", 46, "operating profit", ["%", "margin"]);
    const isStaffRedacted = Boolean(
      isSeniorRestricted ||
        !canViewSalaries ||
        (isBudgetRowMasked("staff_costs_delivery", 28, "staff costs - delivery") &&
          isBudgetRowMasked("staff_costs_non_delivery", 39, isNoGrossProfitMode ? "staff costs" : "staff costs - non-delivery") &&
          (preTotalCoS.some((v) => Math.abs(v) > 0) || preTotalOverheads.some((v) => Math.abs(v) > 0)))
    );

    const totalRev = conf.map((v, i) => v + pipe[i] + nb[i]);
    const totalCoS = isStaffRedacted
      ? preTotalCoS
      : effectiveIsRevMode
        ? staffDel.map((v, i) => v + dirCosts[i] + expDel[i])
        : staffDel.map((v, i) => v + expDel[i]);
    const gp = isStaffRedacted ? preGp : totalRev.map((v, i) => v - totalCoS[i]);
    const gpMargin = gp.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
    const totalOverheads = isStaffRedacted ? preTotalOverheads : staffNonDel.map((v, i) => v + expNonDel[i]);
    const overheadsPct = totalOverheads.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
    const opProfit = isStaffRedacted ? preOpProfit : isNoGrossProfitMode ? totalRev.map((v, i) => v - totalOverheads[i]) : gp.map((v, i) => v - totalOverheads[i]);
    const opProfitPct = opProfit.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
    const staffToIncPct = isStaffRedacted ? new Array(13).fill(null) : totalRev.map((v, i) => (totalRev[i] ? (staffDel[i] + staffNonDel[i]) / totalRev[i] : 0));
    const bop =
      data?.belowOperatingProfitByYear?.[effectiveFyIdx] ||
      data?.breakdown?.belowOperatingProfitByFy?.[effectiveFyIdx] ||
      null;

    return {
      useGpMethod: !isNoGrossProfitMode,
      assumedDcActive: false,
      conf,
      pipe,
      nb,
      totalRev,
      staffDel,
      dirCosts,
      expDel,
      totalCoS,
      gp,
      gpMargin,
      staffNonDel,
      expNonDel,
      totalOverheads,
      overheadsPct,
      opProfit,
      opProfitPct,
      staffToIncPct,
      isStaffRedacted,
      belowOperatingProfit: bop,
      breakdown: data?.breakdown || null,
      breakdownYearIndex: effectiveFyIdx,
    };
}

export function computeBudgetOverviewTableRows({
  activeOverviewModel,
  allFYData,
  budgetData,
  canManageBudget,
  data,
  effectiveDirectCostsMode,
  effectiveIsRevMode,
  showBelowOpProfit,
}) {
    if (!activeOverviewModel) return [];

    const rows = [];
    const addSpacer = (height = 6) => rows.push({ type: "spacer", height });
    const addSectionHeader = (label) => rows.push({ type: "section", label });

    const addDataRow = (
      label,
      dataArr,
      isCurrency,
      isBigTotal,
      isMargin,
      bg,
      color,
      isBold = false,
      isEditable = false,
      sheetRow = null,
      ddType = null,
      isRedacted = false
    ) => {
      let accentBar = null;
      const l = String(label || "").toLowerCase();
      if (l.includes("gross profit margin") || l.includes("gross profit %")) accentBar = "#e69138";
      else if (l.includes("overheads as %") || l.includes("overheads %") || l.includes("outgoings as %") || l.includes("outgoings %")) accentBar = "#45818e";
      else if (l.includes("operating profit %")) accentBar = "#1155cc";
      else if (l.includes("post-tax profit %")) accentBar = POST_TAX_PROFIT_ACCENT;
      else if (l.includes("staff costs to")) accentBar = "#64748b";

      rows.push({
        type: "data",
        label,
        data: dataArr,
        isCurrency,
        isBigTotal,
        isMargin,
        isRedacted,
        accentBar,
        bg: bg || "#ffffff",
        color: color || "#0047AB",
        isBold: isBigTotal || isBold,
        isEditable: Boolean(canManageBudget && isEditable),
        sheetRow: canManageBudget ? sheetRow : null,
        ddType,
      });
    };

    const showExtraRows = canManageBudget
      ? budgetData?.showStaffCostsRatio !== false
      : Boolean(allFYData?.years?.[0]?.rows?.length > 32);
    const isOutgoingsMode = activeOverviewModel.useGpMethod === false;
    const perfHasNB = hasNBToFindInPerformance(allFYData);
    const budHasNB = hasNBToFindInBudget(data, effectiveIsRevMode);
    const showNBToFind = canManageBudget || budHasNB === true || perfHasNB === true || (budHasNB === null && perfHasNB === null);
    const mutedForecastColor = canManageBudget ? "#94a3b8" : "#0047AB";
    const redactStaffRow = Boolean(activeOverviewModel.isStaffRedacted);

    addSpacer(canManageBudget ? 10 : 15);
    addSectionHeader(effectiveIsRevMode ? "Revenue" : "Income");
    // Confirmed Revenue / Income (Sheet Row 5) - EDITABLE when canManageBudget
    if (canManageBudget && !effectiveIsRevMode && activeOverviewModel.assumedDcActive) {
      addDataRow(
        "Confirmed gross revenue",
        activeOverviewModel.revConf,
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        false,
        true,
        5
      );
      addDataRow(
        "Less: assumed direct costs",
        activeOverviewModel.dcConf.map((v) => -(Number(v) || 0)),
        true,
        false,
        false,
        "#ffffff",
        "#64748b"
      );
      addDataRow(
        "Confirmed income",
        activeOverviewModel.conf,
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        true
      );
    } else {
      addDataRow(
        effectiveIsRevMode ? "Confirmed revenue" : "Confirmed income",
        activeOverviewModel.conf,
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        false,
        canManageBudget,
        5
      );
    }
    addDataRow(
      effectiveIsRevMode ? "Pipeline revenue" : "Pipeline income",
      activeOverviewModel.pipe,
      true,
      false,
      false,
      "#ffffff",
      mutedForecastColor
    );
    if (showNBToFind) {
      addDataRow(
        effectiveIsRevMode ? "New business to find revenue" : "New business to find income",
        activeOverviewModel.nb,
        true,
        false,
        false,
        "#ffffff",
        mutedForecastColor
      );
    }
    addSpacer(6);
    addDataRow(
      effectiveIsRevMode ? "Total revenue" : "Total income",
      activeOverviewModel.totalRev,
      true,
      true,
      false,
      "#9900ff",
      "#ffffff"
    );
    addSpacer(18);

    if (!isOutgoingsMode) {
      addSectionHeader("Costs of sale");
      addDataRow("Staff costs - delivery", activeOverviewModel.staffDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffDel", redactStaffRow);
      if (effectiveIsRevMode && effectiveDirectCostsMode === "Pass-through") {
        // Pass-through Costs (Sheet Row 13) - editable only when Assumed Direct Costs % is inactive
        addDataRow(
          canManageBudget && activeOverviewModel.assumedDcActive ? "Pass-through costs (assumed %)" : "Pass-through costs",
          activeOverviewModel.dirCosts,
          true,
          false,
          false,
          "#ffffff",
          "#0047AB",
          false,
          Boolean(canManageBudget && !activeOverviewModel.assumedDcActive),
          canManageBudget && !activeOverviewModel.assumedDcActive ? 13 : null
        );
      }
      addDataRow("Other expenses - delivery", activeOverviewModel.expDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expDel");
      addSpacer(4);
      addDataRow("Total costs of sale", activeOverviewModel.totalCoS, true, false, false, "#ffffff", "#0047AB", true);
      addSpacer(10);
      addDataRow("Gross profit", activeOverviewModel.gp, true, true, false, "#e69138", "#ffffff");
      addSpacer(8);
      addDataRow("Gross profit margin %", activeOverviewModel.gpMargin, false, false, true, "#ffffff", "#0047AB");
      addSpacer(16);

      addSectionHeader("Overheads");
      addDataRow("Staff costs - non-delivery", activeOverviewModel.staffNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffNonDel", redactStaffRow);
      addDataRow("Other expenses - non-delivery", activeOverviewModel.expNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expNonDel");
      addSpacer(16);
      addDataRow("Total overheads", activeOverviewModel.totalOverheads, true, true, false, "#45818e", "#ffffff");
      addSpacer(10);
      addDataRow(
        effectiveIsRevMode ? "Overheads as % of revenue" : "Overheads as % of income",
        activeOverviewModel.overheadsPct,
        false,
        false,
        true,
        "#ffffff",
        "#0047AB"
      );
      addSpacer(16);
    } else {
      addSectionHeader("Outgoings");
      addDataRow("Staff costs", activeOverviewModel.staffNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffNonDel", redactStaffRow);
      addDataRow("Other expenses", activeOverviewModel.expNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expNonDel");
      addSpacer(16);
      addDataRow("Total outgoings", activeOverviewModel.totalOverheads, true, true, false, "#45818e", "#ffffff");
      addSpacer(10);
      addDataRow(
        effectiveIsRevMode ? "Outgoings as % of revenue" : "Outgoings as % of income",
        activeOverviewModel.overheadsPct,
        false,
        false,
        true,
        "#ffffff",
        "#0047AB"
      );
      addSpacer(16);
    }

    addDataRow("Operating profit", activeOverviewModel.opProfit, true, true, false, "#1155cc", "#ffffff");
    addSpacer(10);
    addDataRow("Operating profit %", activeOverviewModel.opProfitPct, false, false, true, "#ffffff", "#0047AB");

    if (showExtraRows) {
      addSpacer(10);
      addDataRow(
        effectiveIsRevMode ? "Staff costs to revenue %" : "Staff costs to income %",
        redactStaffRow ? new Array(13).fill(null) : activeOverviewModel.staffToIncPct,
        false,
        false,
        true,
        "#ffffff",
        "#0047AB",
        false,
        false,
        null,
        null,
        redactStaffRow
      );
    }

    if (showBelowOpProfit && activeOverviewModel.belowOperatingProfit) {
      const bop = activeOverviewModel.belowOperatingProfit;
      const to13 = (arr, tot) => [
        ...Array.from({ length: 12 }, (_, m) => Number(arr?.[m]) || 0),
        Number(tot) || 0,
      ];
      addSpacer(14);
      if (bop.hasNonOpIncome) {
        addDataRow(
          "Non-operating income",
          to13(bop.nonOpIncomeMonths, bop.nonOpIncomeTotal),
          true,
          false,
          false,
          "#ffffff",
          "#0047AB"
        );
      }
      if (bop.hasNonOpExpense) {
        addDataRow(
          "Non-operating expenses",
          to13(bop.nonOpExpenseMonths, bop.nonOpExpenseTotal),
          true,
          false,
          false,
          "#ffffff",
          "#0047AB"
        );
      }
      addDataRow(
        "Corporation tax (modelled)",
        to13(bop.modelledTaxMonths, bop.modelledTaxTotal),
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        false,
        false,
        null,
        "corpTax"
      );
      addDataRow(
        "Post-tax profit",
        to13(bop.postTaxProfitMonths, bop.postTaxProfitTotal),
        true,
        true,
        false,
        POST_TAX_PROFIT_BAR_BG,
        "#ffffff"
      );
      addSpacer(10);
      addDataRow(
        "Post-tax profit %",
        to13(bop.postTaxProfitPctMonths, bop.postTaxProfitPctTotal),
        false,
        false,
        true,
        "#ffffff",
        "#0047AB"
      );
    }

    return rows;
}
