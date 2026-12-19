import React, { useState, useEffect, useRef } from "react";
import Spinner from "../Spinner";
import { CashflowSkeleton } from "../Skeleton";
import DeepDivePopover from "./DeepDivePopover";
import PortalErrorCard from "./PortalErrorCard";
import { getDeepDiveType, buildDeepDiveData, DeepDiveEngine, formatMoney as universalFormatMoney, parseMoney as universalParseMoney } from "../../services/deepDiveHelper";
import {
  getAvailableGroupDimensions,
  isGroupingExpansionType,
  buildDimensionFolderNodes,
  buildCashflowExpansionNodes,
  flattenExpandedNodesForCsv,
  buildNodeCellPopoverData,
} from "../../services/performanceExpansionHelper";
import {
  SubtleExpansionArrow,
  PerformanceExpandedRows,
} from "./PerformanceExpandedRows";
import { downloadCsv } from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PulseCompareTrigger, { CompareSelectionBadge, getCompareCellOverlayStyle } from "./PulseCompareTrigger";
import { usePulseCompareOptional } from "../../contexts/PulseCompareContext";
import {
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
  normalizeComparisonMetric,
  extractEntitiesFromDeepDive,
} from "../../services/figureComparisonHelper";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import { readPortalSearchParams, syncPortalViewParams, parseBoolParam } from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { computePortalCashflowKpis } from "../../utils/portalKeyDataKpis";
import CashRoleExtensions from "../cash/CashRoleExtensions";

