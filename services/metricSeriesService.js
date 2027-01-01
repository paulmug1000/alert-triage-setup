/**
 * ============================================================================
 * PULSE PHASE 11 STAGE 5: CONTINUOUS METRIC TIME-SERIES SERVICE
 * ============================================================================
 * Replaces fake N-FY 2D Excel-serial grid reconstruction (`portalHorizonAdapter.js`)
 * with native typed continuous time-series reads from:
 *   - `pulse_metric_series`
 *   - `pulse_calc_dag_states`
 *   - Seamless in-memory `computeClientRollingHorizonModel` fallback pre-`0042`
 *     or before a client's first Stage 5 calculation write.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15, 17).
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { checkStage5SchemaStatus } from "./stage5SchemaStatus.js";
import { checkStage7SchemaStatus } from "./stage7SchemaStatus.js";
import { normalizeOutgoingPeriodTransactionEntry } from "./stage3SchemaStatus.js";
import { getCashLineSemanticMeta } from "../utils/cashRowKeys.js";
import { getBudgetLineSemanticMeta } from "../utils/budgetRowKeys.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";
import {
  computeFyCalendar,
  computeDualFyCalendars,
  loadTenantKeyInfo,
} from "./tenantKeyInfoService.js";
import {
  computeClientRollingHorizonModel,
  computeClientCalendarBucket,
  fetchPaginatedMetricSeriesByScopes,
  unpackDomainVectorsFromStorage_,
  isClientMetricSeriesDirty,
  getClientDirtyAgeMs,
  hasInFlightPersistRecalc,
  recalculateClientPureRelational,
} from "./calcEngine/pureRelationalCalcEngine.js";
import { toNumOrZero, computeBudgetModel } from "./calcEngine/outgoingsCalc.js";
import {
  buildPublicBudgetLocksByFy,
  isBudgetPerFyEnabled,
} from "../utils/budgetCalcHelper.js";
import { extractOutgoingFyVisibility } from "../utils/outgoingFyVisibilityHelpers.js";
import { extractOutgoingCashSchedule } from "../utils/outgoingsCashScheduleHelpers.js";
import { sanitizeClientPortalCashCellNote } from "./cashAdjustmentsCompiler.js";
import { computeNbToFindCashflowSeries, NB_CASH_METRIC_KEYS } from "./calcEngine/nbCashSeriesCalc.js";
import { CANONICAL_STATEMENT_SKELETONS } from "./calcEngine/canonicalStatementSkeletonsData.js";
import {
  formatMoney,
  formatCurrencyString,
  parseMoney,
  isNBToFindLabel,
  hasNBToFindInBudget,
} from "./deepDiveHelper.js";
import {
  buildMonthBelowOperatingProfitSnapshot,
  buildUnifiedCorpTaxByFyFromSeries,
  computeMultiYearBelowOperatingProfit,
  normalizeBudgetNonOperatingByFy,
  normalizeCorpTaxConfig,
} from "../utils/corpTaxCalcHelper.js";
import {
  normalizeTargetsConfig,
  resolveFyUseBudgetMode,
  parseFiniteTargetNumber,
} from "../utils/clientTargetsHelper.js";
import { doesCashPayloadUseNbToFind } from "../utils/cashflowHorizonAndBasisHelper.js";
import { resolveHasNBToFindMenu } from "../utils/nbToFindFillHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/metricSeriesService.js is server-only and must not run in browser code."
  );
}

const SERIES_CACHE_TTL_MS = 5000;
const _cacheKeysByClient = new Map();
const _seriesCache = createBoundedMap(120, {
  isExpired: (e) => !e || e.expiry <= Date.now(),
  onEvict: (evictedKey) => {
    for (const [cid, set] of _cacheKeysByClient) {
      if (set.has(evictedKey)) {
        set.delete(evictedKey);
        if (set.size === 0) _cacheKeysByClient.delete(cid);
      }
    }
  },
});
const _inFlightSeries = new Map();

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DASHBOARD_PERCENT_R0 = new Set([19, 27, 31, 33]);
const BUDGET_PERCENT_R0 = new Set([36, 44, 48]);

const DAG_STATE_SELECT_COLS =
  "id, client_id, client_name, scenario_id, fy_start_date, fy_count, reconciled_through_ym, pipeline_date_bucket, horizon_fy_idx, statement_inputs, domain_vectors, computed_at";
const DAG_STATE_SELECT_COLS_S7 =
  `${DAG_STATE_SELECT_COLS}, inputs_dirty_seq, calc_clean_seq, dirty_marked_at`;

const CANONICAL_DASHBOARD_LABELS = Object.freeze(buildLabelMap_(CANONICAL_STATEMENT_SKELETONS?.statements?.dashboard));
const CANONICAL_YEAR0_LABELS = Object.freeze(buildLabelMap_(CANONICAL_STATEMENT_SKELETONS?.year0));

const CANONICAL_BUDGET_LABELS = Object.freeze({
  3: "Revenue",
  5: "Confirmed revenue",
  6: "Pipeline revenue",
  7: "New business to find",
  8: "Other revenue",
  9: "Other revenue",
  11: "Total revenue",
  13: "Direct costs",
  15: "Gross revenue after direct costs",
  21: "Confirmed income",
  22: "Pipeline income",
  23: "New business to find",
  24: "Other income",
  25: "Other income",
  27: "Total income",
  29: "Staff costs - delivery",
  30: "Direct costs",
  31: "Other expenses - delivery",
  32: "Other costs of sale",
  33: "Making up CoS",
  35: "Total costs of sale",
  36: "Gross profit",
  37: "Gross profit margin",
  39: "Overheads",
  40: "Staff costs - non-delivery",
  41: "Other expenses - non-delivery",
  42: "Other overheads",
  44: "Total overheads",
  45: "Overheads as % of revenue",
  47: "Operating profit",
  49: "Operating profit %",
});

const CASH_FALLBACK_LABELS = Object.freeze({
  4: "Opening bank balance",
  6: "Confirmed cash incoming",
  7: "Cash incoming adjustment",
  8: "Salaries outgoing",
  9: "Salaries adjustment",
  10: "Dividends as salary",
  11: "Dividends as salary adjustment",
  12: "Contractors outgoing",
  13: "Contractors adjustment",
  14: "Direct costs outgoing",
  15: "Direct costs adjustment",
  16: "Other expenses outgoing",
  17: "Other expenses adjustment",
  19: "Corporation tax",
  20: "Corporation tax adjustment",
  21: "VAT",
  22: "VAT adjustment",
  23: "VAT",
  24: "Non-operating income",
  25: "Non-operating income adjustment",
  26: "Non-operating expenses",
  27: "Non-operating expenses adjustment",
  29: "Other cash movements",
  30: "Other adjustments",
  32: "Net cash movement",
  34: "Closing bank balance",
  36: "Actual closing balance",
  37: "Difference",
  45: "Opening bank balance",
  47: "Confirmed cash incoming",
  48: "Pipeline cash incoming",
  49: "Cash incoming adjustment",
  50: "Salaries outgoing",
  51: "Salaries adjustment",
  52: "Dividends as salary",
  53: "Dividends as salary adjustment",
  54: "Contractors outgoing",
  55: "Contractors adjustment",
  56: "Direct costs outgoing",
  57: "Direct costs adjustment",
  58: "Other expenses outgoing",
  59: "Other expenses adjustment",
  61: "Corporation tax",
  62: "Corporation tax adjustment",
  63: "VAT",
  64: "VAT adjustment",
  65: "VAT",
  66: "Non-operating income",
  67: "Non-operating income adjustment",
  68: "Non-operating expenses",
  69: "Non-operating expenses adjustment",
  71: "Other cash movements",
  72: "Other adjustments",
  74: "Net cash movement",
  76: "Closing bank balance",
});

function buildLabelMap_(list = []) {
  const out = {};
  for (const item of Array.isArray(list) ? list : []) {
    const rn = Number(item?.row_index);
    const lbl = String(item?.line_label || "").trim();
    if (Number.isInteger(rn) && rn > 0 && lbl) out[rn] = lbl;
  }
  return out;
}

function registerCacheKey_(identifiers, cacheKey) {
  for (const rawId of identifiers) {
    const key = String(rawId || "").trim().toLowerCase();
    if (!key) continue;
    let set = _cacheKeysByClient.get(key);
    if (!set) {
      set = new Set();
      _cacheKeysByClient.set(key, set);
    }
    set.add(cacheKey);
  }
}

export function invalidateClientMetricSeriesCache(clientIdOrName) {
  const key = String(clientIdOrName || "").trim().toLowerCase();
  if (!key) return;
  const keys = _cacheKeysByClient.get(key);
  if (keys) {
    for (const k of keys) _seriesCache.delete(k);
    _cacheKeysByClient.delete(key);
  }
  for (const k of [..._seriesCache.keys()]) {
    if (k.toLowerCase().startsWith(`${key}:`)) _seriesCache.delete(k);
  }
}

function parseYmParts_(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month1 = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12) return null;
  return { year, month1 };
}

function formatYmShortLabel_(ym) {
  const parts = parseYmParts_(ym);
  if (!parts) return String(ym || "");
  return `${MONTHS_SHORT[parts.month1 - 1]} ${String(parts.year).slice(-2)}`;
}

function deriveFyShortLabel_(yms = [], fallbackNum = 1) {
  if (Array.isArray(yms) && yms.length > 0) {
    const lastParts = parseYmParts_(yms[yms.length - 1]) || parseYmParts_(yms[0]);
    if (lastParts) return `FY${String(lastParts.year).slice(-2)}`;
  }
  return `FY${fallbackNum}`;
}

function addMonthsYmStr_(baseYm, deltaMonths) {
  const p = parseYmParts_(baseYm);
  if (!p) return "";
  const dt = new Date(Date.UTC(p.year, p.month1 - 1 + deltaMonths, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function buildYear0Yms_(fyStartIso) {
  const baseYm = String(fyStartIso || "").slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(baseYm)) return [];
  return Array.from({ length: 12 }, (_, m) => addMonthsYmStr_(baseYm, m - 12));
}

function normalizeYesNoFlag_(val, fallback = "Yes") {
  const s = String(val ?? "").trim().toLowerCase();
  if (!s) return fallback;
  if (s === "no" || s === "false" || s === "0") return "No";
  if (s === "yes" || s === "true" || s === "1") return "Yes";
  return String(val).trim();
}

function getLondonYearMonth_(now = new Date()) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "numeric",
    }).formatToParts(d);
    const yr = parseInt(parts.find((p) => p.type === "year")?.value || "", 10);
    const mon = parseInt(parts.find((p) => p.type === "month")?.value || "", 10);
    if (Number.isFinite(yr) && Number.isFinite(mon) && mon >= 1 && mon <= 12) {
      return { year: yr, month0: mon - 1 };
    }
  } catch { }
  return { year: d.getFullYear(), month0: d.getMonth() };
}

function ymKey_(year, month0) {
  return `${year}-${String(month0 + 1).padStart(2, "0")}`;
}

function addMonthsYM_(year, month0, deltaMonths) {
  const d = new Date(Date.UTC(year, month0 + deltaMonths, 1));
  return { year: d.getUTCFullYear(), month0: d.getUTCMonth() };
}

function formatWholeCurrency_(val, currencySymbol = "£", thousandsSeparator = ",") {
  const rounded = Math.sign(val) * Math.round(Math.abs(val) + 1e-7);
  const cleanNum = rounded === 0 ? 0 : rounded;
  return formatMoney(cleanNum, 0, currencySymbol, thousandsSeparator);
}

function formatTwoDecCurrency_(val, currencySymbol = "£", thousandsSeparator = ",") {
  const rounded = Math.sign(val) * (Math.round(Math.abs(val) * 100 + 1e-7) / 100);
  const cleanNum = rounded === 0 ? 0 : rounded;
  return formatMoney(cleanNum, 2, currencySymbol, thousandsSeparator);
}

function formatDashboardCell_(row0, rawVal, currencySymbol, thousandsSeparator) {
  if (row0 === 1) {
    const s = String(rawVal ?? "").trim();
    return s || "Forecast";
  }
  if (rawVal === "" || rawVal === null || rawVal === undefined) return "";
  if (DASHBOARD_PERCENT_R0.has(row0)) {
    if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
      return `${Math.round(rawVal * 100)}%`;
    }
    const s = String(rawVal).trim();
    if (s.includes("%")) return s;
    const n = Number(s);
    return Number.isFinite(n) ? `${Math.round(n * 100)}%` : s;
  }
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
    return formatWholeCurrency_(rawVal, currencySymbol, thousandsSeparator);
  }
  return formatCurrencyString(String(rawVal), null, currencySymbol, thousandsSeparator);
}

function extractMarginRatio_(rawVal, rev, profit, thousandsSeparator) {
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
    return rawVal;
  }
  if (rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "") {
    const dispStr = String(rawVal).trim();
    const p = parseMoney(dispStr, thousandsSeparator);
    return dispStr.includes("%") || Math.abs(p) > 1 ? p / 100 : p;
  }
  return rev ? profit / rev : 0;
}

function createScopeStore_(fyCount, year0Mode = false) {
  return {
    rowsByKey: Object.create(null),
    fyTotalsByFy: Array.from({ length: year0Mode ? 1 : fyCount }, () => Object.create(null)),
    labelsByKey: Object.create(null),
  };
}

function projectScopeFromCalc_(scopeObj, srcRows, srcFyTotals, totalMonths, fyCount, fallbackLabels = {}) {
  for (const [rnStr, lbl] of Object.entries(fallbackLabels || {})) {
    const rKey = `R${rnStr}`;
    if (lbl) scopeObj.labelsByKey[rKey] = lbl;
  }
  for (const [rKey, arrN] of Object.entries(srcRows || {})) {
    if (!/^R\d+$/.test(rKey) || !Array.isArray(arrN)) continue;
    const out = new Array(totalMonths);
    for (let m = 0; m < totalMonths; m++) {
      const v = arrN[m];
      out[m] = v === undefined || v === null ? "" : v;
    }
    scopeObj.rowsByKey[rKey] = out;
  }
  if (Array.isArray(srcFyTotals)) {
    for (let fy = 0; fy < Math.min(fyCount, srcFyTotals.length); fy++) {
      const fyMap = srcFyTotals[fy];
      if (!fyMap || typeof fyMap !== "object") continue;
      for (const [rKey, tot] of Object.entries(fyMap)) {
        if (!/^R\d+$/.test(rKey) || tot === undefined || tot === null || tot === "") continue;
        scopeObj.fyTotalsByFy[fy][rKey] = tot;
      }
    }
  }
}

/**
 * Projects a `computeClientRollingHorizonModel` or `runPureRelationalCalculation` bundle
 * into the typed continuous series object consumed by Portal payload builders.
 */
