/**
 * ============================================================================
 * PULSE PHASE 9A-2: PURE RELATIONAL CALCULATION ENGINE ORCHESTRATOR
 * ============================================================================
 * End-to-end pure-relational recalculation pipeline replacing 2D spreadsheet
 * grids and `clientFormulaEngine.js`:
 *   1. Paginated loads from typed/relational Postgres tables ONLY
 *      (NEVER queries `pulse_client_tab_blueprints` or `master_sheet_grids`)
 *   2. Typed `tenant_key_info` + 36-month `fyCalendar`
 *   3. `jobVectors.js`: `ConfCalcs`, `PipeCalcs`, `Calcs`, `R226` Recharged,
 *      `OutgNotes -> R243` Contractor Cash
 *   4. `salariesCalc.js`: Salaries & Payroll Taxes (`R60..R77`)
 *   5. `outgoingsCalc.js`: `Budget`, `NBtoFind`, `Outgoings` (`R6..R305`)
 *   6. `statementsCalc.js`: `Performance`, `Dashboard`, `GPbyPL`, `VAT`, `Cash`, `Year0Data`
 *   7. Shadow parity comparator & persistence into normalized SQL tables
 *
 * Strictly zero 2D grid projections, zero A1 evaluation, zero GAS calls.
 * ============================================================================
 */

import crypto from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { getSupabaseAdmin } from "../supabaseClient.js";
import { redisClient, ensureRedisConnected } from "../redisClient.js";
import { checkStage3SchemaStatus, serializeOutgoingPeriodTransactionsJson } from "../stage3SchemaStatus.js";
import { checkStage5SchemaStatus } from "../stage5SchemaStatus.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "../employeeAdjustmentsSchemaStatus.js";
import { checkPhase12Stage2SchemaStatus, resetPhase12Stage2SchemaStatusCache } from "../phase12SchemaStatus.js";

const EMP_ADJ_SELECT_COLS =
  "id, client_id, client_name, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note";
import {
  computeFyCalendar,
  computeDualFyCalendars,
  checkHorizonSchemaStatus,
  extractTypedKeyInfoFromGrids,
  loadTenantKeyInfo,
} from "../tenantKeyInfoService.js";
import {
  computeJobVectors,
  computeCalcsRollups,
  computeJobPeriodRecognitions,
  computeRechargedExpensesByMonth,
  computeMonthlyClientBreakdown,
  parseDateToExcelSerial,
  monthStartSerial,
} from "./jobVectors.js";
import { computeSalariesRollups } from "./salariesCalc.js";
import {
  SYSTEM_BUDGET_COMM_DELIVERY_NAME,
  SYSTEM_BUDGET_COMM_NONDELIVERY_NAME,
  isBudgetPerFyEnabled,
  isPerFyBudgetSection,
  isSystemBudgetCommissionExpenseItem,
  normalizeAssumedDirectCostsByFy,
  normalizeBudgetCommissionsByFy,
} from "../../utils/budgetCalcHelper.js";
import {
  buildCanonicalStatementSkeletonRows,
  buildCanonicalVatSkeletonRows,
  buildCanonicalYear0SkeletonRows,
} from "./canonicalStatementSkeletons.js";
import {
  computeBudgetModel,
  computeNbToFind,
  computeOutgoingsRollups,
  colIdxForMonth36,
  evalSafeArithmeticFormula_,
  toNumOrZero,
  zeros36,
  blanks36,
  zerosN,
  blanksN,
} from "./outgoingsCalc.js";
import {
  computePerformance,
  computeDashboard,
  computeGpByPl,
  computeVat,
  computeVatQuarterIndex,
  computeCash,
  computeYear0,
} from "./statementsCalc.js";
import { computeNbToFindCashflowSeries, NB_CASH_METRIC_KEYS } from "./nbCashSeriesCalc.js";
import { CASH_ROW_TO_SEMANTIC } from "../semanticFormulaService.js";
import {
  hasAnyBudgetTargetFy,
  resolveEffectiveMonthlyTargets,
} from "../../utils/clientTargetsHelper.js";

const RECALC_DIRTY_SEQ_PREFIX = "pulse:recalc_dirty_seq:";
const RECALC_CLEAN_SEQ_PREFIX = "pulse:recalc_clean_seq:";
const RECALC_DIRTY_TS_PREFIX = "pulse:recalc_dirty_ts:";
const RECALC_LOCK_PREFIX = "pulse:recalc_lock:";

const _localDirtySeqByClient = new Map();
const _localCleanSeqByClient = new Map();
const _localDirtyTsByClient = new Map();
const _inFlightPersistRecalcByClient = new Map();
const _pendingPersistRecalcByClient = new Map();

export function mergeDirtyDomains_(a, b) {
  if (!Array.isArray(a) || a.length === 0 || !Array.isArray(b) || b.length === 0) {
    return null;
  }
  return [...new Set([...a, ...b])];
}

export async function markClientRelationalInputsDirty(clientId) {
  const cid = String(clientId || "").trim();
  if (!cid) return 0;
  const nextLocal = (_localDirtySeqByClient.get(cid) || 0) + 1;
  _localDirtySeqByClient.set(cid, nextLocal);
  _localDirtyTsByClient.set(cid, Date.now());
  import("../metricSeriesService.js")
    .then(({ invalidateClientMetricSeriesCache }) => invalidateClientMetricSeriesCache(cid))
    .catch(() => {});
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(200).catch(() => false);
    }
    if (redisClient?.isOpen) {
      const rSeq = await redisClient.incr(`${RECALC_DIRTY_SEQ_PREFIX}${cid}`);
      await Promise.all([
        redisClient.expire(`${RECALC_DIRTY_SEQ_PREFIX}${cid}`, 86400),
        redisClient.set(`${RECALC_DIRTY_TS_PREFIX}${cid}`, String(Date.now()), { EX: 86400 }),
      ]).catch(() => {});
      if (Number.isFinite(Number(rSeq)) && Number(rSeq) > nextLocal) {
        _localDirtySeqByClient.set(cid, Number(rSeq));
      }
    }
  } catch { }
  return _localDirtySeqByClient.get(cid) || nextLocal;
}

export async function isClientMetricSeriesDirty(clientId) {
  const cid = String(clientId || "").trim();
  if (!cid) return false;
  let dirtySeq = _localDirtySeqByClient.get(cid) || 0;
  let cleanSeq = _localCleanSeqByClient.get(cid) || 0;
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(200).catch(() => false);
    }
    if (redisClient?.isOpen) {
      const [rDirty, rClean] = await Promise.all([
        redisClient.get(`${RECALC_DIRTY_SEQ_PREFIX}${cid}`),
        redisClient.get(`${RECALC_CLEAN_SEQ_PREFIX}${cid}`),
      ]);
      if (rDirty !== null) dirtySeq = Math.max(dirtySeq, Number(rDirty) || 0);
      if (rClean !== null) cleanSeq = Math.max(cleanSeq, Number(rClean) || 0);
    }
  } catch { }
  return dirtySeq > cleanSeq;
}

async function readCurrentRecalcSeqs_(cid) {
  let dirtySeq = _localDirtySeqByClient.get(cid) || 0;
  let cleanSeq = _localCleanSeqByClient.get(cid) || 0;
  try {
    if (redisClient?.isOpen) {
      const [rDirty, rClean] = await Promise.all([
        redisClient.get(`${RECALC_DIRTY_SEQ_PREFIX}${cid}`),
        redisClient.get(`${RECALC_CLEAN_SEQ_PREFIX}${cid}`),
      ]);
      if (rDirty !== null) dirtySeq = Math.max(dirtySeq, Number(rDirty) || 0);
      if (rClean !== null) cleanSeq = Math.max(cleanSeq, Number(rClean) || 0);
    }
  } catch { }
  return { dirtySeq, cleanSeq };
}

async function markClientRelationalInputsClean_(cid, targetSeq) {
  if (!cid) return;
  const seqNum = Number(targetSeq) || 0;
  const nextLocal = Math.max(_localCleanSeqByClient.get(cid) || 0, seqNum);
  _localCleanSeqByClient.set(cid, nextLocal);
  try {
    if (redisClient?.isOpen) {
      const existing = Number(await redisClient.get(`${RECALC_CLEAN_SEQ_PREFIX}${cid}`)) || 0;
      const finalSeq = Math.max(existing, nextLocal);
      if (finalSeq > 0) {
        await redisClient.set(`${RECALC_CLEAN_SEQ_PREFIX}${cid}`, String(finalSeq), { EX: 86400 });
        _localCleanSeqByClient.set(cid, finalSeq);
      }
    }
  } catch { }
}

async function acquireClientRecalcRedisLock_(cid) {
  if (!cid || !redisClient?.isOpen) return null;
  const lockKey = `${RECALC_LOCK_PREFIX}${cid}`;
  const token = crypto.randomUUID();
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const acquired = await redisClient.set(lockKey, token, { NX: true, EX: 45 });
      if (acquired === "OK") return { lockKey, token };
    } catch {
      return null;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function releaseClientRecalcRedisLock_(lockHandle) {
  if (!lockHandle || !redisClient?.isOpen) return;
  try {
    const current = await redisClient.get(lockHandle.lockKey);
    if (current === lockHandle.token) {
      await redisClient.del(lockHandle.lockKey);
    }
  } catch { }
}

if (typeof window !== "undefined") {
  throw new Error("calcEngine/pureRelationalCalcEngine.js is server-only and must not be imported in client code.");
}

const CASH_ROW_LABELS = Object.freeze({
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
  23: "",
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
  65: "",
  66: "Non-operating income",
  67: "Non-operating income adjustment",
  68: "Non-operating expenses",
  69: "Non-operating expenses adjustment",
  71: "Other cash movements",
  72: "Other adjustments",
  74: "Net cash movement",
  76: "Closing bank balance",
});

export const DAG_VECTORS_VERSION = 6;
const RETAINER_SERIES_SELECT_COLS =
  "id, client_id, tab_type, series_type, series_key, series_name, base_revenue, base_direct_costs, billing_interval_months, invoice_send_day, start_date, end_date, no_end_date";
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isBlankMetricCell_(v) {
  return v === null || v === undefined || String(v).trim() === "";
}

function getLondonYmdParts_(now = new Date()) {
  const dt = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).formatToParts(dt);
    const year = Number(parts.find((p) => p.type === "year")?.value);
    const month1 = Number(parts.find((p) => p.type === "month")?.value);
    const day = Number(parts.find((p) => p.type === "day")?.value);
    if (Number.isInteger(year) && Number.isInteger(month1) && Number.isInteger(day)) {
      return { year, month1, day };
    }
  } catch { }
  return { year: dt.getUTCFullYear(), month1: dt.getUTCMonth() + 1, day: dt.getUTCDate() };
}

/**
 * Computes the deterministic `Europe/London` wall-clock bucket for a tenant so
 * calendar rollovers only refresh persisted outputs when `moveCrmDatesIfPast` or
 * the active FY boundary can actually change.
 */
export function computeClientCalendarBucket({ tenantKeyInfo = {}, jobs = [], now = new Date() } = {}) {
  const { year, month1, day } = getLondonYmdParts_(now);
  const londonYm = `${year}-${String(month1).padStart(2, "0")}`;
  const rawF19 =
    tenantKeyInfo?.date_adjustment_rules?.moveCrmDatesIfPast ??
    tenantKeyInfo?.move_crm_dates_if_past ??
    "";
  const f19 = String(rawF19 || "").trim();
  const f19Lower = f19.toLowerCase();
  let pipelineDateBucket = "STATIC";
  if (f19 && f19Lower !== "no" && f19Lower !== "false" && f19Lower !== "0") {
    if (f19 === "Yes - curr if before 20th") {
      pipelineDateBucket = `${londonYm}:${day < 20 ? "01-19" : "20+"}`;
    } else {
      pipelineDateBucket = londonYm;
    }
  }

  let hasPastEligiblePipelineJob = false;
  if (pipelineDateBucket !== "STATIC" && Array.isArray(jobs) && jobs.length > 0) {
    const curMonthStart = monthStartSerial(parseDateToExcelSerial(`${londonYm}-01`) || 0);
    for (const j of jobs) {
      if (!j || String(j.tab_type || "").trim().toLowerCase() !== "pipeline") continue;
      const copied = String(j.copied_to_confirmed ?? "").trim().toLowerCase();
      if (copied === "yes" || copied === "true" || copied === "1") continue;
      if (toNumOrZero(j.likelihood_pct) <= 0) continue;
      const alSer = parseDateToExcelSerial(j.start_date);
      if (alSer !== null && alSer < curMonthStart) {
        hasPastEligiblePipelineJob = true;
        break;
      }
    }
  }

  let horizonFyIdx = 0;
  try {
    if (tenantKeyInfo?.fy_start_date) {
      const dual = computeDualFyCalendars(tenantKeyInfo, { now });
      const fyMonths = dual?.pulseFyCalendar?.months || [];
      const hit = fyMonths.find((m) => m.ym === londonYm);
      if (hit && Number.isInteger(hit.fyIndex)) horizonFyIdx = hit.fyIndex;
    }
  } catch {
    horizonFyIdx = 0;
  }

  return {
    londonYm,
    londonDay: day,
    pipelineDateBucket,
    horizonFyIdx,
    hasPastEligiblePipelineJob,
  };
}

export const VALID_PHASE9_CALC_MODES = new Set(["blueprint_ast", "shadow", "pure_relational"]);

/**
 * Updates `clients.phase9_calc_mode` (`blueprint_ast` | `shadow` | `pure_relational`)
 * and invalidates engine context caches.
 */
export async function setClientPhase9CalcMode(clientName, mode = "pure_relational") {
  const cleanMode = String(mode || "pure_relational").trim().toLowerCase();
  if (cleanMode !== "pure_relational") {
    throw new Error(`Invalid phase9_calc_mode "${mode}". Phase 11 runs exclusively in 'pure_relational' mode.`);
  }
  const cleanName = String(clientName || "").trim();
  if (!cleanName) throw new Error("clientName is required.");

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const { data: clients, error: findErr } = await supabase
    .from("clients")
    .select("id, client_name")
    .ilike("client_name", cleanName.replace(/[\\%_]/g, "\\$&"))
    .limit(5);
  if (findErr) throw new Error(`Client lookup failed: ${findErr.message}`);

  const match =
    (clients || []).find((c) => String(c.client_name || "").trim().toLowerCase() === cleanName.toLowerCase()) ||
    (clients || []).find((c) => String(c.client_name || "").trim().toLowerCase().includes(cleanName.toLowerCase()));
  if (!match?.id) throw new Error(`Client not found: ${cleanName}`);

  return {
    ok: true,
    retired: true,
    clientId: match.id,
    clientName: match.client_name,
    previousMode: "pure_relational",
    phase9CalcMode: "pure_relational",
  };
}

async function fetchPaginatedByClientId_(supabase, table, clientId, selectCols = "*", extraFilterFn = null) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(table).select(selectCols).eq("client_id", clientId);
    if (typeof extraFilterFn === "function") q = extraFilterFn(q);
    q = q.order("id", { ascending: true }).range(from, from + 999);
    const { data, error } = await q;
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

/**
 * Fetches `pulse_metric_series` rows across multiple scopes in parallel using the
 * `uq_pulse_metric_series_key` B-tree index order `(metric_key, product_line_key, period_ym)`
 * to avoid unindexed UUID sorting and multi-second sequential pagination.
 */
export async function fetchPaginatedMetricSeriesByScopes(
  supabase,
  clientId,
  {
    scenarioId = "base",
    scopes = [],
    selectCols = "id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value",
    concurrency = 8,
    extraFilterFn = null,
  } = {}
) {
  const cleanScopes = [...new Set((Array.isArray(scopes) ? scopes : [scopes]).filter(Boolean))];
  if (!supabase || !clientId || cleanScopes.length === 0) return [];

  const PAGE_SIZE = 1000;
  const fetchScopePage_ = async (scope, from) => {
    // bounded-select-ok: paginated via .range() using uq_pulse_metric_series_key index order
    let pq = supabase
      .from("pulse_metric_series")
      .select(selectCols)
      .eq("client_id", clientId)
      .eq("scenario_id", scenarioId)
      .eq("statement_scope", scope);
    if (typeof extraFilterFn === "function") pq = extraFilterFn(pq, scope);
    pq = pq
      .order("metric_key", { ascending: true })
      .order("product_line_key", { ascending: true })
      .order("period_ym", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    const { data, error } = await pq;
    if (error) throw new Error(`pulse_metric_series query failed: ${error.message}`);
    return Array.isArray(data) ? data : [];
  };

  const countResults = await Promise.all(
    cleanScopes.map(async (scope) => {
      // bounded-select-ok: head count query
      let cq = supabase
        .from("pulse_metric_series")
        .select("id", { count: "exact", head: true })
        .eq("client_id", clientId)
        .eq("scenario_id", scenarioId)
        .eq("statement_scope", scope);
      if (typeof extraFilterFn === "function") cq = extraFilterFn(cq, scope);
      const { count, error } = await cq;
      if (error) throw new Error(`pulse_metric_series count failed: ${error.message}`);
      return { scope, count };
    })
  );

  const scopeBuckets = new Map();
  const tasks = [];
  for (const { scope, count } of countResults) {
    if (count === null || count === undefined) {
      tasks.push(async () => {
        const seqRows = [];
        for (let from = 0; ; from += PAGE_SIZE) {
          const page = await fetchScopePage_(scope, from);
          if (page.length === 0) break;
          seqRows.push(...page);
          if (page.length < PAGE_SIZE) break;
        }
        scopeBuckets.set(scope, [seqRows]);
      });
      continue;
    }
    const numericCount = Number(count) || 0;
    if (numericCount <= 0) {
      scopeBuckets.set(scope, []);
      continue;
    }
    const pageCount = Math.ceil(numericCount / PAGE_SIZE);
    const pages = new Array(pageCount);
    scopeBuckets.set(scope, pages);
    for (let pageIdx = 0; pageIdx < pageCount; pageIdx++) {
      tasks.push(async () => {
        const rows = await fetchScopePage_(scope, pageIdx * PAGE_SIZE);
        pages[pageIdx] = rows;
        if (pageIdx === pageCount - 1 && rows.length === PAGE_SIZE) {
          for (let from = pageCount * PAGE_SIZE; ; from += PAGE_SIZE) {
            const tail = await fetchScopePage_(scope, from);
            if (tail.length === 0) break;
            pages.push(tail);
            if (tail.length < PAGE_SIZE) break;
          }
        }
      });
    }
  }

  if (tasks.length > 0) {
    const workerCount = Math.max(1, Math.min(Math.max(1, Number(concurrency) || 8), tasks.length));
    let nextIdx = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIdx < tasks.length) {
        const current = nextIdx++;
        await tasks[current]();
      }
    });
    await Promise.all(workers);
  }

  const out = [];
  const seenIds = new Set();
  for (const scope of cleanScopes) {
    const pages = scopeBuckets.get(scope) || [];
    for (const page of pages) {
      if (!Array.isArray(page)) continue;
      for (const row of page) {
        if (row?.id !== undefined && row?.id !== null) {
          if (seenIds.has(row.id)) continue;
          seenIds.add(row.id);
        }
        out.push(row);
      }
    }
  }
  return out;
}

function extractNFromStmtRow_(row, fyCount = 3, windowOffsetMonths = 0) {
  const count = Math.max(3, Number(fyCount) || 3);
  const totalMonths = count * 12;
  const out = blanksN(totalMonths);
  if (!row) return out;
  const byIdx = row.fy_months_by_index;
  const byIdxCoveredBands = new Set();
  if (byIdx && typeof byIdx === "object" && !Array.isArray(byIdx)) {
    for (let fy = 0; fy < count; fy++) {
      const arr = byIdx[String(fy)];
      if (!Array.isArray(arr)) continue;
      if (arr.length > 0) byIdxCoveredBands.add(fy);
      for (let i = 0; i < 12; i++) {
        const mIdx = fy * 12 + i;
        if (mIdx >= totalMonths) continue;
        const v = arr[i];
        out[mIdx] = v === undefined || v === null ? "" : v;
      }
    }
  }
  const winFyOff = Math.max(0, Math.floor((Number(windowOffsetMonths) || 0) / 12));
  const bands = [row.fy1_months, row.fy2_months, row.fy3_months];
  for (let fy = 0; fy < 3; fy++) {
    if (winFyOff > 0 && byIdxCoveredBands.has(winFyOff + fy)) continue;
    const arr = Array.isArray(bands[fy]) ? bands[fy] : [];
    for (let i = 0; i < 12; i++) {
      const mIdx = windowOffsetMonths + fy * 12 + i;
      if (mIdx < 0 || mIdx >= totalMonths) continue;
      const v = arr[i];
      out[mIdx] = v === undefined || v === null ? "" : v;
    }
  }
  return out;
}

function extract36FromStmtRow_(row) {
  return extractNFromStmtRow_(row, 3, 0);
}

function extractOutgoingsExtraMeta_(
  nbToFindRow,
  totalMonths = 36,
  windowOffsetMonths = 0,
  { outgoingItems = [], vatPeriodActuals = [], outgoingPeriodTransactions = [], fyCalendar = null } = {}
) {
  const len = Math.max(36, Number(totalMonths) || 36);
  const rows = nbToFindRow?.outgoings_rollups?.rows || {};
  const nonOpIncomeByMonth = zerosN(len);
  const nonOpExpenseByMonth = zerosN(len);
  const r300JsonByMonth = blanksN(len);
  const actualVatCashByMonth = blanksN(len);
  const actualVatAccrualByMonth = blanksN(len);

  const nonOpIncomeItems = [];
  const nonOpExpenseItems = [];
  const coveredNonOpRowNums = new Set();
  for (const it of outgoingItems || []) {
    const sec = String(it?.section || "").trim();
    if (sec === "non_op_income") nonOpIncomeItems.push(it);
    else if (sec === "non_op_expense") nonOpExpenseItems.push(it);
    else continue;
    const rn = Number(it?.sheet_row_num);
    if (Number.isInteger(rn)) coveredNonOpRowNums.add(rn);
  }

  const resolveItemMonthVal = (it, m, colKey) => {
    const ym = fyCalendar?.months?.[m]?.ym || "";
    const ymMap = it?.monthly_ym_amounts && typeof it.monthly_ym_amounts === "object" ? it.monthly_ym_amounts : null;
    const ymFormula =
      (ym && (it?.field_formulas?.[`ym:${ym}`] || it?.field_formulas?.[ym])) ||
      (colKey && it?.custom_formulas?.[colKey]) ||
      (ym && ymMap && typeof ymMap[ym] === "string" && ymMap[ym].trim().startsWith("=") ? ymMap[ym].trim() : "");
    if (typeof ymFormula === "string" && ymFormula.startsWith("=")) {
      const evaluated = evalSafeArithmeticFormula_(ymFormula);
      if (evaluated !== null) return evaluated;
    }
    if (ym && ymMap && Object.prototype.hasOwnProperty.call(ymMap, ym)) {
      const v = ymMap[ym];
      if (v === "" || v === null || v === undefined) return 0;
      return toNumOrZero(v);
    }
    if (colKey && it?.monthly_amounts && typeof it.monthly_amounts === "object" && Object.prototype.hasOwnProperty.call(it.monthly_amounts, colKey)) {
      const v = it.monthly_amounts[colKey];
      if (v !== "" && v !== null && v !== undefined) return toNumOrZero(v);
    }
    return 0;
  };

  const vatByYm = new Map();
  for (const r of vatPeriodActuals || []) {
    const ym = String(r?.period_ym || "").trim();
    if (ym) vatByYm.set(ym, r);
  }
  const txnsByYm = new Map();
  for (const t of outgoingPeriodTransactions || []) {
    const ym = String(t?.period_ym || "").trim();
    if (!ym) continue;
    if (!txnsByYm.has(ym)) txnsByYm.set(ym, []);
    txnsByYm.get(ym).push(t);
  }

  const rollupYmToCol = new Map();
  const hdrRow0 = rows["0"];
  if (hdrRow0 && typeof hdrRow0 === "object") {
    for (let bm = 0; bm < 36; bm++) {
      const cStr = String(colIdxForMonth36(bm));
      const hYm = parseRollupHeaderStartYm_(hdrRow0[cStr]);
      if (hYm && !rollupYmToCol.has(hYm)) rollupYmToCol.set(hYm, cStr);
    }
  }

  for (let m = 0; m < len; m++) {
    const bm = m - windowOffsetMonths;
    const inActiveWindow = bm >= 0 && bm < 36;
    const colKey = inActiveWindow ? String(colIdxForMonth36(bm)) : null;
    const ym = fyCalendar?.months?.[m]?.ym || "";
    const rollupColKey = rollupYmToCol.size > 0 ? (ym ? rollupYmToCol.get(ym) || null : null) : colKey;
    const hasRollupCol = Boolean(rollupColKey);

    let inSum = 0;
    for (const it of nonOpIncomeItems) {
      inSum += resolveItemMonthVal(it, m, colKey);
    }
    if (hasRollupCol) {
      for (let r0 = 261; r0 <= 270; r0++) {
        if (coveredNonOpRowNums.has(r0 + 1)) continue;
        const rr = rows[String(r0)];
        if (rr && Object.prototype.hasOwnProperty.call(rr, rollupColKey)) {
          inSum += toNumOrZero(rr[rollupColKey]);
        }
      }
    }
    nonOpIncomeByMonth[m] = inSum;

    let outSum = 0;
    for (const it of nonOpExpenseItems) {
      outSum += resolveItemMonthVal(it, m, colKey);
    }
    if (hasRollupCol) {
      for (let r0 = 281; r0 <= 290; r0++) {
        if (coveredNonOpRowNums.has(r0 + 1)) continue;
        const rr = rows[String(r0)];
        if (rr && Object.prototype.hasOwnProperty.call(rr, rollupColKey)) {
          outSum += toNumOrZero(rr[rollupColKey]);
        }
      }
    }
    nonOpExpenseByMonth[m] = outSum;

    const vatRec = ym ? vatByYm.get(ym) : null;
    const monthTxns = ym ? txnsByYm.get(ym) : null;
    if (monthTxns && monthTxns.length > 0) {
      r300JsonByMonth[m] = serializeOutgoingPeriodTransactionsJson(monthTxns);
    } else if (vatRec?.is_reconciled) {
      r300JsonByMonth[m] = "[]";
    } else if (hasRollupCol) {
      const r300 = rows["299"];
      if (r300 && Object.prototype.hasOwnProperty.call(r300, rollupColKey) && r300[rollupColKey] !== "" && r300[rollupColKey] !== null) {
        r300JsonByMonth[m] = r300[rollupColKey];
      }
    }

    if (vatRec) {
      if (vatRec.cash_vat_actual !== null && vatRec.cash_vat_actual !== undefined && vatRec.cash_vat_actual !== "") {
        actualVatCashByMonth[m] = toNumOrZero(vatRec.cash_vat_actual);
      }
      if (vatRec.accrual_vat_actual !== null && vatRec.accrual_vat_actual !== undefined && vatRec.accrual_vat_actual !== "") {
        actualVatAccrualByMonth[m] = toNumOrZero(vatRec.accrual_vat_actual);
      }
    } else if (hasRollupCol) {
      const r304 = rows["303"];
      if (r304 && Object.prototype.hasOwnProperty.call(r304, rollupColKey) && r304[rollupColKey] !== "" && r304[rollupColKey] !== null) {
        actualVatCashByMonth[m] = toNumOrZero(r304[rollupColKey]);
      }

      const r305 = rows["304"];
      if (r305 && Object.prototype.hasOwnProperty.call(r305, rollupColKey) && r305[rollupColKey] !== "" && r305[rollupColKey] !== null) {
        actualVatAccrualByMonth[m] = toNumOrZero(r305[rollupColKey]);
      }
    }
  }

  return {
    nonOpIncomeByMonth,
    nonOpExpenseByMonth,
    r300JsonByMonth,
    actualVatCashByMonth,
    actualVatAccrualByMonth,
  };
}

function extractPerfMeta_(perfRows = [], fyCount = 3, windowOffsetMonths = 0, { statementInputs = null, fyCalendar = null } = {}) {
  const count = Math.max(3, Number(fyCount) || 3);
  const totalMonths = count * 12;
  const winFyOffset = Math.max(0, Math.floor((Number(windowOffsetMonths) || 0) / 12));
  const byR = new Map(perfRows.map((r) => [Number(r.row_index), r]));
  const r2Rec = byR.get(2);
  const r2Arr = extractNFromStmtRow_(r2Rec, count, windowOffsetMonths);
  const actualByYm = statementInputs?.actualMonths && typeof statementInputs.actualMonths === "object"
    ? statementInputs.actualMonths
    : null;
  const r2HasByIdx = Boolean(
    r2Rec?.fy_months_by_index && typeof r2Rec.fy_months_by_index === "object" && !Array.isArray(r2Rec.fy_months_by_index)
  );
  const actualMonthFlags = r2Arr.map((v, m) => {
    const ym = fyCalendar?.months?.[m]?.ym || "";
    const fromSi = ym && actualByYm && !PROTOTYPE_KEYS.has(ym) ? actualByYm[ym] : undefined;
    const inLoadedWindow = m >= windowOffsetMonths && m < windowOffsetMonths + 36;
    const fyIdx = Math.floor(m / 12);
    const coveredByLoadedR2 = Boolean(
      r2Rec && ((r2HasByIdx && Array.isArray(r2Rec.fy_months_by_index[String(fyIdx)])) || inLoadedWindow)
    );
    const hasLoadedVal = String(v ?? "").trim() !== "";
    const raw = (byR.has(2) && (hasLoadedVal || coveredByLoadedR2))
      ? v
      : (fromSi !== undefined ? fromSi : v);
    return String(raw || "").trim().toLowerCase() === "actual" ? "Actual" : "Forecast";
  });

  const pickFyRates = (rowIdx, fallback, siKey) => {
    const rec = byR.get(rowIdx);
    const siRates = statementInputs?.taxRatesByFy?.[siKey];
    if (!rec && !siRates) return new Array(count).fill(fallback);
    const out = new Array(count).fill(null);
    const byIdxCovered = new Set();
    if (rec?.fy_months_by_index && typeof rec.fy_months_by_index === "object" && !Array.isArray(rec.fy_months_by_index)) {
      for (let fy = 0; fy < count; fy++) {
        const arr = rec.fy_months_by_index[String(fy)];
        if (Array.isArray(arr) && arr.length > 0) byIdxCovered.add(fy);
        const raw = arr?.[0];
        if (raw !== "" && raw !== null && raw !== undefined) out[fy] = toNumOrZero(raw);
      }
    }
    const winBands = [rec?.fy1_months, rec?.fy2_months, rec?.fy3_months];
    for (let i = 0; i < 3; i++) {
      const fyIdx = winFyOffset + i;
      if (winFyOffset > 0 && byIdxCovered.has(fyIdx)) continue;
      if (fyIdx < count) {
        const raw = winBands[i]?.[0];
        if (raw !== "" && raw !== null && raw !== undefined) out[fyIdx] = toNumOrZero(raw);
      }
    }
    if (siRates && typeof siRates === "object") {
      for (let fy = 0; fy < count; fy++) {
        if (out[fy] !== null) continue;
        const fyYm = fyCalendar?.months?.[fy * 12]?.ym || String(fy);
        const v = siRates[fyYm] ?? siRates[String(fy)];
        if (v !== undefined && v !== null && v !== "") out[fy] = toNumOrZero(v);
      }
    }
    let lastValid = out.find((v) => v !== null) ?? fallback;
    for (let fy = 0; fy < count; fy++) {
      if (out[fy] === null) out[fy] = lastValid;
      else lastValid = out[fy];
    }
    return out;
  };

  const manualRows = {};
  const siManual = statementInputs?.perfManualByYm && typeof statementInputs.perfManualByYm === "object"
    ? statementInputs.perfManualByYm
    : null;
  for (const rn of [8, 9, 16, 17, 24, 25, 32, 42]) {
    const rKey = `R${rn}`;
    const rec = byR.get(rn);
    const arr = rec ? extractNFromStmtRow_(rec, count, windowOffsetMonths) : blanksN(totalMonths);
    const hasByIdx = Boolean(
      rec?.fy_months_by_index && typeof rec.fy_months_by_index === "object" && !Array.isArray(rec.fy_months_by_index)
    );
    if (siManual && siManual[rKey] && typeof siManual[rKey] === "object") {
      for (let m = 0; m < totalMonths; m++) {
        const fyIdx = Math.floor(m / 12);
        const inLoadedWindow = m >= windowOffsetMonths && m < windowOffsetMonths + 36;
        const mCovered = Boolean(rec && ((hasByIdx && Array.isArray(rec.fy_months_by_index[String(fyIdx)])) || inLoadedWindow));
        if (mCovered) continue;
        const ym = fyCalendar?.months?.[m]?.ym || "";
        if (ym && !PROTOTYPE_KEYS.has(ym) && Object.prototype.hasOwnProperty.call(siManual[rKey], ym)) {
          arr[m] = siManual[rKey][ym] ?? "";
        }
      }
    }
    if (rec || (siManual && siManual[rKey])) {
      manualRows[rKey] = arr;
    }
  }

  return {
    actualMonthFlags,
    taxRateCashByFy: pickFyRates(55, 0.2, "cash"),
    taxRateDisplayByFy: pickFyRates(72, 0.19, "display"),
    manualRows,
  };
}

