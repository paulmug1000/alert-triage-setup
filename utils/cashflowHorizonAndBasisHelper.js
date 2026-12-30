/**
 * ============================================================================
 * CASHFLOW HORIZON, CONFIDENCE BASIS, RESERVE & TAX POT HELPERS
 * (`utils/cashflowHorizonAndBasisHelper.js`)
 * ============================================================================
 * Pure JS, zero server-only imports — safe for browser components, API routes,
 * and Node services.
 * ============================================================================
 */

import { parseMoney } from "./formatMoney.js";

export const CASH_HORIZON_DEFAULT = "7m";
export const CASH_BASIS_DEFAULT = "confirmed";

export const CASH_SCENARIO_OPTIONS = Object.freeze([
  {
    key: "excl_pipeline",
    label: "Excl pipeline",
    title: "Excluding pipeline",
    description: "Confirmed work, booked invoices, and overheads only — excludes pipeline opportunities.",
  },
  {
    key: "incl_pipeline",
    label: "Incl pipeline",
    title: "Including pipeline",
    description: "Confirmed work plus active pipeline opportunities (weighted by likelihood or all 75%+).",
  },
  {
    key: "incl_new_business",
    label: "Incl NB",
    title: "Including new business",
    description: "Confirmed work and active pipeline plus your New business to find targets.",
  },
]);

export const CASH_PIPELINE_BASIS_OPTIONS = Object.freeze([
  {
    key: "weighted",
    label: "Weighted",
    title: "Weighted pipeline",
    description: "Includes each pipeline opportunity scaled by its win likelihood percentage.",
  },
  {
    key: "high_prob",
    label: "All 75%+",
    title: "All 75%+ pipeline",
    description: "Includes pipeline opportunities at 75% likelihood or above at 100%, excluding lower-likelihood deals.",
  },
]);

export const CASH_CONFIDENCE_BASIS_OPTIONS = Object.freeze([
  { key: "compare", label: "Compare tables" },
  { key: "confirmed", label: "Excluding pipeline" },
  { key: "high_prob", label: "All 75%+" },
  { key: "weighted", label: "Including pipeline" },
  { key: "full_plan", label: "Including new business" },
]);

const PULSE_SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Formats an ISO `YYYY-MM-DD` date string into Pulse's canonical `d-Mmm-yy`
 * format (e.g. `"2026-12-19"` -> `"19-Dec-26"`, `"2027-01-05"` -> `"5-Jan-27"`).
 */
export function formatPulseDateDmy(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return s;
  const yr = m[1].slice(-2);
  const moIdx = parseInt(m[2], 10) - 1;
  const day = parseInt(m[3], 10);
  if (moIdx < 0 || moIdx > 11 || !Number.isFinite(day) || day < 1 || day > 31) {
    return s;
  }
  return `${day}-${PULSE_SHORT_MONTHS[moIdx]}-${yr}`;
}

/**
 * Formats an ISO `YYYY-MM` or month label (e.g. `"2026-04"`, `"Apr 26"`, `"Apr 2026"`)
 * into Pulse's canonical `Mmm-yy` format (e.g. `"Apr-26"`).
 */