export function projectRollingModelToContinuousSeries(rolling, { scenarioId = "base" } = {}) {
  if (!rolling?.result || !rolling?.fyCalendar?.months?.length) return null;

  const fyCount = Math.max(3, Number(rolling.fyCount || rolling.fyCalendar.fyCount) || 3);
  const totalMonths = fyCount * 12;
  const calMonths = rolling.fyCalendar.months;
  const fyStartIso = rolling.fyCalendar.fyStartIso || "";
  const year0Yms = buildYear0Yms_(fyStartIso);
  const res = rolling.result;
  const inputs = rolling.inputs || {};

  const stmtLabels = (stmtType, fallbackObj) => {
    const out = { ...fallbackObj };
    for (const r of inputs.existingStatements || []) {
      if (r?.statement_type === stmtType && r.row_index && r.line_label) {
        out[Number(r.row_index)] = r.line_label;
      }
    }
    return out;
  };

  const dashLabels = stmtLabels("dashboard", CANONICAL_DASHBOARD_LABELS);
  const perfLabels = stmtLabels("performance", {});
  const y0Labels = { ...CANONICAL_YEAR0_LABELS };
  for (const r of inputs.existingYear0Rows || []) {
    if (r?.row_index && r.line_label) y0Labels[Number(r.row_index)] = r.line_label;
  }
  const cashLabels = { ...CASH_FALLBACK_LABELS };
  for (const r of inputs.existingCashRows || []) {
    if (r?.row_index && r.line_label) cashLabels[Number(r.row_index)] = r.line_label;
  }
  const budLabels = { ...CANONICAL_BUDGET_LABELS };
  for (const [r0Str, rObj] of Object.entries(inputs.nbToFindRow?.budget_rollups?.rows || {})) {
    const rn = Number(r0Str) + 1;
    const lbl = String(rObj?.["0"] || "").trim();
    if (Number.isInteger(rn) && rn > 0 && lbl) budLabels[rn] = lbl;
  }
  for (const bi of inputs.budgetItems || []) {
    const rn = Number(bi?.sheet_row_num);
    const nm = String(bi?.name || "").trim();
    if (Number.isInteger(rn) && rn > 0 && nm) budLabels[rn] = nm;
  }

  const scopes = {
    dashboard: createScopeStore_(fyCount),
    performance: createScopeStore_(fyCount),
    vat: createScopeStore_(fyCount),
    cashflow: createScopeStore_(fyCount),
    budget: createScopeStore_(fyCount),
    nb_to_find: createScopeStore_(fyCount),
    outgoings: createScopeStore_(fyCount),
    salaries: createScopeStore_(fyCount),
    year0: createScopeStore_(1, true),
  };

  projectScopeFromCalc_(scopes.dashboard, res.dashboardResult?.rows, res.dashboardResult?.fyTotals, totalMonths, fyCount, dashLabels);
  projectScopeFromCalc_(scopes.performance, res.performanceResult?.rows, res.performanceResult?.fyTotals, totalMonths, fyCount, perfLabels);
  projectScopeFromCalc_(scopes.vat, res.vatResult?.rows, null, totalMonths, fyCount, {});
  projectScopeFromCalc_(scopes.cashflow, res.cashResult?.rows, null, totalMonths, fyCount, cashLabels);
  projectScopeFromCalc_(scopes.budget, res.budgetResult?.rows, res.budgetResult?.fyTotals, totalMonths, fyCount, budLabels);
  projectScopeFromCalc_(scopes.nb_to_find, res.nbToFindResult, null, totalMonths, fyCount, {});
  projectScopeFromCalc_(scopes.outgoings, res.outgoingsResult, null, totalMonths, fyCount, {});
  projectScopeFromCalc_(scopes.salaries, res.salariesResult, null, totalMonths, fyCount, {});

  // Year 0 scope (12 months prior to fyStartIso)
  const y0Rows = res.year0Result?.rows || {};
  const y0Tots = res.year0Result?.totals || {};
  for (const [rnStr, lbl] of Object.entries(y0Labels)) {
    if (lbl) scopes.year0.labelsByKey[`R${rnStr}`] = lbl;
  }
  for (const [rKey, arr12] of Object.entries(y0Rows)) {
    if (!/^R\d+$/.test(rKey) || !Array.isArray(arr12)) continue;
    scopes.year0.rowsByKey[rKey] = Array.from({ length: 12 }, (_, m) => (arr12[m] === undefined || arr12[m] === null ? "" : arr12[m]));
  }
  for (const row of inputs.existingYear0Rows || []) {
    const rn = Number(row?.row_index);
    const rKey = `R${rn}`;
    if (!Number.isInteger(rn) || rn <= 0) continue;
    if (!scopes.year0.rowsByKey[rKey] && Array.isArray(row.fy0_months)) {
      scopes.year0.rowsByKey[rKey] = Array.from({ length: 12 }, (_, m) =>
        row.fy0_months[m] === undefined || row.fy0_months[m] === null ? "" : row.fy0_months[m]
      );
    }
    if (row.fy0_total !== null && row.fy0_total !== undefined && row.fy0_total !== "" && scopes.year0.fyTotalsByFy[0][rKey] === undefined) {
      scopes.year0.fyTotalsByFy[0][rKey] = row.fy0_total;
    }
  }
  for (const [rKey, tot] of Object.entries(y0Tots)) {
    if (tot !== undefined && tot !== null && tot !== "") {
      scopes.year0.fyTotalsByFy[0][rKey] = tot;
    }
  }

  return {
    source: "computed",
    scenarioId,
    fyCount,
    totalMonths,
    fyStartIso,
    bridgeOffsetYears: Number(rolling.bridgeOffsetYears) || 0,
    fyCalendar: rolling.fyCalendar,
    year0Yms,
    scopes,
    dashboardByProductLine: res.dashboardResult?.byProductLine || null,
    outgoingsResult: res.outgoingsResult || {},
    salariesResult: res.salariesResult || {},
    nbToFindResult: res.nbToFindResult || {},
    nbCashSeries:
      res.nbCashResult ||
      computeNbToFindCashflowSeries({
        fyCalendar: rolling.fyCalendar,
        fyCount,
        tenantKeyInfo: res.tenantKeyInfo || inputs.tenantKeyInfo || {},
        nbToFindResult: res.nbToFindResult || null,
        outgoingsResult: res.outgoingsResult || null,
        calcsRollups: res.calcsRollups || null,
        performanceResult: res.performanceResult || null,
      }),
    corpTaxBills: inputs.corpTaxBills || [],
    tenantKeyInfo: res.tenantKeyInfo || inputs.tenantKeyInfo || {},
    inputs,
  };
}

async function fetchPaginatedRowsByClientId_(supabase, table, clientId, selectCols, applyFilter = null) {
  const out = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    let q = supabase.from(table).select(selectCols).eq("client_id", clientId);
    if (typeof applyFilter === "function") q = applyFilter(q);
    q = q.order("id", { ascending: true }).range(from, from + PAGE - 1);
    const { data, error } = await q;
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) out.push(...data);
    if (!Array.isArray(data) || data.length < PAGE) break;
  }
  return out;
}

function reconstructSeriesFromSql_({
  dagRow,
  seriesRows = [],
  tki = /** @type {Record<string, any>} */ ({}),
  fyCalendar,
  bridgeOffsetYears = 0,
  scenarioId = "base",
  extraInputs = /** @type {Record<string, any>} */ ({}),
}) {
  const fyCount = Math.max(3, Number(fyCalendar?.fyCount || dagRow?.fy_count) || 3);
  const totalMonths = fyCount * 12;
  const fyStartIso = fyCalendar?.fyStartIso || dagRow?.fy_start_date || "";
  const year0Yms = buildYear0Yms_(fyStartIso);
  const y0IdxByYm = new Map(year0Yms.map((ym, idx) => [ym, idx]));
  const calIdxByYm = new Map((fyCalendar?.months || []).map((m, idx) => [m.ym, idx]));
  const fyIdxByStartYm = new Map();
  for (let fy = 0; fy < fyCount; fy++) {
    const startYm = fyCalendar?.months?.[fy * 12]?.ym;
    if (startYm) fyIdxByStartYm.set(startYm, fy);
  }

  const scopes = {
    dashboard: createScopeStore_(fyCount),
    performance: createScopeStore_(fyCount),
    vat: createScopeStore_(fyCount),
    cashflow: createScopeStore_(fyCount),
    budget: createScopeStore_(fyCount),
    nb_to_find: createScopeStore_(fyCount),
    outgoings: createScopeStore_(fyCount),
    salaries: createScopeStore_(fyCount),
    year0: createScopeStore_(1, true),
  };

  Object.entries(CANONICAL_DASHBOARD_LABELS).forEach(([rn, lbl]) => {
    scopes.dashboard.labelsByKey[`R${rn}`] = lbl;
  });
  Object.entries(CANONICAL_YEAR0_LABELS).forEach(([rn, lbl]) => {
    scopes.year0.labelsByKey[`R${rn}`] = lbl;
  });
  Object.entries(CASH_FALLBACK_LABELS).forEach(([rn, lbl]) => {
    scopes.cashflow.labelsByKey[`R${rn}`] = lbl;
  });
  Object.entries(CANONICAL_BUDGET_LABELS).forEach(([rn, lbl]) => {
    scopes.budget.labelsByKey[`R${rn}`] = lbl;
  });

  const dashPlPropMap = {
    "pl:confirmed_retainer": "confirmedRetainer",
    "pl:pipeline_retainer": "pipelineRetainer",
    "pl:confirmed_project": "confirmedProject",
    "pl:pipeline_project": "pipelineProject",
    "pl:total_sales": "totalSales",
    "pl:share_pct": "sharePct",
  };

  const dashPlSet = new Set();
  const dashPlLabels = {};
  const dashPlMonthly = {};
  const dashPlFyTotals = Array.from({ length: fyCount }, () => ({}));

  const nbCashKeySet = new Set(NB_CASH_METRIC_KEYS);
  const nbCashSeriesMap = {};
  let hasAnyNbCashSql = false;

  for (const row of seriesRows) {
    if (!row) continue;
    const scopeName = String(row.statement_scope || "").trim();
    const mKey = String(row.metric_key || "").trim();
    const plKey = String(row.product_line_key || "").trim();
    const pYm = String(row.period_ym || "").trim();
    const val =
      row.numeric_value !== null && row.numeric_value !== undefined
        ? Number(row.numeric_value)
        : row.text_value !== null && row.text_value !== undefined
          ? String(row.text_value)
          : "";

    if (scopeName === "cashflow" && !plKey && nbCashKeySet.has(mKey)) {
      const mIdx = calIdxByYm.get(pYm);
      if (Number.isInteger(mIdx) && mIdx >= 0 && mIdx < totalMonths) {
        if (!nbCashSeriesMap[mKey]) nbCashSeriesMap[mKey] = new Array(totalMonths).fill(0);
        nbCashSeriesMap[mKey][mIdx] = toNumOrZero(val);
        if (Math.abs(toNumOrZero(val)) > 1e-6) hasAnyNbCashSql = true;
      }
      continue;
    }

    if (scopeName === "dashboard" && plKey && Object.prototype.hasOwnProperty.call(dashPlPropMap, mKey)) {
      const prop = dashPlPropMap[mKey];
      dashPlSet.add(plKey);
      if (row.line_label) dashPlLabels[plKey] = row.line_label;
      if (pYm.startsWith("FY:")) {
        const fy = fyIdxByStartYm.get(pYm.slice(3));
        if (Number.isInteger(fy) && fy >= 0 && fy < fyCount) {
          if (!dashPlFyTotals[fy][plKey]) dashPlFyTotals[fy][plKey] = {};
          dashPlFyTotals[fy][plKey][prop] = toNumOrZero(val);
        }
      } else {
        const mIdx = calIdxByYm.get(pYm);
        if (Number.isInteger(mIdx) && mIdx >= 0 && mIdx < totalMonths) {
          if (!dashPlMonthly[plKey]) dashPlMonthly[plKey] = {};
          if (!dashPlMonthly[plKey][prop]) dashPlMonthly[plKey][prop] = new Array(totalMonths).fill(0);
          dashPlMonthly[plKey][prop][mIdx] = toNumOrZero(val);
        }
      }
      continue;
    }

    const store = scopes[scopeName];
    if (!store || !/^R\d+$/.test(mKey) || PROTOTYPE_KEYS.has(mKey)) continue;
    if (row.line_label) store.labelsByKey[mKey] = row.line_label;

    if (scopeName === "year0") {
      if (pYm.startsWith("FY:")) {
        store.fyTotalsByFy[0][mKey] = val;
      } else {
        const idx = y0IdxByYm.get(pYm);
        if (Number.isInteger(idx) && idx >= 0 && idx < 12) {
          if (!store.rowsByKey[mKey]) store.rowsByKey[mKey] = new Array(12).fill("");
          store.rowsByKey[mKey][idx] = val;
        }
      }
    } else if (pYm.startsWith("FY:")) {
      const fy = fyIdxByStartYm.get(pYm.slice(3));
      if (Number.isInteger(fy) && fy >= 0 && fy < fyCount) {
        store.fyTotalsByFy[fy][mKey] = val;
      }
    } else {
      const mIdx = calIdxByYm.get(pYm);
      if (Number.isInteger(mIdx) && mIdx >= 0 && mIdx < totalMonths) {
        if (!store.rowsByKey[mKey]) store.rowsByKey[mKey] = new Array(totalMonths).fill("");
        store.rowsByKey[mKey][mIdx] = val;
      }
    }
  }

  const dv = unpackDomainVectorsFromStorage_(dagRow?.domain_vectors) || {};
  const rawOutg = dv.outgoingsResult && typeof dv.outgoingsResult === "object" ? { ...dv.outgoingsResult } : {};
  if (rawOutg.rowValuesBySheetNumObj && typeof rawOutg.rowValuesBySheetNumObj === "object") {
    rawOutg.rowValuesBySheetNum = new Map(
      Object.entries(rawOutg.rowValuesBySheetNumObj).map(([k, v]) => [Number(k), v])
    );
  }
  if (rawOutg.rowValuesByItemIdObj && typeof rawOutg.rowValuesByItemIdObj === "object") {
    rawOutg.rowValuesByItemId = new Map(
      Object.entries(rawOutg.rowValuesByItemIdObj).filter(
        ([k]) => k !== "__proto__" && k !== "constructor" && k !== "prototype"
      )
    );
  }

  const sortPls = (pls) =>
    [...pls].sort((a, b) => Number(String(a).replace(/^PL/i, "")) - Number(String(b).replace(/^PL/i, "")));
  const confTkiPls = Array.isArray(tki?.product_lines) ? tki.product_lines : [];
  for (let i = 0; i < confTkiPls.length; i++) {
    const lbl = String(confTkiPls[i] || "").trim();
    if (!lbl) continue;
    const plCode = `PL${i + 1}`;
    dashPlSet.add(plCode);
    if (!dashPlLabels[plCode]) dashPlLabels[plCode] = lbl;
  }

  const dashPls = sortPls(dashPlSet);
  for (const plCode of dashPls) {
    if (!dashPlMonthly[plCode]) dashPlMonthly[plCode] = {};
    for (const prop of Object.values(dashPlPropMap)) {
      if (!Array.isArray(dashPlMonthly[plCode][prop])) {
        dashPlMonthly[plCode][prop] = new Array(totalMonths).fill(0);
      }
    }
    for (let fy = 0; fy < fyCount; fy++) {
      if (!dashPlFyTotals[fy][plCode]) dashPlFyTotals[fy][plCode] = {};
      for (const prop of Object.values(dashPlPropMap)) {
        if (dashPlFyTotals[fy][plCode][prop] === undefined) {
          dashPlFyTotals[fy][plCode][prop] = 0;
        }
      }
    }
  }
  const dashByPl =
    dashPls.length > 0
      ? { productLines: dashPls, labelsByPl: dashPlLabels, monthly: dashPlMonthly, fyTotals: dashPlFyTotals }
      : dv.dashboardResult?.byProductLine || null;

  const nbCashSeries = hasAnyNbCashSql
    ? {
        lagMonths: (() => {
          const extra = tki?.key_info_extra;
          const explicit = extra && typeof extra === "object" ? extra.nbCashLagMonths : undefined;
          if (explicit !== undefined && explicit !== null && explicit !== "") {
            const n = parseInt(String(explicit), 10);
            if (Number.isInteger(n) && n >= 0 && n <= 6) return n;
          }
          const dDays = Number(tki?.default_days_to_pay);
          return Number.isFinite(dDays) && dDays >= 0 ? Math.max(0, Math.min(6, Math.round(dDays / 30))) : 1;
        })(),
        hasAnyNb: true,
        months: (fyCalendar?.months || []).map((m) => m?.ym || ""),
        series: Object.fromEntries(
          NB_CASH_METRIC_KEYS.map((mk) => [
            mk,
            Array.isArray(nbCashSeriesMap[mk]) ? nbCashSeriesMap[mk] : new Array(totalMonths).fill(0),
          ])
        ),
      }
    : computeNbToFindCashflowSeries({
        fyCalendar,
        fyCount,
        tenantKeyInfo: tki || {},
        nbToFindResult: dv.nbToFindResult || scopes.nb_to_find.rowsByKey || null,
        outgoingsResult: rawOutg || null,
        performanceResult: { rows: scopes.performance?.rowsByKey || {} },
      });

  return {
    source: "sql",
    scenarioId,
    fyCount,
    totalMonths,
    fyStartIso,
    bridgeOffsetYears,
    fyCalendar,
    year0Yms,
    scopes,
    dashboardByProductLine: dashByPl,
    outgoingsResult: rawOutg,
    salariesResult: dv.salariesResult || {},
    nbToFindResult: dv.nbToFindResult || scopes.nb_to_find.rowsByKey || {},
    nbCashSeries,
    corpTaxBills: extraInputs.corpTaxBills || [],
    tenantKeyInfo: tki || {},
    inputs: {
      cashAdjustments: extraInputs.cashAdjustments || [],
      outgoingItems: extraInputs.outgoingItems || [],
      vatPeriodActuals: extraInputs.vatPeriodActuals || [],
      outgoingPeriodTransactions: extraInputs.outgoingPeriodTransactions || [],
      nbToFindRow: extraInputs.nbToFindRow || null,
    },
  };
}

/**
 * Loads the client's continuous multi-year metric time-series, reading straight
 * from `pulse_metric_series` + `pulse_calc_dag_states` when up-to-date (`0` calc runs
 * on GET), and seamlessly computing in-memory pre-`0042` or on initial cold reads.
 */