function extractDashboardMeta_(
  dashRows = [],
  outgoingItems = [],
  fyCount = 3,
  windowOffsetMonths = 0,
  { nbToFindRow = null, budgetResult = null, fyCalendar = null } = {}
) {
  const count = Math.max(3, Number(fyCount) || 3);
  const winFyOffset = Math.max(0, Math.floor((Number(windowOffsetMonths) || 0) / 12));
  const byR = new Map(dashRows.map((r) => [Number(r.row_index), r]));
  const row112 = (outgoingItems || []).find((r) => Number(r?.sheet_row_num) === 112);
  const a112 = toNumOrZero(row112?.raw_scalars?.["0"] ?? row112?.name ?? 0);

  const existingDashR88 = extractNFromStmtRow_(byR.get(88), count, windowOffsetMonths).map(toNumOrZero);
  const targetRow88 =
    Array.isArray(fyCalendar?.months) && fyCalendar.months.length > 0
      ? resolveEffectiveMonthlyTargets({
          fyMonths: fyCalendar.months,
          targetsConfig: nbToFindRow?.budget_rollups?.targetsConfig || null,
          budgetR26: budgetResult?.rows?.R26 || [],
          existingDashR88,
          legacyNbTargetsByYm: nbToFindRow?.ym_total_income_targets || null,
          legacyNbUseBudget: false,
          scope: "dashboard",
        }).targetValues
      : existingDashR88;

  const scenarios = [154, 174, 194].map((startR) => {
    const toggle = byR.get(startR);
    const pipelToggleByFy = new Array(count).fill(null);
    const nbToggleByFy = new Array(count).fill(null);
    const byIdxCovered = new Set();
    if (toggle?.fy_months_by_index && typeof toggle.fy_months_by_index === "object" && !Array.isArray(toggle.fy_months_by_index)) {
      for (let fy = 0; fy < count; fy++) {
        const arr = toggle.fy_months_by_index[String(fy)];
        if (Array.isArray(arr)) {
          if (arr.length > 0) byIdxCovered.add(fy);
          if (arr[0] != null) pipelToggleByFy[fy] = String(arr[0]);
          if (arr[1] != null) nbToggleByFy[fy] = String(arr[1]);
        }
      }
    }
    const winBands = [toggle?.fy1_months, toggle?.fy2_months, toggle?.fy3_months];
    for (let i = 0; i < 3; i++) {
      const fyIdx = winFyOffset + i;
      if (winFyOffset > 0 && byIdxCovered.has(fyIdx)) continue;
      if (fyIdx < count) {
        if (winBands[i]?.[0] != null) pipelToggleByFy[fyIdx] = String(winBands[i][0]);
        if (winBands[i]?.[1] != null) nbToggleByFy[fyIdx] = String(winBands[i][1]);
      }
    }
    let lastPipel = pipelToggleByFy.find((v) => v !== null) ?? "Pipel on";
    let lastNb = nbToggleByFy.find((v) => v !== null) ?? "NB on";
    for (let fy = 0; fy < count; fy++) {
      if (pipelToggleByFy[fy] === null) pipelToggleByFy[fy] = lastPipel;
      else lastPipel = pipelToggleByFy[fy];
      if (nbToggleByFy[fy] === null) nbToggleByFy[fy] = lastNb;
      else lastNb = nbToggleByFy[fy];
    }
    return {
      pipelToggleByFy,
      nbToggleByFy,
      legacyStaffRatioRow: /staff costs to/i.test(String(byR.get(startR + 16)?.line_label || "")),
      revDelta: extractNFromStmtRow_(byR.get(startR + 1), count, windowOffsetMonths).map(toNumOrZero),
      ohDelta: extractNFromStmtRow_(byR.get(startR + 2), count, windowOffsetMonths).map(toNumOrZero),
      salDelDelta: extractNFromStmtRow_(byR.get(startR + 3), count, windowOffsetMonths).map(toNumOrZero),
      salNonDelDelta: extractNFromStmtRow_(byR.get(startR + 4), count, windowOffsetMonths).map(toNumOrZero),
    };
  });

  const row98 = byR.get(98);
  const hasR98FyTotals = Boolean(
    row98 &&
      ((row98.fy1_total !== null && row98.fy1_total !== undefined) ||
        (row98.fy2_total !== null && row98.fy2_total !== undefined) ||
        (row98.fy3_total !== null && row98.fy3_total !== undefined))
  );

  const row77 = byR.get(77);
  const row78 = byR.get(78);
  const row80 = byR.get(80);
  const hasCustomH1SummaryW77 = Boolean(
    row77 &&
      row78 &&
      row80 &&
      typeof row77.fy2_months?.[1] === "number" &&
      Number.isFinite(row77.fy2_months[1])
  );

  return { a112, targetRow88, scenarios, hasR98FyTotals, hasCustomH1SummaryW77 };
}

function extractGpByPlMeta_(gpRows = [], fyCount = 3, windowOffsetMonths = 0, { statementInputs = null, fyCalendar = null } = {}) {
  const byR = new Map(gpRows.map((r) => [Number(r.row_index), r]));
  const get4 = (startR) => [0, 1, 2, 3].map((i) => extractNFromStmtRow_(byR.get(startR + i), fyCount, windowOffsetMonths).map(toNumOrZero));
  const salAlloc = get4(6);
  const divAlloc = get4(13);
  const contrAlloc = get4(20);
  const expAlloc = get4(34);

  const allocByPl = {};
  const siAlloc = statementInputs?.gpAllocByPlAndYm;
  const totalMonths = Math.max(36, (Number(fyCount) || 3) * 12);
  if (siAlloc && typeof siAlloc === "object") {
    for (const [plCode, pools] of Object.entries(siAlloc)) {
      if (!/^PL[1-9]\d*$/i.test(plCode) || !pools || typeof pools !== "object") continue;
      const plUpper = plCode.toUpperCase();
      const idx = Number(plUpper.slice(2)) - 1;
      const fillPool = (poolKey, baseArr4) => {
        const vec = idx >= 0 && idx < 4 && baseArr4[idx] ? [...baseArr4[idx]] : zerosN(totalMonths);
        const ymMap = pools[poolKey];
        if (ymMap && typeof ymMap === "object") {
          for (let m = 0; m < totalMonths; m++) {
            const ym = fyCalendar?.months?.[m]?.ym || "";
            if (ym && !PROTOTYPE_KEYS.has(ym) && Object.prototype.hasOwnProperty.call(ymMap, ym)) {
              vec[m] = toNumOrZero(ymMap[ym]);
            }
          }
        }
        return vec;
      };
      allocByPl[plUpper] = {
        sal: fillPool("sal", salAlloc),
        div: fillPool("div", divAlloc),
        contr: fillPool("contr", contrAlloc),
        exp: fillPool("exp", expAlloc),
      };
    }
  }

  return {
    salAlloc,
    divAlloc,
    contrAlloc,
    expAlloc,
    allocByPl,
  };
}

function extractNFromCashRow_(row, totalMonths = 36, windowOffsetMonths = 0) {
  const len = Math.max(36, Number(totalMonths) || 36);
  const fyCount = Math.max(3, Math.ceil(len / 12));
  const out = blanksN(len);
  if (!row) return out;
  const byIdx = row.fy_months_by_index;
  const byIdxCoveredBands = new Set();
  if (byIdx && typeof byIdx === "object" && !Array.isArray(byIdx)) {
    for (let fy = 0; fy < fyCount; fy++) {
      const arr = byIdx[String(fy)];
      if (!Array.isArray(arr)) continue;
      if (arr.length > 0) byIdxCoveredBands.add(fy);
      for (let i = 0; i < 12; i++) {
        const mIdx = fy * 12 + i;
        if (mIdx >= len) continue;
        const v = arr[i];
        out[mIdx] = v === undefined || v === null ? "" : v;
      }
    }
  }
  const winFyOff = Math.max(0, Math.floor((Number(windowOffsetMonths) || 0) / 12));
  const src = Array.isArray(row.monthly_values)
    ? row.monthly_values
    : Array.isArray(row.raw_row)
      ? row.raw_row.slice(1, 37)
      : [];
  for (let i = 0; i < Math.min(36, src.length); i++) {
    const winFyIdx = winFyOff + Math.floor(i / 12);
    if (winFyOff > 0 && byIdxCoveredBands.has(winFyIdx)) continue;
    const mIdx = windowOffsetMonths + i;
    if (mIdx < 0 || mIdx >= len) continue;
    const v = src[i];
    out[mIdx] = v === undefined || v === null ? "" : v;
  }
  return out;
}

function extractCashStaticMeta_(existingCashRows = [], cashAdjustments = [], calcsRollups = [], fyCalendar = null, windowOffsetMonths = 0) {
  const totalMonths = fyCalendar?.months?.length || 36;
  const monthByYm = fyCalendar?.monthByYm instanceof Map ? fyCalendar.monthByYm : null;
  const byR = new Map((existingCashRows || []).map((r) => [Number(r.row_index), r]));
  const cashVecByR = new Map();
  const getCashVec = (rn) => {
    if (!cashVecByR.has(rn)) cashVecByR.set(rn, extractNFromCashRow_(byR.get(rn), totalMonths, windowOffsetMonths));
    return cashVecByR.get(rn);
  };

  const resolveAdjMonthIdx = (a) => {
    const ymStr = String(a?.period_ym || "").trim();
    if (/^\d{4}-\d{2}$/.test(ymStr)) {
      return monthByYm?.get(ymStr)?.index ?? -1;
    }
    const colIdx = Number(a?.sheet_col_idx);
    if (!Number.isInteger(colIdx) || colIdx < 1 || colIdx > 36) return -1;
    const mIdx = windowOffsetMonths + (colIdx - 1);
    return mIdx >= 0 && mIdx < totalMonths ? mIdx : -1;
  };

  const adjKeys = new Set();
  const clearedCells = new Set();
  for (const a of cashAdjustments || []) {
    if (!a) continue;
    const rn = Number(a.sheet_row_num);
    const mIdx = resolveAdjMonthIdx(a);
    if (!Number.isInteger(rn) || mIdx < 0 || mIdx >= totalMonths) continue;
    adjKeys.add(`${rn}:${mIdx}`);
    if (!String(a.formula || "").trim() && a.raw_value === null && a.numeric_value === null && rn >= 4 && rn <= 76) {
      const storedVal = getCashVec(rn)[mIdx];
      if (storedVal === "") clearedCells.add(`${rn}:${mIdx}`);
    }
  }

  // Detect live M0 canonical R6 formula without a pulse_cash_adjustments record (e.g. Thrive)
  const r6Arr = getCashVec(6);
  const m0CalcsCashIn = toNumOrZero(calcsRollups?.[0]?.confirmed_cash_in);
  const m0R6Val = toNumOrZero(r6Arr[0]);
  const m0HasR6Formula =
    !adjKeys.has("6:0") && Math.abs(m0CalcsCashIn) > 0.01 && Math.abs(m0R6Val - m0CalcsCashIn) <= 0.05;

  // Detect early-month R63 static overrides lacking an R63 adjustment row where R21 carries a static override (e.g. Thrive R63 M1)
  const extraStaticOverrides = {};
  const r63Arr = getCashVec(63);
  for (const a of cashAdjustments || []) {
    if (!a || Number(a.sheet_row_num) !== 21) continue;
    const mIdx = resolveAdjMonthIdx(a);
    if (mIdx < 0 || mIdx >= Math.min(totalMonths, windowOffsetMonths + 4)) continue;
    if (adjKeys.has(`63:${mIdx}`)) continue;
    const f21 = String(a.formula || "").trim();
    if (f21.startsWith("=")) continue;
    const raw63 = r63Arr[mIdx];
    if (raw63 !== "" && raw63 !== null && raw63 !== undefined && Number.isFinite(Number(raw63))) {
      extraStaticOverrides[`63:${mIdx}`] = Number(raw63);
    }
  }

  return { m0HasR6Formula, extraStaticOverrides, clearedCells };
}

function extractVatInitialOverrides_(vatRows = [], vatQIdx, { windowOffsetMonths = 0, statementInputs = null, fyCalendar = null } = {}) {
  // Capture manual starting-quarter VAT payments (`m < 4`, ignoring any residual legacy 50,000 placeholder)
  const overrides = {};
  const byR = new Map(vatRows.map((r) => [Number(r.row_index), r]));
  const siVat = statementInputs?.vatInitialOverridesByYm;
  for (const rNum of [32, 33, 34, 35]) {
    const rowRec = byR.get(rNum);
    const fy0Arr =
      rowRec?.fy_months_by_index &&
      typeof rowRec.fy_months_by_index === "object" &&
      !Array.isArray(rowRec.fy_months_by_index) &&
      Array.isArray(rowRec.fy_months_by_index["0"])
        ? rowRec.fy_months_by_index["0"]
        : windowOffsetMonths === 0
          ? rowRec?.fy1_months || []
          : [];
    for (let m = 0; m < Math.min(4, fy0Arr.length); m++) {
      const raw = fy0Arr[m];
      if (raw === "" || raw === null || raw === undefined) continue;
      const val = toNumOrZero(raw);
      if (Math.abs(val - 50000) < 0.01 && vatQIdx === (m % 3) + 1) continue;
      if (Math.abs(val) > 0.01) {
        overrides[`${rNum}:${m}`] = val;
      }
    }
    if (siVat && typeof siVat === "object" && fyCalendar?.months) {
      for (let m = 0; m < Math.min(4, fyCalendar.months.length); m++) {
        const coveredByLoaded = Boolean(rowRec && fy0Arr.length > m);
        if (coveredByLoaded) continue;
        const ym = fyCalendar.months[m]?.ym || "";
        const ovKey = `${rNum}:${ym}`;
        if (ym && Object.prototype.hasOwnProperty.call(siVat, ovKey)) {
          overrides[`${rNum}:${m}`] = toNumOrZero(siVat[ovKey]);
        }
      }
    }
  }
  return overrides;
}

function extractSalariesSummaryOverridesFromRow_(nbToFindRow, totalMonths = 36, windowOffsetMonths = 0) {
  const out = {};
  const salRows = nbToFindRow?.salaries_rollups?.rows;
  if (!salRows || typeof salRows !== "object") return out;
  const checks = [
    ["65", "eaAvailable"],
    ["73", "hmrcCash"],
    ["74", "pensionCash"],
  ];
  for (const [rKey, fKey] of checks) {
    const rObj = salRows[rKey];
    if (!rObj || typeof rObj !== "object") continue;
    for (let bm = 0; bm < 36; bm++) {
      const m = windowOffsetMonths + bm;
      if (m < 0 || m >= totalMonths) continue;
      const colKey = String(11 + bm * 7);
      if (Object.prototype.hasOwnProperty.call(rObj, colKey)) {
        const val = rObj[colKey];
        if (typeof val === "number" && Number.isFinite(val)) {
          // Only numeric non-zero entries that override formula when stored as static
          if (rObj[`__static_${colKey}`] === true) out[`${m}:${fKey}`] = val;
        }
      }
    }
  }
  return out;
}

function hasBudgetFormulaInNb_(nbToFindRow) {
  if (!nbToFindRow || typeof nbToFindRow !== "object") return false;
  for (const mapObj of [nbToFindRow.field_formulas, nbToFindRow.custom_formulas]) {
    if (!mapObj || typeof mapObj !== "object") continue;
    for (const v of Object.values(mapObj)) {
      if (typeof v === "string" && /budget!|@\{budget\./i.test(v)) return true;
    }
  }
  return false;
}

const DAG_DOMAIN_ALIASES = Object.freeze({
  jobs: ["confirmed", "pipeline"],
  nbtofind: ["nb_to_find"],
  vat_actuals: ["outgoings"],
  recon: ["cash"],
  cashflow: ["cash"],
  gpbypl: ["gp_by_pl"],
  perf: ["performance"],
  dash: ["dashboard"],
  sal: ["salaries"],
  outg: ["outgoings"],
  bud: ["budget"],
});

const KNOWN_CANONICAL_DAG_DOMAINS = new Set([
  "confirmed",
  "pipeline",
  "salaries",
  "budget",
  "nb_to_find",
  "outgoings",
  "performance",
  "vat",
  "dashboard",
  "gp_by_pl",
  "cash",
  "year0",
]);

export function expandDirtyDagClosure_(dirtyDomains = null, { nbToFindRow = null } = {}) {
  const full = {
    isFull: true,
    runConfirmed: true,
    runPipeline: true,
    runCalcs: true,
    runSalaries: true,
    runBudget: true,
    runNb: true,
    runOutgoings: true,
    runPerf: true,
    runDash: true,
    runGp: true,
    runVat: true,
    runCash: true,
    runYear0: true,
  };
  if (!Array.isArray(dirtyDomains) || dirtyDomains.length === 0) return full;
  const rawTokens = dirtyDomains.map((d) => String(d || "").trim().toLowerCase()).filter(Boolean);
  if (rawTokens.length === 0) return full;

  const set = new Set();
  for (const tok of rawTokens) {
    if (tok === "full" || tok === "keyinfo") return full;
    if (Object.prototype.hasOwnProperty.call(DAG_DOMAIN_ALIASES, tok)) {
      for (const mapped of DAG_DOMAIN_ALIASES[tok]) set.add(mapped);
    } else if (KNOWN_CANONICAL_DAG_DOMAINS.has(tok)) {
      set.add(tok);
    } else {
      // Never silently drop unknown tokens mixed alongside known domains
      return full;
    }
  }
  if (set.size === 0) return full;

  const c = {
    isFull: false,
    runConfirmed: false,
    runPipeline: false,
    runCalcs: false,
    runSalaries: false,
    runBudget: false,
    runNb: false,
    runOutgoings: false,
    runPerf: false,
    runDash: false,
    runGp: false,
    runVat: false,
    runCash: false,
    runYear0: false,
  };

  if (set.has("confirmed")) {
    c.runConfirmed = c.runCalcs = c.runNb = c.runOutgoings = c.runPerf = c.runDash = c.runGp = c.runVat = c.runCash = true;
  }
  if (set.has("pipeline")) {
    c.runPipeline = c.runCalcs = c.runNb = c.runOutgoings = c.runPerf = c.runDash = c.runGp = c.runVat = c.runCash = true;
  }
  if (set.has("salaries")) {
    c.runSalaries = c.runOutgoings = c.runPerf = c.runDash = c.runGp = c.runVat = c.runCash = true;
  }
  if (set.has("budget")) {
    c.runBudget = true;
    const anyBudgetTarget = hasAnyBudgetTargetFy({
      targetsConfig: nbToFindRow?.budget_rollups?.targetsConfig || null,
      legacyNbUseBudget: String(nbToFindRow?.use_budget_for_targets || "").trim().toLowerCase() === "yes",
    });
    const budgetFeedsNb =
      !nbToFindRow ||
      (anyBudgetTarget && String(nbToFindRow.use_targets || "").trim().toLowerCase() === "yes") ||
      hasBudgetFormulaInNb_(nbToFindRow);
    if (budgetFeedsNb) {
      c.runNb = c.runOutgoings = c.runPerf = c.runDash = c.runGp = c.runVat = c.runCash = true;
    } else if (anyBudgetTarget) {
      c.runNb = true;
      c.runDash = true;
    }
  }
  if (set.has("nb_to_find")) {
    c.runNb = c.runOutgoings = c.runPerf = c.runDash = c.runGp = c.runVat = c.runCash = true;
  }
  if (set.has("outgoings")) {
    c.runOutgoings = c.runPerf = c.runDash = c.runGp = c.runVat = c.runCash = true;
  }
  if (set.has("performance")) {
    c.runOutgoings = c.runPerf = c.runDash = c.runGp = c.runVat = c.runCash = true;
  }
  if (set.has("vat")) {
    c.runVat = c.runCash = true;
  }
  if (set.has("dashboard")) {
    c.runDash = c.runGp = true;
  }
  if (set.has("gp_by_pl")) {
    c.runGp = true;
  }
  if (set.has("cash")) {
    c.runCash = true;
  }
  if (set.has("year0")) {
    c.runYear0 = true;
  }
  if (
    !c.runConfirmed && !c.runPipeline && !c.runSalaries && !c.runBudget && !c.runNb &&
    !c.runOutgoings && !c.runPerf && !c.runDash && !c.runGp && !c.runVat && !c.runCash && !c.runYear0
  ) {
    return full;
  }
  return c;
}

const DAG_STATE_SELECT_COLS =
  "id, client_id, client_name, scenario_id, fy_start_date, fy_count, reconciled_through_ym, pipeline_date_bucket, horizon_fy_idx, statement_inputs, domain_vectors, computed_at";

async function loadReconGridsForAdjustments_(supabase, cashAdjustments, { clientId, clientName }) {
  void clientName;
  const reconTabsNeeded = new Set();
  for (const adj of cashAdjustments || []) {
    const f = String(adj?.formula || "");
    const semF = String(adj?.semantic_formula || "");
    if (/IMPORTRANGE/i.test(f)) {
      const m = /"'?(\d{4})'?!/.exec(f) || /(\d{4})!/.exec(f);
      if (m?.[1]) reconTabsNeeded.add(m[1]);
    }
    const semRx = /\brecon\.(\d{4})\.cell:/g;
    let sm;
    while ((sm = semRx.exec(semF)) !== null) {
      if (sm[1]) reconTabsNeeded.add(sm[1]);
    }
  }
  if (reconTabsNeeded.size === 0 || !clientId || !supabase) return null;
  try {
    const monthKeys = [...reconTabsNeeded];
    const [periodsRes, items] = await Promise.all([
      supabase
        .from("bank_recon_periods")
        .select("month_key, period_frame, header_meta, row_count, platform_tag, raw_da1, is_complete, completion_value, raw_cr2")
        .eq("client_id", clientId)
        .in("month_key", monthKeys),
      fetchPaginatedByClientId_(
        supabase,
        "bank_recon_items",
        clientId,
        "month_key, row_index, item_type, txn_date, account_name, payee, particulars, reference, out_amount, in_amount, category, vat_applies, cp_flag_value, raw_cp, raw_row",
        (q) => q.in("month_key", monthKeys).order("row_index", { ascending: true })
      ),
    ]);
    if (periodsRes?.error) return null;
    const { projectReconPeriodToGrid } = await import("../relationalReconService.js");
    const itemsByMonth = new Map();
    for (const it of items || []) {
      const mk = String(it?.month_key || "").trim();
      if (!mk) continue;
      if (!itemsByMonth.has(mk)) itemsByMonth.set(mk, []);
      itemsByMonth.get(mk).push(it);
    }
    const loaded = Object.create(null);
    for (const period of periodsRes?.data || []) {
      const tabKey = String(period?.month_key || "").trim();
      if (!tabKey) continue;
      loaded[tabKey] = projectReconPeriodToGrid(period, itemsByMonth.get(tabKey) || []);
    }
    return Object.keys(loaded).length > 0 ? loaded : null;
  } catch {
    return null;
  }
}

/**
 * Loads relational inputs required to execute the pure relational financial
 * engine for `clientId` using paginated queries (0 blueprint / 0 2D grid reads).
 * When `dirtyDomains` is narrow and a valid `pulse_calc_dag_states` snapshot exists,
 * skips loading untouched upstream tables (e.g. `pulse_jobs` / `pulse_employees`).
 */
export async function loadPureRelationalInputs(supabase, clientId, { dirtyDomains = null } = {}) {
  if (!supabase || !clientId) {
    throw new Error("loadPureRelationalInputs requires valid supabase client and clientId.");
  }

  const wantsNarrow =
    Array.isArray(dirtyDomains) &&
    dirtyDomains.length > 0 &&
    !dirtyDomains.includes("keyinfo") &&
    !dirtyDomains.includes("full");

  if (wantsNarrow) {
    const stage5Status = await checkStage5SchemaStatus({ supabase }).catch(() => ({
      metricSeriesReady: false,
      jobRecognitionsReady: false,
      dagStatesReady: false,
      stage5Ready: false,
    }));
    if (stage5Status.stage5Ready) {
      const [clientRow, tenantKeyInfoRes, dagStateRow, nbToFindRows] = await Promise.all([
        supabase.from("clients").select("id, client_name, normalized_key, status, metadata").eq("id", clientId).maybeSingle().then((r) => r.data),
        loadTenantKeyInfo(clientId, { bypassCache: true, supabase }).catch(() => null),
        supabase
          .from("pulse_calc_dag_states")
          .select(DAG_STATE_SELECT_COLS)
          .eq("client_id", clientId)
          .eq("scenario_id", "base")
          .maybeSingle()
          .then((r) => r.data || null)
          .catch(() => null),
        fetchPaginatedByClientId_(supabase, "pulse_nb_to_find", clientId).catch(() => []),
      ]);
      let tenantKeyInfo = tenantKeyInfoRes;
      if (!tenantKeyInfo && clientRow) {
        tenantKeyInfo = extractTypedKeyInfoFromGrids({
          clientId,
          clientName: clientRow.client_name,
          normalizedKey: clientRow.normalized_key,
          clientKeyInfoGrid: null,
          existingTenantKeyInfo: null,
        });
      }
      const nbToFindRow = nbToFindRows[0] || null;
      const closure = expandDirtyDagClosure_(dirtyDomains, { nbToFindRow });
      const dv = unpackDomainVectorsFromStorage_(dagStateRow?.domain_vectors);
      const calBucket = computeClientCalendarBucket({ tenantKeyInfo, jobs: [] });
      let fyStartIso = "";
      try {
        fyStartIso = computeFyCalendar(tenantKeyInfo?.fy_start_date, { fyCount: 3 })?.fyStartIso || "";
      } catch {
        fyStartIso = "";
      }
      const canUseDagFastPath = Boolean(
        !closure.isFull &&
          dv &&
          dv.v === DAG_VECTORS_VERSION &&
          fyStartIso &&
          String(dv.fyStartIso || "") === fyStartIso &&
          Number(dv.totalMonths) >= 36 &&
          Number(dagStateRow.horizon_fy_idx || 0) === Number(calBucket.horizonFyIdx || 0) &&
          (closure.runPipeline ||
            calBucket.pipelineDateBucket === "STATIC" ||
            String(dagStateRow.pipeline_date_bucket || "") === String(calBucket.pipelineDateBucket || ""))
      );

      if (canUseDagFastPath) {
        const needJobs = closure.runConfirmed || closure.runPipeline || closure.runCalcs;
        const needEmployees = closure.runSalaries;
        const needOutgoings = closure.runOutgoings;
        const needBudget = closure.runBudget || ((closure.runDash || closure.runNb) && !dv?.budgetResult);
        const needStmts = closure.runPerf || closure.runDash || closure.runGp;
        const needVat = closure.runVat;
        const needCash = closure.runCash;
        const needYear0 = closure.runYear0;

        const stage3Status = (needOutgoings || needVat)
          ? await checkStage3SchemaStatus({ supabase }).catch(() => ({
              periodActualsReady: false,
              cashflowHorizonReady: false,
              nonOpSectionsReady: false,
            }))
          : { periodActualsReady: false, cashflowHorizonReady: true, nonOpSectionsReady: true };
        const adjStatus = (needEmployees || needBudget)
          ? await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }))
          : { schemaReady: false };

        const [
          jobs,
          invoices,
          expenses,
          retainerPeriods,
          retainerSeries,
          employees,
          employeeAdjustments,
          outgoingItems,
          contractorEntries,
          budgetItems,
          cashAdjustments,
          existingRollups,
          existingStatements,
          existingVatRows,
          existingCashRows,
          existingYear0Rows,
          vatPeriodActuals,
          outgoingPeriodTransactions,
        ] = await Promise.all([
          needJobs ? fetchPaginatedByClientId_(supabase, "pulse_jobs", clientId) : Promise.resolve([]),
          needJobs ? fetchPaginatedByClientId_(supabase, "pulse_job_invoices", clientId) : Promise.resolve([]),
          needJobs ? fetchPaginatedByClientId_(supabase, "pulse_job_expenses", clientId) : Promise.resolve([]),
          needJobs ? fetchPaginatedByClientId_(supabase, "pulse_retainer_periods", clientId) : Promise.resolve([]),
          needJobs ? fetchPaginatedByClientId_(supabase, "pulse_retainer_series", clientId, RETAINER_SERIES_SELECT_COLS) : Promise.resolve([]),
          needEmployees ? fetchPaginatedByClientId_(supabase, "pulse_employees", clientId) : Promise.resolve([]),
          (needEmployees || needBudget) && adjStatus.schemaReady
            ? fetchPaginatedByClientId_(supabase, "pulse_employee_adjustments", clientId, EMP_ADJ_SELECT_COLS)
            : Promise.resolve([]),
          needOutgoings || closure.runDash
            ? fetchPaginatedByClientId_(supabase, "pulse_outgoing_items", clientId)
            : Promise.resolve([]),
          needOutgoings ? fetchPaginatedByClientId_(supabase, "pulse_contractor_entries", clientId) : Promise.resolve([]),
          needBudget ? fetchPaginatedByClientId_(supabase, "pulse_budget_items", clientId) : Promise.resolve([]),
          needCash ? fetchPaginatedByClientId_(supabase, "pulse_cash_adjustments", clientId) : Promise.resolve([]),
          needJobs ? fetchPaginatedByClientId_(supabase, "pulse_job_monthly_rollups", clientId) : Promise.resolve([]),
          needStmts ? fetchPaginatedByClientId_(supabase, "pulse_financial_statements", clientId) : Promise.resolve([]),
          needVat ? fetchPaginatedByClientId_(supabase, "pulse_vat_schedules", clientId) : Promise.resolve([]),
          needCash ? fetchPaginatedByClientId_(supabase, "pulse_cashflow_lines", clientId) : Promise.resolve([]),
          needYear0 ? fetchPaginatedByClientId_(supabase, "pulse_year0_lines", clientId) : Promise.resolve([]),
          (needOutgoings || needVat) && stage3Status.periodActualsReady
            ? fetchPaginatedByClientId_(supabase, "pulse_vat_period_actuals", clientId)
            : Promise.resolve([]),
          needOutgoings && stage3Status.periodActualsReady
            ? fetchPaginatedByClientId_(supabase, "pulse_outgoing_period_transactions", clientId)
            : Promise.resolve([]),
        ]);

        const resolvedName = clientRow?.client_name || tenantKeyInfo?.client_name || "";
        const reconGrids = needCash
          ? await loadReconGridsForAdjustments_(supabase, cashAdjustments, { clientId, clientName: resolvedName })
          : null;

        return {
          clientId,
          clientName: resolvedName,
          clientRow,
          tenantKeyInfo,
          jobs,
          invoices,
          expenses,
          retainerPeriods,
          retainerSeries,
          employees,
          employeeAdjustments,
          outgoingItems,
          contractorEntries,
          budgetItems,
          nbToFindRow,
          cashAdjustments,
          existingRollups,
          existingStatements,
          existingVatRows,
          existingCashRows,
          existingYear0Rows,
          vatPeriodActuals,
          outgoingPeriodTransactions,
          stage3SchemaStatus: stage3Status,
          _stage5SchemaStatus: stage5Status,
          _dagState: dagStateRow,
          _dagClosure: closure,
          _dagSkipLoads: {
            skippedJobs: !needJobs,
            skippedEmployees: !needEmployees,
            skippedOutgoings: !needOutgoings,
            skippedBudget: !needBudget,
            skippedCash: !needCash,
            skippedYear0: !needYear0,
          },
          reconGrids,
        };
      }
    }
  }

  const [
    clientRow,
    tenantKeyInfoRes,
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    retainerSeries,
    employees,
    outgoingItems,
    contractorEntries,
    budgetItems,
    nbToFindRows,
    cashAdjustments,
    existingRollups,
    existingStatements,
    existingVatRows,
    existingCashRows,
    existingYear0Rows,
  ] = await Promise.all([
    supabase.from("clients").select("id, client_name, normalized_key, status, metadata").eq("id", clientId).maybeSingle().then((r) => r.data),
    loadTenantKeyInfo(clientId, { bypassCache: true, supabase }).catch(() => null),
    fetchPaginatedByClientId_(supabase, "pulse_jobs", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_job_invoices", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_job_expenses", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_retainer_periods", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_retainer_series", clientId, RETAINER_SERIES_SELECT_COLS),
    fetchPaginatedByClientId_(supabase, "pulse_employees", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_outgoing_items", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_contractor_entries", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_budget_items", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_nb_to_find", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_cash_adjustments", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_job_monthly_rollups", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_financial_statements", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_vat_schedules", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_cashflow_lines", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_year0_lines", clientId),
  ]);

  const stage3Status = await checkStage3SchemaStatus({ supabase }).catch(() => ({
    periodActualsReady: false,
    cashflowHorizonReady: false,
    nonOpSectionsReady: false,
  }));
  const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
  const [vatPeriodActuals, outgoingPeriodTransactions, employeeAdjustments] = await Promise.all([
    stage3Status.periodActualsReady
      ? fetchPaginatedByClientId_(supabase, "pulse_vat_period_actuals", clientId)
      : Promise.resolve([]),
    stage3Status.periodActualsReady
      ? fetchPaginatedByClientId_(supabase, "pulse_outgoing_period_transactions", clientId)
      : Promise.resolve([]),
    adjStatus.schemaReady
      ? fetchPaginatedByClientId_(supabase, "pulse_employee_adjustments", clientId, EMP_ADJ_SELECT_COLS)
      : Promise.resolve([]),
  ]);

  const stage5Status = await checkStage5SchemaStatus({ supabase }).catch(() => ({
    metricSeriesReady: false,
    jobRecognitionsReady: false,
    dagStatesReady: false,
    stage5Ready: false,
  }));
  let dagStateRow = null;
  if (stage5Status.dagStatesReady) {
    dagStateRow = await supabase
      .from("pulse_calc_dag_states")
      .select(DAG_STATE_SELECT_COLS)
      .eq("client_id", clientId)
      .eq("scenario_id", "base")
      .maybeSingle()
      .then((r) => r.data || null)
      .catch(() => null);
  }

  let tenantKeyInfo = tenantKeyInfoRes;
  if (!tenantKeyInfo && clientRow) {
    tenantKeyInfo = extractTypedKeyInfoFromGrids({
      clientId,
      clientName: clientRow.client_name,
      normalizedKey: clientRow.normalized_key,
      clientKeyInfoGrid: null,
      existingTenantKeyInfo: null,
    });
  }

  const resolvedName = clientRow?.client_name || tenantKeyInfo?.client_name || "";
  const reconGrids = await loadReconGridsForAdjustments_(supabase, cashAdjustments, {
    clientId,
    clientName: resolvedName,
  });

  return {
    clientId,
    clientName: resolvedName,
    clientRow,
    tenantKeyInfo,
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    retainerSeries,
    employees,
    outgoingItems,
    contractorEntries,
    budgetItems,
    nbToFindRow: nbToFindRows[0] || null,
    cashAdjustments,
    existingRollups,
    existingStatements,
    existingVatRows,
    existingCashRows,
    existingYear0Rows,
    vatPeriodActuals,
    outgoingPeriodTransactions,
    stage3SchemaStatus: stage3Status,
    _stage5SchemaStatus: stage5Status,
    _dagState: dagStateRow,
    _dagClosure: null,
    _dagSkipLoads: null,
    reconGrids,
  };
}

