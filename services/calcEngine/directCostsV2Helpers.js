/**
 * ============================================================================
 * WAVE 10 UNIFIED DUAL DIRECT COSTS CALCULATION HELPERS
 * (`services/calcEngine/directCostsV2Helpers.js`)
 * ============================================================================
 * Server-only pure math helpers supporting both:
 *   - Direct contractor costs (`jc_contractor_costs`, Col K) -> Outgoings!R9 ->
 *     Delivery staff costs & Staff costs ratio (under BOTH Revenue & Income)
 *   - Direct pass-through costs (`jc_external_costs`, Col Q) -> Performance!R30
 *     (Revenue focus) or top-line Income deduction (Income focus)
 *
 * Strictly zero DB/API calls and zero Google Sheets calls (`AGENTS.md` Rule 14).
 * ============================================================================
 */

import { readExpenseCostCategory, readJobCostingOptOut } from "../directCostsV2SchemaStatus.js";
import { resolveDirectCostsSettings } from "./wave10DirectCostsVersion.js";

if (typeof window !== "undefined") {
  throw new Error("calcEngine/directCostsV2Helpers.js is server-only and must not be imported in client code.");
}

function toFiniteOrNull_(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = typeof val === "number" ? val : Number(String(val).trim());
  return Number.isFinite(n) ? n : null;
}

export function resolveJobDualDirectCostsV2({
  job,
  revenue = 0,
  baseDirectCosts = 0,
  fxMult = 1,
  tenantKeyInfo = null,
  resolveExactFn = null,
}) {
  const dcCfg = resolveDirectCostsSettings(tenantKeyInfo);
  const jobFormulas = job?.field_formulas || {};
  const jobExact = job?.semantic_formulas?._exact || {};
  const rawScalars = job?.raw_scalars || null;

  const hasExplicitContractor =
    (job?.jc_contractor_costs !== null && job?.jc_contractor_costs !== undefined && String(job.jc_contractor_costs).trim() !== "") ||
    (typeof jobFormulas.jc_contractor_costs === "string" && jobFormulas.jc_contractor_costs.trim().startsWith("=")) ||
    (jobExact.jc_contractor_costs !== undefined && jobExact.jc_contractor_costs !== null);

  const hasExplicitPassthrough =
    (job?.jc_external_costs !== null && job?.jc_external_costs !== undefined && String(job.jc_external_costs).trim() !== "") ||
    (typeof jobFormulas.jc_external_costs === "string" && jobFormulas.jc_external_costs.trim().startsWith("=")) ||
    (jobExact.jc_external_costs !== undefined && jobExact.jc_external_costs !== null);

  const evalAmt = (rawVal, formulaStr, scalarIdx, exactVal) => {
    if (typeof resolveExactFn === "function") {
      return resolveExactFn(rawVal, formulaStr, rawScalars, scalarIdx, 0, exactVal) * fxMult;
    }
    const n = toFiniteOrNull_(rawVal);
    return (n ?? 0) * fxMult;
  };

  let contractorCosts = 0;
  let passthroughCosts = 0;

  if (hasExplicitPassthrough) {
    passthroughCosts = evalAmt(job.jc_external_costs, jobFormulas.jc_external_costs, 16, jobExact.jc_external_costs);
  }

  if (hasExplicitContractor) {
    contractorCosts = evalAmt(job.jc_contractor_costs, jobFormulas.jc_contractor_costs, 10, jobExact.jc_contractor_costs);
  } else if (dcCfg.useDirectContractorCosts && dcCfg.jobCostingPct > 0 && !readJobCostingOptOut(job)) {
    const netBase = Math.max(0, revenue - Math.max(0, passthroughCosts));
    contractorCosts = netBase * dcCfg.jobCostingPct;
  }

  if (!hasExplicitContractor && !hasExplicitPassthrough && contractorCosts === 0 && passthroughCosts === 0 && baseDirectCosts !== 0 && !readJobCostingOptOut(job)) {
    const legacyDc = baseDirectCosts * fxMult;
    if (dcCfg.useDirectContractorCosts || !dcCfg.useDirectPassthroughCosts) contractorCosts = legacyDc;
    else passthroughCosts = legacyDc;
  }

  return {
    contractorCosts,
    passthroughCosts,
    totalDirectCosts: contractorCosts + passthroughCosts,
    income: revenue - passthroughCosts,
    hasExplicitContractor,
    hasExplicitPassthrough,
  };
}

