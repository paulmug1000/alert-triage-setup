/**
 * ============================================================================
 * SCENARIO COMMISSION RECALCULATION HELPER (`services/scenarioCommissionsHelper.js`)
 * ============================================================================
 * Pure, isomorphic (browser- and server-safe) evaluator for recalculating
 * pipeline job & retainer commissions in Scenario Planning when deals are
 * toggled to "Assume confirmed" (100%) or excluded (0%).
 *
 * Strictly zero server-only imports (`supabaseClient`, `commissionsService`,
 * `commissionsScheduleEngine`, `sheetsClient`, `fs`).
 * ============================================================================
 */

import { computePayrollTaxesForMonthlySalaryCore } from "../utils/payrollCalcCore.js";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ISO_YM_RE = /^\d{4}-\d{2}$/;
const MONTHS_SHORT_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * Normalizes a header month label (`"Apr 25"`, `"Apr-2026"`, `"2026-04"`) to `"YYYY-MM"`.
 */
export function normalizeHeaderMonthToYm(label) {
  const s = String(label || "").trim();
  if (!s) return "";
  const iso = s.match(/^(\d{4})-(\d{2})$/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const m = s.match(/^([a-zA-Z]{3})[a-zA-Z]*[\s\-']+?(\d{2,4})$/);
  if (m) {
    const mon = MONTHS_SHORT_MAP[m[1].toLowerCase()];
    let yr = parseInt(m[2], 10);
    if (yr < 100) yr += 2000;
    if (mon && Number.isInteger(yr)) {
      return `${yr}-${String(mon).padStart(2, "0")}`;
    }
  }
  return "";
}

function round2(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  const r = Math.round(num * 100) / 100;
  return r === 0 ? 0 : r;
}

function toNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (val === null || val === undefined || val === "") return fallback;
  const n = Number(String(val).replace(/[£$€,\s%]/g, "").trim());
  return Number.isFinite(n) ? n : fallback;
}

function isSafeKey(key) {
  return Boolean(key) && !PROTOTYPE_KEYS.has(String(key));
}

function addMonthsToYm(ymStr, offsetMonths = 0) {
  const s = String(ymStr || "").trim();
  if (!ISO_YM_RE.test(s)) return "";
  const [yStr, mStr] = s.split("-");
  const total = Number(yStr) * 12 + (Number(mStr) - 1) + Math.trunc(Number(offsetMonths) || 0);
  const targetY = Math.floor(total / 12);
  const targetM1 = ((total % 12) + 12) % 12 + 1;
  return `${targetY}-${String(targetM1).padStart(2, "0")}`;
}

/**
 * Resolves the quarterly PAYE cash settlement month strictly following `payoutYm`
 * (`01`, `04`, `07`, or `10`), matching `salariesCalc.js` (`R74`).
 */
function resolveQuarterlyPayeCashYm(payoutYm) {
  const s = String(payoutYm || "").trim();
  if (!ISO_YM_RE.test(s)) return "";
  for (let offset = 1; offset <= 3; offset++) {
    const cand = addMonthsToYm(s, offset);
    const m1 = Number(cand.slice(5, 7));
    if (m1 === 1 || m1 === 4 || m1 === 7 || m1 === 10) {
      return cand;
    }
  }
  return addMonthsToYm(s, 1);
}

function addFlatYm(mapObj, ym, delta) {
  if (!ISO_YM_RE.test(String(ym || "")) || !isSafeKey(ym)) return;
  const d = round2(delta);
  if (Math.abs(d) < 0.005) return;
  const next = round2((Number(mapObj[ym]) || 0) + d);
  if (Math.abs(next) < 0.005) {
    delete mapObj[ym];
  } else {
    mapObj[ym] = next;
  }
}

function addNestedYm(mapObj, ym, nameKey, delta) {
  if (!ISO_YM_RE.test(String(ym || "")) || !isSafeKey(ym)) return;
  const cleanName = String(nameKey || "").trim();
  if (!cleanName || !isSafeKey(cleanName)) return;
  const d = round2(delta);
  if (Math.abs(d) < 0.005) return;
  if (!mapObj[ym]) mapObj[ym] = Object.create(null);
  const next = round2((Number(mapObj[ym][cleanName]) || 0) + d);
  if (Math.abs(next) < 0.005) {
    delete mapObj[ym][cleanName];
    if (Object.keys(mapObj[ym]).length === 0) delete mapObj[ym];
  } else {
    mapObj[ym][cleanName] = next;
  }
}

function setHasAny(setObj, keys = []) {
  if (!setObj || typeof setObj.has !== "function" || setObj.size === 0) return false;
  for (const k of keys) {
    if (k === undefined || k === null || k === "") continue;
    if (setObj.has(k)) return true;
    const str = String(k);
    if (setObj.has(str)) return true;
  }
  return false;
}

/**
 * Resolves a pipeline job's toggle state in Scenario Planning using the exact
 * 3-key convention (`parentId`, `id`, `jobUuid`) from `mutateFYDataForScenarios`.
 *
 * @returns {"confirmed" | "disabled" | "baseline"}
 */
export function resolveJobScenarioToggleState(job, confirmedJobs = new Set(), disabledJobs = new Set()) {
  if (!job || typeof job !== "object") return "baseline";
  const pId =
    job.parentId !== undefined && job.parentId !== null
      ? Number(job.parentId)
      : Number.isFinite(Number(job.rowNumber))
        ? Number(job.rowNumber) - 2
        : null;
  const keys = [
    ...(pId !== null && Number.isFinite(pId) ? [pId] : []),
    job.id,
    job.jobUuid,
  ];
  if (setHasAny(confirmedJobs, keys)) return "confirmed";
  if (setHasAny(disabledJobs, keys)) return "disabled";
  return "baseline";
}

function resolveJobCommissionEntry(job, scenarioCommissions) {
  if (!job || typeof job !== "object") return null;
  if (job.scenarioCommission && typeof job.scenarioCommission === "object") {
    return job.scenarioCommission;
  }
  const byJob = scenarioCommissions?.byJob;
  if (!byJob || typeof byJob !== "object") return null;
  const aliases = scenarioCommissions?.aliases || {};
  const candidates = [job.id, job.jobUuid, job.retainerSeriesId];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === "") continue;
    const k = String(raw);
    if (!isSafeKey(k)) continue;
    if (Object.prototype.hasOwnProperty.call(byJob, k) && byJob[k]) {
      return byJob[k];
    }
    if (Object.prototype.hasOwnProperty.call(aliases, k)) {
      const mapped = String(aliases[k] || "");
      if (mapped && isSafeKey(mapped) && Object.prototype.hasOwnProperty.call(byJob, mapped) && byJob[mapped]) {
        return byJob[mapped];
      }
    }
  }
  return null;
}