/**
 * Pure deterministic calculation execution over loaded relational inputs.
 * Performs ZERO DB queries and ZERO 2D grid allocations.
 */
export function runPureRelationalCalculation(inputs, options = {}) {
  const {
    tenantKeyInfo = {},
    jobs = [],
    invoices = [],
    expenses = [],
    retainerPeriods = [],
    retainerSeries = [],
    employees = [],
    employeeAdjustments = [],
    outgoingItems = [],
    contractorEntries = [],
    budgetItems = [],
    nbToFindRow = null,
    cashAdjustments = [],
    existingRollups = [],
    existingStatements = [],
    existingVatRows = [],
    existingYear0Rows = [],
    vatPeriodActuals = [],
    outgoingPeriodTransactions = [],
  } = inputs || {};

  const refDateIso =
    options.asOfDate ??
    (options.useStoredRollupDate && existingRollups[0]?.updated_at
      ? String(existingRollups[0].updated_at).slice(0, 10)
      : null);

  const dual = computeDualFyCalendars(tenantKeyInfo, {
    now: refDateIso ? new Date(`${String(refDateIso).slice(0, 10)}T12:00:00Z`) : new Date(),
    ...(options.forwardYearsAfterCurrent != null ? { forwardYearsAfterCurrent: options.forwardYearsAfterCurrent } : {}),
    ...(options.fyCount != null ? { minFyCount: options.fyCount } : {}),
  });
  const bridgeOffsetYears = dual.bridgeOffsetYears || 0;
  const windowOffsetMonths = bridgeOffsetYears * 12;

  let targetFyCount = 3;
  if (options.rollingHorizon === true) {
    targetFyCount = Math.max(dual.fyCount, bridgeOffsetYears + 3);
  } else if (options.fyCount != null) {
    targetFyCount = Math.max(3, Number(options.fyCount) || 3, bridgeOffsetYears + 3);
  } else if ((Number(tenantKeyInfo?.fy_count) || 3) > 3 || bridgeOffsetYears > 0) {
    targetFyCount = Math.max(3, Number(tenantKeyInfo?.fy_count) || 3, bridgeOffsetYears + 3);
  }

  const fyCalendar =
    targetFyCount === dual.fyCount
      ? dual.pulseFyCalendar
      : computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: targetFyCount });
  if (!fyCalendar || fyCalendar.months.length !== targetFyCount * 12) {
    throw new Error(`Invalid FY calendar start date: ${tenantKeyInfo.fy_start_date}`);
  }
  const bridgeFyCalendar = dual.bridgeFyCalendar;
  const totalMonths = fyCalendar.months.length;
  const fyCount = fyCalendar.fyCount;
  const allowRunRateContinuation =
    options.allowRunRateContinuation !== undefined
      ? Boolean(options.allowRunRateContinuation)
      : Boolean(options.rollingHorizon) || fyCount > 3;

  const statementInputs = options.statementInputs || inputs?._dagState?.statement_inputs || null;
  const requestedClosure = options.dirtyDomains
    ? expandDirtyDagClosure_(options.dirtyDomains, { nbToFindRow })
    : inputs?._dagClosure || null;
  const dv = unpackDomainVectorsFromStorage_(inputs?._dagState?.domain_vectors);
  const effectiveAllowPipelineOverflow =
    options.allowPipelineOverflow !== undefined ? Boolean(options.allowPipelineOverflow) : true;
  const effectiveLegacyGpByPlRow49 =
    options.useLegacyGpByPlRow49 !== undefined ? Boolean(options.useLegacyGpByPlRow49) : false;
  const effectiveLegacyRetainerSlot1Only =
    options.useLegacyRetainerSlot1Only !== undefined ? Boolean(options.useLegacyRetainerSlot1Only) : false;
  const canHydrateDag = Boolean(
    effectiveAllowPipelineOverflow === true &&
      effectiveLegacyGpByPlRow49 === false &&
      effectiveLegacyRetainerSlot1Only === false &&
      requestedClosure &&
      !requestedClosure.isFull &&
      dv &&
      dv.v === DAG_VECTORS_VERSION &&
      Number(dv.totalMonths) === totalMonths &&
      String(dv.fyStartIso || "") === String(fyCalendar.fyStartIso || "") &&
      Number(dv.windowOffsetMonths || 0) === windowOffsetMonths &&
      Boolean(dv.allowRunRateContinuation) === Boolean(allowRunRateContinuation) &&
      String(inputs?.clientRow?.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === String(dv.sheetBridgeMode || "")
  );
  const closure = canHydrateDag ? requestedClosure : expandDirtyDagClosure_(null);

  const hydrateJobVectors_ = (vecs) =>
    Array.isArray(vecs)
      ? vecs.map((v) => {
          if (!v || typeof v !== "object") return v;
          const hydratedMap =
            v.splitMap instanceof Map
              ? v.splitMap
              : v.splitMapObj && typeof v.splitMapObj === "object"
                ? new Map(Object.entries(v.splitMapObj))
                : v.splitMap && typeof v.splitMap === "object"
                  ? new Map(Object.entries(v.splitMap))
                  : new Map();
          return { ...v, splitMap: hydratedMap };
        })
      : null;

  let confirmedVectors = hydrateJobVectors_(dv?.confirmedVectors);
  if (closure.runConfirmed || !confirmedVectors) {
    confirmedVectors = computeJobVectors({
      jobs,
      invoices,
      expenses,
      retainerPeriods,
      retainerSeries,
      tenantKeyInfo,
      tabType: "confirmed",
      useLegacyRetainerSlot1Only: effectiveLegacyRetainerSlot1Only,
    });
  }

  let pipelineVectors = hydrateJobVectors_(dv?.pipelineVectors);
  if (closure.runPipeline || !pipelineVectors) {
    pipelineVectors = computeJobVectors({
      jobs,
      invoices,
      expenses,
      retainerPeriods,
      retainerSeries,
      tenantKeyInfo,
      tabType: "pipeline",
      asOfDate: refDateIso,
      allowPipelineOverflow: effectiveAllowPipelineOverflow,
    });
  }

  const pipelineBridgeOverflowJobs = [];
  if (String(inputs?.clientRow?.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === "live") {
    const invCountByJob = new Map();
    for (const inv of invoices || []) {
      if (inv?.job_id) invCountByJob.set(inv.job_id, (invCountByJob.get(inv.job_id) || 0) + 1);
    }
    const expCountByJob = new Map();
    for (const exp of expenses || []) {
      if (exp?.job_id) expCountByJob.set(exp.job_id, (expCountByJob.get(exp.job_id) || 0) + 1);
    }
    for (const j of jobs || []) {
      if (String(j?.tab_type || "").toLowerCase() !== "pipeline") continue;
      if (String(j?.copied_to_confirmed || "").trim().toLowerCase() === "yes") continue;
      if ((Number(j?.likelihood_pct) || 0) <= 0) continue;
      const invoiceCount = invCountByJob.get(j.id) || 0;
      const expenseCount = expCountByJob.get(j.id) || 0;
      if (invoiceCount > 3 || expenseCount > 3) {
        pipelineBridgeOverflowJobs.push({
          jobId: j.id,
          jobName: j.job_name || "",
          customerName: j.customer_name || "",
          invoiceCount,
          expenseCount,
        });
      }
    }
  }

  let calcsRollups = dv?.calcsRollups || null;
  let monthlyClientBreakdown = dv?.monthlyClientBreakdown || null;
  let recoveryRow226ByMonth = dv?.recoveryRow226ByMonth || null;
  if (closure.runCalcs || !calcsRollups || !recoveryRow226ByMonth) {
    calcsRollups = computeCalcsRollups({
      confirmedVectors,
      pipelineVectors,
      tenantKeyInfo,
      fyCalendar,
    });
    monthlyClientBreakdown = computeMonthlyClientBreakdown({
      confirmedVectors,
      pipelineVectors,
      tenantKeyInfo,
      fyCalendar,
    });
    if (closure.runConfirmed || !recoveryRow226ByMonth) {
      ({ recoveryRow226ByMonth } = computeRechargedExpensesByMonth({
        confirmedJobs: jobs,
        confirmedInvoices: invoices,
        fyCalendar,
      }));
    }
  }

  const salariesSummaryOverrides = {
    ...extractSalariesSummaryOverridesFromRow_(nbToFindRow, totalMonths, windowOffsetMonths),
    ...(options.salariesSummaryOverrides || {}),
  };

  const rawSalRollupsMeta =
    nbToFindRow?.salaries_rollups && typeof nbToFindRow.salaries_rollups === "object"
      ? nbToFindRow.salaries_rollups
      : {};
  const eaActualsByYm =
    options.eaActualsByYm && typeof options.eaActualsByYm === "object"
      ? options.eaActualsByYm
      : rawSalRollupsMeta?.eaActualsByYm && typeof rawSalRollupsMeta.eaActualsByYm === "object"
        ? rawSalRollupsMeta.eaActualsByYm
        : null;
  const eaOpeningBalance =
    options.eaOpeningBalance !== undefined
      ? options.eaOpeningBalance
      : rawSalRollupsMeta?.eaOpeningBalance !== undefined
        ? rawSalRollupsMeta.eaOpeningBalance
        : null;

  const statutoryRecoveryActualsByYm =
    options.statutoryRecoveryActualsByYm && typeof options.statutoryRecoveryActualsByYm === "object"
      ? options.statutoryRecoveryActualsByYm
      : rawSalRollupsMeta?.statutoryRecoveryActualsByYm &&
          typeof rawSalRollupsMeta.statutoryRecoveryActualsByYm === "object"
        ? rawSalRollupsMeta.statutoryRecoveryActualsByYm
        : null;

  const liveAdjustments = [];
  const budgetAdjustments = [];
  for (const adj of employeeAdjustments || []) {
    if (!adj || adj.enabled === false) continue;
    if (String(adj.scope || "live").toLowerCase() === "budget") budgetAdjustments.push(adj);
    else liveAdjustments.push(adj);
  }

  let salariesResult = dv?.salariesResult || null;
  if (closure.runSalaries || !salariesResult) {
    salariesResult = computeSalariesRollups({
      employees,
      tenantKeyInfo,
      fyCalendar,
      summaryOverrides: salariesSummaryOverrides,
      windowOffsetMonths,
      eaActualsByYm,
      eaOpeningBalance,
      salaryIncreaseRules: Array.isArray(nbToFindRow?.salaries_rollups?.salaryIncreaseRules)
        ? nbToFindRow.salaries_rollups.salaryIncreaseRules
        : [],
      employeeAdjustments: liveAdjustments,
      statutoryRecoveryActualsByYm,
    });
  }

  const hydrateNumArrayMap_ = (obj, numericKeys = false) => {
    if (!obj || typeof obj !== "object") return new Map();
    return new Map(
      Object.entries(obj)
        .filter(([k]) => !PROTOTYPE_KEYS.has(k))
        .map(([k, v]) => [numericKeys ? Number(k) : k, v])
    );
  };

  let budgetResult = dv?.budgetResult || null;
  if (closure.runBudget || !budgetResult) {
    budgetResult = computeBudgetModel({
      budgetItems,
      tenantKeyInfo,
      fyCalendar,
      windowOffsetMonths,
      salaryIncreaseRules: Array.isArray(nbToFindRow?.budget_rollups?.salaryIncreaseRules)
        ? nbToFindRow.budget_rollups.salaryIncreaseRules
        : [],
      employeeAdjustments: budgetAdjustments,
      perFyListsEnabled: Boolean(nbToFindRow?.budget_rollups?.perFyListsEnabled),
      salaryParityMinFyStartYm: nbToFindRow?.budget_rollups?.salaryParityMinFyStartYm || undefined,
      salaryParityByFy: nbToFindRow?.budget_rollups?.salaryParityByFy || null,
      assumedDirectCostsByFy: nbToFindRow?.budget_rollups?.assumedDirectCostsByFy || null,
      commissionsAssumptionsByFy: nbToFindRow?.budget_rollups?.commissionsAssumptionsByFy || null,
      plannedBonuses: Array.isArray(nbToFindRow?.budget_rollups?.plannedBonuses)
        ? nbToFindRow.budget_rollups.plannedBonuses
        : [],
      nonOperatingByFy: nbToFindRow?.budget_rollups?.nonOperatingByFy || null,
      corpTaxConfig: tenantKeyInfo?.key_info_extra?.corpTaxConfig || null,
      budgetLocksByFy: nbToFindRow?.budget_rollups?.budgetLocksByFy || null,
    });
  } else {
    budgetResult = {
      ...dv.budgetResult,
      salaryItemMonthlyByRow:
        dv.budgetResult.salaryItemMonthlyByRow instanceof Map
          ? dv.budgetResult.salaryItemMonthlyByRow
          : hydrateNumArrayMap_(dv.budgetResult.salaryItemMonthlyByRowObj, true),
      salaryItemMonthlyById:
        dv.budgetResult.salaryItemMonthlyById instanceof Map
          ? dv.budgetResult.salaryItemMonthlyById
          : hydrateNumArrayMap_(dv.budgetResult.salaryItemMonthlyByIdObj, false),
      salaryItemCostPmByRow:
        dv.budgetResult.salaryItemCostPmByRow instanceof Map
          ? dv.budgetResult.salaryItemCostPmByRow
          : hydrateNumArrayMap_(dv.budgetResult.salaryItemCostPmByRowObj, true),
      salaryItemCostPmById:
        dv.budgetResult.salaryItemCostPmById instanceof Map
          ? dv.budgetResult.salaryItemCostPmById
          : hydrateNumArrayMap_(dv.budgetResult.salaryItemCostPmByIdObj, false),
      salaryItemCostPmByFyAndRow:
        dv.budgetResult.salaryItemCostPmByFyAndRow instanceof Map
          ? dv.budgetResult.salaryItemCostPmByFyAndRow
          : hydrateNumArrayMap_(dv.budgetResult.salaryItemCostPmByFyAndRowObj, false),
    };
  }

  let nbToFindResult = dv?.nbToFindResult || null;
  if (closure.runNb || !nbToFindResult) {
    nbToFindResult = computeNbToFind({
      nbToFindRow,
      budgetResult,
      calcsRollups,
      tenantKeyInfo,
      fyCalendar,
      windowOffsetMonths,
    });
  }

  const perfStmts = existingStatements.filter((r) => r.statement_type === "performance");
  const dashStmts = existingStatements.filter((r) => r.statement_type === "dashboard");
  const gpStmts = existingStatements.filter((r) => r.statement_type === "gp_by_pl");

  const perfMeta =
    options.perfMeta ||
    (!closure.runPerf && statementInputs?.perfMeta ? statementInputs.perfMeta : null) ||
    extractPerfMeta_(perfStmts, fyCount, windowOffsetMonths, { statementInputs, fyCalendar });
  const dashboardMeta =
    options.dashboardMeta ||
    (!closure.runDash && statementInputs?.dashboardMeta ? statementInputs.dashboardMeta : null) ||
    extractDashboardMeta_(dashStmts, outgoingItems, fyCount, windowOffsetMonths, {
      nbToFindRow,
      budgetResult,
      fyCalendar,
    });
  const gpByPlMeta =
    options.gpByPlMeta ||
    (!closure.runGp && statementInputs?.gpByPlMeta ? statementInputs.gpByPlMeta : null) ||
    extractGpByPlMeta_(gpStmts, fyCount, windowOffsetMonths, { statementInputs, fyCalendar });
  const outgoingsExtraMeta =
    options.outgoingsExtraMeta ||
    (closure.runOutgoings
      ? extractOutgoingsExtraMeta_(nbToFindRow, totalMonths, windowOffsetMonths, {
          outgoingItems,
          vatPeriodActuals,
          outgoingPeriodTransactions,
          fyCalendar,
        })
      : null);
  const vatQIdx = computeVatQuarterIndex(tenantKeyInfo, fyCalendar);
  const vatOverrides =
    options.vatOverrides ||
    (!closure.runVat && statementInputs?.vatOverrides ? statementInputs.vatOverrides : null) ||
    extractVatInitialOverrides_(existingVatRows, vatQIdx, { windowOffsetMonths, statementInputs, fyCalendar });

  let outgoingsResult = null;
  if (!closure.runOutgoings && dv?.outgoingsResult) {
    outgoingsResult = {
      ...dv.outgoingsResult,
      rowValuesBySheetNum:
        dv.outgoingsResult.rowValuesBySheetNum instanceof Map
          ? dv.outgoingsResult.rowValuesBySheetNum
          : new Map(
              Object.entries(dv.outgoingsResult.rowValuesBySheetNumObj || {}).map(([k, v]) => [Number(k), v])
            ),
      rowValuesByItemId:
        dv.outgoingsResult.rowValuesByItemId instanceof Map
          ? dv.outgoingsResult.rowValuesByItemId
          : new Map(
              Object.entries(dv.outgoingsResult.rowValuesByItemIdObj || {}).filter(([k]) => !PROTOTYPE_KEYS.has(k))
            ),
    };
    if (closure.runVat && Array.isArray(vatPeriodActuals) && fyCalendar?.monthByYm) {
      const nextR304 = blanksN(totalMonths);
      const nextR305 = blanksN(totalMonths);
      for (const vr of vatPeriodActuals) {
        const ym = String(vr?.period_ym || "").trim();
        const mIdx = ym ? fyCalendar.monthByYm.get(ym)?.index : undefined;
        if (!Number.isInteger(mIdx) || mIdx < 0 || mIdx >= totalMonths) continue;
        if (vr.cash_vat_actual !== null && vr.cash_vat_actual !== undefined && vr.cash_vat_actual !== "") {
          nextR304[mIdx] = toNumOrZero(vr.cash_vat_actual);
        }
        if (vr.accrual_vat_actual !== null && vr.accrual_vat_actual !== undefined && vr.accrual_vat_actual !== "") {
          nextR305[mIdx] = toNumOrZero(vr.accrual_vat_actual);
        }
      }
      outgoingsResult.R304 = nextR304;
      outgoingsResult.R305 = nextR305;
    }
  } else {
    outgoingsResult = computeOutgoingsRollups({
      outgoingItems,
      contractorEntries,
      salariesResult,
      calcsRollups,
      nbToFindResult,
      rechargedByMonth: recoveryRow226ByMonth,
      actualMonthFlags: perfMeta.actualMonthFlags,
      outgoingsExtraMeta: outgoingsExtraMeta || extractOutgoingsExtraMeta_(nbToFindRow, totalMonths, windowOffsetMonths, { outgoingItems, vatPeriodActuals, outgoingPeriodTransactions, fyCalendar }),
      tenantKeyInfo,
      fyCalendar,
      allowRunRateContinuation,
      windowOffsetMonths,
    });
  }

  let performanceResult = dv?.performanceResult || null;
  if (closure.runPerf || !performanceResult) {
    performanceResult = computePerformance({
      calcsRollups,
      nbToFindResult,
      outgoingsResult,
      tenantKeyInfo,
      fyCalendar,
      perfMeta,
    });
  }

  let dashboardResult = dv?.dashboardResult || null;
  if (closure.runDash || !dashboardResult) {
    dashboardResult = computeDashboard({
      performanceResult,
      calcsRollups,
      outgoingsResult,
      tenantKeyInfo,
      dashboardMeta,
    });
  }

  let gpByPlResult = dv?.gpByPlResult || null;
  if (closure.runGp || !gpByPlResult) {
    gpByPlResult = computeGpByPl({
      calcsRollups,
      outgoingsResult,
      dashboardResult,
      tenantKeyInfo,
      gpByPlMeta,
      useLegacyGpByPlRow49: effectiveLegacyGpByPlRow49,
    });
  }

  let vatResult = dv?.vatResult || null;
  if (closure.runVat || !vatResult) {
    vatResult = computeVat({
      calcsRollups,
      outgoingsResult,
      tenantKeyInfo,
      fyCalendar,
      vatOverrides,
    });
  }

  let cashStaticMeta = dv?.cashStaticMeta
    ? {
        ...dv.cashStaticMeta,
        clearedCells:
          dv.cashStaticMeta.clearedCells instanceof Set
            ? dv.cashStaticMeta.clearedCells
            : new Set(Array.isArray(dv.cashStaticMeta.clearedCellsArr) ? dv.cashStaticMeta.clearedCellsArr : []),
      }
    : null;
  let cashResult = dv?.cashResult || null;
  if (closure.runCash || !cashResult) {
    cashStaticMeta =
      options.cashStaticMeta || extractCashStaticMeta_(inputs.existingCashRows, cashAdjustments, calcsRollups, fyCalendar, windowOffsetMonths);
    cashResult = computeCash({
      calcsRollups,
      outgoingsResult,
      performanceResult,
      vatResult,
      cashAdjustments,
      cashStaticMeta,
      tenantKeyInfo,
      fyCalendar,
      reconGrids: inputs?.reconGrids || options.reconGrids || null,
      windowOffsetMonths,
    });
  }

  let year0Result = dv?.year0Result || null;
  if (closure.runYear0 || !year0Result) {
    year0Result = computeYear0({
      year0Lines: existingYear0Rows,
      tenantKeyInfo,
    });
  }

  const nbCashResult = computeNbToFindCashflowSeries({
    fyCalendar,
    fyCount,
    tenantKeyInfo,
    nbToFindResult,
    outgoingsResult,
    calcsRollups,
    performanceResult,
  });

  return {
    fyCalendar,
    bridgeFyCalendar,
    bridgeOffsetYears,
    fyCount,
    allowRunRateContinuation,
    tenantKeyInfo,
    confirmedVectors,
    pipelineVectors,
    calcsRollups,
    monthlyClientBreakdown,
    recoveryRow226ByMonth,
    salariesResult,
    budgetResult,
    nbToFindResult,
    outgoingsResult,
    performanceResult,
    dashboardResult,
    gpByPlResult,
    vatResult,
    cashResult,
    nbCashResult,
    year0Result,
    dagClosureUsed: closure,
    hydratedFromDag: canHydrateDag,
    meta: { vatOverrides, cashStaticMeta, perfMeta, dashboardMeta, gpByPlMeta, pipelineBridgeOverflowJobs },
  };
}

// ============================================================================
// PERSISTENCE BUILDERS (Normalized SQL Tables)
// ============================================================================

function parseRollupHeaderStartYm_(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    return computeFyCalendar(val, { fyCount: 1 })?.months?.[0]?.ym || "";
  }
  const s = String(val).trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}/.test(s)) return s.slice(0, 7);
  if (/^\d{4,5}(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 25000 && n < 90000) return computeFyCalendar(n, { fyCount: 1 })?.months?.[0]?.ym || "";
  }
  const m = /^([A-Za-z]{3})[a-z]*[\s\-']+(\d{2,4})$/.exec(s);
  if (m) {
    const mons = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const mi = mons.indexOf(m[1].toLowerCase());
    if (mi >= 0) {
      let yr = parseInt(m[2], 10);
      if (yr < 100) yr += 2000;
      return `${yr}-${String(mi + 1).padStart(2, "0")}`;
    }
  }
  return "";
}

export function isTransientPostgrestError_(err) {
  if (!err) return false;
  if (String(err?.code || "").trim() === "PGRST002") return true;
  const msg = String(err?.message || err || "");
  return /schema cache|PGRST002|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
    msg
  );
}

export async function upsertInChunks_(
  supabase,
  table,
  rows,
  onConflict,
  { concurrency = 3, retryDelaysMs = [400, 1200] } = {}
) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const CHUNK_SIZE = 300;
  const CONCURRENCY = Math.min(3, Math.max(1, Number(concurrency) || 3));
  const chunks = [];
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    chunks.push(rows.slice(i, i + CHUNK_SIZE));
  }
  const runChunkWithRetry = async (chunk) => {
    const maxAttempts = 1 + (Array.isArray(retryDelaysMs) ? retryDelaysMs.length : 0);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await supabase.from(table).upsert(chunk, { onConflict });
        if (!res?.error) return res;
        if (!isTransientPostgrestError_(res.error) || attempt >= maxAttempts - 1) {
          throw new Error(`${table} upsert failed: ${res.error.message}`);
        }
      } catch (err) {
        if (!isTransientPostgrestError_(err) || attempt >= maxAttempts - 1) {
          if (String(err?.message || "").startsWith(`${table} upsert failed:`)) throw err;
          throw new Error(`${table} upsert failed: ${err?.message || err}`);
        }
      }
      const delayMs = Number(retryDelaysMs[attempt]) || 400;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  };
  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const batch = chunks.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map((chunk) => runChunkWithRetry(chunk)));
  }
}

function refreshRow1MonthHeaders_(prevRow, bridgeMonths, allFyMonths, fyCount, persistAllFys, nowIso, { clientId, clientName, statementType = null, scheme = null } = {}) {
  if (!Array.isArray(bridgeMonths) || bridgeMonths.length < 36) return null;
  const pickCell = (prevCell, mObj) => {
    if (!mObj) return prevCell ?? "";
    if (typeof prevCell === "number" && Number.isFinite(prevCell)) return mObj.startSerial ?? mObj.label ?? "";
    return mObj.label || "";
  };
  const fy1 = bridgeMonths.slice(0, 12).map((m, i) => pickCell(prevRow?.fy1_months?.[i], m));
  const fy2 = bridgeMonths.slice(12, 24).map((m, i) => pickCell(prevRow?.fy2_months?.[i], m));
  const fy3 = bridgeMonths.slice(24, 36).map((m, i) => pickCell(prevRow?.fy3_months?.[i], m));
  const rawRow = Array.isArray(prevRow?.raw_row) ? [...prevRow.raw_row] : new Array(50).fill("");
  while (rawRow.length < 50) rawRow.push("");
  for (let i = 0; i < 12; i++) {
    rawRow[6 + i] = fy1[i] ?? "";
    rawRow[21 + i] = fy2[i] ?? "";
    rawRow[36 + i] = fy3[i] ?? "";
  }
  const payload = {
    client_id: clientId,
    client_name: clientName,
    ...(statementType ? { statement_type: statementType, section: prevRow?.section || "" } : {}),
    ...(scheme !== null ? { scheme: prevRow?.scheme || scheme } : {}),
    row_index: 1,
    line_label: prevRow?.line_label || "",
    fy1_months: fy1,
    ...(statementType ? { fy1_total: prevRow?.fy1_total ?? null } : {}),
    fy2_months: fy2,
    ...(statementType ? { fy2_total: prevRow?.fy2_total ?? null } : {}),
    fy3_months: fy3,
    ...(statementType ? { fy3_total: prevRow?.fy3_total ?? null } : {}),
    raw_row: rawRow,
    updated_at: nowIso,
  };
  if (persistAllFys && Array.isArray(allFyMonths)) {
    const fyMonthsByIndex = {};
    for (let fy = 0; fy < fyCount; fy++) {
      const prevBand = prevRow?.fy_months_by_index?.[String(fy)];
      fyMonthsByIndex[String(fy)] = Array.from({ length: 12 }, (_, i) => {
        const mObj = allFyMonths[fy * 12 + i];
        const prevC = Array.isArray(prevBand) ? prevBand[i] : prevRow?.fy1_months?.[i];
        return pickCell(prevC, mObj);
      });
    }
    payload.fy_months_by_index = fyMonthsByIndex;
    if (statementType) payload.fy_totals_by_index = prevRow?.fy_totals_by_index || {};
  }
  return payload;
}