export function splitScheduledDirectCostProRata(scheduledTotalDc, contractorCosts, passthroughCosts) {
  const total = Number(contractorCosts || 0) + Number(passthroughCosts || 0);
  if (Math.abs(total) <= 1e-12) return { contractor: 0, passthrough: 0 };
  const contractor = scheduledTotalDc * (Number(contractorCosts || 0) / total);
  return { contractor, passthrough: scheduledTotalDc - contractor };
}

export function splitChildExpensesByCategory(cExps, { primaryCurrency = "GBP", fxMult = 1, resolveExactFn = null, defaultCategory = "contractor" } = {}) {
  let contractor = 0;
  let passthrough = 0;
  for (const ex of cExps || []) {
    if (!ex) continue;
    const exCurrency = String(ex?.currency_code || "").trim().toUpperCase();
    const exInHome = Boolean(ex?.accounting_direct_cost_id || ex?.is_synced || (exCurrency && exCurrency === primaryCurrency));
    const exFx = fxMult !== 1 && !exInHome ? fxMult : 1;
    const amt = typeof resolveExactFn === "function"
      ? resolveExactFn(ex.amount, ex.field_formulas?.amount, ex.raw_cells, 1, 0, ex.semantic_formulas?._exact?.amount) * exFx
      : (Number(ex.amount) || 0) * exFx;
    if (readExpenseCostCategory(ex, defaultCategory) === "passthrough") passthrough += amt;
    else contractor += amt;
  }
  return { contractor, passthrough, total: contractor + passthrough };
}

export function resolveNbToFindDualPcts(nbRow, tenantKeyInfo) {
  const dcCfg = resolveDirectCostsSettings(tenantKeyInfo);
  const notes = nbRow?.field_notes && typeof nbRow.field_notes === "object" ? nbRow.field_notes : {};
  const parsePct = (raw) => {
    if (raw === null || raw === undefined || raw === "") return 0;
    if (typeof raw === "number") return Number.isFinite(raw) ? (raw > 1 ? raw / 100 : raw) : 0;
    const s = String(raw).trim();
    if (!s) return 0;
    const hasPct = s.endsWith("%");
    const n = Number(s.replace(/%$/, "").trim());
    if (!Number.isFinite(n)) return 0;
    return hasPct || n > 1 ? n / 100 : n;
  };
  const rawContr = nbRow?.direct_contractor_costs_pct ?? notes._directContractorCostsPct;
  const rawPt = nbRow?.direct_passthrough_costs_pct ?? notes._directPassthroughCostsPct;
  const legacyPct = parsePct(nbRow?.direct_costs_pct);

  let contractorPct = rawContr !== undefined ? parsePct(rawContr) : 0;
  let passthroughPct = rawPt !== undefined ? parsePct(rawPt) : 0;
  if (rawContr === undefined && rawPt === undefined && legacyPct !== 0) {
    if (dcCfg.useDirectContractorCosts || !dcCfg.useDirectPassthroughCosts) contractorPct = legacyPct;
    else passthroughPct = legacyPct;
  }
  if (!dcCfg.useDirectContractorCosts) contractorPct = 0;
  if (!dcCfg.useDirectPassthroughCosts) passthroughPct = 0;
  return { contractorPct, passthroughPct, totalPct: contractorPct + passthroughPct };
}

function getVecContractor_(r) {
  return r?.contractorCosts !== undefined ? Number(r.contractorCosts) || 0 : Number(r?.directCosts) || 0;
}

function getVecPassthrough_(r) {
  return r?.passthroughCosts !== undefined ? Number(r.passthroughCosts) || 0 : 0;
}