export function formatPulseMonthYm(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "—";
  const iso = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(s);
  if (iso) {
    const moIdx = parseInt(iso[2], 10) - 1;
    if (moIdx >= 0 && moIdx <= 11) {
      return `${PULSE_SHORT_MONTHS[moIdx]}-${iso[1].slice(-2)}`;
    }
  }
  const txt = /^([a-zA-Z]{3})[a-zA-Z]*[\s\-\/'’]+(\d{2,4})$/.exec(s);
  if (txt) {
    const norm = txt[1].toLowerCase();
    const moIdx = PULSE_SHORT_MONTHS.findIndex((m) => m.toLowerCase() === norm);
    if (moIdx >= 0) {
      const yr = txt[2].length >= 4 ? txt[2].slice(-2) : txt[2].padStart(2, "0");
      return `${PULSE_SHORT_MONTHS[moIdx]}-${yr}`;
    }
  }
  return s;
}

/**
 * Resolves the effective basis key from the two-tier scenario selectors.
 */
export function resolveEffectiveBasisKey(scenarioKey = "excl_pipeline", pipelineSubKey = "weighted") {
  const sc = String(scenarioKey || "excl_pipeline").trim().toLowerCase();
  const sub = String(pipelineSubKey || "weighted").trim().toLowerCase();
  if (sc === "incl_pipeline") {
    return sub === "high_prob" ? "high_prob" : "weighted";
  }
  if (sc === "incl_new_business") {
    return sub === "high_prob" ? "full_plan_high_prob" : "full_plan";
  }
  return "confirmed";
}

/**
 * Parses a URL `?basis=` parameter into `{ scenarioKey, pipelineSubKey }`.
 */
export function parseBasisKeyToScenarioState(rawBasis = "") {
  const b = String(rawBasis || "").trim().toLowerCase();
  if (b === "weighted" || b === "incl_pipeline") {
    return { scenarioKey: "incl_pipeline", pipelineSubKey: "weighted" };
  }
  if (b === "high_prob") {
    return { scenarioKey: "incl_pipeline", pipelineSubKey: "high_prob" };
  }
  if (b === "full_plan_high_prob") {
    return { scenarioKey: "incl_new_business", pipelineSubKey: "high_prob" };
  }
  if (b === "full_plan" || b === "incl_new_business") {
    return { scenarioKey: "incl_new_business", pipelineSubKey: "weighted" };
  }
  return { scenarioKey: "excl_pipeline", pipelineSubKey: "weighted" };
}

/**
 * Determines whether a cashflow adjustment item belongs to a base table section
 * (`"excl"` = Excluding pipeline vs `"incl"` = Including pipeline).
 *
 * `excl_only` items are baked strictly into `excludingPipeline` (`"excl"`),
 * `incl_only` items strictly into `includingPipeline` (`"incl"`), and `nb_only`
 * items strictly into the synthetic `"New business forecast adjustments"` extra
 * row (never inside base category rows).
 */
export function doesCashAdjustmentApplyToTableSection(itemOrScope, sectionKey = "excl") {
  const rawScope =
    typeof itemOrScope === "string"
      ? itemOrScope
      : itemOrScope?.pipelineScope || itemOrScope?.pipeline_scope || "both";
  const scope = String(rawScope || "both").trim().toLowerCase();
  if (scope === "nb_only") return false;
  const isIncl = String(sectionKey || "excl").trim().toLowerCase() === "incl";
  return isIncl ? scope !== "excl_only" : scope !== "incl_only";
}

function hasActiveNbOnlyAdjustment_(adjustmentItemsByMonth) {
  if (!adjustmentItemsByMonth || typeof adjustmentItemsByMonth !== "object") return false;
  for (const ym of Object.keys(adjustmentItemsByMonth)) {
    if (ym === "__proto__" || ym === "constructor" || ym === "prototype") continue;
    const bucket = adjustmentItemsByMonth[ym];
    if (!bucket || typeof bucket !== "object") continue;
    for (const catKey of Object.keys(bucket)) {
      if (catKey === "__proto__" || catKey === "constructor" || catKey === "prototype") continue;
      const list = bucket[catKey];
      if (!Array.isArray(list)) continue;
      for (const it of list) {
        if (!it || it.supersededByRecon || it.isActive === false || it.is_active === false) continue;
        const scope = String(it.pipelineScope || it.pipeline_scope || "").trim().toLowerCase();
        if (scope === "nb_only") return true;
      }
    }
  }
  return false;
}

/**
 * Determines whether a cashflow payload uses "New business to find" (NB to find).
 * Checks explicit server `hasNBToFind`, warm cached `nbCashSeries`, and active `nb_only` adjustments.
 */
export function doesCashPayloadUseNbToFind(data) {
  if (!data || typeof data !== "object") return false;
  if (typeof data.hasNBToFind === "boolean") {
    return data.hasNBToFind || hasActiveNbOnlyAdjustment_(data.adjustmentItemsByMonth);
  }
  const nb = data.nbCashSeries;
  if (nb && typeof nb === "object") {
    if (nb.hasAnyNb === true) return true;
    const ser = nb.series;
    if (ser && typeof ser === "object") {
      const checkKeys = ["nb_net_cash_delta", "nb_cash_in", "nb_direct_costs_out", "nb_vat_delta"];
      for (const key of checkKeys) {
        const arr = ser[key];
        if (Array.isArray(arr) && arr.some((v) => Math.abs(Number(v) || 0) >= 0.005)) {
          return true;
        }
      }
    }
  }
  return hasActiveNbOnlyAdjustment_(data.adjustmentItemsByMonth);
}

/**
 * Returns the forecast scenario selector options visible for the active client.
 */
export function getAvailableCashScenarioOptions(usesNbToFind = true) {
  return usesNbToFind
    ? CASH_SCENARIO_OPTIONS
    : CASH_SCENARIO_OPTIONS.filter((opt) => opt.key !== "incl_new_business");
}

export const VALID_BANK_ACCOUNT_ROLES = new Set(["operating", "tax_reserve", "savings"]);
export const VALID_CASH_RESERVE_MODES = new Set(["none", "fixed", "months_of_overheads"]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeAcctKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function formatSimpleMoney(val, currencySymbol = "£", thousandsSeparator = ",") {
  const rounded = Math.round(Number(val) || 0);
  const abs = Math.abs(rounded);
  const formatted = abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSeparator);
  return rounded < 0 ? `-${currencySymbol}${formatted}` : `${currencySymbol}${formatted}`;
}

/**
 * Returns the available horizon switcher options for a cashflow payload.
 */
export function buildAvailableCashHorizons(data) {
  const allMonths = Array.isArray(data?.allMonths) ? data.allMonths : [];
  return [
    {
      key: "7m",
      label: "Rolling 7m",
      title: "Rolling 7 months",
      description: "Shows the 7-month rolling cashflow window side by side with the balance chart.",
    },
    ...(allMonths.length > 7
      ? [
          {
            key: "13m",
            label: "Rolling 13m",
            title: "Rolling 13 months",
            description: "Shows the 13-month rolling cashflow window with the full-width chart beneath the table.",
          },
        ]
      : []),
  ];
}

/**
 * Slices a `/api/portal/cash` payload onto the requested horizon window
 * (`7m`, `13m`, `fy1`, `fy2`, `fy3`, ...). When `horizonKey === "7m"`, returns
 * the original payload reference verbatim (`Rule 14`).
 */
export function sliceCashDataForHorizon(data, horizonKey = CASH_HORIZON_DEFAULT) {
  if (!data || typeof data !== "object") return data;
  const cleanKey = String(horizonKey || CASH_HORIZON_DEFAULT).trim().toLowerCase();
  if (!cleanKey || cleanKey === "7m") return data;

  const allMonths = Array.isArray(data.allMonths) ? data.allMonths : [];
  const allMonthKeys = Array.isArray(data.allMonthKeys) ? data.allMonthKeys : [];
  if (allMonths.length === 0) return data;

  let startIdx = 0;
  let endIdx = Math.min(allMonths.length, 7);

  if (cleanKey === "13m") {
    const firstRollingYm = String(data.rollingMonthKeys?.[0] || "").trim();
    const hit = firstRollingYm ? allMonthKeys.indexOf(firstRollingYm) : -1;
    startIdx = hit >= 0 ? hit : Math.max(0, (Number(data.currentMonthIdx) || 0) - 1);
    endIdx = Math.min(allMonths.length, startIdx + 13);
  } else {
    const m = /^fy(\d+)$/.exec(cleanKey);
    if (m) {
      const fyIdx = Math.max(0, parseInt(m[1], 10) - 1);
      startIdx = Math.min(allMonths.length, fyIdx * 12);
      endIdx = Math.min(allMonths.length, startIdx + 12);
    } else {
      return data;
    }
  }

  if (startIdx >= endIdx) return data;

  const sliceRow = (row) => {
    if (!row || typeof row !== "object") return row;
    const allVals = Array.isArray(row.allValues) ? row.allValues : row.rollingValues || [];
    const allRaw = Array.isArray(row.allRawValues) ? row.allRawValues : row.rollingRawValues || [];
    const allNotes = Array.isArray(row.allNotes) ? row.allNotes : row.rollingNotes || [];
    return {
      ...row,
      rollingValues: allVals.slice(startIdx, endIdx),
      rollingRawValues: allRaw.slice(startIdx, endIdx),
      rollingNotes: allNotes.slice(startIdx, endIdx),
    };
  };

  return {
    ...data,
    _activeHorizonKey: cleanKey,
    rollingMonths: allMonths.slice(startIdx, endIdx),
    rollingMonthKeys: allMonthKeys.slice(startIdx, endIdx),
    ...(Array.isArray(data.actualClosingValues)
      ? { actualClosingValues: data.actualClosingValues.slice(startIdx, endIdx) }
      : {}),
    excludingPipeline: (data.excludingPipeline || []).map(sliceRow),
    includingPipeline: (data.includingPipeline || []).map(sliceRow),
  };
}

/**
 * Propagates opening, net movement, and closing waterfall numbers when layering
 * additive deltas (such as high-confidence pipeline >= 75% or NBtoFind targets)
 * onto a base cashflow curve across unreconciled months.
 */
export function propagateWaterfallDeltas({
  baseOpeningNums = [],
  baseNetNums = [],
  baseClosingNums = [],
  actualClosingMask = [],
  deltasByMonth = [],
}) {
  const n = Math.max(baseClosingNums.length, baseNetNums.length, deltasByMonth.length);
  const opening = new Array(n).fill(0);
  const net = new Array(n).fill(0);
  const closing = new Array(n).fill(0);

  for (let i = 0; i < n; i++) {
    const isActual = Boolean(actualClosingMask[i]);
    const op = i === 0
      ? round2(Number(baseOpeningNums[0]) || 0)
      : round2(closing[i - 1]);
    opening[i] = op;
    if (isActual) {
      net[i] = round2(Number(baseNetNums[i]) || 0);
      closing[i] = round2(Number(baseClosingNums[i]) || 0);
    } else {
      const delta = round2(Number(deltasByMonth[i]) || 0);
      const nextNet = round2((Number(baseNetNums[i]) || 0) + delta);
      net[i] = nextNet;
      closing[i] = round2(op + nextNet);
    }
  }
  return { opening, net, closing };
}

function sumScopedMonthlyAdjustments_(adjustmentItemsByMonth, ym, predicate) {
  if (!ym || !adjustmentItemsByMonth || typeof adjustmentItemsByMonth !== "object") return 0;
  if (!Object.prototype.hasOwnProperty.call(adjustmentItemsByMonth, ym)) return 0;
  const bucket = adjustmentItemsByMonth[ym];
  if (!bucket || typeof bucket !== "object") return 0;
  let total = 0;
  for (const catKey of Object.keys(bucket)) {
    const list = bucket[catKey];
    if (!Array.isArray(list)) continue;
    for (const it of list) {
      if (!it || it.supersededByRecon || it.isActive === false || it.is_active === false) continue;
      const mode = String(it.effectMode || it.effect_mode || "delta").trim().toLowerCase();
      if (mode === "pin_total" || mode === "recon_pin") continue;
      const scope = String(it.pipelineScope || it.pipeline_scope || "both").trim().toLowerCase();
      if (!predicate(scope, it)) continue;
      const amt = Number(it.amount);
      if (Number.isFinite(amt)) total += amt;
    }
  }
  return round2(total);
}

function buildHighProbPipelineSeries({
  slicedData,
  monthKeys,
  exclOpeningNums,
  exclNetNums,
  exclClosingNums,
  actualMask,
  currencySymbol,
  thousandsSeparator,
}) {
  const n = monthKeys.length;
  const hpMap = slicedData?.treasuryMeta?.highConfidencePipelineByYm || {};
  const adjItemsByMonth = slicedData?.adjustmentItemsByMonth || null;
  const cashIn = new Array(n).fill(0);
  const dcOut = new Array(n).fill(0);
  const scopeAdjDelta = new Array(n).fill(0);
  const deltas = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const ym = monthKeys[i];
    const rec = ym && Object.prototype.hasOwnProperty.call(hpMap, ym) ? hpMap[ym] : null;
    if (rec) {
      cashIn[i] = round2(Number(rec.cashIn) || 0);
      dcOut[i] = round2(Number(rec.directCostsOut) || 0);
      const rawNetDelta = rec.netDelta !== null && rec.netDelta !== undefined && rec.netDelta !== "" && Number.isFinite(Number(rec.netDelta))
        ? Number(rec.netDelta)
        : cashIn[i] + dcOut[i];
      deltas[i] = round2(rawNetDelta);
    }
    const inclOnlySum = sumScopedMonthlyAdjustments_(adjItemsByMonth, ym, (s) => s === "incl_only");
    const exclOnlySum = sumScopedMonthlyAdjustments_(adjItemsByMonth, ym, (s) => s === "excl_only");
    const adjDiff = round2(inclOnlySum - exclOnlySum);
    if (Math.abs(adjDiff) > 0.005) {
      scopeAdjDelta[i] = adjDiff;
      deltas[i] = round2(deltas[i] + adjDiff);
    }
  }
  const prop = propagateWaterfallDeltas({
    baseOpeningNums: exclOpeningNums,
    baseNetNums: exclNetNums,
    baseClosingNums: exclClosingNums,
    actualClosingMask: actualMask,
    deltasByMonth: deltas,
  });
  const extraRows = [
    {
      label: "Pipeline cash incoming (all 75%+)",
      rawValues: cashIn,
      values: cashIn.map((v) => formatSimpleMoney(v, currencySymbol, thousandsSeparator)),
    },
    {
      label: "Pipeline direct costs (all 75%+)",
      rawValues: dcOut,
      values: dcOut.map((v) => formatSimpleMoney(v, currencySymbol, thousandsSeparator)),
    },
    {
      label: "Pipeline-scoped forecast adjustments",
      rawValues: scopeAdjDelta,
      values: scopeAdjDelta.map((v) => formatSimpleMoney(v, currencySymbol, thousandsSeparator)),
    },
  ].filter((r) => r.rawValues.some((v) => Math.abs(v) > 0.01));

  return { prop, extraRows };
}