function buildStatementUpsertRows_(
  clientId,
  clientName,
  statementType,
  existingRows,
  computedRows,
  computedFyTotals,
  nowIso,
  { fyCount = 3, windowOffsetMonths = 0, persistAllFys = false, bridgeMonths = null, allFyMonths = null } = {}
) {
  const hasExisting = Array.isArray(existingRows) && existingRows.length > 0;
  const seedExisting = hasExisting
    ? existingRows
    : buildCanonicalStatementSkeletonRows({ clientId, clientName, statementType, nowIso });
  const existingByRow = new Map(seedExisting.map((r) => [Number(r.row_index), r]));
  const processedRowNums = new Set();
  const out = [];
  const winFyOffset = Math.max(0, Math.floor((Number(windowOffsetMonths) || 0) / 12));
  const wStart = winFyOffset * 12;

  for (const [rKey, arrN] of Object.entries(computedRows)) {
    const rNum = Number(rKey.slice(1));
    if (!Number.isInteger(rNum) || rNum <= 0) continue;
    const prev = existingByRow.get(rNum);
    if (!prev) continue; // Preserve existing schema/row topology verbatim
    processedRowNums.add(rNum);

    const fy1 = arrN.slice(wStart, wStart + 12);
    const fy2 = arrN.slice(wStart + 12, wStart + 24);
    const fy3 = arrN.slice(wStart + 24, wStart + 36);
    const t1 = computedFyTotals?.[winFyOffset]?.[rKey] ?? prev.fy1_total;
    const t2 = computedFyTotals?.[winFyOffset + 1]?.[rKey] ?? prev.fy2_total;
    const t3 = computedFyTotals?.[winFyOffset + 2]?.[rKey] ?? prev.fy3_total;

    const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(50).fill("");
    while (rawRow.length < 50) rawRow.push("");
    for (let i = 0; i < 12; i++) {
      rawRow[6 + i] = fy1[i] ?? "";
      rawRow[21 + i] = fy2[i] ?? "";
      rawRow[36 + i] = fy3[i] ?? "";
    }
    if (t1 !== null && t1 !== undefined) rawRow[19] = t1;
    if (t2 !== null && t2 !== undefined) rawRow[34] = t2;
    if (t3 !== null && t3 !== undefined) rawRow[49] = t3;

    const rowPayload = {
      client_id: clientId,
      client_name: clientName,
      statement_type: statementType,
      row_index: rNum,
      section: prev.section || "",
      line_label: prev.line_label || "",
      fy1_months: fy1,
      fy1_total: typeof t1 === "number" && Number.isFinite(t1) ? t1 : null,
      fy2_months: fy2,
      fy2_total: typeof t2 === "number" && Number.isFinite(t2) ? t2 : null,
      fy3_months: fy3,
      fy3_total: typeof t3 === "number" && Number.isFinite(t3) ? t3 : null,
      raw_row: rawRow,
      updated_at: nowIso,
    };

    if (persistAllFys) {
      const fyMonthsByIndex = {};
      const fyTotalsByIndex = {};
      for (let fy = 0; fy < fyCount; fy++) {
        fyMonthsByIndex[String(fy)] = arrN.slice(fy * 12, fy * 12 + 12);
        const tot = computedFyTotals?.[fy]?.[rKey];
        if (tot !== undefined && tot !== "" && Number.isFinite(Number(tot))) {
          fyTotalsByIndex[String(fy)] = Number(tot);
        }
      }
      rowPayload.fy_months_by_index = fyMonthsByIndex;
      rowPayload.fy_totals_by_index = fyTotalsByIndex;
    }

    out.push(rowPayload);
  }

  // Persist FY-total-only rows (e.g., Performance R66/R67, Dashboard scenario delta totals R155..R198)
  if (Array.isArray(computedFyTotals)) {
    const fyOnlyKeys = new Set();
    for (const fyMap of computedFyTotals) {
      if (!fyMap || typeof fyMap !== "object") continue;
      for (const k of Object.keys(fyMap)) fyOnlyKeys.add(k);
    }
    for (const rKey of fyOnlyKeys) {
      const rNum = Number(rKey.slice(1));
      if (!Number.isInteger(rNum) || rNum <= 0 || processedRowNums.has(rNum)) continue;
      const prev = existingByRow.get(rNum);
      if (!prev) continue;
      processedRowNums.add(rNum);

      const t1 = computedFyTotals?.[winFyOffset]?.[rKey] ?? prev.fy1_total;
      const t2 = computedFyTotals?.[winFyOffset + 1]?.[rKey] ?? prev.fy2_total;
      const t3 = computedFyTotals?.[winFyOffset + 2]?.[rKey] ?? prev.fy3_total;

      const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(50).fill("");
      while (rawRow.length < 50) rawRow.push("");
      if (t1 !== null && t1 !== undefined) rawRow[19] = t1;
      if (t2 !== null && t2 !== undefined) rawRow[34] = t2;
      if (t3 !== null && t3 !== undefined) rawRow[49] = t3;

      const rowPayload = {
        client_id: clientId,
        client_name: clientName,
        statement_type: statementType,
        row_index: rNum,
        section: prev.section || "",
        line_label: prev.line_label || "",
        fy1_months: Array.isArray(prev.fy1_months) ? prev.fy1_months : rawRow.slice(6, 18),
        fy1_total: typeof t1 === "number" && Number.isFinite(t1) ? t1 : null,
        fy2_months: Array.isArray(prev.fy2_months) ? prev.fy2_months : rawRow.slice(21, 33),
        fy2_total: typeof t2 === "number" && Number.isFinite(t2) ? t2 : null,
        fy3_months: Array.isArray(prev.fy3_months) ? prev.fy3_months : rawRow.slice(36, 48),
        fy3_total: typeof t3 === "number" && Number.isFinite(t3) ? t3 : null,
        raw_row: rawRow,
        updated_at: nowIso,
      };

      if (persistAllFys) {
        const fyTotalsByIndex = {};
        for (let fy = 0; fy < fyCount; fy++) {
          const tot = computedFyTotals?.[fy]?.[rKey];
          if (tot !== undefined && tot !== "" && Number.isFinite(Number(tot))) {
            fyTotalsByIndex[String(fy)] = Number(tot);
          }
        }
        rowPayload.fy_months_by_index =
          prev.fy_months_by_index && typeof prev.fy_months_by_index === "object" && !Array.isArray(prev.fy_months_by_index)
            ? prev.fy_months_by_index
            : {
                "0": rowPayload.fy1_months,
                "1": rowPayload.fy2_months,
                "2": rowPayload.fy3_months,
              };
        rowPayload.fy_totals_by_index = fyTotalsByIndex;
      }

      out.push(rowPayload);
    }
  }

  // Emit static header/divider skeleton rows when initializing a freshly onboarded client
    if (!hasExisting) {
    for (const prev of seedExisting) {
      const rNum = Number(prev.row_index);
      if (!Number.isInteger(rNum) || rNum <= 0 || processedRowNums.has(rNum)) continue;
      processedRowNums.add(rNum);
      if (rNum === 1 && Array.isArray(bridgeMonths) && bridgeMonths.length >= 36) {
        const hdr = refreshRow1MonthHeaders_(prev, bridgeMonths, allFyMonths, fyCount, persistAllFys, nowIso, {
          clientId,
          clientName,
          statementType,
        });
        if (hdr) {
          out.push(hdr);
          continue;
        }
      }
      const rowPayload = {
        client_id: clientId,
        client_name: clientName,
        statement_type: statementType,
        row_index: rNum,
        section: prev.section || "",
        line_label: prev.line_label || "",
        fy1_months: Array.isArray(prev.fy1_months) ? prev.fy1_months : new Array(12).fill(""),
        fy1_total: null,
        fy2_months: Array.isArray(prev.fy2_months) ? prev.fy2_months : new Array(12).fill(""),
        fy2_total: null,
        fy3_months: Array.isArray(prev.fy3_months) ? prev.fy3_months : new Array(12).fill(""),
        fy3_total: null,
        raw_row: Array.isArray(prev.raw_row) ? prev.raw_row : new Array(50).fill(""),
        updated_at: nowIso,
      };
      if (persistAllFys) {
        const fyMonthsByIndex = {};
        for (let fy = 0; fy < fyCount; fy++) {
          fyMonthsByIndex[String(fy)] = new Array(12).fill("");
        }
        rowPayload.fy_months_by_index = fyMonthsByIndex;
        rowPayload.fy_totals_by_index = {};
      }
      out.push(rowPayload);
    }
  } else if (!processedRowNums.has(1) && existingByRow.has(1) && Array.isArray(bridgeMonths) && bridgeMonths.length >= 36) {
    const prevR1 = existingByRow.get(1);
    const hasMonthHdr = Array.isArray(prevR1?.fy1_months) && prevR1.fy1_months.some((v) => v !== "" && v !== null && v !== undefined);
    if (hasMonthHdr || statementType === "performance" || statementType === "gp_by_pl") {
      const hdr = refreshRow1MonthHeaders_(prevR1, bridgeMonths, allFyMonths, fyCount, persistAllFys, nowIso, {
        clientId,
        clientName,
        statementType,
      });
      if (hdr) out.push(hdr);
    }
  }

  return out;
}

function addMonthsIsoYm_(baseYm, deltaMonths) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(baseYm || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + deltaMonths, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function buildYear0Yms_(fyStartIso) {
  const startYm = String(fyStartIso || "").slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(startYm)) return [];
  return Array.from({ length: 12 }, (_, m) => addMonthsIsoYm_(startYm, m - 12));
}

export function serializeDomainVectorsForDag_({ inputs, result }) {
  const serializeVectors_ = (vecs) =>
    (vecs || []).map((v) => {
      if (!v || typeof v !== "object") return v;
      const splitMapObj =
        v.splitMap instanceof Map
          ? Object.fromEntries(v.splitMap.entries())
          : v.splitMapObj && typeof v.splitMapObj === "object"
            ? v.splitMapObj
            : v.splitMap && typeof v.splitMap === "object"
              ? v.splitMap
              : {};
      const clone = { ...v, splitMapObj };
      delete clone.splitMap;
      return clone;
    });

  const mapToPlain_ = (mp) => {
    if (!(mp instanceof Map)) return {};
    const out = {};
    for (const [k, v] of mp.entries()) {
      const ks = String(k);
      if (!PROTOTYPE_KEYS.has(ks)) out[ks] = v;
    }
    return out;
  };

  const outg = result?.outgoingsResult || {};
  const rowValuesBySheetNumObj = mapToPlain_(outg.rowValuesBySheetNum);
  const rowValuesByItemIdObj = mapToPlain_(outg.rowValuesByItemId);
  const serializedOutg = { ...outg, rowValuesBySheetNumObj, rowValuesByItemIdObj };
  delete serializedOutg.rowValuesBySheetNum;
  delete serializedOutg.rowValuesByItemId;

  let serializedBudget = result?.budgetResult || null;
  if (serializedBudget && typeof serializedBudget === "object") {
    serializedBudget = {
      ...serializedBudget,
      salaryItemMonthlyByRowObj: mapToPlain_(serializedBudget.salaryItemMonthlyByRow),
      salaryItemMonthlyByIdObj: mapToPlain_(serializedBudget.salaryItemMonthlyById),
      salaryItemCostPmByRowObj: mapToPlain_(serializedBudget.salaryItemCostPmByRow),
      salaryItemCostPmByIdObj: mapToPlain_(serializedBudget.salaryItemCostPmById),
      salaryItemCostPmByFyAndRowObj: mapToPlain_(serializedBudget.salaryItemCostPmByFyAndRow),
    };
    delete serializedBudget.salaryItemMonthlyByRow;
    delete serializedBudget.salaryItemMonthlyById;
    delete serializedBudget.salaryItemCostPmByRow;
    delete serializedBudget.salaryItemCostPmById;
    delete serializedBudget.salaryItemCostPmByFyAndRow;
  }

  let serializedCashMeta = result?.meta?.cashStaticMeta || null;
  if (serializedCashMeta && typeof serializedCashMeta === "object") {
    serializedCashMeta = {
      ...serializedCashMeta,
      clearedCellsArr:
        serializedCashMeta.clearedCells instanceof Set
          ? [...serializedCashMeta.clearedCells]
          : Array.isArray(serializedCashMeta.clearedCellsArr)
            ? serializedCashMeta.clearedCellsArr
            : [],
    };
    delete serializedCashMeta.clearedCells;
  }

  return {
    v: DAG_VECTORS_VERSION,
    totalMonths: result?.fyCalendar?.months?.length || 36,
    fyStartIso: result?.fyCalendar?.fyStartIso || "",
    windowOffsetMonths: (Number(result?.bridgeOffsetYears) || 0) * 12,
    allowRunRateContinuation: Boolean(result?.allowRunRateContinuation),
    sheetBridgeMode: String(inputs?.clientRow?.metadata?.sheet_bridge_mode || "").trim().toLowerCase(),
    confirmedVectors: serializeVectors_(result?.confirmedVectors),
    pipelineVectors: serializeVectors_(result?.pipelineVectors),
    calcsRollups: result?.calcsRollups || [],
    monthlyClientBreakdown: result?.monthlyClientBreakdown || [],
    recoveryRow226ByMonth: result?.recoveryRow226ByMonth || [],
    salariesResult: result?.salariesResult || null,
    budgetResult: serializedBudget,
    nbToFindResult: result?.nbToFindResult || null,
    outgoingsResult: serializedOutg,
    performanceResult: result?.performanceResult || null,
    dashboardResult: result?.dashboardResult || null,
    gpByPlResult: result?.gpByPlResult || null,
    vatResult: result?.vatResult || null,
    cashResult: result?.cashResult || null,
    year0Result: result?.year0Result || null,
    cashStaticMeta: serializedCashMeta,
  };
}

export const DAG_VECTORS_GZIP_ENCODING = "gzip+base64";
const _unpackedDomainVectorsMemo = new WeakMap();

/**
 * Losslessly compresses a serialized `domain_vectors` object as a compact
 * `{ v, encoding: "gzip+base64", gz }` JSONB envelope so large clients stay far
 * below Supabase PostgREST's statement timeout on upsert.
 */
export function packDomainVectorsForStorage_(plainDv) {
  if (!plainDv || typeof plainDv !== "object" || Array.isArray(plainDv)) return plainDv;
  if (plainDv.encoding === DAG_VECTORS_GZIP_ENCODING && typeof plainDv.gz === "string") {
    return plainDv;
  }
  const jsonStr = JSON.stringify(plainDv);
  const gz = gzipSync(Buffer.from(jsonStr, "utf8"), { level: 6 }).toString("base64");
  return {
    v: Number(plainDv.v) || DAG_VECTORS_VERSION,
    encoding: DAG_VECTORS_GZIP_ENCODING,
    gz,
  };
}

/**
 * Transparently decompresses packed `{ encoding: "gzip+base64", gz }` envelopes
 * while passing legacy uncompressed `domain_vectors` objects through unchanged.
 */
export function unpackDomainVectorsFromStorage_(rawDv) {
  if (!rawDv || typeof rawDv !== "object" || Array.isArray(rawDv)) return null;
  if (rawDv.encoding === DAG_VECTORS_GZIP_ENCODING && typeof rawDv.gz === "string") {
    if (rawDv.gz.length > 12 * 1024 * 1024) {
      return null;
    }
    if (_unpackedDomainVectorsMemo.has(rawDv)) {
      return _unpackedDomainVectorsMemo.get(rawDv);
    }
    try {
      const inflated = gunzipSync(Buffer.from(rawDv.gz, "base64"), { maxOutputLength: 32 * 1024 * 1024 });
      const unpacked = JSON.parse(inflated.toString("utf8"));
      if (unpacked && typeof unpacked === "object" && !Array.isArray(unpacked)) {
        _unpackedDomainVectorsMemo.set(rawDv, unpacked);
        return unpacked;
      }
      return null;
    } catch {
      return null;
    }
  }
  return rawDv;
}

function buildStatementInputsForDag_({ prevStatementInputs = null, result }) {
  const fyMonths = result?.fyCalendar?.months || [];
  const fyCount = Math.max(1, Number(result?.fyCalendar?.fyCount) || 3);
  const perfRows = result?.performanceResult?.rows || {};
  const perfMeta = result?.meta?.perfMeta || {};
  const vatOverrides = result?.meta?.vatOverrides || {};
  const prev = prevStatementInputs && typeof prevStatementInputs === "object" ? prevStatementInputs : {};

  const actualMonths = { ...(prev.actualMonths || {}) };
  let reconciledThroughYm = "";
  for (let m = 0; m < fyMonths.length; m++) {
    const ym = fyMonths[m]?.ym;
    if (!ym) continue;
    const st = String(perfRows.R2?.[m] || perfMeta.actualMonthFlags?.[m] || "Forecast").trim();
    const norm = st.toLowerCase() === "actual" ? "Actual" : "Forecast";
    actualMonths[ym] = norm;
    if (norm === "Actual" && ym > reconciledThroughYm) reconciledThroughYm = ym;
  }

  const perfManualByYm = { ...(prev.perfManualByYm || {}) };
  for (const rn of [8, 9, 16, 17, 24, 25, 32, 42]) {
    const rKey = `R${rn}`;
    const arr = perfRows[rKey];
    if (!Array.isArray(arr)) continue;
    const map = {};
    for (let m = 0; m < fyMonths.length; m++) {
      const ym = fyMonths[m]?.ym;
      const v = arr[m];
      if (ym && !isBlankMetricCell_(v)) map[ym] = v;
    }
    if (Object.keys(map).length > 0) perfManualByYm[rKey] = map;
    else delete perfManualByYm[rKey];
  }

  const taxRatesByFy = { cash: {}, display: {} };
  for (let fy = 0; fy < fyCount; fy++) {
    const fyYm = fyMonths[fy * 12]?.ym;
    if (!fyYm) continue;
    if (perfMeta.taxRateCashByFy?.[fy] !== undefined) taxRatesByFy.cash[fyYm] = perfMeta.taxRateCashByFy[fy];
    if (perfMeta.taxRateDisplayByFy?.[fy] !== undefined) taxRatesByFy.display[fyYm] = perfMeta.taxRateDisplayByFy[fy];
  }

  const vatInitialOverridesByYm = {};
  for (const [k, v] of Object.entries(vatOverrides || {})) {
    const [rNumStr, mIdxStr] = k.split(":");
    const mIdx = Number(mIdxStr);
    const ym = Number.isInteger(mIdx) ? fyMonths[mIdx]?.ym : null;
    if (rNumStr && ym && v !== undefined && v !== null && v !== "") {
      vatInitialOverridesByYm[`${rNumStr}:${ym}`] = v;
    }
  }

  const next = {
    ...prev,
    actualMonths,
    perfManualByYm,
    taxRatesByFy,
    vatInitialOverridesByYm,
    perfMeta,
    dashboardMeta: result?.meta?.dashboardMeta || prev.dashboardMeta || null,
    gpByPlMeta: result?.meta?.gpByPlMeta || prev.gpByPlMeta || null,
    vatOverrides,
  };
  return { statementInputs: next, reconciledThroughYm };
}

function buildContinuousMetricSeriesRows_({
  clientId,
  clientName,
  scenarioId = "base",
  result,
  inputs,
  scopes,
  nowIso,
}) {
  const fyMonths = result?.fyCalendar?.months || [];
  const fyCount = Math.max(1, Number(result?.fyCalendar?.fyCount) || 3);
  const y0Yms = buildYear0Yms_(result?.fyCalendar?.fyStartIso);
  const dedup = new Map();

  const pushCell = (scope, metricKey, plKey, periodYm, rowIndex, lineLabel, val) => {
    if (!scope || !metricKey || !periodYm || isBlankMetricCell_(val)) return;
    let numericValue = null;
    let textValue = null;
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return;
      numericValue = val;
    } else {
      const s = String(val).trim();
      if (!s) return;
      if (/^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(s)) {
        const n = Number(s);
        if (!Number.isFinite(n)) return;
        numericValue = n;
      } else {
        textValue = s;
      }
    }
    const cleanPl = String(plKey || "");
    const dk = `${scope}::${metricKey}::${cleanPl}::${periodYm}`;
    dedup.set(dk, {
      client_id: clientId,
      client_name: clientName,
      scenario_id: scenarioId,
      statement_scope: scope,
      metric_key: String(metricKey),
      product_line_key: cleanPl,
      period_ym: String(periodYm),
      row_index: rowIndex ?? null,
      line_label: String(lineLabel || ""),
      numeric_value: numericValue,
      text_value: textValue,
      metadata: {},
      updated_at: nowIso,
    });
  };

  const stmtLabelLookup = (stmtType) => {
    const m = new Map();
    for (const sk of buildCanonicalStatementSkeletonRows({ statementType: stmtType })) {
      if (sk?.row_index && sk.line_label) m.set(Number(sk.row_index), sk.line_label);
    }
    for (const r of inputs?.existingStatements || []) {
      if (r.statement_type === stmtType && r.row_index && (r.line_label || !m.has(Number(r.row_index)))) {
        m.set(Number(r.row_index), r.line_label || "");
      }
    }
    return m;
  };

  const emitRowSeries = (scope, rowsObj, fyTotalsArr, labelByRowMap) => {
    for (const [rKey, arrN] of Object.entries(rowsObj || {})) {
      if (!/^R\d+$/.test(rKey) || !Array.isArray(arrN)) continue;
      const rNum = Number(rKey.slice(1));
      const lbl = labelByRowMap?.get(rNum) || (scope === "cashflow" ? CASH_ROW_LABELS[rNum] || "" : "");
      for (let m = 0; m < fyMonths.length; m++) {
        const ym = fyMonths[m]?.ym;
        if (ym) pushCell(scope, rKey, "", ym, rNum, lbl, arrN[m]);
      }
    }
    if (Array.isArray(fyTotalsArr)) {
      for (let fy = 0; fy < Math.min(fyCount, fyTotalsArr.length); fy++) {
        const fyStartYm = fyMonths[fy * 12]?.ym;
        if (!fyStartYm || !fyTotalsArr[fy]) continue;
        const fyKey = `FY:${fyStartYm}`;
        for (const [rKey, tot] of Object.entries(fyTotalsArr[fy])) {
          if (!/^R\d+$/.test(rKey)) continue;
          const rNum = Number(rKey.slice(1));
          const lbl = labelByRowMap?.get(rNum) || "";
          pushCell(scope, rKey, "", fyKey, rNum, lbl, tot);
        }
      }
    }
  };

  if (scopes.has("performance")) {
    emitRowSeries("performance", result.performanceResult?.rows, result.performanceResult?.fyTotals, stmtLabelLookup("performance"));
  }
  if (scopes.has("dashboard")) {
    const dashLabels = stmtLabelLookup("dashboard");
    emitRowSeries("dashboard", result.dashboardResult?.rows, result.dashboardResult?.fyTotals, dashLabels);
    const byPl = result.dashboardResult?.byProductLine;
    if (byPl && Array.isArray(byPl.productLines)) {
      const mFields = [
        ["pl:confirmed_retainer", "confirmedRetainer"],
        ["pl:pipeline_retainer", "pipelineRetainer"],
        ["pl:confirmed_project", "confirmedProject"],
        ["pl:pipeline_project", "pipelineProject"],
        ["pl:total_sales", "totalSales"],
        ["pl:share_pct", "sharePct"],
      ];
      for (const pl of byPl.productLines) {
        const lbl = byPl.labelsByPl?.[pl] || pl;
        const mo = byPl.monthly?.[pl];
        if (!mo) continue;
        for (const [mKey, prop] of mFields) {
          const arr = mo[prop];
          if (!Array.isArray(arr)) continue;
          for (let m = 0; m < fyMonths.length; m++) {
            const ym = fyMonths[m]?.ym;
            const v = arr[m];
            if (ym && Math.abs(toNumOrZero(v)) > 1e-9) {
              pushCell("dashboard", mKey, pl, ym, null, lbl, v);
            }
          }
        }
        for (let fy = 0; fy < Math.min(fyCount, (byPl.fyTotals || []).length); fy++) {
          const fyStartYm = fyMonths[fy * 12]?.ym;
          const fyData = byPl.fyTotals?.[fy]?.[pl];
          if (!fyStartYm || !fyData) continue;
          const fyKey = `FY:${fyStartYm}`;
          for (const [mKey, prop] of mFields) {
            const v = fyData[prop];
            if (Math.abs(toNumOrZero(v)) > 1e-9) {
              pushCell("dashboard", mKey, pl, fyKey, null, lbl, v);
            }
          }
        }
      }
    }
  }
  if (scopes.has("gp_by_pl")) {
    emitRowSeries("gp_by_pl", result.gpByPlResult?.rows, result.gpByPlResult?.fyTotals, stmtLabelLookup("gp_by_pl"));
    const byPl = result.gpByPlResult?.byProductLine;
    if (byPl && Array.isArray(byPl.productLines)) {
      const gpFields = [
        ["gp_pl:sal_alloc", "salAlloc"],
        ["gp_pl:div_alloc", "divAlloc"],
        ["gp_pl:contr_alloc", "contrAlloc"],
        ["gp_pl:staff_alloc", "staffAlloc"],
        ["gp_pl:exp_alloc", "expAlloc"],
        ["gp_pl:retainer_sales", "retainerSales"],
        ["gp_pl:project_sales", "projectSales"],
        ["gp_pl:total_sales", "totalSales"],
        ["gp_pl:delivery_staff", "deliveryStaff"],
        ["gp_pl:delivery_expenses", "deliveryExpenses"],
        ["gp_pl:direct_costs", "directCosts"],
        ["gp_pl:total_cos", "totalCos"],
        ["gp_pl:gross_profit", "grossProfit"],
        ["gp_pl:gp_margin", "gpMargin"],
      ];
      for (const pl of byPl.productLines) {
        const lbl = byPl.labelsByPl?.[pl] || pl;
        const mo = byPl.metricsByPl?.[pl];
        if (!mo) continue;
        for (const [mKey, prop] of gpFields) {
          const arr = mo[prop];
          if (!Array.isArray(arr)) continue;
          for (let m = 0; m < fyMonths.length; m++) {
            const ym = fyMonths[m]?.ym;
            const v = arr[m];
            if (ym && Math.abs(toNumOrZero(v)) > 1e-9) {
              pushCell("gp_by_pl", mKey, pl, ym, null, lbl, v);
            }
          }
        }
        for (let fy = 0; fy < Math.min(fyCount, (byPl.fyTotals || []).length); fy++) {
          const fyStartYm = fyMonths[fy * 12]?.ym;
          const fyData = byPl.fyTotals?.[fy]?.[pl];
          if (!fyStartYm || !fyData) continue;
          const fyKey = `FY:${fyStartYm}`;
          for (const [mKey, prop] of gpFields) {
            const v = fyData[prop];
            if (Math.abs(toNumOrZero(v)) > 1e-9) {
              pushCell("gp_by_pl", mKey, pl, fyKey, null, lbl, v);
            }
          }
        }
      }
    }
  }
  if (scopes.has("vat")) {
    const vatLabelMap = new Map();
    for (const sk of buildCanonicalVatSkeletonRows()) {
      if (sk?.row_index && sk.line_label) vatLabelMap.set(Number(sk.row_index), sk.line_label);
    }
    for (const r of inputs?.existingVatRows || []) {
      if (r?.row_index && (r.line_label || !vatLabelMap.has(Number(r.row_index)))) {
        vatLabelMap.set(Number(r.row_index), r.line_label || "");
      }
    }
    const vatFyTotals = Array.from({ length: fyCount }, (_, fy) => {
      const s = fy * 12;
      const e = s + 12;
      const out = {};
      for (const [rKey, arrN] of Object.entries(result.vatResult?.rows || {})) {
        if (Array.isArray(arrN)) out[rKey] = arrN.slice(s, e).reduce((acc, v) => acc + toNumOrZero(v), 0);
      }
      return out;
    });
    emitRowSeries("vat", result.vatResult?.rows, vatFyTotals, vatLabelMap);
  }
  if (scopes.has("cashflow")) {
    const cashLabelMap = new Map((inputs?.existingCashRows || []).map((r) => [Number(r.row_index), r.line_label || ""]));
    emitRowSeries("cashflow", result.cashResult?.rows, null, cashLabelMap);
    const nbSeries = result.nbCashResult?.series;
    if (nbSeries && result.nbCashResult?.hasAnyNb) {
      const NB_LABELS = {
        nb_cash_in: "New business cash incoming",
        nb_direct_costs_out: "New business direct costs outgoing",
        nb_making_up_cos_delta: "New business making up cost of sales delta",
        nb_vat_delta: "New business VAT delta",
        nb_profit_share_delta: "New business profit share delta",
        nb_corp_tax_delta: "New business corporation tax delta",
        nb_net_cash_delta: "New business net cash delta",
        nb_cumulative_cash_delta: "New business cumulative cash delta",
      };
      for (const mk of NB_CASH_METRIC_KEYS) {
        const arr = nbSeries[mk];
        if (!Array.isArray(arr)) continue;
        for (let m = 0; m < fyMonths.length; m++) {
          const ym = fyMonths[m]?.ym;
          const v = arr[m];
          if (ym && Math.abs(toNumOrZero(v)) > 1e-6) {
            pushCell("cashflow", mk, "", ym, null, NB_LABELS[mk] || mk, v);
          }
        }
      }
    }
  }
  if (scopes.has("budget")) {
    const CANONICAL_BUDGET_LABELS = {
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
    };
    const budgetLabelMap = new Map(Object.entries(CANONICAL_BUDGET_LABELS).map(([k, v]) => [Number(k), v]));
    const budRows = inputs?.nbToFindRow?.budget_rollups?.rows;
    if (budRows && typeof budRows === "object") {
      for (const [r0Key, rowObj] of Object.entries(budRows)) {
        const rn = Number(r0Key) + 1;
        const lbl = String(rowObj?.["0"] || "").trim();
        if (Number.isInteger(rn) && rn > 0 && lbl) budgetLabelMap.set(rn, lbl);
      }
    }
    for (const bi of inputs?.budgetItems || []) {
      const rn = Number(bi?.sheet_row_num);
      const nm = String(bi?.name || "").trim();
      if (Number.isInteger(rn) && rn > 0 && nm) budgetLabelMap.set(rn, nm);
    }
    emitRowSeries("budget", result.budgetResult?.rows, result.budgetResult?.fyTotals, budgetLabelMap);
  }
  if (scopes.has("nb_to_find")) {
    emitRowSeries("nb_to_find", result.nbToFindResult, null, new Map());
  }
  if (scopes.has("calcs")) {
    const calcFields = [
      "confirmed_revenue",
      "confirmed_net_income",
      "confirmed_direct_costs",
      "pipeline_revenue",
      "pipeline_income",
      "pipeline_direct_costs",
      "confirmed_cash_in",
      "pipeline_cash_in",
      "confirmed_direct_costs_out",
      "pipeline_direct_costs_out",
    ];
    for (const cr of result.calcsRollups || []) {
      if (!cr?.ym) continue;
      for (const fk of calcFields) {
        const val = toNumOrZero(cr[fk]);
        if (val !== 0) pushCell("calcs", fk, "", cr.ym, null, fk, val);
      }
    }
  }
  if (scopes.has("year0") && y0Yms.length === 12) {
    const hasExistingY0 = Array.isArray(inputs?.existingYear0Rows) && inputs.existingYear0Rows.length > 0;
    const effY0 = hasExistingY0
      ? inputs.existingYear0Rows
      : buildCanonicalYear0SkeletonRows({ clientId, clientName, nowIso });
    const compY0Rows = result.year0Result?.rows || {};
    const compY0Tots = result.year0Result?.totals || {};
    const y0StartKey = `FY:${y0Yms[0]}`;
    const y0Handled = new Set();
    for (const row of effY0) {
      const rn = Number(row.row_index);
      if (!Number.isInteger(rn) || rn <= 1) continue;
      const rKey = `R${rn}`;
      y0Handled.add(rn);
      const arr12 = Array.isArray(compY0Rows[rKey]) ? compY0Rows[rKey] : row.fy0_months;
      if (Array.isArray(arr12)) {
        for (let m = 0; m < 12; m++) {
          pushCell("year0", rKey, "", y0Yms[m], rn, row.line_label || "", arr12[m]);
        }
      }
      const totVal = Object.prototype.hasOwnProperty.call(compY0Tots, rKey) ? compY0Tots[rKey] : row.fy0_total;
      if (totVal !== null && totVal !== undefined && totVal !== "") {
        pushCell("year0", rKey, "", y0StartKey, rn, row.line_label || "", totVal);
      }
    }
    for (const [rKey, arr12] of Object.entries(compY0Rows)) {
      if (!/^R\d+$/.test(rKey)) continue;
      const rn = Number(rKey.slice(1));
      if (y0Handled.has(rn) || !Array.isArray(arr12)) continue;
      for (let m = 0; m < 12; m++) {
        pushCell("year0", rKey, "", y0Yms[m], rn, "", arr12[m]);
      }
      if (Object.prototype.hasOwnProperty.call(compY0Tots, rKey)) {
        pushCell("year0", rKey, "", y0StartKey, rn, "", compY0Tots[rKey]);
      }
    }
  }
  if (scopes.has("outgoings") && result.outgoingsResult && typeof result.outgoingsResult === "object") {
    const outgSrc =
      result.outgoingsResult.rows && typeof result.outgoingsResult.rows === "object"
        ? result.outgoingsResult.rows
        : result.outgoingsResult;
    const OUTG_SCOPE_LABELS = {
      R111: "Making up cost of sales",
      R113: "Total contractors",
      R114: "Total contractors (including making up CoS)",
      R120: "Delivery dividends",
      R121: "Non-delivery dividends",
      R225: "Recharged expenses forecast",
      R226: "Recharged expenses recovery",
      R227: "Total delivery overheads",
      R228: "Total non-delivery overheads",
      R242: "Contractors cash",
      R246: "Other cost of sales cash",
      R247: "VAT-inclusive contractors cash",
      R250: "Other overheads cash",
      R273: "Non-operating income total",
      R293: "Non-operating expenses total",
      R304: "Other non-operating income cash",
      R305: "Other non-operating expenses cash",
    };
    const outgLabelMap = new Map(Object.entries(OUTG_SCOPE_LABELS).map(([k, v]) => [Number(k.slice(1)), v]));
    const outgRowsFiltered = {};
    for (const k of Object.keys(OUTG_SCOPE_LABELS)) {
      if (Array.isArray(outgSrc[k])) outgRowsFiltered[k] = outgSrc[k];
    }
    const outgFyTotals = Array.isArray(result.outgoingsResult.fyTotals)
      ? result.outgoingsResult.fyTotals
      : Array.from({ length: fyCount }, (_, fy) => {
          const s = fy * 12;
          const e = s + 12;
          const out = {};
          for (const [rKey, arrN] of Object.entries(outgRowsFiltered)) {
            if (Array.isArray(arrN)) {
              out[rKey] = Math.round(arrN.slice(s, e).reduce((acc, v) => acc + toNumOrZero(v), 0) * 100) / 100;
            }
          }
          return out;
        });
    emitRowSeries("outgoings", outgRowsFiltered, outgFyTotals, outgLabelMap);
  }
  if (scopes.has("salaries") && result.salariesResult && typeof result.salariesResult === "object") {
    if (Array.isArray(result.salariesResult.monthlyRollups) && result.salariesResult.monthlyRollups.length > 0) {
      const SAL_ROLLUP_FIELDS = [
        ["R60", "grossStaffCost", 60, "Gross staff cost"],
        ["O60", "deliveryGrossStaffCost", 60, "Delivery gross staff cost"],
        ["Q60", "nonDeliveryGrossStaffCost", 60, "Non-delivery gross staff cost"],
        ["R62", "netDeliveryStaffCost", 62, "Net delivery staff cost"],
        ["R63", "netNonDeliveryStaffCost", 63, "Net non-delivery staff cost"],
        ["R65", "eaAnnualReset", 65, "EA annual reset"],
        ["R66", "eaAvailable", 66, "EA available"],
        ["R67", "eaClaimed", 67, "EA claimed"],
        ["R68", "erNicPayable", 68, "Employer NIC payable"],
        ["R69", "eaRemaining", 69, "EA remaining"],
        ["R71", "hmrcPayable", 71, "HMRC payable"],
        ["R73", "netPayCash", 73, "Net pay cash"],
        ["R74", "hmrcCash", 74, "HMRC cash"],
        ["R75", "pensionCash", 75, "Pension cash"],
        ["R77", "totalSalariesCash", 77, "Total salaries cash"],
        ["emp_comm_gross", "empCommGrossStaffCost", null, "Employee commission gross cost"],
        ["emp_comm_net_del", "empCommNetDeliveryStaffCost", null, "Employee commission net delivery cost"],
        ["emp_comm_net_non_del", "empCommNetNonDeliveryStaffCost", null, "Employee commission net non-delivery cost"],
      ];
      for (const mr of result.salariesResult.monthlyRollups) {
        const ym = mr?.ym || fyMonths[mr?.monthIndex]?.ym;
        if (!ym) continue;
        for (const [mKey, prop, rNum, lbl] of SAL_ROLLUP_FIELDS) {
          const val = mr[prop];
          if (val !== undefined && val !== null && val !== "" && Number.isFinite(Number(val))) {
            pushCell("salaries", mKey, "", ym, rNum, lbl, Number(val));
          }
        }
      }
      for (let fy = 0; fy < fyCount; fy++) {
        const fyStartYm = fyMonths[fy * 12]?.ym;
        if (!fyStartYm) continue;
        const fyKey = `FY:${fyStartYm}`;
        const slice = result.salariesResult.monthlyRollups.slice(fy * 12, fy * 12 + 12);
        if (slice.length === 0) continue;
        for (const [mKey, prop, rNum, lbl] of SAL_ROLLUP_FIELDS) {
          let sum = 0;
          let hasNum = false;
          for (const mr of slice) {
            const v = mr?.[prop];
            if (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v))) {
              sum += Number(v);
              hasNum = true;
            }
          }
          if (hasNum) pushCell("salaries", mKey, "", fyKey, rNum, lbl, Math.round(sum * 100) / 100);
        }
      }
    } else if (result.salariesResult.rows && typeof result.salariesResult.rows === "object") {
      const salLabelMap = new Map();
      for (const rKey of Object.keys(result.salariesResult.rows)) {
        if (/^R\d+$/.test(rKey)) salLabelMap.set(Number(rKey.slice(1)), `Salaries ${rKey}`);
      }
      emitRowSeries("salaries", result.salariesResult.rows, result.salariesResult.fyTotals, salLabelMap);
    }
  }

  return [...dedup.values()];
}

