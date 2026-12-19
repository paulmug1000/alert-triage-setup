/**
 * ============================================================================
 * CASHFLOW HORIZON, CONFIDENCE BASIS, RESERVE & TAX POT HELPERS
 * (`utils/cashflowHorizonAndBasisHelper.js`)
 * ============================================================================
 * Pure JS, zero server-only imports — safe for browser components, API routes,
 * and Node services.
 * ============================================================================
 */

export const CASH_HORIZON_DEFAULT = "7m";
export const CASH_BASIS_DEFAULT = "confirmed";

export const CASH_SCENARIO_OPTIONS = Object.freeze([
  { key: "excl_pipeline", label: "Excluding pipeline" },
  { key: "incl_pipeline", label: "Including pipeline" },
  { key: "incl_new_business", label: "Including new business" },
]);

export const CASH_PIPELINE_BASIS_OPTIONS = Object.freeze([
  { key: "weighted", label: "Weighted" },
  { key: "high_prob", label: "All 75%+" },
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
  if (sc === "incl_pipeline") {
    return String(pipelineSubKey || "weighted").trim().toLowerCase() === "high_prob"
      ? "high_prob"
      : "weighted";
  }
  if (sc === "incl_new_business") {
    return "full_plan";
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
  if (b === "full_plan" || b === "incl_new_business") {
    return { scenarioKey: "incl_new_business", pipelineSubKey: "weighted" };
  }
  return { scenarioKey: "excl_pipeline", pipelineSubKey: "weighted" };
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
  const options = [
    { key: "7m", label: "Rolling 7m" },
    ...(allMonths.length > 7 ? [{ key: "13m", label: "Rolling 13m" }] : []),
  ];
  const fyCount = Math.min(5, Math.ceil(allMonths.length / 12));
  for (let fy = 0; fy < fyCount; fy++) {
    const startLbl = formatPulseMonthYm(data?.allMonthKeys?.[fy * 12] || allMonths[fy * 12] || "");
    const endIdx = Math.min(allMonths.length - 1, fy * 12 + 11);
    const endLbl = formatPulseMonthYm(data?.allMonthKeys?.[endIdx] || allMonths[endIdx] || "");
    options.push({
      key: `fy${fy + 1}`,
      label: `FY${fy + 1}`,
      title: startLbl && startLbl !== "—" && endLbl && endLbl !== "—" ? `${startLbl} – ${endLbl}` : `FY${fy + 1}`,
    });
  }
  return options;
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

/**
 * Projects an additive synthetic basis series for `high_prob` (>= 75% pipeline)
 * or `full_plan` (including non-double-counted `nbCashSeries` deltas).
 */
export function computeCashBasisSeries({
  slicedData,
  basisKey = CASH_BASIS_DEFAULT,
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
  const monthKeys = Array.isArray(slicedData?.rollingMonthKeys) ? slicedData.rollingMonthKeys : [];
  const n = monthKeys.length;
  const actualMask = Array.from({ length: n }, (_, i) => i === 0 && hasActualClosingForLatest);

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
    const hpMap = slicedData?.treasuryMeta?.highConfidencePipelineByYm || {};
    const cashIn = new Array(n).fill(0);
    const dcOut = new Array(n).fill(0);
    const deltas = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      const ym = monthKeys[i];
      const rec = ym && Object.prototype.hasOwnProperty.call(hpMap, ym) ? hpMap[ym] : null;
      if (rec) {
        cashIn[i] = round2(Number(rec.cashIn) || 0);
        dcOut[i] = round2(Number(rec.directCostsOut) || 0);
        deltas[i] = round2(Number(rec.netDelta) || cashIn[i] + dcOut[i]);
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
    ].filter((r) => r.rawValues.some((v) => Math.abs(v) > 0.01));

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
  if (cleanBasis === "full_plan") {
    const nb = slicedData?.nbCashSeries;
    const nbMonths = Array.isArray(nb?.months) ? nb.months : [];
    const idxByYm = new Map();
    for (let i = 0; i < nbMonths.length; i++) {
      if (nbMonths[i]) idxByYm.set(nbMonths[i], i);
    }
    const nbIn = new Array(n).fill(0);
    const nbDc = new Array(n).fill(0);
    const nbVat = new Array(n).fill(0);
    const deltas = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      const ym = monthKeys[i];
      const srcIdx = ym && idxByYm.has(ym) ? idxByYm.get(ym) : -1;
      if (srcIdx >= 0 && nb?.series) {
        nbIn[i] = round2(Number(nb.series.nb_cash_in?.[srcIdx]) || 0);
        nbDc[i] = round2(Number(nb.series.nb_direct_costs_out?.[srcIdx]) || 0);
        nbVat[i] = round2(Number(nb.series.nb_vat_delta?.[srcIdx]) || 0);
        deltas[i] = round2(Number(nb.series.nb_net_cash_delta?.[srcIdx]) || nbIn[i] + nbDc[i] + nbVat[i]);
      }
    }
    const prop = propagateWaterfallDeltas({
      baseOpeningNums: inclOpeningNums,
      baseNetNums: inclNetNums,
      baseClosingNums: inclClosingNums,
      actualClosingMask: actualMask,
      deltasByMonth: deltas,
    });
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
    ].filter((r) => r.rawValues.some((v) => Math.abs(v) > 0.01));

    return {
      basisKey: "full_plan",
      label: "Including new business",
      openingNums: prop.opening,
      netNums: prop.net,
      closingNums: prop.closing,
      extraRows,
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
  return {
    totalCash: round2(operatingCash + taxReserveCash + savingsCash),
    operatingCash,
    taxReserveCash,
    savingsCash,
    hasRoleSplit,
  };
}