function buildNbOverlayVectors(slicedData, monthKeys, currencySymbol, thousandsSeparator) {
  const n = monthKeys.length;
  const nb = slicedData?.nbCashSeries;
  const adjItemsByMonth = slicedData?.adjustmentItemsByMonth || null;
  const nbMonths = Array.isArray(nb?.months) ? nb.months : [];
  const idxByYm = new Map();
  for (let i = 0; i < nbMonths.length; i++) {
    if (nbMonths[i]) idxByYm.set(nbMonths[i], i);
  }
  const nbIn = new Array(n).fill(0);
  const nbDc = new Array(n).fill(0);
  const nbVat = new Array(n).fill(0);
  const nbAdj = new Array(n).fill(0);
  const deltas = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const ym = monthKeys[i];
    const srcIdx = ym && idxByYm.has(ym) ? idxByYm.get(ym) : -1;
    if (srcIdx >= 0 && nb?.series) {
      nbIn[i] = round2(Number(nb.series.nb_cash_in?.[srcIdx]) || 0);
      nbDc[i] = round2(Number(nb.series.nb_direct_costs_out?.[srcIdx]) || 0);
      nbVat[i] = round2(Number(nb.series.nb_vat_delta?.[srcIdx]) || 0);
      const rawNbNet = nb.series.nb_net_cash_delta?.[srcIdx];
      const effNbNet = rawNbNet !== null && rawNbNet !== undefined && rawNbNet !== "" && Number.isFinite(Number(rawNbNet))
        ? Number(rawNbNet)
        : nbIn[i] + nbDc[i] + nbVat[i];
      deltas[i] = round2(effNbNet);
    }
    const nbOnlyAdj = sumScopedMonthlyAdjustments_(adjItemsByMonth, ym, (s) => s === "nb_only");
    if (Math.abs(nbOnlyAdj) > 0.005) {
      nbAdj[i] = nbOnlyAdj;
      deltas[i] = round2(deltas[i] + nbOnlyAdj);
    }
  }
  const extraRows = [
    {
      label: "New business cash incoming",
      rawValues: nbIn,
      values: nbIn.map((v) => formatSimpleMoney(v, currencySymbol, thousandsSeparator)),
    },
    {
      label: "New business direct costs",
      rawValues: nbDc,
      values: nbDc.map((v) => formatSimpleMoney(v, currencySymbol, thousandsSeparator)),
    },
    {
      label: "New business VAT settlement",
      rawValues: nbVat,
      values: nbVat.map((v) => formatSimpleMoney(v, currencySymbol, thousandsSeparator)),
    },
    {
      label: "New business forecast adjustments",
      rawValues: nbAdj,
      values: nbAdj.map((v) => formatSimpleMoney(v, currencySymbol, thousandsSeparator)),
    },
  ].filter((r) => r.rawValues.some((v) => Math.abs(v) > 0.01));

  return { deltas, extraRows };
}

