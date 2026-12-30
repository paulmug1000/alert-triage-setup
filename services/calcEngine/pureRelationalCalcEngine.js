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
import { checkStage7SchemaStatus, isMissingStage7RpcError } from "../stage7SchemaStatus.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "../employeeAdjustmentsSchemaStatus.js";
import { loadClientPaymentTranchesBundle } from "../paymentTranchesSchemaStatus.js";
import { loadClientJobRecognitionSchedulesBundle } from "../jobRecognitionSchedulesSchemaStatus.js";
import { loadClientRetainerRateTiersBundle } from "../retainerLifecycleSchemaStatus.js";
import { loadClientBookingAdjustmentsBundle } from "../bookingAdjustmentsSchemaStatus.js";
import { loadClientEmployeeTermsBundle } from "../employeeTermsAndDividendsSchemaStatus.js";
import { computeFyCalendar, computeDualFyCalendars, extractTypedKeyInfoFromGrids, loadTenantKeyInfo } from "../tenantKeyInfoService.js";
import { computeJobVectors, computeCalcsRollups, computeRechargedExpensesByMonth, computeMonthlyClientBreakdown, parseDateToExcelSerial, monthStartSerial } from "./jobVectors.js";
import { isWave9FormulaV2Active } from "./wave9FormulaVersion.js";
import { computeSalariesRollups } from "./salariesCalc.js";
import { buildCanonicalStatementSkeletonRows } from "./canonicalStatementSkeletons.js";
import { computeBudgetModel, computeNbToFind, computeOutgoingsRollups, colIdxForMonth36, evalSafeArithmeticFormula_, toNumOrZero, zerosN, blanksN } from "./outgoingsCalc.js";
import { computePerformance, computeDashboard, computeGpByPl, computeVat, computeVatQuarterIndex, computeCash, computeYear0 } from "./statementsCalc.js";
import { computeNbToFindCashflowSeries } from "./nbCashSeriesCalc.js";
import { hasAnyBudgetTargetFy, resolveEffectiveMonthlyTargets } from "../../utils/clientTargetsHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/calcEngine/pureRelationalCalcEngine.js must never run in browser code.");
}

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


const EMP_ADJ_SELECT_COLS =
  "id, client_id, client_name, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note";

const RECALC_DIRTY_SEQ_PREFIX = "pulse:recalc_dirty_seq:";
const RECALC_CLEAN_SEQ_PREFIX = "pulse:recalc_clean_seq:";
const RECALC_DIRTY_TS_PREFIX = "pulse:recalc_dirty_ts:";
const RECALC_LOCK_PREFIX = "pulse:recalc_lock:";
const RECALC_DAG_STALE_PREFIX = "pulse:recalc_dag_stale:";
const RECALC_PENDING_DOMAINS_PREFIX = "pulse:recalc_pending_domains:";

const _localDirtySeqByClient = new Map();
const _localCleanSeqByClient = new Map();
const _localDirtyTsByClient = new Map();
const _localDagStaleByClient = new Set();
const _localPendingDomainsByClient = new Map();
const _inFlightPersistRecalcByClient = new Map();
const _pendingPersistRecalcByClient = new Map();

export function mergeDirtyDomains_(a, b) {
  if (!Array.isArray(a) || a.length === 0 || !Array.isArray(b) || b.length === 0) {
    return null;
  }
  return [...new Set([...a, ...b])];
}

export function _resetLocalRecalcSeqsForTest(clientId = null) {
  if (clientId) {
    const cid = String(clientId).trim();
    _localDirtySeqByClient.delete(cid);
    _localCleanSeqByClient.delete(cid);
    _localDirtyTsByClient.delete(cid);
    _localDagStaleByClient.delete(cid);
    _localPendingDomainsByClient.delete(cid);
    return;
  }
  _localDirtySeqByClient.clear();
  _localCleanSeqByClient.clear();
  _localDirtyTsByClient.clear();
  _localDagStaleByClient.clear();
  _localPendingDomainsByClient.clear();
}

async function markDagStateStale_(cid) {
  const cleanCid = String(cid || "").trim();
  if (!cleanCid) return;
  _localDagStaleByClient.add(cleanCid);
  try {
    if (!redisClient?.isOpen) await ensureRedisConnected(200).catch(() => false);
    if (redisClient?.isOpen) {
      await redisClient.set(`${RECALC_DAG_STALE_PREFIX}${cleanCid}`, "1", { EX: 86400 });
    }
  } catch { }
}

async function clearDagStateStale_(cid) {
  const cleanCid = String(cid || "").trim();
  if (!cleanCid) return;
  _localDagStaleByClient.delete(cleanCid);
  try {
    if (!redisClient?.isOpen) await ensureRedisConnected(200).catch(() => false);
    if (redisClient?.isOpen) {
      await redisClient.del(`${RECALC_DAG_STALE_PREFIX}${cleanCid}`);
    }
  } catch { }
}