export function computeDualConfirmedCostSplit_(vectors, mStart, mEnd, mTag, unevenSplitEnabled, spreadMethodKey, daysInM, activeChildKeys, fracFn, tierFbFn, filterPlCode = null) {
  let contractor = 0;
  let passthrough = 0;
  let retainerContractor = 0;
  let retainerPassthrough = 0;
  let projectContractor = 0;
  let projectPassthrough = 0;
  for (const r of vectors) {
    if (filterPlCode && r.plCode !== filterPlCode) continue;
    if (r.erSerial === null || r.eqSerial === null || r.erSerial < mStart || r.eqSerial > mEnd) continue;
    if (r.isChildRow) {
      const act = r.hasActiveChildInvoice !== undefined ? Boolean(r.hasActiveChildInvoice) : Number(r.slot1InvAmount || 0) > 0;
      if (act) {
        const c = r.ewContractorPm !== undefined ? r.ewContractorPm : r.ewCostPm;
        const p = r.ewPassthroughPm !== undefined ? r.ewPassthroughPm : 0;
        contractor += c;
        passthrough += p;
        retainerContractor += c;
        retainerPassthrough += p;
      }
    } else if (r.isRetainer) {
      if (!activeChildKeys.has(r.customerJobKey)) {
        const fbTier = Array.isArray(r.retainerTierFallback) && r.retainerTierFallback.length > 0 ? tierFbFn(r, mStart) : null;
        if (fbTier) {
          if (fbTier.status !== "paused") {
            const c = fbTier.contrDc !== undefined ? fbTier.contrDc : fbTier.dc;
            const p = fbTier.ptDc !== undefined ? fbTier.ptDc : 0;
            contractor += c;
            passthrough += p;
            retainerContractor += c;
            retainerPassthrough += p;
          }
        } else {
          const c = getVecContractor_(r);
          const p = getVecPassthrough_(r);
          contractor += c;
          passthrough += p;
          retainerContractor += c;
          retainerPassthrough += p;
        }
      }
    } else if (r.jobType !== "") {
      let c = 0;
      let p = 0;
      if ((unevenSplitEnabled && r.hasSplit) || r.hasCompiledCustomSchedule || r.hasClosedPinSchedule || r.hasCustomDirectCostSplit) {
        const splitVal = r.splitMap.has(mTag) ? r.splitMap.get(mTag) : null;
        if ((splitVal !== null && Number.isFinite(splitVal)) || r.hasCustomDirectCostSplit) {
          const effRev = splitVal !== null && Number.isFinite(splitVal) ? splitVal : 0;
          const dCost = r.hasCustomDirectCostSplit
            ? (r.directCostSplitMap instanceof Map && r.directCostSplitMap.has(mTag) ? r.directCostSplitMap.get(mTag) : 0)
            : (r.revenue !== 0 ? r.directCosts * (effRev / r.revenue) : 0);
          const sp = splitScheduledDirectCostProRata(dCost, getVecContractor_(r), getVecPassthrough_(r));
          c = sp.contractor;
          p = sp.passthrough;
        }
      } else if (spreadMethodKey === "evenbyday" || spreadMethodKey === "evenbydayflatmonths") {
        const frac = fracFn(r, mStart, mEnd, daysInM, spreadMethodKey);
        c = getVecContractor_(r) * frac * r.probMult;
        p = getVecPassthrough_(r) * frac * r.probMult;
      } else {
        const mCnt = r.ixOrigMonths > 0 ? r.ixOrigMonths : 0;
        if (mCnt > 0) {
          c = (getVecContractor_(r) / mCnt) * r.probMult;
          p = (getVecPassthrough_(r) / mCnt) * r.probMult;
        }
      }
      contractor += c;
      passthrough += p;
      projectContractor += c;
      projectPassthrough += p;
    }
  }
  return { contractor, passthrough, retainerContractor, retainerPassthrough, projectContractor, projectPassthrough };
}