/**
 * Projects an additive synthetic basis series for `high_prob` (>= 75% pipeline),
 * `full_plan` (Weighted + NB), or `full_plan_high_prob` (All 75%+ + NB).
 */
export function computeCashBasisSeries({
  slicedData,
  basisKey = CASH_BASIS_DEFAULT,
  pipelineBasisKey = "weighted",
  exclOpeningNums = [],
  exclNetNums = [],
  exclClosingNums = [],
  inclOpeningNums = [],
  inclNetNums = [],
  inclClosingNums = [],
  hasActualClosingForLatest = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
}) {
  const cleanBasis = String(basisKey || CASH_BASIS_DEFAULT).trim().toLowerCase();
  const cleanPipeBasis = String(pipelineBasisKey || "weighted").trim().toLowerCase();
  const monthKeys = Array.isArray(slicedData?.rollingMonthKeys) ? slicedData.rollingMonthKeys : [];
  const n = monthKeys.length;
  const actualClosingByRow =
    slicedData?.actualClosingByMonth ||
    (Array.isArray(slicedData?.actualClosingValues) ? slicedData.actualClosingValues : null);
  const isSlicedFutureHorizon = Boolean(
    slicedData?._activeHorizonKey && /^fy([2-9]|\d{2,})$/i.test(String(slicedData._activeHorizonKey))
  );
  const actualMask = Array.from({ length: n }, (_, i) => {
    const ym = monthKeys[i];
    const mapEntry = !Array.isArray(actualClosingByRow) && actualClosingByRow && ym ? actualClosingByRow[ym] : undefined;
    if (mapEntry && typeof mapEntry === "object" && Object.prototype.hasOwnProperty.call(mapEntry, "hasActualValue")) {
      return Boolean(mapEntry.hasActualValue);
    }
    const raw = Array.isArray(actualClosingByRow) ? actualClosingByRow[i] : mapEntry;
    if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
      if (typeof raw === "number") return Number.isFinite(raw) && Math.abs(raw) > 0.01;
      const str = String(raw).trim();
      const parsed = Math.abs(parseMoney(str, thousandsSeparator));
      return Number.isFinite(parsed) && parsed > 0.01;
    }
    if (i === 0 && hasActualClosingForLatest && !isSlicedFutureHorizon) return true;
    return false;
  });

  if (cleanBasis === "confirmed") {
    return {
      basisKey: "confirmed",
      label: "Excluding pipeline",
      openingNums: exclOpeningNums,
      netNums: exclNetNums,
      closingNums: exclClosingNums,
      extraRows: [],
      showExcl: true,
      showIncl: false,
      isSynthetic: false,
    };
  }
  if (cleanBasis === "weighted") {
    return {
      basisKey: "weighted",
      label: "Including pipeline",
      openingNums: inclOpeningNums,
      netNums: inclNetNums,
      closingNums: inclClosingNums,
      extraRows: [],
      showExcl: false,
      showIncl: true,
      isSynthetic: false,
    };
  }
  if (cleanBasis === "high_prob") {
    const { prop, extraRows } = buildHighProbPipelineSeries({
      slicedData,
      monthKeys,
      exclOpeningNums,
      exclNetNums,
      exclClosingNums,
      actualMask,
      currencySymbol,
      thousandsSeparator,
    });
    return {
      basisKey: "high_prob",
      label: "All 75%+",
      openingNums: prop.opening,
      netNums: prop.net,
      closingNums: prop.closing,
      extraRows,
      showExcl: true,
      showIncl: false,
      isSynthetic: true,
    };
  }
  if (cleanBasis === "full_plan_high_prob" || (cleanBasis === "full_plan" && cleanPipeBasis === "high_prob")) {
    const hp = buildHighProbPipelineSeries({
      slicedData,
      monthKeys,
      exclOpeningNums,
      exclNetNums,
      exclClosingNums,
      actualMask,
      currencySymbol,
      thousandsSeparator,
    });
    const nb = buildNbOverlayVectors(slicedData, monthKeys, currencySymbol, thousandsSeparator);
    const prop = propagateWaterfallDeltas({
      baseOpeningNums: hp.prop.opening,
      baseNetNums: hp.prop.net,
      baseClosingNums: hp.prop.closing,
      actualClosingMask: actualMask,
      deltasByMonth: nb.deltas,
    });
    return {
      basisKey: cleanBasis,
      label: "Including new business (all 75%+)",
      openingNums: prop.opening,
      netNums: prop.net,
      closingNums: prop.closing,
      extraRows: [...hp.extraRows, ...nb.extraRows],
      showExcl: true,
      showIncl: false,
      isSynthetic: true,
    };
  }
  if (cleanBasis === "full_plan") {
    const nb = buildNbOverlayVectors(slicedData, monthKeys, currencySymbol, thousandsSeparator);
    const prop = propagateWaterfallDeltas({
      baseOpeningNums: inclOpeningNums,
      baseNetNums: inclNetNums,
      baseClosingNums: inclClosingNums,
      actualClosingMask: actualMask,
      deltasByMonth: nb.deltas,
    });
    return {
      basisKey: "full_plan",
      label: "Including new business",
      openingNums: prop.opening,
      netNums: prop.net,
      closingNums: prop.closing,
      extraRows: nb.extraRows,
      showExcl: false,
      showIncl: true,
      isSynthetic: true,
    };
  }

  return {
    basisKey: "compare",
    label: "Compare tables",
    openingNums: exclOpeningNums,
    netNums: exclNetNums,
    closingNums: exclClosingNums,
    extraRows: [],
    showExcl: true,
    showIncl: true,
    isSynthetic: false,
  };
}