async function isDagStateStale_(cid) {
  const cleanCid = String(cid || "").trim();
  if (!cleanCid) return false;
  if (_localDagStaleByClient.has(cleanCid)) return true;
  try {
    if (!redisClient?.isOpen) await ensureRedisConnected(200).catch(() => false);
    if (redisClient?.isOpen) {
      const val = await redisClient.get(`${RECALC_DAG_STALE_PREFIX}${cleanCid}`);
      if (val) return true;
    }
  } catch { }
  return false;
}

async function recordSupersededDirtyDomains_(cid, domains) {
  const cleanCid = String(cid || "").trim();
  if (!cleanCid) return;
  const isFull = !Array.isArray(domains) || domains.length === 0;
  const normDomains = isFull ? [] : [...new Set(domains.map((d) => String(d || "").trim().toLowerCase()).filter(Boolean))];
  const cur = _localPendingDomainsByClient.get(cleanCid);
  _localPendingDomainsByClient.set(
    cleanCid,
    cur === "FULL" || isFull || normDomains.length === 0
      ? "FULL"
      : Array.isArray(cur) && cur.length > 0
        ? mergeDirtyDomains_(cur, normDomains) || "FULL"
        : normDomains
  );
  try {
    if (!redisClient?.isOpen) await ensureRedisConnected(200).catch(() => false);
    if (redisClient?.isOpen) {
      const key = `${RECALC_PENDING_DOMAINS_PREFIX}${cleanCid}`;
      const existingRaw = await redisClient.get(key);
      let nextVal;
      if (existingRaw === "FULL" || isFull || normDomains.length === 0) {
        nextVal = "FULL";
      } else if (!existingRaw) {
        nextVal = JSON.stringify(normDomains);
      } else {
        let prevArr = [];
        try {
          const parsed = JSON.parse(existingRaw);
          if (Array.isArray(parsed)) prevArr = parsed;
        } catch {
          prevArr = [];
        }
        if (prevArr.length > 0) {
          const merged = mergeDirtyDomains_(prevArr, normDomains);
          nextVal = merged && merged.length > 0 ? JSON.stringify(merged) : "FULL";
        } else {
          nextVal = JSON.stringify(normDomains);
        }
      }
      await redisClient.set(key, nextVal, { EX: 86400 });
    }
  } catch { }
}

async function consumePendingDirtyDomains_(cid) {
  const cleanCid = String(cid || "").trim();
  if (!cleanCid) return { hasPending: false, domains: null };
  const localVal = _localPendingDomainsByClient.get(cleanCid);
  _localPendingDomainsByClient.delete(cleanCid);
  let redisRaw = null;
  try {
    if (!redisClient?.isOpen) await ensureRedisConnected(200).catch(() => false);
    if (redisClient?.isOpen) {
      const key = `${RECALC_PENDING_DOMAINS_PREFIX}${cleanCid}`;
      redisRaw = await redisClient.get(key);
      if (redisRaw !== null) await redisClient.del(key);
    }
  } catch { }
  if (localVal === undefined && redisRaw === null) {
    return { hasPending: false, domains: null };
  }
  if (localVal === "FULL" || redisRaw === "FULL") {
    return { hasPending: true, domains: null };
  }
  let merged = [];
  if (Array.isArray(localVal)) merged.push(...localVal);
  if (redisRaw) {
    try {
      const parsed = JSON.parse(redisRaw);
      if (Array.isArray(parsed)) merged.push(...parsed);
      else return { hasPending: true, domains: null };
    } catch {
      return { hasPending: true, domains: null };
    }
  }
  const uniq = [...new Set(merged.filter(Boolean))];
  return { hasPending: true, domains: uniq.length > 0 ? uniq : null };
}

export function getClientDirtyAgeMs(clientId, dagRow = null) {
  const cid = String(clientId || "").trim();
  const localTs = cid ? Number(_localDirtyTsByClient.get(cid) || 0) : 0;
  const dbTs = dagRow?.dirty_marked_at ? Date.parse(String(dagRow.dirty_marked_at)) : 0;
  const earliest =
    localTs > 0 && dbTs > 0
      ? Math.min(localTs, dbTs)
      : localTs > 0
        ? localTs
        : dbTs > 0 && Number.isFinite(dbTs)
          ? dbTs
          : 0;
  return earliest > 0 ? Math.max(0, Date.now() - earliest) : 0;
}

export function hasInFlightPersistRecalc(clientId) {
  const cid = String(clientId || "").trim();
  return Boolean(cid && _inFlightPersistRecalcByClient.has(cid));
}