export async function loadClientContinuousMetricSeries(
  sbCtx,
  {
    scenarioId = "base",
    forwardYearsAfterCurrent = 4,
    includeInputs = false,
    bypassCache = false,
  } = {}
) {
  const clientId = String(sbCtx?.clientId || "").trim();
  if (!clientId) return null;

  const cacheKey = `${clientId}:${scenarioId}:${forwardYearsAfterCurrent}:${Boolean(includeInputs)}`;
  if (!bypassCache) {
    const cached = _seriesCache.get(cacheKey);
    if (cached && cached.expiry > Date.now()) {
      return cached.value;
    }
  } else {
    invalidateClientMetricSeriesCache(clientId);
  }

  const inFlightKey = bypassCache ? `${cacheKey}:bypass` : cacheKey;
  if (_inFlightSeries.has(inFlightKey)) {
    return _inFlightSeries.get(inFlightKey);
  }

  const workPromise = (async () => {
    try {
      const supabase = getSupabaseAdmin();
      const stage7Status = supabase
        ? await checkStage7SchemaStatus({ supabase }).catch(() => ({ dagSeqColsReady: false }))
        : { dagSeqColsReady: false };
      const activeDagSelectCols = stage7Status?.dagSeqColsReady ? DAG_STATE_SELECT_COLS_S7 : DAG_STATE_SELECT_COLS;
      const [stage5Status, tki, initialSeriesDirty, initialDagRes] = await Promise.all([
        supabase ? checkStage5SchemaStatus({ supabase }).catch(() => ({ stage5Ready: false })) : Promise.resolve({ stage5Ready: false }),
        loadTenantKeyInfo(clientId, { includeConnectorState: false }).catch(() => null),
        scenarioId === "base" ? isClientMetricSeriesDirty(clientId).catch(() => false) : Promise.resolve(false),
        supabase
          ? Promise.resolve(
              supabase
                .from("pulse_calc_dag_states")
                .select(activeDagSelectCols)
                .eq("client_id", clientId)
                .eq("scenario_id", scenarioId)
                .maybeSingle()
            ).catch(() => ({ data: null, error: { message: "pre_stage5" } }))
          : Promise.resolve({ data: null, error: null }),
      ]);
      if (!tki?.fy_start_date) return null;

      const dual = computeDualFyCalendars(tki, { forwardYearsAfterCurrent });
      const bridgeOffsetYears = Number(dual?.bridgeOffsetYears) || 0;
      const expectedFyCount = Math.max(Number(dual?.fyCount) || 3, bridgeOffsetYears + 3);
      const fyCalendar =
        expectedFyCount === dual?.fyCount
          ? dual.pulseFyCalendar
          : computeFyCalendar(tki.fy_start_date, { fyCount: expectedFyCount });
      if (!fyCalendar?.months?.length) return null;

      let seriesDirty = initialSeriesDirty;

      if (supabase && stage5Status?.stage5Ready) {
        let { data: dagRow, error: dagErr } = initialDagRes || { data: null, error: null };
        if (
          !seriesDirty &&
          scenarioId === "base" &&
          stage7Status?.dagSeqColsReady &&
          dagRow &&
          Number(dagRow.inputs_dirty_seq || 0) > Number(dagRow.calc_clean_seq || 0)
        ) {
          seriesDirty = true;
        }

        const shouldPersistSelfHeal =
          seriesDirty &&
          scenarioId === "base" &&
          (bypassCache || getClientDirtyAgeMs(clientId, dagRow) >= 8000 || hasInFlightPersistRecalc(clientId));

        if (shouldPersistSelfHeal) {
          try {
            await recalculateClientPureRelational({
              clientId,
              clientName: sbCtx?.clientName || tki?.client_name || "",
              persist: true,
              forwardYearsAfterCurrent,
            });
            const reloaded = await supabase
              .from("pulse_calc_dag_states")
              .select(activeDagSelectCols)
              .eq("client_id", clientId)
              .eq("scenario_id", scenarioId)
              .maybeSingle();
            if (!reloaded.error && reloaded.data) {
              dagRow = reloaded.data;
              dagErr = null;
            }
            seriesDirty = await isClientMetricSeriesDirty(clientId).catch(() => false);
            if (
              !seriesDirty &&
              stage7Status?.dagSeqColsReady &&
              dagRow &&
              Number(dagRow.inputs_dirty_seq || 0) > Number(dagRow.calc_clean_seq || 0)
            ) {
              seriesDirty = true;
            }
          } catch (healErr) {
            console.warn(
              `[metricSeriesService] Self-heal recompute warning for ${clientId}:`,
              healErr?.message || healErr
            );
          }
        }

        const expectedBucket = computeClientCalendarBucket({ tenantKeyInfo: tki, jobs: [] });
        const canServeFromSql = Boolean(
          !seriesDirty &&
            !dagErr &&
            dagRow &&
            String(dagRow.fy_start_date || "") === String(fyCalendar.fyStartIso || "") &&
            Number(dagRow.fy_count || 0) >= expectedFyCount &&
            Number(dagRow.horizon_fy_idx || 0) === Number(expectedBucket.horizonFyIdx || 0) &&
            (!expectedBucket.pipelineDateBucket ||
              !dagRow.pipeline_date_bucket ||
              dagRow.pipeline_date_bucket === expectedBucket.pipelineDateBucket) &&
            dagRow.domain_vectors?.v >= 1
        );

        if (canServeFromSql) {
          const effectiveCal =
            Number(dagRow.fy_count) > fyCalendar.fyCount
              ? computeFyCalendar(tki.fy_start_date, { fyCount: Number(dagRow.fy_count) })
              : fyCalendar;
          const [seriesRows, cashAdjustments, corpTaxBills, nbToFindRow, outgoingItems, vatPeriodActuals, outgoingPeriodTransactions] =
            await Promise.all([
              fetchPaginatedMetricSeriesByScopes(supabase, clientId, {
                scenarioId,
                scopes: ["dashboard", "year0", "nb_to_find", "performance", "budget", "cashflow", "outgoings", "salaries"],
                selectCols:
                  "id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value",
                concurrency: 8,
              }),
              fetchPaginatedRowsByClientId_(
                supabase,
                "pulse_cash_adjustments",
                clientId,
                "id, sheet_row_num, sheet_col_idx, period_ym, cell_note"
              ).catch(() => []),
              Promise.resolve(
                supabase
                  .from("pulse_tax_bills")
                  .select("id, tax_type, period_key, period_start_ym, period_end_ym, actual_amount, status, reference")
                  .eq("client_id", clientId)
                  .eq("tax_type", "corp_tax")
                  .range(0, 199)
              ).then((r) => (Array.isArray(r?.data) ? r.data : []), () => []),
              Promise.resolve(
                supabase
                  .from("pulse_nb_to_find")
                  .select("use_targets, use_budget_for_targets, budget_rollups")
                  .eq("client_id", clientId)
                  .maybeSingle()
              ).then((r) => r?.data || null, () => null),
              includeInputs
                ? fetchPaginatedRowsByClientId_(
                    supabase,
                    "pulse_outgoing_items",
                    clientId,
                    "id, section, sheet_row_num, name, monthly_amounts, monthly_ym_amounts"
                  ).catch(() => [])
                : Promise.resolve([]),
              includeInputs
                ? fetchPaginatedRowsByClientId_(
                    supabase,
                    "pulse_vat_period_actuals",
                    clientId,
                    "id, period_ym, is_reconciled, cash_vat_actual, accrual_vat_actual"
                  ).catch(() => [])
                : Promise.resolve([]),
              includeInputs
                ? fetchPaginatedRowsByClientId_(
                    supabase,
                    "pulse_outgoing_period_transactions",
                    clientId,
                    "id, period_ym, txn_index, txn_date, category, supplier_desc, reference, net_amount, vat_amount, gross_amount, paid_date, is_unreconciled"
                  ).catch(() => [])
                : Promise.resolve([]),
            ]);

          const series = reconstructSeriesFromSql_({
            dagRow,
            seriesRows,
            tki,
            fyCalendar: effectiveCal,
            bridgeOffsetYears,
            scenarioId,
            extraInputs: { cashAdjustments, corpTaxBills, nbToFindRow, outgoingItems, vatPeriodActuals, outgoingPeriodTransactions },
          });
          if (series) {
            _seriesCache.set(cacheKey, { value: series, expiry: Date.now() + SERIES_CACHE_TTL_MS });
            registerCacheKey_([clientId, sbCtx?.clientName, tki?.client_name], cacheKey);
            return series;
          }
        }
      }

      // Seamless fallback (pre-0042, unpersisted fixture, or live mid-flight dirty inputs)
      const rolling = await computeClientRollingHorizonModel(clientId, {
        forwardYearsAfterCurrent,
        includeInputs: true,
      });
      if (!rolling?.ok || !(Number(rolling.fyCount) >= 3) || !rolling?.result) {
        return null;
      }
      const projected = projectRollingModelToContinuousSeries(rolling, { scenarioId });
      if (projected && supabase) {
        projected.corpTaxBills = await Promise.resolve(
          supabase
            .from("pulse_tax_bills")
            .select("id, tax_type, period_key, period_start_ym, period_end_ym, actual_amount, status, reference")
            .eq("client_id", clientId)
            .eq("tax_type", "corp_tax")
            .range(0, 199)
        ).then((r) => (Array.isArray(r?.data) ? r.data : []), () => []);
      }
      if (projected && !seriesDirty) {
        _seriesCache.set(cacheKey, { value: projected, expiry: Date.now() + SERIES_CACHE_TTL_MS });
        registerCacheKey_([clientId, sbCtx?.clientName, tki?.client_name], cacheKey);
      }
      return projected;
    } catch (err) {
      console.warn(`[metricSeriesService] Unable to load continuous metric series for ${clientId}:`, err?.message);
      return null;
    }
  })();

  _inFlightSeries.set(inFlightKey, workPromise);
  try {
    return await workPromise;
  } finally {
    _inFlightSeries.delete(inFlightKey);
  }
}

/**
 * Builds Portal Home (`payload`) & Performance (`performanceData`) directly from
 * continuous typed `pulse_metric_series`, matching grid-slice formatting 100% verbatim.
 */