/**
 * Normalizes `tenant_key_info.key_info_extra.cashReserveConfig`.
 */
export function normalizeCashReserveConfig(raw) {
  if (!raw || typeof raw !== "object") {
    return { mode: "none", value: 0 };
  }
  const rawMode = String(raw.mode || "none").trim().toLowerCase();
  const mode = VALID_CASH_RESERVE_MODES.has(rawMode) ? rawMode : "none";
  const num = Number(raw.value);
  const value = Number.isFinite(num) && num >= 0 ? round2(num) : 0;
  if (mode === "none" || value <= 0) {
    return { mode: "none", value: 0 };
  }
  return { mode, value };
}

/**
 * Computes the effective cash reserve threshold amount (in currency units),
 * or `null` when no reserve threshold is active.
 */
export function resolveEffectiveCashReserveAmount({
  reserveConfig,
  overheadMonthlyOutflows = [],
}) {
  const norm = normalizeCashReserveConfig(reserveConfig);
  if (norm.mode === "none" || norm.value <= 0) return null;
  if (norm.mode === "fixed") return round2(norm.value);
  if (norm.mode === "months_of_overheads") {
    const valid = (overheadMonthlyOutflows || [])
      .map((v) => Math.abs(Number(v) || 0))
      .filter((v) => v > 0);
    if (valid.length === 0) return null;
    const avgMonthly = valid.reduce((a, b) => a + b, 0) / valid.length;
    return round2(avgMonthly * norm.value);
  }
  return null;
}