export async function markClientRelationalInputsDirty(clientId) {
  const cid = String(clientId || "").trim();
  if (!cid) return 0;
  const prevLocalMax = Math.max(
    _localDirtySeqByClient.get(cid) || 0,
    _localCleanSeqByClient.get(cid) || 0
  );
  const nextLocal = prevLocalMax + 1;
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
      const dirtyKey = `${RECALC_DIRTY_SEQ_PREFIX}${cid}`;
      const cleanKey = `${RECALC_CLEAN_SEQ_PREFIX}${cid}`;
      const dirtyTsKey = `${RECALC_DIRTY_TS_PREFIX}${cid}`;
      const rCleanRaw = await redisClient.get(cleanKey);
      const baseFloor = Math.max(prevLocalMax, Number(rCleanRaw) || 0);
      if (baseFloor > 0) {
        await redisClient.set(dirtyKey, String(baseFloor), { NX: true, EX: 86400 });
      }
      let rSeq = Number(await redisClient.incr(dirtyKey)) || 0;
      if (rSeq <= baseFloor) {
        rSeq = baseFloor + 1;
        await redisClient.set(dirtyKey, String(rSeq), { EX: 86400 });
      }
      await Promise.all([
        redisClient.expire(dirtyKey, 86400),
        redisClient.set(dirtyTsKey, String(Date.now()), { EX: 86400 }),
      ]).catch(() => {});
      if (Number.isFinite(rSeq) && rSeq > nextLocal) {
        _localDirtySeqByClient.set(cid, rSeq);
      }
    }
  } catch { }
  try {
    const supabase = getSupabaseAdmin();
    if (supabase && typeof supabase.rpc === "function") {
      const s7 = await checkStage7SchemaStatus({ supabase }).catch(() => ({ dagSeqColsReady: false }));
      if (s7?.dagSeqColsReady) {
        const rpcRes = await supabase.rpc("bump_client_calc_dirty_seq_tx", {
          p_client_id: cid,
          p_scenario_id: "base",
        });
        if (!rpcRes?.error && rpcRes?.data?.row_exists && Number(rpcRes.data.dirty_seq) > 0) {
          const dbSeq = Number(rpcRes.data.dirty_seq);
          _localDirtySeqByClient.set(cid, Math.max(_localDirtySeqByClient.get(cid) || 0, dbSeq));
        }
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
  if (dirtySeq > cleanSeq) return true;
  try {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const s7 = await checkStage7SchemaStatus({ supabase }).catch(() => ({ dagSeqColsReady: false }));
      if (s7?.dagSeqColsReady) {
        const { data, error } = await supabase
          .from("pulse_calc_dag_states")
          .select("inputs_dirty_seq, calc_clean_seq")
          .eq("client_id", cid)
          .eq("scenario_id", "base")
          .maybeSingle();
        if (!error && data) {
          const dbDirty = Number(data.inputs_dirty_seq) || 0;
          const dbClean = Number(data.calc_clean_seq) || 0;
          if (dbDirty > dirtySeq) dirtySeq = dbDirty;
          if (dbClean > cleanSeq) cleanSeq = dbClean;
        }
      }
    }
  } catch { }
  return dirtySeq > cleanSeq;
}

async function readCurrentRecalcSeqs_(cid) {
  let dirtySeq = _localDirtySeqByClient.get(cid) || 0;
  let cleanSeq = _localCleanSeqByClient.get(cid) || 0;
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(250).catch(() => false);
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
  try {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const s7 = await checkStage7SchemaStatus({ supabase }).catch(() => ({ dagSeqColsReady: false }));
      if (s7?.dagSeqColsReady) {
        const { data, error } = await supabase
          .from("pulse_calc_dag_states")
          .select("inputs_dirty_seq, calc_clean_seq")
          .eq("client_id", cid)
          .eq("scenario_id", "base")
          .maybeSingle();
        if (!error && data) {
          dirtySeq = Math.max(dirtySeq, Number(data.inputs_dirty_seq) || 0);
          cleanSeq = Math.max(cleanSeq, Number(data.calc_clean_seq) || 0);
        }
      }
    }
  } catch { }
  return { dirtySeq, cleanSeq };
}

async function markClientRelationalInputsClean_(cid, targetSeq) {
  const seqNum = Number(targetSeq) || 0;
  if (!cid || !(seqNum > 0)) return;
  const nextLocal = Math.max(_localCleanSeqByClient.get(cid) || 0, seqNum);
  _localCleanSeqByClient.set(cid, nextLocal);
  _localDirtyTsByClient.delete(cid);
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(250).catch(() => false);
    }
    if (redisClient?.isOpen) {
      const cleanKey = `${RECALC_CLEAN_SEQ_PREFIX}${cid}`;
      const dirtyKey = `${RECALC_DIRTY_SEQ_PREFIX}${cid}`;
      const existing = Number(await redisClient.get(cleanKey)) || 0;
      const finalSeq = Math.max(existing, nextLocal);
      if (finalSeq > 0) {
        await redisClient.set(cleanKey, String(finalSeq), { EX: 86400 });
        await redisClient.set(dirtyKey, String(finalSeq), { NX: true, EX: 86400 });
        await redisClient.expire(dirtyKey, 86400);
        _localCleanSeqByClient.set(cid, finalSeq);
      }
    }
  } catch { }
  try {
    const supabase = getSupabaseAdmin();
    if (supabase && typeof supabase.rpc === "function") {
      const s7 = await checkStage7SchemaStatus({ supabase }).catch(() => ({ dagSeqColsReady: false }));
      if (s7?.dagSeqColsReady) {
        const rpcRes = await supabase.rpc("mark_client_calc_clean_seq_tx", {
          p_client_id: cid,
          p_observed_dirty_seq: Math.max(_localCleanSeqByClient.get(cid) || 0, seqNum),
          p_scenario_id: "base",
        });
        if (!rpcRes?.error && rpcRes?.data?.ok && !rpcRes.data.superseded) {
          const dbClean = Number(rpcRes.data.clean_seq) || 0;
          if (dbClean > 0) {
            _localCleanSeqByClient.set(cid, Math.max(_localCleanSeqByClient.get(cid) || 0, dbClean));
          }
        }
      }
    }
  } catch { }
}