export default function CashflowView({
  user = null,
  clientId = "",
  clientName,
  data,
  keyData,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isSenior = false,
  showExpansionBreakdowns = true,
  showKpis = true,
  surface = "portal",
}) {
  const canManageCash = Boolean(
    user &&
      !user.isReadOnly &&
      (user.isAdmin || user.role === "Admin" || user.role === "ClientManager")
  );
  const roleExtRef = useRef(null);
  const [managerMeta, setManagerMeta] = useState(null);
  const activeAdjCount = managerMeta?.items
    ? managerMeta.items.filter((i) => i.isActive !== false).length
    : 0;

  const resolveAdjustmentItems = (mIdx, ddType, sectionKey) => {
    const mk = data?.rollingMonthKeys?.[mIdx] || data?.allMonthKeys?.[mIdx] || "";
    if (!mk || !ddType) return null;
    const rawList = data?.adjustmentItemsByMonth?.[mk]?.[ddType];
    if (!Array.isArray(rawList) || rawList.length === 0) return null;
    const isIncl = sectionKey === "incl";
    return rawList.filter((it) => {
      if (!it) return false;
      const scope = it.pipelineScope || "both";
      return isIncl ? scope === "both" || scope === "incl_only" : scope === "both" || scope === "excl_only";
    });
  };
  const expansionsEnabled = Boolean(
    showExpansionBreakdowns &&
      data?.showExpansionBreakdowns !== false &&
      keyData?.showExpansionBreakdowns !== false
  );
  const [exclOpen, setExclOpen] = useState(false);
  const [inclOpen, setInclOpen] = useState(false);
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);
  const [activePopover, setActivePopover] = useState(null);
  const [hoveredPoint, setHoveredPoint] = useState(null);
  const [expandedRows, setExpandedRows] = useState({});
  const [expandedSubNodes, setExpandedSubNodes] = useState({});
  const { openNotes, getEntitySummary } = usePulseNotes();
  const compareApi = usePulseCompareOptional();
  const timelineCacheRef = useRef({
    dataRef: null,
    keyDataRef: null,
    isSeniorVal: null,
    timelines: {},
  });
  const latestDetailsRef = useRef({ exclDetails: [], inclDetails: [] });

  useEffect(() => {
    setExpandedRows({});
    setExpandedSubNodes({});
  }, [clientName]);
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = Boolean(data);

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    setExclOpen(parseBoolParam(sp.get("excl")));
    setInclOpen(parseBoolParam(sp.get("incl")));
    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("cash", {
      excl: exclOpen ? "1" : null,
      incl: inclOpen ? "1" : null,
    });
  }, [dataReady, urlHydratedKey, hydrateKey, exclOpen, inclOpen]);

  useEffect(() => {
    if (activePopover?.isOpen && activePopover._clickParams && keyData) {
      const p = activePopover._clickParams;
      const detailsList =
        p.sectionKey === "incl"
          ? latestDetailsRef.current.inclDetails
          : latestDetailsRef.current.exclDetails;
      const matchedDetail =
        detailsList.find((d) => d.ddType === p.ddType && (!p.rowLabel || d.label === p.rowLabel)) ||
        detailsList.find((d) => d.ddType === p.ddType) ||
        null;
      const rawFresh = matchedDetail?.rawValues?.[p.mIdx];
      const freshVal =
        typeof rawFresh === "number" && Number.isFinite(rawFresh) ? rawFresh : p.val;
      const freshNote = matchedDetail?.getNote
        ? matchedDetail.getNote(p.mIdx)
        : (p.cellNote || "");
      const freshFlatBreakdown = matchedDetail?.getBreakdown
        ? matchedDetail.getBreakdown(p.mIdx)
        : (p.flatBreakdown || null);
      const ddData = buildDeepDiveData({
        ddType: p.ddType,
        periodLabel: p.monthLabel,
        monthIndex: p.mIdx,
        cellValue: freshVal,
        yearIndex: 1,
        targetDate: p.parsedTargetDate,
        keyData,
        isRestricted: isSenior,
        cellNote: freshNote,
        flatBreakdown: freshFlatBreakdown,
        adjustmentItems: resolveAdjustmentItems(p.mIdx, p.ddType, p.sectionKey),
      });
      setActivePopover((prev) => prev ? {
        ...prev,
        title: ddData.title,
        period: ddData.period,
        total: ddData.total,
        items: ddData.items || [],
        sections: ddData.sections || null,
        isLoading: false,
        _clickParams: {
          ...p,
          val: freshVal,
          cellNote: freshNote,
          flatBreakdown: freshFlatBreakdown,
        },
      } : null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, keyData]);



  if (error && !data) {
    return <PortalErrorCard title="Unable to load cashflow data" error={error} onRetry={onRefresh} />;
  }

  if (!data) {
    return <CashflowSkeleton showKpis={showKpis} />;
  }

  const rollingMonths = data.rollingMonths || [];
  const exclRows = data.excludingPipeline || [];
  const inclRows = data.includingPipeline || [];

  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

  const parseMoney = (val) => {
    return universalParseMoney(val, thousandsSeparator);
  };

  const formatMoney = (val) => {
    return universalFormatMoney(val, 0, currencySymbol, thousandsSeparator);
  };

  // Helper to find matching rows by semantic metricKey or label pattern
  const findMatchingRows = (rows, labelPatterns, metricKeys = []) => {
    let matching = [];
    if (metricKeys && metricKeys.length > 0) {
      matching = rows.filter((r) => r?.metricKey && metricKeys.includes(r.metricKey));
    }
    if (matching.length === 0) {
      matching = rows.filter((r) => {
        const l = (r.label || "").toLowerCase().trim();
        return labelPatterns.some((p) => {
          const pat = p.toLowerCase().trim();
          if (l === pat) return true;
          // Crucial: avoid matching "actual closing balance" when searching for "closing balance"
          if (pat === "closing balance" && l.includes("actual")) return false;
          return l.includes(pat);
        });
      });
    }
    return matching;
  };

  // Helper to extract or sum values across matching rows (formatted for table, or raw 2dp for popovers)
  const getValues = (rows, labelPatterns, metricKeys = []) => {
    const matching = findMatchingRows(rows, labelPatterns, metricKeys);
    if (matching.length === 0) return Array(rollingMonths.length).fill(`${currencySymbol}0`);

    return rollingMonths.map((_, mIdx) => {
      let sum = 0;
      matching.forEach((r) => {
        const raw = r.rollingRawValues?.[mIdx];
        sum += typeof raw === "number" && Number.isFinite(raw) ? raw : parseMoney(r.rollingValues?.[mIdx]);
      });
      return formatMoney(sum);
    });
  };

  const getRawValues = (rows, labelPatterns, metricKeys = []) => {
    const matching = findMatchingRows(rows, labelPatterns, metricKeys);
    if (matching.length === 0) return Array(rollingMonths.length).fill(0);

    return rollingMonths.map((_, mIdx) => {
      let sum = 0;
      matching.forEach((r) => {
        const raw = r.rollingRawValues?.[mIdx];
        sum += typeof raw === "number" && Number.isFinite(raw) ? raw : parseMoney(r.rollingValues?.[mIdx]);
      });
      return Math.round(sum * 100) / 100;
    });
  };

  // Helper to extract adjustment note(s) for a category
  const getAdjustmentNote = (rows, mIdx, metricKeys = [], labelPatterns = []) => {
    const notes = [];
    const seen = new Set();
    const pushNote = (rawNote) => {
      const n = typeof rawNote === "string" ? rawNote.trim() : "";
      if (n && !seen.has(n)) {
        seen.add(n);
        notes.push(n);
      }
    };
    const hasSemantic = metricKeys.length > 0 && rows.some((row) => row?.metricKey && metricKeys.includes(row.metricKey));
    if (hasSemantic) {
      for (const mKey of [...metricKeys].reverse()) {
        const r = rows.find((row) => row?.metricKey === mKey);
        const note = typeof r?.rollingNotes?.[mIdx] === "string" ? r.rollingNotes[mIdx].trim() : "";
        if (note) {
          pushNote(note);
        } else if (rows === inclRows) {
          const exclR = exclRows.find((row) => row?.metricKey === mKey);
          pushNote(exclR?.rollingNotes?.[mIdx]);
        }
      }
    } else {
      for (const r of findMatchingRows(rows, labelPatterns, []).slice().reverse()) {
        pushNote(r?.rollingNotes?.[mIdx]);
      }
      if (notes.length === 0 && rows === inclRows) {
        for (const r of findMatchingRows(exclRows, labelPatterns, []).slice().reverse()) {
          pushNote(r?.rollingNotes?.[mIdx]);
        }
      }
    }
    return notes.join("\n");
  };

  // Helper to extract base forecast line(s) + manual adjustment amount for flat cash rows
  const getFlatRowBreakdown = (rows, mIdx, baseDefs = [], adjMetricKeys = []) => {
    const readRaw = (r) => {
      const raw = r?.rollingRawValues?.[mIdx];
      return typeof raw === "number" && Number.isFinite(raw) ? raw : parseMoney(r?.rollingValues?.[mIdx]);
    };
    const ym = Array.isArray(data?.rollingMonthKeys) ? data.rollingMonthKeys[mIdx] : "";
    const monthTaxMeta = ym && data?.taxBillMetaByMonth ? data.taxBillMetaByMonth[ym] : null;
    const taxHandledAdjKeys = new Set();

    const baseItems = [];
    baseDefs.forEach(({ metricKey, label }) => {
      const r = rows.find((row) => row?.metricKey === metricKey) ||
        findMatchingRows(rows, [label], [])[0];
      const baseVal = readRaw(r);
      const taxMetaSlot =
        metricKey === "corp_tax"
          ? monthTaxMeta?.corpTax
          : metricKey === "vat"
            ? monthTaxMeta?.vat
            : null;
      if (taxMetaSlot?.isActual) {
        const adjKey = metricKey === "corp_tax" ? "corp_tax_adjustment" : "vat_adjustment";
        const adjRow = rows.find((row) => row?.metricKey === adjKey);
        const combinedVal = baseVal + readRaw(adjRow);
        taxHandledAdjKeys.add(adjKey);
        if (Math.abs(combinedVal) > 0.01) {
          const itemTitle = taxMetaSlot.isSplit
            ? `${label} (confirmed instalment — ${taxMetaSlot.periodLabel})`
            : `${label} (confirmed bill — ${taxMetaSlot.periodLabel})`;
          baseItems.push({ title: itemTitle, amount: Math.round(combinedVal * 100) / 100 });
        }
        return;
      }
      if (Math.abs(baseVal) > 0.01) {
        baseItems.push({ title: label, amount: Math.round(baseVal * 100) / 100 });
      }
    });
    let adjTotal = 0;
    adjMetricKeys.forEach((mKey) => {
      if (taxHandledAdjKeys.has(mKey)) return;
      const r = rows.find((row) => row?.metricKey === mKey);
      adjTotal += readRaw(r);
    });
    return { baseItems, adjTotal: Math.round(adjTotal * 100) / 100 };
  };

  const KEY_DATA_CASH_TYPES = [
    "cashConfInflow",
    "cashPipeInflow",
    "dirCash_excl",
    "cashDirCosts",
    "cashSalaries",
    "conCash_excl",
    "cashContractors",
    "cashOutgoings",
  ];

  const getCashRowExpNodes = (detail, sectionKey, detailKey) => {
    if (!detail?.ddType) return [];
    const parentValues = Array.from({ length: rollingMonths.length }, (_, m) => {
      const rv = detail.rawValues?.[m];
      return typeof rv === "number" && Number.isFinite(rv) ? rv : parseMoney(detail.values?.[m]);
    });
    const buildForGroupBy = (dimId) =>
      buildCashflowExpansionNodes({
        ddType: detail.ddType,
        groupBy: dimId,
        rollingMonths,
        parentValues,
        getBreakdown: detail.getBreakdown,
        getNote: detail.getNote,
        keyData,
        isRestricted: isSenior,
        sectionKey,
      });

    if (isGroupingExpansionType(detail.ddType)) {
      const jobsScope =
        detail.ddType === "cashConfInflow" || detail.ddType === "dirCash_excl"
          ? "confirmed"
          : detail.ddType === "cashPipeInflow"
            ? "pipeline"
            : "all";
      const dims = getAvailableGroupDimensions(keyData, {
        includeLineOption: false,
        includeLikelihoodOption: detail.ddType === "cashPipeInflow",
        jobsScope,
      });
      return buildDimensionFolderNodes({
        prefix: `cf:${detailKey}`,
        dimensions: dims,
        openMap: expandedSubNodes,
        buildChildrenForDim: buildForGroupBy,
      });
    }
    return buildForGroupBy(null);
  };

  const canExpandCashDetail = (detail, sectionKey, detailKey) => {
    if (!expansionsEnabled || !detail?.ddType) return false;
    if (detail.ddType === "cashSalaries" && isSenior) return false;
    if (KEY_DATA_CASH_TYPES.includes(detail.ddType)) return true;
    return getCashRowExpNodes(detail, sectionKey, detailKey).length > 0;
  };

  const handleExpandedCashCellClick = (e, node, mIdx, rawVal) => {
    const periodLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
    const ddData = buildNodeCellPopoverData({
      node,
      mIdx,
      periodLabel,
      cellVal: rawVal,
    });
    if (!ddData) return;
    setActivePopover({
      isOpen: true,
      targetRect: e.currentTarget.getBoundingClientRect(),
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: ddData.sections || null,
      isLoading: false,
    });
  };

  // CSV export function
  const handleDownloadCsv = () => {
    const exportRows = [["Category / Line Item", ...rollingMonths]];

    const addCsvRow = (label, vals) => {
      exportRows.push([label, ...vals.map((v) => (v === undefined || v === null ? "" : String(v)))]);
    };

    const appendExpandedCashCsv = (detail, sectionKey, detailKey) => {
      if (!canExpandCashDetail(detail, sectionKey, detailKey) || !expandedRows[detailKey]) return;
      const expNodes = getCashRowExpNodes(detail, sectionKey, detailKey);
      flattenExpandedNodesForCsv(expNodes, expandedSubNodes, (node) => {
        const indent = `  ${"  ".repeat(node.depth || 1)}`;
        const lbl = node.subLabel ? `${indent}${node.label} (${node.subLabel})` : `${indent}${node.label}`;
        if (node.isDimensionGroup || node.isDimensionEmpty) {
          return [lbl, ...Array(rollingMonths.length).fill("")];
        }
        return [lbl, ...(node.monthlyValues || []).map((v) => formatMoney(v))];
      }).forEach((csvRow) => exportRows.push(csvRow));
    };

    // Excluding pipeline
    exportRows.push(["Excluding pipeline"]);
    addCsvRow("Opening balance", exclOpening);
    addCsvRow("Net cash movement", exclNet);
    exclDetails.forEach((d, dIdx) => {
      if (!isRowEmpty(d.values)) {
        addCsvRow(`  ${d.label}`, d.values);
        if (exclOpen) appendExpandedCashCsv(d, "excl", `excl:${dIdx}:${d.ddType || d.label}`);
      }
    });
    addCsvRow("Closing balance", exclClosing);

    // Spacer
    exportRows.push([""]);

    // Including pipeline
    exportRows.push(["Including pipeline"]);
    addCsvRow("Opening balance", inclOpening);
    addCsvRow("Net cash movement", inclNet);
    inclDetails.forEach((d, dIdx) => {
      if (!isRowEmpty(d.values)) {
        addCsvRow(`  ${d.label}`, d.values);
        if (inclOpen) appendExpandedCashCsv(d, "incl", `incl:${dIdx}:${d.ddType || d.label}`);
      }
    });
    addCsvRow("Closing balance", inclClosing);

    const dateStr = new Date().toISOString().split("T")[0];
    downloadCsv(`Pulse_Cashflow_Forecast_${dateStr}.csv`, exportRows);
  };

  // Row data definitions matching canonical semantic cash metrics
  const exclOpening = getValues(exclRows, ["opening balance"], ["opening_balance"]);
  const exclRawOpening = getRawValues(exclRows, ["opening balance"], ["opening_balance"]);
  const exclNet = getValues(exclRows, ["net cash movement"], ["net_cash_movement"]);
  const exclRawNet = getRawValues(exclRows, ["net cash movement"], ["net_cash_movement"]);
  const rawExclClosing = getValues(exclRows, ["closing balance"], ["closing_balance"]);
  const rawExclClosingNums = getRawValues(exclRows, ["closing balance"], ["closing_balance"]);

  const inclOpening = getValues(inclRows, ["opening balance"], ["opening_balance"]);
  const inclRawOpening = getRawValues(inclRows, ["opening balance"], ["opening_balance"]);
  const inclNet = getValues(inclRows, ["net cash movement"], ["net_cash_movement"]);
  const inclRawNet = getRawValues(inclRows, ["net cash movement"], ["net_cash_movement"]);
  const rawInclClosing = getValues(inclRows, ["closing balance"], ["closing_balance"]);
  const rawInclClosingNums = getRawValues(inclRows, ["closing balance"], ["closing_balance"]);

  // Actual closing balance check for the first month (previous calendar month)
  // Per business rule: if actual closing balance exists for month 0, it overrides the calculated closing balance for month 0
  const actualClosingRow = exclRows.find(
    (r) => r?.metricKey === "actual_closing_balance" || (r.label || "").toLowerCase().includes("actual closing")
  );
  const actual0Raw = actualClosingRow?.rollingValues?.[0];
  const hasActualClosingForLatest = Boolean(
    actual0Raw && actual0Raw !== "—" && Math.abs(parseMoney(actual0Raw)) > 0.01
  );

  const applyActualClosing = (closingVals) => {
    if (!hasActualClosingForLatest || closingVals.length === 0) return closingVals;
    const updated = [...closingVals];
    updated[0] = formatMoney(parseMoney(actual0Raw));
    return updated;
  };

  const exclClosing = applyActualClosing(rawExclClosing);
  const inclClosing = applyActualClosing(rawInclClosing);
  const exclRawClosing = hasActualClosingForLatest && rawExclClosingNums.length > 0
    ? [parseMoney(actual0Raw), ...rawExclClosingNums.slice(1)]
    : rawExclClosingNums;
  const inclRawClosing = hasActualClosingForLatest && rawInclClosingNums.length > 0
    ? [parseMoney(actual0Raw), ...rawInclClosingNums.slice(1)]
    : rawInclClosingNums;

  const resolvedMode = String(data?.mode || keyData?.outgoingsMeta?.mode || "").trim().toLowerCase();
  const rawDcMode = String(
    data?.directCostsMode ||
    keyData?.outgoingsMeta?.directCostsMode ||
    keyData?.directCostsMode ||
    keyData?.nbtofind?.directCostsMode ||
    "Contractors"
  ).trim();
  const isPassThrough = resolvedMode.includes("income") || rawDcMode.toLowerCase().includes("pass");

  const makeDetail = (rows, label, labelPatterns, metricKeys, ddType, flatSpec = null) => ({
    label,
    values: getValues(rows, labelPatterns, metricKeys),
    rawValues: getRawValues(rows, labelPatterns, metricKeys),
    getNote: (mIdx) => getAdjustmentNote(rows, mIdx, metricKeys, labelPatterns),
    ...(flatSpec
      ? { getBreakdown: (mIdx) => getFlatRowBreakdown(rows, mIdx, flatSpec.baseDefs, flatSpec.adjMetricKeys) }
      : {}),
    ddType,
  });

  const exclDetails = [
    makeDetail(exclRows, "Confirmed cash incoming", ["confirmed cash incoming", "cash incoming adjustment", "incoming cash adjustment"], ["confirmed_cash_incoming", "cash_incoming_adjustment"], "cashConfInflow"),
    makeDetail(
      exclRows,
      "Salaries",
      isSenior
        ? ["salaries outgoing", "salaries adjustment", "dividends as salary outgoing", "dividends as salary adjustment"]
        : ["salaries outgoing", "salaries adjustment"],
      isSenior
        ? ["salaries_outgoing", "salaries_adjustment", "dividends_outgoing", "dividends_adjustment"]
        : ["salaries_outgoing", "salaries_adjustment"],
      "cashSalaries"
    ),
    ...(!isSenior
      ? [
          makeDetail(
            exclRows,
            "Dividends as salary",
            ["dividends as salary outgoing", "dividends as salary adjustment"],
            ["dividends_outgoing", "dividends_adjustment"],
            "cashDividends",
            { baseDefs: [{ metricKey: "dividends_outgoing", label: "Dividends as salary" }], adjMetricKeys: ["dividends_adjustment"] }
          ),
        ]
      : []),
    ...(isPassThrough
      ? [
          makeDetail(exclRows, "Contractors", ["contractors outgoing", "contractors adjustment"], ["contractors_outgoing", "contractors_adjustment"], "conCash_excl"),
          makeDetail(exclRows, "Pass-through costs", ["direct costs outgoing", "direct costs adjustment", "pass-through costs outgoing", "pass-through costs adjustment"], ["direct_costs_outgoing", "direct_costs_adjustment"], "dirCash_excl"),
        ]
      : [
          makeDetail(
            exclRows,
            "Contractors",
            ["contractors outgoing", "contractors adjustment", "direct costs outgoing", "direct costs adjustment"],
            ["contractors_outgoing", "contractors_adjustment", "direct_costs_outgoing", "direct_costs_adjustment"],
            "conCash_excl"
          ),
        ]),
    makeDetail(exclRows, "Other expenses", ["other expenses outgoing", "other expenses adjustment"], ["other_expenses_outgoing", "other_expenses_adjustment"], "cashOutgoings"),
    makeDetail(
      exclRows,
      "Tax payments",
      ["corporation tax", "vat"],
      ["corp_tax", "corp_tax_adjustment", "vat", "vat_adjustment"],
      "cashTaxes",
      {
        baseDefs: [{ metricKey: "corp_tax", label: "Corporation tax" }, { metricKey: "vat", label: "VAT" }],
        adjMetricKeys: ["corp_tax_adjustment", "vat_adjustment"],
      }
    ),
    makeDetail(
      exclRows,
      "Non-operating income",
      ["non-operating income"],
      ["non_op_income", "non_op_income_adjustment"],
      "nonOpIncCash",
      { baseDefs: [{ metricKey: "non_op_income", label: "Non-operating income" }], adjMetricKeys: ["non_op_income_adjustment"] }
    ),
    makeDetail(
      exclRows,
      "Non-operating expenses",
      ["non-operating expenses"],
      ["non_op_expenses", "non_op_expenses_adjustment"],
      "nonOpExpCash",
      { baseDefs: [{ metricKey: "non_op_expenses", label: "Non-operating expenses" }], adjMetricKeys: ["non_op_expenses_adjustment"] }
    ),
    makeDetail(
      exclRows,
      "Other cash movements",
      ["other cash movements", "other adjustments"],
      ["other_cash_movements", "other_cash_adjustments"],
      "otherMoveCash",
      { baseDefs: [{ metricKey: "other_cash_movements", label: "Other cash movements" }], adjMetricKeys: ["other_cash_adjustments"] }
    ),
  ];

  const inclDetails = [
    makeDetail(inclRows, "Confirmed cash incoming", ["confirmed cash incoming", "cash incoming adjustment", "incoming cash adjustment"], ["confirmed_cash_incoming", "cash_incoming_adjustment"], "cashConfInflow"),
    makeDetail(inclRows, "Pipeline cash incoming", ["pipeline cash incoming"], ["pipeline_cash_incoming"], "cashPipeInflow"),
    makeDetail(
      inclRows,
      "Salaries",
      isSenior
        ? ["salaries outgoing", "salaries adjustment", "dividends as salary outgoing", "dividends as salary adjustment"]
        : ["salaries outgoing", "salaries adjustment"],
      isSenior
        ? ["salaries_outgoing", "salaries_adjustment", "dividends_outgoing", "dividends_adjustment"]
        : ["salaries_outgoing", "salaries_adjustment"],
      "cashSalaries"
    ),
    ...(!isSenior
      ? [
          makeDetail(
            inclRows,
            "Dividends as salary",
            ["dividends as salary outgoing", "dividends as salary adjustment"],
            ["dividends_outgoing", "dividends_adjustment"],
            "cashDividends",
            { baseDefs: [{ metricKey: "dividends_outgoing", label: "Dividends as salary" }], adjMetricKeys: ["dividends_adjustment"] }
          ),
        ]
      : []),
    ...(isPassThrough
      ? [
          makeDetail(inclRows, "Contractors", ["contractors outgoing", "contractors adjustment"], ["contractors_outgoing", "contractors_adjustment"], "cashContractors"),
          makeDetail(inclRows, "Pass-through costs", ["direct costs outgoing", "direct costs adjustment", "pass-through costs outgoing", "pass-through costs adjustment"], ["direct_costs_outgoing", "direct_costs_adjustment"], "cashDirCosts"),
        ]
      : [
          makeDetail(
            inclRows,
            "Contractors",
            ["contractors outgoing", "contractors adjustment", "direct costs outgoing", "direct costs adjustment"],
            ["contractors_outgoing", "contractors_adjustment", "direct_costs_outgoing", "direct_costs_adjustment"],
            "cashContractors"
          ),
        ]),
    makeDetail(inclRows, "Other expenses", ["other expenses outgoing", "other expenses adjustment"], ["other_expenses_outgoing", "other_expenses_adjustment"], "cashOutgoings"),
    makeDetail(
      inclRows,
      "Tax payments",
      ["corporation tax", "vat"],
      ["corp_tax", "corp_tax_adjustment", "vat", "vat_adjustment"],
      "cashTaxes",
      {
        baseDefs: [{ metricKey: "corp_tax", label: "Corporation tax" }, { metricKey: "vat", label: "VAT" }],
        adjMetricKeys: ["corp_tax_adjustment", "vat_adjustment"],
      }
    ),
    makeDetail(
      inclRows,
      "Non-operating income",
      ["non-operating income"],
      ["non_op_income", "non_op_income_adjustment"],
      "nonOpIncCash",
      { baseDefs: [{ metricKey: "non_op_income", label: "Non-operating income" }], adjMetricKeys: ["non_op_income_adjustment"] }
    ),
    makeDetail(
      inclRows,
      "Non-operating expenses",
      ["non-operating expenses"],
      ["non_op_expenses", "non_op_expenses_adjustment"],
      "nonOpExpCash",
      { baseDefs: [{ metricKey: "non_op_expenses", label: "Non-operating expenses" }], adjMetricKeys: ["non_op_expenses_adjustment"] }
    ),
    makeDetail(
      inclRows,
      "Other cash movements",
      ["other cash movements", "other adjustments"],
      ["other_cash_movements", "other_cash_adjustments"],
      "otherMoveCash",
      { baseDefs: [{ metricKey: "other_cash_movements", label: "Other cash movements" }], adjMetricKeys: ["other_cash_adjustments"] }
    ),
  ];

  latestDetailsRef.current = { exclDetails, inclDetails };

  if (
    timelineCacheRef.current.dataRef !== data ||
    timelineCacheRef.current.keyDataRef !== keyData ||
    timelineCacheRef.current.isSeniorVal !== isSenior
  ) {
    timelineCacheRef.current = {
      dataRef: data,
      keyDataRef: keyData,
      isSeniorVal: isSenior,
      timelines: {},
    };
  }

  const getCashTimeline = (sectionKey) => {
    const cache = timelineCacheRef.current.timelines;
    if (cache[sectionKey]) return cache[sectionKey];
    const detailsList = sectionKey === "incl" ? inclDetails : exclDetails;
    const openArr = sectionKey === "incl" ? inclRawOpening : exclRawOpening;
    const netArr = sectionKey === "incl" ? inclRawNet : exclRawNet;
    const closeArr = sectionKey === "incl" ? inclRawClosing : exclRawClosing;

    const tl = {
      sectionKey,
      months: rollingMonths.map((mLbl, tIdx) => {
        const parsedDate = DeepDiveEngine.parseHeaderDate(mLbl) || new Date();
        const lines = detailsList
          .map((d) => {
            const rv = d.rawValues?.[tIdx];
            const valNum = typeof rv === "number" && Number.isFinite(rv) ? rv : parseMoney(d.values?.[tIdx]);
            if (Math.abs(valNum) < 0.005) return null;
            const flatBreakdown = d.getBreakdown ? d.getBreakdown(tIdx) : null;
            const cellNote = d.getNote ? d.getNote(tIdx) : "";
            let lineEntities = [];
            if (d.ddType && (keyData || flatBreakdown)) {
              const dd = buildDeepDiveData({
                ddType: d.ddType,
                periodLabel: mLbl,
                monthIndex: tIdx,
                cellValue: valNum,
                yearIndex: 1,
                targetDate: parsedDate,
                keyData: keyData || { jobs: {}, outgoings: {} },
                isRestricted: isSenior,
                cellNote,
                flatBreakdown,
              });
              lineEntities = extractEntitiesFromDeepDive(dd, d.label);
            }
            return {
              key: d.ddType || d.label,
              label: d.label,
              amount: Math.round(valNum * 100) / 100,
              ddType: d.ddType,
              flatBreakdown,
              cellNote,
              entities: lineEntities,
            };
          })
          .filter(Boolean);
        return {
          monthIdx: tIdx,
          periodLabel: mLbl,
          targetDateMs: parsedDate.getTime(),
          opening: openArr[tIdx] || 0,
          net: netArr[tIdx] || 0,
          closing: closeArr[tIdx] || 0,
          lines,
        };
      }),
    };
    cache[sectionKey] = tl;
    return tl;
  };

  // Deep dive cell click & comparison snapshot builder
  const buildCashCompareSnapshot = ({
    sectionKey, // "excl" | "incl"
    rowLabel,
    mIdx,
    rawVal,
    displayVal = "",
    ddType = "",
    detail = null,
  }) => {
    const sourceType = sectionKey === "incl" ? "cash_incl" : "cash_excl";
    const sourceBadge = sectionKey === "incl" ? "Cashflow (incl. pipeline)" : "Cashflow (excl. pipeline)";
    const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
    const parsedTargetDate = DeepDiveEngine.parseHeaderDate(monthLabel) || new Date();
    const norm = normalizeComparisonMetric(rowLabel, { ddType, isCash: true });

    let subLines = [];
    let entities = [];
    let cashBridgeTimeline = null;
    if (norm.metricKey === "cash_net") {
      const timeline = getCashTimeline(sectionKey);
      subLines = timeline.months[mIdx]?.lines || [];
      entities = subLines.flatMap((l) => l.entities || []);
    } else if (norm.metricKey === "cash_closing" || norm.metricKey === "cash_opening") {
      cashBridgeTimeline = getCashTimeline(sectionKey);
    }

    let ddData = null;
    if (ddType) {
      const flatBreakdown = detail?.getBreakdown ? detail.getBreakdown(mIdx) : null;
      const cellNote = detail?.getNote ? detail.getNote(mIdx) : "";
      ddData = buildDeepDiveData({
        ddType,
        periodLabel: monthLabel,
        monthIndex: mIdx,
        cellValue: rawVal,
        yearIndex: 1,
        targetDate: parsedTargetDate,
        keyData,
        isRestricted: isSenior,
        cellNote,
        flatBreakdown,
        adjustmentItems: resolveAdjustmentItems(mIdx, ddType, sectionKey),
      });
    }

    return createFigureSnapshot({
      sourceType,
      sourceBadge,
      label: rowLabel,
      ddType,
      isCash: true,
      fyLabel: "",
      periodLabel: monthLabel,
      periodKey: `${sourceType}::m_${mIdx}`,
      rawValue: rawVal,
      displayValue: displayVal || formatMoney(rawVal),
      periodStatus: mIdx === 0 && hasActualClosingForLatest ? "actual" : "forecast",
      yearIdx: 1,
      monthIdx: mIdx,
      currencySymbol,
      thousandsSeparator,
      isSenior,
      subLines,
      entities,
      deepDiveData: ddData,
      cashBridgeTimeline,
      keyData,
      targetDate: parsedTargetDate,
      rehydrateSpec: { targetDateMs: parsedTargetDate.getTime(), isCashTimeline: Boolean(cashBridgeTimeline) },
    });
  };

  const handleCashSummaryCellClick = (e, sectionKey, rowLabel, mIdx, rawVal, displayVal) => {
    e.stopPropagation();
    const snap = buildCashCompareSnapshot({ sectionKey, rowLabel, mIdx, rawVal, displayVal });
    if (compareApi?.shouldInterceptCellClick(e)) {
      if (snap) compareApi.toggleFigure(snap);
      return;
    }
    const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
    const timeline = getCashTimeline(sectionKey);
    const monthEntry = timeline.months[mIdx];
    const openVal = monthEntry?.opening || 0;
    const popoverSubLines =
      rowLabel === "Closing balance"
        ? [
            {
              key: "opening_balance",
              label:
                mIdx > 0 && rollingMonths[mIdx - 1]
                  ? `Opening balance (from ${rollingMonths[mIdx - 1]})`
                  : "Opening balance",
              amount: openVal,
            },
            ...(monthEntry?.lines || []),
          ]
        : monthEntry?.lines || snap?.subLines || [];
    const ddData = buildCompositeRowDeepDiveData({
      metricKey: snap?.metricKey || "cash_net",
      rowLabel,
      periodLabel: monthLabel,
      cellVal: rawVal,
      subLines: popoverSubLines,
      keyData,
      yearIndex: 1,
      monthIndex: mIdx,
      isSenior,
    });
    setActivePopover({
      isOpen: true,
      targetRect: e.currentTarget.getBoundingClientRect(),
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: [],
      sections: ddData.sections,
      isLoading: false,
      compareSnapshot: snap,
      _clickParams: null,
    });
  };

  const handleCellClick = (e, rowLabel, val, mIdx, ddType, cellNote = "", flatBreakdown = null, rawVal = undefined, sectionKey = "excl", detail = null) => {
    const effectiveCellVal = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : val;
    if (compareApi?.shouldInterceptCellClick(e)) {
      e.stopPropagation();
      const snap = buildCashCompareSnapshot({
        sectionKey,
        rowLabel,
        mIdx,
        rawVal: effectiveCellVal,
        displayVal: val,
        ddType,
        detail,
      });
      if (snap) compareApi.toggleFigure(snap);
      return;
    }

    if (!ddType || !val || val === "—" || Math.abs(parseMoney(val)) < 0.001) return;

    const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
    const rect = e.currentTarget.getBoundingClientRect();
    const parsedTargetDate = DeepDiveEngine.parseHeaderDate(rollingMonths[mIdx]) || new Date();

    const isDataLoading = !keyData || isLoading;

    const ddData = buildDeepDiveData({
      ddType,
      periodLabel: monthLabel,
      monthIndex: mIdx,
      cellValue: effectiveCellVal,
      yearIndex: 1,
      targetDate: parsedTargetDate,
      keyData,
      isRestricted: isSenior,
      cellNote,
      flatBreakdown,
      adjustmentItems: resolveAdjustmentItems(mIdx, ddType, sectionKey),
    });

    const compareSnapshot = buildCashCompareSnapshot({
      sectionKey,
      rowLabel,
      mIdx,
      rawVal: effectiveCellVal,
      displayVal: val,
      ddType,
      detail,
    });

    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items,
      sections: ddData.sections,
      isLoading: isDataLoading,
      compareSnapshot,
      _clickParams: { ddType, rowLabel, sectionKey, monthLabel, mIdx, val: effectiveCellVal, parsedTargetDate, rect, cellNote, flatBreakdown },
    });
  };

  const isRowEmpty = (vals) => vals.every((v) => Math.abs(parseMoney(v)) < 0.01);

  // Line chart numbers
  const exclClosingNums = exclClosing.map(parseMoney);
  const inclClosingNums = inclClosing.map(parseMoney);

  const allNums = [...exclClosingNums, ...inclClosingNums];
  const rawMax = Math.max(...allNums, 10000);
  const rawMin = Math.min(...allNums, 0);

  const span = Math.max(rawMax - (rawMin < 0 ? rawMin : 0), 10000);
  const targetTicks = 5;
  const roughStep = span / targetTicks;
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const residual = roughStep / magnitude;
  let niceFactor = 1;
  if (residual > 5) niceFactor = 10;
  else if (residual > 2) niceFactor = 5;
  else if (residual > 1) niceFactor = 2;
  const niceStep = niceFactor * magnitude;
  const minVal = Math.floor(rawMin / niceStep) * niceStep;
  const maxVal = Math.ceil(rawMax / niceStep) * niceStep;
  const range = maxVal - minVal || 1;

  const yTicks = [];
  for (let t = minVal; t <= maxVal + niceStep * 0.5; t += niceStep) {
    yTicks.push(t);
  }

  // Chart coordinates
  const svgWidth = 720;
  const svgHeight = 440;
  const padLeft = 52;
  const padRight = 36;
  const padTop = 20;
  const padBottom = 44;

  const getX = (idx) => padLeft + (idx / Math.max(1, rollingMonths.length - 1)) * (svgWidth - padLeft - padRight);
  const getY = (val) => padTop + (1 - (val - minVal) / range) * (svgHeight - padTop - padBottom);

  const makeSmoothPath = (nums) => {
    const points = nums.map((val, idx) => ({ x: getX(idx), y: getY(val) }));
    if (!points || points.length === 0) return "";
    if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;

    let path = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = i > 0 ? points[i - 1] : points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = i < points.length - 2 ? points[i + 2] : p2;

      // Tension 0.4 (Catmull-Rom to Cubic Bezier)
      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = p1.y + (p2.y - p0.y) / 6;
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = p2.y - (p3.y - p1.y) / 6;

      path += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return path;
  };

  const exclPath = makeSmoothPath(exclClosingNums);
  const inclPath = makeSmoothPath(inclClosingNums);

  const buildAreaPath = (linePath, count) => {
    if (!linePath || count < 2) return "";
    const xFirst = getX(0);
    const xLast = getX(count - 1);
    const yBottom = svgHeight - padBottom;
    return `${linePath} L ${xLast.toFixed(1)} ${yBottom.toFixed(1)} L ${xFirst.toFixed(1)} ${yBottom.toFixed(1)} Z`;
  };

  const exclArea = buildAreaPath(exclPath, rollingMonths.length);
  const inclArea = buildAreaPath(inclPath, rollingMonths.length);

  const formatShortMoney = (n) => {
    if (n === 0) return `${currencySymbol}0`;
    const abs = Math.abs(n);
    if (abs >= 1000000) return `${n < 0 ? "-" : ""}${currencySymbol}${(abs / 1000000).toFixed(1)}m`;
    if (abs >= 1000) return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs / 1000)}k`;
    return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs)}`;
  };

  return (
    <div data-surface={surface} style={{ display: "flex", flexDirection: "column", gap: "1.5rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }}>
      {/* Deep Dive Popover */}
      <DeepDivePopover
        isOpen={Boolean(activePopover?.isOpen)}
        targetRect={activePopover?.targetRect}
        title={activePopover?.title}
        period={activePopover?.period}
        total={activePopover?.total}
        items={activePopover?.items || []}
        sections={activePopover?.sections}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        onClose={() => setActivePopover(null)}
        isLoading={Boolean(!keyData || isLoading || activePopover?.isLoading)}
        compareSnapshot={activePopover?.compareSnapshot || null}
        footerContent={
          canManageCash && activePopover?._clickParams?.ddType && roleExtRef.current ? (
            (() => {
              const p = activePopover._clickParams;
              const mk = data?.rollingMonthKeys?.[p.mIdx] || data?.allMonthKeys?.[p.mIdx] || "";
              const mgrItems = (managerMeta?.items || []).filter(
                (it) => it.periodYm === mk && it.categoryKey === p.ddType && it.internalNote
              );
              const isTaxCat = p.ddType === "vatCash" || p.ddType === "taxCash";
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {mgrItems.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                      {mgrItems.map((it) => (
                        <div
                          key={it.id}
                          style={{
                            fontSize: "11px",
                            color: "#92400e",
                            background: "#fffbeb",
                            border: "1px solid #fde68a",
                            borderRadius: "5px",
                            padding: "4px 8px",
                          }}
                        >
                          Internal note ({it.title}): {it.internalNote}
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      onClick={() => {
                        setActivePopover(null);
                        roleExtRef.current?.openAddAdjustment({
                          categoryKey: p.ddType,
                          monthKey: mk,
                          mode: "one_off",
                        });
                      }}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "6px",
                        border: "none",
                        background: "#0047AB",
                        color: "#fff",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Add adjustment
                    </button>
                    {isTaxCat && (
                      <button
                        type="button"
                        onClick={() => {
                          setActivePopover(null);
                          roleExtRef.current?.openTaxBillForMonth(p.ddType, mk);
                        }}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "6px",
                          border: "1px solid #bfdbfe",
                          background: "#eff6ff",
                          color: "#1d4ed8",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Manage tax bill
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setActivePopover(null);
                        roleExtRef.current?.openDrawer();
                      }}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#fff",
                        color: "#334155",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      View all
                    </button>
                  </div>
                </div>
              );
            })()
          ) : null
        }
      />

      {canManageCash && (clientId || clientName) && (
        <CashRoleExtensions
          ref={roleExtRef}
          user={user}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          onRefresh={onRefresh}
          onMetaLoaded={setManagerMeta}
        />
      )}

      {data?.unscheduledJobsWarning?.totalCount > 0 && (() => {
        const uw = data.unscheduledJobsWarning;
        const jobWord = uw.totalCount === 1 ? "job" : "jobs";
        const fmtAmt = universalFormatMoney(uw.totalUnscheduledRevenue || 0, 0, propCurrencySymbol || data?.currencySymbol || "£", propThousandsSeparator || data?.thousandsSeparator || ",");
        return (
          <div
            style={{
              width: "100%",
              boxSizing: "border-box",
              borderRadius: "8px",
              border: "1px solid #fde68a",
              background: "#fffbeb",
              color: "#92400e",
              fontSize: "12.5px",
              marginBottom: "0.65rem",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                padding: "8px 12px",
                flexWrap: "wrap",
              }}
            >
              <span>
                <strong>{uw.totalCount} active {jobWord}</strong> ({fmtAmt}) excluded from cashflow timing due to missing start or end dates.
              </span>
              {Array.isArray(uw.sampleJobs) && uw.sampleJobs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setUnscheduledOpen((p) => !p)}
                  style={{
                    background: "none",
                    border: "1px solid #f59e0b",
                    borderRadius: "6px",
                    color: "#92400e",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    padding: "2px 8px",
                    cursor: "pointer",
                  }}
                >
                  {unscheduledOpen ? "Hide details" : "Show details"}
                </button>
              )}
            </div>
            {unscheduledOpen && Array.isArray(uw.sampleJobs) && uw.sampleJobs.length > 0 && (
              <div
                style={{
                  borderTop: "1px solid #fde68a",
                  background: "#ffffff",
                  padding: "8px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                }}
              >
                {uw.sampleJobs.map((sj) => (
                  <div
                    key={sj.jobId || `${sj.section}-${sj.customerName}-${sj.jobName}`}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "10px",
                      fontSize: "12px",
                      color: "#334155",
                      flexWrap: "wrap",
                    }}
                  >
                    <span>
                      <strong>{sj.customerName || "Unknown customer"}</strong>
                      {sj.jobName ? ` — ${sj.jobName}` : ""}
                      <span style={{ color: "#64748b" }}>
                        {" "}({sj.section === "pipeline" ? "Pipeline" : "Confirmed"} · missing {sj.missingField})
                      </span>
                    </span>
                    <span style={{ fontWeight: 600, color: "#92400e" }}>
                      {universalFormatMoney(sj.unscheduledAmount || 0, 0, propCurrencySymbol || data?.currencySymbol || "£", propThousandsSeparator || data?.thousandsSeparator || ",")}
                    </span>
                  </div>
                ))}
                {uw.totalCount > uw.sampleJobs.length && (
                  <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                    Showing first {uw.sampleJobs.length} of {uw.totalCount} affected {jobWord}.
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Action Bar */}
      <div
        className="cashflow-action-bar"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          width: "100%",
          padding: "0.25rem 0",
        }}
      >
        <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
          Cashflow forecast
        </h2>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {canManageCash && (clientId || clientName) && (
            <>
              <button
                type="button"
                onClick={() => roleExtRef.current?.openDrawer()}
                style={{
                  padding: "6px 11px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#fff",
                  color: "#0f172a",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Adjustments{activeAdjCount > 0 ? ` (${activeAdjCount})` : ""}
              </button>
              <button
                type="button"
                onClick={() => roleExtRef.current?.openBankBreakdown()}
                style={{
                  padding: "6px 11px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#fff",
                  color: "#334155",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Bank balances
              </button>
              <button
                type="button"
                onClick={() => roleExtRef.current?.openAddAdjustment()}
                style={{
                  padding: "6px 12px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#0047AB",
                  color: "#fff",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Add adjustment
              </button>
            </>
          )}
          <PulseCompareTrigger variant="toolbar" />
          {(() => {
            const noteKey = buildScreenNoteKey("cash");
            const noteSum = getEntitySummary(noteKey);
            return (
              <PulseNoteTrigger
                variant="toolbar"
                count={noteSum?.count || 0}
                openNotifyCount={noteSum?.openNotifyCount || 0}
                unreadReplyCount={noteSum?.unreadReplyCount || 0}
                latestSnippet={noteSum?.latestSnippet || ""}
                onClick={() =>
                  openNotes({
                    scopeType: "screen",
                    entityType: "cash",
                    entityKey: noteKey,
                    entityLabel: "Cashflow forecast",
                    drawerTitle: "Cashflow notes",
                    contextMeta: { subView: "cash" },
                  })
                }
              />
            );
          })()}
          <button
            type="button"
            className="refresh-btn no-click-spinner"
            onClick={onRefresh}
            disabled={isLoading}
            title="Refresh data"
            style={{
              background: "transparent",
              border: "none",
              cursor: "pointer",
              padding: "6px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#0047AB",
              borderRadius: "50%",
            }}
          >
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{
                animation: isLoading ? "spin 1s linear infinite" : "none",
              }}
            >
              <path d="M23 4v6h-6" />
              <path d="M1 20v-6h6" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
          </button>

          <button
            type="button"
            onClick={handleDownloadCsv}
            title="Download CSV"
            style={{
              background: "transparent",
              border: "none",
              cursor: "pointer",
              padding: "6px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#0047AB",
              borderRadius: "50%",
            }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </button>
        </div>
      </div>

      {/* 4-Card Cashflow KPI Strip */}
      {showKpis && (() => {
        const cashKpis = computePortalCashflowKpis({
          rollingMonths,
          rollingMonthKeys: data.rollingMonthKeys || [],
          currentMonth: data.currentMonth || "",
          currentMonthIdx: data.currentMonthIdx,
          exclClosingNums,
          inclClosingNums,
          exclRawNet,
          inclRawNet,
          exclDetailRawSeries: exclDetails.map((d) => d.rawValues || []),
          inclDetailRawSeries: inclDetails.map((d) => d.rawValues || []),
        });
        if (!cashKpis) return null;

        const formatSignedMoney = (val) => {
          const rounded = Math.round(Number(val) || 0);
          if (rounded === 0) return formatMoney(0);
          return rounded > 0 ? `+${formatMoney(rounded)}` : `-${formatMoney(Math.abs(rounded))}`;
        };

        const currVal = cashKpis.latestClosing.amount;
        const netRounded = Math.round(Number(cashKpis.thisMonthNet.amount) || 0);
        const netColor = netRounded < 0 ? "#dc2626" : netRounded > 0 ? "#15803d" : "#0f172a";
        const minBalance = cashKpis.lowestProjected.amount;
        const maxBalance = cashKpis.peakProjected.amount;

        return (
          <div className="cashflow-kpi-strip" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px" }}>
            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {hasActualClosingForLatest ? "Latest closing" : "Latest closing (forecast)"}
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: currVal < 0 ? "#dc2626" : "#0047AB", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(currVal)}
              </div>
              <div style={{ fontSize: "12px", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.latestClosing.monthLabel}
              </div>
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {"This month's net movement"}
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: netColor, lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatSignedMoney(cashKpis.thisMonthNet.amount)}
              </div>
              <div
                title={
                  cashKpis.thisMonthNet.hasInflowOutflow
                    ? `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel}) · ${formatMoney(cashKpis.thisMonthNet.inflows)} in · ${formatMoney(cashKpis.thisMonthNet.outflows)} out`
                    : `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel})`
                }
                style={{ fontSize: "12px", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
              >
                {cashKpis.thisMonthNet.hasInflowOutflow
                  ? `${cashKpis.thisMonthNet.monthLabel} · ${formatMoney(cashKpis.thisMonthNet.inflows)} in · ${formatMoney(cashKpis.thisMonthNet.outflows)} out`
                  : `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel})`}
              </div>
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: minBalance < 0 ? "1px solid #fecaca" : "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Lowest projected balance
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: minBalance < 0 ? "#dc2626" : "#0f172a", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(minBalance)}
              </div>
              <div style={{ fontSize: "12px", color: minBalance < 0 ? "#b91c1c" : "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.lowestProjected.monthLabel} ({cashKpis.basisLabel})
              </div>
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Peak projected balance
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: maxBalance < 0 ? "#dc2626" : "#15803d", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(maxBalance)}
              </div>
              <div style={{ fontSize: "12px", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.peakProjected.monthLabel} ({cashKpis.basisLabel})
              </div>
            </div>
          </div>
        );
      })()}

      {/* Mobile horizontal scroll hint */}
      <div className="cashflow-scroll-hint">Scroll sideways to view all months →</div>

      {/* 2-Column Responsive Cashflow Workspace Grid */}
      <div className="cashflow-workspace-grid">
        {/* Left Column: Cashflow Table */}
        <div className="cashflow-col-left">
          <div
            className="cashflow-table-card"
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              overflow: "hidden",
              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
              width: "fit-content",
              maxWidth: "100%",
            }}
          >
            <div style={{ overflowX: "auto", width: "100%", WebkitOverflowScrolling: "touch" }}>
              <table
                className="cashflow-main-table"
                style={{
                  width: "max-content",
                  tableLayout: "fixed",
                  borderCollapse: "separate",
                  borderSpacing: 0,
                  fontSize: "13px",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <colgroup>
                  <col className="cashflow-col-first" style={{ width: "190px", minWidth: "190px", maxWidth: "190px" }} />
                  {rollingMonths.map((_, idx) => (
                    <col key={idx} style={{ width: "68px", minWidth: "68px" }} />
                  ))}
                </colgroup>
                <thead>
                  <tr style={{ background: "#0047AB", color: "#ffffff", height: "44px" }}>
                    <th
                      className="cashflow-col-first"
                      style={{
                        background: "#0047AB",
                        color: "#ffffff",
                        padding: "12px 10px",
                        textAlign: "left",
                        position: "sticky",
                        left: 0,
                        zIndex: 20,
                        fontWeight: 700,
                        width: "190px",
                        minWidth: "190px",
                        maxWidth: "190px",
                        boxSizing: "border-box",
                        borderBottom: "1px solid #0047AB",
                        borderRight: "2px solid rgba(255, 255, 255, 0.2)",
                      }}
                    />
                    {rollingMonths.map((m, idx) => (
                      <th
                        key={idx}
                        style={{
                          background: "#0047AB",
                          color: "#ffffff",
                          padding: "12px 6px",
                          textAlign: "right",
                          fontWeight: 700,
                          fontSize: "12px",
                          whiteSpace: "nowrap",
                          borderBottom: "1px solid #0047AB",
                          width: "68px",
                          minWidth: "68px",
                          boxSizing: "border-box",
                        }}
                      >
                        {m}
                      </th>
                    ))}
                  </tr>
                </thead>

                <tbody>
                  {/* 1. EXCLUDING PIPELINE SECTION */}
                  <tr style={{ background: "#f0f5fc", borderTop: "2px solid #cbd5e1", borderBottom: "1px solid #cbd5e1", height: "42px" }}>
                    <td
                      colSpan={rollingMonths.length + 1}
                      style={{
                        background: "#f0f5fc",
                        fontWeight: 700,
                        color: "#0047AB",
                        padding: "11px 16px",
                        fontSize: "11px",
                        letterSpacing: "0.8px",
                        textTransform: "uppercase",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      <span style={{ position: "sticky", left: "14px", display: "inline-flex", alignItems: "center", gap: "8px" }}>
                        <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#9900ff" }} />
                        Excluding pipeline
                      </span>
                    </td>
                  </tr>

                  {/* Opening balance */}
                  <tr style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "42px" }}>
                    <td className="cashflow-col-first" style={{ ...stickyColStyle, background: "#ffffff", color: "#334155" }}>Opening balance</td>
                    {exclOpening.map((val, idx) => {
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Opening balance",
                        mIdx: idx,
                        rawVal: exclRawOpening[idx] ?? parseMoney(val),
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => {
                            if (snap && compareApi?.shouldInterceptCellClick(e)) {
                              e.stopPropagation();
                              compareApi.toggleFigure(snap);
                            }
                          }}
                          style={{
                            ...dataCellStyle,
                            color: "#334155",
                            background: "#ffffff",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Net cash movement accordion */}
                  <tr
                    onClick={() => setExclOpen((prev) => !prev)}
                    style={{
                      cursor: "pointer",
                      background: "#f8fafc",
                      borderTop: "1px solid #e2e8f0",
                      borderBottom: "1px solid #e2e8f0",
                      height: "44px",
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#f1f5f9")}
                    onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#f8fafc")}
                  >
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "inherit",
                        fontWeight: 700,
                        color: "#0047AB",
                      }}
                    >
                      <svg
                        width="9"
                        height="9"
                        viewBox="0 0 10 10"
                        style={{
                          display: "inline-block",
                          marginRight: "8px",
                          verticalAlign: "middle",
                          transition: "transform 0.2s ease",
                          transform: exclOpen ? "rotate(90deg)" : "rotate(0deg)",
                          transformOrigin: "center center",
                        }}
                      >
                        <polygon points="1.5,1 8.5,5 1.5,9" fill="#0047AB" />
                      </svg>
                      Net cash movement
                    </td>
                    {exclNet.map((val, idx) => {
                      const rawV = exclRawNet[idx] ?? parseMoney(val);
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Net cash movement",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "excl", "Net cash movement", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 600,
                            background: "inherit",
                            cursor: "pointer",
                            textDecoration: !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                            textUnderlineOffset: "2px",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Sub-rows when open */}
                  {exclOpen &&
                    exclDetails.map((detail, dIdx) => {
                      if (isRowEmpty(detail.values)) return null;
                      const detailKey = `excl:${dIdx}:${detail.ddType || detail.label}`;
                      const canExpand = canExpandCashDetail(detail, "excl", detailKey);
                      const isDetailExpanded = Boolean(canExpand && expandedRows[detailKey]);
                      const toggleDetail = () =>
                        setExpandedRows((prev) => ({ ...prev, [detailKey]: !prev[detailKey] }));
                      const expNodes = isDetailExpanded ? getCashRowExpNodes(detail, "excl", detailKey) : [];

                      return (
                        <React.Fragment key={dIdx}>
                          <tr
                            style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9" }}
                            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#fafcff")}
                            onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#ffffff")}
                          >
                            <td
                              className="cashflow-col-first"
                              onClick={canExpand ? toggleDetail : undefined}
                              style={{
                                ...stickyColStyle,
                                background: "inherit",
                                paddingLeft: "34px",
                                color: "#475569",
                                fontSize: "12px",
                                fontWeight: 400,
                                cursor: canExpand ? "pointer" : "default",
                              }}
                            >
                              {canExpand && (
                                <SubtleExpansionArrow
                                  isExpanded={isDetailExpanded}
                                  onToggle={toggleDetail}
                                  leftPx="19px"
                                  label={detail.label}
                                />
                              )}
                              {detail.label}
                            </td>
                            {detail.values.map((val, mIdx) => {
                              const isClickable = Boolean(detail.ddType && val && val !== "—" && Math.abs(parseMoney(val)) >= 0.001);
                              const rawV = detail.rawValues?.[mIdx] ?? parseMoney(val);
                              const snap = val && val !== "—" ? buildCashCompareSnapshot({
                                sectionKey: "excl",
                                rowLabel: detail.label,
                                mIdx,
                                rawVal: rawV,
                                displayVal: val,
                                ddType: detail.ddType,
                                detail,
                              }) : null;
                              const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                              const canCompare = Boolean(compareApi?.isCompareMode && snap);
                              const compareStyle = getCompareCellOverlayStyle({
                                isSelected: selOrder > 0,
                                isMajor: false,
                                isCompareMode: Boolean(compareApi?.isCompareMode),
                                isSelectable: Boolean(snap),
                              });

                              return (
                                <td
                                  key={mIdx}
                                  onMouseDown={(e) => {
                                    if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                                  }}
                                  onClick={(e) => {
                                    if (snap && compareApi?.shouldInterceptCellClick(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(snap);
                                      return;
                                    }
                                    if (isClickable) {
                                      handleCellClick(e, detail.label, val, mIdx, detail.ddType, detail.getNote ? detail.getNote(mIdx) : "", detail.getBreakdown ? detail.getBreakdown(mIdx) : null, detail.rawValues?.[mIdx], "excl", detail);
                                    }
                                  }}
                                  style={{
                                    ...dataCellStyle,
                                    background: "inherit",
                                    color: isClickable ? "#0047AB" : "#475569",
                                    fontSize: "12px",
                                    cursor: isClickable || canCompare ? "pointer" : "default",
                                    textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #0047AB 1px" : "none",
                                    textUnderlineOffset: isClickable ? "2px" : "initial",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                                  {val}
                                </td>
                              );
                            })}
                          </tr>
                          {isDetailExpanded && (
                            <PerformanceExpandedRows
                              nodes={expNodes}
                              openMap={expandedSubNodes}
                              onToggleNode={(nKey) => setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))}
                              colCount={rollingMonths.length}
                              hasTotalCol={false}
                              isAllActual={false}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              isLoading={KEY_DATA_CASH_TYPES.includes(detail.ddType) && !keyData}
                              compareApi={compareApi}
                              buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                                const parentNorm = normalizeComparisonMetric(detail.label, { ddType: detail.ddType, isCash: true });
                                const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
                                return createFigureSnapshot({
                                  sourceType: "cash_excl",
                                  sourceBadge: "Cashflow (excl. pipeline)",
                                  label: node.label,
                                  isExpandedSub: true,
                                  parentMetricKey: parentNorm.metricKey,
                                  subClient: node.clientLabel || "",
                                  subStaffKind: node.staffKind || "",
                                  periodLabel: monthLabel,
                                  periodKey: `cash_excl::m_${mIdx}`,
                                  rawValue: rawVal,
                                  periodStatus: mIdx === 0 && hasActualClosingForLatest ? "actual" : "forecast",
                                  monthIdx: mIdx,
                                  currencySymbol,
                                  thousandsSeparator,
                                  isSenior,
                                });
                              }}
                              onCellPopoverClick={handleExpandedCashCellClick}
                              underlineColor="#0047AB"
                              firstColClassName="cashflow-col-first"
                              firstColBaseStyle={{
                                width: "190px",
                                minWidth: "190px",
                                maxWidth: "190px",
                                boxSizing: "border-box",
                                borderRight: "2px solid #cbd5e1",
                              }}
                              baseIndentPx={46}
                              cellPadding="5px 6px"
                            />
                          )}
                        </React.Fragment>
                      );
                    })}

                  {/* Closing balance (Milestone row) */}
                  <tr style={{ background: "rgba(0, 71, 171, 0.04)", borderTop: "2px solid #cbd5e1", borderBottom: "2px solid #cbd5e1", height: "46px" }}>
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "#f5f8fc",
                        fontWeight: 800,
                        color: "#0047AB",
                        fontSize: "13.5px",
                        borderTop: "2px solid #cbd5e1",
                        borderBottom: "2px solid #cbd5e1",
                        padding: "13px 14px",
                      }}
                    >
                      Closing balance
                    </td>
                    {exclClosing.map((val, idx) => {
                      const isNeg = parseMoney(val) < -0.001;
                      const rawV = exclRawClosing[idx] ?? parseMoney(val);
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Closing balance",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "excl", "Closing balance", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 800,
                            color: isNeg ? "#dc2626" : "#0047AB",
                            fontSize: "13.5px",
                            background: isNeg ? "rgba(220, 38, 38, 0.05)" : "rgba(0, 71, 171, 0.04)",
                            borderTop: "2px solid #cbd5e1",
                            borderBottom: "2px solid #cbd5e1",
                            padding: "13px 12px",
                            cursor: "pointer",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Generous 3x spacer row between scenarios */}
                  <tr style={{ height: "54px", background: "#ffffff" }}>
                    <td colSpan={rollingMonths.length + 1} style={{ height: "54px", border: "none", background: "#ffffff" }} />
                  </tr>

                  {/* 2. INCLUDING PIPELINE SECTION */}
                  <tr style={{ background: "#f0f5fc", borderTop: "2px solid #cbd5e1", borderBottom: "1px solid #cbd5e1", height: "42px" }}>
                    <td
                      colSpan={rollingMonths.length + 1}
                      style={{
                        background: "#f0f5fc",
                        fontWeight: 700,
                        color: "#0047AB",
                        padding: "11px 16px",
                        fontSize: "11px",
                        letterSpacing: "0.8px",
                        textTransform: "uppercase",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      <span style={{ position: "sticky", left: "14px", display: "inline-flex", alignItems: "center", gap: "8px" }}>
                        <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#e69138" }} />
                        Including pipeline
                      </span>
                    </td>
                  </tr>

                  {/* Opening balance */}
                  <tr style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "42px" }}>
                    <td className="cashflow-col-first" style={{ ...stickyColStyle, background: "#ffffff", color: "#334155" }}>Opening balance</td>
                    {inclOpening.map((val, idx) => {
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Opening balance",
                        mIdx: idx,
                        rawVal: inclRawOpening[idx] ?? parseMoney(val),
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => {
                            if (snap && compareApi?.shouldInterceptCellClick(e)) {
                              e.stopPropagation();
                              compareApi.toggleFigure(snap);
                            }
                          }}
                          style={{
                            ...dataCellStyle,
                            color: "#334155",
                            background: "#ffffff",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Net cash movement accordion */}
                  <tr
                    onClick={() => setInclOpen((prev) => !prev)}
                    style={{
                      cursor: "pointer",
                      background: "#f8fafc",
                      borderTop: "1px solid #e2e8f0",
                      borderBottom: "1px solid #e2e8f0",
                      height: "44px",
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#f1f5f9")}
                    onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#f8fafc")}
                  >
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "inherit",
                        fontWeight: 700,
                        color: "#0047AB",
                      }}
                    >
                      <svg
                        width="9"
                        height="9"
                        viewBox="0 0 10 10"
                        style={{
                          display: "inline-block",
                          marginRight: "8px",
                          verticalAlign: "middle",
                          transition: "transform 0.2s ease",
                          transform: inclOpen ? "rotate(90deg)" : "rotate(0deg)",
                          transformOrigin: "center center",
                        }}
                      >
                        <polygon points="1.5,1 8.5,5 1.5,9" fill="#0047AB" />
                      </svg>
                      Net cash movement
                    </td>
                    {inclNet.map((val, idx) => {
                      const rawV = inclRawNet[idx] ?? parseMoney(val);
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Net cash movement",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "incl", "Net cash movement", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 600,
                            background: "inherit",
                            cursor: "pointer",
                            textDecoration: !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                            textUnderlineOffset: "2px",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Sub-rows when open */}
                  {inclOpen &&
                    inclDetails.map((detail, dIdx) => {
                      if (isRowEmpty(detail.values)) return null;
                      const detailKey = `incl:${dIdx}:${detail.ddType || detail.label}`;
                      const canExpand = canExpandCashDetail(detail, "incl", detailKey);
                      const isDetailExpanded = Boolean(canExpand && expandedRows[detailKey]);
                      const toggleDetail = () =>
                        setExpandedRows((prev) => ({ ...prev, [detailKey]: !prev[detailKey] }));
                      const expNodes = isDetailExpanded ? getCashRowExpNodes(detail, "incl", detailKey) : [];

                      return (
                        <React.Fragment key={dIdx}>
                          <tr
                            style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9" }}
                            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#fafcff")}
                            onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#ffffff")}
                          >
                            <td
                              className="cashflow-col-first"
                              onClick={canExpand ? toggleDetail : undefined}
                              style={{
                                ...stickyColStyle,
                                background: "inherit",
                                paddingLeft: "34px",
                                color: "#334155",
                                fontSize: "12px",
                                fontWeight: 400,
                                cursor: canExpand ? "pointer" : "default",
                              }}
                            >
                              {canExpand && (
                                <SubtleExpansionArrow
                                  isExpanded={isDetailExpanded}
                                  onToggle={toggleDetail}
                                  leftPx="19px"
                                  label={detail.label}
                                />
                              )}
                              {detail.label}
                            </td>
                            {detail.values.map((val, mIdx) => {
                              const isClickable = Boolean(detail.ddType && val && val !== "—" && Math.abs(parseMoney(val)) >= 0.001);
                              const rawV = detail.rawValues?.[mIdx] ?? parseMoney(val);
                              const snap = val && val !== "—" ? buildCashCompareSnapshot({
                                sectionKey: "incl",
                                rowLabel: detail.label,
                                mIdx,
                                rawVal: rawV,
                                displayVal: val,
                                ddType: detail.ddType,
                                detail,
                              }) : null;
                              const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                              const canCompare = Boolean(compareApi?.isCompareMode && snap);
                              const compareStyle = getCompareCellOverlayStyle({
                                isSelected: selOrder > 0,
                                isMajor: false,
                                isCompareMode: Boolean(compareApi?.isCompareMode),
                                isSelectable: Boolean(snap),
                              });

                              return (
                                <td
                                  key={mIdx}
                                  onMouseDown={(e) => {
                                    if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                                  }}
                                  onClick={(e) => {
                                    if (snap && compareApi?.shouldInterceptCellClick(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(snap);
                                      return;
                                    }
                                    if (isClickable) {
                                      handleCellClick(e, detail.label, val, mIdx, detail.ddType, detail.getNote ? detail.getNote(mIdx) : "", detail.getBreakdown ? detail.getBreakdown(mIdx) : null, detail.rawValues?.[mIdx], "incl", detail);
                                    }
                                  }}
                                  style={{
                                    ...dataCellStyle,
                                    background: "inherit",
                                    color: isClickable ? "#0047AB" : "#475569",
                                    fontSize: "12px",
                                    cursor: isClickable || canCompare ? "pointer" : "default",
                                    textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #0047AB 1px" : "none",
                                    textUnderlineOffset: isClickable ? "2px" : "initial",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                                  {val}
                                </td>
                              );
                            })}
                          </tr>
                          {isDetailExpanded && (
                            <PerformanceExpandedRows
                              nodes={expNodes}
                              openMap={expandedSubNodes}
                              onToggleNode={(nKey) => setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))}
                              colCount={rollingMonths.length}
                              hasTotalCol={false}
                              isAllActual={false}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              isLoading={KEY_DATA_CASH_TYPES.includes(detail.ddType) && !keyData}
                              compareApi={compareApi}
                              buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                                const parentNorm = normalizeComparisonMetric(detail.label, { ddType: detail.ddType, isCash: true });
                                const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
                                return createFigureSnapshot({
                                  sourceType: "cash_incl",
                                  sourceBadge: "Cashflow (incl. pipeline)",
                                  label: node.label,
                                  isExpandedSub: true,
                                  parentMetricKey: parentNorm.metricKey,
                                  subClient: node.clientLabel || "",
                                  subStaffKind: node.staffKind || "",
                                  periodLabel: monthLabel,
                                  periodKey: `cash_incl::m_${mIdx}`,
                                  rawValue: rawVal,
                                  periodStatus: mIdx === 0 && hasActualClosingForLatest ? "actual" : "forecast",
                                  monthIdx: mIdx,
                                  currencySymbol,
                                  thousandsSeparator,
                                  isSenior,
                                });
                              }}
                              onCellPopoverClick={handleExpandedCashCellClick}
                              underlineColor="#0047AB"
                              firstColClassName="cashflow-col-first"
                              firstColBaseStyle={{
                                width: "190px",
                                minWidth: "190px",
                                maxWidth: "190px",
                                boxSizing: "border-box",
                                borderRight: "2px solid #cbd5e1",
                              }}
                              baseIndentPx={46}
                              cellPadding="5px 6px"
                            />
                          )}
                        </React.Fragment>
                      );
                    })}

                  {/* Closing balance (Milestone row) */}
                  <tr style={{ background: "rgba(0, 71, 171, 0.04)", borderTop: "2px solid #cbd5e1", borderBottom: "2px solid #cbd5e1", height: "46px" }}>
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "#f5f8fc",
                        fontWeight: 800,
                        color: "#0047AB",
                        fontSize: "13.5px",
                        borderTop: "2px solid #cbd5e1",
                        borderBottom: "2px solid #cbd5e1",
                        padding: "13px 14px",
                      }}
                    >
                      Closing balance
                    </td>
                    {inclClosing.map((val, idx) => {
                      const isNeg = parseMoney(val) < -0.001;
                      const rawV = inclRawClosing[idx] ?? parseMoney(val);
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Closing balance",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "incl", "Closing balance", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 800,
                            color: isNeg ? "#dc2626" : "#0047AB",
                            fontSize: "13.5px",
                            background: isNeg ? "rgba(220, 38, 38, 0.05)" : "rgba(0, 71, 171, 0.04)",
                            borderTop: "2px solid #cbd5e1",
                            borderBottom: "2px solid #cbd5e1",
                            padding: "13px 12px",
                            cursor: "pointer",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Right Column: Chart */}
        {data?.showChart !== false && (
          <div className="cashflow-col-right">
            <div
              className="cashflow-chart-card"
              style={{
                background: "#ffffff",
                borderRadius: "8px",
                border: "1px solid #e2e8f0",
                padding: "16px 20px",
                boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
                display: "flex",
                flexDirection: "column",
                boxSizing: "border-box",
                justifyContent: "space-between",
              }}
            >
              {/* Chart Header & Legend */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "12px",
                  marginBottom: "10px",
                }}
              >
                <div
                  style={{
                    fontSize: "12px",
                    fontWeight: 700,
                    letterSpacing: "0.8px",
                    textTransform: "uppercase",
                    color: "#64748b",
                    fontFamily: "var(--font-pulse-sans)",
                  }}
                >
                  CASHFLOW TRAJECTORY
                </div>

                {/* Legend - Both Lines Solid */}
                <div style={{ display: "flex", alignItems: "center", gap: "18px", fontSize: "11px", fontFamily: "var(--font-pulse-sans)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "16px",
                        height: "3px",
                        background: "#9900ff",
                        borderRadius: "2px",
                      }}
                    />
                    <span style={{ fontWeight: 600, color: "#334155" }}>
                      Excluding pipeline
                    </span>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "16px",
                        height: "3px",
                        background: "#e69138",
                        borderRadius: "2px",
                      }}
                    />
                    <span style={{ fontWeight: 600, color: "#334155" }}>
                      Including pipeline
                    </span>
                  </div>
                </div>
              </div>

              {/* SVG Line Chart */}
              <div style={{ width: "100%", flex: 1, minHeight: 0, position: "relative" }}>
                <svg
                  viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                  style={{ width: "100%", height: "100%", display: "block" }}
                >
                  <defs>
                    <linearGradient id="cfExclGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#9900ff" stopOpacity="0.18" />
                      <stop offset="100%" stopColor="#9900ff" stopOpacity="0.0" />
                    </linearGradient>
                    <linearGradient id="cfInclGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#e69138" stopOpacity="0.15" />
                      <stop offset="100%" stopColor="#e69138" stopOpacity="0.0" />
                    </linearGradient>
                  </defs>

                  {/* Horizontal Gridlines & Y-axis labels (Aligned left with heading, 16px font) */}
                  {yTicks.map((yVal, idx) => {
                    const yPos = getY(yVal);
                    return (
                      <g key={idx}>
                        <line
                          x1={padLeft}
                          y1={yPos}
                          x2={svgWidth - padRight}
                          y2={yPos}
                          stroke="#f1f5f9"
                          strokeWidth="1"
                        />
                        <text
                          x={0}
                          y={yPos + 5}
                          textAnchor="start"
                          fontSize="16"
                          fontWeight="600"
                          fill="#64748b"
                          style={{ fontFamily: "var(--font-pulse-sans)" }}
                        >
                          {formatShortMoney(yVal)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Zero baseline + sub-zero shading when forecast crosses zero */}
                  {minVal < 0 && (
                    <rect
                      x={padLeft}
                      y={getY(Math.min(0, maxVal))}
                      width={Math.max(0, svgWidth - padLeft - padRight)}
                      height={Math.max(0, (svgHeight - padBottom) - getY(Math.min(0, maxVal)))}
                      fill="rgba(220, 38, 38, 0.08)"
                    />
                  )}
                  {minVal <= 0 && maxVal >= 0 && (
                    <line
                      x1={padLeft}
                      y1={getY(0)}
                      x2={svgWidth - padRight}
                      y2={getY(0)}
                      stroke="#dc2626"
                      strokeOpacity="0.45"
                      strokeWidth="1.5"
                      strokeDasharray="4 4"
                    />
                  )}

                  {/* Area Gradient Glows under curves */}
                  {exclArea && <path d={exclArea} fill="url(#cfExclGrad)" />}
                  {inclArea && <path d={inclArea} fill="url(#cfInclGrad)" />}

                  {/* Hover guide line */}
                  {hoveredPoint && (
                    <line
                      x1={hoveredPoint.cx}
                      y1={padTop}
                      x2={hoveredPoint.cx}
                      y2={svgHeight - padBottom}
                      stroke="#94a3b8"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                  )}

                  {/* X-axis Month Labels (16px font, padded right to prevent cutoff) */}
                  {rollingMonths.map((m, idx) => (
                    <text
                      key={idx}
                      x={getX(idx)}
                      y={svgHeight - 12}
                      textAnchor="middle"
                      fontSize="16"
                      fontWeight="600"
                      fill="#64748b"
                      style={{ fontFamily: "var(--font-pulse-sans)" }}
                    >
                      {m}
                    </text>
                  ))}

                  {/* Trajectory Lines - Both Solid */}
                  {/* Excluding Pipeline Line (Purple Solid) */}
                  <path
                    d={exclPath}
                    fill="none"
                    stroke="#9900ff"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />

                  {/* Including Pipeline Line (Amber Solid) */}
                  <path
                    d={inclPath}
                    fill="none"
                    stroke="#e69138"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />

                  {/* Data Points & full-column hit targets for desktop hover + mobile tap */}
                  {rollingMonths.map((_, idx) => {
                    const exVal = exclClosingNums[idx];
                    const inVal = inclClosingNums[idx];
                    const cx = getX(idx);
                    const cyEx = getY(exVal);
                    const cyIn = getY(inVal);
                    const stepW = (svgWidth - padLeft - padRight) / Math.max(1, rollingMonths.length - 1);
                    const hitX = Math.max(padLeft - 8, cx - stepW / 2);
                    const hitW = Math.min(svgWidth - padRight + 8 - hitX, stepW);

                    return (
                      <g key={idx}>
                        <circle
                          cx={cx}
                          cy={cyEx}
                          r={hoveredPoint?.idx === idx ? "6" : "4.5"}
                          fill={exVal < 0 ? "#dc2626" : "#9900ff"}
                          stroke="#ffffff"
                          strokeWidth="2"
                        />
                        <circle
                          cx={cx}
                          cy={cyIn}
                          r={hoveredPoint?.idx === idx ? "6" : "4.5"}
                          fill={inVal < 0 ? "#dc2626" : "#e69138"}
                          stroke="#ffffff"
                          strokeWidth="2"
                        />
                        <rect
                          x={hitX}
                          y={padTop}
                          width={Math.max(16, hitW)}
                          height={svgHeight - padTop - padBottom}
                          fill="transparent"
                          style={{ cursor: "pointer" }}
                          onMouseEnter={() => setHoveredPoint({ idx, month: rollingMonths[idx], exVal, inVal, cx, cy: Math.min(cyEx, cyIn) })}
                          onMouseLeave={() => setHoveredPoint(null)}
                          onClick={() => setHoveredPoint((prev) => (prev?.idx === idx ? null : { idx, month: rollingMonths[idx], exVal, inVal, cx, cy: Math.min(cyEx, cyIn) }))}
                        />
                      </g>
                    );
                  })}
                </svg>

                {/* Tooltip on point hover/tap (clamped horizontally inside chart container) */}
                {hoveredPoint && (() => {
                  const pctX = (hoveredPoint.cx / svgWidth) * 100;
                  const pctY = (hoveredPoint.cy / svgHeight) * 100;
                  const clampedLeft = `${Math.max(14, Math.min(86, pctX))}%`;
                  const clampedTop = `${Math.max(18, Math.min(78, pctY))}%`;
                  return (
                  <div
                    style={{
                      position: "absolute",
                      left: clampedLeft,
                      top: clampedTop,
                      transform: pctY < 26 ? "translate(-50%, 16px)" : "translate(-50%, -115%)",
                      background: "#0f172a",
                      color: "#ffffff",
                      padding: "8px 12px",
                      borderRadius: "6px",
                      fontSize: "11px",
                      pointerEvents: "none",
                      boxShadow: "0 4px 12px rgba(0, 0, 0, 0.2)",
                      border: "1px solid rgba(255, 255, 255, 0.1)",
                      zIndex: 10,
                      whiteSpace: "nowrap",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      fontFamily: "var(--font-pulse-sans)",
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#e2e8f0", borderBottom: "1px solid rgba(255, 255, 255, 0.15)", paddingBottom: "2px" }}>
                      {hoveredPoint.month}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", color: hoveredPoint.exVal < 0 ? "#fca5a5" : "#d8b4fe" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredPoint.exVal < 0 ? "#dc2626" : "#9900ff" }} />
                      <span>Excl: <strong>{formatMoney(hoveredPoint.exVal)}</strong></span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", color: hoveredPoint.inVal < 0 ? "#fca5a5" : "#fde68a" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredPoint.inVal < 0 ? "#dc2626" : "#e69138" }} />
                      <span>Incl: <strong>{formatMoney(hoveredPoint.inVal)}</strong></span>
                    </div>
                  </div>
                  );
                })()}
              </div>
            </div>
          </div>
        )}
      </div>

      <style jsx>{`
        .cashflow-workspace-grid {
          display: grid;
          grid-template-columns: auto minmax(0, 1fr);
          column-gap: 28px;
          row-gap: 24px;
          align-items: start;
          width: 100%;
          box-sizing: border-box;
        }
        .cashflow-col-left {
          display: flex;
          flex-direction: column;
          width: fit-content;
          max-width: 100%;
          min-width: 0;
        }
        .cashflow-col-right {
          display: flex;
          flex-direction: column;
          width: 100%;
          min-width: 0;
          align-self: start;
        }
        .cashflow-chart-card {
          height: 448px;
          min-height: 448px;
          max-height: 448px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
        }

        .cashflow-scroll-hint {
          display: none;
        }
        @media (max-width: 1150px) {
          .cashflow-workspace-grid {
            display: flex;
            flex-direction: column;
            gap: 18px;
          }
          .cashflow-col-left {
            width: 100%;
          }
          .cashflow-col-right {
            height: auto !important;
          }
          .cashflow-chart-card {
            height: 360px !important;
            min-height: 320px !important;
            max-height: none !important;
          }
        }
        @media (max-width: 768px) {
          .cashflow-scroll-hint {
            display: block;
            font-size: 11.5px;
            color: #64748b;
            font-weight: 500;
            margin-bottom: -10px;
          }
          .cashflow-chart-card {
            height: 300px !important;
            min-height: 260px !important;
            padding: 12px 14px !important;
          }
        }
        @media (max-width: 640px) {
          .cashflow-action-bar h2 {
            font-size: 1.25rem !important;
          }
          .cashflow-kpi-strip {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
          .cashflow-col-first,
          :global(.cashflow-col-first) {
            width: 145px !important;
            min-width: 145px !important;
            max-width: 145px !important;
            font-size: 12px !important;
          }
        }
      `}</style>
    </div>
  );
}

const stickyColStyle = {
  padding: "11px 10px",
  textAlign: "left",
  position: "sticky",
  left: 0,
  background: "#ffffff",
  zIndex: 5,
  fontWeight: 500,
  color: "#0f172a",
  borderRight: "2px solid #cbd5e1",
  whiteSpace: "nowrap",
  width: "190px",
  minWidth: "190px",
  maxWidth: "190px",
  boxSizing: "border-box",
};

const dataCellStyle = {
  padding: "11px 6px",
  textAlign: "right",
  color: "#0047AB",
  whiteSpace: "nowrap",
  fontVariantNumeric: "tabular-nums",
  boxSizing: "border-box",
};