export async function deleteIdsInChunks_(
  supabase,
  table,
  clientId,
  ids,
  { retryDelaysMs = [400, 1200] } = {}
) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const maxAttempts = 1 + (Array.isArray(retryDelaysMs) ? retryDelaysMs.length : 0);
  for (let i = 0; i < ids.length; i += 250) {
    const chunk = ids.slice(i, i + 250);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const { error } = await supabase.from(table).delete().eq("client_id", clientId).in("id", chunk);
        if (!error) break;
        if (!isTransientPostgrestError_(error) || attempt >= maxAttempts - 1) {
          throw new Error(`${table} delete failed: ${error.message}`);
        }
      } catch (err) {
        if (!isTransientPostgrestError_(err) || attempt >= maxAttempts - 1) {
          if (String(err?.message || "").startsWith(`${table} delete failed:`)) throw err;
          throw new Error(`${table} delete failed: ${err?.message || err}`);
        }
      }
      const delayMs = Number(retryDelaysMs[attempt]) || 400;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

async function persistStage5ContinuousArtifacts_({
  supabase,
  clientId,
  clientName,
  scenarioId = "base",
  inputs,
  result,
  closure,
  nowIso,
  readConcurrency = 8,
  writeConcurrency = 4,
}) {
  const scopes = new Set();
  if (closure.isFull || closure.runCalcs) scopes.add("calcs");
  if (closure.isFull || closure.runPerf) scopes.add("performance");
  if (closure.isFull || closure.runDash) scopes.add("dashboard");
  if (closure.isFull || closure.runGp) scopes.add("gp_by_pl");
  if (closure.isFull || closure.runVat) scopes.add("vat");
  if (closure.isFull || closure.runCash) scopes.add("cashflow");
  if (closure.isFull || closure.runBudget) scopes.add("budget");
  if (closure.isFull || closure.runNb) scopes.add("nb_to_find");
  if (closure.isFull || closure.runYear0) scopes.add("year0");

  if (closure.isFull || closure.runOutgoings || closure.runSalaries) {
    const p12Status = await checkPhase12Stage2SchemaStatus({ supabase });
    if (p12Status?.metricSeriesOutgoingsSalariesReady) {
      if (closure.isFull || closure.runOutgoings) scopes.add("outgoings");
      if (closure.isFull || closure.runSalaries) scopes.add("salaries");
    }
  }

  const desiredSeries = buildContinuousMetricSeriesRows_({
    clientId,
    clientName,
    scenarioId,
    result,
    inputs,
    scopes,
    nowIso,
  });

  const needJobRecs = Boolean(closure.isFull || closure.runCalcs);
  const recDedup = new Map();
  if (needJobRecs) {
    const computedRecs = computeJobPeriodRecognitions({
      confirmedVectors: result.confirmedVectors,
      pipelineVectors: result.pipelineVectors,
      confirmedJobs: inputs.jobs,
      confirmedInvoices: inputs.invoices,
      tenantKeyInfo: result.tenantKeyInfo,
      fyCalendar: result.fyCalendar,
    });
    for (const r of computedRecs) {
      if (!r?.job_id || !r?.period_ym) continue;
      recDedup.set(`${r.job_id}::${r.period_ym}`, {
        client_id: clientId,
        client_name: clientName,
        scenario_id: scenarioId,
        ...r,
        metadata: {},
        updated_at: nowIso,
      });
    }
  }

  // Diff existing `pulse_metric_series` & `pulse_job_period_recognitions` in parallel so localized edits only touch deltas
  const scopeList = [...scopes];
  const [existingSeries, existingRecs] = await Promise.all([
    scopeList.length > 0
      ? fetchPaginatedMetricSeriesByScopes(supabase, clientId, {
          scenarioId,
          scopes: scopeList,
          selectCols:
            "id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value",
          concurrency: readConcurrency,
        })
      : Promise.resolve([]),
    needJobRecs
      ? fetchPaginatedByClientId_(
          supabase,
          "pulse_job_period_recognitions",
          clientId,
          "id, job_id, period_ym, tab_type, product_line_key, is_retainer, recognised_revenue, recognised_net_income, recognised_direct_cost, unweighted_revenue, booked_revenue, booked_income, recharged_amount, invoiced_raised, invoiced_cash, expense_cash, output_vat_invoiced, input_vat_cost_rec, output_vat_cash_in, input_vat_cost_paid",
          (q) => q.eq("scenario_id", scenarioId)
        )
      : Promise.resolve([]),
  ]);

  const desiredByKey = new Map();
  for (const row of desiredSeries) {
    desiredByKey.set(
      `${row.statement_scope}::${row.metric_key}::${row.product_line_key}::${row.period_ym}`,
      row
    );
  }
  const existingByKey = new Map();
  const staleSeriesIds = [];
  for (const ex of existingSeries) {
    const k = `${ex.statement_scope}::${ex.metric_key}::${ex.product_line_key || ""}::${ex.period_ym}`;
    if (!desiredByKey.has(k)) {
      if (ex.id) staleSeriesIds.push(ex.id);
    } else {
      existingByKey.set(k, ex);
    }
  }
  const seriesUpserts = [];
  for (const [k, row] of desiredByKey.entries()) {
    const prev = existingByKey.get(k);
    if (!prev) {
      seriesUpserts.push(row);
      continue;
    }
    const prevNum = prev.numeric_value === null || prev.numeric_value === undefined ? null : Number(prev.numeric_value);
    const nextNum = row.numeric_value === null || row.numeric_value === undefined ? null : Number(row.numeric_value);
    const numDiffers =
      prevNum === null || nextNum === null
        ? prevNum !== nextNum
        : Math.abs(prevNum - nextNum) > 1e-6;
    if (
      numDiffers ||
      String(prev.text_value ?? "") !== String(row.text_value ?? "") ||
      String(prev.line_label ?? "") !== String(row.line_label ?? "") ||
      (prev.row_index ?? null) !== (row.row_index ?? null)
    ) {
      seriesUpserts.push(row);
    }
  }

  const jobRecUpserts = [];
  const staleJobRecIds = [];
  if (needJobRecs) {
    const existingRecMap = new Map();
    for (const ex of existingRecs) {
      const k = `${ex.job_id}::${ex.period_ym}`;
      if (!recDedup.has(k)) {
        if (ex.id) staleJobRecIds.push(ex.id);
      } else {
        existingRecMap.set(k, ex);
      }
    }
    const REC_NUM_COLS = [
      "recognised_revenue",
      "recognised_net_income",
      "recognised_direct_cost",
      "unweighted_revenue",
      "booked_revenue",
      "booked_income",
      "recharged_amount",
      "invoiced_raised",
      "invoiced_cash",
      "expense_cash",
      "output_vat_invoiced",
      "input_vat_cost_rec",
      "output_vat_cash_in",
      "input_vat_cost_paid",
    ];
    for (const [k, row] of recDedup.entries()) {
      const prev = existingRecMap.get(k);
      if (!prev) {
        jobRecUpserts.push(row);
        continue;
      }
      const changed =
        prev.tab_type !== row.tab_type ||
        prev.product_line_key !== row.product_line_key ||
        Boolean(prev.is_retainer) !== Boolean(row.is_retainer) ||
        REC_NUM_COLS.some((c) => Math.abs(toNumOrZero(prev[c]) - toNumOrZero(row[c])) > 1e-4);
      if (changed) jobRecUpserts.push(row);
    }
  }

  const calBucket = inputs._dagSkipLoads?.skippedJobs && inputs._dagState
    ? {
        pipelineDateBucket: inputs._dagState.pipeline_date_bucket || "STATIC",
        horizonFyIdx: inputs._dagState.horizon_fy_idx || 0,
      }
    : computeClientCalendarBucket({ tenantKeyInfo: result.tenantKeyInfo, jobs: inputs.jobs });

  const { statementInputs, reconciledThroughYm } = buildStatementInputsForDag_({
    prevStatementInputs: inputs._dagState?.statement_inputs,
    result,
  });
  const domainVectors = serializeDomainVectorsForDag_({ inputs, result });
  const packedDomainVectors = packDomainVectorsForStorage_(domainVectors);
  const dagPayload = {
    client_id: clientId,
    client_name: clientName,
    scenario_id: scenarioId,
    fy_start_date: result.fyCalendar.fyStartIso || "",
    fy_count: result.fyCalendar.fyCount || 3,
    reconciled_through_ym: reconciledThroughYm || inputs._dagState?.reconciled_through_ym || "",
    pipeline_date_bucket: calBucket.pipelineDateBucket,
    horizon_fy_idx: calBucket.horizonFyIdx || 0,
    statement_inputs: statementInputs,
    domain_vectors: packedDomainVectors,
    computed_at: nowIso,
    updated_at: nowIso,
  };

  const cappedWriteConcurrency = Math.min(3, Math.max(1, Number(writeConcurrency) || 3));
  const upsertMetricSeriesSafe_ = async () => {
    try {
      await upsertInChunks_(
        supabase,
        "pulse_metric_series",
        seriesUpserts,
        "client_id,scenario_id,statement_scope,metric_key,product_line_key,period_ym",
        { concurrency: cappedWriteConcurrency }
      );
    } catch (msErr) {
      const msg = String(msErr?.message || msErr || "");
      const code = String(msErr?.code || "");
      if (
        (code === "23514" || msg.includes("23514") || msg.includes("statement_scope")) &&
        seriesUpserts.some((r) => r.statement_scope === "outgoings" || r.statement_scope === "salaries")
      ) {
        resetPhase12Stage2SchemaStatusCache();
        const filtered = seriesUpserts.filter(
          (r) => r.statement_scope !== "outgoings" && r.statement_scope !== "salaries"
        );
        await upsertInChunks_(
          supabase,
          "pulse_metric_series",
          filtered,
          "client_id,scenario_id,statement_scope,metric_key,product_line_key,period_ym",
          { concurrency: cappedWriteConcurrency }
        );
      } else {
        throw msErr;
      }
    }
  };
  await Promise.all([
    upsertMetricSeriesSafe_(),
    deleteIdsInChunks_(supabase, "pulse_metric_series", clientId, staleSeriesIds),
    upsertInChunks_(
      supabase,
      "pulse_job_period_recognitions",
      jobRecUpserts,
      "client_id,scenario_id,job_id,period_ym",
      { concurrency: cappedWriteConcurrency }
    ),
    deleteIdsInChunks_(supabase, "pulse_job_period_recognitions", clientId, staleJobRecIds),
  ]);
  let dagStateUpdated = true;
  try {
    await upsertInChunks_(supabase, "pulse_calc_dag_states", [dagPayload], "client_id,scenario_id", {
      concurrency: 1,
    });
  } catch (dagErr) {
    const msg = String(dagErr?.message || dagErr || "");
    if (/canceling statement due to statement timeout|57014/i.test(msg)) {
      dagStateUpdated = false;
      console.warn(
        `[pureRelationalCalcEngine] Non-fatal pulse_calc_dag_states cache write timeout (${clientName || clientId}); core metric series persisted cleanly: ${msg}`
      );
    } else {
      throw dagErr;
    }
  }

  return {
    metricSeriesUpserted: seriesUpserts.length,
    metricSeriesDeleted: staleSeriesIds.length,
    jobRecognitionsUpserted: jobRecUpserts.length,
    jobRecognitionsDeleted: staleJobRecIds.length,
    dagStateUpdated,
  };
}

/**
 * Executes pure relational calculation for `clientId` and optionally persists updated rows
 * back to `pulse_metric_series`, `pulse_job_period_recognitions`, `pulse_calc_dag_states`,
 * plus 3-FY Sheet Bridge compatibility tables.
 *
 * When `persist` is true, per-client calls serialize and coalesce overlapping runs so
 * rapid multi-cell mutations converge cleanly on the latest inputs without out-of-order SQL writes.
 */