export function buildPortalHomeAndPerformanceFromSeries({
  series = undefined,
  keyInfoData = [],
  thresholdsRaw = [],
  featureFlags = /** @type {Record<string, any>} */ ({}),
  clientName = "",
  fallbackDashTab = null,
  fallbackYear0Tab = null,
} = {}) {
  if (!series?.scopes?.dashboard || !series?.fyCalendar?.months?.length) return null;

  const fyCount = Math.max(3, Number(series.fyCount) || 3);
  const calMonths = series.fyCalendar.months;
  const year0Yms = Array.isArray(series.year0Yms) && series.year0Yms.length === 12 ? series.year0Yms : buildYear0Yms_(series.fyStartIso);
  const dashScope = series.scopes.dashboard;
  const year0Scope = series.scopes.year0 || createScopeStore_(1, true);

  const fbDashVals = Array.isArray(fallbackDashTab?.values_grid)
    ? fallbackDashTab.values_grid
    : Array.isArray(fallbackDashTab?.values)
      ? fallbackDashTab.values
      : [];
  const fbYear0Vals = Array.isArray(fallbackYear0Tab?.values_grid)
    ? fallbackYear0Tab.values_grid
    : Array.isArray(fallbackYear0Tab?.values)
      ? fallbackYear0Tab.values
      : [];

  const sheetClientName = keyInfoData[0]?.[1] || clientName || series.tenantKeyInfo?.client_name || "";
  const currencySymbol =
    String(
      keyInfoData[3]?.[3] ||
        (keyInfoData[3]?.[2] && keyInfoData[3]?.[2] !== "Tracker currency" ? keyInfoData[3]?.[2] : "") ||
        series.tenantKeyInfo?.currency_symbol ||
        "£"
    ).trim() || "£";
  const thousandsSeparator =
    String(
      keyInfoData[4]?.[3] ||
        (keyInfoData[4]?.[2] && keyInfoData[4]?.[2] !== "Thous. separator" ? keyInfoData[4]?.[2] : "") ||
        series.tenantKeyInfo?.thousands_separator ||
        ","
    ).trim() || ",";
  const rawKiVat = keyInfoData[8]?.[1];
  const parsedKiVat = rawKiVat !== undefined && rawKiVat !== null && String(rawKiVat).trim() !== "" ? parseFloat(String(rawKiVat)) : NaN;
  const rawTkiVat = Number(series.tenantKeyInfo?.vat_rate);
  const vatRate = Number.isFinite(parsedKiVat) && parsedKiVat >= 0
    ? parsedKiVat
    : Number.isFinite(rawTkiVat) && rawTkiVat >= 0
      ? rawTkiVat
      : 0.2;
  const isNoGrossProfitMode =
    String(keyInfoData[15]?.[1] || series.tenantKeyInfo?.use_gross_profit_method || "")
      .trim()
      .toLowerCase() === "no";
  const splitMethod = keyInfoData[14]?.[3] || series.tenantKeyInfo?.revenue_spread_method || "Even By Month";
  const splitEnabled =
    keyInfoData[15]?.[3] === "Yes" ||
    String(series.tenantKeyInfo?.uneven_split || "").trim().toLowerCase() === "yes";
  const authMode = keyInfoData[4]?.[9] ? String(keyInfoData[4][9]).trim() : "EmailOTP";
  const rawFocus = String(keyInfoData[14]?.[1] || series.tenantKeyInfo?.revenue_or_income_mode || "").trim();
  const mode = rawFocus.toLowerCase() === "income" ? "Income" : "Revenue";
  const rawDirectCostsMode = String(keyInfoData[7]?.[3] || series.tenantKeyInfo?.direct_costs_mode || "").trim();
  const directCostsMode =
    mode === "Income"
      ? "Pass-through"
      : rawDirectCostsMode.toLowerCase().includes("pass")
        ? "Pass-through"
        : "Contractors";
  const jobCostingStyleRaw = String(keyInfoData[10]?.[3] || series.tenantKeyInfo?.job_costing_style || "").trim();
  const isJobCosting = jobCostingStyleRaw.toLowerCase().replace(/[\s_-]+/g, "") === "jobcosting";
  const jobCostingStyle = isJobCosting ? "JobCosting" : "Standard";
  const standardChargeOutRate = parseFloat(String(keyInfoData[11]?.[3] || "0").replace(/[£$€,\s]/g, "")) || 0;
  const contractorDayRate = parseFloat(String(keyInfoData[12]?.[3] || "0").replace(/[£$€,\s]/g, "")) || 0;

  const version = featureFlags?.version || keyInfoData[0]?.[0] || "";
  const showExtraRows = normalizeYesNoFlag_(featureFlags?.showStaffCostsRatio, "Yes").toLowerCase() === "yes";
  const hasCash = normalizeYesNoFlag_(featureFlags?.showCashMenu, "Yes").toLowerCase() === "yes";
  const hasBudget = normalizeYesNoFlag_(featureFlags?.showBudget, "Yes").toLowerCase() === "yes";
  const hasLeadSourceAnalysis =
    normalizeYesNoFlag_(featureFlags?.showLeadSourceAnalysis, "No").toLowerCase() === "yes";
  const hasTaxes =
    normalizeYesNoFlag_(featureFlags?.showTaxes, "No").toLowerCase() === "yes";
  const commissionsEnabled =
    normalizeYesNoFlag_(featureFlags?.commissionsEnabled, "Yes").toLowerCase() !== "no";
  const hasCommissions =
    commissionsEnabled &&
    normalizeYesNoFlag_(featureFlags?.showCommissions, "No").toLowerCase() === "yes";
  const showExpansionBreakdowns =
    normalizeYesNoFlag_(featureFlags?.showExpansionBreakdowns, "Yes").toLowerCase() !== "no";
  const numRows = showExtraRows ? 34 : 32;
  const zeroCcy = `${currencySymbol}0`;

  // Resolve Col A labels for rows 0..33
  const baseLabels = Array.from({ length: 34 }, (_, r0) => {
    const fb = fbDashVals[r0]?.[0];
    if (fb !== undefined && fb !== null && String(fb) !== "") return String(fb);
    const sc = dashScope.labelsByKey[`R${r0 + 1}`];
    if (sc) return String(sc);
    return CANONICAL_DASHBOARD_LABELS[r0 + 1] || "";
  });
  if (mode === "Income" && String(baseLabels[2] || "").trim().toLowerCase() === "revenue") {
    baseLabels[2] = "Income";
  }

  // Detect NBtoFind across Year0 + all fyCount years (Dashboard R6 = index 5)
  let nbRowIdx0 = 5;
  if (!isNBToFindLabel(baseLabels[5])) {
    const fIdx = baseLabels.findIndex((lbl) => isNBToFindLabel(lbl));
    nbRowIdx0 = fIdx >= 0 ? fIdx : 5;
  }
  const nbKey = `R${nbRowIdx0 + 1}`;
  let hasNBToFind = false;
  const checkNonZero = (v) => {
    if (typeof v === "number" && Number.isFinite(v) && Math.abs(v) >= 0.005) return true;
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      return Math.abs(parseMoney(String(v), thousandsSeparator)) >= 0.005;
    }
    return false;
  };
  for (let m = 0; m < 12; m++) {
    if (checkNonZero(year0Scope.rowsByKey[nbKey]?.[m])) {
      hasNBToFind = true;
      break;
    }
  }
  if (!hasNBToFind && checkNonZero(year0Scope.fyTotalsByFy[0]?.[nbKey])) hasNBToFind = true;
  if (!hasNBToFind) {
    for (let m = 0; m < fyCount * 12; m++) {
      if (checkNonZero(dashScope.rowsByKey[nbKey]?.[m])) {
        hasNBToFind = true;
        break;
      }
    }
  }
  if (!hasNBToFind) {
    for (let fy = 0; fy < fyCount; fy++) {
      if (checkNonZero(dashScope.fyTotalsByFy[fy]?.[nbKey])) {
        hasNBToFind = true;
        break;
      }
    }
  }

  const nbRow = series.inputs?.nbToFindRow || null;
  const nbScopeRows =
    series.nbToFindResult && Object.keys(series.nbToFindResult).length > 0
      ? series.nbToFindResult
      : series.scopes?.nb_to_find?.rowsByKey || {};
  const hasNBToFindMenu = resolveHasNBToFindMenu({
    nbToFindRow: nbRow,
    nbScopeRows,
    dashNbMonths: dashScope.rowsByKey[nbKey],
    dashNbFyTotals: dashScope.fyTotalsByFy.map((fyMap) => fyMap?.[nbKey]),
    totalMonths: fyCount * 12,
    thousandsSeparator,
  });

  // Build YYYY-MM lookup spanning Year0 + fyCount*12 Dashboard months
  const monthLookup = new Map();
  for (let m = 0; m < 12; m++) {
    const ym = year0Yms[m];
    if (!ym) continue;
    monthLookup.set(ym, {
      source: "year0",
      ym,
      label: formatYmShortLabel_(ym),
      idx: m,
      getVal: (r0) => {
        if (r0 === 0) return formatYmShortLabel_(ym);
        return year0Scope.rowsByKey[`R${r0 + 1}`]?.[m] ?? "";
      },
    });
  }
  for (let m = 0; m < calMonths.length; m++) {
    const ym = calMonths[m]?.ym;
    if (!ym) continue;
    monthLookup.set(ym, {
      source: "dashboard",
      ym,
      label: formatYmShortLabel_(ym),
      idx: m,
      getVal: (r0) => {
        if (r0 === 0) return formatYmShortLabel_(ym);
        return dashScope.rowsByKey[`R${r0 + 1}`]?.[m] ?? "";
      },
    });
  }

  const unifiedBelowOp = buildUnifiedCorpTaxByFyFromSeries({
    series,
    tenantKeyInfo: series.tenantKeyInfo,
    corpTaxBills: series.corpTaxBills || [],
  });

  const londonYM = getLondonYearMonth_();
  const extractMonthBreakdown = (offsetMonths, bannerKind) => {
    const targetYM = addMonthsYM_(londonYM.year, londonYM.month0, offsetMonths);
    const key = ymKey_(targetYM.year, targetYM.month0);
    const entry = monthLookup.get(key);
    const fallbackHdr = `${MONTHS_SHORT[targetYM.month0]} ${String(targetYM.year).slice(-2)}`;

    const rows = [];
    for (let i = 0; i < numRows; i++) {
      let label = baseLabels[i] || "";
      const lowerLabel = label.trim().toLowerCase();
      if (splitEnabled && mode === "Revenue") {
        if (isWave10DirectCostsV2Active(series?.tenantKeyInfo)) {
          if (i === 12) {
            const dcSettingsMb = resolveDirectCostsSettings(series?.tenantKeyInfo);
            const hasAnyPt = (dashScope?.rowsByKey?.R13 || []).some((v) => Math.abs(Number(v) || 0) > 0.005);
            label = dcSettingsMb.useDirectPassthroughCosts || hasAnyPt ? "Direct pass-through costs" : "Hide";
          } else if (i === 13) {
            label = "Other expenses - delivery";
          }
        } else if (i === 12) {
          label = directCostsMode === "Pass-through" ? "Pass-through costs" : "Other expenses - delivery";
        } else if (i === 13) {
          label = directCostsMode === "Pass-through" ? "Other expenses - delivery" : "Hide";
        }
      } else if (lowerLabel === "direct costs" || lowerLabel === "pass-through costs") {
        if (isWave10DirectCostsV2Active(series?.tenantKeyInfo)) {
          const dcSettingsMb = resolveDirectCostsSettings(series?.tenantKeyInfo);
          const hasAnyPt = (dashScope?.rowsByKey?.R13 || []).some((v) => Math.abs(Number(v) || 0) > 0.005);
          label = mode === "Revenue" && (dcSettingsMb.useDirectPassthroughCosts || hasAnyPt) ? "Direct pass-through costs" : "Hide";
        } else {
          label = mode === "Revenue" && directCostsMode === "Pass-through" ? "Pass-through costs" : "Hide";
        }
      }

      let rawVal = entry ? entry.getVal(i) : i === 0 ? fallbackHdr : "";
      if (i === 0 && !rawVal) rawVal = fallbackHdr;
      const val = formatDashboardCell_(i, rawVal, currencySymbol, thousandsSeparator);
      rows.push({ rowIndex: i + 1, label, value: val });
    }

    const revTopic =
      mode === "Income"
        ? "income"
        : String(rows[2]?.label || "revenue").trim().toLowerCase() || "revenue";
    const revText = rows[8]?.value || zeroCcy;
    const gpText = rows[17]?.value || zeroCcy;
    const gpPctText = rows[19]?.value || "0%";
    const opText = rows[29]?.value || zeroCcy;
    const opPctText = rows[31]?.value || "0%";
    const prefix =
      bannerKind === "prev"
        ? `Last month’s ${revTopic} was`
        : bannerKind === "next"
          ? `Next month’s ${revTopic} is forecast to be`
          : `This month’s ${revTopic} is forecast to be`;
    const hText = isNoGrossProfitMode
      ? `${prefix}\n${revText}\nand operating profit of  ${opText}  (${opPctText})`
      : `${prefix}\n${revText}\nwith gross profit of  ${gpText}  (${gpPctText})\nand operating profit of  ${opText}  (${opPctText})`;

    let monthBelowOp = null;
    if (entry) {
      const targetYIdx = entry.source === "year0" ? 0 : Math.floor(entry.idx / 12) + 1;
      const targetMIdx = entry.source === "year0" ? entry.idx : entry.idx % 12;
      monthBelowOp = buildMonthBelowOperatingProfitSnapshot(unifiedBelowOp.list[targetYIdx] || null, targetMIdx);
    }

    return {
      rows,
      tableRows: rows,
      headerText: hText,
      monthPeriod: rows[0]?.value || "",
      monthStatus: rows[1]?.value || "Forecast",
      belowOperatingProfit: monthBelowOp,
    };
  };

  const currMonthData = extractMonthBreakdown(0, "curr");
  const prevMonthData = extractMonthBreakdown(-1, "prev");
  const nextMonthData = extractMonthBreakdown(1, "next");
  const tableRows = currMonthData.rows;

  const thresholds = Array.from({ length: 18 }, (_, i) =>
    thresholdsRaw[i] !== undefined && thresholdsRaw[i] !== null ? String(thresholdsRaw[i]) : ""
  );

  const normalizeLabel = (str) =>
    String(str || "")
      .replace(/[\u2010-\u2015]/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();

  const findRowVal = (namePrefixes) => {
    const prefixes = (Array.isArray(namePrefixes) ? namePrefixes : [namePrefixes]).map(normalizeLabel);
    const found = tableRows.find((r) => {
      if (!r.label || !r.value || !String(r.value).trim()) return false;
      const norm = normalizeLabel(r.label);
      return prefixes.some((p) => norm.startsWith(p));
    });
    return found ? found.value : "";
  };

  let chartData = { showChart: false, showTrendlines: false };
  const showChart = normalizeYesNoFlag_(featureFlags?.showLast12MonthsChart, "Yes").toLowerCase() === "yes";
  const showTrendlines = normalizeYesNoFlag_(featureFlags?.showTrendlines, "Yes").toLowerCase() === "yes";

  if (showChart) {
    const monthsFormatted = [];
    const revenue = [];
    const grossProfit = [];
    const operatingProfit = [];
    const readNumCell = (entry, r0) => {
      if (!entry) return 0;
      const v = entry.getVal(r0);
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (v !== undefined && v !== null && String(v).trim() !== "") return parseMoney(v, thousandsSeparator);
      return 0;
    };
    for (let offset = -11; offset <= 0; offset++) {
      const ymObj = addMonthsYM_(londonYM.year, londonYM.month0, offset);
      const entry = monthLookup.get(ymKey_(ymObj.year, ymObj.month0));
      const fallbackLabel = `${MONTHS_SHORT[ymObj.month0]} ${String(ymObj.year).slice(-2)}`;
      monthsFormatted.push(entry?.label || fallbackLabel);
      revenue.push(readNumCell(entry, 8));
      if (!isNoGrossProfitMode) grossProfit.push(readNumCell(entry, 17));
      operatingProfit.push(readNumCell(entry, 29));
    }
    const row9Label = String(baseLabels[8] || "").trim().toLowerCase();
    chartData = {
      showChart: true,
      showTrendlines,
      months: monthsFormatted,
      revenue,
      grossProfit,
      operatingProfit,
      label1: row9Label === "total revenue" ? "Revenue" : row9Label === "total income" ? "Income" : mode === "Income" ? "Income" : "Revenue",
      label2: "Gross profit",
      label3: "Operating profit",
    };
  }

  // Multi-year sparkline timeline: Year0 (yIdx 0) + FY1..fyCount (yIdx 1..fyCount)
  const glanceTimeline = [];
  const pushGlancePoint = (yIdx, mIdx, ym, getRowFn) => {
    const p = parseYmParts_(ym);
    const monthStr = formatYmShortLabel_(ym) || `M${mIdx + 1}`;
    const revRaw = getRowFn(8);
    const gpRaw = getRowFn(17);
    const opRaw = getRowFn(29);
    const rev = typeof revRaw === "number" && Number.isFinite(revRaw) ? revRaw : revRaw ? parseMoney(revRaw, thousandsSeparator) : 0;
    const gp = typeof gpRaw === "number" && Number.isFinite(gpRaw) ? gpRaw : gpRaw ? parseMoney(gpRaw, thousandsSeparator) : 0;
    const op = typeof opRaw === "number" && Number.isFinite(opRaw) ? opRaw : opRaw ? parseMoney(opRaw, thousandsSeparator) : 0;
    glanceTimeline.push({
      yIdx,
      mIdx,
      monthStr,
      year: p ? p.year : null,
      month0: p ? p.month1 - 1 : null,
      rev,
      gp,
      op,
      gpMargin: extractMarginRatio_(getRowFn(19), rev, gp, thousandsSeparator),
      opMargin: extractMarginRatio_(getRowFn(31), rev, op, thousandsSeparator),
    });
  };
  for (let m = 0; m < 12; m++) {
    pushGlancePoint(0, m, year0Yms[m] || "", (r0) => year0Scope.rowsByKey[`R${r0 + 1}`]?.[m]);
  }
  for (let fy = 0; fy < fyCount; fy++) {
    for (let m = 0; m < 12; m++) {
      const gIdx = fy * 12 + m;
      pushGlancePoint(fy + 1, m, calMonths[gIdx]?.ym || "", (r0) => dashScope.rowsByKey[`R${r0 + 1}`]?.[gIdx]);
    }
  }

  const dcSettings = resolveDirectCostsSettings(
    series?.tenantKeyInfo || {
      revenue_or_income_mode: mode,
      direct_costs_mode: rawDirectCostsMode || directCostsMode,
      job_costing_style: jobCostingStyle,
      standard_charge_out_rate: standardChargeOutRate,
      contractor_day_rate: contractorDayRate,
    }
  );
  const nowIso = new Date().toISOString();
  const payload = {
    _horizonV: 2,
    _cachedAt: nowIso,
    fyCount,
    hasBudget,
    hasCash,
    hasLeadSourceAnalysis,
    hasTaxes,
    hasCommissions,
    showCommissions: hasCommissions,
    commissionsEnabled,
    showExpansionBreakdowns,
    hasNBToFind,
    hasNBToFindMenu,
    mode,
    directCostsMode,
    wave10DirectCostsActive: dcSettings.wave10Active,
    useDirectContractorCosts: dcSettings.useDirectContractorCosts,
    useDirectPassthroughCosts: dcSettings.useDirectPassthroughCosts,
    jobCostingPct: dcSettings.jobCostingPct,
    isJobCosting,
    jobCostingStyle,
    standardChargeOutRate,
    contractorDayRate,
    currencySymbol,
    thousandsSeparator,
    clientInfo: {
      name: sheetClientName,
      version,
      currencySymbol,
      thousandsSeparator,
      vatRate,
      hasBudget,
      hasCash,
      hasLeadSourceAnalysis,
      hasTaxes,
      hasCommissions,
      showCommissions: hasCommissions,
      commissionsEnabled,
      showExpansionBreakdowns,
      hasNBToFind,
      hasNBToFindMenu,
      mode,
      directCostsMode,
      wave10DirectCostsActive: dcSettings.wave10Active,
      useDirectContractorCosts: dcSettings.useDirectContractorCosts,
      useDirectPassthroughCosts: dcSettings.useDirectPassthroughCosts,
      jobCostingPct: dcSettings.jobCostingPct,
      isJobCosting,
      jobCostingStyle,
      standardChargeOutRate,
      contractorDayRate,
      splitMethod,
      splitEnabled,
      authMode,
    },
    currMonth: {
      headerText: currMonthData.headerText,
      monthPeriod: tableRows[0]?.value || "",
      monthStatus: tableRows[1]?.value || "Forecast",
      thresholds,
      tableRows,
      kpis: {
        revenue: findRowVal(["Total revenue", "Total income", "Revenue", "Income"]) || zeroCcy,
        confirmedIncome: findRowVal(["Confirmed revenue", "Confirmed income", "Confirmed"]) || zeroCcy,
        pipelineIncome: findRowVal(["Pipeline revenue", "Pipeline income", "Pipeline"]) || zeroCcy,
        newBizIncome: findRowVal(["New business to find", "New business", "New biz"]) || zeroCcy,
        costOfSales: findRowVal(["Total costs of sale", "Total cost of sales", "Cost of sales", "Costs of sale"]) || zeroCcy,
        grossProfit: findRowVal(["Gross profit"]) || zeroCcy,
        grossMarginPercent: findRowVal(["Gross profit margin", "Gross margin"]) || "0%",
        overheads: findRowVal(["Total overheads", "Overheads"]) || zeroCcy,
        overheadsPercent: findRowVal(["Overheads as %", "Overheads %"]) || "0%",
        operatingProfit: findRowVal(["Operating profit"]) || zeroCcy,
        operatingMarginPercent: findRowVal(["Operating profit %", "Operating margin"]) || "0%",
        staffCostsDelivery: findRowVal(["Staff costs - delivery", "Staff costs delivery"]) || zeroCcy,
        staffCostsNonDelivery: findRowVal(["Staff costs - non-delivery", "Staff costs non-delivery"]) || zeroCcy,
        staffRatio: findRowVal(["Staff costs to income", "Staff costs to revenue", "Staff ratio"]) || "0%",
      },
    },
    chartData,
    glanceTimeline,
    months: {
      curr: { ...currMonthData, thresholds },
      prev: { ...prevMonthData, thresholds },
      next: { ...nextMonthData, thresholds },
    },
  };

  // --- Performance Payload (`years` = Historical Year + year1..year{fyCount}) ---
  const perfThresholds = thresholdsRaw.slice(0, 18).map((v) => {
    if (typeof v === "number") return v > 1 ? v / 100 : v;
    const s = String(v || "").replace(/%/g, "").trim();
    const n = parseFloat(s);
    if (isNaN(n)) return 0;
    return String(v).includes("%") || n > 1 ? n / 100 : n;
  });

  const lineItemLabels = [];
  for (let i = 0; i < numRows; i++) {
    lineItemLabels.push(String(baseLabels[i] || "").trim());
  }
  if (isNoGrossProfitMode && lineItemLabels.length > 27) {
    if (!/hide from here/i.test(lineItemLabels[10])) lineItemLabels[10] = "Hide from here";
    for (const hIdx of [11, 12, 13, 15, 17, 19, 27]) lineItemLabels[hIdx] = "Hide";
    if (/^overheads$/i.test(lineItemLabels[21])) lineItemLabels[21] = "Outgoings";
    if (/non-delivery/i.test(lineItemLabels[22])) lineItemLabels[22] = "Staff costs";
    if (/non-delivery/i.test(lineItemLabels[23])) lineItemLabels[23] = "Other expenses";
    if (/total overheads/i.test(lineItemLabels[25])) lineItemLabels[25] = "Total outgoings";
  }
  if (!isNoGrossProfitMode && mode.toLowerCase() !== "income" && lineItemLabels.length > 13 && lineItemLabels[11]) {
    if (isWave10DirectCostsV2Active(series?.tenantKeyInfo)) {
      const hasAnyPt = (dashScope?.rowsByKey?.R13 || []).some((v) => Math.abs(Number(v) || 0) > 0.005);
      lineItemLabels[12] = hasAnyPt ? "Direct pass-through costs" : "Hide";
      lineItemLabels[13] = "Other expenses - delivery";
    } else if (directCostsMode === "Contractors") {
      lineItemLabels[12] = "Other expenses - delivery";
      lineItemLabels[13] = "Hide";
    } else if (directCostsMode === "Pass-through") {
      lineItemLabels[12] = "Pass-through costs";
      lineItemLabels[13] = "Other expenses - delivery";
    }
  }

  const today = new Date();
  let currentYearIdx = 1;
  let fallbackIdx = 0;
  const perfYearConfigs = [
    {
      id: "hist",
      name: "Historical Year",
      yms: year0Yms,
      preservedTotalHdr: fbYear0Vals[0]?.[13] ? String(fbYear0Vals[0][13]).trim() : "",
      getCell: (r0, m) => year0Scope.rowsByKey[`R${r0 + 1}`]?.[m] ?? "",
      getTotal: (r0) => year0Scope.fyTotalsByFy[0]?.[`R${r0 + 1}`] ?? "",
    },
  ];
  for (let fy = 0; fy < fyCount; fy++) {
    const startIdx = fy * 12;
    const preservedHdr =
      (series.bridgeOffsetYears || 0) === 0 && fy < 3 && fbDashVals[0]?.[6 + fy * 15 + 13]
        ? String(fbDashVals[0][6 + fy * 15 + 13]).trim()
        : "";
    perfYearConfigs.push({
      id: `year${fy + 1}`,
      name: `Year ${fy + 1}`,
      yms: Array.from({ length: 12 }, (_, m) => calMonths[startIdx + m]?.ym || ""),
      preservedTotalHdr: preservedHdr,
      getCell: (r0, m) => dashScope.rowsByKey[`R${r0 + 1}`]?.[startIdx + m] ?? "",
      getTotal: (r0) => dashScope.fyTotalsByFy[fy]?.[`R${r0 + 1}`] ?? "",
    });
  }

  for (let bi = 0; bi < perfYearConfigs.length; bi++) {
    const pFirst = parseYmParts_(perfYearConfigs[bi].yms[0]);
    if (!pFirst) continue;
    const fyStart = new Date(pFirst.year, pFirst.month1 - 1, 1);
    const fyEnd = new Date(pFirst.year, pFirst.month1 - 1 + 12, 0, 23, 59, 59);
    if (today >= fyStart && today <= fyEnd) {
      currentYearIdx = bi;
      break;
    }
    if (today > fyEnd) fallbackIdx = bi;
  }
  if (currentYearIdx === 1 && fallbackIdx > 1) currentYearIdx = fallbackIdx;

  const nbTargetsConfig = nbRow ? normalizeTargetsConfig(nbRow?.budget_rollups?.targetsConfig) : null;
  const nbLegacyUseBudget = nbRow
    ? String(nbRow.use_budget_for_targets || "").trim().toLowerCase() === "yes"
    : false;

  const isBlankNbVal_ = (v) => v === "" || v === null || v === undefined;

  const years = perfYearConfigs.map((blk, yIdx) => {
    const headerMonths = blk.yms.map((ym, j) => formatYmShortLabel_(ym) || `M${j + 1}`);
    const totalColHeader = blk.preservedTotalHdr || `${deriveFyShortLabel_(blk.yms, Math.max(1, yIdx))} total`;
    const monthStatuses = Array.from({ length: 12 }, (_, j) => {
      const st = String(blk.getCell(1, j) || "").trim();
      return st || "Forecast";
    });

    let nbToFindMeta = { mode: "none", usesTargets: false, hasActiveTargets: false };
    if (yIdx >= 1) {
      const fy = yIdx - 1;
      const startIdx = fy * 12;
      const fyStartYm = blk.yms?.[0] || "";
      const useTargets = nbRow
        ? String(nbRow.use_targets || "").trim().toLowerCase() === "yes"
        : Array.from({ length: 12 }, (_, m) => nbScopeRows.R14?.[startIdx + m]).some((v) => !isBlankNbVal_(v));

      let useBudgetForFy = false;
      if (nbRow) {
        useBudgetForFy = resolveFyUseBudgetMode({
          targetsConfig: nbTargetsConfig,
          fyStartYm,
          legacyNbUseBudget: nbLegacyUseBudget,
          scope: "nbtofind",
        }).useBudget;
      } else {
        useBudgetForFy = Array.from({ length: 12 }, (_, m) => m).some((m) => {
          const idx = startIdx + m;
          const r12Num = Math.abs(parseFiniteTargetNumber(nbScopeRows.R12?.[idx]) || 0);
          return r12Num > 0.005 && isBlankNbVal_(nbScopeRows.R10?.[idx]);
        });
      }

      const nbMode = !useTargets ? "manual" : useBudgetForFy ? "budget" : "custom";
      const usesTargets = nbMode === "budget" || nbMode === "custom";
      let hasActiveTargets = false;
      if (usesTargets) {
        const forecastMonthIndices = [];
        for (let m = 0; m < 12; m++) {
          if (String(monthStatuses[m] || "").trim().toLowerCase() !== "actual") {
            forecastMonthIndices.push(m);
          }
        }
        const scanMonths = forecastMonthIndices.length > 0 ? forecastMonthIndices : Array.from({ length: 12 }, (_, m) => m);
        hasActiveTargets = scanMonths.some((m) => {
          const idx = startIdx + m;
          const isOpen = String(nbScopeRows.R25?.[idx] ?? "Yes").trim().toLowerCase() !== "no";
          if (!isOpen) return false;
          const r10Num = Math.abs(parseFiniteTargetNumber(nbScopeRows.R10?.[idx]) || 0);
          const r12Num = Math.abs(parseFiniteTargetNumber(nbScopeRows.R12?.[idx]) || 0);
          const r18Num = Math.abs(parseFiniteTargetNumber(nbScopeRows.R18?.[idx]) || 0);
          return r10Num > 0.005 || r12Num > 0.005 || r18Num > 0.005;
        });
      }
      nbToFindMeta = { mode: nbMode, usesTargets, hasActiveTargets };
    }

    const rows = [];
    for (let i = 0; i < numRows; i++) {
      const label = lineItemLabels[i];
      const monthlyValues = [];
      const monthlyMath = [];
      for (let j = 0; j < 12; j++) {
        const raw = i === 0 ? headerMonths[j] : blk.getCell(i, j);
        const disp = formatDashboardCell_(i, raw, currencySymbol, thousandsSeparator);
        const mathVal =
          typeof raw === "number" && Number.isFinite(raw)
            ? raw
            : disp
              ? (DASHBOARD_PERCENT_R0.has(i) && disp.includes("%") ? parseMoney(disp, thousandsSeparator) / 100 : parseMoney(disp, thousandsSeparator))
              : null;
        monthlyValues.push(disp);
        monthlyMath.push(mathVal);
      }

      const rawTot = blk.getTotal(i);
      const totalVal = formatDashboardCell_(i, rawTot, currencySymbol, thousandsSeparator);
      const totalMath =
        typeof rawTot === "number" && Number.isFinite(rawTot)
          ? rawTot
          : totalVal
            ? (DASHBOARD_PERCENT_R0.has(i) && totalVal.includes("%") ? parseMoney(totalVal, thousandsSeparator) / 100 : parseMoney(totalVal, thousandsSeparator))
            : null;

      rows.push({
        rowIndex: i + 1,
        label,
        monthlyValues,
        monthlyMath,
        totalVal,
        totalMath,
      });
    }

    const startMonth = headerMonths[0];
    const endMonth = headerMonths[11];
    const fyLabel = totalColHeader.replace(/\s*total/i, "").trim() || blk.name;
    return {
      id: blk.id,
      yearIndex: yIdx,
      name: blk.name,
      fyLabel,
      displayTitle: `${fyLabel} (${startMonth} – ${endMonth})`,
      headerMonths,
      monthStatuses,
      statusValues: monthStatuses,
      totalColHeader,
      rows,
      belowOperatingProfit: unifiedBelowOp.list[yIdx] || null,
      nbToFindMeta,
    };
  });

  const performanceData = {
    _horizonV: 2,
    _cachedAt: nowIso,
    fyCount,
    currencySymbol,
    thousandsSeparator,
    mode,
    directCostsMode,
    version,
    showExtraRows,
    showExpansionBreakdowns,
    hasNBToFind,
    numRows,
    currentYearIdx,
    thresholds: perfThresholds,
    lineItemLabels,
    years,
  };

  return { payload, performanceData };
}