function computeEmployeePoolMarginalVector(
  baseSalary,
  commissionAmt,
  { hasStudentLoan = false, hasPension = true },
  payrollTaxTables,
  ukTaxYearCode
) {
  const comm = round2(commissionAmt);
  if (comm <= 0) {
    return [0, 0, 0, 0, 0, 0, 0];
  }
  const baseSal = round2(Math.max(0, toNum(baseSalary, 0)));
  const baseTax = computePayrollTaxesForMonthlySalaryCore(
    baseSal,
    { hasStudentLoan, hasPension },
    payrollTaxTables,
    ukTaxYearCode
  );
  const combTax = computePayrollTaxesForMonthlySalaryCore(
    round2(baseSal + comm),
    { hasStudentLoan, hasPension },
    payrollTaxTables,
    ukTaxYearCode
  );
  return [
    comm,
    round2(Math.max(0, round2(combTax.ee_nic) - round2(baseTax.ee_nic))),
    round2(Math.max(0, round2(combTax.er_nic) - round2(baseTax.er_nic))),
    round2(Math.max(0, round2(combTax.student_loan) - round2(baseTax.student_loan))),
    round2(Math.max(0, round2(combTax.ee_pension) - round2(baseTax.ee_pension))),
    round2(Math.max(0, round2(combTax.er_pension) - round2(baseTax.er_pension))),
    round2(Math.max(0, round2(combTax.paye) - round2(baseTax.paye))),
  ];
}

function splitEmployerVecToBuckets(vec3, delFrac) {
  const frac = Math.max(0, Math.min(1, toNum(delFrac, 0)));
  if (frac >= 0.9999) {
    return { del: [...vec3], nonDel: [0, 0, 0] };
  }
  if (frac <= 0.0001) {
    return { del: [0, 0, 0], nonDel: [...vec3] };
  }
  const del = vec3.map((v) => round2(v * frac));
  const nonDel = vec3.map((v, idx) => round2(v - del[idx]));
  return { del, nonDel };
}

function applyEaHeadroomToErNicDelta(rawErNicDelta, eaMeta) {
  const d = round2(rawErNicDelta);
  if (Math.abs(d) < 0.005 || eaMeta === null || eaMeta === undefined) {
    return d;
  }
  if (typeof eaMeta === "number") {
    const headroom = Math.max(0, eaMeta);
    if (d > 0) return round2(Math.max(0, d - headroom));
    return d;
  }
  if (typeof eaMeta === "object") {
    if (eaMeta.eaClaimedIsActual) return d;
    const eaAvailable = Math.max(0, toNum(eaMeta.eaAvailable, 0));
    if (eaAvailable <= 0) return d;
    const baseErNic = Math.max(0, toNum(eaMeta.baseErNic, 0));
    const baseClaimed = Math.min(baseErNic, eaAvailable);
    const scenErNic = Math.max(0, baseErNic + d);
    const scenClaimed = Math.min(scenErNic, eaAvailable);
    return round2(scenErNic - scenClaimed - (baseErNic - baseClaimed));
  }
  return d;
}

function createEmptyEvaluationResult() {
  return {
    hasAnyDelta: false,
    pnlDelStaffByYm: Object.create(null),
    pnlNonDelStaffByYm: Object.create(null),
    pnlDelExpByYm: Object.create(null),
    pnlNonDelExpByYm: Object.create(null),
    empDelStaffByYm: Object.create(null),
    empNonDelStaffByYm: Object.create(null),
    empEaDelByYm: Object.create(null),
    empEaNonDelByYm: Object.create(null),
    expByCategoryDelByYm: Object.create(null),
    expByCategoryNonDelByYm: Object.create(null),
    contractorByNameDelByYm: Object.create(null),
    contractorByNameNonDelByYm: Object.create(null),
    cashStaffByYm: Object.create(null),
    cashExpNetByYm: Object.create(null),
    cashExpVatByYm: Object.create(null),
    inputVatByYm: Object.create(null),
  };
}