export function computeDualPipelineCostSplit_(vectors, mStart, mEnd, mTag, unevenSplitEnabled, spreadMethodKey, daysInM, fracFn, filterPlCode = null) {
  let contractor = 0;
  let passthrough = 0;
  let retainerContractor = 0;
  let retainerPassthrough = 0;
  let projectContractor = 0;
  let projectPassthrough = 0;
  for (const r of vectors) {
    if (filterPlCode && r.plCode !== filterPlCode) continue;
    if (r.copiedToConfirmed || r.erSerial === null || r.eqSerial === null || r.erSerial < mStart || r.eqSerial > mEnd) continue;
    const w = r.likelihoodPct;
    if (r.isRetainer) {
      const c = getVecContractor_(r) * w;
      const p = getVecPassthrough_(r) * w;
      contractor += c;
      passthrough += p;
      retainerContractor += c;
      retainerPassthrough += p;
    } else {
      let c = 0;
      let p = 0;
      if ((unevenSplitEnabled && r.hasSplit) || r.hasCompiledCustomSchedule || r.hasClosedPinSchedule || r.hasCustomDirectCostSplit) {
        const splitVal = r.splitMap.has(mTag) ? r.splitMap.get(mTag) : null;
        if ((splitVal !== null && Number.isFinite(splitVal)) || r.hasCustomDirectCostSplit) {
          const effRev = splitVal !== null && Number.isFinite(splitVal) ? splitVal : 0;
          const dCost = r.hasCustomDirectCostSplit
            ? (r.directCostSplitMap instanceof Map && r.directCostSplitMap.has(mTag) ? r.directCostSplitMap.get(mTag) : 0)
            : (r.revenue !== 0 ? r.directCosts * (effRev / r.revenue) : 0);
          const sp = splitScheduledDirectCostProRata(dCost, getVecContractor_(r), getVecPassthrough_(r));
          c = sp.contractor * w;
          p = sp.passthrough * w;
        }
      } else if (spreadMethodKey === "evenbyday" || spreadMethodKey === "evenbydayflatmonths") {
        const frac = fracFn(r, mStart, mEnd, daysInM, spreadMethodKey);
        c = getVecContractor_(r) * frac * r.probMult;
        p = getVecPassthrough_(r) * frac * r.probMult;
      } else {
        const mCnt = r.ixOrigMonths > 0 ? r.ixOrigMonths : 0;
        if (mCnt > 0) {
          c = (getVecContractor_(r) / mCnt) * r.probMult;
          p = (getVecPassthrough_(r) / mCnt) * r.probMult;
        }
      }
      contractor += c;
      passthrough += p;
      projectContractor += c;
      projectPassthrough += p;
    }
  }
  return { contractor, passthrough, retainerContractor, retainerPassthrough, projectContractor, projectPassthrough };
}