/**
 * Builds the Portal Cash payload (`/api/portal/cash`) directly from
 * continuous typed `pulse_metric_series` + `pulse_cash_adjustments`.
 */
export function buildPortalCashPayloadFromSeries({
  series = undefined,
  kiCtx = /** @type {Record<string, any>} */ ({}),
  fallbackCashTab = null,
  taxBillMetaByMonth = null,
  adjustmentItemsByMonth = null,
  now = new Date(),
} = {}) {
  if (!series?.scopes?.cashflow || !series?.fyCalendar?.months?.length) return null;

  const fyCount = Math.max(3, Number(series.fyCount) || 3);
  const totalMonths = fyCount * 12;
  const calMonths = series.fyCalendar.months;
  const cashScope = series.scopes.cashflow;
  const fbVals = Array.isArray(fallbackCashTab?.values_grid)
    ? fallbackCashTab.values_grid
    : Array.isArray(fallbackCashTab?.values)
      ? fallbackCashTab.values
      : [];

  const showChart = String(kiCtx?.portalFeatureFlags?.showCashflowChart || "yes").trim().toLowerCase() === "yes";
  const showExpansionBreakdowns = String(kiCtx?.portalFeatureFlags?.showExpansionBreakdowns || "yes").trim().toLowerCase() !== "no";
  const isTransfersMode = String(kiCtx?.taxPaymentMethod || "").trim().toLowerCase().includes("transfer");
  const rawMode = String(kiCtx?.revenueFocus || series.tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim();
  const mode = rawMode.toLowerCase().includes("income") ? "Income" : "Revenue";
  const rawDirectCostsMode = String(kiCtx?.directCostsMode || series.tenantKeyInfo?.direct_costs_mode || "Contractors").trim();
  const directCostsMode =
    mode === "Income"
      ? "Pass-through"
      : rawDirectCostsMode.toLowerCase().includes("pass")
        ? "Pass-through"
        : "Contractors";
  const ccy = kiCtx?.currencySymbol || series.tenantKeyInfo?.currency_symbol || "£";
  const sep = kiCtx?.thousandsSeparator || series.tenantKeyInfo?.thousands_separator || ",";
  const zeroCcy = formatCurrencyString("£0", null, ccy, sep);

  const monthCols = calMonths.slice(0, totalMonths).map((m, idx) => {
    const p = parseYmParts_(m?.ym);
    const dt = p ? new Date(p.year, p.month1 - 1, 1) : null;
    return {
      colIndex: idx + 1,
      monthStr: formatYmShortLabel_(m?.ym) || `M${idx + 1}`,
      date: dt ? dt.toISOString() : null,
      ym: m?.ym || "",
    };
  });

  const today = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  let currentMonthIdx = 0;
  for (let i = 0; i < monthCols.length; i++) {
    const d = monthCols[i].date ? new Date(monthCols[i].date) : null;
    if (!d) continue;
    const mStart = new Date(d.getFullYear(), d.getMonth(), 1);
    const mEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59);
    if (today >= mStart && today <= mEnd) {
      currentMonthIdx = i;
      break;
    }
  }

  const windowStartIdx = Math.max(0, currentMonthIdx - 1);
  const windowEndIdx = Math.min(monthCols.length, windowStartIdx + 7);
  const monthIdxByYm = new Map(monthCols.map((m, i) => [m.ym, i]));
  const offsetMonths = (Number(series.bridgeOffsetYears) || 0) * 12;

  const notesByKey = Object.create(null);
  const fbNotes = fallbackCashTab?.notes_grid || fallbackCashTab?.notes || {};
  for (const [k, v] of Object.entries(fbNotes)) {
    if (!k.startsWith("__") && !PROTOTYPE_KEYS.has(k) && v) {
      notesByKey[k] = String(v).trim();
    }
  }
  for (const adj of series.inputs?.cashAdjustments || []) {
    const rNum = Number(adj?.sheet_row_num ?? adj?.row_index);
    if (!Number.isInteger(rNum) || rNum < 1) continue;
    let mIdx = -1;
    const ym = String(adj.period_ym || "").trim();
    if (ym && monthIdxByYm.has(ym)) {
      mIdx = monthIdxByYm.get(ym);
    } else {
      const colIdx = Number(adj.sheet_col_idx ?? adj.col_index);
      if (Number.isInteger(colIdx) && colIdx >= 1 && colIdx <= 36) {
        mIdx = offsetMonths + (colIdx - 1);
      }
    }
    if (mIdx < 0 || mIdx >= totalMonths) continue;
    const noteText = String(adj.cell_note ?? adj.note ?? adj.note_text ?? "").trim();
    if (noteText) notesByKey[`${rNum - 1}:${mIdx}`] = noteText;
  }

  const buildSection = (startRow0, endRow0) => {
    const sectionRows = [];
    for (let r0 = startRow0; r0 <= endRow0; r0++) {
      const rNum = r0 + 1;
      const rKey = `R${rNum}`;
      const fbLabel = fbVals[r0]?.[0];
      const label = String(
        fbLabel !== undefined && fbLabel !== null && fbLabel !== ""
          ? fbLabel
          : cashScope.labelsByKey[rKey] || CASH_FALLBACK_LABELS[rNum] || ""
      ).trim();
      if (!label) continue;

      const arr = cashScope.rowsByKey[rKey] || [];
      const allValues = [];
      const allRawValues = [];
      const allNotes = [];
      for (let m = 0; m < totalMonths; m++) {
        const raw = arr[m];
        const hasVal = raw !== undefined && raw !== null && raw !== "";
        const num = hasVal
          ? (typeof raw === "number" && Number.isFinite(raw) ? raw : parseMoney(String(raw), sep))
          : 0;
        allRawValues.push(Number.isFinite(num) ? Math.round(num * 100) / 100 : 0);
        if (!hasVal) {
          allValues.push(r0 === 35 || r0 === 36 ? "" : zeroCcy);
        } else if (typeof raw === "number" && Number.isFinite(raw)) {
          allValues.push(r0 === 35 || r0 === 36 ? formatTwoDecCurrency_(raw, ccy, sep) : formatWholeCurrency_(raw, ccy, sep));
        } else {
          allValues.push(formatCurrencyString(String(raw), null, ccy, sep) || (r0 === 35 || r0 === 36 ? "" : zeroCcy));
        }
        allNotes.push(sanitizeClientPortalCashCellNote(notesByKey[`${r0}:${m}`] || ""));
      }

      const cashMeta = getCashLineSemanticMeta(rNum, label);
      sectionRows.push({
        rowIndex: rNum,
        metricKey: cashMeta.metricKey,
        categoryKey: cashMeta.categoryKey,
        isAdjustment: cashMeta.isAdjustment,
        sensitivity: cashMeta.sensitivity,
        label,
        rollingValues: allValues.slice(windowStartIdx, windowEndIdx),
        rollingRawValues: allRawValues.slice(windowStartIdx, windowEndIdx),
        rollingNotes: allNotes.slice(windowStartIdx, windowEndIdx),
        allValues,
        allRawValues,
        allNotes,
      });
    }
    return sectionRows;
  };

  const hasNonZeroArr_ = (arr) =>
    Array.isArray(arr) && arr.some((v) => Math.abs(toNumOrZero(v)) >= 0.005);
  const dashScopeRows = series.scopes?.dashboard?.rowsByKey || {};
  const dashFyTotals = Array.isArray(series.scopes?.dashboard?.fyTotalsByFy)
    ? series.scopes.dashboard.fyTotalsByFy
    : [];
  const nbScopeRows = series.scopes?.nb_to_find?.rowsByKey || {};
  const useTargetsFlag =
    String(series.inputs?.nbToFindRow?.use_targets || "").trim().toLowerCase() === "yes";
  const hasNBToFind = Boolean(
    series.nbCashSeries?.hasAnyNb === true ||
      hasNonZeroArr_(dashScopeRows.R6) ||
      dashFyTotals.some((fy) => Math.abs(toNumOrZero(fy?.R6)) >= 0.005) ||
      hasNonZeroArr_(nbScopeRows.R18) ||
      hasNonZeroArr_(nbScopeRows.R23) ||
      (useTargetsFlag &&
        (hasNonZeroArr_(nbScopeRows.R10) ||
          hasNonZeroArr_(nbScopeRows.R12) ||
          hasNonZeroArr_(nbScopeRows.R18))) ||
      doesCashPayloadUseNbToFind({ adjustmentItemsByMonth })
  );

  return {
    _horizonV: 4,
    _cachedAt: new Date().toISOString(),
    fyCount: Math.max(fyCount, Math.ceil(monthCols.length / 12) || 3),
    currentMonth: monthCols[currentMonthIdx]?.monthStr || "Current Month",
    currentMonthIdx,
    rollingMonths: monthCols.slice(windowStartIdx, windowEndIdx).map((m) => m.monthStr),
    rollingMonthKeys: monthCols.slice(windowStartIdx, windowEndIdx).map((m) => m.ym),
    allMonths: monthCols.map((m) => m.monthStr),
    allMonthKeys: monthCols.map((m) => m.ym),
    excludingPipeline: buildSection(2, 36),
    includingPipeline: buildSection(43, 75),
    showChart,
    showExpansionBreakdowns,
    isTransfersMode,
    mode,
    directCostsMode,
    hasNBToFind,
    ...(series.nbCashSeries ? { nbCashSeries: series.nbCashSeries } : {}),
    taxBillMetaByMonth: taxBillMetaByMonth || {},
    adjustmentItemsByMonth: adjustmentItemsByMonth || {},
  };
}

/**
 * Builds the Portal Budget payload (`/api/portal/budget`) directly from
 * continuous typed `pulse_metric_series` (`budget` + `performance` actuals),
 * emitting typed per-year rows (`values`, `mathValues`, `total`, `totalMath`,
 * `actualValues`, `actualTotal`) plus backward-compatible `rawVals` / `mathVals`.
 */
