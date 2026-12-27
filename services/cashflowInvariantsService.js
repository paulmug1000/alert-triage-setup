// @ts-check
/**
 * ============================================================================
 * CASHFLOW INVARIANTS & COMPILER VERIFIER (`services/cashflowInvariantsService.js`)
 * ============================================================================
 * Shared L10 live verifier invoked by:
 *   - `scripts/verify-stage-live-fleet.mjs` (`npm run verify:stage:live`)
 *   - `services/systemHealthWatchdog.js` (`collectAndPersistSystemIntegrityTelemetry`)
 *
 * Strictly 100% read-only, zero Google Sheets API calls, server-only.
 * Verifies:
 *   A. Every active `timing_shift` schedule has >= 2 active legs summing to £0.00.
 *   B. Compiler coverage & evaluation equivalence: every meaningful row in
 *      `pulse_cash_adjustments` on composable rows is backed by
 *      `pulse_cash_adjustment_items` (or `pulse_tax_bills`), and re-compiling
 *      all covered pairs in memory matches `calcResult.cash.rows` across every
 *      horizon month (0 stale/uncompiled cells).
 *   C. Multi-FY accounting & roll-forward identities across ALL horizon months:
 *        - Primary:   sum(R5..R31 excl R23) === R32
 *                     R4 + R32 === R34
 *                     R36 (when numeric) - R34 === R37
 *                     R4[m] === (R36[m-1] ?? R34[m-1])
 *        - Secondary: sum(R46..R73 excl R65) === R74
 *                     R45 + R74 === R76
 *                     R45[m] === (R36[m-1] ?? R76[m-1])
 *        - Plus persisted `pulse_cashflow_lines` row checks (when provided).
 * ============================================================================
 */

import {
  CASH_COMPOSABLE_CATEGORIES,
  YM_RE,
  round2,
  resolveComposableCategoryMeta,
  compileCategoryMonthProjection,
} from "./cashAdjustmentsCompiler.js";
import { checkCashAdjustmentsSchemaStatus } from "./cashAdjustmentsSchemaStatus.js";
import { checkTaxBillsSchemaStatus } from "./taxBillsSchemaStatus.js";
import { computeExpectedCashAdjustmentsForTaxType } from "./taxBillsService.js";
import {
  fetchPaginatedMetricSeriesByScopes,
  loadPureRelationalInputs,
  runPureRelationalCalculation,
} from "./calcEngine/pureRelationalCalcEngine.js";
import { computeDualFyCalendars, computeFyCalendar } from "./tenantKeyInfoService.js";
import { computeCashBasisSeries } from "../utils/cashflowHorizonAndBasisHelper.js";
import { computeNbToFindCashflowSeries } from "./calcEngine/nbCashSeriesCalc.js";
import {
  compileWeeklyCashflowModel,
  computeHighConfidencePipelineByYm,
  getTodayLondonYmd,
} from "./weeklyCashflowEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/cashflowInvariantsService.js must never run in browser code."
  );
}

/** @type {Set<number>} */
const COMPOSABLE_ROW_NUMS_SET = new Set(
  CASH_COMPOSABLE_CATEGORIES.flatMap((c) => [c.primaryAdjRow, c.secondaryAdjRow])
);

function isNumericValue_(val) {
  if (val === "" || val === null || val === undefined) return false;
  if (typeof val === "number") return Number.isFinite(val);
  const s = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!s) return false;
  return Number.isFinite(Number(s));
}

function toNum_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (val === "" || val === null || val === undefined) return 0;
  const s = String(val).replace(/[£$€,\s]/g, "").trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function hasMeaningfulCashAdjValue_(adj) {
  if (!adj || typeof adj !== "object") return false;
  const f = String(adj.formula || "").trim();
  const semF = String(adj.semantic_formula || "").trim();
  if (f.startsWith("=") || semF.startsWith("=")) return true;
  if (isNumericValue_(adj.numeric_value) && Math.abs(toNum_(adj.numeric_value)) > 0.004) return true;
  if (isNumericValue_(adj.raw_value) && Math.abs(toNum_(adj.raw_value)) > 0.004) return true;
  return false;
}

function buildCalendarsForClient_(inputs, calcResult) {
  const tki = inputs?.tenantKeyInfo || {};
  let dual = null;
  if (tki?.fy_start_date) {
    try {
      dual = computeDualFyCalendars(tki);
    } catch {
      dual = null;
    }
  }
  const fyCalendar =
    calcResult?.fyCalendar ||
    dual?.pulseFyCalendar ||
    (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: Math.max(3, Number(tki?.fy_count) || 3) }) : null);
  const bridgeFyCalendar = dual?.bridgeFyCalendar || fyCalendar;
  const bridgeOffsetYears = Number(dual?.bridgeOffsetYears) || 0;
  return {
    fyCalendar,
    bridgeFyCalendar,
    windowOffsetMonths: bridgeOffsetYears * 12,
  };
}

function buildYmToColIdx_(cal, maxCols) {
  const map = new Map();
  const months = Array.isArray(cal?.months) ? cal.months : [];
  for (let i = 0; i < Math.min(maxCols, months.length); i++) {
    if (months[i]?.ym) map.set(months[i].ym, i + 1);
  }
  return map;
}

/**
 * @param {any} supabase
 * @param {string} table
 * @param {string} selectCols
 * @param {string} clientId
 * @param {((q: any) => any) | null} [filterFn]
 */
async function fetchPagedByClient_(supabase, table, selectCols, clientId, filterFn = null) {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    let q = supabase
      .from(table)
      .select(selectCols)
      .eq("client_id", clientId);
    if (typeof filterFn === "function") q = filterFn(q);
    const { data, error } = await q
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE) break;
  }
  return rows;
}

/**
 * Read-only invariant Check D: verifies that the 13-week weekly cashflow engine
 * reproduces the canonical Monthly Cashflow closing balance (`<= tolerance`) at
 * every calendar month-end inside the 91-day window across all 5 scenarios
 * (`confirmed`, `weighted`, `high_prob`, `full_plan_weighted`, `full_plan_high_prob`)
 * AND satisfies exact `Admin === Senior (Restricted)` parity on `weighted`.
 *
 * @param {object} [params]
 * @param {string} [params.clientName]
 * @param {any} [params.inputs]
 * @param {any} [params.calcResult]
 * @param {any[]} [params.cashAdjustmentItems]
 * @param {string} [params.todayYmd]
 * @param {number} [params.tolerance]
 * @param {number} [params.maxViolations]
 * @param {any} [params._weeklyModelsOverride]
 */