/**
 * Formats a concise human-readable explanation of the active cash reserve rule
 * for chart hover tooltips (e.g. `"3 × monthly outgoings (£20,000/mo avg)"`).
 */
export function formatCashReserveBasisText(
  reserveConfig,
  { reserveThreshold = null, currencySymbol = "£", thousandsSeparator = "," } = {}
) {
  const norm = normalizeCashReserveConfig(reserveConfig);
  if (norm.mode === "none" || norm.value <= 0) return "";
  if (norm.mode === "months_of_overheads") {
    const multStr = Number.isInteger(norm.value) ? String(norm.value) : String(round2(norm.value));
    const avgMonthly =
      reserveThreshold && Number.isFinite(Number(reserveThreshold)) && norm.value > 0
        ? Math.round(Number(reserveThreshold) / norm.value)
        : null;
    return avgMonthly && avgMonthly > 0
      ? `${multStr} × monthly outgoings (${formatSimpleMoney(avgMonthly, currencySymbol, thousandsSeparator)}/mo avg)`
      : `${multStr} × monthly outgoings`;
  }
  return `Fixed cash buffer (${formatSimpleMoney(norm.value, currencySymbol, thousandsSeparator)})`;
}

/**
 * Classifies bank account balances into Operating cash, Tax reserve, and Savings.
 */
export function summarizeBankAccountsByRole(accounts = [], configuredBankAccounts = []) {
  const roleById = new Map();
  const roleByName = new Map();
  for (const cfg of configuredBankAccounts || []) {
    if (!cfg || typeof cfg !== "object") continue;
    const rawRole = String(cfg.accountRole || "operating").trim().toLowerCase();
    const role = VALID_BANK_ACCOUNT_ROLES.has(rawRole) ? rawRole : "operating";
    const idKey = String(cfg.accountId || cfg.id || "").trim().toLowerCase();
    const nameKey = normalizeAcctKey(cfg.name || cfg.accountName);
    if (idKey) roleById.set(idKey, role);
    if (nameKey) roleByName.set(nameKey, role);
  }

  let operatingCash = 0;
  let taxReserveCash = 0;
  let savingsCash = 0;
  let hasRoleSplit = false;

  for (const acct of accounts || []) {
    if (!acct || typeof acct !== "object") continue;
    const amt = Number(acct.amount);
    if (!Number.isFinite(amt)) continue;
    const rawRole = String(acct.accountRole || "").trim().toLowerCase();
    let role = VALID_BANK_ACCOUNT_ROLES.has(rawRole) ? rawRole : "";
    if (!role) {
      const idKey = String(acct.accountId || acct.id || "").trim().toLowerCase();
      const nameKey = normalizeAcctKey(acct.name || acct.accountName);
      role = (idKey && roleById.get(idKey)) || (nameKey && roleByName.get(nameKey)) || "operating";
    }
    if (role === "tax_reserve") {
      taxReserveCash += amt;
      hasRoleSplit = true;
    } else if (role === "savings") {
      savingsCash += amt;
      hasRoleSplit = true;
    } else {
      operatingCash += amt;
    }
  }

  operatingCash = round2(operatingCash);
  taxReserveCash = round2(taxReserveCash);
  savingsCash = round2(savingsCash);
  const operatingAndSavingsCash = round2(operatingCash + savingsCash);
  return {
    totalCash: round2(operatingAndSavingsCash + taxReserveCash),
    operatingAndSavingsCash,
    operatingCash,
    taxReserveCash,
    savingsCash,
    hasRoleSplit,
  };
}

/**
 * Splits a month's bank balance breakdown into Operating (+ general savings)
 * vs Tax reserve accounts, enforcing that Operating Cashflow strictly excludes
 * `tax_reserve` accounts when `isTransfersMode` is true.
 */
export function resolveOperatingCashAccounts(
  accounts = [],
  { isTransfersMode = false, configuredBankAccounts = [] } = {}
) {
  const roleById = new Map();
  const roleByName = new Map();
  for (const cfg of configuredBankAccounts || []) {
    if (!cfg || typeof cfg !== "object") continue;
    const rawRole = String(cfg.accountRole || "operating").trim().toLowerCase();
    const role = VALID_BANK_ACCOUNT_ROLES.has(rawRole) ? rawRole : "operating";
    const idKey = String(cfg.accountId || cfg.id || "").trim().toLowerCase();
    const nameKey = normalizeAcctKey(cfg.name || cfg.accountName);
    if (idKey) roleById.set(idKey, role);
    if (nameKey) roleByName.set(nameKey, role);
  }

  const allAccounts = [];
  const operatingAccounts = [];
  let operatingTotal = 0;
  let taxReserveTotal = 0;

  for (const acct of accounts || []) {
    if (!acct || typeof acct !== "object") continue;
    const amt = Number(acct.amount);
    if (!Number.isFinite(amt)) continue;
    const rawRole = String(acct.accountRole || "").trim().toLowerCase();
    let role = VALID_BANK_ACCOUNT_ROLES.has(rawRole) ? rawRole : "";
    if (!role) {
      const idKey = String(acct.accountId || acct.id || "").trim().toLowerCase();
      const nameKey = normalizeAcctKey(acct.name || acct.accountName);
      role = (idKey && roleById.get(idKey)) || (nameKey && roleByName.get(nameKey)) || "operating";
    }
    const enriched = { ...acct, accountRole: role };
    allAccounts.push(enriched);
    if (role === "tax_reserve") {
      taxReserveTotal += amt;
      if (!isTransfersMode) {
        operatingAccounts.push(enriched);
        operatingTotal += amt;
      }
    } else {
      operatingAccounts.push(enriched);
      operatingTotal += amt;
    }
  }

  operatingTotal = round2(operatingTotal);
  taxReserveTotal = round2(taxReserveTotal);
  return {
    allAccounts,
    operatingAccounts,
    operatingTotal,
    taxReserveTotal,
    fullTotal: round2(operatingTotal + (isTransfersMode ? taxReserveTotal : 0)),
  };
}