/**
 * Evaluates all monthly P&L, breakdown, Cash, and VAT deltas resulting from
 * Scenario Planning pipeline job toggles (`confirmedJobs` / `disabledJobs`).
 */
export function evaluateScenarioCommissionsDeltas({
  jobs = [],
  confirmedJobs = new Set(),
  disabledJobs = new Set(),
  scenarioCommissions = null,
} = {}) {
  const out = createEmptyEvaluationResult();
  const hasConfirmed = Boolean(confirmedJobs && confirmedJobs.size > 0);
  const hasDisabled = Boolean(disabledJobs && disabledJobs.size > 0);
  if ((!hasConfirmed && !hasDisabled) || !Array.isArray(jobs) || jobs.length === 0) {
    return out;
  }

  const stateByCanonicalJobKey = Object.create(null);
  const jobRecords = [];

  for (const job of jobs) {
    if (!job || typeof job !== "object") continue;
    const state = resolveJobScenarioToggleState(job, confirmedJobs, disabledJobs);
    if (state === "baseline") continue;
    const commEntry = resolveJobCommissionEntry(job, scenarioCommissions);
    const canonicalKey = String(commEntry?.portalJobId || job.id || job.jobUuid || "");
    if (canonicalKey && isSafeKey(canonicalKey)) {
      stateByCanonicalJobKey[canonicalKey] = state;
    }
    if (job.id && isSafeKey(job.id)) stateByCanonicalJobKey[String(job.id)] = state;
    if (job.jobUuid && isSafeKey(job.jobUuid)) stateByCanonicalJobKey[String(job.jobUuid)] = state;
    if (job.retainerSeriesId && isSafeKey(job.retainerSeriesId)) {
      stateByCanonicalJobKey[String(job.retainerSeriesId)] = state;
    }
    if (commEntry) {
      jobRecords.push({ state, commEntry });
    }
  }

  if (Object.keys(stateByCanonicalJobKey).length === 0 && jobRecords.length === 0) {
    return out;
  }

  // 1. External / Contractor commissions (linear per job)
  for (const { state, commEntry } of jobRecords) {
    const ext = commEntry.external;
    if (!ext || typeof ext !== "object") continue;
    const weighted = ext.weighted || {};
    const target = state === "confirmed" ? (ext.confirmed || {}) : {};

    const collectFlatDiff = (field, targetMap) => {
      const wMap = weighted[field] || {};
      const tMap = target[field] || {};
      const yms = new Set([...Object.keys(wMap), ...Object.keys(tMap)]);
      for (const ym of yms) {
        if (!isSafeKey(ym)) continue;
        const delta = round2(toNum(tMap[ym], 0) - toNum(wMap[ym], 0));
        if (Math.abs(delta) >= 0.005) {
          addFlatYm(targetMap, ym, delta);
          out.hasAnyDelta = true;
        }
      }
    };

    const collectNestedDiff = (field, targetMap) => {
      const wMap = weighted[field] || {};
      const tMap = target[field] || {};
      const yms = new Set([...Object.keys(wMap), ...Object.keys(tMap)]);
      for (const ym of yms) {
        if (!isSafeKey(ym)) continue;
        const wSub = wMap[ym] || {};
        const tSub = tMap[ym] || {};
        const names = new Set([...Object.keys(wSub), ...Object.keys(tSub)]);
        for (const nm of names) {
          if (!isSafeKey(nm)) continue;
          const delta = round2(toNum(tSub[nm], 0) - toNum(wSub[nm], 0));
          if (Math.abs(delta) >= 0.005) {
            addNestedYm(targetMap, ym, nm, delta);
            out.hasAnyDelta = true;
          }
        }
      }
    };

    collectFlatDiff("pnlDelExp", out.pnlDelExpByYm);
    collectFlatDiff("pnlNonDelExp", out.pnlNonDelExpByYm);
    collectFlatDiff("pnlDelStaff", out.pnlDelStaffByYm);
    collectFlatDiff("pnlNonDelStaff", out.pnlNonDelStaffByYm);
    collectNestedDiff("expByCategoryDel", out.expByCategoryDelByYm);
    collectNestedDiff("expByCategoryNonDel", out.expByCategoryNonDelByYm);
    collectNestedDiff("contractorByNameDel", out.contractorByNameDelByYm);
    collectNestedDiff("contractorByNameNonDel", out.contractorByNameNonDelByYm);
    collectFlatDiff("cashExpNet", out.cashExpNetByYm);
    collectFlatDiff("cashExpVat", out.cashExpVatByYm);
    collectFlatDiff("inputVat", out.inputVatByYm);
  }

  // 2. Employee commissions: Full pool solver vs Restricted pre-compiled fallback
  const employeePools = scenarioCommissions?.employeePools;
  if (employeePools && typeof employeePools === "object" && !Array.isArray(employeePools)) {
    const payrollTaxTables = scenarioCommissions.payrollTaxTables || null;
    const payeCycle = String(scenarioCommissions.payeCycle || "Monthly").trim();
    const eaHeadroomByYm = scenarioCommissions.eaHeadroomByYm || null;
    const hasRollupChain = Boolean(
      eaHeadroomByYm &&
        typeof eaHeadroomByYm === "object" &&
        Object.values(eaHeadroomByYm).some((v) => v && typeof v === "object" && v.hasRollupChain)
    );

    const rawGrossDelByYm = Object.create(null);
    const rawGrossNonDelByYm = Object.create(null);
    const rawErNicDelByYm = Object.create(null);
    const rawErNicNonDelByYm = Object.create(null);

    const cashNetPayByYm = Object.create(null);
    const cashPensionLagByYm = Object.create(null);
    const cashHmrcExErNicByYm = Object.create(null);
    const cashRawErNicByYm = Object.create(null);

    for (const [poolKey, pool] of Object.entries(employeePools)) {
      if (!isSafeKey(poolKey) || !pool || typeof pool !== "object") continue;
      const delFrac = Math.max(0, Math.min(1, toNum(pool.delFrac, 0)));
      const hasStudentLoan = Boolean(pool.hasStudentLoan);
      const hasPension = pool.hasPension !== false;

      // 2a. Accumulate raw employee P&L deltas per month across all pools
      const pnlMonths = pool.pnlMonths && typeof pool.pnlMonths === "object" ? pool.pnlMonths : {};
      for (const [ym, mPool] of Object.entries(pnlMonths)) {
        if (!isSafeKey(ym) || !ISO_YM_RE.test(ym) || !mPool || typeof mPool !== "object") continue;
        const poolJobs = mPool.jobs && typeof mPool.jobs === "object" ? mPool.jobs : {};
        let basePipe = 0;
        let scenPipe = 0;
        for (const [jk, jAmts] of Object.entries(poolJobs)) {
          if (!isSafeKey(jk) || !jAmts || typeof jAmts !== "object") continue;
          const w = round2(toNum(jAmts.weighted, 0));
          const c = round2(toNum(jAmts.confirmed, 0));
          basePipe = round2(basePipe + w);
          const jState = stateByCanonicalJobKey[jk] || "baseline";
          if (jState === "confirmed") scenPipe = round2(scenPipe + c);
          else if (jState === "baseline") scenPipe = round2(scenPipe + w);
        }
        if (Math.abs(scenPipe - basePipe) < 0.005) continue;

        const confComm = round2(toNum(mPool.confirmedComm, 0));
        const baseComm = round2(confComm + basePipe);
        const scenComm = round2(confComm + scenPipe);

        const base7 = computeEmployeePoolMarginalVector(
          mPool.baseSalary,
          baseComm,
          { hasStudentLoan, hasPension },
          payrollTaxTables,
          mPool.ukTaxYearCode || ""
        );
        const scen7 = computeEmployeePoolMarginalVector(
          mPool.baseSalary,
          scenComm,
          { hasStudentLoan, hasPension },
          payrollTaxTables,
          mPool.ukTaxYearCode || ""
        );

        const baseEmp3 = [base7[0], base7[2], base7[5]];
        const scenEmp3 = [scen7[0], scen7[2], scen7[5]];
        const baseSplit = splitEmployerVecToBuckets(baseEmp3, delFrac);
        const scenSplit = splitEmployerVecToBuckets(scenEmp3, delFrac);

        const dCommDel = round2(scenSplit.del[0] - baseSplit.del[0]);
        const rawDErNicDel = round2(scenSplit.del[1] - baseSplit.del[1]);
        const dErPenDel = round2(scenSplit.del[2] - baseSplit.del[2]);

        const dCommNonDel = round2(scenSplit.nonDel[0] - baseSplit.nonDel[0]);
        const rawDErNicNonDel = round2(scenSplit.nonDel[1] - baseSplit.nonDel[1]);
        const dErPenNonDel = round2(scenSplit.nonDel[2] - baseSplit.nonDel[2]);

        const dGrossLoadedDel = round2(dCommDel + rawDErNicDel + dErPenDel);
        const dGrossLoadedNonDel = round2(dCommNonDel + rawDErNicNonDel + dErPenNonDel);

        if (Math.abs(dGrossLoadedDel) >= 0.005) addFlatYm(rawGrossDelByYm, ym, dGrossLoadedDel);
        if (Math.abs(dGrossLoadedNonDel) >= 0.005) addFlatYm(rawGrossNonDelByYm, ym, dGrossLoadedNonDel);
        if (Math.abs(rawDErNicDel) >= 0.005) addFlatYm(rawErNicDelByYm, ym, rawDErNicDel);
        if (Math.abs(rawDErNicNonDel) >= 0.005) addFlatYm(rawErNicNonDelByYm, ym, rawDErNicNonDel);
      }

      // 2b. Accumulate raw cash payout deltas per payout month across all pools
      const cashMonths = pool.cashMonths && typeof pool.cashMonths === "object" ? pool.cashMonths : {};
      for (const [payoutYm, cPool] of Object.entries(cashMonths)) {
        if (!isSafeKey(payoutYm) || !ISO_YM_RE.test(payoutYm) || !cPool || typeof cPool !== "object") continue;
        const poolJobs = cPool.jobs && typeof cPool.jobs === "object" ? cPool.jobs : {};
        let basePipe = 0;
        let scenPipe = 0;
        for (const [jk, jAmts] of Object.entries(poolJobs)) {
          if (!isSafeKey(jk) || !jAmts || typeof jAmts !== "object") continue;
          const w = round2(toNum(jAmts.weighted, 0));
          const c = round2(toNum(jAmts.confirmed, 0));
          basePipe = round2(basePipe + w);
          const jState = stateByCanonicalJobKey[jk] || "baseline";
          if (jState === "confirmed") scenPipe = round2(scenPipe + c);
          else if (jState === "baseline") scenPipe = round2(scenPipe + w);
        }
        if (Math.abs(scenPipe - basePipe) < 0.005) continue;

        const confComm = round2(toNum(cPool.confirmedComm, 0));
        const base7 = computeEmployeePoolMarginalVector(
          cPool.baseSalary,
          round2(confComm + basePipe),
          { hasStudentLoan, hasPension },
          payrollTaxTables,
          cPool.ukTaxYearCode || ""
        );
        const scen7 = computeEmployeePoolMarginalVector(
          cPool.baseSalary,
          round2(confComm + scenPipe),
          { hasStudentLoan, hasPension },
          payrollTaxTables,
          cPool.ukTaxYearCode || ""
        );

        const d7 = base7.map((bv, k) => round2(scen7[k] - bv));
        const netPayDelta = round2(d7[0] - d7[1] - d7[3] - d7[4] - d7[6]);
        const pensionLagDelta = round2(d7[4] + d7[5]);
        const hmrcExErNic = round2(d7[1] + d7[3] + d7[6]);

        if (Math.abs(netPayDelta) >= 0.005) addFlatYm(cashNetPayByYm, payoutYm, netPayDelta);
        if (Math.abs(pensionLagDelta) >= 0.005) addFlatYm(cashPensionLagByYm, payoutYm, pensionLagDelta);
        if (Math.abs(hmrcExErNic) >= 0.005) addFlatYm(cashHmrcExErNicByYm, payoutYm, hmrcExErNic);
        if (Math.abs(d7[2]) >= 0.005) addFlatYm(cashRawErNicByYm, payoutYm, d7[2]);
      }
    }

    // Apply aggregate P&L EA headroom (with rolling tax-year chain & R62/R63 proration when rollups exist)
    if (hasRollupChain) {
      const hasAnyPnlRaw =
        Object.keys(rawGrossDelByYm).length > 0 ||
        Object.keys(rawGrossNonDelByYm).length > 0 ||
        Object.keys(rawErNicDelByYm).length > 0 ||
        Object.keys(rawErNicNonDelByYm).length > 0;
      if (hasAnyPnlRaw) {
        const sortedPnlYms = [
          ...new Set([
            ...Object.keys(eaHeadroomByYm || {}),
            ...Object.keys(rawGrossDelByYm),
            ...Object.keys(rawGrossNonDelByYm),
          ]),
        ]
          .filter((k) => isSafeKey(k) && ISO_YM_RE.test(k))
          .sort();

        let prevBaseEaRem = null;
        let prevScenEaRem = null;
        for (const ym of sortedPnlYms) {
          const dGrossDel = round2(rawGrossDelByYm[ym] || 0);
          const dGrossNonDel = round2(rawGrossNonDelByYm[ym] || 0);
          const rawErNicDelta = round2((rawErNicDelByYm[ym] || 0) + (rawErNicNonDelByYm[ym] || 0));
          const meta = eaHeadroomByYm?.[ym];

          let dEaDel = 0;
          let dEaNonDel = 0;
          let dEmpCommExpDel = 0;
          let dEmpCommExpNonDel = 0;
          if (meta && typeof meta === "object" && meta.hasRollupChain) {
            const baseEaAvail = Math.max(0, toNum(meta.eaAvailable, 0));
            const baseEaClaimed = Math.max(0, toNum(meta.eaClaimed, 0));
            const baseEaRem = Math.max(0, baseEaAvail - baseEaClaimed);
            const isResetOrOverride =
              prevBaseEaRem === null ||
              (Number(meta.month1) === 4 && toNum(meta.eaAnnualReset, 0) > 0) ||
              Math.abs(baseEaAvail - prevBaseEaRem) > 0.02;
            const scenEaAvail = isResetOrOverride ? baseEaAvail : prevScenEaRem;
            const scenErNic = Math.max(0, toNum(meta.baseErNic, 0) + rawErNicDelta);
            const scenEaClaimed = meta.eaClaimedIsActual
              ? baseEaClaimed
              : meta.eaEligible
                ? Math.min(scenErNic, scenEaAvail)
                : 0;
            const scenEaRem = Math.max(0, scenEaAvail - scenEaClaimed);
            prevBaseEaRem = baseEaRem;
            prevScenEaRem = scenEaRem;

            const baseDelGross = toNum(meta.baseDeliveryGrossStaffCost, 0);
            const baseNonDelGross = toNum(meta.baseNonDeliveryGrossStaffCost, 0);
            const baseGross = toNum(meta.baseGrossStaffCost, baseDelGross + baseNonDelGross);
            const scenDelGross = baseDelGross + dGrossDel;
            const scenNonDelGross = baseNonDelGross + dGrossNonDel;
            const scenGross = baseGross + dGrossDel + dGrossNonDel;

            const baseEaAllocDel = baseGross !== 0 ? (baseEaClaimed / baseGross) * baseDelGross : 0;
            const baseEaAllocNonDel = baseGross !== 0 ? (baseEaClaimed / baseGross) * baseNonDelGross : 0;
            const scenEaAllocDel = scenGross !== 0 ? (scenEaClaimed / scenGross) * scenDelGross : 0;
            const scenEaAllocNonDel = scenGross !== 0 ? (scenEaClaimed / scenGross) * scenNonDelGross : 0;

            dEaDel = round2(-(scenEaAllocDel - baseEaAllocDel));
            dEaNonDel = round2(-(scenEaAllocNonDel - baseEaAllocNonDel));

            const baseEmpDelGross = toNum(meta.baseEmpCommDelGross, 0);
            const baseEmpNonDelGross = toNum(meta.baseEmpCommNonDelGross, 0);
            const baseFactor = baseGross !== 0 ? 1 - baseEaClaimed / baseGross : 1;
            const scenFactor = scenGross !== 0 ? 1 - scenEaClaimed / scenGross : 1;
            dEmpCommExpDel = round2((baseEmpDelGross + dGrossDel) * scenFactor - baseEmpDelGross * baseFactor);
            dEmpCommExpNonDel = round2((baseEmpNonDelGross + dGrossNonDel) * scenFactor - baseEmpNonDelGross * baseFactor);
          } else {
            prevBaseEaRem = null;
            prevScenEaRem = null;
            dEmpCommExpDel = dGrossDel;
            dEmpCommExpNonDel = dGrossNonDel;
          }

          const dLoadedDel = round2(dGrossDel + dEaDel);
          const dLoadedNonDel = round2(dGrossNonDel + dEaNonDel);
          const dStaffEaDel = round2(dLoadedDel - dEmpCommExpDel);
          const dStaffEaNonDel = round2(dLoadedNonDel - dEmpCommExpNonDel);

          if (Math.abs(dEmpCommExpDel) >= 0.005) {
            addFlatYm(out.pnlDelExpByYm, ym, dEmpCommExpDel);
            addNestedYm(out.expByCategoryDelByYm, ym, "Employee commissions", dEmpCommExpDel);
            out.hasAnyDelta = true;
          }
          if (Math.abs(dEmpCommExpNonDel) >= 0.005) {
            addFlatYm(out.pnlNonDelExpByYm, ym, dEmpCommExpNonDel);
            addNestedYm(out.expByCategoryNonDelByYm, ym, "Employee commissions (non-delivery)", dEmpCommExpNonDel);
            out.hasAnyDelta = true;
          }
          if (Math.abs(dStaffEaDel) >= 0.005) {
            addFlatYm(out.pnlDelStaffByYm, ym, dStaffEaDel);
            addFlatYm(out.empEaDelByYm, ym, dStaffEaDel);
            out.hasAnyDelta = true;
          }
          if (Math.abs(dStaffEaNonDel) >= 0.005) {
            addFlatYm(out.pnlNonDelStaffByYm, ym, dStaffEaNonDel);
            addFlatYm(out.empEaNonDelByYm, ym, dStaffEaNonDel);
            out.hasAnyDelta = true;
          }
        }
      }
    } else {
      const aggPnlYms = [
        ...new Set([
          ...Object.keys(rawGrossDelByYm),
          ...Object.keys(rawGrossNonDelByYm),
          ...Object.keys(rawErNicDelByYm),
          ...Object.keys(rawErNicNonDelByYm),
        ]),
      ];
      for (const ym of aggPnlYms) {
        const dGrossDel = round2(rawGrossDelByYm[ym] || 0);
        const dGrossNonDel = round2(rawGrossNonDelByYm[ym] || 0);
        const rawDErNicDel = round2(rawErNicDelByYm[ym] || 0);
        const rawDErNicNonDel = round2(rawErNicNonDelByYm[ym] || 0);
        const rawTotalErNicDelta = round2(rawDErNicDel + rawDErNicNonDel);
        const netTotalErNicDelta = applyEaHeadroomToErNicDelta(
          rawTotalErNicDelta,
          eaHeadroomByYm?.[ym] ?? null
        );
        let dErNicDel = rawDErNicDel;
        let dErNicNonDel = rawDErNicNonDel;
        if (Math.abs(rawTotalErNicDelta) >= 0.005 && Math.abs(netTotalErNicDelta - rawTotalErNicDelta) >= 0.005) {
          const ratio = Math.max(0, Math.min(1, netTotalErNicDelta / rawTotalErNicDelta));
          dErNicDel = round2(rawDErNicDel * ratio);
          dErNicNonDel = round2(netTotalErNicDelta - dErNicDel);
        }
        const dEaDel = round2(dErNicDel - rawDErNicDel);
        const dEaNonDel = round2(dErNicNonDel - rawDErNicNonDel);
        const dLoadedDel = round2(dGrossDel + dEaDel);
        const dLoadedNonDel = round2(dGrossNonDel + dEaNonDel);

        if (Math.abs(dLoadedDel) >= 0.005) {
          addFlatYm(out.pnlDelExpByYm, ym, dLoadedDel);
          addNestedYm(out.expByCategoryDelByYm, ym, "Employee commissions", dLoadedDel);
          out.hasAnyDelta = true;
        }
        if (Math.abs(dLoadedNonDel) >= 0.005) {
          addFlatYm(out.pnlNonDelExpByYm, ym, dLoadedNonDel);
          addNestedYm(out.expByCategoryNonDelByYm, ym, "Employee commissions (non-delivery)", dLoadedNonDel);
          out.hasAnyDelta = true;
        }
      }
    }

    // Apply aggregate cash payout & HMRC EA headroom (net pay in payoutYm, pension in +1m, HMRC in +1m or quarterly)
    const cashNetErNicByYm = Object.create(null);
    if (hasRollupChain) {
      if (Object.keys(cashRawErNicByYm).length > 0) {
        const sortedCashYms = [
          ...new Set([...Object.keys(eaHeadroomByYm || {}), ...Object.keys(cashRawErNicByYm)]),
        ]
          .filter((k) => isSafeKey(k) && ISO_YM_RE.test(k))
          .sort();
        let prevBaseEaRem = null;
        let prevScenEaRem = null;
        for (const ym of sortedCashYms) {
          const rawErNicDelta = round2(cashRawErNicByYm[ym] || 0);
          const meta = eaHeadroomByYm?.[ym];
          if (meta && typeof meta === "object" && meta.hasRollupChain) {
            const baseEaAvail = Math.max(0, toNum(meta.eaAvailable, 0));
            const baseEaClaimed = Math.max(0, toNum(meta.eaClaimed, 0));
            const baseEaRem = Math.max(0, baseEaAvail - baseEaClaimed);
            const isResetOrOverride =
              prevBaseEaRem === null ||
              (Number(meta.month1) === 4 && toNum(meta.eaAnnualReset, 0) > 0) ||
              Math.abs(baseEaAvail - prevBaseEaRem) > 0.02;
            const scenEaAvail = isResetOrOverride ? baseEaAvail : prevScenEaRem;
            const baseErNic = Math.max(0, toNum(meta.baseErNic, 0));
            const scenErNic = Math.max(0, baseErNic + rawErNicDelta);
            const scenEaClaimed = meta.eaClaimedIsActual
              ? baseEaClaimed
              : meta.eaEligible
                ? Math.min(scenErNic, scenEaAvail)
                : 0;
            const scenEaRem = Math.max(0, scenEaAvail - scenEaClaimed);
            prevBaseEaRem = baseEaRem;
            prevScenEaRem = scenEaRem;
            const netErNic = round2((scenErNic - scenEaClaimed) - (baseErNic - baseEaClaimed));
            if (Math.abs(netErNic) >= 0.005) cashNetErNicByYm[ym] = netErNic;
          } else {
            prevBaseEaRem = null;
            prevScenEaRem = null;
            if (Math.abs(rawErNicDelta) >= 0.005) cashNetErNicByYm[ym] = rawErNicDelta;
          }
        }
      }
    } else {
      for (const [payoutYm, rawErNicDelta] of Object.entries(cashRawErNicByYm)) {
        const netErNic = applyEaHeadroomToErNicDelta(rawErNicDelta, eaHeadroomByYm?.[payoutYm] ?? null);
        if (Math.abs(netErNic) >= 0.005) cashNetErNicByYm[payoutYm] = netErNic;
      }
    }

    for (const [payoutYm, netPayDelta] of Object.entries(cashNetPayByYm)) {
      const d = round2(netPayDelta);
      if (Math.abs(d) >= 0.005) {
        addFlatYm(out.cashStaffByYm, payoutYm, d);
        out.hasAnyDelta = true;
      }
    }
    for (const [payoutYm, pensionLagDelta] of Object.entries(cashPensionLagByYm)) {
      const d = round2(pensionLagDelta);
      if (Math.abs(d) >= 0.005) {
        addFlatYm(out.cashStaffByYm, addMonthsToYm(payoutYm, 1), d);
        out.hasAnyDelta = true;
      }
    }
    for (const ym of new Set([...Object.keys(cashHmrcExErNicByYm), ...Object.keys(cashNetErNicByYm)])) {
      if (!isSafeKey(ym) || !ISO_YM_RE.test(ym)) continue;
      const hmrcDelta = round2((cashHmrcExErNicByYm[ym] || 0) + (cashNetErNicByYm[ym] || 0));
      if (Math.abs(hmrcDelta) >= 0.005) {
        const hmrcPayYm =
          payeCycle === "Quarterly" ? resolveQuarterlyPayeCashYm(ym) : addMonthsToYm(ym, 1);
        addFlatYm(out.cashStaffByYm, hmrcPayYm, hmrcDelta);
        out.hasAnyDelta = true;
      }
    }
  } else {
    // Path B: Pre-compiled per-job aggregate fallback (used for `Senior (Restricted)` sessions)
    for (const { state, commEntry } of jobRecords) {
      const pre = commEntry.precompiledEmployeeDelta?.[state];
      if (!pre || typeof pre !== "object") continue;

      for (const [ym, amt] of Object.entries(pre.pnlDelExp || {})) {
        if (!isSafeKey(ym)) continue;
        const d = round2(toNum(amt, 0));
        if (Math.abs(d) >= 0.005) {
          addFlatYm(out.pnlDelExpByYm, ym, d);
          out.hasAnyDelta = true;
        }
      }
      for (const [ym, amt] of Object.entries(pre.pnlNonDelExp || {})) {
        if (!isSafeKey(ym)) continue;
        const d = round2(toNum(amt, 0));
        if (Math.abs(d) >= 0.005) {
          addFlatYm(out.pnlNonDelExpByYm, ym, d);
          out.hasAnyDelta = true;
        }
      }
      for (const [ym, sub] of Object.entries(pre.expByCategoryDel || {})) {
        if (!isSafeKey(ym) || !sub || typeof sub !== "object") continue;
        for (const [nm, val] of Object.entries(sub)) {
          if (!isSafeKey(nm)) continue;
          const d = round2(toNum(val, 0));
          if (Math.abs(d) >= 0.005) {
            addNestedYm(out.expByCategoryDelByYm, ym, nm, d);
            out.hasAnyDelta = true;
          }
        }
      }
      for (const [ym, sub] of Object.entries(pre.expByCategoryNonDel || {})) {
        if (!isSafeKey(ym) || !sub || typeof sub !== "object") continue;
        for (const [nm, val] of Object.entries(sub)) {
          if (!isSafeKey(nm)) continue;
          const d = round2(toNum(val, 0));
          if (Math.abs(d) >= 0.005) {
            addNestedYm(out.expByCategoryNonDelByYm, ym, nm, d);
            out.hasAnyDelta = true;
          }
        }
      }
      for (const [ym, amt] of Object.entries(pre.pnlDelStaff || {})) {
        if (!isSafeKey(ym)) continue;
        const d = round2(toNum(amt, 0));
        if (Math.abs(d) >= 0.005) {
          addFlatYm(out.pnlDelStaffByYm, ym, d);
          out.hasAnyDelta = true;
        }
      }
      for (const [ym, amt] of Object.entries(pre.pnlNonDelStaff || {})) {
        if (!isSafeKey(ym)) continue;
        const d = round2(toNum(amt, 0));
        if (Math.abs(d) >= 0.005) {
          addFlatYm(out.pnlNonDelStaffByYm, ym, d);
          out.hasAnyDelta = true;
        }
      }
      for (const [ym, amt] of Object.entries(pre.empEaDel || {})) {
        if (!isSafeKey(ym)) continue;
        const d = round2(toNum(amt, 0));
        if (Math.abs(d) >= 0.005) {
          addFlatYm(out.empEaDelByYm, ym, d);
          out.hasAnyDelta = true;
        }
      }
      for (const [ym, amt] of Object.entries(pre.empEaNonDel || {})) {
        if (!isSafeKey(ym)) continue;
        const d = round2(toNum(amt, 0));
        if (Math.abs(d) >= 0.005) {
          addFlatYm(out.empEaNonDelByYm, ym, d);
          out.hasAnyDelta = true;
        }
      }
      for (const [ym, amt] of Object.entries(pre.cashStaff || {})) {
        if (!isSafeKey(ym)) continue;
        const d = round2(toNum(amt, 0));
        if (Math.abs(d) >= 0.005) {
          addFlatYm(out.cashStaffByYm, ym, d);
          out.hasAnyDelta = true;
        }
      }
    }
  }

  return out;
}