export function resolveBudgetDirectCostsMonth({
  v10Bud,
  tenantKeyInfo,
  curFyStartYm,
  m,
  mInFy,
  ym,
  rows,
  dcRows,
  unpinnedDcItems,
  unpinnedRevSum,
  itemsByRowNum,
  assumedDcByFy,
  resolveAssumedPctFn,
  resolveLineCellFn,
  budgetSemanticCtx,
  windowOffsetMonths,
  isIncome,
  isContrDC,
  round2Fn,
}) {
  const assumedDcPct = resolveAssumedPctFn(assumedDcByFy[curFyStartYm], mInFy);
  const fyAssumedCfg = assumedDcByFy?.[curFyStartYm];
  const hasRollupSplit = Boolean(
    v10Bud &&
      fyAssumedCfg &&
      fyAssumedCfg.enabled &&
      (fyAssumedCfg.contractorPctOfRevenue !== undefined || fyAssumedCfg.passthroughPctOfRevenue !== undefined)
  );
  const rawContrByFy = tenantKeyInfo?.key_info_extra?.assumedDirectContractorCostsByFy;
  const rawPtByFy = tenantKeyInfo?.key_info_extra?.assumedDirectPassthroughCostsByFy;
  const budAssumedContrPct = hasRollupSplit
    ? (Number(fyAssumedCfg.contractorPctOfRevenue) || 0) / 100
    : v10Bud && rawContrByFy?.[curFyStartYm] !== undefined
      ? Number(rawContrByFy[curFyStartYm]) || 0
      : null;
  const budAssumedPtPct = hasRollupSplit
    ? (Number(fyAssumedCfg.passthroughPctOfRevenue) || 0) / 100
    : v10Bud && rawPtByFy?.[curFyStartYm] !== undefined
      ? Number(rawPtByFy[curFyStartYm]) || 0
      : null;
  let r18 = 0;
  let r18Contr = 0;
  let r18Pt = 0;
  let unpinnedDcSum = 0;
  const dcCfgBud = v10Bud ? resolveDirectCostsSettings(tenantKeyInfo) : null;
  const v10BudNoNo = Boolean(dcCfgBud && !dcCfgBud.useDirectContractorCosts && !dcCfgBud.useDirectPassthroughCosts);
  const splitFallbackDc_ = (total) => {
    if (v10BudNoNo) return { contr: 0, pt: 0 };
    if (v10Bud && dcCfgBud) {
      if (dcCfgBud.useDirectContractorCosts && !dcCfgBud.useDirectPassthroughCosts) return { contr: total, pt: 0 };
      if (!dcCfgBud.useDirectContractorCosts && dcCfgBud.useDirectPassthroughCosts) return { contr: 0, pt: total };
      return isIncome ? { contr: 0, pt: total } : { contr: total, pt: 0 };
    }
    const contr = isIncome ? 0 : isContrDC ? total : 0;
    return { contr, pt: total - contr };
  };
  if (v10Bud && (budAssumedContrPct !== null || budAssumedPtPct !== null)) {
    const cPct = budAssumedContrPct ?? 0;
    const pPct = budAssumedPtPct ?? 0;
    const totSplit = cPct + pPct;
    const totPct = hasRollupSplit && assumedDcPct !== null ? assumedDcPct : totSplit;
    rows.R13[m] = round2Fn(Math.max(0, rows.R5[m]) * totPct);
    rows.R14[m] = round2Fn(Math.max(0, rows.R6[m]) * totPct);
    rows.R15[m] = round2Fn(Math.max(0, rows.R7[m]) * totPct);
    rows.R16[m] = round2Fn(Math.max(0, rows.R8[m]) * totPct);
    rows.R17[m] = round2Fn(Math.max(0, rows.R9[m]) * totPct);
    unpinnedDcSum = round2Fn(Math.max(0, unpinnedRevSum) * totPct);
    r18 = rows.R13[m] + rows.R14[m] + rows.R15[m] + rows.R16[m] + rows.R17[m] + unpinnedDcSum;
    r18Contr = round2Fn(r18 * (totSplit > 0 ? cPct / totSplit : 0));
    r18Pt = r18 - r18Contr;
  } else if (assumedDcPct !== null) {
    rows.R13[m] = round2Fn(Math.max(0, rows.R5[m]) * assumedDcPct);
    rows.R14[m] = round2Fn(Math.max(0, rows.R6[m]) * assumedDcPct);
    rows.R15[m] = round2Fn(Math.max(0, rows.R7[m]) * assumedDcPct);
    rows.R16[m] = round2Fn(Math.max(0, rows.R8[m]) * assumedDcPct);
    rows.R17[m] = round2Fn(Math.max(0, rows.R9[m]) * assumedDcPct);
    unpinnedDcSum = round2Fn(Math.max(0, unpinnedRevSum) * assumedDcPct);
    r18 = rows.R13[m] + rows.R14[m] + rows.R15[m] + rows.R16[m] + rows.R17[m] + unpinnedDcSum;
    const sp = splitFallbackDc_(r18);
    r18Contr = sp.contr;
    r18Pt = sp.pt;
  } else {
    for (const rn of dcRows) {
      const it = itemsByRowNum.get(rn);
      const val = it ? resolveLineCellFn(it, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }).value : 0;
      rows[`R${rn}`][m] = val;
      r18 += val;
    }
    for (const it of unpinnedDcItems) {
      unpinnedDcSum += resolveLineCellFn(it, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }).value;
    }
    r18 += unpinnedDcSum;
    const sp = splitFallbackDc_(r18);
    r18Contr = sp.contr;
    r18Pt = sp.pt;
  }
  rows.R18[m] = r18;
  if (rows.R18_contractor) rows.R18_contractor[m] = r18Contr;
  if (rows.R18_passthrough) rows.R18_passthrough[m] = r18Pt;
  return { r18, r18Contr, r18Pt, unpinnedDcSum };
}