export async function recalculateClientPureRelational(opts = {}) {
  const cid = String(opts?.clientId || "").trim();
  if (!opts?.persist || !cid) {
    return executeRecalculateClientPureRelational_(opts);
  }

  if (_inFlightPersistRecalcByClient.has(cid)) {
    const existing = _pendingPersistRecalcByClient.get(cid);
    if (existing) {
      const cur = existing.mergedOpts;
      existing.mergedOpts = {
        ...cur,
        ...(opts.clientName ? { clientName: opts.clientName } : {}),
        ...(opts.asOfDate !== undefined ? { asOfDate: opts.asOfDate } : {}),
        ...(opts.useStoredRollupDate !== undefined ? { useStoredRollupDate: opts.useStoredRollupDate } : {}),
        ...(opts.salariesSummaryOverrides !== undefined ? { salariesSummaryOverrides: opts.salariesSummaryOverrides } : {}),
        ...(opts.rollingHorizon !== undefined ? { rollingHorizon: opts.rollingHorizon } : {}),
        ...(opts.fyCount !== undefined ? { fyCount: opts.fyCount } : {}),
        ...(opts.forwardYearsAfterCurrent !== undefined ? { forwardYearsAfterCurrent: opts.forwardYearsAfterCurrent } : {}),
        ...(opts.readConcurrency !== undefined ? { readConcurrency: opts.readConcurrency } : {}),
        ...(opts.writeConcurrency !== undefined ? { writeConcurrency: opts.writeConcurrency } : {}),
        dirtyDomains: mergeDirtyDomains_(cur.dirtyDomains, opts.dirtyDomains),
        skipCommissionsSync: Boolean(cur.skipCommissionsSync) && Boolean(opts.skipCommissionsSync),
        forceRefreshHeaders: Boolean(cur.forceRefreshHeaders) || Boolean(opts.forceRefreshHeaders),
        persist: true,
      };
      return existing.promise;
    }

    let resolvePending;
    let rejectPending;
    const pendingPromise = new Promise((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    _pendingPersistRecalcByClient.set(cid, {
      mergedOpts: { ...opts, persist: true },
      promise: pendingPromise,
      resolve: resolvePending,
      reject: rejectPending,
    });
    return pendingPromise;
  }

  let resolveInitial;
  let rejectInitial;
  const initialPromise = new Promise((resolve, reject) => {
    resolveInitial = resolve;
    rejectInitial = reject;
  });

  const runnerPromise = (async () => {
    try {
      const firstRes = await executeRecalculateClientPureRelational_(opts);
      resolveInitial(firstRes);
    } catch (err) {
      rejectInitial(err);
    }

    while (_pendingPersistRecalcByClient.has(cid)) {
      const nextEntry = _pendingPersistRecalcByClient.get(cid);
      _pendingPersistRecalcByClient.delete(cid);
      try {
        const nextRes = await executeRecalculateClientPureRelational_(nextEntry.mergedOpts);
        nextEntry.resolve(nextRes);
      } catch (err) {
        nextEntry.reject(err);
      }
    }
  })().finally(() => {
    if (_inFlightPersistRecalcByClient.get(cid) === runnerPromise) {
      _inFlightPersistRecalcByClient.delete(cid);
    }
  });

  _inFlightPersistRecalcByClient.set(cid, runnerPromise);
  return initialPromise;
}

async function executeRecalculateClientPureRelational_({
  clientId,
  clientName = "",
  persist = false,
  asOfDate = null,
  useStoredRollupDate = false,
  salariesSummaryOverrides = null,
  rollingHorizon = undefined,
  forceRefreshHeaders = false,
  fyCount = null,
  forwardYearsAfterCurrent = 4,
  dirtyDomains = null,
  skipCommissionsSync = false,
  skipBudgetSalarySync = false,
  allowPipelineOverflow = true,
  useLegacyGpByPlRow49 = false,
  useLegacyRetainerSlot1Only = false,
  readConcurrency = 8,
  writeConcurrency = 4,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const lockHandle = persist ? await acquireClientRecalcRedisLock_(clientId) : null;
  try {
  let effectiveDirtyDomains = dirtyDomains;
  let commSyncDirtyDomains = [];
  const COMMISSION_TRIGGER_DOMAINS = new Set(["confirmed", "pipeline", "salaries", "outgoings"]);
  const shouldSyncCommissions =
    persist &&
    !skipCommissionsSync &&
    (!Array.isArray(dirtyDomains) ||
      dirtyDomains.length === 0 ||
      dirtyDomains.some((d) => COMMISSION_TRIGGER_DOMAINS.has(String(d || "").trim().toLowerCase())));
  if (shouldSyncCommissions) {
    try {
      const { syncClientCommissionsBeforeRecalc } = await import("../commissionsService.js");
      const commSync = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
      commSyncDirtyDomains = Array.isArray(commSync?.dirtyDomains) ? [...commSync.dirtyDomains] : [];
      if (commSyncDirtyDomains.length > 0 && Array.isArray(effectiveDirtyDomains) && effectiveDirtyDomains.length > 0) {
        effectiveDirtyDomains = [...new Set([...effectiveDirtyDomains, ...commSyncDirtyDomains])];
      }
    } catch (commErr) {
      console.warn(`[pureRelationalCalcEngine] Commissions sync warning (${clientId}):`, commErr?.message || commErr);
    }
  }

  const BUDGET_SAL_SYNC_TRIGGERS = new Set(["salaries", "outgoings"]);
  const shouldSyncAlignedBudget =
    persist &&
    !skipBudgetSalarySync &&
    (!Array.isArray(effectiveDirtyDomains) ||
      effectiveDirtyDomains.length === 0 ||
      effectiveDirtyDomains.some((d) => BUDGET_SAL_SYNC_TRIGGERS.has(String(d || "").trim().toLowerCase())));
  if (shouldSyncAlignedBudget) {
    try {
      const { syncAlignedBudgetSalariesFromLive } = await import("../budgetSalarySyncService.js");
      const budSync = await syncAlignedBudgetSalariesFromLive(supabase, clientId, { clientName });
      const budDirty = Array.isArray(budSync?.dirtyDomains) ? budSync.dirtyDomains : [];
      if (budDirty.length > 0 && Array.isArray(effectiveDirtyDomains) && effectiveDirtyDomains.length > 0) {
        effectiveDirtyDomains = [...new Set([...effectiveDirtyDomains, ...budDirty])];
      }
    } catch (budSyncErr) {
      console.warn(
        `[pureRelationalCalcEngine] Budget live-salary sync warning (${clientId}):`,
        budSyncErr?.message || budSyncErr
      );
    }
  }

  const { dirtySeq: observedDirtySeq } = persist ? await readCurrentRecalcSeqs_(clientId) : { dirtySeq: 0 };
  const inputs = await loadPureRelationalInputs(supabase, clientId, { dirtyDomains: effectiveDirtyDomains });
  const stage5Status =
    inputs._stage5SchemaStatus ||
    (await checkStage5SchemaStatus({ supabase }).catch(() => ({
      metricSeriesReady: false,
      jobRecognitionsReady: false,
      dagStatesReady: false,
      stage5Ready: false,
    })));
  const effectiveRollingHorizon =
    rollingHorizon !== undefined
      ? Boolean(rollingHorizon)
      : Boolean(persist && stage5Status.stage5Ready);

  const resolvedName = clientName || inputs.clientName;
  const effectiveAllowOverflow = persist ? true : Boolean(allowPipelineOverflow);
  const effectiveLegacyGpByPlRow49 = persist ? false : Boolean(useLegacyGpByPlRow49);
  const effectiveLegacyRetainerSlot1Only = persist ? false : Boolean(useLegacyRetainerSlot1Only);
  const result = runPureRelationalCalculation(inputs, {
    asOfDate,
    useStoredRollupDate,
    rollingHorizon: effectiveRollingHorizon,
    fyCount,
    forwardYearsAfterCurrent,
    dirtyDomains: effectiveDirtyDomains,
    allowPipelineOverflow: effectiveAllowOverflow,
    useLegacyGpByPlRow49: effectiveLegacyGpByPlRow49,
    useLegacyRetainerSlot1Only: effectiveLegacyRetainerSlot1Only,
    ...(salariesSummaryOverrides ? { salariesSummaryOverrides } : {}),
  });

  if (!persist) {
    return { ok: true, persisted: false, clientId, clientName: resolvedName, inputs, result };
  }

  const [horizonStatus, stage3Status] = await Promise.all([
    checkHorizonSchemaStatus({ supabase }).catch(() => ({
      schemaReady: false,
      tenantKeyInfoHorizonReady: false,
      statementsHorizonReady: false,
      vatHorizonReady: false,
      scenariosTableReady: false,
    })),
    checkStage3SchemaStatus({ supabase }).catch(() => ({
      periodActualsReady: false,
      cashflowHorizonReady: false,
      nonOpSectionsReady: false,
    })),
  ]);
  const closure = result.dagClosureUsed || expandDirtyDagClosure_(null);
  const winFyOffset = Math.max(0, Number(result.bridgeOffsetYears) || 0);
  const wStart = winFyOffset * 12;
  const totalFyCount = Math.max(3, Number(result.fyCalendar?.fyCount) || 3);
  const bridgeMonths = result.bridgeFyCalendar?.months || result.fyCalendar?.months || [];
  const nowIso = new Date().toISOString();

  // 1. Update pulse_job_monthly_rollups (3-FY Bridge Calcs compatibility window [wStart, wStart + 36]; skip when Calcs unchanged)
  const rollupByYm = new Map((inputs.existingRollups || []).map((r) => [String(r.iso_month || "").trim(), r]));
  const rollupByMonthIdx = new Map((inputs.existingRollups || []).map((r) => [Number(r.month_index), r]));
  const bridgeCalcsRollups = (result.calcsRollups || []).slice(wStart, wStart + 36);
  const rollupUpserts =
    closure.isFull || closure.runCalcs
      ? bridgeCalcsRollups.map((cr, idx) => {
          const gIdx = wStart + idx;
          const mIdx = idx + 1;
          const prev = rollupByYm.get(cr.ym) || rollupByMonthIdx.get(mIdx) || inputs.existingRollups?.[idx];
          const rawRow = Array.isArray(prev?.raw_row) ? [...prev.raw_row] : [];
          rawRow[0] = result.fyCalendar.months[gIdx].startSerial;
          rawRow[4] = cr.pipeline_revenue;
          rawRow[5] = cr.pipeline_income;
          rawRow[7] = cr.pipeline_direct_costs;
          rawRow[10] = cr.confirmed_revenue;
          rawRow[11] = cr.confirmed_net_income;
          rawRow[12] = cr.confirmed_direct_costs;
          rawRow[16] = cr.pipeline_cash_in;
          rawRow[17] = cr.confirmed_cash_in;
          rawRow[21] = cr.pipeline_output_vat_on_inv_sent;
          rawRow[22] = cr.pipeline_input_vat_on_cost_rec;
          rawRow[23] = cr.confirmed_output_vat_on_inv_sent;
          rawRow[24] = cr.confirmed_input_vat_on_cost_rec;
          rawRow[26] = cr.pipeline_direct_costs_out;
          rawRow[27] = cr.confirmed_direct_costs_out;
          rawRow[29] = cr.pipeline_output_vat_on_cash_in;
          rawRow[30] = cr.pipeline_input_vat_on_cost_paid;
          rawRow[31] = cr.confirmed_output_vat_on_cash_in;
          rawRow[32] = cr.confirmed_input_vat_on_cost_paid;
          rawRow[34] = cr.confirmed_net_invoiced_raised;
          rawRow[35] = cr.confirmed_net_invoiced_paid;
          rawRow[37] = cr.pipeline_revenue_unweighted;
          rawRow[39] = cr.confirmed_income_booked;
          rawRow[40] = cr.pipeline_income_booked;
          rawRow[42] = cr.confirmed_revenue_booked;
          rawRow[43] = cr.pipeline_revenue_booked;
          rawRow[45] = cr.confirmed_net_direct_costs_rec;
          if (rawRow.length > 225) {
            rawRow[226] = cr.confirmed_retainer_income;
            rawRow[227] = cr.confirmed_project_income;
            rawRow[228] = cr.confirmed_retainer_revenue;
            rawRow[229] = cr.confirmed_project_revenue;
            rawRow[230] = cr.pipeline_retainer_income;
            rawRow[231] = cr.pipeline_project_income;
            rawRow[232] = cr.pipeline_retainer_revenue;
            rawRow[233] = cr.pipeline_project_revenue;
          }
          return {
            client_id: clientId,
            client_name: resolvedName,
            month_index: mIdx,
            month_serial: result.fyCalendar.months[gIdx].startSerial,
            iso_month: cr.ym,
            confirmed_revenue: cr.confirmed_revenue,
            confirmed_net_income: cr.confirmed_net_income,
            confirmed_direct_costs: cr.confirmed_direct_costs,
            pipeline_revenue: cr.pipeline_revenue,
            pipeline_income: cr.pipeline_income,
            pipeline_direct_costs: cr.pipeline_direct_costs,
            confirmed_cash_in: cr.confirmed_cash_in,
            pipeline_cash_in: cr.pipeline_cash_in,
            confirmed_direct_costs_out: cr.confirmed_direct_costs_out,
            pipeline_direct_costs_out: cr.pipeline_direct_costs_out,
            raw_row: rawRow,
            updated_at: nowIso,
          };
        })
      : [];

  // 2. Statements (`performance`, `dashboard`, `gp_by_pl`)
  const stmtOpts = {
    fyCount: totalFyCount,
    windowOffsetMonths: wStart,
    persistAllFys: Boolean(horizonStatus?.statementsHorizonReady),
    bridgeMonths,
    allFyMonths: result.fyCalendar?.months || [],
  };
  const stmtUpserts = [];
  if (closure.isFull || closure.runPerf) {
    stmtUpserts.push(
      ...buildStatementUpsertRows_(
        clientId,
        resolvedName,
        "performance",
        inputs.existingStatements.filter((r) => r.statement_type === "performance"),
        result.performanceResult.rows,
        result.performanceResult.fyTotals,
        nowIso,
        stmtOpts
      )
    );
  }
  if (closure.isFull || closure.runDash) {
    stmtUpserts.push(
      ...buildStatementUpsertRows_(
        clientId,
        resolvedName,
        "dashboard",
        inputs.existingStatements.filter((r) => r.statement_type === "dashboard"),
        result.dashboardResult.rows,
        result.dashboardResult.fyTotals,
        nowIso,
        stmtOpts
      )
    );
  }
  if (closure.isFull || closure.runGp) {
    stmtUpserts.push(
      ...buildStatementUpsertRows_(
        clientId,
        resolvedName,
        "gp_by_pl",
        inputs.existingStatements.filter((r) => r.statement_type === "gp_by_pl"),
        result.gpByPlResult.rows,
        result.gpByPlResult.fyTotals,
        nowIso,
        stmtOpts
      )
    );
  }

  // 3. VAT rows
  const vatUpserts = [];
  if (closure.isFull || closure.runVat) {
    const skeletonVatRows = buildCanonicalVatSkeletonRows({ clientId, clientName: resolvedName, nowIso });
    const existingVatRowNums = new Set();
    const vatByRow = new Map(skeletonVatRows.map((r) => [Number(r.row_index), r]));
    for (const r of inputs.existingVatRows || []) {
      const idx = Number(r?.row_index);
      if (Number.isInteger(idx)) {
        vatByRow.set(idx, r);
        existingVatRowNums.add(idx);
      }
    }
    const processedVatRows = new Set();
    const sumVat12_ = (slice) => slice.reduce((acc, v) => acc + toNumOrZero(v), 0);
    for (const [rKey, arrN] of Object.entries(result.vatResult.rows)) {
      const rNum = Number(rKey.slice(1));
      const prev = vatByRow.get(rNum);
      if (!prev) continue;
      processedVatRows.add(rNum);
      const fy1 = arrN.slice(wStart, wStart + 12);
      const fy2 = arrN.slice(wStart + 12, wStart + 24);
      const fy3 = arrN.slice(wStart + 24, wStart + 36);
      const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(50).fill("");
      while (rawRow.length < 50) rawRow.push("");
      for (let i = 0; i < 12; i++) {
        rawRow[6 + i] = fy1[i] ?? "";
        rawRow[21 + i] = fy2[i] ?? "";
        rawRow[36 + i] = fy3[i] ?? "";
      }
      rawRow[19] = sumVat12_(fy1);
      rawRow[34] = sumVat12_(fy2);
      rawRow[49] = sumVat12_(fy3);
      const vatRow = {
        client_id: clientId,
        client_name: resolvedName,
        row_index: rNum,
        scheme: prev.scheme || "",
        line_label: prev.line_label || "",
        fy1_months: fy1,
        fy2_months: fy2,
        fy3_months: fy3,
        raw_row: rawRow,
        updated_at: nowIso,
      };
      if (horizonStatus?.vatHorizonReady) {
        const fyMonthsByIndex = {};
        for (let fy = 0; fy < totalFyCount; fy++) {
          fyMonthsByIndex[String(fy)] = arrN.slice(fy * 12, fy * 12 + 12);
        }
        vatRow.fy_months_by_index = fyMonthsByIndex;
      }
      vatUpserts.push(vatRow);
    }
    for (const prev of skeletonVatRows) {
      const rNum = Number(prev.row_index);
      if (processedVatRows.has(rNum) || existingVatRowNums.has(rNum)) continue;
      if (rNum === 1 && Array.isArray(bridgeMonths) && bridgeMonths.length >= 36) {
        const hdr = refreshRow1MonthHeaders_(prev, bridgeMonths, result.fyCalendar?.months || [], totalFyCount, Boolean(horizonStatus?.vatHorizonReady), nowIso, {
          clientId,
          clientName: resolvedName,
          scheme: "header",
        });
        if (hdr) {
          vatUpserts.push(hdr);
          processedVatRows.add(1);
          continue;
        }
      }
      const vatRow = {
        client_id: clientId,
        client_name: resolvedName,
        row_index: rNum,
        scheme: prev.scheme || "",
        line_label: prev.line_label || "",
        fy1_months: Array.isArray(prev.fy1_months) ? prev.fy1_months : new Array(12).fill(""),
        fy2_months: Array.isArray(prev.fy2_months) ? prev.fy2_months : new Array(12).fill(""),
        fy3_months: Array.isArray(prev.fy3_months) ? prev.fy3_months : new Array(12).fill(""),
        raw_row: Array.isArray(prev.raw_row) ? prev.raw_row : new Array(50).fill(""),
        updated_at: nowIso,
      };
      if (horizonStatus?.vatHorizonReady) {
        const fyMonthsByIndex = {};
        for (let fy = 0; fy < totalFyCount; fy++) {
          fyMonthsByIndex[String(fy)] = new Array(12).fill("");
        }
        vatRow.fy_months_by_index = fyMonthsByIndex;
      }
      vatUpserts.push(vatRow);
    }
    if (!processedVatRows.has(1) && vatByRow.has(1) && existingVatRowNums.has(1) && Array.isArray(bridgeMonths) && bridgeMonths.length >= 36) {
      const hdr = refreshRow1MonthHeaders_(vatByRow.get(1), bridgeMonths, result.fyCalendar?.months || [], totalFyCount, Boolean(horizonStatus?.vatHorizonReady), nowIso, {
        clientId,
        clientName: resolvedName,
        scheme: "header",
      });
      if (hdr) vatUpserts.push(hdr);
    }
  }

  // 4. Cashflow rows
  const cashByRow = new Map((inputs.existingCashRows || []).map((r) => [Number(r.row_index), r]));
  const cashUpserts = [];
  const allFyMonths = result.fyCalendar?.months || [];
  if (closure.isFull || closure.runCash) {
    if ((!cashByRow.has(1) || stage3Status.cashflowHorizonReady) && Array.isArray(bridgeMonths) && bridgeMonths.length >= 36) {
      const prevHdr = cashByRow.get(1);
      const hdrMonths = bridgeMonths.slice(0, 36).map((m) => m?.label || "");
      const hdrPayload = {
        client_id: clientId,
        client_name: resolvedName,
        row_index: 1,
        section: prevHdr?.section || "header",
        line_label: prevHdr?.line_label || "Cashflow",
        monthly_values: hdrMonths,
        raw_row: [prevHdr?.raw_row?.[0] || prevHdr?.line_label || "Cashflow", ...hdrMonths],
        updated_at: nowIso,
      };
      if (stage3Status.cashflowHorizonReady) {
        const hdrFyByIdx = {};
        for (let fy = 0; fy < totalFyCount; fy++) {
          hdrFyByIdx[String(fy)] = allFyMonths.slice(fy * 12, fy * 12 + 12).map((m) => m?.label || "");
        }
        hdrPayload.fy_months_by_index = hdrFyByIdx;
      }
      cashUpserts.push(hdrPayload);
    }
    for (const [rKey, arrN] of Object.entries(result.cashResult.rows)) {
      const rNum = Number(rKey.slice(1));
      const prev = cashByRow.get(rNum);
      const arr36 = arrN.slice(wStart, wStart + 36);
      const isCanonicalRow = Object.prototype.hasOwnProperty.call(CASH_ROW_TO_SEMANTIC, rNum) || rNum === 23 || rNum === 65;
      const hasNonZero = Array.isArray(arrN) && arrN.some((v) => v !== "" && v !== 0 && v !== null && v !== undefined);
      if (!prev && !isCanonicalRow && !hasNonZero) continue;
      const isBlankVatFlagRow = rNum === 23 || rNum === 65;
      const label = isBlankVatFlagRow
        ? ""
        : prev?.line_label ||
          (Array.isArray(prev?.raw_row) && prev.raw_row[0] ? String(prev.raw_row[0]) : "") ||
          CASH_ROW_LABELS[rNum] ||
          "";
      const rawRow = Array.isArray(prev?.raw_row) ? [...prev.raw_row] : new Array(37).fill("");
      if (isBlankVatFlagRow) rawRow[0] = "";
      else if (!rawRow[0] && label) rawRow[0] = label;
      for (let bm = 0; bm < 36; bm++) rawRow[1 + bm] = arr36[bm] ?? "";
      const cashPayload = {
        client_id: clientId,
        client_name: resolvedName,
        row_index: rNum,
        section: prev?.section || (rNum >= 43 ? "including_pipeline" : "excluding_pipeline"),
        line_label: label,
        monthly_values: arr36,
        raw_row: rawRow,
        updated_at: nowIso,
      };
      if (stage3Status.cashflowHorizonReady) {
        const fyMonthsByIndex = {};
        for (let fy = 0; fy < totalFyCount; fy++) {
          fyMonthsByIndex[String(fy)] = arrN.slice(fy * 12, fy * 12 + 12);
        }
        cashPayload.fy_months_by_index = fyMonthsByIndex;
      }
      cashUpserts.push(cashPayload);
    }
  }

  // 5. Year0Data rows
  const year0Upserts = [];
  if (closure.isFull || closure.runYear0) {
    const hasExistingYear0 = Array.isArray(inputs.existingYear0Rows) && inputs.existingYear0Rows.length > 0;
    const effectiveYear0Rows = hasExistingYear0
      ? inputs.existingYear0Rows
      : buildCanonicalYear0SkeletonRows({ clientId, clientName: resolvedName, nowIso });
    const year0ByRow = new Map(effectiveYear0Rows.map((r) => [Number(r.row_index), r]));
    const processedYear0Rows = new Set();
    const year0Totals = result.year0Result.totals || {};
    for (const [rKey, arr12] of Object.entries(result.year0Result.rows || {})) {
      if (!/^R\d+$/.test(rKey)) continue;
      const rNum = Number(rKey.slice(1));
      const prev = year0ByRow.get(rNum);
      if (!prev) continue;
      processedYear0Rows.add(rNum);
      const fy0 = Array.isArray(arr12) ? arr12.slice(0, 12) : new Array(12).fill("");
      const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(20).fill("");
      while (rawRow.length < 20) rawRow.push("");
      for (let i = 0; i < 12; i++) rawRow[6 + i] = fy0[i];
      const hasCompTotal = Object.prototype.hasOwnProperty.call(year0Totals, rKey);
      const compTot = hasCompTotal ? year0Totals[rKey] : prev.raw_row?.[19];
      if (hasCompTotal) rawRow[19] = compTot;
      year0Upserts.push({
        client_id: clientId,
        client_name: resolvedName,
        row_index: rNum,
        line_label: prev.line_label || "",
        fy0_months: fy0,
        fy0_total: hasCompTotal
          ? (typeof compTot === "number" && Number.isFinite(compTot) ? compTot : null)
          : (prev.fy0_total ?? null),
        ...(Object.prototype.hasOwnProperty.call(prev, "breakdown_label") ? { breakdown_label: prev.breakdown_label ?? "" } : {}),
        ...(Object.prototype.hasOwnProperty.call(prev, "breakdown_months") ? { breakdown_months: Array.isArray(prev.breakdown_months) ? prev.breakdown_months : [] } : {}),
        ...(Object.prototype.hasOwnProperty.call(prev, "breakdown_total") ? { breakdown_total: prev.breakdown_total ?? null } : {}),
        raw_row: rawRow,
        updated_at: nowIso,
      });
    }
    if (!hasExistingYear0) {
      for (const prev of effectiveYear0Rows) {
        const rNum = Number(prev.row_index);
        if (processedYear0Rows.has(rNum)) continue;
        year0Upserts.push({
          client_id: clientId,
          client_name: resolvedName,
          row_index: rNum,
          line_label: prev.line_label || "",
          fy0_months: Array.isArray(prev.fy0_months) ? prev.fy0_months : new Array(12).fill(""),
          fy0_total: null,
          raw_row: Array.isArray(prev.raw_row) ? prev.raw_row : new Array(20).fill(""),
          updated_at: nowIso,
        });
      }
    }
  }

  // 6. Employees `monthly_ym_effective`, `monthly_ym_forecasts`, `monthly_effective`, & `monthly_forecasts` updates (changed employees only)
  const sortedEmps =
    closure.isFull || closure.runSalaries
      ? [...(inputs.employees || [])].sort(
          (a, b) => (Number(a.sheet_row_num) || Number(a.sort_order) || 0) - (Number(b.sheet_row_num) || Number(b.sort_order) || 0)
        )
      : [];
  const empUpdates = [];
  const SAL_EFF_FIELDS = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
  const ymToBridgeColBase = new Map();
  for (let bm = 0; bm < bridgeMonths.length && bm < 36; bm++) {
    const bYm = bridgeMonths[bm]?.ym;
    if (bYm) ymToBridgeColBase.set(bYm, 11 + bm * 7);
  }
  const hasFieldOverride_ = (emp, ym, colIdx, fKey) => {
    const ymK = `${ym}:${fKey}`;
    const fStr = emp?.field_formulas?.[`ym:${ymK}`] ?? (Number.isInteger(colIdx) ? emp?.custom_formulas?.[String(colIdx)] : undefined);
    if (typeof fStr === "string" && fStr.trim().startsWith("=")) return true;
    const ovMap = emp?.monthly_ym_overrides;
    if (ovMap && typeof ovMap === "object" && Object.prototype.hasOwnProperty.call(ovMap, ymK)) {
      const rv = ovMap[ymK];
      return rv !== undefined && rv !== null && String(rv).trim() !== "";
    }
    const cOv = emp?.monthly_overrides;
    if (Number.isInteger(colIdx) && cOv && typeof cOv === "object" && Object.prototype.hasOwnProperty.call(cOv, String(colIdx))) {
      const rv = cOv[String(colIdx)];
      return rv !== undefined && rv !== null && String(rv).trim() !== "";
    }
    return false;
  };
  for (let eIdx = 0; eIdx < sortedEmps.length; eIdx++) {
    const emp = sortedEmps[eIdx];
    const bd = result.salariesResult?.employeeBreakdowns?.[eIdx];
    if (!emp?.id || !bd) continue;
    const prevEff = emp.monthly_ym_effective && typeof emp.monthly_ym_effective === "object" ? emp.monthly_ym_effective : {};
    const prevFc = emp.monthly_ym_forecasts && typeof emp.monthly_ym_forecasts === "object" ? emp.monthly_ym_forecasts : {};
    const prevColEff = emp.monthly_effective && typeof emp.monthly_effective === "object" ? emp.monthly_effective : {};
    const prevColFc = emp.monthly_forecasts && typeof emp.monthly_forecasts === "object" ? emp.monthly_forecasts : {};
    const nextEff = { ...prevEff };
    const nextFc = { ...prevFc };
    const nextColEff = { ...prevColEff };
    const nextColFc = { ...prevColFc };
    let effChanged = false;
    let fcChanged = false;
    let colEffChanged = false;
    let colFcChanged = false;
    for (let m = 0; m < bd.months.length; m++) {
      const mInfo = bd.months[m];
      if (!mInfo?.ym) continue;
      const isFcActive = mInfo.forecast?.active !== false;
      const baseCol = ymToBridgeColBase.get(mInfo.ym);
      for (let fIdx = 0; fIdx < SAL_EFF_FIELDS.length; fIdx++) {
        const fKey = SAL_EFF_FIELDS[fIdx];
        const k = `${mInfo.ym}:${fKey}`;
        const colIdx = Number.isInteger(baseCol) ? baseCol + fIdx : null;
        const colKey = colIdx !== null ? String(colIdx) : null;
        const hasOv = hasFieldOverride_(emp, mInfo.ym, colIdx, fKey);

        const val = mInfo.effective?.[fKey];
        if ((isFcActive || hasOv) && val !== undefined && val !== null && Number.isFinite(Number(val))) {
          const nextVal = Math.round(Number(val) * 10000) / 10000;
          if (Math.abs(toNumOrZero(prevEff[k]) - nextVal) > 1e-6 || !Object.prototype.hasOwnProperty.call(prevEff, k)) {
            nextEff[k] = nextVal;
            effChanged = true;
          }
          if (colKey !== null && (Math.abs(toNumOrZero(prevColEff[colKey]) - nextVal) > 1e-6 || !Object.prototype.hasOwnProperty.call(prevColEff, colKey))) {
            nextColEff[colKey] = nextVal;
            colEffChanged = true;
          }
        } else {
          if (Object.prototype.hasOwnProperty.call(prevEff, k)) {
            delete nextEff[k];
            effChanged = true;
          }
          if (colKey !== null && Object.prototype.hasOwnProperty.call(prevColEff, colKey)) {
            delete nextColEff[colKey];
            colEffChanged = true;
          }
        }

        const fcVal = mInfo.forecast?.[fKey];
        if (isFcActive && fcVal !== undefined && fcVal !== null && Number.isFinite(Number(fcVal))) {
          const nextFcVal = Math.round(Number(fcVal) * 10000) / 10000;
          if (Math.abs(toNumOrZero(prevFc[k]) - nextFcVal) > 1e-6 || !Object.prototype.hasOwnProperty.call(prevFc, k)) {
            nextFc[k] = nextFcVal;
            fcChanged = true;
          }
          if (colKey !== null && (Math.abs(toNumOrZero(prevColFc[colKey]) - nextFcVal) > 1e-6 || !Object.prototype.hasOwnProperty.call(prevColFc, colKey))) {
            nextColFc[colKey] = nextFcVal;
            colFcChanged = true;
          }
        } else {
          if (Object.prototype.hasOwnProperty.call(prevFc, k)) {
            delete nextFc[k];
            fcChanged = true;
          }
          if (colKey !== null && Object.prototype.hasOwnProperty.call(prevColFc, colKey)) {
            delete nextColFc[colKey];
            colFcChanged = true;
          }
        }
      }
    }
    if (effChanged || fcChanged || colEffChanged || colFcChanged) {
      empUpdates.push({
        id: emp.id,
        ...(effChanged ? { monthly_ym_effective: nextEff } : {}),
        ...(fcChanged ? { monthly_ym_forecasts: nextFc } : {}),
        ...(colEffChanged ? { monthly_effective: nextColEff } : {}),
        ...(colFcChanged ? { monthly_forecasts: nextColFc } : {}),
      });
    }
  }

  // 7. Patch (or initialize) `pulse_nb_to_find` (`salaries_rollups`, `outgoings_rollups`, `budget_rollups`, `reconciled_rollups`)
  let nbRollupsUpdated = false;
  let nbPatchPayload = null;
  const nbPrev = inputs.nbToFindRow || null;
  const fyMonths = result.fyCalendar?.months || [];
  const needSalRollup = closure.isFull || closure.runSalaries;
  const needOutgRollup = closure.isFull || closure.runOutgoings;
  const needBudRollup = closure.isFull || closure.runBudget;
  const needNbRollup = closure.isFull || closure.runNb;
  const needNbTableWrite = needSalRollup || needOutgRollup || needBudRollup || needNbRollup;

  const allowHeaderRefresh = Boolean(forceRefreshHeaders || wStart > 0);
  const fyTotalLabelForBridge_ = (monthsArr, fyIdx0) => {
    const endMo = Array.isArray(monthsArr) ? monthsArr[fyIdx0 * 12 + 11] : null;
    return endMo?.year ? `FY${String(endMo.year).slice(-2)} total` : `FY${fyIdx0 + 1}`;
  };
  let salRollupPatch = nbPrev?.salaries_rollups ?? { rowCount: 368, rows: {} };
  if (needSalRollup) {
    salRollupPatch =
      nbPrev?.salaries_rollups && typeof nbPrev.salaries_rollups === "object"
        ? JSON.parse(JSON.stringify(nbPrev.salaries_rollups))
        : { rowCount: 368, rows: {} };
    if (!salRollupPatch.rows || typeof salRollupPatch.rows !== "object") salRollupPatch.rows = {};
    salRollupPatch.rowCount = Math.max(368, Number(salRollupPatch.rowCount) || 368);
    {
      const salHdr = salRollupPatch.rows["0"];
      const salMinCol = Object.keys(salHdr || {}).map(Number).filter((n) => Number.isInteger(n) && n >= 11).sort((a, b) => a - b)[0];
      const salFirstYm = salMinCol !== undefined ? parseRollupHeaderStartYm_(salHdr[String(salMinCol)]) : "";
      if (!salHdr || Object.keys(salHdr).length <= 2 || (allowHeaderRefresh && (!salFirstYm || salFirstYm !== bridgeMonths[0]?.ym))) {
        const nextSalHdr = { ...(salHdr || {}), "0": salHdr?.["0"] || "Name", "1": salHdr?.["1"] || "Role" };
        for (let bm = 0; bm < 36; bm++) {
          const hdrVal = bridgeMonths[bm]?.startSerial ?? bridgeMonths[bm]?.label;
          if (hdrVal !== undefined && hdrVal !== "") nextSalHdr[String(11 + bm * 7)] = hdrVal;
        }
        salRollupPatch.rows["0"] = nextSalHdr;
      }
    }
    const salSummaryMap = [
      ["59", "grossStaffCost", true],
      ["61", "netDeliveryStaffCost", false],
      ["62", "netNonDeliveryStaffCost", false],
      ["64", "eaAnnualReset", false],
      ["65", "eaAvailable", false],
      ["66", "eaClaimed", false],
      ["67", "erNicPayable", false],
      ["68", "eaRemaining", false],
      ["70", "hmrcPayable", false],
      ["72", "netPayCash", false],
      ["73", "hmrcCash", false],
      ["74", "pensionCash", false],
      ["76", "totalSalariesCash", false],
      ["359", "netPayCash", false],
      ["360", "hmrcCash", false],
      ["361", "pensionCash", false],
    ];
    for (let bm = 0; bm < 36; bm++) {
      const m = wStart + bm;
      const sr = result.salariesResult?.monthlyRollups?.[m];
      if (!sr) continue;
      const baseCol = 11 + bm * 7;
      for (const [r0Str, prop, hasDelNonDel] of salSummaryMap) {
        if (!salRollupPatch.rows[r0Str] || typeof salRollupPatch.rows[r0Str] !== "object") {
          salRollupPatch.rows[r0Str] = {};
        }
        salRollupPatch.rows[r0Str][String(baseCol)] = sr[prop];
        if (hasDelNonDel) {
          salRollupPatch.rows[r0Str][String(baseCol + 3)] = sr.deliveryGrossStaffCost;
          salRollupPatch.rows[r0Str][String(baseCol + 5)] = sr.nonDeliveryGrossStaffCost;
        }
      }
      const totalRowPairs = [
        ["54", sr.actualTotals],
        ["56", sr.actualDeliveryTotals],
        ["57", sr.actualNonDeliveryTotals],
        ["354", sr.totals],
        ["356", sr.deliveryTotals],
        ["357", sr.nonDeliveryTotals],
      ];
      for (const [r0Str, srcObj] of totalRowPairs) {
        if (!salRollupPatch.rows[r0Str] || typeof salRollupPatch.rows[r0Str] !== "object") {
          salRollupPatch.rows[r0Str] = {};
        }
        for (let fIdx = 0; fIdx < SAL_EFF_FIELDS.length; fIdx++) {
          salRollupPatch.rows[r0Str][String(baseCol + fIdx)] = toNumOrZero(srcObj?.[SAL_EFF_FIELDS[fIdx]]);
        }
      }
    }
    const statRecovByYm = {};
    for (const sr of result.salariesResult?.monthlyRollups || []) {
      if (!sr?.ym) continue;
      if (
        (sr.statutoryRecoveryModelled || 0) > 0 ||
        (sr.statutoryRecoveryClaimed || 0) > 0 ||
        sr.statutoryRecoveryIsActual
      ) {
        statRecovByYm[sr.ym] = {
          modelled: Math.round((sr.statutoryRecoveryModelled || 0) * 100) / 100,
          claimed: Math.round((sr.statutoryRecoveryClaimed || 0) * 100) / 100,
          isActual: Boolean(sr.statutoryRecoveryIsActual),
          delivery: Math.round((sr.deliveryStatutoryRecovery || 0) * 100) / 100,
          nonDelivery: Math.round((sr.nonDeliveryStatutoryRecovery || 0) * 100) / 100,
          hmrcPayableBeforeRecovery: Math.round((sr.hmrcPayableBeforeRecovery || 0) * 100) / 100,
        };
      }
    }
    salRollupPatch.statutoryRecoveryByYm = statRecovByYm;
  }

  let outgRollupPatch = nbPrev?.outgoings_rollups ?? { rowCount: 305, rows: {} };
  if (needOutgRollup) {
    outgRollupPatch =
      nbPrev?.outgoings_rollups && typeof nbPrev.outgoings_rollups === "object"
        ? JSON.parse(JSON.stringify(nbPrev.outgoings_rollups))
        : { rowCount: 305, rows: {} };
    if (!outgRollupPatch.rows || typeof outgRollupPatch.rows !== "object") outgRollupPatch.rows = {};
    outgRollupPatch.rowCount = Math.max(305, Number(outgRollupPatch.rowCount) || 305);
    {
      const outHdr = outgRollupPatch.rows["0"];
      const outMinCol = Object.keys(outHdr || {}).map(Number).filter((n) => Number.isInteger(n) && n >= 6).sort((a, b) => a - b)[0];
      const outFirstYm = outMinCol !== undefined ? parseRollupHeaderStartYm_(outHdr[String(outMinCol)]) : "";
      if (!outHdr || Object.keys(outHdr).length <= 2 || (allowHeaderRefresh && (!outFirstYm || outFirstYm !== bridgeMonths[0]?.ym))) {
        const nextOutHdr = {
          ...(outHdr || {}),
          "0": outHdr?.["0"] || "Category",
          "19": fyTotalLabelForBridge_(bridgeMonths, 0),
          "34": fyTotalLabelForBridge_(bridgeMonths, 1),
          "49": fyTotalLabelForBridge_(bridgeMonths, 2),
        };
        for (let bm = 0; bm < 36; bm++) {
          const hdrVal = bridgeMonths[bm]?.startSerial ?? bridgeMonths[bm]?.label;
          if (hdrVal !== undefined && hdrVal !== "") nextOutHdr[String(colIdxForMonth36(bm))] = hdrVal;
        }
        outgRollupPatch.rows["0"] = nextOutHdr;
      }
    }
    const outgRes = result.outgoingsResult || {};
    for (const [key, arrN] of Object.entries(outgRes)) {
      if (!/^R\d+$/.test(key) || !Array.isArray(arrN) || arrN.length < wStart + 36) continue;
      const arr36 = arrN.slice(wStart, wStart + 36);
      const rNum = Number(key.slice(1));
      if (!Number.isInteger(rNum) || rNum <= 0) continue;
      const r0Str = String(rNum - 1);
      const hasAnyVal = arr36.some((v) => v !== "" && v !== null && v !== undefined);
      if (!hasAnyVal && (!outgRollupPatch.rows[r0Str] || typeof outgRollupPatch.rows[r0Str] !== "object")) {
        continue;
      }
      if (!outgRollupPatch.rows[r0Str] || typeof outgRollupPatch.rows[r0Str] !== "object") {
        outgRollupPatch.rows[r0Str] = {};
      }
      const existingRow = outgRollupPatch.rows[r0Str];
      for (let bm = 0; bm < 36; bm++) {
        const colStr = String(colIdxForMonth36(bm));
        const v = arr36[bm];
        if (v === "" || v === null || v === undefined) {
          delete existingRow[colStr];
        } else {
          existingRow[colStr] = v;
        }
      }
      const sumSlice = (start, end) => {
        let tot = 0;
        let anyNum = false;
        for (let i = start; i < end; i++) {
          const v = arr36[i];
          if (typeof v === "number" && Number.isFinite(v)) {
            tot += v;
            anyNum = true;
          }
        }
        return anyNum ? tot : "";
      };
      const fyCols = [
        [19, 0, 12],
        [34, 12, 24],
        [49, 24, 36],
      ];
      for (const [totCol, sIdx, eIdx] of fyCols) {
        const totVal = sumSlice(sIdx, eIdx);
        if (totVal === "") delete existingRow[String(totCol)];
        else existingRow[String(totCol)] = totVal;
      }
    }
  }

  // Persist `budget_rollups` (rows R5..R260, calculated salary rows 58..112, FY totals cols 19/34/49, quarters)
  const sumArr36Slice_ = (arr, s, e) => {
    let tot = 0;
    let anyNum = false;
    for (let i = s; i < e; i++) {
      const v = arr?.[i];
      if (typeof v === "number" && Number.isFinite(v)) {
        tot += v;
        anyNum = true;
      }
    }
    return anyNum ? tot : "";
  };
  const fyTotalBands = [
    { fyIdx: 0, fyNum: 1, col: 19, s: 0, e: 12 },
    { fyIdx: 1, fyNum: 2, col: 34, s: 12, e: 24 },
    { fyIdx: 2, fyNum: 3, col: 49, s: 24, e: 36 },
  ];
  let budgetRollupPatch = nbPrev?.budget_rollups ?? { rowCount: 260, rows: {} };
  if (needBudRollup) {
    budgetRollupPatch =
      nbPrev?.budget_rollups && typeof nbPrev.budget_rollups === "object"
        ? JSON.parse(JSON.stringify(nbPrev.budget_rollups))
        : { rowCount: 260, rows: {} };
    if (!budgetRollupPatch.rows || typeof budgetRollupPatch.rows !== "object") budgetRollupPatch.rows = {};
    budgetRollupPatch.rowCount = Math.max(260, Number(budgetRollupPatch.rowCount) || 260);
    {
      const budHdr = budgetRollupPatch.rows["0"];
      const budMinCol = Object.keys(budHdr || {}).map(Number).filter((n) => Number.isInteger(n) && n >= 6).sort((a, b) => a - b)[0];
      const budFirstYm = budMinCol !== undefined ? parseRollupHeaderStartYm_(budHdr[String(budMinCol)]) : "";
      if (!budHdr || Object.keys(budHdr).length <= 2 || (allowHeaderRefresh && (!budFirstYm || budFirstYm !== bridgeMonths[0]?.ym))) {
        const nextBudHdr = {
          ...(budHdr || {}),
          "0": budHdr?.["0"] || "Budget",
          "19": fyTotalLabelForBridge_(bridgeMonths, 0),
          "34": fyTotalLabelForBridge_(bridgeMonths, 1),
          "49": fyTotalLabelForBridge_(bridgeMonths, 2),
        };
        for (let bm = 0; bm < 36; bm++) {
          const hdrVal = bridgeMonths[bm]?.startSerial ?? bridgeMonths[bm]?.label;
          if (hdrVal !== undefined && hdrVal !== "") nextBudHdr[String(colIdxForMonth36(bm))] = hdrVal;
        }
        budgetRollupPatch.rows["0"] = nextBudHdr;
      }
    }
    if (!budgetRollupPatch.rows["1"] || Object.keys(budgetRollupPatch.rows["1"]).length === 0) {
      const budStatus = {};
      for (let bm = 0; bm < 36; bm++) budStatus[String(colIdxForMonth36(bm))] = "Budget";
      budgetRollupPatch.rows["1"] = budStatus;
    }
    for (const [rKey, arrN] of Object.entries(result.budgetResult?.rows || {})) {
      if (!/^R\d+$/.test(rKey) || !Array.isArray(arrN) || arrN.length < wStart + 36) continue;
      const arr36 = arrN.slice(wStart, wStart + 36);
      const rNum = Number(rKey.slice(1));
      if (!Number.isInteger(rNum) || rNum <= 0) continue;
      const r0Str = String(rNum - 1);
      if (rNum === 115) {
        const hasAnyEa = arr36.some((v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) > 0.0001);
        if (!hasAnyEa) {
          delete budgetRollupPatch.rows[r0Str];
          continue;
        }
      }
      if (!budgetRollupPatch.rows[r0Str] || typeof budgetRollupPatch.rows[r0Str] !== "object") {
        budgetRollupPatch.rows[r0Str] = {};
      }
      const rowObj = budgetRollupPatch.rows[r0Str];
      if (rNum === 115) {
        rowObj["0"] = "Employment allowance";
      }
      for (let bm = 0; bm < 36; bm++) {
        const colStr = String(colIdxForMonth36(bm));
        const v = arr36[bm];
        if (v === "" || v === null || v === undefined) delete rowObj[colStr];
        else rowObj[colStr] = v;
      }
      for (const b of fyTotalBands) {
        const preFy = result.budgetResult?.fyTotals?.[winFyOffset + b.fyIdx]?.[rKey];
        const totVal = preFy !== undefined ? preFy : sumArr36Slice_(arr36, b.s, b.e);
        if (totVal === "" || totVal === null || totVal === undefined) delete rowObj[String(b.col)];
        else rowObj[String(b.col)] = totVal;
      }
    }
    const activeSalRows = new Set();
    const perFyBud = isBudgetPerFyEnabled(inputs.budgetItems, budgetRollupPatch);
    if (perFyBud) budgetRollupPatch.perFyListsEnabled = true;
    const bridgeFyStartYms = [
      String(bridgeMonths[0]?.ym || "").trim(),
      String(bridgeMonths[12]?.ym || "").trim(),
      String(bridgeMonths[24]?.ym || "").trim(),
    ];
    if (result.budgetResult?.salaryItemMonthlyByRow instanceof Map) {
      for (const [sRowNum, arrN] of result.budgetResult.salaryItemMonthlyByRow.entries()) {
        activeSalRows.add(sRowNum);
        const arr36 = arrN.slice(wStart, wStart + 36);
        const r0Str = String(sRowNum - 1);
        if (!budgetRollupPatch.rows[r0Str] || typeof budgetRollupPatch.rows[r0Str] !== "object") {
          budgetRollupPatch.rows[r0Str] = {};
        }
        const rowObj = budgetRollupPatch.rows[r0Str];
        if (perFyBud) {
          for (const [fyOff, colKey] of [[0, "5"], [1, "71"], [2, "76"]]) {
            const fyYm = bridgeFyStartYms[fyOff] || "";
            const costPm = fyYm ? result.budgetResult?.salaryItemCostPmByFyAndRow?.get(`${fyYm}:${sRowNum}`) : undefined;
            if (typeof costPm === "number" && Number.isFinite(costPm) && costPm !== 0) {
              rowObj[colKey] = costPm;
            } else {
              delete rowObj[colKey];
            }
          }
        } else {
          const costPm = result.budgetResult?.salaryItemCostPmByRow?.get(sRowNum);
          if (typeof costPm === "number" && Number.isFinite(costPm) && costPm !== 0) {
            rowObj["5"] = costPm;
          } else {
            delete rowObj["5"];
          }
        }
        for (let bm = 0; bm < 36; bm++) {
          const colStr = String(colIdxForMonth36(bm));
          const v = arr36[bm];
          if (v === "" || v === null || v === undefined) delete rowObj[colStr];
          else rowObj[colStr] = v;
        }
        for (const b of fyTotalBands) {
          const totVal = sumArr36Slice_(arr36, b.s, b.e);
          if (totVal === "") delete rowObj[String(b.col)];
          else rowObj[String(b.col)] = totVal;
        }
      }
    }
    for (let sRn = 58; sRn <= 112; sRn++) {
      if (!activeSalRows.has(sRn)) {
        delete budgetRollupPatch.rows[String(sRn - 1)];
      }
    }
    const prevRuleCells =
      nbPrev?.budget_rollups?._salaryRuleCells && typeof nbPrev.budget_rollups._salaryRuleCells === "object"
        ? nbPrev.budget_rollups._salaryRuleCells
        : {};
    const prevRemovedCells =
      nbPrev?.budget_rollups?._prevSalaryRuleCells && typeof nbPrev.budget_rollups._prevSalaryRuleCells === "object"
        ? nbPrev.budget_rollups._prevSalaryRuleCells
        : {};
    const nextRuleCells = {};
    const nextParityCells = {};
    for (const rc of result.budgetResult?.salaryRuleAppliedCells || []) {
      if (Number.isInteger(rc?.rowNum) && Number.isInteger(rc?.colIdx) && rc.colIdx >= 0) {
        const rcKey = `${rc.rowNum}:${rc.colIdx}`;
        nextRuleCells[rcKey] = rc.value;
        if (rc.isParityOverride) nextParityCells[rcKey] = true;
      }
    }
    const nextPrevRemoved = {};
    for (const k of [...Object.keys(prevRemovedCells), ...Object.keys(prevRuleCells)]) {
      if (!Object.prototype.hasOwnProperty.call(nextRuleCells, k)) {
        nextPrevRemoved[k] = true;
      }
    }
    budgetRollupPatch._salaryRuleCells = nextRuleCells;
    if (Object.keys(nextParityCells).length > 0) {
      budgetRollupPatch._salaryParityCells = nextParityCells;
    } else {
      delete budgetRollupPatch._salaryParityCells;
    }
    const eaSchedule36 = Array.isArray(result.budgetResult?.employmentAllowanceSchedule)
      ? result.budgetResult.employmentAllowanceSchedule.slice(wStart, wStart + 36)
      : [];
    const nextEaMonthCols = {};
    for (let bm = 0; bm < eaSchedule36.length; bm++) {
      const step = eaSchedule36[bm];
      if (step?.applied && Number(step.eaClaimed) > 0.0001) {
        nextEaMonthCols[String(colIdxForMonth36(bm))] = Math.round(step.eaClaimed * 100) / 100;
      }
    }
    if (Object.keys(nextEaMonthCols).length > 0) {
      budgetRollupPatch._eaMonthCols = nextEaMonthCols;
    } else {
      delete budgetRollupPatch._eaMonthCols;
    }
    if (Object.keys(nextPrevRemoved).length > 0) {
      budgetRollupPatch._prevSalaryRuleCells = nextPrevRemoved;
    } else {
      delete budgetRollupPatch._prevSalaryRuleCells;
    }
    if (Array.isArray(result.budgetResult?.quarters)) {
      budgetRollupPatch.quarters = result.budgetResult.quarters.slice(winFyOffset * 4, winFyOffset * 4 + 12);
    }
  }

  // Keep `pulse_budget_items.fy_totals` & Phase 2 system mirror rows in sync
  const budgetItemUpdates = [];
  const budgetItemMonthlyPatches = [];
  const budgetSystemInserts = [];
  const budgetSystemDeleteIds = [];
  if (needBudRollup) {
    const perFyBudItems = isBudgetPerFyEnabled(inputs.budgetItems, budgetRollupPatch);
    const bridgeFyStartYms = [
      String(bridgeMonths[0]?.ym || "").trim(),
      String(bridgeMonths[12]?.ym || "").trim(),
      String(bridgeMonths[24]?.ym || "").trim(),
    ];

    // Sync Assumed Direct Costs % (`R13..R15`) onto `pulse_budget_items` for enabled FYs
    const normAssumedDcMap = normalizeAssumedDirectCostsByFy(budgetRollupPatch?.assumedDirectCostsByFy);
    const enabledDcFyIdxSet = new Set();
    for (let f = 0; f < 3; f++) {
      const fYm = bridgeFyStartYms[f];
      if (fYm && normAssumedDcMap[fYm]?.enabled) enabledDcFyIdxSet.add(f);
    }
    if (enabledDcFyIdxSet.size > 0) {
      const existingByRow = new Map();
      for (const bi of inputs.budgetItems || []) {
        const rn = Number(bi?.sheet_row_num);
        if (Number.isInteger(rn) && (rn === 13 || rn === 14 || rn === 15) && !existingByRow.has(rn)) {
          existingByRow.set(rn, bi);
        }
      }
      const dcLabels = {
        13: "Confirmed direct costs",
        14: "Pipeline direct costs",
        15: "NB to find direct costs",
      };
      for (const rn of [13, 14, 15]) {
        const arrN = result.budgetResult?.rows?.[`R${rn}`];
        if (!Array.isArray(arrN)) continue;
        const arr36 = arrN.slice(wStart, wStart + 36);
        const existingItem = existingByRow.get(rn) || null;
        const prevYm = existingItem?.monthly_ym_values && typeof existingItem.monthly_ym_values === "object"
          ? { ...existingItem.monthly_ym_values }
          : {};
        const prevCols = existingItem?.monthly_values && typeof existingItem.monthly_values === "object"
          ? { ...existingItem.monthly_values }
          : {};
        let dirty = false;
        for (const f of enabledDcFyIdxSet) {
          for (let m = 0; m < 12; m++) {
            const bm = f * 12 + m;
            const ym = bridgeMonths[bm]?.ym;
            const colStr = String(colIdxForMonth36(bm));
            const val = Math.round((Number(arr36[bm]) || 0) * 100) / 100;
            if (ym && Math.abs(toNumOrZero(prevYm[ym]) - val) > 0.004) {
              prevYm[ym] = val;
              dirty = true;
            }
            if (Math.abs(toNumOrZero(prevCols[colStr]) - val) > 0.004) {
              prevCols[colStr] = val;
              dirty = true;
            }
          }
        }
        if (existingItem?.id && dirty) {
          budgetItemMonthlyPatches.push({
            id: existingItem.id,
            monthly_ym_values: prevYm,
            monthly_values: prevCols,
          });
          existingItem.monthly_ym_values = prevYm;
          existingItem.monthly_values = prevCols;
        } else if (!existingItem && arr36.some((v, idx) => enabledDcFyIdxSet.has(Math.floor(idx / 12)) && Math.abs(Number(v) || 0) > 0.004)) {
          const newTotals = {};
          for (const b of fyTotalBands) {
            const tVal = sumArr36Slice_(arr36, b.s, b.e);
            if (tVal !== "" && Number.isFinite(Number(tVal))) {
              newTotals[String(b.fyNum)] = Math.round(Number(tVal) * 100) / 100;
            }
          }
          budgetSystemInserts.push({
            client_id: clientId,
            client_name: resolvedName,
            section: "direct_cost",
            sort_order: rn,
            sheet_row_num: rn,
            fy_start_ym: null,
            name: dcLabels[rn],
            equiv_salary: 0,
            start_date: "",
            end_date: "",
            delivery_pct: 1,
            making_up_cos_pct: 0,
            monthly_ym_values: prevYm,
            monthly_values: prevCols,
            fy_totals: newTotals,
            raw_scalars: { "0": dcLabels[rn] },
            custom_formulas: {},
            cell_notes: {},
          });
        }
      }
    }

    // Sync system mirror rows for Budget Commissions (`_isSystemBudgetCommissionRow`, bottom-up 251 -> 149)
    const normCommMap = normalizeBudgetCommissionsByFy(budgetRollupPatch?.commissionsAssumptionsByFy);
    const hasAnyCommEnabled = Object.values(normCommMap).some((cfg) => cfg?.enabled);
    const existingCommMirrorRows = (inputs.budgetItems || []).filter((it) => isSystemBudgetCommissionExpenseItem(it));
    if (hasAnyCommEnabled || existingCommMirrorRows.length > 0) {
      const commDel36 = (result.budgetResult?.budgetCommDelMonths || []).slice(wStart, wStart + 36);
      const commNonDel36 = (result.budgetResult?.budgetCommNonDelMonths || []).slice(wStart, wStart + 36);

      const upsertCommMirrorSpec = (specs) => {
        const usedByScope = new Map();
        for (const it of inputs.budgetItems || []) {
          if (isSystemBudgetCommissionExpenseItem(it)) continue;
          const rn = Number(it?.sheet_row_num);
          if (!Number.isInteger(rn) || rn < 149 || rn > 251) continue;
          const scopeKey = perFyBudItems ? String(it?.fy_start_ym || "").trim() : "__shared__";
          if (!usedByScope.has(scopeKey)) usedByScope.set(scopeKey, new Set());
          usedByScope.get(scopeKey).add(rn);
        }
        const claimBottomUpSlot = (scopeKey, preferredRn = null) => {
          if (!usedByScope.has(scopeKey)) usedByScope.set(scopeKey, new Set());
          const used = usedByScope.get(scopeKey);
          if (Number.isInteger(preferredRn) && preferredRn >= 149 && preferredRn <= 251 && !used.has(preferredRn)) {
            used.add(preferredRn);
            return preferredRn;
          }
          for (let rn = 251; rn >= 149; rn--) {
            if (!used.has(rn)) {
              used.add(rn);
              return rn;
            }
          }
          return null;
        };

        const matchedIds = new Set();
        for (const spec of specs) {
          const existing = existingCommMirrorRows.find(
            (it) =>
              it?.raw_scalars?._sysBudCommKind === spec.kind &&
              (perFyBudItems ? String(it?.fy_start_ym || "").trim() === spec.fyStartYm : true)
          );
          if (!spec.hasNonZero) continue;
          if (existing?.id) {
            matchedIds.add(existing.id);
            const targetRow = claimBottomUpSlot(
              perFyBudItems ? spec.fyStartYm : "__shared__",
              Number(existing.sheet_row_num)
            );
            const prevYm = existing.monthly_ym_values || {};
            const prevCols = existing.monthly_values || {};
            const ymChanged = Object.keys({ ...prevYm, ...spec.ymMap }).some(
              (k) => Math.abs(toNumOrZero(prevYm[k]) - toNumOrZero(spec.ymMap[k])) > 0.004
            );
            const rowChanged = targetRow !== null && Number(existing.sheet_row_num) !== targetRow;
            if (ymChanged || rowChanged || Math.abs(toNumOrZero(existing.delivery_pct) - spec.delFrac) > 0.001) {
              budgetItemMonthlyPatches.push({
                id: existing.id,
                ...(rowChanged ? { sheet_row_num: targetRow, sort_order: targetRow } : {}),
                delivery_pct: spec.delFrac,
                name: spec.name,
                monthly_ym_values: spec.ymMap,
                monthly_values: spec.colMap,
                fy_totals: spec.fyTotals,
                raw_scalars: {
                  ...(existing.raw_scalars || {}),
                  "0": spec.name,
                  "4": spec.delFrac,
                  _isSystemBudgetCommissionRow: true,
                  _sysBudCommKind: spec.kind,
                },
              });
            }
          } else {
            const slot = claimBottomUpSlot(perFyBudItems ? spec.fyStartYm : "__shared__", null);
            if (slot !== null) {
              budgetSystemInserts.push({
                client_id: clientId,
                client_name: resolvedName,
                section: "expense",
                sort_order: slot,
                sheet_row_num: slot,
                fy_start_ym: perFyBudItems ? spec.fyStartYm : null,
                name: spec.name,
                equiv_salary: 0,
                start_date: "",
                end_date: "",
                delivery_pct: spec.delFrac,
                making_up_cos_pct: 0,
                monthly_ym_values: spec.ymMap,
                monthly_values: spec.colMap,
                fy_totals: spec.fyTotals,
                raw_scalars: {
                  "0": spec.name,
                  "4": spec.delFrac,
                  _isSystemBudgetCommissionRow: true,
                  _sysBudCommKind: spec.kind,
                },
                custom_formulas: {},
                cell_notes: {},
              });
            }
          }
        }
        for (const existing of existingCommMirrorRows) {
          if (existing?.id && !matchedIds.has(existing.id)) {
            budgetSystemDeleteIds.push(existing.id);
          }
        }
      };

      const specs = [];
      const kinds = [
        { kind: "delivery", name: SYSTEM_BUDGET_COMM_DELIVERY_NAME, delFrac: 1, vec36: commDel36 },
        { kind: "non_delivery", name: SYSTEM_BUDGET_COMM_NONDELIVERY_NAME, delFrac: 0, vec36: commNonDel36 },
      ];
      if (perFyBudItems) {
        for (let f = 0; f < 3; f++) {
          const fyYm = bridgeFyStartYms[f];
          if (!fyYm) continue;
          for (const kd of kinds) {
            const ymMap = {};
            const colMap = {};
            let total = 0;
            let hasNonZero = false;
            for (let m = 0; m < 12; m++) {
              const bm = f * 12 + m;
              const val = Math.round((Number(kd.vec36[bm]) || 0) * 100) / 100;
              if (Math.abs(val) > 0.004) hasNonZero = true;
              const ym = bridgeMonths[bm]?.ym;
              const colStr = String(colIdxForMonth36(bm));
              if (ym && val !== 0) ymMap[ym] = val;
              if (val !== 0) colMap[colStr] = val;
              total += val;
            }
            specs.push({
              ...kd,
              fyStartYm: fyYm,
              ymMap,
              colMap,
              fyTotals: hasNonZero ? { [String(f + 1)]: Math.round(total * 100) / 100 } : {},
              hasNonZero,
            });
          }
        }
      } else {
        for (const kd of kinds) {
          const ymMap = {};
          const colMap = {};
          const fyTotals = {};
          let hasNonZero = false;
          for (let f = 0; f < 3; f++) {
            let fTot = 0;
            for (let m = 0; m < 12; m++) {
              const bm = f * 12 + m;
              const val = Math.round((Number(kd.vec36[bm]) || 0) * 100) / 100;
              if (Math.abs(val) > 0.004) hasNonZero = true;
              const ym = bridgeMonths[bm]?.ym;
              const colStr = String(colIdxForMonth36(bm));
              if (ym && val !== 0) ymMap[ym] = val;
              if (val !== 0) colMap[colStr] = val;
              fTot += val;
            }
            if (Math.abs(fTot) > 0.004) fyTotals[String(f + 1)] = Math.round(fTot * 100) / 100;
          }
          specs.push({ ...kd, fyStartYm: null, ymMap, colMap, fyTotals, hasNonZero });
        }
      }
      upsertCommMirrorSpec(specs);
    }

    for (const bItem of inputs.budgetItems || []) {
      if (!bItem?.id) continue;
      if (isSystemBudgetCommissionExpenseItem(bItem)) continue;
      const rn = Number(bItem?.sheet_row_num);
      const hasValidRow = Number.isInteger(rn) && rn > 0;
      const itemFyYm = String(bItem?.fy_start_ym || "").trim();
      const isPerFyItem = perFyBudItems && /^\d{4}-\d{2}$/.test(itemFyYm) && isPerFyBudgetSection(bItem.section, rn);
      let vec36 = null;
      if (bItem.section === "salary" && result.budgetResult?.salaryItemMonthlyById?.has(bItem.id)) {
        vec36 = result.budgetResult.salaryItemMonthlyById.get(bItem.id).slice(wStart, wStart + 36);
      } else if (!isPerFyItem && bItem.section === "salary" && hasValidRow && result.budgetResult?.salaryItemMonthlyByRow?.has(rn)) {
        vec36 = result.budgetResult.salaryItemMonthlyByRow.get(rn).slice(wStart, wStart + 36);
      } else if (!isPerFyItem && hasValidRow && Array.isArray(result.budgetResult?.rows?.[`R${rn}`])) {
        vec36 = result.budgetResult.rows[`R${rn}`].slice(wStart, wStart + 36);
      } else {
        vec36 = new Array(36).fill("");
        const itemBridgeFyIdx = isPerFyItem ? bridgeFyStartYms.indexOf(itemFyYm) : -1;
        for (let bm = 0; bm < 36; bm++) {
          if (isPerFyItem && Math.floor(bm / 12) !== itemBridgeFyIdx) continue;
          const ym = bridgeMonths[bm]?.ym || "";
          const colStr = String(colIdxForMonth36(bm));
          const raw =
            (ym && bItem.monthly_ym_values && Object.prototype.hasOwnProperty.call(bItem.monthly_ym_values, ym))
              ? bItem.monthly_ym_values[ym]
              : bItem.monthly_values?.[colStr];
          if (raw !== "" && raw !== null && raw !== undefined && Number.isFinite(Number(raw))) {
            vec36[bm] = Number(raw);
          }
        }
      }
      const nextFyTotals = {};
      for (const b of fyTotalBands) {
        const tVal = sumArr36Slice_(vec36, b.s, b.e);
        if (tVal !== "" && Number.isFinite(Number(tVal))) {
          nextFyTotals[String(b.fyNum)] = Math.round(Number(tVal) * 100) / 100;
        }
      }
      const prevFy = bItem.fy_totals && typeof bItem.fy_totals === "object" ? bItem.fy_totals : {};
      const changed = ["1", "2", "3"].some(
        (k) => (prevFy[k] ?? null) !== (nextFyTotals[k] ?? null) && Math.abs(toNumOrZero(prevFy[k]) - toNumOrZero(nextFyTotals[k])) > 1e-6
      ) || Object.keys(prevFy).some((k) => !Object.prototype.hasOwnProperty.call(nextFyTotals, k));
      if (changed) {
        budgetItemUpdates.push({ id: bItem.id, fy_totals: nextFyTotals });
      }
    }
  }

  // Persist `reconciled_rollups` & `budget_targets`/`ym_budget_targets` for NBtoFind
  let reconciledRollupPatch = nbPrev?.reconciled_rollups ?? {};
  let budgetTargetsCol = nbPrev?.budget_targets ?? {};
  let ymBudgetTargets = nbPrev?.ym_budget_targets ?? {};
  if (needNbRollup) {
    reconciledRollupPatch =
      nbPrev?.reconciled_rollups && typeof nbPrev.reconciled_rollups === "object"
        ? JSON.parse(JSON.stringify(nbPrev.reconciled_rollups))
        : {};
    delete reconciledRollupPatch._salariesRollups;
    delete reconciledRollupPatch._outgoingsRollups;
    delete reconciledRollupPatch._budgetRollups;
    const prevNbMeta =
      reconciledRollupPatch._nbMeta && typeof reconciledRollupPatch._nbMeta === "object"
        ? reconciledRollupPatch._nbMeta
        : {};
    reconciledRollupPatch._nbMeta = {
      ...prevNbMeta,
      rowCount: Math.max(25, Number(prevNbMeta.rowCount) || 25),
    };
    {
      const nbHdr = reconciledRollupPatch["0"];
      const nbMinCol = Object.keys(nbHdr || {}).map(Number).filter((n) => Number.isInteger(n) && n >= 6).sort((a, b) => a - b)[0];
      const nbFirstYm = nbMinCol !== undefined ? parseRollupHeaderStartYm_(nbHdr[String(nbMinCol)]) : "";
      if (!nbHdr || Object.keys(nbHdr).length <= 2 || (allowHeaderRefresh && (!nbFirstYm || nbFirstYm !== bridgeMonths[0]?.ym))) {
        const nextNbHdr = {
          ...(nbHdr || {}),
          "0": nbHdr?.["0"] || "NB to find",
          "19": fyTotalLabelForBridge_(bridgeMonths, 0),
          "34": fyTotalLabelForBridge_(bridgeMonths, 1),
          "49": fyTotalLabelForBridge_(bridgeMonths, 2),
        };
        for (let bm = 0; bm < 36; bm++) {
          const hdrVal =
            bm === 0
              ? (bridgeMonths[0]?.startSerial ?? bridgeMonths[0]?.label)
              : (bridgeMonths[bm]?.endSerial ?? bridgeMonths[bm]?.startSerial ?? bridgeMonths[bm]?.label);
          if (hdrVal !== undefined && hdrVal !== "") nextNbHdr[String(colIdxForMonth36(bm))] = hdrVal;
        }
        reconciledRollupPatch["0"] = nextNbHdr;
      }
    }
    if (!reconciledRollupPatch["7"]?.["0"]) reconciledRollupPatch["7"] = { ...(reconciledRollupPatch["7"] || {}), "0": "Use targets?" };
    if (!reconciledRollupPatch["8"]?.["0"]) reconciledRollupPatch["8"] = { ...(reconciledRollupPatch["8"] || {}), "0": nbPrev?.use_targets || "No" };
    if (!reconciledRollupPatch["10"]?.["0"]) reconciledRollupPatch["10"] = { ...(reconciledRollupPatch["10"] || {}), "0": "Use budget for revenue targets?" };
    if (!reconciledRollupPatch["20"]?.["0"]) reconciledRollupPatch["20"] = { ...(reconciledRollupPatch["20"] || {}), "0": nbPrev?.direct_costs_pct || "0%" };

    const nbRes = result.nbToFindResult || {};
    const nbRowSpec = [
      ["2", nbRes.R3, true],
      ["4", nbRes.R5, true],
      ["9", nbRes.R10, true],
      ["11", nbRes.R12, true],
      ["13", nbRes.R14, true],
      ["17", nbRes.R18, true],
      ["19", nbRes.R20, true],
      ["22", nbRes.R23, true],
      ["24", nbRes.R25, false],
    ];
    for (const [r0Str, arrN, hasFyTot] of nbRowSpec) {
      if (!Array.isArray(arrN)) continue;
      const arr36 = arrN.slice(wStart, wStart + 36);
      if (!reconciledRollupPatch[r0Str] || typeof reconciledRollupPatch[r0Str] !== "object") {
        reconciledRollupPatch[r0Str] = {};
      }
      const rowObj = reconciledRollupPatch[r0Str];
      for (let bm = 0; bm < 36; bm++) {
        const colStr = String(colIdxForMonth36(bm));
        const v = arr36[bm];
        if (v === "" || v === null || v === undefined) delete rowObj[colStr];
        else rowObj[colStr] = v;
      }
      if (hasFyTot) {
        for (const b of fyTotalBands) {
          const totVal = sumArr36Slice_(arr36, b.s, b.e);
          if (totVal === "") delete rowObj[String(b.col)];
          else rowObj[String(b.col)] = totVal;
        }
      }
    }
    budgetTargetsCol = {};
    ymBudgetTargets = {};
    for (let m = 0; m < fyMonths.length; m++) {
      const v = nbRes.R12?.[m];
      if (v !== "" && v !== null && v !== undefined && fyMonths[m]?.ym) {
        ymBudgetTargets[fyMonths[m].ym] = v;
      }
    }
    for (let bm = 0; bm < 36; bm++) {
      const v = nbRes.R12?.[wStart + bm];
      if (v !== "" && v !== null && v !== undefined) {
        budgetTargetsCol[String(colIdxForMonth36(bm))] = v;
      }
    }
  }

  nbPatchPayload = needNbTableWrite
    ? {
        salaries_rollups: salRollupPatch,
        outgoings_rollups: outgRollupPatch,
        budget_rollups: budgetRollupPatch,
        reconciled_rollups: reconciledRollupPatch,
        budget_targets: budgetTargetsCol,
        ym_budget_targets: ymBudgetTargets,
        updated_at: nowIso,
      }
    : null;

  const { cleanSeq: latestCleanSeq } = await readCurrentRecalcSeqs_(clientId);
  const supersededByNewerRun = Boolean(observedDirtySeq > 0 && latestCleanSeq > observedDirtySeq);

  const stage5StatsPromise =
    stage5Status.stage5Ready && !supersededByNewerRun
      ? persistStage5ContinuousArtifacts_({
          supabase,
          clientId,
          clientName: resolvedName,
          scenarioId: "base",
          inputs,
          result,
          closure,
          nowIso,
          readConcurrency,
          writeConcurrency,
        })
      : Promise.resolve({
          metricSeriesUpserted: 0,
          metricSeriesDeleted: 0,
          jobRecognitionsUpserted: 0,
          jobRecognitionsDeleted: 0,
          dagStateUpdated: false,
          skippedSuperseded: supersededByNewerRun,
        });

  const [, , , , , stage5Stats] = await Promise.all([
    upsertInChunks_(supabase, "pulse_job_monthly_rollups", rollupUpserts, "client_id,month_index", {
      concurrency: writeConcurrency,
    }),
    upsertInChunks_(supabase, "pulse_financial_statements", stmtUpserts, "client_id,statement_type,row_index", {
      concurrency: writeConcurrency,
    }),
    upsertInChunks_(supabase, "pulse_vat_schedules", vatUpserts, "client_id,row_index", {
      concurrency: writeConcurrency,
    }),
    upsertInChunks_(supabase, "pulse_cashflow_lines", cashUpserts, "client_id,row_index", {
      concurrency: writeConcurrency,
    }),
    upsertInChunks_(supabase, "pulse_year0_lines", year0Upserts, "client_id,row_index", {
      concurrency: writeConcurrency,
    }),
    stage5StatsPromise,
  ]);

  if (
    (closure.isFull || closure.runCalcs) &&
    bridgeCalcsRollups.length > 0 &&
    (inputs.existingRollups || []).some((r) => Number(r.month_index) > bridgeCalcsRollups.length)
  ) {
    const { error: staleRollupErr } = await supabase
      .from("pulse_job_monthly_rollups")
      .delete()
      .eq("client_id", clientId)
      .gt("month_index", bridgeCalcsRollups.length);
    if (staleRollupErr) {
      throw new Error(`pulse_job_monthly_rollups stale month cleanup failed: ${staleRollupErr.message}`);
    }
  }

  if (empUpdates.length > 0) {
    for (let i = 0; i < empUpdates.length; i += 25) {
      const slice = empUpdates.slice(i, i + 25);
      const resList = await Promise.all(
        slice.map((u) => {
          const { id: empId, ...fields } = u;
          return supabase
            .from("pulse_employees")
            .update({ ...fields, updated_at: nowIso })
            .eq("id", empId)
            .eq("client_id", clientId);
        })
      );
      const err = resList.find((r) => r.error)?.error;
      if (err) throw new Error(`pulse_employees monthly_ym updates failed: ${err.message}`);
    }
  }

  if (budgetItemUpdates.length > 0) {
    for (let i = 0; i < budgetItemUpdates.length; i += 25) {
      const slice = budgetItemUpdates.slice(i, i + 25);
      const resList = await Promise.all(
        slice.map((u) =>
          supabase
            .from("pulse_budget_items")
            .update({ fy_totals: u.fy_totals, updated_at: nowIso })
            .eq("id", u.id)
            .eq("client_id", clientId)
        )
      );
      const err = resList.find((r) => r.error)?.error;
      if (err) throw new Error(`pulse_budget_items fy_totals update failed: ${err.message}`);
    }
  }

  if (budgetItemMonthlyPatches.length > 0) {
    for (let i = 0; i < budgetItemMonthlyPatches.length; i += 25) {
      const slice = budgetItemMonthlyPatches.slice(i, i + 25);
      const resList = await Promise.all(
        slice.map((u) => {
          const { id: bId, ...fields } = u;
          return supabase
            .from("pulse_budget_items")
            .update({ ...fields, updated_at: nowIso })
            .eq("id", bId)
            .eq("client_id", clientId);
        })
      );
      const err = resList.find((r) => r.error)?.error;
      if (err) throw new Error(`pulse_budget_items system patch failed: ${err.message}`);
    }
  }

  if (budgetSystemDeleteIds.length > 0) {
    const { error: delSysErr } = await supabase
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", clientId)
      .in("id", budgetSystemDeleteIds);
    if (delSysErr) throw new Error(`pulse_budget_items system delete failed: ${delSysErr.message}`);
  }

  if (budgetSystemInserts.length > 0) {
    const { error: insSysErr } = await supabase
      .from("pulse_budget_items")
      .insert(budgetSystemInserts.map((r) => ({ ...r, created_at: nowIso, updated_at: nowIso })));
    if (insSysErr) throw new Error(`pulse_budget_items system insert failed: ${insSysErr.message}`);
  }

  if (nbPatchPayload) {
    if (inputs.nbToFindRow?.id) {
      const { error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .update(nbPatchPayload)
        .eq("id", inputs.nbToFindRow.id)
        .eq("client_id", clientId);
      if (nbErr) throw new Error(`pulse_nb_to_find rollup patch failed: ${nbErr.message}`);
      Object.assign(inputs.nbToFindRow, nbPatchPayload);
    } else {
      const { data: upsertedNb, error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .upsert(
          {
            client_id: clientId,
            client_name: resolvedName,
            use_targets: "No",
            use_budget_for_targets: "No",
            direct_costs_pct: "0%",
            ...nbPatchPayload,
          },
          { onConflict: "client_id" }
        )
        .select("*")
        .single();
      if (nbErr) throw new Error(`pulse_nb_to_find rollup upsert failed: ${nbErr.message}`);
      inputs.nbToFindRow = upsertedNb || inputs.nbToFindRow;
    }
    nbRollupsUpdated = true;
  }

  // 8. Sync calculated system Outgoings rows (`111` Making up CoS, `225` Recharged forecast, `226` Recharged recovery)
  let systemOutgoingRowsUpdated = 0;
  const sysOutUpdates = [];
  const sysOutInserts = [];
  const a112Num = Number(result.outgoingsResult?.a112) || 0;
  for (const sysRowNum of closure.isFull || closure.runOutgoings ? [111, 225, 226] : []) {
    const item = (inputs.outgoingItems || []).find((it) => Number(it?.sheet_row_num) === sysRowNum);
    const arrN = result.outgoingsResult?.[`R${sysRowNum}`];
    if (!Array.isArray(arrN) || arrN.length < wStart + 36) continue;
    if (!item?.id) {
      if (sysRowNum === 111 && a112Num > 0) {
        const nextColMap = {};
        const nextYmMap = {};
        for (let m = 0; m < fyMonths.length; m++) {
          const ymStr = fyMonths[m]?.ym || "";
          if (!ymStr) continue;
          const v = arrN[m];
          if (v !== "" && v !== null && v !== undefined) nextYmMap[ymStr] = Number(v);
        }
        for (let bm = 0; bm < 36; bm++) {
          const v = arrN[wStart + bm];
          if (v !== "" && v !== null && v !== undefined) nextColMap[String(colIdxForMonth36(bm))] = Number(v);
        }
        const pctDisplay = Math.round(a112Num * 100 * 1000) / 1000;
        const targetName = `Making up CoS to ${pctDisplay}%`;
        const insRow111 = {
          client_id: clientId,
          client_name: clientName || "",
          section: "making_up_cos",
          sort_order: 111,
          sheet_row_num: 111,
          name: targetName,
          vat_applicable: "Yes",
          invoice_timing: "Curr",
          payment_timing: "Next",
          delivery_pct: 1,
          is_hidden: false,
          is_system_row: true,
          monthly_amounts: nextColMap,
          monthly_ym_amounts: nextYmMap,
          fy_totals: {},
          raw_scalars: { "0": targetName, "1": "Yes", "2": "Curr", "3": "Next", "4": 1 },
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
          updated_at: nowIso,
        };
        sysOutInserts.push(insRow111);
      }
      continue;
    }
    const prevColMap = item.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : {};
    const prevYmMap = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
    const nextColMap = { ...prevColMap };
    const nextYmMap = { ...prevYmMap };
    let changed = false;
    for (let m = 0; m < fyMonths.length; m++) {
      const ymStr = fyMonths[m]?.ym || "";
      if (!ymStr) continue;
      const v = arrN[m];
      const nextVal = v === "" || v === null || v === undefined ? "" : Number(v);
      const prevYmVal = prevYmMap[ymStr];
      const differsYm =
        nextVal === ""
          ? prevYmVal !== "" && prevYmVal !== null && prevYmVal !== undefined
          : typeof prevYmVal !== "number" || Math.abs(prevYmVal - nextVal) > 1e-6;
      if (differsYm) changed = true;
      if (nextVal === "") delete nextYmMap[ymStr];
      else nextYmMap[ymStr] = nextVal;
    }
    for (let bm = 0; bm < 36; bm++) {
      const colStr = String(colIdxForMonth36(bm));
      const v = arrN[wStart + bm];
      const nextVal = v === "" || v === null || v === undefined ? "" : Number(v);
      const prevColVal = prevColMap[colStr];
      const differs =
        nextVal === ""
          ? prevColVal !== "" && prevColVal !== null && prevColVal !== undefined
          : typeof prevColVal !== "number" || Math.abs(prevColVal - nextVal) > 1e-6;
      if (differs) {
        changed = true;
      }
      if (nextVal === "") {
        delete nextColMap[colStr];
      } else {
        nextColMap[colStr] = nextVal;
      }
    }

    let extraMetaPatch = null;
    if (sysRowNum === 111) {
      const prevRaw = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : {};
      const nextRaw = { ...prevRaw };
      let targetMeta;
      if (a112Num === 0) {
        targetMeta = {
          name: "",
          vat_applicable: "No",
          invoice_timing: "Curr",
          payment_timing: "Curr",
          delivery_pct: 0,
        };
        nextRaw["0"] = "";
        nextRaw["1"] = "";
        nextRaw["2"] = "";
        nextRaw["3"] = "";
        nextRaw["4"] = "";
      } else {
        const pctDisplay = Math.round(a112Num * 100 * 1000) / 1000;
        const targetName = `Making up CoS to ${pctDisplay}%`;
        const prevFormulas = item.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
        const hasCustomScalar = (k) =>
          Object.prototype.hasOwnProperty.call(prevRaw, k) &&
          String(prevRaw[k] ?? "").trim() !== "" &&
          !String(prevFormulas[k] || "").trim().startsWith("=");

        const effVatRaw = hasCustomScalar("1") ? String(prevRaw["1"]).trim() : "Yes";
        const effInvRaw = hasCustomScalar("2") ? String(prevRaw["2"]).trim() : "Curr";
        const effPayRaw = hasCustomScalar("3") ? String(prevRaw["3"]).trim() : "Next";
        const effDelRaw = hasCustomScalar("4") ? prevRaw["4"] : 1;
        const effDelNum = Number(effDelRaw);

        targetMeta = {
          name: targetName,
          vat_applicable: effVatRaw,
          invoice_timing: effInvRaw,
          payment_timing: effPayRaw,
          delivery_pct: Number.isFinite(effDelNum) ? effDelNum : 1,
        };
        nextRaw["0"] = targetName;
        nextRaw["1"] = effVatRaw;
        nextRaw["2"] = effInvRaw;
        nextRaw["3"] = effPayRaw;
        nextRaw["4"] = effDelRaw;
      }
      const metaChanged =
        String(item.name || "") !== targetMeta.name ||
        String(item.vat_applicable || "") !== targetMeta.vat_applicable ||
        String(item.invoice_timing || "") !== targetMeta.invoice_timing ||
        String(item.payment_timing || "") !== targetMeta.payment_timing ||
        Math.abs((Number(item.delivery_pct) || 0) - targetMeta.delivery_pct) > 1e-9 ||
        ["0", "1", "2", "3", "4"].some((k) => prevRaw[k] !== nextRaw[k]);
      if (metaChanged) {
        changed = true;
        extraMetaPatch = { ...targetMeta, raw_scalars: nextRaw };
      }
    } else if (sysRowNum === 225 || sysRowNum === 226) {
      const targetRechDel = Number.isFinite(Number(result.outgoingsResult?.rechargedDelPct))
        ? Number(result.outgoingsResult.rechargedDelPct)
        : 1;
      const prevRaw = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : {};
      const nextRaw = { ...prevRaw, "4": targetRechDel };
      const delChanged =
        Math.abs((Number(item.delivery_pct) || 0) - targetRechDel) > 1e-9 ||
        prevRaw["4"] !== targetRechDel;
      if (delChanged) {
        changed = true;
        extraMetaPatch = {
          delivery_pct: targetRechDel,
          raw_scalars: nextRaw,
        };
      }
    }

    if (changed) {
      const updObj = {
        id: item.id,
        monthly_amounts: nextColMap,
        monthly_ym_amounts: nextYmMap,
        ...(extraMetaPatch || {}),
      };
      sysOutUpdates.push(updObj);
      Object.assign(item, {
        monthly_amounts: nextColMap,
        monthly_ym_amounts: nextYmMap,
        ...(extraMetaPatch || {}),
      });
    }
  }
  if (sysOutInserts.length > 0) {
    const { data: insertedSys, error: insSysErr } = await supabase
      .from("pulse_outgoing_items")
      .insert(sysOutInserts)
      .select("*");
    if (insSysErr) throw new Error(`pulse_outgoing_items system row insert failed: ${insSysErr.message}`);
    if (Array.isArray(insertedSys)) {
      inputs.outgoingItems = [...(inputs.outgoingItems || []), ...insertedSys];
      systemOutgoingRowsUpdated += insertedSys.length;
    }
  }
  if (sysOutUpdates.length > 0) {
    const sysRes = await Promise.all(
      sysOutUpdates.map((u) => {
        const { id: _id, ...fields } = u;
        return supabase
          .from("pulse_outgoing_items")
          .update({ ...fields, updated_at: nowIso })
          .eq("id", u.id)
          .eq("client_id", clientId);
      })
    );
    const sysErr = sysRes.find((r) => r.error)?.error;
    if (sysErr) throw new Error(`pulse_outgoing_items system row update failed: ${sysErr.message}`);
    systemOutgoingRowsUpdated += sysOutUpdates.length;
  }

  // Keep `pulse_outgoing_items.fy_totals` in sync (Bridge 3-FY window, matching Outgoings =SUM bands)
  let outgoingItemTotalsUpdated = 0;
  if (needOutgRollup) {
    const outgoingItemFyUpdates = [];
    for (const oItem of inputs.outgoingItems || []) {
      if (!oItem?.id) continue;
      const rn = Number(oItem?.sheet_row_num);
      if (rn === 112) continue;
      const vec36 = new Array(36).fill("");
      for (let bm = 0; bm < 36; bm++) {
        const ym = bridgeMonths[bm]?.ym || "";
        const colStr = String(colIdxForMonth36(bm));
        const raw =
          ym && oItem.monthly_ym_amounts && Object.prototype.hasOwnProperty.call(oItem.monthly_ym_amounts, ym)
            ? oItem.monthly_ym_amounts[ym]
            : oItem.monthly_amounts?.[colStr];
        if (raw !== "" && raw !== null && raw !== undefined && Number.isFinite(Number(raw))) {
          vec36[bm] = Number(raw);
        }
      }
      const nextFyTotals = {};
      const customFormulas = oItem.custom_formulas && typeof oItem.custom_formulas === "object" ? oItem.custom_formulas : {};
      const prevFy = oItem.fy_totals && typeof oItem.fy_totals === "object" ? oItem.fy_totals : {};
      for (const b of fyTotalBands) {
        const customTotFormula = String(customFormulas[String(b.col)] || "").trim();
        if (customTotFormula.startsWith("=") && !/^=\s*SUM\s*\(/i.test(customTotFormula)) {
          const prevVal = prevFy[String(b.fyNum)];
          if (prevVal !== "" && prevVal !== null && prevVal !== undefined) {
            nextFyTotals[String(b.fyNum)] = prevVal;
          }
          continue;
        }
        const tVal = sumArr36Slice_(vec36, b.s, b.e);
        if (tVal !== "" && Number.isFinite(Number(tVal))) {
          nextFyTotals[String(b.fyNum)] = Math.round(Number(tVal) * 100) / 100;
        }
      }
      const changed =
        ["1", "2", "3"].some(
          (k) =>
            (prevFy[k] ?? null) !== (nextFyTotals[k] ?? null) &&
            Math.abs(toNumOrZero(prevFy[k]) - toNumOrZero(nextFyTotals[k])) > 1e-6
        ) ||
        Object.keys(prevFy).some((k) => !Object.prototype.hasOwnProperty.call(nextFyTotals, k)) ||
        Object.keys(nextFyTotals).some((k) => !Object.prototype.hasOwnProperty.call(prevFy, k));
      if (changed) {
        outgoingItemFyUpdates.push({ id: oItem.id, fy_totals: nextFyTotals, item: oItem });
      }
    }
    if (outgoingItemFyUpdates.length > 0) {
      for (let i = 0; i < outgoingItemFyUpdates.length; i += 25) {
        const slice = outgoingItemFyUpdates.slice(i, i + 25);
        const resList = await Promise.all(
          slice.map((u) =>
            supabase
              .from("pulse_outgoing_items")
              .update({ fy_totals: u.fy_totals, updated_at: nowIso })
              .eq("id", u.id)
              .eq("client_id", clientId)
          )
        );
        const err = resList.find((r) => r.error)?.error;
        if (err) throw new Error(`pulse_outgoing_items fy_totals update failed: ${err.message}`);
        for (const u of slice) {
          Object.assign(u.item, { fy_totals: u.fy_totals });
        }
      }
      outgoingItemTotalsUpdated = outgoingItemFyUpdates.length;
    }
  }

  if (!supersededByNewerRun && stage5Stats?.dagStateUpdated !== false) {
    await markClientRelationalInputsClean_(clientId, observedDirtySeq);
  }

  // Invalidate L1 caches cleanly across relational financials, metric series, and KeyInfo
  try {
    const [
      { invalidateClientRelationalFinancialsCache },
      { invalidateTenantKeyInfoCache },
      { invalidateMasterEngineCache },
      { invalidateClientMetricSeriesCache },
      { invalidateClientYmLookupsCache },
    ] = await Promise.all([
      import("../relationalFinancialsService.js"),
      import("../tenantKeyInfoService.js"),
      import("../masterEngineCore.js"),
      import("../metricSeriesService.js").catch(() => ({ invalidateClientMetricSeriesCache: () => {} })),
      import("../relationalWorkspaceInputsService.js").catch(() => ({ invalidateClientYmLookupsCache: () => {} })),
    ]);
    invalidateClientRelationalFinancialsCache(resolvedName);
    invalidateTenantKeyInfoCache(resolvedName);
    invalidateMasterEngineCache(resolvedName);
    invalidateClientMetricSeriesCache(clientId);
    invalidateClientMetricSeriesCache(resolvedName);
    invalidateClientYmLookupsCache(clientId);
  } catch { }

  return {
    ok: true,
    persisted: true,
    clientId,
    clientName: resolvedName,
    commSyncDirtyDomains,
    counts: {
      rollups: rollupUpserts.length,
      statements: stmtUpserts.length,
      vat: vatUpserts.length,
      cash: cashUpserts.length,
      year0: year0Upserts.length,
      employeesUpdated: empUpdates.length,
      nbRollupsUpdated,
      systemOutgoingRowsUpdated,
      outgoingItemTotalsUpdated,
      ...stage5Stats,
    },
    inputs,
    result,
  };
  } finally {
    await releaseClientRecalcRedisLock_(lockHandle);
  }
}

/**
 * Computes the continuous rolling multi-year horizon model (`Current FY + 4 future FYs` by default)
 * for portal views and scenario comparisons, strictly preserving `FY1..FY3` parity.
 */
export async function computeClientRollingHorizonModel(
  clientIdOrInputs,
  { forwardYearsAfterCurrent = 4, asOfDate = null, includeInputs = false } = {}
) {
  let inputs = clientIdOrInputs;
  if (typeof clientIdOrInputs === "string" || !clientIdOrInputs?.tenantKeyInfo) {
    const supabase = getSupabaseAdmin();
    if (!supabase) throw new Error("Supabase admin client unavailable.");
    const clientId = typeof clientIdOrInputs === "string" ? clientIdOrInputs : clientIdOrInputs?.clientId;
    if (!clientId) throw new Error("clientId or relational inputs required.");
    inputs = await loadPureRelationalInputs(supabase, clientId);
  }
  const result = runPureRelationalCalculation(inputs, {
    rollingHorizon: true,
    forwardYearsAfterCurrent,
    asOfDate,
  });
  return {
    ok: true,
    fyCalendar: result.fyCalendar,
    bridgeFyCalendar: result.bridgeFyCalendar,
    bridgeOffsetYears: result.bridgeOffsetYears,
    fyCount: result.fyCalendar.fyCount,
    result,
    ...(includeInputs ? { inputs } : {}),
  };
}

/**
 * Shadow parity comparator comparing pure relational outputs against currently stored
 * normalized Postgres rows (`pulse_financial_statements`, `pulse_vat_schedules`, `pulse_cashflow_lines`, `pulse_year0_lines`).
 */
export function comparePureRelationalWithStored({ inputs, result, tolerance = 0.01 }) {
  const diffs = [];
  const checkCell = (tab, rowNum, period, actual, expected, isRatio = false) => {
    const aBlank = actual === "" || actual === null || actual === undefined;
    const eBlank = expected === "" || expected === null || expected === undefined;
    if (aBlank && eBlank) return;
    const aNum = toNumOrZero(actual);
    const eNum = toNumOrZero(expected);
    if (aBlank && Math.abs(eNum) <= tolerance) return;
    if (eBlank && Math.abs(aNum) <= tolerance) return;
    const diff = Math.abs(aNum - eNum);
    const lim = isRatio ? 0.0005 : tolerance;
    if (diff > lim) {
      diffs.push({ tab, rowNum, period, expected: eNum, actual: aNum, diff, isRatio });
    }
  };

  const RATIO_ROWS_PERF = new Set([37, 45, 49, 51, 78, 81, 83]);
  const RATIO_ROWS_DASH = new Set([20, 28, 32, 34, 42, 46, 48, 52, 69, 75, 109, 114, 124, 132, 140, 148, 164, 168, 184, 188, 204, 208]);
  const RATIO_ROWS_DASH_FY_ONLY = new Set([170, 190, 210]);
  const RATIO_ROWS_GP = new Set([57, 75, 93, 111]);

  const winFyOffset = Math.max(0, Number(result?.bridgeOffsetYears) || 0);
  const wStart = winFyOffset * 12;

  const compareStmts = (tabLabel, stmtType, computedRows, computedFyTotals, ratioSet, fyRatioSet = null) => {
    const byR = new Map(
      (inputs.existingStatements || [])
        .filter((r) => r.statement_type === stmtType)
        .map((r) => [Number(r.row_index), r])
    );
    const checkedRows = new Set();
    for (const [rKey, arrN] of Object.entries(computedRows)) {
      const rNum = Number(rKey.slice(1));
      const base = byR.get(rNum);
      if (!base) continue;
      checkedRows.add(rNum);
      const isRatio = ratioSet.has(rNum);
      const isFyRatio = isRatio || Boolean(fyRatioSet?.has(rNum));
      for (let m = 0; m < 36; m++) {
        const fy = Math.floor(m / 12);
        const band = fy === 0 ? base.fy1_months : fy === 1 ? base.fy2_months : base.fy3_months;
        const exp = Array.isArray(band) ? band[m % 12] : "";
        checkCell(tabLabel, rNum, `M${m}`, arrN[wStart + m], exp, isRatio);
      }
      if (computedFyTotals) {
        const expTotals = [base.fy1_total, base.fy2_total, base.fy3_total];
        for (let fy = 0; fy < 3; fy++) {
          const actTot = computedFyTotals[winFyOffset + fy]?.[rKey];
          if (actTot !== undefined && expTotals[fy] !== null && expTotals[fy] !== undefined) {
            checkCell(tabLabel, rNum, `FY${fy + 1}_tot`, actTot, expTotals[fy], isFyRatio);
          }
        }
      }
    }
    if (Array.isArray(computedFyTotals)) {
      const fyOnlyKeys = new Set();
      for (const fyMap of computedFyTotals) {
        if (!fyMap || typeof fyMap !== "object") continue;
        for (const k of Object.keys(fyMap)) fyOnlyKeys.add(k);
      }
      for (const rKey of fyOnlyKeys) {
        const rNum = Number(rKey.slice(1));
        if (checkedRows.has(rNum)) continue;
        const base = byR.get(rNum);
        if (!base) continue;
        const isFyRatio = ratioSet.has(rNum) || Boolean(fyRatioSet?.has(rNum));
        const expTotals = [base.fy1_total, base.fy2_total, base.fy3_total];
        for (let fy = 0; fy < 3; fy++) {
          const actTot = computedFyTotals[winFyOffset + fy]?.[rKey];
          if (actTot !== undefined && expTotals[fy] !== null && expTotals[fy] !== undefined) {
            checkCell(tabLabel, rNum, `FY${fy + 1}_tot`, actTot, expTotals[fy], isFyRatio);
          }
        }
      }
    }
  };

  compareStmts("Performance", "performance", result.performanceResult.rows, result.performanceResult.fyTotals, RATIO_ROWS_PERF);
  compareStmts("Dashboard", "dashboard", result.dashboardResult.rows, result.dashboardResult.fyTotals, RATIO_ROWS_DASH, RATIO_ROWS_DASH_FY_ONLY);
  compareStmts("GPbyPL", "gp_by_pl", result.gpByPlResult.rows, result.gpByPlResult.fyTotals, RATIO_ROWS_GP);

  // VAT
  const vatByR = new Map((inputs.existingVatRows || []).map((r) => [Number(r.row_index), r]));
  const sumVatSlice_ = (arr, s, e) => arr.slice(s, e).reduce((acc, v) => acc + toNumOrZero(v), 0);
  const vatTotCols = [19, 34, 49];
  for (const [rKey, arrN] of Object.entries(result.vatResult.rows)) {
    const rNum = Number(rKey.slice(1));
    const base = vatByR.get(rNum);
    if (!base) continue;
    for (let m = 0; m < 36; m++) {
      const fy = Math.floor(m / 12);
      const band = fy === 0 ? base.fy1_months : fy === 1 ? base.fy2_months : base.fy3_months;
      const exp = Array.isArray(band) ? band[m % 12] : "";
      checkCell("VAT", rNum, `M${m}`, arrN[wStart + m], exp, false);
    }
    for (let fy = 0; fy < 3; fy++) {
      const expTot = base.raw_row?.[vatTotCols[fy]];
      if (expTot !== undefined && expTot !== null && expTot !== "") {
        checkCell("VAT", rNum, `FY${fy + 1}_tot`, sumVatSlice_(arrN, wStart + fy * 12, wStart + fy * 12 + 12), expTot, false);
      }
    }
  }

  // Cash
  const cashByR = new Map((inputs.existingCashRows || []).map((r) => [Number(r.row_index), r]));
  for (const [rKey, arrN] of Object.entries(result.cashResult.rows)) {
    const rNum = Number(rKey.slice(1));
    if (rNum === 23 || rNum === 65) continue; // String indicator "VAT"
    const base = cashByR.get(rNum);
    if (!base) continue;
    for (let m = 0; m < 36; m++) {
      const exp = Array.isArray(base.monthly_values) ? base.monthly_values[m] : base.raw_row?.[m + 1];
      checkCell("Cash", rNum, `M${m}`, arrN[wStart + m], exp, false);
    }
  }

  // Year0Data
  const y0ByR = new Map((inputs.existingYear0Rows || []).map((r) => [Number(r.row_index), r]));
  for (const [rKey, arr12] of Object.entries(result.year0Result.rows)) {
    if (!/^R\d+$/.test(rKey)) continue;
    const rNum = Number(rKey.slice(1));
    const base = y0ByR.get(rNum);
    if (!base) continue;
    const isRatio = rNum === 20 || rNum === 28 || rNum === 32 || rNum === 34 || rNum === 53 || rNum === 59;
    for (let m = 0; m < 12; m++) {
      const exp = Array.isArray(base.fy0_months) ? base.fy0_months[m] : base.raw_row?.[6 + m];
      checkCell("Year0Data", rNum, `Y0_M${m}`, arr12[m], exp, isRatio);
    }
  }

  const maxDiffByTab = {
    Performance: 0,
    Dashboard: 0,
    GPbyPL: 0,
    VAT: 0,
    Cash: 0,
    Year0Data: 0,
  };
  for (const d of diffs) {
    if (!d.isRatio && d.diff > maxDiffByTab[d.tab]) maxDiffByTab[d.tab] = d.diff;
  }

  return { ok: diffs.length === 0, diffCount: diffs.length, maxDiffByTab, diffs };
}

/**
 * Projects stored v2.990+ (Decision #1, 1:N Pipeline >3 items) `VAT` and `Cash` grids
 * back to Google Sheet 3-slot `PipeCalcs` formula equivalence for live Google Sheet parity
 * checks without relaxing cell tolerances.
 */
export async function computePipelineBridge3SlotAdjustedGrids({
  clientId,
  supaVatGrid = null,
  supaCashGrid = null,
  supaGpByPlGrid = null,
} = {}) {
  if (!clientId || (!supaVatGrid && !supaCashGrid && !supaGpByPlGrid)) {
    return {
      applied: false,
      storedDagV: 0,
      overflowJobsCount: 0,
      adjustedCellsCount: 0,
      vatValuesGrid: supaVatGrid,
      cashValuesGrid: supaCashGrid,
      gpByPlValuesGrid: supaGpByPlGrid,
    };
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return {
      applied: false,
      storedDagV: 0,
      overflowJobsCount: 0,
      adjustedCellsCount: 0,
      vatValuesGrid: supaVatGrid,
      cashValuesGrid: supaCashGrid,
      gpByPlValuesGrid: supaGpByPlGrid,
    };
  }
  const inputs = await loadPureRelationalInputs(supabase, clientId);
  const storedDagV =
    Number(unpackDomainVectorsFromStorage_(inputs?._dagState?.domain_vectors)?.v ?? inputs?._dagState?.domain_vectors?.v) || 0;
  const resCur = runPureRelationalCalculation(inputs, {
    useStoredRollupDate: true,
    allowPipelineOverflow: storedDagV >= 3,
    useLegacyGpByPlRow49: storedDagV < 4,
  });
  const overflowJobs = resCur?.meta?.pipelineBridgeOverflowJobs || [];
  const applyDecision1 = storedDagV >= 3 && overflowJobs.length > 0 && Boolean(supaVatGrid || supaCashGrid);
  const applyDecision3 = storedDagV >= 4 && Boolean(supaGpByPlGrid);
  if (!applyDecision1 && !applyDecision3) {
    return {
      applied: false,
      storedDagV,
      overflowJobsCount: overflowJobs.length,
      adjustedCellsCount: 0,
      vatValuesGrid: supaVatGrid,
      cashValuesGrid: supaCashGrid,
      gpByPlValuesGrid: supaGpByPlGrid,
    };
  }

  const resSheetLegacy = runPureRelationalCalculation(inputs, {
    useStoredRollupDate: true,
    allowPipelineOverflow: applyDecision1 ? false : storedDagV >= 3,
    useLegacyGpByPlRow49: applyDecision3 ? true : storedDagV < 4,
  });
  const winFyOffset = Math.max(0, Number(resCur?.bridgeOffsetYears) || 0);
  const wStart = winFyOffset * 12;
  let adjustedCellsCount = 0;

  const vatValuesGrid = Array.isArray(supaVatGrid)
    ? supaVatGrid.map((r) => (Array.isArray(r) ? [...r] : r))
    : supaVatGrid;
  if (applyDecision1 && Array.isArray(vatValuesGrid)) {
    const vatTotCols = [19, 34, 49];
    const sumSlice_ = (arr, s, e) => arr.slice(s, e).reduce((acc, v) => acc + toNumOrZero(v), 0);
    for (const [rKey, arrCur] of Object.entries(resCur.vatResult?.rows || {})) {
      const rNum = Number(rKey.slice(1));
      const r0 = rNum - 1;
      if (!Array.isArray(vatValuesGrid[r0])) continue;
      const arrLeg = resSheetLegacy.vatResult?.rows?.[rKey] || [];
      for (let m = 0; m < 36; m++) {
        const col0 = 6 + Math.floor(m / 12) * 15 + (m % 12);
        const delta = toNumOrZero(arrLeg[wStart + m]) - toNumOrZero(arrCur[wStart + m]);
        if (Math.abs(delta) > 1e-9) {
          vatValuesGrid[r0][col0] = toNumOrZero(vatValuesGrid[r0][col0]) + delta;
          adjustedCellsCount++;
        }
      }
      for (let fy = 0; fy < 3; fy++) {
        const col0 = vatTotCols[fy];
        const delta =
          sumSlice_(arrLeg, wStart + fy * 12, wStart + fy * 12 + 12) -
          sumSlice_(arrCur, wStart + fy * 12, wStart + fy * 12 + 12);
        if (Math.abs(delta) > 1e-9 && vatValuesGrid[r0]?.[col0] !== "" && vatValuesGrid[r0]?.[col0] !== undefined) {
          vatValuesGrid[r0][col0] = toNumOrZero(vatValuesGrid[r0][col0]) + delta;
          adjustedCellsCount++;
        }
      }
    }
  }

  const cashValuesGrid = Array.isArray(supaCashGrid)
    ? supaCashGrid.map((r) => (Array.isArray(r) ? [...r] : r))
    : supaCashGrid;
  if (applyDecision1 && Array.isArray(cashValuesGrid)) {
    for (const [rKey, arrCur] of Object.entries(resCur.cashResult?.rows || {})) {
      const rNum = Number(rKey.slice(1));
      if (rNum === 23 || rNum === 65) continue;
      const r0 = rNum - 1;
      if (!Array.isArray(cashValuesGrid[r0])) continue;
      const arrLeg = resSheetLegacy.cashResult?.rows?.[rKey] || [];
      for (let m = 0; m < 36; m++) {
        const col0 = 1 + m;
        const delta = toNumOrZero(arrLeg[wStart + m]) - toNumOrZero(arrCur[wStart + m]);
        if (Math.abs(delta) > 1e-9) {
          cashValuesGrid[r0][col0] = toNumOrZero(cashValuesGrid[r0][col0]) + delta;
          adjustedCellsCount++;
        }
      }
    }
  }

  const gpByPlValuesGrid = Array.isArray(supaGpByPlGrid)
    ? supaGpByPlGrid.map((r) => (Array.isArray(r) ? [...r] : r))
    : supaGpByPlGrid;
  if (applyDecision3 && Array.isArray(gpByPlValuesGrid)) {
    const gpTotCols = [19, 34, 49];
    for (const [rKey, arrCur] of Object.entries(resCur.gpByPlResult?.rows || {})) {
      const rNum = Number(rKey.slice(1));
      const r0 = rNum - 1;
      if (!Array.isArray(gpByPlValuesGrid[r0])) continue;
      const arrLeg = resSheetLegacy.gpByPlResult?.rows?.[rKey] || [];
      for (let m = 0; m < 36; m++) {
        const col0 = 6 + Math.floor(m / 12) * 15 + (m % 12);
        const legVal = arrLeg[wStart + m];
        const curVal = arrCur[wStart + m];
        if (legVal !== curVal && Math.abs(toNumOrZero(legVal) - toNumOrZero(curVal)) > 1e-12) {
          gpByPlValuesGrid[r0][col0] = legVal;
          adjustedCellsCount++;
        }
      }
      for (let fy = 0; fy < 3; fy++) {
        const col0 = gpTotCols[fy];
        const legFy = resSheetLegacy.gpByPlResult?.fyTotals?.[winFyOffset + fy]?.[rKey];
        const curFy = resCur.gpByPlResult?.fyTotals?.[winFyOffset + fy]?.[rKey];
        if (legFy !== curFy && Math.abs(toNumOrZero(legFy) - toNumOrZero(curFy)) > 1e-12) {
          gpByPlValuesGrid[r0][col0] = legFy;
          adjustedCellsCount++;
        }
      }
    }
  }

  return {
    applied: adjustedCellsCount > 0,
    storedDagV,
    overflowJobsCount: overflowJobs.length,
    adjustedCellsCount,
    vatValuesGrid,
    cashValuesGrid,
    gpByPlValuesGrid,
  };
}