/**
 * Clones and redacts `scenarioCommissions` for `Senior (Restricted)` sessions
 * without mutating the shared L1/Redis cached object.
 */
export function redactScenarioCommissionsForRestrictedUser(scenarioCommissions, isRestrictedNameFn = null) {
  if (!scenarioCommissions || typeof scenarioCommissions !== "object") return null;
  const cloned = JSON.parse(JSON.stringify(scenarioCommissions));
  cloned.employeePools = null;
  cloned.payrollTaxTables = null;
  cloned.eaHeadroomByYm = null;
  cloned.restricted = true;

  if (typeof isRestrictedNameFn === "function" && cloned.byJob && typeof cloned.byJob === "object") {
    const filterNestedMap = (nestedByYm) => {
      if (!nestedByYm || typeof nestedByYm !== "object") return nestedByYm;
      const out = {};
      for (const [ym, sub] of Object.entries(nestedByYm)) {
        if (!isSafeKey(ym) || !sub || typeof sub !== "object") continue;
        const cleanSub = {};
        for (const [nm, val] of Object.entries(sub)) {
          if (!isSafeKey(nm) || isRestrictedNameFn(nm)) continue;
          cleanSub[nm] = val;
        }
        if (Object.keys(cleanSub).length > 0) out[ym] = cleanSub;
      }
      return out;
    };

    for (const [jobKey, entry] of Object.entries(cloned.byJob)) {
      if (!isSafeKey(jobKey) || !entry || typeof entry !== "object") continue;
      if (entry.external && typeof entry.external === "object") {
        for (const modeKey of ["weighted", "confirmed"]) {
          const m = entry.external[modeKey];
          if (!m || typeof m !== "object") continue;
          m.expByCategoryDel = filterNestedMap(m.expByCategoryDel);
          m.expByCategoryNonDel = filterNestedMap(m.expByCategoryNonDel);
          m.contractorByNameDel = filterNestedMap(m.contractorByNameDel);
          m.contractorByNameNonDel = filterNestedMap(m.contractorByNameNonDel);
        }
      }
    }
  }

  return cloned;
}