export function resolveWave10UnifiedRetainerChildDc_({
  v10Job,
  cEw,
  cExps,
  lc,
  periodRec,
  bgKey,
  bgAgg,
  tier,
  job,
  uChildSplit,
  defaultCategory = "contractor",
}) {
  if (!v10Job) return { contractor: cEw, passthrough: 0 };
  if (lc.periodStatus === "paused") return { contractor: 0, passthrough: 0 };
  const splitScheduled_ = (amt) => {
    const tC = Number(tier?.monthlyContractorCosts) || 0;
    const tP = Number(tier?.monthlyPassthroughCosts) || 0;
    if (tC + tP > 0) return splitScheduledDirectCostProRata(amt, tC, tP);
    const jC = Number(job?.jc_contractor_costs) || 0;
    const jP = Number(job?.jc_external_costs) || 0;
    if (jC + jP > 0) return splitScheduledDirectCostProRata(amt, jC, jP);
    return defaultCategory === "passthrough"
      ? splitScheduledDirectCostProRata(amt, 0, 1)
      : splitScheduledDirectCostProRata(amt, 1, 0);
  };
  if (bgKey && bgAgg.has(bgKey)) {
    const g = bgAgg.get(bgKey);
    if (lc.periodStatus === "closed_pin" || lc.isManualOverride || periodRec?.metadata?.directCostOverridden) {
      return splitScheduled_(cEw);
    }
    if (g.groupHasExpenses && g.activeMembers.length > 0) {
      return {
        contractor: g.groupExpContrSum / g.activeMembers.length,
        passthrough: g.groupExpPtSum / g.activeMembers.length,
      };
    }
    return splitScheduled_(cEw);
  }
  if ((cExps || []).length > 0 && lc.periodStatus !== "closed_pin" && uChildSplit) {
    return { contractor: uChildSplit.contractor, passthrough: uChildSplit.passthrough };
  }
  return splitScheduled_(cEw);
}

export function applyDualDirectCostRollupsToMonth({
  confirmedVectors, pipelineVectors, confAll, pipeAll, plBreakdowns = null, plCodesSet = null, mStart, mEnd, mTag,
  unevenSplitEnabled, spreadMethodKey, daysInM, isChildPeriodActiveFn, fracFn, tierFbFn,
}) {
  const activeChildKeys = new Set(
    confirmedVectors
      .filter((r) => r.isChildRow && isChildPeriodActiveFn(r) && r.erSerial !== null && r.eqSerial !== null && r.erSerial >= mStart && r.eqSerial <= mEnd)
      .map((r) => r.customerJobKey)
  );
  const dualConf = computeDualConfirmedCostSplit_(confirmedVectors, mStart, mEnd, mTag, unevenSplitEnabled, spreadMethodKey, daysInM, activeChildKeys, fracFn, tierFbFn);
  const dualPipe = computeDualPipelineCostSplit_(pipelineVectors, mStart, mEnd, mTag, unevenSplitEnabled, spreadMethodKey, daysInM, fracFn);
  confAll.totalIncome = confAll.totalRevenue - dualConf.passthrough;
  pipeAll.totalIncome = pipeAll.totalRevenue - dualPipe.passthrough;
  confAll.retainerIncome = confAll.retainerRevenue - dualConf.retainerPassthrough;
  confAll.projectIncome = confAll.projectRevenue - dualConf.projectPassthrough;
  pipeAll.retainerIncome = pipeAll.retainerRevenue - dualPipe.retainerPassthrough;
  pipeAll.projectIncome = pipeAll.projectRevenue - dualPipe.projectPassthrough;

  if (plBreakdowns && plCodesSet) {
    for (const pl of plCodesSet) {
      const cEntry = plBreakdowns.confirmed?.[pl];
      if (cEntry) {
        const plConf = computeDualConfirmedCostSplit_(confirmedVectors, mStart, mEnd, mTag, unevenSplitEnabled, spreadMethodKey, daysInM, activeChildKeys, fracFn, tierFbFn, pl);
        cEntry.retainerIncome = cEntry.retainerRevenue - plConf.retainerPassthrough;
        cEntry.projectIncome = cEntry.projectRevenue - plConf.projectPassthrough;
        cEntry.totalIncome = cEntry.totalRevenue - plConf.passthrough;
        cEntry.totalDirectCosts = plConf.contractor + plConf.passthrough;
      }
      const pEntry = plBreakdowns.pipeline?.[pl];
      if (pEntry) {
        const plPipe = computeDualPipelineCostSplit_(pipelineVectors, mStart, mEnd, mTag, unevenSplitEnabled, spreadMethodKey, daysInM, fracFn, pl);
        pEntry.retainerIncome = pEntry.retainerRevenue - plPipe.retainerPassthrough;
        pEntry.projectIncome = pEntry.projectRevenue - plPipe.projectPassthrough;
        pEntry.totalIncome = pEntry.totalRevenue - plPipe.passthrough;
        pEntry.totalDirectCosts = plPipe.contractor + plPipe.passthrough;
      }
    }
  }
  return { dualConf, dualPipe };
}