export function verifyWeeklyMonthlyCashflowParity({
  clientName = "",
  inputs = null,
  calcResult = null,
  cashAdjustmentItems = [],
  todayYmd = "",
  tolerance = 0.01,
  maxViolations = 15,
  _weeklyModelsOverride = null,
} = {}) {
  /** @type {string[]} */
  const violations = [];
  const label = clientName || String(inputs?.clientName || inputs?.clientId || "unknown");
  const push = (msg) => {
    if (violations.length < maxViolations) violations.push(msg);
  };
  if (!inputs || !calcResult?.cashResult?.rows) {
    return { ok: true, violations: [], checkedMonthEnds: 0, checkedScenarios: 0 };
  }

  const startYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(todayYmd || ""))
    ? String(todayYmd)
    : getTodayLondonYmd();
  const startMs = Date.UTC(
    Number(startYmd.slice(0, 4)),
    Number(startYmd.slice(5, 7)) - 1,
    Number(startYmd.slice(8, 10))
  );
  const MS_PER_DAY = 86_400_000;
  const endYmd = new Date(startMs + 90 * MS_PER_DAY).toISOString().slice(0, 10);

  const { fyCalendar } = buildCalendarsForClient_(inputs, calcResult);
  const calMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  if (calMonths.length === 0) {
    return { ok: true, violations: [], checkedMonthEnds: 0, checkedScenarios: 0 };
  }

  const cashRowsMap = calcResult.cashResult.rows;
  const ymToIdx = new Map();
  calMonths.forEach((m, i) => {
    if (m?.ym) ymToIdx.set(String(m.ym).trim(), i);
  });

  // Identify every calendar month-end inside [startYmd .. endYmd]
  /** @type {{ ym: string, monthEndYmd: string }[]} */
  const monthEndsInWindow = [];
  const seenYms = new Set();
  for (let d = 0; d < 91; d++) {
    const dt = new Date(startMs + d * MS_PER_DAY);
    const ym = dt.toISOString().slice(0, 7);
    if (seenYms.has(ym)) continue;
    seenYms.add(ym);
    const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
    const monthEndYmd = `${ym}-${String(lastDay).padStart(2, "0")}`;
    if (monthEndYmd >= startYmd && monthEndYmd <= endYmd && ymToIdx.has(ym)) {
      monthEndsInWindow.push({ ym, monthEndYmd });
    }
  }
  if (monthEndsInWindow.length === 0) {
    return { ok: true, violations: [], checkedMonthEnds: 0, checkedScenarios: 0 };
  }

  // Synthesize monthlyCashflowSeries from calcResult.cashResult.rows (never coerce blank R36)
  /** @type {any[]} */
  const monthlyCashflowSeries = [];
  for (let r = 4; r <= 76; r++) {
    const mk = `R${r}`;
    const arr = Array.isArray(cashRowsMap[mk]) ? cashRowsMap[mk] : [];
    for (let m = 0; m < calMonths.length; m++) {
      const ym = String(calMonths[m]?.ym || "").trim();
      if (!ym) continue;
      const v = arr[m];
      if (v === "" || v === null || v === undefined) continue;
      const num = Number(v);
      if (!Number.isFinite(num)) continue;
      monthlyCashflowSeries.push({
        metric_key: mk,
        row_index: r,
        period_ym: ym,
        numeric_value: num,
      });
    }
  }

  const nbCashSeries =
    calcResult.nbCashResult ||
    (calcResult.nbToFindResult && calcResult.outgoingsResult && calcResult.calcsRollups
      ? computeNbToFindCashflowSeries({
          fyCalendar,
          fyCount: fyCalendar?.fyCount || Math.max(3, Math.ceil(calMonths.length / 12)),
          tenantKeyInfo: inputs.tenantKeyInfo || {},
          nbToFindResult: calcResult.nbToFindResult,
          outgoingsResult: calcResult.outgoingsResult,
          calcsRollups: calcResult.calcsRollups,
          performanceResult: calcResult.performanceResult,
        })
      : null);

  const tki = inputs.tenantKeyInfo || {};
  const vatRate = Number.isFinite(Number(tki.vat_rate)) ? Number(tki.vat_rate) : 0.2;
  const isTransfersMode = String(tki.tax_payment_method || "Standard")
    .trim()
    .toLowerCase()
    .startsWith("transfer");
  const activeAdjItems = (Array.isArray(cashAdjustmentItems) ? cashAdjustmentItems : []).filter(
    (it) => it && it.is_active !== false
  );

  const hpByYm = computeHighConfidencePipelineByYm({
    jobs: inputs.jobs || [],
    invoices: inputs.invoices || [],
    jobExpenses: inputs.expenses || [],
    retainerPeriods: inputs.retainerPeriods || [],
    retainerSeries: inputs.retainerSeries || [],
    paymentTranches: inputs.paymentTranches || [],
    tenantKeyInfo: tki,
    vatRate,
    fyCalendar,
    asOfDate: startYmd,
  });

  // Build rolling window including anchor month (previous month) for R36 actual closing override
  const startYm = startYmd.slice(0, 7);
  const startIdx = ymToIdx.get(startYm);
  const windowYms = [...seenYms].sort().filter((ym) => ymToIdx.has(ym));
  const rollingYms =
    startIdx !== undefined && startIdx > 0 && calMonths[startIdx - 1]?.ym
      ? [String(calMonths[startIdx - 1].ym), ...windowYms]
      : [...windowYms];
  const anchorIdx = ymToIdx.get(rollingYms[0]);
  const hasActualClosingForLatest = Boolean(
    rollingYms[0] !== startYm &&
      anchorIdx !== undefined &&
      isNumericValue_(cashRowsMap.R36?.[anchorIdx]) &&
      Math.abs(toNum_(cashRowsMap.R36?.[anchorIdx])) > 0.01
  );

  const exclOpeningNums = rollingYms.map((ym) => toNum_(cashRowsMap.R4?.[ymToIdx.get(ym)]));
  const exclNetNums = rollingYms.map((ym) => toNum_(cashRowsMap.R32?.[ymToIdx.get(ym)]));
  const exclClosingNums = rollingYms.map((ym, i) =>
    i === 0 && hasActualClosingForLatest
      ? toNum_(cashRowsMap.R36?.[ymToIdx.get(ym)])
      : toNum_(cashRowsMap.R34?.[ymToIdx.get(ym)])
  );
  const inclOpeningNums = rollingYms.map((ym) => toNum_(cashRowsMap.R45?.[ymToIdx.get(ym)]));
  const inclNetNums = rollingYms.map((ym) => toNum_(cashRowsMap.R74?.[ymToIdx.get(ym)]));
  const inclClosingNums = rollingYms.map((ym, i) =>
    i === 0 && hasActualClosingForLatest
      ? toNum_(cashRowsMap.R36?.[ymToIdx.get(ym)])
      : toNum_(cashRowsMap.R76?.[ymToIdx.get(ym)])
  );

  const reconPinnedPairs = new Set();
  for (const adj of activeAdjItems) {
    if (String(adj.effect_mode || "").trim().toLowerCase() === "recon_pin") {
      reconPinnedPairs.add(`${String(adj.target_row_key || "")}::${String(adj.period_ym || "")}`);
    }
  }
  /** @type {Record<string, Record<string, any[]>>} */
  const adjustmentItemsByMonth = Object.create(null);
  for (const adj of activeAdjItems) {
    const ym = String(adj.period_ym || "").trim();
    const key = String(adj.target_row_key || "").trim();
    if (!ym || !key) continue;
    const mode = String(adj.effect_mode || "delta").trim().toLowerCase();
    const supersededByRecon = mode !== "recon_pin" && reconPinnedPairs.has(`${key}::${ym}`);
    if (!adjustmentItemsByMonth[ym]) adjustmentItemsByMonth[ym] = Object.create(null);
    if (!adjustmentItemsByMonth[ym][key]) adjustmentItemsByMonth[ym][key] = [];
    adjustmentItemsByMonth[ym][key].push({
      amount: toNum_(adj.amount),
      effectMode: mode,
      pipelineScope: String(adj.pipeline_scope || "both").trim().toLowerCase(),
      isActive: true,
      supersededByRecon,
    });
  }

  const getWeeklyBalanceAtDate_ = (model, targetYmd) => {
    let bal = round2(Number(model?.summary?.openingBalance ?? model?.openingBalance) || 0);
    for (const w of model?.weeks || []) {
      for (const it of w?.items || []) {
        if (it?.dateYmd && it.dateYmd <= targetYmd) {
          bal = round2(bal + (Number(it.amount) || 0));
        }
      }
    }
    return bal;
  };

  const baseArgs = {
    todayYmd: startYmd,
    openingBalance: 0,
    isTransfersMode,
    vatRate,
    defaultDaysToPay: Number.isFinite(Number(tki.default_days_to_pay)) ? Number(tki.default_days_to_pay) : 30,
    paymentDayProfile: tki?.key_info_extra?.paymentDayProfile || {},
    jobs: inputs.jobs || [],
    invoices: inputs.invoices || [],
    jobExpenses: inputs.expenses || [],
    contractorEntries: inputs.contractorEntries || [],
    paymentTranches: inputs.paymentTranches || [],
    outgoingItems: inputs.outgoingItems || [],
    outgoingPeriodTransactions: inputs.outgoingPeriodTransactions || [],
    fyCalendar,
    cashAdjustmentItems: activeAdjItems,
    monthlyCashflowSeries,
    nbCashSeries,
    tenantKeyInfo: tki,
    retainerPeriods: inputs.retainerPeriods || [],
    retainerSeries: inputs.retainerSeries || [],
    highConfidencePipelineByYm: hpByYm,
    asOfDate: startYmd,
  };

  const scenarios = [
    { weeklyBasis: "confirmed", monthlyBasis: "confirmed", pipeSub: "weighted" },
    { weeklyBasis: "weighted", monthlyBasis: "weighted", pipeSub: "weighted" },
    { weeklyBasis: "high_prob", monthlyBasis: "high_prob", pipeSub: "high_prob" },
    { weeklyBasis: "full_plan_weighted", monthlyBasis: "full_plan", pipeSub: "weighted" },
    { weeklyBasis: "full_plan_high_prob", monthlyBasis: "full_plan_high_prob", pipeSub: "high_prob" },
  ];

  let adminWeighted = null;
  for (const sc of scenarios) {
    const weeklyModel =
      _weeklyModelsOverride?.[sc.weeklyBasis] ||
      compileWeeklyCashflowModel({ ...baseArgs, basisKey: sc.weeklyBasis, isSeniorUser: false });
    if (sc.weeklyBasis === "weighted") adminWeighted = weeklyModel;

    const monthlySeries = computeCashBasisSeries({
      slicedData: {
        rollingMonthKeys: rollingYms,
        treasuryMeta: { highConfidencePipelineByYm: hpByYm },
        nbCashSeries,
        adjustmentItemsByMonth,
      },
      basisKey: sc.monthlyBasis,
      pipelineBasisKey: sc.pipeSub,
      exclOpeningNums,
      exclNetNums,
      exclClosingNums,
      inclOpeningNums,
      inclNetNums,
      inclClosingNums,
      hasActualClosingForLatest,
    });

    for (const me of monthEndsInWindow) {
      const rIdx = rollingYms.indexOf(me.ym);
      if (rIdx < 0) continue;
      const expectedBal = round2(Number(monthlySeries.closingNums[rIdx]) || 0);
      const weeklyBal = getWeeklyBalanceAtDate_(weeklyModel, me.monthEndYmd);
      const diff = Math.abs(weeklyBal - expectedBal);
      if (diff > tolerance) {
        push(
          `${label}: weekly/monthly month-end drift [${sc.weeklyBasis}] @${me.ym} (${me.monthEndYmd}): weekly=${weeklyBal.toFixed(2)} vs monthly=${expectedBal.toFixed(2)} (diff=${(weeklyBal - expectedBal).toFixed(2)})`
        );
      }
    }
  }

  // Verify Admin === Senior (Restricted) parity on `weighted`
  const seniorWeighted =
    _weeklyModelsOverride?.weightedSenior ||
    compileWeeklyCashflowModel({ ...baseArgs, basisKey: "weighted", isSeniorUser: true });
  if (adminWeighted && seniorWeighted) {
    const openDiff = Math.abs(
      round2(Number(adminWeighted.openingBalance) || 0) -
        round2(Number(seniorWeighted.openingBalance) || 0)
    );
    if (openDiff > tolerance) {
      push(
        `${label}: weekly Admin vs Senior opening balance drift: admin=${Number(adminWeighted.openingBalance).toFixed(2)} vs senior=${Number(seniorWeighted.openingBalance).toFixed(2)}`
      );
    }
    for (const me of monthEndsInWindow) {
      const adminBal = getWeeklyBalanceAtDate_(adminWeighted, me.monthEndYmd);
      const seniorBal = getWeeklyBalanceAtDate_(seniorWeighted, me.monthEndYmd);
      if (Math.abs(adminBal - seniorBal) > tolerance) {
        push(
          `${label}: weekly Admin vs Senior month-end drift @${me.ym}: admin=${adminBal.toFixed(2)} vs senior=${seniorBal.toFixed(2)}`
        );
      }
    }
    const endDiff = Math.abs(
      round2(Number(adminWeighted.summary?.endOf13WeekBalance) || 0) -
        round2(Number(seniorWeighted.summary?.endOf13WeekBalance) || 0)
    );
    if (endDiff > tolerance) {
      push(
        `${label}: weekly Admin vs Senior 13-week end balance drift: admin=${Number(adminWeighted.summary?.endOf13WeekBalance).toFixed(2)} vs senior=${Number(seniorWeighted.summary?.endOf13WeekBalance).toFixed(2)}`
      );
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    checkedMonthEnds: monthEndsInWindow.length,
    checkedScenarios: scenarios.length,
  };
}