export function buildPortalBudgetPayloadFromSeries({
  series = undefined,
  kiCtx = /** @type {Record<string, any>} */ ({}),
  budgetItems = [],
  salaryIncreaseRules = [],
  employeeAdjustments = [],
  perFyListsEnabled = false,
  salaryParityMinFyStartYm = undefined,
  salaryParityByFy = null,
  assumedDirectCostsByFy = null,
  commissionsAssumptionsByFy = null,
  plannedBonuses = [],
  nonOperatingByFy = null,
  budgetLocksByFy = null,
  fallbackBudgetTab = null,
  fallbackPerfTab = null,
  now = new Date(),
} = {}) {
  if (!series?.scopes?.budget || !series?.fyCalendar?.months?.length) return null;

  const fyCount = Math.max(3, Number(series.fyCount) || 3);
  const calMonths = series.fyCalendar.months;
  const budScope = series.scopes.budget;
  const perfScope = series.scopes.performance || createScopeStore_(fyCount);
  const fbBudVals = Array.isArray(fallbackBudgetTab?.values_grid)
    ? fallbackBudgetTab.values_grid
    : Array.isArray(fallbackBudgetTab?.valuesGrid)
      ? fallbackBudgetTab.valuesGrid
      : Array.isArray(fallbackBudgetTab?.values)
        ? fallbackBudgetTab.values
        : [];
  const fbPerfVals = Array.isArray(fallbackPerfTab?.values_grid)
    ? fallbackPerfTab.values_grid
    : Array.isArray(fallbackPerfTab?.valuesGrid)
      ? fallbackPerfTab.valuesGrid
      : Array.isArray(fallbackPerfTab?.values)
        ? fallbackPerfTab.values
        : [];

  const mode = String(kiCtx?.revenueFocus || series.tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim();
  const rawDirectCostsMode = String(kiCtx?.directCostsMode || series.tenantKeyInfo?.direct_costs_mode || "Contractors").trim();
  const directCostsMode =
    mode.toLowerCase() === "income"
      ? "Pass-through"
      : rawDirectCostsMode === "Pass-through"
        ? "Pass-through"
        : "Contractors";
  const ccy = kiCtx?.currencySymbol || series.tenantKeyInfo?.currency_symbol || "£";
  const sep = kiCtx?.thousandsSeparator || series.tenantKeyInfo?.thousands_separator || ",";
  const zeroCcy = formatCurrencyString("£0", null, ccy, sep);
  const publicLocksByFy = buildPublicBudgetLocksByFy(budgetLocksByFy, {
    includeFrozenConfig: false,
    includeStaffIdentity: false,
  });

  const budgetUuidByRow = new Map();
  for (const b of budgetItems || []) {
    if (b?.sheet_row_num && b?.id) budgetUuidByRow.set(Number(b.sheet_row_num), b.id);
  }

  const NUM_BUDGET_ROWS = 49; // r0 = 0..48 (rowIndex 1..49 incl. Operating profit %)
  const totalCols = 6 + fyCount * 15;
  const rawVals = Array.from({ length: NUM_BUDGET_ROWS }, (_, r0) => {
    const row = new Array(totalCols).fill("");
    const fbLabel = fbBudVals[r0]?.[0];
    row[0] = String(
      fbLabel !== undefined && fbLabel !== null && fbLabel !== ""
        ? fbLabel
        : budScope.labelsByKey[`R${r0 + 1}`] || CANONICAL_BUDGET_LABELS[r0 + 1] || ""
    );
    return row;
  });
  if (mode.toLowerCase() === "income" && String(rawVals[2]?.[0] || "").trim().toLowerCase() === "revenue") {
    rawVals[2][0] = "Income";
  }
  const mathVals = Array.from({ length: NUM_BUDGET_ROWS }, (_, r0) => {
    const row = new Array(totalCols).fill("");
    row[0] = rawVals[r0][0];
    return row;
  });
  rawVals[0][0] = rawVals[0][0] || "Budget";

  const formatBudCell = (r0, val) => {
    if (val === "" || val === null || val === undefined) return "";
    if (BUDGET_PERCENT_R0.has(r0) && typeof val === "number" && Number.isFinite(val)) {
      return `${Math.round(val * 100)}%`;
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      return formatWholeCurrency_(val, ccy, sep);
    }
    return formatCurrencyString(String(val), null, ccy, sep);
  };
  const sumArr12 = (arr) => {
    let s = 0;
    let any = false;
    for (const v of arr) {
      if (v === "" || v === null || v === undefined) continue;
      const n = Number(v);
      if (Number.isFinite(n)) {
        s += n;
        any = true;
      }
    }
    return any ? s : 0;
  };

  const today = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  let currentYearIdx = 0;
  let fallbackIdx = 0;

  const parsedYears = Array.from({ length: fyCount }, (_, yIdx) => {
    const startCol = 6 + yIdx * 15;
    const totalColIdx = startCol + 13;
    const fyStartM = yIdx * 12;
    const fyYms = Array.from({ length: 12 }, (_, m) => calMonths[fyStartM + m]?.ym || "");
    const preservedHdr =
      (series.bridgeOffsetYears || 0) === 0 && yIdx < 3 && fbBudVals[0]?.[totalColIdx]
        ? String(fbBudVals[0][totalColIdx]).trim()
        : "";
    const fyTotalLabel = preservedHdr || `${deriveFyShortLabel_(fyYms, yIdx + 1)} total`;

    const months = [];
    for (let m = 0; m < 12; m++) {
      const colIdx = startCol + m;
      const ym = fyYms[m];
      const monthLabel = formatYmShortLabel_(ym) || `M${m + 1}`;
      rawVals[0][colIdx] = monthLabel;
      rawVals[1][colIdx] = "Budget";
      mathVals[0][colIdx] = monthLabel;
      mathVals[1][colIdx] = "Budget";

      const parts = parseYmParts_(ym);
      if (parts) {
        const fyStart = new Date(parts.year, parts.month1 - 1, 1);
        const fyEnd = new Date(parts.year, parts.month1, 0, 23, 59, 59);
        if (today >= fyStart && today <= fyEnd) currentYearIdx = yIdx;
        if (today > fyEnd) fallbackIdx = yIdx;
      }

      months.push({
        index: m + 1,
        label: monthLabel,
        isoMonth: ym || null,
        status: "Budget",
        colIdx,
      });
    }
    rawVals[0][totalColIdx] = fyTotalLabel;
    mathVals[0][totalColIdx] = fyTotalLabel;

    const rows = [];
    for (let r0 = 2; r0 < NUM_BUDGET_ROWS; r0++) {
      const rKey = `R${r0 + 1}`;
      const budArr = budScope.rowsByKey[rKey] || [];
      const perfArr = perfScope.rowsByKey[rKey] || [];

      const rawSlice12 = [];
      const rowValues = [];
      const rowMathValues = [];
      const actualRowValues = [];

      for (let m = 0; m < 12; m++) {
        const v = budArr[fyStartM + m] ?? "";
        rawSlice12.push(v);
        const disp = formatBudCell(r0, v);
        rawVals[r0][startCol + m] = disp;
        mathVals[r0][startCol + m] = v;
        rowValues.push((disp || zeroCcy).trim());
        rowMathValues.push(
          typeof v === "number" && Number.isFinite(v) ? v : disp ? parseMoney(disp, sep) : 0
        );

        const pv = perfArr[fyStartM + m] ?? fbPerfVals[r0]?.[startCol + m] ?? "";
        const pDisp = formatBudCell(r0, pv);
        actualRowValues.push((pDisp || zeroCcy).trim());
      }

      const rawBudTot =
        budScope.fyTotalsByFy[yIdx]?.[rKey] !== undefined
          ? budScope.fyTotalsByFy[yIdx][rKey]
          : BUDGET_PERCENT_R0.has(r0)
            ? ""
            : sumArr12(rawSlice12);
      const dispTot = formatBudCell(r0, rawBudTot);
      rawVals[r0][totalColIdx] = dispTot;
      mathVals[r0][totalColIdx] = rawBudTot;

      const rawActTot = perfScope.fyTotalsByFy[yIdx]?.[rKey] ?? fbPerfVals[r0]?.[totalColIdx] ?? "";
      const dispActTot = formatBudCell(r0, rawActTot);

      let rowLabel = String(rawVals[r0][0] || "").trim();
      if (!rowLabel) continue;
      if (r0 === 29 && mode.toLowerCase() !== "income") {
        if (isWave10DirectCostsV2Active(series?.tenantKeyInfo)) {
          const dcCfgBudView = resolveDirectCostsSettings(series?.tenantKeyInfo);
          if (!dcCfgBudView.useDirectPassthroughCosts) continue;
          rowLabel = "Direct pass-through costs";
        } else {
          if (directCostsMode === "Contractors") continue;
          if (directCostsMode === "Pass-through") rowLabel = "Pass-through costs";
        }
      }

      const budMeta = getBudgetLineSemanticMeta(r0 + 1, rowLabel);
      rows.push({
        rowIndex: r0 + 1,
        metricKey: budMeta.metricKey,
        sensitivity: budMeta.sensitivity,
        budgetItemUuid: budgetUuidByRow.get(r0 + 1) || null,
        label: rowLabel,
        values: rowValues,
        mathValues: rowMathValues,
        total: (dispTot || zeroCcy).trim(),
        totalMath:
          typeof rawBudTot === "number" && Number.isFinite(rawBudTot)
            ? rawBudTot
            : dispTot
              ? parseMoney(dispTot, sep)
              : 0,
        actualValues: actualRowValues,
        actualTotal: (dispActTot || zeroCcy).trim(),
      });
    }

    const yearStartYm = String(calMonths[fyStartM]?.ym || "").trim();
    const yearLockEntry = yearStartYm ? publicLocksByFy[yearStartYm] || null : null;
    return {
      id: `year${yIdx + 1}`,
      label: `Year ${yIdx + 1}`,
      yearIndex: yIdx,
      fyStartYm: yearStartYm,
      isApproved: Boolean(yearLockEntry?.locked),
      approvedAt: yearLockEntry?.locked ? yearLockEntry.lockedAt || null : null,
      months,
      fyTotalLabel,
      rows,
    };
  });

  if (currentYearIdx === 0 && fallbackIdx > 0) currentYearIdx = fallbackIdx;

  // Detect NB to find directly from continuous budget series
  const nbRowIdx0 = mode.toLowerCase() === "income" ? 22 : 6;
  const nbRKey = `R${nbRowIdx0 + 1}`;
  let hasNBToFind = false;
  for (let m = 0; m < fyCount * 12; m++) {
    const v = budScope.rowsByKey[nbRKey]?.[m];
    if (typeof v === "number" && Number.isFinite(v) && Math.abs(v) >= 0.005) {
      hasNBToFind = true;
      break;
    }
  }
  if (!hasNBToFind) {
    hasNBToFind = Boolean(hasNBToFindInBudget({ rawVals, mathVals, mode }));
  }

  let breakdown = {
    useGpMethod: String(series.tenantKeyInfo?.use_gross_profit_method || "Yes").trim().toLowerCase() !== "no",
    isIncomeMode: mode.toLowerCase() === "income",
    directCostsMode,
    salaries: [],
    dividends: null,
    contractors: [],
    directCosts: [],
    makingUpCos: null,
    profitShare: null,
    expenses: [],
  };
  let belowOperatingProfitByYear = null;
  if (Array.isArray(budgetItems) && budgetItems.length > 0) {
    const budModel = computeBudgetModel({
      budgetItems,
      tenantKeyInfo: {
        ...(series.tenantKeyInfo || {}),
        revenue_or_income_mode: mode,
        direct_costs_mode: rawDirectCostsMode,
      },
      fyCalendar: series.fyCalendar,
      windowOffsetMonths: (Number(series.bridgeOffsetYears) || 0) * 12,
      salaryIncreaseRules: Array.isArray(salaryIncreaseRules) ? salaryIncreaseRules : [],
      employeeAdjustments: Array.isArray(employeeAdjustments) ? employeeAdjustments : [],
      perFyListsEnabled: perFyListsEnabled === true || isBudgetPerFyEnabled(budgetItems),
      salaryParityMinFyStartYm,
      salaryParityByFy,
      assumedDirectCostsByFy,
      commissionsAssumptionsByFy,
      plannedBonuses,
      nonOperatingByFy,
      corpTaxConfig: series.tenantKeyInfo?.key_info_extra?.corpTaxConfig || null,
      budgetLocksByFy,
    });
    if (budModel?.breakdown) breakdown = budModel.breakdown;
    if (Array.isArray(budModel?.belowOperatingProfitByFy)) {
      belowOperatingProfitByYear = budModel.belowOperatingProfitByFy;
    }
  }
  if (!Array.isArray(belowOperatingProfitByYear)) {
    const normNonOp = normalizeBudgetNonOperatingByFy(nonOperatingByFy);
    const baseCtCfg = normalizeCorpTaxConfig(series.tenantKeyInfo?.key_info_extra?.corpTaxConfig);
    const normCtCfg = {
      ...baseCtCfg,
      byFy: { ...(baseCtCfg?.byFy || {}) },
    };
    const rawLocks = budgetLocksByFy && typeof budgetLocksByFy === "object" ? budgetLocksByFy : {};
    for (const [lockFyYm, lockEntry] of Object.entries(rawLocks)) {
      if (lockEntry?.locked && lockEntry?.frozenConfig?.corpTaxFyConfig) {
        normCtCfg.byFy[lockFyYm] = { ...lockEntry.frozenConfig.corpTaxFyConfig };
      }
    }
    const fallbackInputs = Array.from({ length: fyCount }, (_, yIdx) => {
      const startM = yIdx * 12;
      const fyStartYm = String(calMonths[startM]?.ym || "");
      const fyEndYm = String(calMonths[startM + 11]?.ym || "");
      const nonOp = fyStartYm ? normNonOp[fyStartYm] || null : null;
      const read12 = (rk) =>
        Array.from({ length: 12 }, (_, m) => Number(budScope.rowsByKey[rk]?.[startM + m]) || 0);
      return {
        fyStartYm,
        fyEndYm,
        fyId: `fy${yIdx + 1}`,
        isYear0: false,
        revenueMonths: read12("R26"),
        operatingProfitMonths: read12("R47"),
        dividendsAsSalaryMonths: read12("R119"),
        nonOpIncomeMonths: nonOp?.enabled ? nonOp.nonOpIncomeMonths : new Array(12).fill(0),
        nonOpExpenseMonths: nonOp?.enabled ? nonOp.nonOpExpenseMonths : new Array(12).fill(0),
        monthStatuses: new Array(12).fill("Budget"),
      };
    });
    belowOperatingProfitByYear = computeMultiYearBelowOperatingProfit({
      yearsInput: fallbackInputs,
      corpTaxConfig: normCtCfg,
      isBudget: true,
    });
  }
  breakdown = {
    ...breakdown,
    belowOperatingProfitByFy: belowOperatingProfitByYear,
  };

  return {
    _horizonV: 3,
    _cachedAt: new Date().toISOString(),
    fyCount: parsedYears.length,
    hasBudget: true,
    hasNBToFind,
    mode,
    directCostsMode,
    currentYearIdx,
    approvedByFy: parsedYears.map((y) => Boolean(y?.isApproved)),
    years: parsedYears,
    rawVals,
    mathVals,
    breakdown,
    belowOperatingProfitByYear,
    inputsReadMode: "relational",
  };
}

function resolveItemMonthsN_(item, calMonths, totalMonths, offsetMonths) {
  const out = new Array(totalMonths).fill(0);
  const ymMap = item?.monthly_ym_amounts ?? item?.monthly_ym_values ?? {};
  const colMap = item?.monthly_amounts ?? item?.monthly_values ?? {};
  for (let m = 0; m < totalMonths; m++) {
    const ym = calMonths[m]?.ym || "";
    if (ym && ymMap && !PROTOTYPE_KEYS.has(ym) && Object.prototype.hasOwnProperty.call(ymMap, ym)) {
      out[m] = toNumOrZero(ymMap[ym]);
      continue;
    }
    const relBridgeM = m - offsetMonths;
    if (relBridgeM >= 0 && relBridgeM < 36) {
      const fy = Math.floor(relBridgeM / 12);
      const colIdx = 6 + fy * 15 + (relBridgeM % 12);
      const colStr = String(colIdx);
      if (colMap && Object.prototype.hasOwnProperty.call(colMap, colStr)) {
        out[m] = toNumOrZero(colMap[colStr]);
      }
    }
  }
  return out;
}

/**
 * Extends `keyData` (`outgoings`, `outgoingsMeta`, `nbtofind`, `salaries`, plus `horizon`
 * and `taxMeta`) across all `fyCount` financial years from a continuous `series` bundle.
 * Preserves existing `FY1..FY3` arrays verbatim when `bridgeOffsetYears === 0` (`Cat8` parity).
 */
export function extendPortalKeyDataFromSeries(
  series,
  baseKeyData,
  { currencySymbol = "£", thousandsSeparator = ",", isSenior = false, now = null } = {}
) {
  if (!series || !baseKeyData || typeof baseKeyData !== "object") return baseKeyData;

  const fyCount = Math.max(3, Number(series.fyCount) || 3);
  const totalMonths = fyCount * 12;
  const calMonths = series.fyCalendar?.months || [];
  const offsetMonths = (Number(series.bridgeOffsetYears) || 0) * 12;
  const outRes = series.outgoingsResult || {};
  const nbRes = series.nbToFindResult || {};
  const salRes = series.salariesResult || {};
  const ccy = currencySymbol || baseKeyData.currencySymbol || "£";
  const sep = thousandsSeparator || baseKeyData.thousandsSeparator || ",";
  const fmtMoney0 = (val) => formatCurrencyString(Math.round(toNumOrZero(val)), 0, ccy, sep);

  const horizonHeaders = {};
  const horizonFyLabels = {};
  const horizonYms = {};
  const horizonFyStartYms = {};
  for (let y = 1; y <= fyCount; y++) {
    const start = (y - 1) * 12;
    const labels12 = [];
    const yms12 = [];
    for (let m = 0; m < 12; m++) {
      const ym = calMonths[start + m]?.ym || "";
      yms12.push(ym);
      labels12.push(formatYmShortLabel_(ym));
    }
    horizonHeaders[y] = labels12;
    horizonYms[y] = yms12;
    horizonFyStartYms[y] = yms12[0] || "";
    horizonFyLabels[y] = deriveFyShortLabel_(yms12, y);
  }

  const prevOut = baseKeyData.outgoings || {};
  const itemsByRow = new Map();
  const itemsByUuid = new Map();
  for (const it of series.inputs?.outgoingItems || []) {
    if (it?.id) itemsByUuid.set(it.id, it);
    if (it?.sheet_row_num) itemsByRow.set(Number(it.sheet_row_num), it);
  }

  const extendOutgoingsList = (list = []) =>
    (Array.isArray(list) ? list : []).map((entry) => {
      const hasRawRow = entry?.rowNumber != null && entry?.rowNumber !== "";
      const rn = hasRawRow ? Number(entry.rowNumber) : entry?.rowIndex != null && entry?.rowIndex !== "" ? Number(entry.rowIndex) : null;
      const validRn = rn !== null && Number.isInteger(rn) && rn > 0 ? rn : null;
      const itemRec =
        (entry?.outgoingItemUuid && itemsByUuid.get(entry.outgoingItemUuid)) ||
        (validRn !== null ? itemsByRow.get(validRn) : null);
      const computedVec =
        (entry?.outgoingItemUuid ? outRes.rowValuesByItemId?.get(entry.outgoingItemUuid) : null) ||
        (validRn !== null ? outRes.rowValuesBySheetNum?.get(validRn) : null) ||
        (validRn === 225 ? outRes.R225 : validRn === 226 ? outRes.R226 : null);
      const fallbackVec = itemRec ? resolveItemMonthsN_(itemRec, calMonths, totalMonths, offsetMonths) : null;

      const allocations = { ...(entry.allocations || {}) };
      const rawAllocations = { ...(entry.rawAllocations || {}) };
      const totals = { ...(entry.totals || {}) };
      const lockedCells = { ...(entry.lockedCells || {}) };
      const monthlyBlocks = { ...(entry.monthlyBlocks || {}) };

      for (let y = 1; y <= fyCount; y++) {
        const hasExistingStr =
          y <= 3 && series.bridgeOffsetYears === 0 && Array.isArray(allocations[y]) && allocations[y].length === 12;
        const hasExistingRaw =
          y <= 3 && series.bridgeOffsetYears === 0 && Array.isArray(rawAllocations[y]) && rawAllocations[y].length === 12;
        if (!hasExistingStr && hasExistingRaw && !computedVec && !fallbackVec) {
          allocations[y] = rawAllocations[y].map((v) => fmtMoney0(v));
          if (totals[y] === undefined) {
            totals[y] = Math.round(rawAllocations[y].reduce((acc, v) => acc + toNumOrZero(v), 0) * 100) / 100;
          }
        } else if (!hasExistingStr) {
          const start = (y - 1) * 12;
          const nums = [];
          const strs = [];
          let sum = 0;
          for (let m = 0; m < 12; m++) {
            const gIdx = start + m;
            let rawNum = 0;
            if (computedVec && gIdx < computedVec.length) rawNum = toNumOrZero(computedVec[gIdx]);
            else if (fallbackVec && gIdx < fallbackVec.length) rawNum = toNumOrZero(fallbackVec[gIdx]);
            nums.push(rawNum);
            strs.push(fmtMoney0(rawNum));
            sum += rawNum;
          }
          rawAllocations[y] = nums;
          allocations[y] = strs;
          totals[y] = Math.round(sum * 100) / 100;
        }
        if (!Array.isArray(lockedCells[y])) lockedCells[y] = new Array(12).fill(false);
        if (!Array.isArray(monthlyBlocks[y])) monthlyBlocks[y] = Array.from({ length: 12 }, () => []);
      }

      const cashSched = itemRec || entry?.cashScheduleMode !== undefined
        ? extractOutgoingCashSchedule(itemRec || entry)
        : null;
      return {
        ...entry,
        ...(itemRec || entry?.fyVisibility ? { fyVisibility: extractOutgoingFyVisibility(itemRec || entry) } : {}),
        ...(cashSched ? cashSched : {}),
        allocations,
        rawAllocations,
        totals,
        lockedCells,
        monthlyBlocks,
      };
    });

  const nextOutHeaders = { ...(prevOut.headers || {}) };
  const nextOutFyLabels = { ...(prevOut.fyLabels || {}) };
  const nextOutFyStartYms = { ...(prevOut.fyStartYms || {}), ...horizonFyStartYms };
  const nextTxByMonth = { ...(prevOut.transactionsByMonth || {}) };
  const nextVatCashByMonth = { ...(prevOut.vatCashByMonth || {}) };
  const nextVatAccrualByMonth = { ...(prevOut.vatAccrualByMonth || {}) };
  const nextReconciledMonths = { ...(prevOut.reconciledMonths || {}) };

  const vatByYm = new Map();
  for (const vr of series.inputs?.vatPeriodActuals || []) {
    const ym = String(vr?.period_ym || "").trim();
    if (ym) vatByYm.set(ym, vr);
  }
  const txnsByYm = new Map();
  for (const t of series.inputs?.outgoingPeriodTransactions || []) {
    const ym = String(t?.period_ym || "").trim();
    if (!ym) continue;
    if (!txnsByYm.has(ym)) txnsByYm.set(ym, []);
    txnsByYm.get(ym).push(t);
  }

  for (let y = 1; y <= fyCount; y++) {
    const keepLegacy3y = y <= 3 && series.bridgeOffsetYears === 0;
    if (!keepLegacy3y || !Array.isArray(nextOutHeaders[y]) || nextOutHeaders[y].length < 12) {
      nextOutHeaders[y] = horizonHeaders[y];
    }
    if (!keepLegacy3y || !nextOutFyLabels[y]) {
      nextOutFyLabels[y] = horizonFyLabels[y];
    }
    const txYear =
      Array.isArray(nextTxByMonth[y]) && nextTxByMonth[y].length === 12
        ? nextTxByMonth[y].map((arr) => (Array.isArray(arr) ? arr : []))
        : Array.from({ length: 12 }, () => []);
    const cashYear =
      Array.isArray(nextVatCashByMonth[y]) && nextVatCashByMonth[y].length === 12
        ? [...nextVatCashByMonth[y]]
        : Array.from({ length: 12 }, () => fmtMoney0(0));
    const accYear =
      Array.isArray(nextVatAccrualByMonth[y]) && nextVatAccrualByMonth[y].length === 12
        ? [...nextVatAccrualByMonth[y]]
        : Array.from({ length: 12 }, () => fmtMoney0(0));
    const reconYear =
      Array.isArray(nextReconciledMonths[y]) && nextReconciledMonths[y].length === 12
        ? [...nextReconciledMonths[y]]
        : new Array(12).fill(false);

    const start = (y - 1) * 12;
    for (let m = 0; m < 12; m++) {
      const gIdx = start + m;
      const ym = calMonths[gIdx]?.ym || "";
      if (!ym) continue;
      const vr = vatByYm.get(ym);
      const tList = txnsByYm.get(ym);
      if (tList && tList.length > 0) {
        const sortedT = [...tList].sort((a, b) => (Number(a?.txn_index) || 0) - (Number(b?.txn_index) || 0));
        txYear[m] = sortedT.map((t) => normalizeOutgoingPeriodTransactionEntry(t)).filter(Boolean);
      }
      if (vr) {
        if (vr.is_reconciled) reconYear[m] = true;
        if (vr.cash_vat_actual !== null && vr.cash_vat_actual !== undefined && vr.cash_vat_actual !== "") {
          cashYear[m] = fmtMoney0(vr.cash_vat_actual);
        }
        if (vr.accrual_vat_actual !== null && vr.accrual_vat_actual !== undefined && vr.accrual_vat_actual !== "") {
          accYear[m] = fmtMoney0(vr.accrual_vat_actual);
        }
      }
    }

    nextTxByMonth[y] = txYear;
    nextVatCashByMonth[y] = cashYear;
    nextVatAccrualByMonth[y] = accYear;
    nextReconciledMonths[y] = reconYear;
  }

  const refNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const curYm = `${refNow.getUTCFullYear()}-${String(refNow.getUTCMonth() + 1).padStart(2, "0")}`;
  const curMonthEntry = series.fyCalendar?.monthByYm?.get(curYm);
  let currentOutgoingsYear;
  if (curMonthEntry && Number.isInteger(curMonthEntry.fyIndex) && curMonthEntry.fyIndex >= 1) {
    currentOutgoingsYear = Math.min(fyCount, curMonthEntry.fyIndex);
  } else if (calMonths.length > 0 && curYm < (calMonths[0]?.ym || "")) {
    currentOutgoingsYear = 1;
  } else if (calMonths.length > 0 && curYm > (calMonths[calMonths.length - 1]?.ym || "")) {
    currentOutgoingsYear = fyCount;
  } else {
    currentOutgoingsYear = Math.min(fyCount, Math.max(1, Number(prevOut.currentYear) || 1));
  }

  const prevMeta = baseKeyData.outgoingsMeta || {};
  const nextMeta = { ...prevMeta };
  const padFyArr = (existingArr, srcVecN, { isBool = false } = {}) => {
    const baseArr = Array.isArray(existingArr) ? existingArr.slice(0, fyCount) : [];
    const out = [];
    for (let fy = 0; fy < fyCount; fy++) {
      if (fy < 3 && series.bridgeOffsetYears === 0 && Array.isArray(baseArr[fy]) && baseArr[fy].length === 12) {
        out.push(baseArr[fy]);
        continue;
      }
      const start = fy * 12;
      const sl = [];
      for (let m = 0; m < 12; m++) {
        const val = srcVecN?.[start + m];
        if (isBool) sl.push(Boolean(val));
        else sl.push(val === null || val === undefined || val === "" ? 0 : toNumOrZero(val));
      }
      out.push(sl);
    }
    return out;
  };

  const r9ContrVec = outRes.R9 || [];
  const sDelRatioVec = calMonths.map((_, gIdx) => {
    const sd = toNumOrZero(outRes.R6?.[gIdx]);
    const snd = toNumOrZero(outRes.R7?.[gIdx]);
    return sd + snd > 0 ? sd / (sd + snd) : null;
  });

  nextMeta.salariesDel = isSenior ? [] : padFyArr(prevMeta.salariesDel, outRes.R6 || []);
  nextMeta.salariesNonDel = isSenior ? [] : padFyArr(prevMeta.salariesNonDel, outRes.R7 || []);
  nextMeta.salaryDelRatio = [];
  for (let fy = 0; fy < fyCount; fy++) {
    if (fy < 3 && series.bridgeOffsetYears === 0 && Array.isArray(prevMeta.salaryDelRatio?.[fy]) && prevMeta.salaryDelRatio[fy].length === 12) {
      nextMeta.salaryDelRatio.push(prevMeta.salaryDelRatio[fy]);
    } else {
      nextMeta.salaryDelRatio.push(sDelRatioVec.slice(fy * 12, fy * 12 + 12));
    }
  }
  nextMeta.directCostsAsContractors = padFyArr(prevMeta.directCostsAsContractors, r9ContrVec);
  nextMeta.makingUpCosBase = padFyArr(prevMeta.makingUpCosBase, outRes.R111 || []);
  nextMeta.makingUpCosBaseConf = padFyArr(prevMeta.makingUpCosBaseConf, outRes.R245 || []);
  nextMeta.makingUpCosHardZero = padFyArr(prevMeta.makingUpCosHardZero, outRes.R112HardZero || [], { isBool: true });
  if (!(Number(nextMeta.makingUpCosPct) > 0) && Number.isFinite(outRes.a112) && outRes.a112 > 0) {
    nextMeta.makingUpCosPct = outRes.a112;
  }
  const outResHasMakingUp = (Number(outRes.a112) || 0) > 0;
  const hasMakingUpCos = Number(nextMeta.makingUpCosPct) > 0 || outResHasMakingUp;
  nextMeta.makingUpCosDeliveryPct = outResHasMakingUp && Number.isFinite(outRes.del111)
    ? outRes.del111
    : (prevMeta.makingUpCosDeliveryPct !== undefined ? Number(prevMeta.makingUpCosDeliveryPct) : 1);
  nextMeta.makingUpCosVat = outResHasMakingUp && typeof outRes.row111VatYes === "boolean"
    ? (outRes.row111VatYes ? "Yes" : "No")
    : (prevMeta.makingUpCosVat || (hasMakingUpCos ? "Yes" : "No"));
  nextMeta.makingUpCosTiming = outResHasMakingUp && outRes.row111PayTiming
    ? outRes.row111PayTiming
    : (prevMeta.makingUpCosTiming || (hasMakingUpCos ? "Next" : "Curr"));
  nextMeta.makingUpCosInvTiming = outResHasMakingUp && outRes.row111InvTiming
    ? outRes.row111InvTiming
    : (prevMeta.makingUpCosInvTiming || "Curr");
  nextMeta.profitShareBaseDel = padFyArr(prevMeta.profitShareBaseDel, outRes.R235 || []);
  nextMeta.profitShareBaseNonDel = padFyArr(prevMeta.profitShareBaseNonDel, outRes.R236 || []);
  nextMeta.profitShareCash = padFyArr(null, outRes.profitShareCashByMonth || []);
  nextMeta.profitShareReleaseDel = padFyArr(null, outRes.profitShareReleaseDel || []);
  nextMeta.profitShareReleaseNonDel = padFyArr(null, outRes.profitShareReleaseNonDel || []);
  nextMeta.profitShareReleaseTotal = padFyArr(null, outRes.profitShareReleaseTotal || []);
  nextMeta.profitSharePayment = series.tenantKeyInfo?.profit_share_payment || prevMeta.profitSharePayment || "None";
  const resolvedSpreadMethod = String(
    series.tenantKeyInfo?.revenue_spread_method ||
    prevMeta.revenueSpreadMethod ||
    baseKeyData.revenueSpreadMethod ||
    baseKeyData.splitMethod ||
    "EvenByMonth"
  ).trim();
  nextMeta.revenueSpreadMethod = resolvedSpreadMethod;

  const prevNb = baseKeyData.nbtofind || {};
  const nextNbHeaders = { ...(prevNb.headers || {}) };
  const nextNbAlloc = { ...(prevNb.allocations || {}) };
  const nextNbTotals = { ...(prevNb.totalTargets || {}) };
  const nextNbDc = { ...(prevNb.directCosts || {}) };
  const nextNbDcTotals = { ...(prevNb.totalDirectCosts || {}) };
  const nextNbContrDc = { ...(prevNb.contractorDirectCosts || {}) };
  const nextNbPtDc = { ...(prevNb.passthroughDirectCosts || {}) };

  const nbScopeRows = series.scopes?.nb_to_find?.rowsByKey || {};
  const nbR18 = nbRes.R18 || nbScopeRows.R18 || [];
  const nbR23 = nbRes.R23 || nbScopeRows.R23 || [];
  const nbR23Contr = nbRes.R23_contractor || nbScopeRows.R23_contractor || [];
  const nbR23Pt = nbRes.R23_passthrough || nbScopeRows.R23_passthrough || [];

  for (let y = 1; y <= fyCount; y++) {
    const start = (y - 1) * 12;
    if (series.bridgeOffsetYears !== 0 || !Array.isArray(nextNbHeaders[y]) || nextNbHeaders[y].length < 12) {
      nextNbHeaders[y] = horizonHeaders[y];
    }
    const keepLegacy = y <= 3 && series.bridgeOffsetYears === 0;
    if (!keepLegacy || !Array.isArray(nextNbAlloc[y]) || nextNbAlloc[y].length < 12) {
      const vals = [];
      let sum = 0;
      for (let m = 0; m < 12; m++) {
        const v = toNumOrZero(nbR18?.[start + m]);
        vals.push(fmtMoney0(v));
        sum += v;
      }
      nextNbAlloc[y] = vals;
      nextNbTotals[y] = sum;
    }
    if (!keepLegacy || !Array.isArray(nextNbDc[y]) || nextNbDc[y].length < 12) {
      const dcs = [];
      let dSum = 0;
      for (let m = 0; m < 12; m++) {
        const v = toNumOrZero(nbR23?.[start + m]);
        dcs.push(fmtMoney0(v));
        dSum += v;
      }
      nextNbDc[y] = dcs;
      nextNbDcTotals[y] = dSum;
    }
    if (nbR23Contr.length >= start + 12) nextNbContrDc[y] = Array.from({ length: 12 }, (_, m) => fmtMoney0(toNumOrZero(nbR23Contr[start + m])));
    if (nbR23Pt.length >= start + 12) nextNbPtDc[y] = Array.from({ length: 12 }, (_, m) => fmtMoney0(toNumOrZero(nbR23Pt[start + m])));
  }

  let nextSalaries = baseKeyData.salaries;
  if (!isSenior && nextSalaries && Array.isArray(nextSalaries.staff)) {
    const empById = new Map();
    const empByName = new Map();
    for (const eb of salRes.employeeBreakdowns || []) {
      if (eb?.id) empById.set(String(eb.id), eb);
      if (eb?.employeeName) empByName.set(String(eb.employeeName).trim().toLowerCase(), eb);
    }
    const fyHeaders = {};
    for (let y = 1; y <= fyCount; y++) {
      fyHeaders[`fy${y}`] = nextSalaries.fyHeaders?.[`fy${y}`] || horizonHeaders[y];
    }
    const staff = nextSalaries.staff.map((st) => {
      const eb =
        (st?.employeeUuid && empById.get(String(st.employeeUuid))) ||
        (st?.id && empById.get(String(st.id))) ||
        empByName.get(String(st?.name || "").trim().toLowerCase());
      const fyData = { ...(st.fyData || {}) };
      for (let y = 1; y <= fyCount; y++) {
        const k = `fy${y}`;
        if (y <= 3 && series.bridgeOffsetYears === 0 && fyData[k]?.months) continue;
        const start = (y - 1) * 12;
        const months = [];
        let total = 0;
        for (let m = 0; m < 12; m++) {
          const ebM = eb?.months?.[start + m];
          const eff = ebM?.effective || ebM;
          const v = eff
            ? toNumOrZero(eff.salary) + toNumOrZero(eff.er_nic) + toNumOrZero(eff.er_pension)
            : 0;
          months.push(Math.round(v * 100) / 100);
          total += v;
        }
        fyData[k] = { months, total: Math.round(total * 100) / 100 };
      }
      return { ...st, fyData };
    });
    nextSalaries = { ...nextSalaries, fyHeaders, staff };
  }

  const tki = series.tenantKeyInfo || {};
  const corpTaxRaw = Number(tki?.key_info_extra?.corpTaxRate);
  const resolvedCorpTax = Number.isFinite(corpTaxRaw) && corpTaxRaw >= 0 && corpTaxRaw <= 1 ? corpTaxRaw : 0.25;
  const rawCashTaxArr =
    series.scopes?.performance?.taxRateCashByFy ||
    series.result?.inputs?.performanceMeta?.taxRateCashByFy ||
    null;
  const taxRateCashByFy = Array.isArray(rawCashTaxArr) && rawCashTaxArr.length > 0
    ? Array.from({ length: fyCount }, (_, fy) => {
        const v = Number(rawCashTaxArr[Math.min(fy, rawCashTaxArr.length - 1)]);
        return Number.isFinite(v) && v >= 0 && v <= 1 ? v : (Number.isFinite(corpTaxRaw) && corpTaxRaw >= 0 && corpTaxRaw <= 1 ? corpTaxRaw : 0.2);
      })
    : null;
  const taxMeta = {
    vatRate: Number.isFinite(Number(tki.vat_rate)) ? Number(tki.vat_rate) : 0.2,
    vatLagMonths: 2,
    vatQuarters: String(tki.vat_quarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim(),
    vatPaymentScheme: String(tki.vat_payment_scheme || "Accrual").trim(),
    taxPaymentMethod: String(tki.tax_payment_method || "Standard").trim(),
    corpTaxRate: resolvedCorpTax,
    ...(taxRateCashByFy ? { taxRateCashByFy } : {}),
    corpTaxPaymentMonthOffset: 9,
  };

  return {
    ...baseKeyData,
    _horizonV: 4,
    revenueSpreadMethod: resolvedSpreadMethod,
    horizon: {
      fyCount,
      fyStartIso: series.fyStartIso || series.fyCalendar?.fyStartIso || null,
      fyLabels: Array.from({ length: fyCount }, (_, fy) => ({
        fyIndex: fy,
        fyNumber: fy + 1,
        label: horizonFyLabels[fy + 1],
        rangeLabel: `${horizonHeaders[fy + 1]?.[0] || ""} – ${horizonHeaders[fy + 1]?.[11] || ""}`,
      })),
    },
    taxMeta,
    outgoingsMeta: nextMeta,
    salaries: nextSalaries,
    outgoings: {
      ...prevOut,
      headers: nextOutHeaders,
      monthYms: horizonYms,
      fyStartYms: nextOutFyStartYms,
      currentYear: currentOutgoingsYear,
      fyLabels: nextOutFyLabels,
      contractors: extendOutgoingsList(prevOut.contractors),
      dividends: isSenior ? prevOut.dividends : extendOutgoingsList(prevOut.dividends),
      expenses: extendOutgoingsList(prevOut.expenses),
      transactionsByMonth: nextTxByMonth,
      vatCashByMonth: nextVatCashByMonth,
      vatAccrualByMonth: nextVatAccrualByMonth,
      reconciledMonths: nextReconciledMonths,
    },
    nbtofind: {
      ...prevNb,
      headers: nextNbHeaders,
      monthYms: horizonYms,
      currentYear: currentOutgoingsYear,
      allocations: nextNbAlloc,
      monthlyAllocations: nextNbAlloc[currentOutgoingsYear] || prevNb.monthlyAllocations || [],
      totalTargets: nextNbTotals,
      directCosts: nextNbDc,
      monthlyDirectCosts: nextNbDc[currentOutgoingsYear] || prevNb.monthlyDirectCosts || [],
      totalDirectCosts: nextNbDcTotals,
      ...(Object.keys(nextNbContrDc).length > 0 ? { contractorDirectCosts: nextNbContrDc } : {}),
      ...(Object.keys(nextNbPtDc).length > 0 ? { passthroughDirectCosts: nextNbPtDc } : {}),
      directContractorCostsPct: nbRes.directContractorCostsPct ?? prevNb.directContractorCostsPct,
      directPassthroughCostsPct: nbRes.directPassthroughCostsPct ?? prevNb.directPassthroughCostsPct,
    },
  };
}

/**
 * Extends a 3-FY `getSalariesData` payload across the full continuous multi-FY
 * horizon (`series.fyCount * 12` months) using `series.salariesResult`.
 * Existing bridge months are preserved verbatim; extra historical/future horizon
 * months are synthesized cleanly from `monthlyRollups` and `employeeBreakdowns`.
 */
export function extendSalariesDataFromSeries(series, baseSalariesData) {
  if (!series || !baseSalariesData || !Array.isArray(baseSalariesData.months)) {
    return baseSalariesData;
  }

  const fyCount = Math.max(3, Number(series.fyCount) || 3);
  const totalMonths = fyCount * 12;
  const calMonths = Array.isArray(series.fyCalendar?.months) ? series.fyCalendar.months : [];
  const bridgeOffsetYears = Number(series.bridgeOffsetYears) || 0;

  if (
    calMonths.length < totalMonths ||
    (fyCount <= 3 && bridgeOffsetYears === 0 && baseSalariesData.months.length >= 36)
  ) {
    return baseSalariesData;
  }

  const horizonFyLabels = {};
  for (let y = 1; y <= fyCount; y++) {
    const start = (y - 1) * 12;
    const yms12 = [];
    for (let m = 0; m < 12; m++) {
      yms12.push(calMonths[start + m]?.ym || "");
    }
    horizonFyLabels[y] = deriveFyShortLabel_(yms12, y);
  }

  const baseByYm = new Map();
  for (const mObj of baseSalariesData.months) {
    if (mObj?.isoMonth) baseByYm.set(String(mObj.isoMonth), mObj);
  }

  const sampleStr = String(
    baseSalariesData.months[0]?.summary?.totalLeavingBankPayroll ||
      baseSalariesData.months[0]?.colTotals?.all?.[0] ||
      ""
  );
  const ccy = sampleStr.includes("€") ? "€" : sampleStr.includes("$") ? "$" : "£";
  const sep = ccy === "€" ? "." : ",";
  const fmt2 = (val) => formatCurrencyString(Math.round(toNumOrZero(val) * 100) / 100, 2, ccy, sep);
  const r2 = (val) => Math.round(toNumOrZero(val) * 100) / 100;

  const salRes = series.salariesResult || {};
  const rollups = Array.isArray(salRes.monthlyRollups) ? salRes.monthlyRollups : [];
  const ebById = new Map();
  const ebByName = new Map();
  for (const eb of salRes.employeeBreakdowns || []) {
    if (eb?.id) ebById.set(String(eb.id), eb);
    if (eb?.employeeName) ebByName.set(String(eb.employeeName).trim().toLowerCase(), eb);
  }

  const baseEmployees = Array.isArray(baseSalariesData.employees) ? baseSalariesData.employees : [];
  const SAL_KEYS = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
  const buildTotalsVec = (obj) => SAL_KEYS.map((k) => r2(obj?.[k]));
  const calcNetPay = (vec) => r2(vec[0] - vec[1] - vec[3] - vec[4] - vec[6]);

  const extendedMonths = [];
  for (let gIdx = 0; gIdx < totalMonths; gIdx++) {
    const ym = String(calMonths[gIdx]?.ym || "").trim();
    const fyIndex = Math.floor(gIdx / 12);
    const fyLabel = horizonFyLabels[fyIndex + 1] || `FY${fyIndex + 1}`;

    if (ym && baseByYm.has(ym)) {
      extendedMonths.push({
        ...baseByYm.get(ym),
        monthIndex: extendedMonths.length,
        fyIndex,
        fyLabel,
      });
      continue;
    }

    const monthLabel = formatYmShortLabel_(ym);
    const rollup = rollups[gIdx] || {};
    const employeeAmounts = [];

    for (let i = 0; i < baseEmployees.length; i++) {
      const emp = baseEmployees[i];
      if (!emp || !emp.name) continue;
      const eb =
        (emp.employeeUuid && ebById.get(String(emp.employeeUuid))) ||
        ebByName.get(String(emp.name).trim().toLowerCase()) ||
        null;
      const ebM = eb?.months?.[gIdx] || null;
      const eff = ebM?.effective || {};
      const fc = ebM?.forecast || {};

      const salary = r2(eff.salary);
      const eeNic = r2(eff.ee_nic);
      const erNic = r2(eff.er_nic);
      const studentLoan = r2(eff.student_loan);
      const eePension = r2(eff.ee_pension);
      const erPension = r2(eff.er_pension);
      const paye = r2(eff.paye);
      const hasAny =
        Math.abs(salary) >= 0.005 ||
        Math.abs(erNic) >= 0.005 ||
        Math.abs(erPension) >= 0.005 ||
        Math.abs(paye) >= 0.005;
      const netPayment = hasAny ? r2(salary - eeNic - studentLoan - eePension - paye) : 0;

      employeeAmounts.push({
        employeeIndex: i,
        sheetRow: emp.sheetRow ?? null,
        employeeUuid: emp.employeeUuid || null,
        name: emp.name,
        role: emp.role || "",
        deliveryPct: emp.deliveryPct || "0%",
        isSystemCommissionRow: Boolean(emp.isSystemCommissionRow),
        isActual: false,
        isForecastOverride: false,
        isManualForecastOverride: false,
        hasPlannedIncrease: Boolean(fc.hasSalaryIncrease),
        plannedIncreaseRuleCount: Array.isArray(fc.appliedIncreaseRules) ? fc.appliedIncreaseRules.length : 0,
        plannedIncreaseFteSalary: fc.effectiveFteSalary ?? null,
        hasTemporaryAdjustment: Boolean(fc.hasTemporaryAdjustment),
        temporaryAdjustmentSummary: fc.phaseSummary || "",
        temporaryAdjustmentTypes: Array.isArray(fc.activeAdjustmentTypes) ? fc.activeAdjustmentTypes : [],
        temporaryAdjustmentIds: Array.isArray(fc.activeAdjustmentIds) ? fc.activeAdjustmentIds : [],
        statutoryRecoveryAmount: r2(fc.statutoryRecoveryAmount),
        hasOneOffBonus: false,
        bonusAmount: 0,
        bonusFormatted: "",
        bonusItems: [],
        hasCommissionForecast: false,
        commissionAmount: 0,
        commissionFormatted: "",
        commissionItems: [],
        type: "forecast",
        salary: hasAny ? fmt2(salary) : "",
        eeNic: hasAny ? fmt2(eeNic) : "",
        erNic: hasAny ? fmt2(erNic) : "",
        studentLoan: hasAny ? fmt2(studentLoan) : "",
        eePension: hasAny ? fmt2(eePension) : "",
        erPension: hasAny ? fmt2(erPension) : "",
        paye: hasAny ? fmt2(paye) : "",
        netPayment: hasAny ? fmt2(netPayment) : "",
        numeric: {
          salary,
          eeNic,
          erNic,
          studentLoan,
          eePension,
          erPension,
          paye,
          netPayment,
        },
      });
    }

    const colTotalsNum = {
      all: buildTotalsVec(rollup.totals),
      delivery: buildTotalsVec(rollup.deliveryTotals),
      nonDelivery: buildTotalsVec(rollup.nonDeliveryTotals),
    };
    const colTotals = {
      all: colTotalsNum.all.map(fmt2),
      delivery: colTotalsNum.delivery.map(fmt2),
      nonDelivery: colTotalsNum.nonDelivery.map(fmt2),
    };
    const netPaymentTotalsNum = {
      all: calcNetPay(colTotalsNum.all),
      delivery: calcNetPay(colTotalsNum.delivery),
      nonDelivery: calcNetPay(colTotalsNum.nonDelivery),
    };
    const netPaymentTotals = {
      all: fmt2(netPaymentTotalsNum.all),
      delivery: fmt2(netPaymentTotalsNum.delivery),
      nonDelivery: fmt2(netPaymentTotalsNum.nonDelivery),
    };
    const summaryNum = {
      totalCostBeforeEA: r2(rollup.grossStaffCost),
      employmentAllowanceBf: r2(rollup.eaAvailable),
      employmentAllowanceUsage: r2(rollup.eaClaimed),
      adjustedErNic: r2(rollup.erNicPayable),
      totalDeliveryStaffCostPostEA: r2(rollup.netDeliveryStaffCost),
      totalNonDeliveryStaffCostPostEA: r2(rollup.netNonDeliveryStaffCost),
      statutoryRecovery: r2(rollup.statutoryRecoveryClaimed),
      totalDueHmrc: r2(rollup.hmrcPayable),
      totalLeavingBankPayroll: r2(rollup.netPayCash),
      totalLeavingBankHmrc: r2(rollup.hmrcCash),
      totalLeavingBankPension: r2(rollup.pensionCash),
      totalLeavingBankMonth: r2(rollup.totalSalariesCash),
    };
    const summary = {
      totalCostBeforeEA: fmt2(summaryNum.totalCostBeforeEA),
      employmentAllowanceBf: fmt2(summaryNum.employmentAllowanceBf),
      employmentAllowanceUsage: fmt2(summaryNum.employmentAllowanceUsage),
      adjustedErNic: fmt2(summaryNum.adjustedErNic),
      totalDeliveryStaffCostPostEA: fmt2(summaryNum.totalDeliveryStaffCostPostEA),
      totalNonDeliveryStaffCostPostEA: fmt2(summaryNum.totalNonDeliveryStaffCostPostEA),
      statutoryRecovery: fmt2(summaryNum.statutoryRecovery),
      totalDueHmrc: fmt2(summaryNum.totalDueHmrc),
      totalLeavingBankPayroll: fmt2(summaryNum.totalLeavingBankPayroll),
      totalLeavingBankHmrc: fmt2(summaryNum.totalLeavingBankHmrc),
      totalLeavingBankPension: fmt2(summaryNum.totalLeavingBankPension),
      totalLeavingBankMonth: fmt2(summaryNum.totalLeavingBankMonth),
    };
    const psRel = r2(series.outgoingsResult?.profitShareReleaseTotal?.[gIdx]);

    extendedMonths.push({
      monthIndex: extendedMonths.length,
      fyIndex,
      fyLabel,
      label: monthLabel,
      isoMonth: ym,
      rawHeader: monthLabel,
      isExtendedHorizonMonth: true,
      isActualMonth: false,
      hasForecastOverrides: false,
      colTotals,
      colTotalsNum,
      netPaymentTotals,
      netPaymentTotalsNum,
      summary,
      summaryNum,
      oneOffBonusSummary: {
        totalAmount: 0,
        formattedTotal: fmt2(0),
        employeeCount: 0,
        itemCount: 0,
      },
      eaActualMeta: {
        isActual: Boolean(rollup.eaClaimedIsActual),
        amount: rollup.eaClaimedIsActual ? r2(rollup.eaClaimed) : null,
        source: rollup.eaActualSource || "",
        updatedAt: "",
      },
      statutoryRecoveryMeta: {
        isActual: Boolean(rollup.statutoryRecoveryIsActual),
        amount: rollup.statutoryRecoveryIsActual ? r2(rollup.statutoryRecoveryClaimed) : null,
        claimedAmount: r2(rollup.statutoryRecoveryClaimed),
        modelledAmount: r2(rollup.statutoryRecoveryModelled),
        deliveryAmount: r2(rollup.deliveryStatutoryRecovery),
        nonDeliveryAmount: r2(rollup.nonDeliveryStatutoryRecovery),
        source: rollup.statutoryRecoveryActualSource || "",
        updatedAt: "",
      },
      ...(Math.abs(psRel) >= 0.005 ? { profitShare: { releasedInMonth: psRel } } : {}),
      employeeAmounts,
    });
  }

  const origDefaultYm = baseSalariesData.months[Number(baseSalariesData.defaultMonthIndex) || 0]?.isoMonth || "";
  const mappedDefaultIdx = origDefaultYm
    ? extendedMonths.findIndex((m) => m?.isoMonth === origDefaultYm)
    : -1;
  const nextDefaultMonthIndex = mappedDefaultIdx >= 0 ? mappedDefaultIdx : 0;

  return {
    ...baseSalariesData,
    months: extendedMonths,
    defaultMonthIndex: nextDefaultMonthIndex,
    horizonFyCount: fyCount,
  };
}