const ADJUSTMENT_TARGET_LABELS = Object.freeze({
  cash_incoming_adjustment: "Cash incoming",
  salaries_adjustment: "Salaries",
  dividends_adjustment: "Dividends",
  contractors_adjustment: "Contractors",
  direct_costs_adjustment: "Direct costs",
  other_expenses_adjustment: "Other expenses",
  corporation_tax_adjustment: "Corporation tax",
  vat_adjustment: "VAT",
  non_operating_income_adjustment: "Non-operating income",
  non_operating_expenses_adjustment: "Non-operating expenses",
  other_cash_movements: "Other cash movements",
  other_adjustments: "Other adjustments",
});

function normalizeAdjustmentText(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/\bvat\b/gi, "VAT");
  s = s.replace(/\bhmrc\b/gi, "HMRC");
  s = s.replace(/\bpaye\b/gi, "PAYE");
  s = s.replace(/\bnic\b/gi, "NIC");
  s = s.replace(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{2})\b/gi,
    (_, mo, yr) => `${mo.charAt(0).toUpperCase()}${mo.slice(1).toLowerCase()}-${yr}`
  );
  return s;
}

/**
 * Normalizes a composable cash adjustment item into clean display metadata
 * (`displayTitle`, `fullDescription`, `sourceBadge`) suitable for both
 * expanded Cashflow rows and interactive deep-dive popovers.
 */
export function formatCashAdjustmentDisplayMeta(item) {
  const it = item && typeof item === "object" ? item : {};
  const mode = String(it.effectMode || it.effect_mode || "delta").trim().toLowerCase();
  const sourceKind = String(it.sourceKind || it.source_kind || "manual").trim().toLowerCase();
  const targetRowKey = String(it.targetRowKey || it.target_row_key || "").trim();
  const catLabel =
    (Object.prototype.hasOwnProperty.call(ADJUSTMENT_TARGET_LABELS, targetRowKey)
      ? ADJUSTMENT_TARGET_LABELS[targetRowKey]
      : "") || "Cashflow";

  const rawTitle = String(it.title || "").trim();
  const rawNote = String(it.clientNote ?? it.client_note ?? "").trim();
  const normTitle = normalizeAdjustmentText(rawTitle);
  const normNote = normalizeAdjustmentText(rawNote);
  const isPin = mode === "pin_total" || mode === "recon_pin";
  const isTruncated = /\.{3}$|…$/.test(normTitle);

  let sourceBadge = "Forecast adjustment";
  if (sourceKind === "tax_bill") sourceBadge = "Confirmed tax bill";
  else if (isPin) sourceBadge = "Month-end bank reconciliation";
  else if (sourceKind === "recon_carryover" || /^(?:carry-over|offset\b)/i.test(rawTitle)) {
    sourceBadge = "Carry-over adjustment";
  } else if (sourceKind === "commission_auto") sourceBadge = "Commission timing";
  else if (sourceKind === "timing_shift") sourceBadge = "Timing shift";
  else if (sourceKind === "recurring") sourceBadge = "Recurring adjustment";

  let displayTitle = normTitle || (isPin ? `Month-end bank recon: ${catLabel}` : "Forecast adjustment");
  if (isPin && sourceKind !== "tax_bill" && (isTruncated || /^reconciled\s+/i.test(rawTitle))) {
    displayTitle = `Month-end bank recon: ${catLabel}`;
  } else if (isTruncated && normNote && normNote.length <= 72 && !/\.{3}$|…$/.test(normNote)) {
    displayTitle = normNote;
  } else if (/^carry-over\s+/i.test(rawTitle) && rawTitle.length > 52) {
    displayTitle = `Carry-over: ${catLabel}`;
  } else if (/^offset\b/i.test(rawTitle) && rawTitle.length > 52) {
    displayTitle = `Offset: ${catLabel}`;
  }

  const fullDescription =
    normNote && !/\.{3}$|…$/.test(normNote)
      ? normNote
      : normTitle && normTitle !== displayTitle
        ? normTitle
        : normNote || "";

  const expectedDateYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(it.expectedDateYmd || ""))
    ? String(it.expectedDateYmd)
    : "";
  const sourceBadgeWithDate = expectedDateYmd
    ? `${sourceBadge} · ${formatPulseDateDmy(expectedDateYmd)}`
    : sourceBadge;

  return {
    displayTitle,
    fullDescription,
    sourceBadge: sourceBadgeWithDate,
  };
}

/**
 * Pure Option A splitter for combined Tax transfers (Corporation tax & VAT) in
 * Cashflow Reconciliation when clients send one combined bank transfer.
 */