/**
 * Verifies Cash compiler equivalence, zero-sum timing shifts, and multi-year
 * accounting/roll-forward identities for a single client (strictly read-only).
 * @param {object} [params]
 * @param {any} [params.supabase]
 * @param {string} [params.clientId]
 * @param {string} [params.clientName]
 * @param {any} [params.inputs]
 * @param {any} [params.calcResult]
 * @param {any} [params.cashflowLineRows]
 * @param {number} [params.tolerance]
 * @param {number} [params.maxViolations]
 * @param {boolean} [params.includeCalcSnapshot]
 */
export async function verifyClientCashflowInvariants({
  supabase = null,
  clientId = "",
  clientName = "",
  inputs = null,
  calcResult = null,
  cashflowLineRows = null,
  tolerance = 0.01,
  maxViolations = 15,
  includeCalcSnapshot = false,
} = {}) {
  const violations = [];
  const label = clientName || String(clientId || "unknown");
  const pushViolation = (msg) => {
    if (violations.length < maxViolations) {
      violations.push(msg);
    }
  };

  if (!supabase || !clientId) {
    return { ok: true, violations: [], checksRun: [] };
  }

  const checksRun = [];
  let loadedInputs = inputs;
  let loadedResult = calcResult;
  if (!loadedInputs) {
    loadedInputs = await loadPureRelationalInputs(supabase, clientId);
  }
  if (!loadedResult) {
    const preCals = buildCalendarsForClient_(loadedInputs, null);
    const preTotalMonths = Array.isArray(preCals?.fyCalendar?.months) ? preCals.fyCalendar.months.length : 36;
    const preFyCount = preCals?.fyCalendar?.fyCount || Math.max(3, Math.ceil(preTotalMonths / 12));
    loadedResult = runPureRelationalCalculation(loadedInputs, {
      useStoredRollupDate: true,
      fyCount: preFyCount,
      allowRunRateContinuation: Boolean(
        preFyCount > 3 || Number(loadedInputs?.tenantKeyInfo?.fy_count) > 3
      ),
    });
  }

  const { fyCalendar, bridgeFyCalendar, windowOffsetMonths } = buildCalendarsForClient_(
    loadedInputs,
    loadedResult
  );
  const cashRowsMap = loadedResult?.cashResult?.rows || {};
  const months = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const totalMonths = Math.max(
    Array.isArray(cashRowsMap.R4) ? cashRowsMap.R4.length : 0,
    months.length
  );
  const monthLabel = (m) => months[m]?.ym || `m${m}`;

  // --------------------------------------------------------------------------
  // CHECK A & CHECK B: Composable timing_shift zero-sum + compiler equivalence
  // --------------------------------------------------------------------------
  let loadedAdjItems = [];
  const adjSchema = await checkCashAdjustmentsSchemaStatus(supabase);
  if (adjSchema.schemaReady) {
    checksRun.push("timing_shift_zero_sum", "compiler_equivalence");

    const itemCols = adjSchema.itemsMetadataReady
      ? "id, schedule_id, target_row_key, period_ym, pipeline_scope, effect_mode, source_kind, leg_role, amount, formula_expr, semantic_formula, title, client_note, is_active, sort_order, metadata"
      : "id, schedule_id, target_row_key, period_ym, pipeline_scope, effect_mode, source_kind, leg_role, amount, formula_expr, semantic_formula, title, client_note, is_active, sort_order";

    const [schedules, items, tbStatus] = await Promise.all([
      fetchPagedByClient_(
        supabase,
        "pulse_cash_adjustment_schedules",
        "id, schedule_type, title, target_row_key, is_active",
        clientId
      ),
      fetchPagedByClient_(supabase, "pulse_cash_adjustment_items", itemCols, clientId),
      checkTaxBillsSchemaStatus(supabase),
    ]);
    loadedAdjItems = items;

    let taxBillRows = [];
    if (tbStatus.taxBillsTableReady) {
      const { data: tbData, error: tbErr } = await supabase
        .from("pulse_tax_bills")
        .select("*")
        .eq("client_id", clientId)
        .limit(500);
      if (!tbErr && Array.isArray(tbData)) taxBillRows = tbData;
    }

    const activeItems = items.filter((it) => it && it.is_active !== false);

    // CHECK A: Active timing_shift schedules must have >= 2 active legs summing to £0.00
    const activeItemsBySchedule = new Map();
    for (const it of activeItems) {
      if (!it.schedule_id) continue;
      if (!activeItemsBySchedule.has(it.schedule_id)) activeItemsBySchedule.set(it.schedule_id, []);
      activeItemsBySchedule.get(it.schedule_id).push(it);
    }
    for (const sched of schedules) {
      if (!sched || sched.is_active === false || sched.schedule_type !== "timing_shift") continue;
      const legs = activeItemsBySchedule.get(sched.id) || [];
      if (legs.length < 2) {
        pushViolation(
          `${label}: timing_shift "${sched.title || sched.id}" has only ${legs.length} active leg(s)`
        );
        continue;
      }
      const legSum = round2(legs.reduce((acc, l) => acc + toNum_(l.amount), 0));
      if (Math.abs(legSum) > tolerance) {
        pushViolation(
          `${label}: timing_shift "${sched.title || sched.id}" legs sum to ${legSum.toFixed(2)} (expected 0.00)`
        );
      }
    }

    // CHECK B1: Coverage check — no orphan unmigrated non-zero cells in pulse_cash_adjustments
    const activeItemsByPair = new Map();
    for (const it of activeItems) {
      const k = `${it.target_row_key}::${it.period_ym}`;
      if (!activeItemsByPair.has(k)) activeItemsByPair.set(k, []);
      activeItemsByPair.get(k).push(it);
    }
    const allItemsByPair = new Map();
    for (const it of items) {
      const k = `${it.target_row_key}::${it.period_ym}`;
      if (!allItemsByPair.has(k)) allItemsByPair.set(k, []);
      allItemsByPair.get(k).push(it);
    }

    const baseCashAdjs = Array.isArray(loadedInputs?.cashAdjustments)
      ? loadedInputs.cashAdjustments
      : [];
    for (const adj of baseCashAdjs) {
      if (!adj || adj.managed_by_tax_bills === true) continue;
      const rn = Number(adj.sheet_row_num);
      if (!COMPOSABLE_ROW_NUMS_SET.has(rn)) continue;
      const ym = String(adj.period_ym || "").trim();
      if (!YM_RE.test(ym)) continue;
      if (!hasMeaningfulCashAdjValue_(adj)) continue;
      const meta = resolveComposableCategoryMeta(rn);
      if (!meta) continue;
      const pairKey = `${meta.targetRowKey}::${ym}`;
      if (!allItemsByPair.has(pairKey)) {
        pushViolation(
          `${label}: unmigrated cash adjustment R${rn}@${ym} (${meta.targetRowKey}) has no pulse_cash_adjustment_items record`
        );
      }
    }

    // CHECK B2: Re-compile every covered pair + tax_bills in memory and compare full Cash output
    if (allItemsByPair.size > 0 || taxBillRows.length > 0) {
      const isTransfersMode = String(loadedInputs?.tenantKeyInfo?.tax_payment_method || "Standard")
        .trim()
        .toLowerCase()
        .startsWith("transfer");
      const currencySymbol = String(loadedInputs?.tenantKeyInfo?.currency_symbol || "£").trim() || "£";
      const bridgeYmToColIdx = buildYmToColIdx_(bridgeFyCalendar, 36);
      const pulseYmToColIdx = buildYmToColIdx_(fyCalendar, 240);

      const vatPlan =
        taxBillRows.length > 0
          ? computeExpectedCashAdjustmentsForTaxType({
              taxType: "vat",
              bills: taxBillRows,
              isTransfersMode,
              fyCalendar,
              bridgeFyCalendar,
              existingAdjustments: baseCashAdjs,
            })
          : null;
      const ctPlan =
        taxBillRows.length > 0
          ? computeExpectedCashAdjustmentsForTaxType({
              taxType: "corp_tax",
              bills: taxBillRows,
              isTransfersMode,
              fyCalendar,
              bridgeFyCalendar,
              existingAdjustments: baseCashAdjs,
            })
          : null;

      const pairKeysToVerify = new Set(allItemsByPair.keys());
      if (vatPlan?.desiredByYm) {
        for (const ym of vatPlan.desiredByYm.keys()) {
          if (YM_RE.test(ym)) pairKeysToVerify.add(`vat_adjustment::${ym}`);
        }
      }
      if (ctPlan?.desiredByYm) {
        for (const ym of ctPlan.desiredByYm.keys()) {
          if (YM_RE.test(ym)) pairKeysToVerify.add(`corporation_tax_adjustment::${ym}`);
        }
      }

      const recompiledAdjs = baseCashAdjs.map((a) => ({ ...a }));
      const replaceAdjRow = (rn, ym, proj) => {
        const idx = recompiledAdjs.findIndex(
          (a) => Number(a.sheet_row_num) === rn && String(a.period_ym || "").trim() === ym
        );
        if (!proj) {
          if (idx >= 0) recompiledAdjs.splice(idx, 1);
          return;
        }
        const merged = { ...(idx >= 0 ? recompiledAdjs[idx] : {}), ...proj };
        if (idx >= 0) recompiledAdjs[idx] = merged;
        else recompiledAdjs.push(merged);
      };

      for (const pairKey of pairKeysToVerify) {
        const [targetRowKey, periodYm] = pairKey.split("::");
        if (!targetRowKey || !YM_RE.test(periodYm)) continue;
        const pairActiveItems = activeItemsByPair.get(pairKey) || [];
        const taxBillDesired =
          targetRowKey === "vat_adjustment"
            ? vatPlan?.desiredByYm?.get(periodYm) || null
            : targetRowKey === "corporation_tax_adjustment"
              ? ctPlan?.desiredByYm?.get(periodYm) || null
              : null;

        const compiled = compileCategoryMonthProjection({
          targetRowKey,
          periodYm,
          activeItems: pairActiveItems,
          taxBillDesired,
          bridgeColIdx: bridgeYmToColIdx.get(periodYm) ?? null,
          pulseColIdx: pulseYmToColIdx.get(periodYm) ?? null,
          currencySymbol,
        });
        replaceAdjRow(compiled.meta.primaryAdjRow, periodYm, compiled.primary);
        replaceAdjRow(compiled.meta.secondaryAdjRow, periodYm, compiled.secondary);
      }

      const recompiledResult = runPureRelationalCalculation(
        {
          ...loadedInputs,
          cashAdjustments: recompiledAdjs,
        },
        {
          useStoredRollupDate: true,
          fyCount: fyCalendar?.fyCount || Math.max(3, Math.ceil(totalMonths / 12)),
          allowRunRateContinuation: Boolean(
            fyCalendar?.fyCount > 3 || Number(loadedInputs?.tenantKeyInfo?.fy_count) > 3
          ),
        }
      );
      const recompiledRows = recompiledResult?.cashResult?.rows || {};
      let compilerDiffCount = 0;
      let firstDiffDesc = "";
      for (let r = 4; r <= 76; r++) {
        const rKey = `R${r}`;
        const baseArr = Array.isArray(cashRowsMap[rKey]) ? cashRowsMap[rKey] : [];
        const recArr = Array.isArray(recompiledRows[rKey]) ? recompiledRows[rKey] : [];
        const len = Math.max(baseArr.length, recArr.length);
        for (let m = 0; m < len; m++) {
          const bv = baseArr[m];
          const rv = recArr[m];
          if (bv === "" && rv === "") continue;
          if (!isNumericValue_(bv) && !isNumericValue_(rv)) continue;
          const diff = Math.abs(toNum_(bv) - toNum_(rv));
          if (diff > tolerance) {
            compilerDiffCount++;
            if (!firstDiffDesc) {
              firstDiffDesc = `${rKey}@${monthLabel(m)} persisted=${toNum_(bv).toFixed(2)} compiled=${toNum_(rv).toFixed(2)}`;
            }
          }
        }
      }
      if (compilerDiffCount > 0) {
        pushViolation(
          `${label}: compiler drift across ${compilerDiffCount} Cash cell(s) (first: ${firstDiffDesc})`
        );
      }
    }
  }

  // --------------------------------------------------------------------------
  // CHECK C: Multi-FY accounting & inter-month roll-forward identities
  // --------------------------------------------------------------------------
  checksRun.push("accounting_identities");
  const ymToIdx = new Map();
  for (let i = 0; i < months.length; i++) {
    if (months[i]?.ym) ymToIdx.set(months[i].ym, i);
  }
  const hasWindowStartOverride = (rowNum, m) => {
    if (windowOffsetMonths <= 0 || m !== windowOffsetMonths) return false;
    return (loadedInputs?.cashAdjustments || []).some((adj) => {
      if (Number(adj?.sheet_row_num) !== rowNum) return false;
      const ym = String(adj?.period_ym || "").trim();
      if (YM_RE.test(ym)) return ymToIdx.get(ym) === m;
      const ci = Number(adj?.sheet_col_idx);
      return Number.isInteger(ci) && ci >= 1 && windowOffsetMonths + (ci - 1) === m;
    });
  };

  for (let m = 0; m < totalMonths; m++) {
    const lbl = monthLabel(m);
    // Primary (excluding pipeline)
    const r4 = toNum_(cashRowsMap.R4?.[m]);
    let sumPrim = 0;
    for (let rn = 5; rn <= 31; rn++) {
      if (rn === 23) continue;
      const v = cashRowsMap[`R${rn}`]?.[m];
      if (isNumericValue_(v)) sumPrim += toNum_(v);
    }
    const r32 = toNum_(cashRowsMap.R32?.[m]);
    const r34 = toNum_(cashRowsMap.R34?.[m]);
    const r36Raw = cashRowsMap.R36?.[m];
    const r37Raw = cashRowsMap.R37?.[m];

    if (Math.abs(sumPrim - r32) > tolerance) {
      pushViolation(`${label}: Primary net mismatch @${lbl} (sum=${sumPrim.toFixed(2)} vs R32=${r32.toFixed(2)})`);
    }
    if (Math.abs(r4 + r32 - r34) > tolerance) {
      pushViolation(`${label}: Primary close mismatch @${lbl} (R4+R32=${(r4 + r32).toFixed(2)} vs R34=${r34.toFixed(2)})`);
    }
    if (isNumericValue_(r36Raw)) {
      const r36 = toNum_(r36Raw);
      const r37 = toNum_(r37Raw);
      if (Math.abs(r36 - r34 - r37) > tolerance) {
        pushViolation(`${label}: Actual diff mismatch @${lbl} (R36-R34=${(r36 - r34).toFixed(2)} vs R37=${r37.toFixed(2)})`);
      }
    }
    if (m > 0 && !hasWindowStartOverride(4, m)) {
      const prevActual = cashRowsMap.R36?.[m - 1];
      const expectedOpen = isNumericValue_(prevActual) ? toNum_(prevActual) : toNum_(cashRowsMap.R34?.[m - 1]);
      if (Math.abs(r4 - expectedOpen) > tolerance) {
        pushViolation(
          `${label}: Primary roll-forward break @${lbl} (R4=${r4.toFixed(2)} vs prev=${expectedOpen.toFixed(2)})`
        );
      }
    }

    // Secondary (including pipeline)
    const r45 = toNum_(cashRowsMap.R45?.[m]);
    let sumSec = 0;
    for (let rn = 46; rn <= 73; rn++) {
      if (rn === 65) continue;
      const v = cashRowsMap[`R${rn}`]?.[m];
      if (isNumericValue_(v)) sumSec += toNum_(v);
    }
    const r74 = toNum_(cashRowsMap.R74?.[m]);
    const r76 = toNum_(cashRowsMap.R76?.[m]);

    if (Math.abs(sumSec - r74) > tolerance) {
      pushViolation(`${label}: Secondary net mismatch @${lbl} (sum=${sumSec.toFixed(2)} vs R74=${r74.toFixed(2)})`);
    }
    if (Math.abs(r45 + r74 - r76) > tolerance) {
      pushViolation(`${label}: Secondary close mismatch @${lbl} (R45+R74=${(r45 + r74).toFixed(2)} vs R76=${r76.toFixed(2)})`);
    }
    if (m > 0 && !hasWindowStartOverride(45, m)) {
      const prevActual = cashRowsMap.R36?.[m - 1];
      const expectedOpenSec = isNumericValue_(prevActual) ? toNum_(prevActual) : toNum_(cashRowsMap.R76?.[m - 1]);
      if (Math.abs(r45 - expectedOpenSec) > tolerance) {
        pushViolation(
          `${label}: Secondary roll-forward break @${lbl} (R45=${r45.toFixed(2)} vs prev=${expectedOpenSec.toFixed(2)})`
        );
      }
    }
  }

  // Persisted `pulse_cashflow_lines` sanity check (when supplied)
  if (Array.isArray(cashflowLineRows) && cashflowLineRows.length > 0) {
    const byRow = new Map();
    for (const row of cashflowLineRows) {
      if (row && Number.isInteger(Number(row.row_index))) {
        byRow.set(Number(row.row_index), Array.isArray(row.monthly_values) ? row.monthly_values : []);
      }
    }
    const p4 = byRow.get(4) || [];
    const p32 = byRow.get(32) || [];
    const p34 = byRow.get(34) || [];
    const p36 = byRow.get(36) || [];
    const p45 = byRow.get(45) || [];
    const p74 = byRow.get(74) || [];
    const p76 = byRow.get(76) || [];
    const persistedLen = Math.min(36, Math.max(p4.length, p34.length, p45.length, p76.length));
    const effTol = Math.max(tolerance, 0.02);
    for (let c = 0; c < persistedLen; c++) {
      const mIdx = windowOffsetMonths + c;
      if (p32.length > c) {
        let sumP = 0;
        for (let rn = 5; rn <= 31; rn++) {
          if (rn === 23) continue;
          const v = byRow.get(rn)?.[c];
          if (isNumericValue_(v)) sumP += toNum_(v);
        }
        const netDiffP = Math.abs(sumP - toNum_(p32[c]));
        if (netDiffP > effTol) {
          pushViolation(
            `${label}: Persisted pulse_cashflow_lines primary net mismatch col ${c} (sum=${sumP.toFixed(2)} vs R32=${toNum_(p32[c]).toFixed(2)})`
          );
        }
      }
      if (p4.length > c && p32.length > c && p34.length > c) {
        const diffP = Math.abs(toNum_(p4[c]) + toNum_(p32[c]) - toNum_(p34[c]));
        if (diffP > effTol) {
          pushViolation(
            `${label}: Persisted pulse_cashflow_lines primary mismatch col ${c} (R4+R32 vs R34 diff=${diffP.toFixed(2)})`
          );
        }
      }
      if (c > 0 && p4.length > c && (p36.length > c - 1 || p34.length > c - 1) && !hasWindowStartOverride(4, mIdx)) {
        const prevAct = p36[c - 1];
        const expectedOpenP = isNumericValue_(prevAct) ? toNum_(prevAct) : toNum_(p34[c - 1]);
        if (Math.abs(toNum_(p4[c]) - expectedOpenP) > effTol) {
          pushViolation(
            `${label}: Persisted pulse_cashflow_lines primary roll-forward break col ${c} (R4=${toNum_(p4[c]).toFixed(2)} vs prev=${expectedOpenP.toFixed(2)})`
          );
        }
      }
      if (p74.length > c) {
        let sumS = 0;
        for (let rn = 46; rn <= 73; rn++) {
          if (rn === 65) continue;
          const v = byRow.get(rn)?.[c];
          if (isNumericValue_(v)) sumS += toNum_(v);
        }
        const netDiffS = Math.abs(sumS - toNum_(p74[c]));
        if (netDiffS > effTol) {
          pushViolation(
            `${label}: Persisted pulse_cashflow_lines secondary net mismatch col ${c} (sum=${sumS.toFixed(2)} vs R74=${toNum_(p74[c]).toFixed(2)})`
          );
        }
      }
      if (p45.length > c && p74.length > c && p76.length > c) {
        const diffS = Math.abs(toNum_(p45[c]) + toNum_(p74[c]) - toNum_(p76[c]));
        if (diffS > effTol) {
          pushViolation(
            `${label}: Persisted pulse_cashflow_lines secondary mismatch col ${c} (R45+R74 vs R76 diff=${diffS.toFixed(2)})`
          );
        }
      }
      if (c > 0 && p45.length > c && (p36.length > c - 1 || p76.length > c - 1) && !hasWindowStartOverride(45, mIdx)) {
        const prevAct = p36[c - 1];
        const expectedOpenS = isNumericValue_(prevAct) ? toNum_(prevAct) : toNum_(p76[c - 1]);
        if (Math.abs(toNum_(p45[c]) - expectedOpenS) > effTol) {
          pushViolation(
            `${label}: Persisted pulse_cashflow_lines secondary roll-forward break col ${c} (R45=${toNum_(p45[c]).toFixed(2)} vs prev=${expectedOpenS.toFixed(2)})`
          );
        }
      }
    }
  }

  // Persisted `pulse_metric_series` (`statement_scope = 'cashflow'`) full-horizon check (including FY4+ months 37..N)
  try {
    const msCashRows = await fetchPaginatedMetricSeriesByScopes(supabase, clientId, {
      scenarioId: "base",
      scopes: ["cashflow"],
      selectCols: "metric_key, row_index, period_ym, numeric_value",
    });
    if (Array.isArray(msCashRows) && msCashRows.length > 0) {
      checksRun.push("persisted_metric_series_cashflow");
      const valByRowYm = new Map();
      const ymSet = new Set();
      for (const mr of msCashRows) {
        const ym = String(mr?.period_ym || "").trim();
        if (!YM_RE.test(ym)) continue;
        const rn = Number.isInteger(Number(mr?.row_index)) && Number(mr.row_index) > 0
          ? Number(mr.row_index)
          : /^R(\d+)$/.test(String(mr?.metric_key || ""))
            ? Number(String(mr.metric_key).slice(1))
            : NaN;
        if (!Number.isInteger(rn) || rn < 4 || rn > 76) continue;
        if (!isNumericValue_(mr?.numeric_value)) continue;
        ymSet.add(ym);
        let rowMap = valByRowYm.get(rn);
        if (!rowMap) {
          rowMap = new Map();
          valByRowYm.set(rn, rowMap);
        }
        rowMap.set(ym, toNum_(mr.numeric_value));
      }
      const sortedYms = [...ymSet].sort();
      const effTolMs = Math.max(tolerance, 0.02);
      const bridgeStartYm = String(bridgeFyCalendar?.months?.[0]?.ym || "").trim();
      const hasWindowStartOverrideYm_ = (rowNum, targetYm) =>
        windowOffsetMonths > 0 &&
        Boolean(bridgeStartYm) &&
        targetYm === bridgeStartYm &&
        (loadedInputs?.cashAdjustments || []).some((adj) => {
          if (Number(adj?.sheet_row_num) !== rowNum) return false;
          const aYm = String(adj?.period_ym || "").trim();
          if (YM_RE.test(aYm)) return aYm === bridgeStartYm;
          return Number(adj?.sheet_col_idx) === 1;
        });
      const isNextCalendarMonth_ = (prevYm, nextYm) => {
        if (!YM_RE.test(prevYm) || !YM_RE.test(nextYm)) return false;
        const pAbs = Number(prevYm.slice(0, 4)) * 12 + (Number(prevYm.slice(5, 7)) - 1);
        const nAbs = Number(nextYm.slice(0, 4)) * 12 + (Number(nextYm.slice(5, 7)) - 1);
        return nAbs === pAbs + 1;
      };
      const hasMs = (rn, ym) => valByRowYm.get(rn)?.has(ym) === true;
      const getMs = (rn, ym) => valByRowYm.get(rn)?.get(ym);
      const getMsNum = (rn, ym) => {
        const v = valByRowYm.get(rn)?.get(ym);
        return isNumericValue_(v) ? v : 0;
      };
      for (let i = 0; i < sortedYms.length; i++) {
        const ym = sortedYms[i];
        let sumPrim = 0;
        for (let rn = 5; rn <= 31; rn++) {
          if (rn === 23) continue;
          sumPrim += getMsNum(rn, ym);
        }
        const r4 = getMsNum(4, ym);
        const r32 = getMsNum(32, ym);
        const r34 = getMsNum(34, ym);
        if (hasMs(32, ym) && Math.abs(sumPrim - r32) > effTolMs) {
          pushViolation(
            `${label}: Persisted metric_series primary net mismatch @${ym} (sum=${sumPrim.toFixed(2)} vs R32=${r32.toFixed(2)})`
          );
        }
        if (hasMs(4, ym) && hasMs(32, ym) && hasMs(34, ym) && Math.abs(r4 + r32 - r34) > effTolMs) {
          pushViolation(
            `${label}: Persisted metric_series primary close mismatch @${ym} (R4+R32=${(r4 + r32).toFixed(2)} vs R34=${r34.toFixed(2)})`
          );
        }
        const r36Raw = getMs(36, ym);
        if (isNumericValue_(r36Raw) && hasMs(34, ym)) {
          const r37 = getMsNum(37, ym);
          if (Math.abs(r36Raw - r34 - r37) > effTolMs) {
            pushViolation(
              `${label}: Persisted metric_series actual diff mismatch @${ym} (R36-R34=${(r36Raw - r34).toFixed(2)} vs R37=${r37.toFixed(2)})`
            );
          }
        }
        let sumSec = 0;
        for (let rn = 46; rn <= 73; rn++) {
          if (rn === 65) continue;
          sumSec += getMsNum(rn, ym);
        }
        const r45 = getMsNum(45, ym);
        const r74 = getMsNum(74, ym);
        const r76 = getMsNum(76, ym);
        if (hasMs(74, ym) && Math.abs(sumSec - r74) > effTolMs) {
          pushViolation(
            `${label}: Persisted metric_series secondary net mismatch @${ym} (sum=${sumSec.toFixed(2)} vs R74=${r74.toFixed(2)})`
          );
        }
        if (hasMs(45, ym) && hasMs(74, ym) && hasMs(76, ym) && Math.abs(r45 + r74 - r76) > effTolMs) {
          pushViolation(
            `${label}: Persisted metric_series secondary close mismatch @${ym} (R45+R74=${(r45 + r74).toFixed(2)} vs R76=${r76.toFixed(2)})`
          );
        }
        if (i > 0) {
          const prevYm = sortedYms[i - 1];
          if (isNextCalendarMonth_(prevYm, ym)) {
            const prevAct = getMs(36, prevYm);
            if (!hasWindowStartOverrideYm_(4, ym) && hasMs(4, ym) && (hasMs(36, prevYm) || hasMs(34, prevYm))) {
              const expOpenP = isNumericValue_(prevAct) ? prevAct : getMsNum(34, prevYm);
              if (Math.abs(r4 - expOpenP) > effTolMs) {
                pushViolation(
                  `${label}: Persisted metric_series primary roll-forward break @${ym} (R4=${r4.toFixed(2)} vs prev=${expOpenP.toFixed(2)})`
                );
              }
            }
            if (!hasWindowStartOverrideYm_(45, ym) && hasMs(45, ym) && (hasMs(36, prevYm) || hasMs(76, prevYm))) {
              const expOpenS = isNumericValue_(prevAct) ? prevAct : getMsNum(76, prevYm);
              if (Math.abs(r45 - expOpenS) > effTolMs) {
                pushViolation(
                  `${label}: Persisted metric_series secondary roll-forward break @${ym} (R45=${r45.toFixed(2)} vs prev=${expOpenS.toFixed(2)})`
                );
              }
            }
          }
        }
      }
    }
  } catch (msErr) {
    const code = String(msErr?.code || "");
    const msg = String(msErr?.message || msErr || "");
    const isMissingTable = code === "42P01" || code === "PGRST205" || /does not exist|schema cache/i.test(msg);
    if (!isMissingTable) {
      pushViolation(`${label}: Failed checking persisted metric_series cashflow invariants: ${msg}`);
    }
  }

  // --------------------------------------------------------------------------
  // CHECK D: Weekly vs Monthly cashflow month-end parity & Admin === Senior
  // --------------------------------------------------------------------------
  checksRun.push("weekly_monthly_monthend_parity");
  const weeklyParity = verifyWeeklyMonthlyCashflowParity({
    clientName: label,
    inputs: loadedInputs,
    calcResult: loadedResult,
    cashAdjustmentItems: loadedAdjItems,
    tolerance,
    maxViolations: Math.max(1, maxViolations - violations.length),
  });
  if (!weeklyParity.ok) {
    for (const v of weeklyParity.violations) pushViolation(v);
  }

  return includeCalcSnapshot
    ? {
        ok: violations.length === 0,
        violations,
        checksRun,
        calcResult: loadedResult,
        windowOffsetMonths,
      }
    : {
        ok: violations.length === 0,
        violations,
        checksRun,
      };
}