async function acquireClientRecalcRedisLock_(cid) {
  if (!cid) return { lockKey: null, token: null, localOnly: true };
  if (!redisClient?.isOpen) {
    await ensureRedisConnected(250).catch(() => false);
  }
  if (!redisClient?.isOpen) return { lockKey: null, token: null, localOnly: true };
  const lockKey = `${RECALC_LOCK_PREFIX}${cid}`;
  const token = crypto.randomUUID();
  for (let attempt = 0; attempt < 320; attempt++) {
    try {
      const acquired = await redisClient.set(lockKey, token, { NX: true, EX: 90 });
      if (acquired === "OK") return { lockKey, token, localOnly: false, timedOut: false };
    } catch {
      return { lockKey, token: null, localOnly: false, timedOut: true };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { lockKey, token: null, localOnly: false, timedOut: true };
}

const LUA_RENEW_RECALC_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], tonumber(ARGV[2])) else return 0 end";
const LUA_RELEASE_RECALC_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export async function renewClientRecalcRedisLock_(lockHandle, ttlSeconds = 90) {
  if (!lockHandle?.lockKey || !lockHandle?.token) return true;
  if (!redisClient?.isOpen) {
    await ensureRedisConnected(250).catch(() => false);
  }
  if (!redisClient?.isOpen) return true;
  const ttl = Math.max(30, Math.round(Number(ttlSeconds) || 90));
  try {
    if (typeof redisClient.eval === "function") {
      const ok = await redisClient.eval(LUA_RENEW_RECALC_LOCK, {
        keys: [lockHandle.lockKey],
        arguments: [String(lockHandle.token), String(ttl)],
      });
      return Number(ok) === 1;
    }
    const current = await redisClient.get(lockHandle.lockKey);
    if (current === lockHandle.token) {
      await redisClient.expire(lockHandle.lockKey, ttl);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function releaseClientRecalcRedisLock_(lockHandle) {
  if (!lockHandle?.lockKey || !lockHandle?.token) return;
  if (!redisClient?.isOpen) {
    await ensureRedisConnected(250).catch(() => false);
  }
  if (!redisClient?.isOpen) return;
  try {
    if (typeof redisClient.eval === "function") {
      await redisClient.eval(LUA_RELEASE_RECALC_LOCK, {
        keys: [lockHandle.lockKey],
        arguments: [String(lockHandle.token)],
      });
      return;
    }
    const current = await redisClient.get(lockHandle.lockKey);
    if (current === lockHandle.token) {
      await redisClient.del(lockHandle.lockKey);
    }
  } catch { }
}

export async function withClientReconcileRedisLock(clientId, scope, fn) {
  const cid = String(clientId || "").trim();
  const sc = String(scope || "reconcile").trim().toLowerCase();
  if (!cid) return await fn();
  if (!redisClient?.isOpen) {
    await ensureRedisConnected(250).catch(() => false);
  }
  if (!redisClient?.isOpen) return await fn();
  const lockKey = `pulse:reconcile_lock:${sc}:${cid}`;
  const token = crypto.randomUUID();
  let acquired = false;
  for (let attempt = 0; attempt < 160; attempt++) {
    try {
      const res = await redisClient.set(lockKey, token, { NX: true, EX: 60 });
      if (res === "OK") {
        acquired = true;
        break;
      }
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!acquired) {
    throw new Error(`Reconcile lock busy for client ${cid} (${sc}); please retry.`);
  }
  try {
    return await fn();
  } finally {
    try {
      if (redisClient?.isOpen) {
        const cur = await redisClient.get(lockKey);
        if (cur === token) await redisClient.del(lockKey);
      }
    } catch { }
  }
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

export const DAG_VECTORS_VERSION = 9;
const RETAINER_SERIES_SELECT_COLS =
  "id, client_id, tab_type, series_type, series_key, series_name, product_line, base_revenue, base_direct_costs, billing_interval_months, invoice_send_day, start_date, end_date, no_end_date, metadata";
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
export function computeClientCalendarBucket({ tenantKeyInfo = /** @type {Record<string, any>} */ ({}), jobs = [], now = new Date() } = {}) {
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
    expectedCountByScope = null,
  } = {}
) {
  const cleanScopes = [...new Set((Array.isArray(scopes) ? scopes : [scopes]).filter(Boolean))];
  if (!supabase || !clientId || cleanScopes.length === 0) return [];

  const PAGE_SIZE = 1000;
  const MAX_PREFETCH_PAGES = 25;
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

  const scopePageArrays = new Map();
  const prefetchTailScopes = [];
  const tasks = [];

  for (const scope of cleanScopes) {
    const rawExpected =
      expectedCountByScope &&
      typeof expectedCountByScope === "object" &&
      Object.prototype.hasOwnProperty.call(expectedCountByScope, scope)
        ? Number(expectedCountByScope[scope])
        : NaN;
    const estPages =
      Number.isFinite(rawExpected) && rawExpected > PAGE_SIZE
        ? Math.min(MAX_PREFETCH_PAGES, Math.ceil(rawExpected / PAGE_SIZE))
        : 0;

    if (estPages > 1) {
      const pageArr = new Array(estPages);
      scopePageArrays.set(scope, pageArr);
      for (let p = 0; p < estPages; p++) {
        const pageIdx = p;
        tasks.push(async () => {
          pageArr[pageIdx] = await fetchScopePage_(scope, pageIdx * PAGE_SIZE);
        });
      }
      prefetchTailScopes.push({ scope, estPages });
    } else {
      tasks.push(async () => {
        const firstPage = await fetchScopePage_(scope, 0);
        if (firstPage.length < PAGE_SIZE) {
          scopePageArrays.set(scope, [firstPage]);
          return;
        }
        const pages = [firstPage];
        for (let from = PAGE_SIZE; ; from += PAGE_SIZE) {
          const page = await fetchScopePage_(scope, from);
          if (page.length === 0) break;
          pages.push(page);
          if (page.length < PAGE_SIZE) break;
        }
        scopePageArrays.set(scope, pages);
      });
    }
  }

  const runWorkerPool_ = async (jobFns) => {
    if (jobFns.length === 0) return;
    const workerCount = Math.max(1, Math.min(Math.max(1, Number(concurrency) || 8), jobFns.length));
    let nextIdx = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIdx < jobFns.length) {
        const current = nextIdx++;
        await jobFns[current]();
      }
    });
    await Promise.all(workers);
  };

  await runWorkerPool_(tasks);

  const tailTasks = [];
  for (const { scope, estPages } of prefetchTailScopes) {
    const pageArr = scopePageArrays.get(scope);
    const lastPrefetched = pageArr?.[estPages - 1];
    if (Array.isArray(lastPrefetched) && lastPrefetched.length === PAGE_SIZE) {
      tailTasks.push(async () => {
        for (let from = estPages * PAGE_SIZE; ; from += PAGE_SIZE) {
          const page = await fetchScopePage_(scope, from);
          if (page.length === 0) break;
          pageArr.push(page);
          if (page.length < PAGE_SIZE) break;
        }
      });
    }
  }
  await runWorkerPool_(tailTasks);

  const out = [];
  const seenIds = new Set();
  for (const scope of cleanScopes) {
    const pages = scopePageArrays.get(scope) || [];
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

function extractVatInitialOverrides_(vatRows = [], vatQIdx, { windowOffsetMonths = 0, statementInputs = null, fyCalendar = null, v91 = false } = {}) {
  // Capture manual starting-quarter VAT payments (`m < 4`, ignoring any residual legacy 50,000 placeholder).
  // Under v9.1 + vatQIdx === 1, m = 3 is auto-computed from -(netArr[0] + netArr[1]) unless explicitly overridden in siVat.
  const autoM3 = Boolean(v91 && vatQIdx === 1);
  const maxFy0Scan = autoM3 ? 3 : 4;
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
    for (let m = 0; m < Math.min(maxFy0Scan, fy0Arr.length); m++) {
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
        const coveredByLoaded = m < maxFy0Scan && Boolean(rowRec && fy0Arr.length > m);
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

export const DAG_DOMAIN_ALIASES = Object.freeze({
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
      c.runGp = true;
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
function computeCalcHorizonConfig_(tenantKeyInfo, options = {}, existingRollups = []) {
  const refDateIso =
    options.asOfDate ??
    (Array.isArray(existingRollups) && options.useStoredRollupDate && existingRollups[0]?.updated_at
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
  const totalMonths = fyCalendar?.months?.length || targetFyCount * 12;
  const fyCount = fyCalendar?.fyCount || targetFyCount;
  const allowRunRateContinuation =
    options.allowRunRateContinuation !== undefined
      ? Boolean(options.allowRunRateContinuation)
      : Boolean(options.rollingHorizon) || fyCount > 3;

  return {
    refDateIso,
    dual,
    bridgeOffsetYears,
    windowOffsetMonths,
    targetFyCount,
    fyCalendar,
    bridgeFyCalendar: dual.bridgeFyCalendar,
    totalMonths,
    fyCount,
    allowRunRateContinuation,
  };
}

export async function loadPureRelationalInputs(
  supabase,
  clientId,
  {
    dirtyDomains = null,
    rollingHorizon = undefined,
    fyCount = null,
    forwardYearsAfterCurrent = 4,
    asOfDate = null,
    useStoredRollupDate = false,
    allowRunRateContinuation = undefined,
    allowPipelineOverflow = true,
    useLegacyGpByPlRow49 = false,
    useLegacyRetainerSlot1Only = false,
    prefetchedTenantKeyInfo = null,
  } = {}
) {
  if (!supabase || !clientId) {
    throw new Error("loadPureRelationalInputs requires valid supabase client and clientId.");
  }

  const wantsNarrow =
    Array.isArray(dirtyDomains) &&
    dirtyDomains.length > 0 &&
    !dirtyDomains.includes("keyinfo") &&
    !dirtyDomains.includes("full") &&
    Boolean(allowPipelineOverflow) &&
    !useLegacyGpByPlRow49 &&
    !useLegacyRetainerSlot1Only;

  if (wantsNarrow) {
    const [stage5Status, dagStale] = await Promise.all([
      checkStage5SchemaStatus({ supabase }).catch(() => ({
        metricSeriesReady: false,
        jobRecognitionsReady: false,
        dagStatesReady: false,
        stage5Ready: false,
      })),
      isDagStateStale_(clientId).catch(() => false),
    ]);
    if (stage5Status.stage5Ready && !dagStale) {
      const [clientRow, tenantKeyInfoRes, dagStateRow, nbToFindRows] = await Promise.all([
        supabase.from("clients").select("id, client_name, normalized_key, status, metadata").eq("id", clientId).maybeSingle().then((r) => r.data),
        prefetchedTenantKeyInfo
          ? Promise.resolve(prefetchedTenantKeyInfo)
          : loadTenantKeyInfo(clientId, { bypassCache: true, supabase }).catch(() => null),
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
      let expectedCfg = null;
      try {
        expectedCfg = computeCalcHorizonConfig_(
          tenantKeyInfo,
          {
            rollingHorizon,
            fyCount,
            forwardYearsAfterCurrent,
            asOfDate,
            useStoredRollupDate,
            allowRunRateContinuation,
          },
          []
        );
      } catch {
        expectedCfg = null;
      }
      const fyStartIso = expectedCfg?.fyCalendar?.fyStartIso || "";
      const clientBridgeMode = String(clientRow?.metadata?.sheet_bridge_mode || "").trim().toLowerCase();
      const canUseDagFastPath = Boolean(
        !closure.isFull &&
          dv &&
          dv.v === DAG_VECTORS_VERSION &&
          expectedCfg &&
          fyStartIso &&
          String(dv.fyStartIso || "") === String(fyStartIso) &&
          Number(dv.totalMonths) === Number(expectedCfg.totalMonths) &&
          Number(dv.windowOffsetMonths || 0) === Number(expectedCfg.windowOffsetMonths || 0) &&
          Boolean(dv.allowRunRateContinuation) === Boolean(expectedCfg.allowRunRateContinuation) &&
          clientBridgeMode === String(dv.sheetBridgeMode || "") &&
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
          paymentTranchesBundle,
          jobRecSchedulesBundle,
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
          needJobs || needOutgoings
            ? loadClientPaymentTranchesBundle(supabase, clientId, { tki: tenantKeyInfoRes }).catch(() => ({ tranches: [] }))
            : Promise.resolve({ tranches: [] }),
          needJobs
            ? loadClientJobRecognitionSchedulesBundle(supabase, clientId, { jobs: [] }).catch(() => ({ schedules: [] }))
            : Promise.resolve({ schedules: [] }),
        ]);

        const [retainerRateTiersBundle, bookingAdjustmentsBundle, employeeTermsBundle] = await Promise.all([
          needJobs
            ? loadClientRetainerRateTiersBundle(supabase, clientId, { retainerSeries })
            : Promise.resolve({ tiers: [] }),
          needJobs
            ? loadClientBookingAdjustmentsBundle(supabase, clientId, { jobs }).catch(() => ({ adjustments: [] }))
            : Promise.resolve({ adjustments: [] }),
          needEmployees
            ? loadClientEmployeeTermsBundle(supabase, clientId, { employees })
            : Promise.resolve({ terms: [] }),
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
          retainerRateTiers: retainerRateTiersBundle?.tiers || [],
          bookingAdjustments: bookingAdjustmentsBundle?.adjustments || [],
          employeeTerms: employeeTermsBundle?.terms || [],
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
          paymentTranches: paymentTranchesBundle?.tranches || [],
          jobRecognitionSchedules: jobRecSchedulesBundle?.schedules || [],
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
    prefetchedTenantKeyInfo
      ? Promise.resolve(prefetchedTenantKeyInfo)
      : loadTenantKeyInfo(clientId, { bypassCache: true, supabase }).catch(() => null),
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
  const [vatPeriodActuals, outgoingPeriodTransactions, employeeAdjustments, paymentTranchesBundle, jobRecSchedulesBundle, retainerRateTiersBundle, bookingAdjustmentsBundle, employeeTermsBundle] = await Promise.all([
    stage3Status.periodActualsReady
      ? fetchPaginatedByClientId_(supabase, "pulse_vat_period_actuals", clientId)
      : Promise.resolve([]),
    stage3Status.periodActualsReady
      ? fetchPaginatedByClientId_(supabase, "pulse_outgoing_period_transactions", clientId)
      : Promise.resolve([]),
    adjStatus.schemaReady
      ? fetchPaginatedByClientId_(supabase, "pulse_employee_adjustments", clientId, EMP_ADJ_SELECT_COLS)
      : Promise.resolve([]),
    loadClientPaymentTranchesBundle(supabase, clientId, { tki: tenantKeyInfoRes }).catch(() => ({ tranches: [] })),
    loadClientJobRecognitionSchedulesBundle(supabase, clientId, { jobs }).catch(() => ({ schedules: [] })),
    loadClientRetainerRateTiersBundle(supabase, clientId, { retainerSeries }).catch(() => ({ tiers: [] })),
    loadClientBookingAdjustmentsBundle(supabase, clientId, { jobs }).catch(() => ({ adjustments: [] })),
    loadClientEmployeeTermsBundle(supabase, clientId, { employees }).catch(() => ({ terms: [] })),
  ]);

  const stage5Status = await checkStage5SchemaStatus({ supabase }).catch(() => ({
    metricSeriesReady: false,
    jobRecognitionsReady: false,
    dagStatesReady: false,
    stage5Ready: false,
  }));
  const dagStaleFull = await isDagStateStale_(clientId).catch(() => false);
  let dagStateRow = null;
  if (stage5Status.dagStatesReady && !dagStaleFull) {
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
    retainerRateTiers: retainerRateTiersBundle?.tiers || [],
    bookingAdjustments: bookingAdjustmentsBundle?.adjustments || [],
    employeeTerms: employeeTermsBundle?.terms || [],
    employees,
    employeeAdjustments,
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
    paymentTranches: paymentTranchesBundle?.tranches || [],
    jobRecognitionSchedules: jobRecSchedulesBundle?.schedules || [],
    stage3SchemaStatus: stage3Status,
    _stage5SchemaStatus: stage5Status,
    _dagState: dagStateRow,
    _dagStateStale: Boolean(dagStaleFull),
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
    retainerRateTiers = [],
    employees = [],
    employeeTerms = [],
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
    paymentTranches = [],
    jobRecognitionSchedules = [],
    bookingAdjustments = [],
  } = inputs || {};

  const {
    refDateIso,
    dual,
    bridgeOffsetYears,
    windowOffsetMonths,
    fyCalendar,
    bridgeFyCalendar,
    totalMonths,
    fyCount,
    allowRunRateContinuation,
  } = computeCalcHorizonConfig_(tenantKeyInfo, options, existingRollups);
  if (!fyCalendar || fyCalendar.months.length !== fyCount * 12) {
    throw new Error(`Invalid FY calendar start date: ${tenantKeyInfo.fy_start_date}`);
  }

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
  const calBucketForHydrate = computeClientCalendarBucket({ tenantKeyInfo, jobs });
  const canHydrateDag = Boolean(
    !inputs?._dagStateStale &&
      !_localDagStaleByClient.has(String(inputs?.clientId || "").trim()) &&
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
      String(inputs?.clientRow?.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === String(dv.sheetBridgeMode || "") &&
      Number(inputs?._dagState?.horizon_fy_idx || 0) === Number(calBucketForHydrate.horizonFyIdx || 0) &&
      (requestedClosure.runPipeline ||
        calBucketForHydrate.pipelineDateBucket === "STATIC" ||
        String(inputs?._dagState?.pipeline_date_bucket || "") === String(calBucketForHydrate.pipelineDateBucket || ""))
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
          const hydratedDcMap =
            v.directCostSplitMap instanceof Map
              ? v.directCostSplitMap
              : v.directCostSplitMapObj && typeof v.directCostSplitMapObj === "object"
                ? new Map(Object.entries(v.directCostSplitMapObj))
                : v.directCostSplitMap && typeof v.directCostSplitMap === "object"
                  ? new Map(Object.entries(v.directCostSplitMap))
                  : new Map();
          return { ...v, splitMap: hydratedMap, directCostSplitMap: hydratedDcMap };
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
      retainerRateTiers,
      tenantKeyInfo,
      tabType: "confirmed",
      useLegacyRetainerSlot1Only: effectiveLegacyRetainerSlot1Only,
      paymentTranches,
      jobRecognitionSchedules,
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
      retainerRateTiers,
      tenantKeyInfo,
      tabType: "pipeline",
      asOfDate: refDateIso,
      allowPipelineOverflow: effectiveAllowPipelineOverflow,
      paymentTranches,
      jobRecognitionSchedules,
    });
  }

  const pipelineBridgeOverflowJobs = [];
  if (String(inputs?.clientRow?.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === "live") {
    const trCountByInv = new Map();
    const trCountByExp = new Map();
    for (const tr of paymentTranches || []) {
      if (!tr) continue;
      if (tr.domain === "ar_invoice" && tr.job_invoice_id) {
        trCountByInv.set(tr.job_invoice_id, (trCountByInv.get(tr.job_invoice_id) || 0) + 1);
      } else if (tr.domain === "ap_job_expense" && tr.job_expense_id) {
        trCountByExp.set(tr.job_expense_id, (trCountByExp.get(tr.job_expense_id) || 0) + 1);
      }
    }
    const invCountByJob = new Map();
    for (const inv of invoices || []) {
      if (!inv?.job_id) continue;
      const slots = (inv.id && trCountByInv.get(inv.id) >= 2) ? trCountByInv.get(inv.id) : 1;
      invCountByJob.set(inv.job_id, (invCountByJob.get(inv.job_id) || 0) + slots);
    }
    const expCountByJob = new Map();
    for (const exp of expenses || []) {
      if (!exp?.job_id) continue;
      const slots = (exp.id && trCountByExp.get(exp.id) >= 2) ? trCountByExp.get(exp.id) : 1;
      expCountByJob.set(exp.job_id, (expCountByJob.get(exp.job_id) || 0) + slots);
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
      bookingAdjustments,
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
        tenantKeyInfo,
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
      employeeTerms,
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
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);
  const vatOverrides =
    options.vatOverrides ||
    (!closure.runVat && statementInputs?.vatOverrides ? statementInputs.vatOverrides : null) ||
    extractVatInitialOverrides_(existingVatRows, vatQIdx, { windowOffsetMonths, statementInputs, fyCalendar, v91 });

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
    if (closure.runVat && fyCalendar?.monthByYm) {
      const rollupMeta = extractOutgoingsExtraMeta_(nbToFindRow, totalMonths, windowOffsetMonths, {
        outgoingItems,
        vatPeriodActuals,
        outgoingPeriodTransactions,
        fyCalendar,
      });
      const prevR304 = Array.isArray(dv.outgoingsResult.R304) ? dv.outgoingsResult.R304 : [];
      const prevR305 = Array.isArray(dv.outgoingsResult.R305) ? dv.outgoingsResult.R305 : [];
      const nextR304 = blanksN(totalMonths);
      const nextR305 = blanksN(totalMonths);
      for (let m = 0; m < totalMonths; m++) {
        if (!isBlankMetricCell_(rollupMeta.actualVatCashByMonth[m])) {
          nextR304[m] = rollupMeta.actualVatCashByMonth[m];
        } else if (!Array.isArray(inputs?.vatPeriodActuals) && !isBlankMetricCell_(prevR304[m])) {
          nextR304[m] = prevR304[m];
        }
        if (!isBlankMetricCell_(rollupMeta.actualVatAccrualByMonth[m])) {
          nextR305[m] = rollupMeta.actualVatAccrualByMonth[m];
        } else if (!Array.isArray(inputs?.vatPeriodActuals) && !isBlankMetricCell_(prevR305[m])) {
          nextR305[m] = prevR305[m];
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
      paymentTranches,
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

function refreshRow1MonthHeaders_(prevRow, bridgeMonths, allFyMonths, fyCount, persistAllFys, nowIso, { clientId = undefined, clientName = undefined, statementType = null, scheme = null } = {}) {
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
  /** @type {Record<string, any>} */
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
      const directCostSplitMapObj =
        v.directCostSplitMap instanceof Map
          ? Object.fromEntries(v.directCostSplitMap.entries())
          : v.directCostSplitMapObj && typeof v.directCostSplitMapObj === "object"
            ? v.directCostSplitMapObj
            : v.directCostSplitMap && typeof v.directCostSplitMap === "object"
              ? v.directCostSplitMap
              : {};
      const clone = { ...v, splitMapObj, directCostSplitMapObj };
      delete clone.splitMap;
      delete clone.directCostSplitMap;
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

export { CASH_ROW_LABELS, _inFlightPersistRecalcByClient, _pendingPersistRecalcByClient, acquireClientRecalcRedisLock_, buildStatementInputsForDag_, buildStatementUpsertRows_, buildYear0Yms_, clearDagStateStale_, consumePendingDirtyDomains_, fetchPaginatedByClientId_, isBlankMetricCell_, isDagStateStale_, markClientRelationalInputsClean_, markDagStateStale_, parseRollupHeaderStartYm_, readCurrentRecalcSeqs_, recordSupersededDirtyDomains_, refreshRow1MonthHeaders_, releaseClientRecalcRedisLock_ };

export {
  comparePureRelationalWithStored,
  computeClientRollingHorizonModel,
  computePipelineBridge3SlotAdjustedGrids,
  deleteIdsInChunks_,
  recalculateClientPureRelational,
} from "./pureRelationalRecalcRunner.js";