export function computeSplitTaxTransferAllocation({
  transferActual = 0,
  corpCurrentTotal = 0,
  vatCurrentTotal = 0,
  mode = "corp_first",
  customCorpActual = null,
  customVatActual = null,
} = {}) {
  const actual = round2(Number(transferActual) || 0);
  const corpModelled = round2(Number(corpCurrentTotal) || 0);
  const vatModelled = round2(Number(vatCurrentTotal) || 0);
  const combinedModelled = round2(corpModelled + vatModelled);
  const cleanMode = String(mode || "corp_first").trim().toLowerCase();

  let corpActual = 0;
  let vatActual = 0;

  if (cleanMode === "missed") {
    corpActual = 0;
    vatActual = 0;
  } else if (cleanMode === "proportional") {
    if (Math.abs(combinedModelled) >= 0.01) {
      corpActual = round2(actual * (corpModelled / combinedModelled));
      vatActual = round2(actual - corpActual);
    } else {
      corpActual = round2(actual / 2);
      vatActual = round2(actual - corpActual);
    }
  } else if (cleanMode === "custom") {
    const hasCorp = customCorpActual !== null && customCorpActual !== undefined && customCorpActual !== "" && Number.isFinite(Number(customCorpActual));
    const hasVat = customVatActual !== null && customVatActual !== undefined && customVatActual !== "" && Number.isFinite(Number(customVatActual));
    if (hasCorp && hasVat) {
      corpActual = round2(Number(customCorpActual));
      vatActual = round2(Number(customVatActual));
    } else if (hasCorp) {
      corpActual = round2(Number(customCorpActual));
      vatActual = round2(actual - corpActual);
    } else if (hasVat) {
      vatActual = round2(Number(customVatActual));
      corpActual = round2(actual - vatActual);
    } else {
      corpActual = 0;
      vatActual = round2(actual);
    }
  } else {
    // Default: "corp_first" — match Corporation tax forecast first, remainder to VAT
    if (Math.abs(actual) < 0.005) {
      corpActual = 0;
      vatActual = 0;
    } else if (Math.sign(actual) === Math.sign(corpModelled) && Math.abs(corpModelled) >= 0.005) {
      corpActual = Math.abs(actual) >= Math.abs(corpModelled) ? corpModelled : actual;
      vatActual = round2(actual - corpActual);
    } else {
      corpActual = corpModelled;
      vatActual = round2(actual - corpActual);
    }
  }

  const corpVarianceDelta = round2(corpActual - corpModelled);
  const vatVarianceDelta = round2(vatActual - vatModelled);
  const corpSuggestedCarryOver = round2(-corpVarianceDelta);
  const vatSuggestedCarryOver = round2(-vatVarianceDelta);

  return {
    mode: cleanMode,
    transferActual: actual,
    corpModelled,
    vatModelled,
    combinedModelled,
    corpActual,
    vatActual,
    allocatedTotal: round2(corpActual + vatActual),
    unallocatedDiff: round2(actual - (corpActual + vatActual)),
    corpVarianceDelta,
    vatVarianceDelta,
    corpSuggestedCarryOver,
    vatSuggestedCarryOver,
  };
}

/**
 * Computes per-transaction running balances and sub-zero / reserve / week-low
 * indicators for a single week inside the 13-week cashflow breakdown view.
 */
export function buildWeeklyRunningBalanceRows(week, { reserveThreshold = null } = {}) {
  const openingBalance = round2(Number(week?.openingBalance) || 0);
  const items = Array.isArray(week?.items) ? week.items : [];
  const reserveVal = Number(reserveThreshold);
  const hasReserve = Number.isFinite(reserveVal) && reserveVal > 0;
  const openingIsBelowZero = openingBalance < -0.005;
  const openingIsBelowReserve = !openingIsBelowZero && hasReserve && openingBalance < reserveVal - 0.005;

  let running = openingBalance;
  const rows = items.map((it, idx) => {
    const prevBalance = running;
    const amt = round2(Number(it?.amount) || 0);
    running = round2(running + amt);
    const isBelowZero = running < -0.005;
    const pushedBelowZero = prevBalance >= -0.005 && running < -0.005;
    const isBelowReserve = !isBelowZero && hasReserve && running < reserveVal - 0.005;
    const isDayLast = idx === items.length - 1 || items[idx + 1]?.dateYmd !== it?.dateYmd;
    return {
      ...it,
      amount: amt,
      prevBalance,
      runningBalance: running,
      isBelowZero,
      pushedBelowZero,
      isBelowReserve,
      isDayLast,
      isWeekLow: false,
    };
  });

  const rawClosing = week?.closingBalance;
  const closingBalance =
    rawClosing !== null && rawClosing !== undefined && rawClosing !== "" && Number.isFinite(Number(rawClosing))
      ? round2(Number(rawClosing))
      : running;

  if (rows.length > 0) {
    const rawLow = week?.lowestDailyBalance;
    const metaLow =
      rawLow !== null && rawLow !== undefined && rawLow !== "" && Number.isFinite(Number(rawLow))
        ? Number(rawLow)
        : NaN;
    const hasMetaLow = Number.isFinite(metaLow) && metaLow < openingBalance - 0.005;
    let targetRow = null;

    if (hasMetaLow && week?.lowestDailyDate) {
      targetRow = rows.find(
        (r) =>
          r.isDayLast &&
          r.dateYmd === week.lowestDailyDate &&
          Math.abs(r.runningBalance - metaLow) <= 0.02
      ) || null;
    }

    if (!targetRow) {
      let minEod = openingBalance - 0.005;
      for (const r of rows) {
        if (!r.isDayLast) continue;
        if (r.runningBalance < minEod) {
          minEod = r.runningBalance;
          targetRow = r;
        }
      }
    }

    if (
      targetRow &&
      (targetRow.isBelowZero ||
        targetRow.isBelowReserve ||
        targetRow.runningBalance < closingBalance - 0.5)
    ) {
      targetRow.isWeekLow = true;
    }
  }

  return {
    openingBalance,
    closingBalance,
    openingIsBelowZero,
    openingIsBelowReserve,
    rows,
  };
}