/**
 * Compares persisted 3-FY bridge statement/cashflow rows against a fresh
 * pure-relational calculation snapshot to distinguish true stale outputs from
 * non-financial metadata touches (e.g. `extra_fields._calcs` cache syncs).
 *
 * @param {object} [params]
 * @param {any[]} [params.statementsRows]
 * @param {any[]} [params.cashflowLineRows]
 * @param {any} [params.calcResult]
 * @param {number} [params.windowOffsetMonths]
 * @param {number} [params.tolerance]
 * @returns {{ driftCount: number, firstDiff: string }}
 */
export function countPersistedStatementsVsCalcDrift({
  statementsRows = [],
  cashflowLineRows = [],
  calcResult = null,
  windowOffsetMonths = 0,
  tolerance = 0.05,
} = {}) {
  if (!calcResult) return { driftCount: 0, firstDiff: "" };
  let driftCount = 0;
  let firstDiff = "";
  const winOffset = Math.max(0, Number(windowOffsetMonths) || 0);

  const checkCell_ = (label, persistedVal, calcVal) => {
    const pBlank = persistedVal === "" || persistedVal === null || persistedVal === undefined;
    const cBlank = calcVal === "" || calcVal === null || calcVal === undefined;
    if (pBlank && cBlank) return;
    const pIsNum = !pBlank && isNumericValue_(persistedVal);
    const cIsNum = !cBlank && isNumericValue_(calcVal);
    if (!pIsNum && !cIsNum) return;
    const pNum = pIsNum ? toNum_(persistedVal) : 0;
    const cNum = cIsNum ? toNum_(calcVal) : 0;
    if (Math.abs(pNum - cNum) > tolerance) {
      driftCount++;
      if (!firstDiff) {
        firstDiff = `${label} persisted=${pNum.toFixed(2)} vs calc=${cNum.toFixed(2)}`;
      }
    }
  };

  for (const sr of Array.isArray(statementsRows) ? statementsRows : []) {
    const scope = String(sr?.statement_type || "").trim().toLowerCase();
    const rn = Number(sr?.row_index);
    if (!Number.isInteger(rn) || rn <= 1) continue;
    let calcRow = null;
    if (scope === "dashboard") {
      if (rn > 54) continue;
      calcRow = calcResult?.dashboardResult?.rows?.[`R${rn}`] || null;
    } else if (scope === "performance") {
      calcRow = calcResult?.performanceResult?.rows?.[`R${rn}`] || null;
    } else {
      continue;
    }
    if (!Array.isArray(calcRow)) continue;
    const pers = [
      ...(Array.isArray(sr.fy1_months) ? sr.fy1_months : []),
      ...(Array.isArray(sr.fy2_months) ? sr.fy2_months : []),
      ...(Array.isArray(sr.fy3_months) ? sr.fy3_months : []),
    ];
    for (let i = 0; i < Math.min(36, pers.length); i++) {
      checkCell_(`${scope}!R${rn}@m${i}`, pers[i], calcRow[winOffset + i]);
    }
  }

  for (const cr of Array.isArray(cashflowLineRows) ? cashflowLineRows : []) {
    const rn = Number(cr?.row_index);
    if (!Number.isInteger(rn)) continue;
    const calcRow = calcResult?.cashResult?.rows?.[`R${rn}`] || null;
    if (!Array.isArray(calcRow)) continue;
    const pers = Array.isArray(cr.monthly_values) ? cr.monthly_values : [];
    for (let i = 0; i < Math.min(36, pers.length); i++) {
      checkCell_(`cashflow!R${rn}@m${i}`, pers[i], calcRow[winOffset + i]);
    }
  }

  return { driftCount, firstDiff };
}

/**
 * Full-row read-only parity check between 3-FY Bridge SQL tables
 * (`pulse_financial_statements`, `pulse_cashflow_lines`, `pulse_vat_schedules`)
 * and Portal `pulse_metric_series` (`scenario_id = 'base'`) across all 36 bridge months.
 *
 * @param {object} [params]
 * @param {string} [params.clientName]
 * @param {any} [params.bridgeFyCalendar]
 * @param {any[]} [params.statementsRows]
 * @param {any[]} [params.cashflowLineRows]
 * @param {any[]} [params.vatScheduleRows]
 * @param {any[]} [params.metricSeriesRows]
 * @param {number} [params.tolerance]
 * @param {number} [params.maxViolations]
 */
export function verifyClientMetricSeriesVsBridgeTablesParity({
  clientName = "",
  bridgeFyCalendar = null,
  statementsRows = [],
  cashflowLineRows = [],
  vatScheduleRows = [],
  metricSeriesRows = [],
  tolerance = 0.02,
  maxViolations = 15,
} = {}) {
  /** @type {string[]} */
  const violations = [];
  const label = clientName || "unknown";
  const yms = (Array.isArray(bridgeFyCalendar?.months) ? bridgeFyCalendar.months : [])
    .slice(0, 36)
    .map((m) => String(m?.ym || "").trim())
    .filter(Boolean);
  if (yms.length === 0 || !Array.isArray(metricSeriesRows) || metricSeriesRows.length === 0) {
    return { ok: true, violations: [], checkedCells: 0, diffCount: 0, maxDiff: 0 };
  }

  const msMap = new Map();
  for (const r of metricSeriesRows) {
    if (!r || (r.scenario_id && r.scenario_id !== "base")) continue;
    const scope = String(r.statement_scope || "").trim().toLowerCase();
    const rowIdx = Number(r.row_index);
    const ym = String(r.period_ym || "").trim();
    if (!scope || !Number.isInteger(rowIdx) || !ym) continue;
    const raw = r.numeric_value;
    if (raw === null || raw === undefined || raw === "") {
      msMap.set(`${scope}:${rowIdx}:${ym}`, null);
    } else {
      const n = Number(raw);
      msMap.set(`${scope}:${rowIdx}:${ym}`, Number.isFinite(n) ? n : null);
    }
  }

  let checkedCells = 0;
  let diffCount = 0;
  let maxDiff = 0;
  const blankAllowedCashRows = new Set([23, 36, 37, 43, 65]);

  const compareCell_ = (scope, rowIdx, ym, bridgeVal, allowBlankMatch = false) => {
    const key = `${scope}:${rowIdx}:${ym}`;
    const hasMs = msMap.has(key);
    const msVal = hasMs ? msMap.get(key) : undefined;
    const bBlank = bridgeVal === "" || bridgeVal === null || bridgeVal === undefined;
    const bNum = bBlank ? null : isNumericValue_(bridgeVal) ? toNum_(bridgeVal) : null;
    if (bBlank && (msVal === null || msVal === undefined)) return;
    if (!bBlank && bNum === null) return;
    if (allowBlankMatch && bBlank && (msVal === null || msVal === undefined)) return;
    checkedCells++;
    if (!hasMs || msVal === null || msVal === undefined) {
      if (bNum === null || Math.abs(bNum) <= tolerance) return;
      diffCount++;
      const d = Math.abs(bNum);
      if (d > maxDiff) maxDiff = d;
      if (violations.length < maxViolations) {
        violations.push(`${label}: ${scope}!R${rowIdx}@${ym} bridge=${bNum.toFixed(2)} vs metric_series=missing`);
      }
      return;
    }
    if (bNum === null) {
      if (Math.abs(msVal) <= tolerance) return;
      diffCount++;
      const d = Math.abs(msVal);
      if (d > maxDiff) maxDiff = d;
      if (violations.length < maxViolations) {
        violations.push(`${label}: ${scope}!R${rowIdx}@${ym} bridge=blank vs metric_series=${msVal.toFixed(2)}`);
      }
      return;
    }
    const diff = Math.abs(bNum - msVal);
    if (diff > tolerance) {
      diffCount++;
      if (diff > maxDiff) maxDiff = diff;
      if (violations.length < maxViolations) {
        violations.push(`${label}: ${scope}!R${rowIdx}@${ym} bridge=${bNum.toFixed(2)} vs metric_series=${msVal.toFixed(2)} (diff=${(bNum - msVal).toFixed(2)})`);
      }
    }
  };

  for (const sr of Array.isArray(statementsRows) ? statementsRows : []) {
    const scope = String(sr?.statement_type || "").trim().toLowerCase();
    if (scope !== "performance" && scope !== "dashboard" && scope !== "gp_by_pl") continue;
    const rIdx = Number(sr?.row_index);
    if (!Number.isInteger(rIdx) || rIdx <= 1) continue;
    if (scope === "dashboard" && rIdx > 54) continue;
    const vals = [
      ...(Array.isArray(sr.fy1_months) ? sr.fy1_months : []),
      ...(Array.isArray(sr.fy2_months) ? sr.fy2_months : []),
      ...(Array.isArray(sr.fy3_months) ? sr.fy3_months : []),
    ];
    for (let i = 0; i < Math.min(yms.length, vals.length); i++) {
      compareCell_(scope, rIdx, yms[i], vals[i], true);
    }
  }

  for (const vr of Array.isArray(vatScheduleRows) ? vatScheduleRows : []) {
    const rIdx = Number(vr?.row_index);
    if (!Number.isInteger(rIdx) || rIdx <= 1) continue;
    const vals = [
      ...(Array.isArray(vr.fy1_months) ? vr.fy1_months : []),
      ...(Array.isArray(vr.fy2_months) ? vr.fy2_months : []),
      ...(Array.isArray(vr.fy3_months) ? vr.fy3_months : []),
    ];
    for (let i = 0; i < Math.min(yms.length, vals.length); i++) {
      compareCell_("vat", rIdx, yms[i], vals[i], true);
    }
  }

  for (const cr of Array.isArray(cashflowLineRows) ? cashflowLineRows : []) {
    const rIdx = Number(cr?.row_index);
    if (!Number.isInteger(rIdx)) continue;
    const vals = Array.isArray(cr.monthly_values) ? cr.monthly_values : [];
    const allowBlank = blankAllowedCashRows.has(rIdx);
    for (let i = 0; i < Math.min(yms.length, vals.length); i++) {
      compareCell_("cashflow", rIdx, yms[i], vals[i], allowBlank);
    }
  }

  return {
    ok: diffCount === 0,
    violations,
    checkedCells,
    diffCount,
    maxDiff: Number(maxDiff.toFixed(4)),
  };
}
