// Extracted verbatim from components/BudgetView.jsx (computedModel useMemo body).

import { isWave9FormulaV2Active } from "../../services/calcEngine/wave9FormulaVersion";
import { DEFAULT_SALARY_PARITY_MIN_FY_START_YM, buildMonthMetaFromSerial, buildMonthMetaFromYm, computeBudgetCommissionMonth, computeEmployerMonthlyCost, computeEmployerPayrollComponents, computeSalaryRowMonthValue, decomposeEmployerCostOverride, extractPayrollTaxTable, filterSalaryIncreaseRulesForFy, getBudgetFyMetaCols, isBudgetSalaryParityFy, isSystemBudgetCommissionExpenseItem, normalizeAssumedDirectCostsByFy, normalizeBudgetCommissionsByFy, normalizeBudgetLocksByFy, normalizeBudgetPlannedBonuses, parseBudgetDateToSerial, resolveAssumedDirectCostPctForMonth, resolveBudgetSalaryFields, resolvePayrollTaxTableForMonth, resolvePlannedBonusesForEmployeeMonth, solveMakingUpCosMonth } from "../../utils/budgetCalcHelper";
import { ISO_YM_RE } from "../../utils/clientTargetsHelper";
import { computeFyBelowOperatingProfit, normalizeBudgetNonOperatingByFy, redactBelowOperatingProfitForRestrictedUser } from "../../utils/corpTaxCalcHelper";
import { parseNum, parsePct, parseSheetDate } from "./BudgetEditableCells";
import { stepEmploymentAllowanceMonth } from "../../utils/payrollCalcCore";
import { computeDirectorCumulativeNicForMonth, normalizeEmployeeTerms, normalizeNiMethod, resolveEmployeeMonthlyTermComputation } from "../../utils/employeeTermsEngine";

export function computeBudgetViewModel({
  activeFyStartYm,
  activeMetaCols,
  allSalaryIncreaseRules,
  budgetData,
  canViewSalaries,
  desCosPct,
  directCostsMode,
  fyCols,
  fyConfigs,
  isRevMode,
  matrix,
  payrollTaxTable,
  perFyListsEnabled,
  row0,
  selectedFyIdx,
}) {
    if (!matrix || matrix.length === 0) return null;

    const getMonthVals = (rowIdx) => {
      const r = matrix[rowIdx] || [];
      return fyCols.map((cIdx) => parseNum(r[cIdx]?.v));
    };

    const resolveFyStartYmForIdx = (fIdx, fCfg, fCols) => {
      const fromApi = budgetData?.fyStartYms?.[fIdx];
      if (fromApi && ISO_YM_RE.test(fromApi)) return fromApi;
      const parsedIso = fCfg?.months?.[0]?.parsed?.isoMonth;
      if (parsedIso && ISO_YM_RE.test(parsedIso)) return parsedIso;
      const rawHdr = String(row0[fCols?.[0]]?.v || "").trim();
      const parsedHdr = parseSheetDate(rawHdr);
      if (parsedHdr && !Number.isNaN(parsedHdr.getTime())) {
        const ym = `${parsedHdr.getFullYear()}-${String(parsedHdr.getMonth() + 1).padStart(2, "0")}`;
        if (ISO_YM_RE.test(ym)) return ym;
      }
      const fromTargets = budgetData?.clientTargets?.fyStartYms?.[fIdx];
      return fromTargets && ISO_YM_RE.test(fromTargets) ? fromTargets : "";
    };

    const resolveItemMetaForFyIdx = (fIdx, fStartYm) => {
      if (perFyListsEnabled) {
        const byFy = budgetData?.budgetItemMetaByFyAndRow;
        if (fStartYm && byFy?.[fStartYm]) return byFy[fStartYm];
        if (byFy?.[fIdx]) return byFy[fIdx];
      }
      return budgetData?.budgetItemMetaByRow || {};
    };

    const useGpMethod = budgetData?.useGpMethod !== false;
    const useGpNo = !useGpMethod;
    const normAssumedDcByFy = normalizeAssumedDirectCostsByFy(budgetData?.assumedDirectCostsByFy);
    const normCommByFy = normalizeBudgetCommissionsByFy(budgetData?.commissionsAssumptionsByFy);
    const normPlannedBonuses = normalizeBudgetPlannedBonuses(budgetData?.plannedBonuses);
    const normLocksByFy = normalizeBudgetLocksByFy(budgetData?.budgetLocksByFy);
    const activeFrozen =
      activeFyStartYm && normLocksByFy[activeFyStartYm]?.locked
        ? normLocksByFy[activeFyStartYm]?.frozenConfig || null
        : null;
    const activeAssumedDc = (activeFyStartYm && normAssumedDcByFy[activeFyStartYm]) || null;
    const activeCommCfg = (activeFyStartYm && normCommByFy[activeFyStartYm]) || null;

    // 1. Revenue / Income
    const revConf = getMonthVals(4);
    const revPipe = getMonthVals(5);
    const revNb = getMonthVals(6);
    const grossRevTotal = revConf.map((v, i) => v + revPipe[i] + revNb[i]);
    const isWave10Both = Boolean(
      budgetData?.wave10DirectCostsActive &&
        budgetData?.useDirectContractorCosts &&
        budgetData?.useDirectPassthroughCosts
    );
    const activeContrShareRatio = (() => {
      if (!isWave10Both || !activeAssumedDc?.enabled) return 0;
      const cPct = Number(activeAssumedDc.contractorPctOfRevenue);
      const pPct = Number(activeAssumedDc.passthroughPctOfRevenue);
      const tot = (Number.isFinite(cPct) && cPct > 0 ? cPct : 0) + (Number.isFinite(pPct) && pPct > 0 ? pPct : 0);
      return tot > 0 ? (Number.isFinite(cPct) && cPct > 0 ? cPct : 0) / tot : 0;
    })();
    const dcConf = activeAssumedDc?.enabled
      ? revConf.map((v, i) => {
          const pct = resolveAssumedDirectCostPctForMonth(activeAssumedDc, i) || 0;
          return Math.round(Math.max(0, v) * pct * 100) / 100;
        })
      : getMonthVals(12);
    const dcPipe = activeAssumedDc?.enabled
      ? revPipe.map((v, i) => {
          const pct = resolveAssumedDirectCostPctForMonth(activeAssumedDc, i) || 0;
          return Math.round(Math.max(0, v) * pct * 100) / 100;
        })
      : getMonthVals(13);
    const dcNb = activeAssumedDc?.enabled
      ? revNb.map((v, i) => {
          const pct = resolveAssumedDirectCostPctForMonth(activeAssumedDc, i) || 0;
          return Math.round(Math.max(0, v) * pct * 100) / 100;
        })
      : getMonthVals(14);
    const rawDirCosts = dcConf.map((v, i) => v + (dcPipe[i] || 0) + (dcNb[i] || 0));
    const contrDirCostsSplit = isWave10Both && activeAssumedDc?.enabled
      ? rawDirCosts.map((v) => Math.round(v * activeContrShareRatio * 100) / 100)
      : new Array(12).fill(0);
    const ptDirCostsSplit = isWave10Both && activeAssumedDc?.enabled
      ? rawDirCosts.map((v, i) => Math.round((v - contrDirCostsSplit[i]) * 100) / 100)
      : rawDirCosts;
    const ptRatio = isWave10Both && activeAssumedDc?.enabled ? (1 - activeContrShareRatio) : 1;
    const conf = isRevMode ? revConf : revConf.map((v, i) => v - Math.round(dcConf[i] * ptRatio * 100) / 100);
    const pipe = isRevMode ? revPipe : revPipe.map((v, i) => v - Math.round(dcPipe[i] * ptRatio * 100) / 100);
    const nb = isRevMode ? revNb : revNb.map((v, i) => v - Math.round(dcNb[i] * ptRatio * 100) / 100);
    const totalRev = conf.map((v, i) => v + pipe[i] + nb[i]);

    // 2. Direct / Pass-through Costs
    const dirCosts =
      isRevMode && directCostsMode === "Pass-through"
        ? (isWave10Both && activeAssumedDc?.enabled ? ptDirCostsSplit : rawDirCosts)
        : new Array(12).fill(0);
    const isContrDC = !isRevMode || directCostsMode !== "Pass-through";

    // 3. Salaries across all FYs (for continuous 36-month Employment Allowance carry-forward)
    const fyCount = Math.max(1, fyConfigs.length || 0);
    const allMonthMetas = [];
    const totalErNicByMonth = [];
    const deliveryGrossByMonth = [];
    const nonDeliveryGrossByMonth = [];
    const applyByMonth = [];

    const normBudgetEmpName = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
    const budgetNameByItemId = new Map();
    const budgetNameByFyRow = new Map();
    for (let fIdxScan = 0; fIdxScan < fyCount; fIdxScan++) {
      const sCfg = fyConfigs[fIdxScan] || {};
      const sCols =
        Array.isArray(sCfg.monthCols) && sCfg.monthCols.length === 12
          ? sCfg.monthCols
          : Array.from({ length: 12 }, (_, mIdx) => 6 + fIdxScan * 15 + mIdx);
      const sStartYm = resolveFyStartYmForIdx(fIdxScan, sCfg, sCols);
      const sMetaCols = getBudgetFyMetaCols(fIdxScan, perFyListsEnabled);
      const sItemMetaByRow = resolveItemMetaForFyIdx(fIdxScan, sStartYm);
      for (let rIdxScan = 57; rIdxScan <= 111; rIdxScan++) {
        const sRow = rIdxScan + 1;
        const sMeta = sItemMetaByRow[sRow] || sItemMetaByRow[String(sRow)] || null;
        const rawName = String(sMeta?.name || matrix[rIdxScan]?.[sMetaCols.nameCol]?.v || "").trim();
        const normN = normBudgetEmpName(rawName);
        if (!normN) continue;
        if (sMeta?.id) budgetNameByItemId.set(String(sMeta.id), normN);
        if (sStartYm) budgetNameByFyRow.set(`${sStartYm}::${sRow}`, normN);
        if (!budgetNameByFyRow.has(`::${sRow}`)) budgetNameByFyRow.set(`::${sRow}`, normN);
      }
    }

    const allBudgetAdjustments = Array.isArray(budgetData?.temporaryAdjustments)
      ? budgetData.temporaryAdjustments.filter((a) => a && (a.scope || "budget") === "budget" && a.enabled !== false)
      : [];
    const budAdjByItemId = new Map();
    const budAdjByFyRow = new Map();
    const budAdjByNormName = new Map();
    for (const adj of allBudgetAdjustments) {
      if (adj.budget_item_id) {
        const key = String(adj.budget_item_id);
        if (!budAdjByItemId.has(key)) budAdjByItemId.set(key, []);
        budAdjByItemId.get(key).push(adj);
      }
      const rNum = Number(adj.sheet_row_num);
      if (Number.isInteger(rNum)) {
        const fyKey = `${String(adj.fy_start_ym || "").trim()}::${rNum}`;
        if (!budAdjByFyRow.has(fyKey)) budAdjByFyRow.set(fyKey, []);
        budAdjByFyRow.get(fyKey).push(adj);
      }
      const adjNorm =
        (adj.employee_name && normBudgetEmpName(adj.employee_name)) ||
        (adj.budget_item_id && budgetNameByItemId.get(String(adj.budget_item_id))) ||
        (Number.isInteger(rNum)
          ? budgetNameByFyRow.get(`${String(adj.fy_start_ym || "").trim()}::${rNum}`) ||
            budgetNameByFyRow.get(`::${rNum}`)
          : "") ||
        "";
      if (adjNorm) {
        if (!budAdjByNormName.has(adjNorm)) budAdjByNormName.set(adjNorm, []);
        budAdjByNormName.get(adjNorm).push(adj);
      }
    }
    const serEligible = Boolean(budgetData?.statutoryRecoveryConfig?.smallEmployersReliefEligible);
    const defaultMatPolicy = budgetData?.statutoryRecoveryConfig?.defaultMaternityPolicy || null;

    const salaryDelGross = new Array(12).fill(0);
    const salaryNonDelGross = new Array(12).fill(0);
    const fyStatRecovSelected = new Array(12).fill(0);
    const salaryByRow = {};
    const breakdownSalaries = [];
    const allMonthRev10 = [];
    const allMonthRev26 = [];
    const allMonthFyStartYm = [];

    for (let fIdx = 0; fIdx < fyCount; fIdx++) {
      const fCfg = fyConfigs[fIdx] || {};
      const fCols =
        Array.isArray(fCfg.monthCols) && fCfg.monthCols.length === 12
          ? fCfg.monthCols
          : Array.from({ length: 12 }, (_, mIdx) => 6 + fIdx * 15 + mIdx);
      const fStartYm = resolveFyStartYmForIdx(fIdx, fCfg, fCols);
      const fFrozen =
        fStartYm && normLocksByFy[fStartYm]?.locked ? normLocksByFy[fStartYm]?.frozenConfig || null : null;
      const fTaxTables = fFrozen?.payrollTaxTables || budgetData?.payrollTaxTables || null;
      const fLegacyTaxTable = fTaxTables ? extractPayrollTaxTable(fTaxTables) : payrollTaxTable;
      const fSerEligible =
        typeof fFrozen?.smallEmployersReliefEligible === "boolean"
          ? fFrozen.smallEmployersReliefEligible
          : serEligible;
      const fDefaultMatPolicy = fFrozen?.defaultMaternityPolicy || defaultMatPolicy;
      const fParity = isBudgetSalaryParityFy(fStartYm, {
        minFyStartYm: budgetData?.salaryParityMinFyStartYm || DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
        parityByFy: budgetData?.salaryParityByFy || null,
      });
      const fMetaCols = getBudgetFyMetaCols(fIdx, perFyListsEnabled);
      const fItemMetaByRow = resolveItemMetaForFyIdx(fIdx, fStartYm);
      const fRules = filterSalaryIncreaseRulesForFy(allSalaryIncreaseRules, fStartYm, perFyListsEnabled);
      const fAssumedDc = (fStartYm && normAssumedDcByFy[fStartYm]) || null;
      const fMonthMetas = fCols.map((cIdx, mIdx) => {
        const hdr = row0[cIdx]?.v ?? fCfg?.months?.[mIdx]?.parsed ?? "";
        const mStart = parseBudgetDateToSerial(hdr);
        let mMeta = mStart ? buildMonthMetaFromSerial(mStart) : null;
        if (!mMeta && fStartYm && ISO_YM_RE.test(fStartYm)) {
          const [sy, sm] = fStartYm.split("-").map(Number);
          const d = new Date(Date.UTC(sy, sm - 1 + mIdx, 1));
          const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
          mMeta = buildMonthMetaFromYm(ym);
        }
        return {
          startSerial: mMeta?.startSerial ?? mStart ?? null,
          endSerial: mMeta?.endSerial ?? null,
          daysInMonth: mMeta?.daysInMonth ?? 30,
          month1: mMeta?.month1 ?? ((mIdx % 12) + 1),
          ym: mMeta?.ym ?? "",
          ukTaxYearCode: mMeta?.ukTaxYearCode ?? "",
        };
      });
      for (let mIdx = 0; mIdx < 12; mIdx++) {
        const fcIdx = fCols[mIdx];
        const fR5 = parseNum(matrix[4]?.[fcIdx]?.v);
        const fR6 = parseNum(matrix[5]?.[fcIdx]?.v);
        const fR7 = parseNum(matrix[6]?.[fcIdx]?.v);
        const fR10 = fR5 + fR6 + fR7;
        let fR26 = fR10;
        if (!isRevMode) {
          let fD13 = parseNum(matrix[12]?.[fcIdx]?.v);
          let fD14 = parseNum(matrix[13]?.[fcIdx]?.v);
          let fD15 = parseNum(matrix[14]?.[fcIdx]?.v);
          if (fAssumedDc?.enabled) {
            const p = resolveAssumedDirectCostPctForMonth(fAssumedDc, mIdx) || 0;
            const fPtRatio = (() => {
              if (!isWave10Both) return 1;
              const fc = Number(fAssumedDc.contractorPctOfRevenue);
              const fp = Number(fAssumedDc.passthroughPctOfRevenue);
              const fTot = (Number.isFinite(fc) && fc > 0 ? fc : 0) + (Number.isFinite(fp) && fp > 0 ? fp : 0);
              return fTot > 0 ? (Number.isFinite(fp) && fp > 0 ? fp : 0) / fTot : 1;
            })();
            fD13 = Math.round(Math.max(0, fR5) * p * fPtRatio * 100) / 100;
            fD14 = Math.round(Math.max(0, fR6) * p * fPtRatio * 100) / 100;
            fD15 = Math.round(Math.max(0, fR7) * p * fPtRatio * 100) / 100;
          }
          fR26 = (fR5 - fD13) + (fR6 - fD14) + (fR7 - fD15);
        }
        allMonthRev10.push(fR10);
        allMonthRev26.push(fR26);
        allMonthFyStartYm.push(fStartYm);
      }

      const fyErNic = new Array(12).fill(0);
      const fyDelGross = new Array(12).fill(0);
      const fyNonDelGross = new Array(12).fill(0);
      const budDirNicStateByKey = new Map();

      for (let rIdx = 57; rIdx <= 111; rIdx++) {
        const sheetRow = rIdx + 1;
        const row = matrix[rIdx];
        if (!row) continue;
        const meta = fItemMetaByRow[sheetRow] || fItemMetaByRow[String(sheetRow)] || null;
        const rawEquiv = parseNum(row[fMetaCols.equivCol]?.v);
        const salFields = resolveBudgetSalaryFields({
          equivSalary: rawEquiv,
          fteSalary: meta?.fteSalary,
          fte: meta?.fte,
          pensionOptIn: meta?.pensionOptIn,
        });
        const startStr = row[fMetaCols.startCol]?.v;
        const endStr = row[fMetaCols.endCol]?.v;
        let delPct = parsePct(row[fMetaCols.delCol]?.v);
        const rawEmpTerms = Array.isArray(meta?.employeeTerms) ? meta.employeeTerms : [];
        const rawEmpNi = meta?.niCalculationMethod || "standard";
        const empTermKey = String(meta?.id || sheetRow || "");
        let empTermInfo = null;
        if (rawEmpTerms.length > 0 || (rawEmpNi && rawEmpNi !== "standard")) {
          const empLike = {
            id: meta?.id || null,
            fte_salary: salFields.fteSalary,
            fte: salFields.fte,
            delivery_pct: delPct * 100,
            start_date: startStr,
            end_date: endStr,
            role_title: meta?.name || row[fMetaCols.nameCol]?.v || "",
            pension_pct: salFields.hasPension ? "Yes" : "No",
            student_loan_plan: "No",
            ni_calculation_method: normalizeNiMethod(rawEmpNi),
            director_appointed_date: meta?.directorAppointedDate || "",
          };
          empTermInfo = { empLike, terms: normalizeEmployeeTerms(empLike, rawEmpTerms) };
        }
        const staticSet = new Set(Array.isArray(meta?.staticMonthCols) ? meta.staticMonthCols : []);
        const directAdj = [
          ...((meta?.id && budAdjByItemId.get(String(meta.id))) || []),
          ...(budAdjByFyRow.get(`${fStartYm}::${sheetRow}`) || []),
          ...(budAdjByFyRow.get(`::${sheetRow}`) || []),
        ];
        const seenAdjIds = new Set();
        const seenDirectSigs = new Set();
        const itemAdjustments = [];
        for (const da of directAdj) {
          const idKey = da?.id ? String(da.id) : null;
          if (idKey && seenAdjIds.has(idKey)) continue;
          if (idKey) seenAdjIds.add(idKey);
          seenDirectSigs.add(
            `${String(da?.adjustment_type || "")}::${String(da?.start_date || "")}::${String(da?.end_date || "")}`
          );
          itemAdjustments.push(da);
        }
        const rowEmpNorm = normBudgetEmpName(meta?.name || row[fMetaCols.nameCol]?.v || "");
        if (rowEmpNorm && budAdjByNormName.has(rowEmpNorm)) {
          for (const ca of budAdjByNormName.get(rowEmpNorm)) {
            const idKey = ca?.id ? String(ca.id) : null;
            if (idKey && seenAdjIds.has(idKey)) continue;
            const adjFy = String(ca?.fy_start_ym || "").trim();
            if (adjFy && fStartYm && adjFy === fStartYm) continue;
            const sig = `${String(ca?.adjustment_type || "")}::${String(ca?.start_date || "")}::${String(ca?.end_date || "")}`;
            if (seenDirectSigs.has(sig)) continue;
            if (idKey) seenAdjIds.add(idKey);
            itemAdjustments.push(ca);
          }
        }

        let costPm = 0;
        if (fParity) {
          const m0TaxTbl = resolvePayrollTaxTableForMonth(
            fTaxTables || fLegacyTaxTable,
            fMonthMetas[0]?.ukTaxYearCode
          );
          const baseMonthly = (salFields.fteSalary * salFields.fte) / 12;
          costPm =
            baseMonthly !== 0
              ? computeEmployerPayrollComponents(baseMonthly, { hasPension: salFields.hasPension }, m0TaxTbl).totalCost
              : parseNum(row[fMetaCols.costCol]?.v);
        } else {
          costPm =
            salFields.equivSalary !== 0
              ? computeEmployerMonthlyCost(salFields.equivSalary, fLegacyTaxTable)
              : parseNum(row[fMetaCols.costCol]?.v);
        }

        let rowTotal = 0;
        const rowMonths = fCols.map((cIdx, mIdx) => {
          const isStaticOverride = staticSet.has(cIdx);
          const mMeta = fMonthMetas[mIdx];
          const mTaxTbl = resolvePayrollTaxTableForMonth(
            fTaxTables || fLegacyTaxTable,
            mMeta?.ukTaxYearCode
          );
          const { bonusGross: empBonusGross, matchedBonuses: empMatchedBonuses } =
            resolvePlannedBonusesForEmployeeMonth({
              bonuses: normPlannedBonuses,
              fyStartYm: fStartYm,
              monthYm: mMeta?.ym || "",
              budgetItemId: meta?.id || null,
              sheetRow,
              employeeName: row[fMetaCols.nameCol]?.v || meta?.name || "",
            });
          const calc = computeSalaryRowMonthValue({
            baseEquivSalary: salFields.equivSalary,
            fteSalary: salFields.fteSalary,
            fte: salFields.fte,
            hasPension: salFields.hasPension,
            startDate: startStr,
            endDate: endStr,
            monthStartSerial: mMeta?.startSerial,
            monthEndSerial: mMeta?.endSerial,
            daysInMonth: mMeta?.daysInMonth,
            ukTaxYearCode: mMeta?.ukTaxYearCode,
            monthYm: mMeta?.ym || "",
            taxTable: fParity ? mTaxTbl : fLegacyTaxTable,
            payrollTaxTables: fTaxTables,
            isParityMode: fParity,
            employeeId: meta?.id || null,
            sheetRow,
            rules: fRules,
            adjustments: itemAdjustments,
            smallEmployersReliefEligible: fSerEligible,
            defaultMaternityPolicy: fDefaultMatPolicy,
            plannedBonusGross: empBonusGross,
            matchedBonuses: empMatchedBonuses,
            staticOverrideValue: isStaticOverride ? parseNum(row[cIdx]?.v) : null,
            isStaticOverride,
          });
          let monthDelPct = delPct;
          const effCalc = (() => {
            if (!isStaticOverride && empTermInfo) {
              const empStartSer = parseBudgetDateToSerial(startStr);
              const empEndSer = parseBudgetDateToSerial(endStr);
              const activeTermComp = resolveEmployeeMonthlyTermComputation({
                emp: empTermInfo.empLike,
                normalizedTerms: empTermInfo.terms,
                empStartSerial: empStartSer,
                empEndSerial: empEndSer,
                monthMeta: mMeta,
                salaryIncreaseRules: fRules,
                sheetRowNum: sheetRow,
              });
              if (!activeTermComp.isStandardSingleTerm && activeTermComp.active) {
                monthDelPct = activeTermComp.deliveryPct;
                const baseGross = calc.hasTemporaryAdjustment ? (Number(calc.gross) || 0) - empBonusGross : activeTermComp.totalGross;
                const combinedGross = baseGross + empBonusGross;
                const baseErPenBase = activeTermComp.erPensionBaseSalary;
                const combinedErPenBase =
                  baseErPenBase !== null && baseErPenBase !== undefined
                    ? Number(baseErPenBase) + empBonusGross
                    : null;
                const comp = computeEmployerPayrollComponents(
                  combinedGross,
                  { hasPension: activeTermComp.hasPension, erPensionBaseSalary: combinedErPenBase },
                  mTaxTbl
                );
                let erNicFinal = comp.erNic;
                if (activeTermComp.niCalculationMethod !== "standard") {
                  const nicRes = computeDirectorCumulativeNicForMonth({
                    niCalculationMethod: activeTermComp.niCalculationMethod,
                    directorAppointedDate: activeTermComp.directorAppointedDate,
                    monthGross: combinedGross,
                    monthMeta: {
                      ym: mMeta?.ym || "",
                      month1: mMeta?.month1,
                      ukTaxYearCode: mMeta?.ukTaxYearCode,
                      startSerial: mMeta?.startSerial,
                      endSerial: mMeta?.endSerial,
                    },
                    taxTable: mTaxTbl,
                    empEndSerial: empEndSer,
                    state: budDirNicStateByKey.get(empTermKey) || null,
                  });
                  erNicFinal = nicRes.er_nic;
                  budDirNicStateByKey.set(empTermKey, nicRes.nextState);
                }
                const statRecov = Number(calc.statutoryRecovery) || 0;
                return {
                  ...calc,
                  value: combinedGross + erNicFinal + comp.erPension - statRecov,
                  erNic: erNicFinal,
                  erPension: comp.erPension,
                  gross: combinedGross,
                };
              }
            }
            return calc;
          })();
          rowTotal += effCalc.value;
          fyDelGross[mIdx] += effCalc.value * monthDelPct;
          fyNonDelGross[mIdx] += effCalc.value * (1 - monthDelPct);
          if (fIdx === selectedFyIdx && Number(effCalc.statutoryRecovery) > 0) {
            fyStatRecovSelected[mIdx] += Number(effCalc.statutoryRecovery) || 0;
          }
          if ((fParity || effCalc.hasTemporaryAdjustment) && !isStaticOverride && Number.isFinite(effCalc.erNic)) {
            fyErNic[mIdx] += effCalc.erNic;
          } else if (Math.abs(effCalc.value) > 0.0001) {
            fyErNic[mIdx] += decomposeEmployerCostOverride(
              effCalc.value,
              { hasPension: salFields.hasPension },
              mTaxTbl
            ).erNic;
          }
          return effCalc;
        });

        if (fIdx === selectedFyIdx) {
          const monthValues = rowMonths.map((c) => Math.round((Number(c.value) || 0) * 100) / 100);
          if (monthValues.some((v) => Math.abs(v) >= 0.005)) {
            breakdownSalaries.push({
              name: String(row[fMetaCols.nameCol]?.v || "").trim() || "Unnamed employee",
              delPct,
              months: monthValues,
            });
          }
          salaryByRow[sheetRow] = {
            costPm,
            months: rowMonths,
            total: rowTotal,
          };
        }
      }

      if (fIdx === selectedFyIdx) {
        for (let mIdx = 0; mIdx < 12; mIdx++) {
          salaryDelGross[mIdx] = fyDelGross[mIdx];
          salaryNonDelGross[mIdx] = fyNonDelGross[mIdx];
        }
      }

      for (let mIdx = 0; mIdx < 12; mIdx++) {
        allMonthMetas.push(fMonthMetas[mIdx]);
        totalErNicByMonth.push(fyErNic[mIdx]);
        deliveryGrossByMonth.push(fyDelGross[mIdx]);
        nonDeliveryGrossByMonth.push(fyNonDelGross[mIdx]);
        applyByMonth.push(fParity);
      }
    }

    const eaConfig = budgetData?.employmentAllowanceConfig || null;
    const eaEligible = Boolean(eaConfig?.eligible ?? eaConfig?.eaEligible);
    const eaAmount = Number(eaConfig?.amount ?? eaConfig?.eaAmount) || 0;
    const eaOpeningBalance = eaConfig?.openingBalance ?? eaConfig?.eaOpeningBalance ?? null;
    const eaSchedule = [];
    const commSchedule = [];
    let prevEaRemaining = 0;
    for (let mGlobal = 0; mGlobal < allMonthMetas.length; mGlobal++) {
      const mInfo = allMonthMetas[mGlobal] || {};
      const mFyYm = allMonthFyStartYm[mGlobal] || "";
      const mFrozen = mFyYm && normLocksByFy[mFyYm]?.locked ? normLocksByFy[mFyYm]?.frozenConfig || null : null;
      const mEaEligible = typeof mFrozen?.eaEligible === "boolean" ? mFrozen.eaEligible : eaEligible;
      const mEaAmount = Number.isFinite(Number(mFrozen?.eaAmount)) ? Number(mFrozen.eaAmount) : eaAmount;
      const mEaOpening =
        mFrozen && Object.prototype.hasOwnProperty.call(mFrozen, "eaOpeningBalance")
          ? mFrozen.eaOpeningBalance
          : eaOpeningBalance;
      const eaStep = stepEmploymentAllowanceMonth({
        mIndex: mGlobal,
        month1: mInfo.month1,
        ukTaxYearCode: mInfo.ukTaxYearCode,
        totalErNic: totalErNicByMonth[mGlobal] || 0,
        deliveryGross: deliveryGrossByMonth[mGlobal] || 0,
        nonDeliveryGross: nonDeliveryGrossByMonth[mGlobal] || 0,
        prevEaRemaining,
        eaEligible: mEaEligible,
        eaAmount: mEaAmount,
        eaOpeningBalance: mEaOpening,
        applyToTotals: Boolean(applyByMonth[mGlobal]),
      });
      const commTaxTbl = resolvePayrollTaxTableForMonth(
        mFrozen?.payrollTaxTables || budgetData?.payrollTaxTables || payrollTaxTable,
        mInfo.ukTaxYearCode
      );
      const commStep = computeBudgetCommissionMonth({
        fyConfig: (mFyYm && normCommByFy[mFyYm]) || null,
        mIdxInFy: mGlobal % 12,
        r10Revenue: allMonthRev10[mGlobal] || 0,
        r26Income: allMonthRev26[mGlobal] || 0,
        isIncomeMode: !isRevMode,
        taxTable: commTaxTbl,
        eaAvailableAfterStaff: eaStep.eaRemaining,
        eaEligible: mEaEligible,
        applyEa: Boolean(applyByMonth[mGlobal]),
      });
      prevEaRemaining = commStep.eaRemainingAfterComm;
      eaSchedule.push({ monthIndex: mGlobal, ym: mInfo.ym || "", ...eaStep });
      commSchedule.push(commStep);
    }
    const activeEaOffset = selectedFyIdx * 12;
    const activeEaSteps = eaSchedule.slice(activeEaOffset, activeEaOffset + 12);
    const activeCommSteps = commSchedule.slice(activeEaOffset, activeEaOffset + 12);
    const salaryDel = salaryDelGross.map((v, mIdx) => activeEaSteps[mIdx]?.netDelivery ?? v);
    const salaryNonDel = salaryNonDelGross.map((v, mIdx) => activeEaSteps[mIdx]?.netNonDelivery ?? v);
    const eaDelArr = activeEaSteps.map((s) => Number(s?.eaDel) || 0);
    const eaNonDelArr = activeEaSteps.map((s) => Number(s?.eaNonDel) || 0);
    const eaClaimedArr = activeEaSteps.map((s) => Number(s?.eaClaimed) || 0);

    // Dividends (Row 119 -> matrix[118])
    const divRow = matrix[118] || [];
    const divDelPct = Number.isFinite(Number(activeFrozen?.dividendDeliveryPct))
      ? Math.max(0, Math.min(1, Number(activeFrozen.dividendDeliveryPct)))
      : parsePct(divRow[4]?.v);
    const divVals = getMonthVals(118);
    const divDel = divVals.map((v) => v * divDelPct);
    const divNonDel = divVals.map((v) => v * (1 - divDelPct));

    // 4. Contractors (Rows 126 to 141 + Row 143)
    const contractorSum = new Array(12).fill(0);
    const contractorDel = new Array(12).fill(0);
    const contractorNonDel = new Array(12).fill(0);
    const breakdownContractors = [];
    for (let rIdx = 125; rIdx <= 140; rIdx++) {
      const row = matrix[rIdx];
      if (!row) continue;
      const delPct = parsePct(row[activeMetaCols.delCol]?.v);
      const vals = getMonthVals(rIdx);
      if (vals.some((v) => Math.abs(v) >= 0.005)) {
        breakdownContractors.push({
          name: String(row[activeMetaCols.nameCol]?.v || "").trim() || "Unnamed contractor",
          delPct,
          months: vals.map((v) => Math.round((Number(v) || 0) * 100) / 100),
        });
      }
      vals.forEach((v, mIdx) => {
        contractorSum[mIdx] += v;
        contractorDel[mIdx] += v * delPct;
        contractorNonDel[mIdx] += v * (1 - delPct);
      });
    }
    const r143Row = matrix[142];
    const r143DelPct = r143Row ? parsePct(r143Row[4]?.v || "100%") : 1;
    const r143Vals = r143Row ? getMonthVals(142) : new Array(12).fill(0);
    if (r143Vals.some((v) => Math.abs(v) >= 0.005)) {
      breakdownContractors.push({
        name: String(r143Row?.[0]?.v || "").trim() || "Unnamed contractor",
        delPct: r143DelPct,
        months: r143Vals.map((v) => Math.round((Number(v) || 0) * 100) / 100),
      });
    }
    const del142 = Number.isFinite(Number(activeFrozen?.makingUpCosDeliveryPct))
      ? Math.max(0, Math.min(1, Number(activeFrozen.makingUpCosDeliveryPct)))
      : (matrix[141]?.[4]?.v ? parsePct(matrix[141][4].v) : 1);

    // 5. Other Expenses (Rows 149 to 251 -> matrix[148] to matrix[250]) + Budget Commissions Option A
    const expDel = new Array(12).fill(0);
    const expNonDel = new Array(12).fill(0);
    const breakdownExpenses = [];
    for (let rIdx = 148; rIdx <= 250; rIdx++) {
      const row = matrix[rIdx];
      if (!row) continue;
      const expName = String(row[activeMetaCols.nameCol]?.v || "").trim();
      if (isSystemBudgetCommissionExpenseItem({ name: expName })) continue;
      const delPct = parsePct(row[activeMetaCols.delCol]?.v);
      const vals = getMonthVals(rIdx);
      if (vals.some((v) => Math.abs(v) >= 0.005)) {
        breakdownExpenses.push({
          name: expName || "Unnamed expense",
          delPct,
          months: vals.map((v) => Math.round((Number(v) || 0) * 100) / 100),
        });
      }
      vals.forEach((v, mIdx) => {
        expDel[mIdx] += v * delPct;
        expNonDel[mIdx] += v * (1 - delPct);
      });
    }
    const commDelMonths = activeCommSteps.map((c) => Number(c?.expDel) || 0);
    const commNonDelMonths = activeCommSteps.map((c) => Number(c?.expNonDel) || 0);
    const commTotalMonths = activeCommSteps.map((c) => Number(c?.totalExpense) || 0);
    const commEmpMonths = activeCommSteps.map((c) => Number(c?.empNetCost) || 0);
    const commExtMonths = activeCommSteps.map((c) => Number(c?.extCommission) || 0);
    for (let mIdx = 0; mIdx < 12; mIdx++) {
      expDel[mIdx] += commDelMonths[mIdx];
      expNonDel[mIdx] += commNonDelMonths[mIdx];
    }
    if (commEmpMonths.some((v) => Math.abs(v) >= 0.005)) {
      breakdownExpenses.push({
        name: "Assumed commissions (employees)",
        delPct: 1,
        months: commEmpMonths.map((v) => Math.round(v * 100) / 100),
        del: commEmpMonths.map((v, idx) => {
          const tot = commDelMonths[idx] + commNonDelMonths[idx];
          const df = tot > 0 ? commDelMonths[idx] / tot : 1;
          return Math.round(v * df * 100) / 100;
        }),
        nonDel: commEmpMonths.map((v, idx) => {
          const tot = commDelMonths[idx] + commNonDelMonths[idx];
          const df = tot > 0 ? commDelMonths[idx] / tot : 1;
          const dAmt = Math.round(v * df * 100) / 100;
          return Math.round((v - dAmt) * 100) / 100;
        }),
      });
    }
    if (commExtMonths.some((v) => Math.abs(v) >= 0.005)) {
      breakdownExpenses.push({
        name: "Assumed commissions (external)",
        delPct: 1,
        months: commExtMonths.map((v) => Math.round(v * 100) / 100),
        del: commExtMonths.map((_, idx) => {
          const empTot = commEmpMonths[idx] || 0;
          const tot = commDelMonths[idx] + commNonDelMonths[idx];
          const df = tot > 0 ? commDelMonths[idx] / tot : 1;
          const empDel = Math.round(empTot * df * 100) / 100;
          return Math.round((commDelMonths[idx] - empDel) * 100) / 100;
        }),
        nonDel: commExtMonths.map((_, idx) => {
          const empTot = commEmpMonths[idx] || 0;
          const tot = commDelMonths[idx] + commNonDelMonths[idx];
          const df = tot > 0 ? commDelMonths[idx] / tot : 1;
          const empNonDel = Math.round((empTot - Math.round(empTot * df * 100) / 100) * 100) / 100;
          return Math.round((commNonDelMonths[idx] - empNonDel) * 100) / 100;
        }),
      });
    }

    // 6. Making up CoS (Row 142 -> matrix[141]) & Summary Rollups (matching outgoingsCalc.js verbatim)
    const profitSharePct = Number.isFinite(Number(activeFrozen?.profitSharePct))
      ? Number(activeFrozen.profitSharePct)
      : (Number(budgetData?.profitSharePct) || 0);
    const profitShareNone =
      typeof activeFrozen?.profitShareNone === "boolean"
        ? activeFrozen.profitShareNone
        : (budgetData?.profitShareNone !== false);
    const activeMakingUpCosPct = Number.isFinite(Number(activeFrozen?.makingUpCosPct))
      ? Number(activeFrozen.makingUpCosPct)
      : desCosPct;
    const makingUpCosVals = new Array(12).fill(0);
    const staffDel = new Array(12).fill(0);
    const staffNonDel = new Array(12).fill(0);
    const expDelEffective = new Array(12).fill(0);
    const expNonDelEffective = new Array(12).fill(0);
    const profitShareDel = new Array(12).fill(0);
    const profitShareNonDel = new Array(12).fill(0);
    const profitShareTotalArr = new Array(12).fill(0);

    for (let m = 0; m < 12; m++) {
      const r252 = useGpNo ? expDel[m] + expNonDel[m] : expDel[m];
      const r253 = useGpNo ? 0 : expNonDel[m];
      const r30 = useGpNo ? 0 : (!isRevMode || isContrDC ? r252 : rawDirCosts[m]);
      const r31 = useGpNo ? 0 : (!isRevMode || isContrDC ? 0 : r252);
      const r41 = useGpNo
        ? (!isRevMode || isContrDC ? r252 + r253 : r252 + r253 + rawDirCosts[m])
        : r253;

      const solved = solveMakingUpCosMonth({
        totalRev10: grossRevTotal[m],
        totalRev26: totalRev[m],
        r18: rawDirCosts[m] || 0,
        r30,
        r31,
        r41,
        r113: salaryDel[m],
        r114: salaryNonDel[m],
        r119: divVals[m] || 0,
        r121: divDel[m] || 0,
        c126Sum: contractorSum[m],
        c126Del: contractorDel[m],
        c126NonDel: contractorNonDel[m],
        r143Val: r143Vals[m] || 0,
        b142: activeMakingUpCosPct,
        del142,
        del143: r143DelPct,
        isIncome: !isRevMode,
        isContrDC,
        profitSharePct,
        profitShareNone,
      });

      makingUpCosVals[m] = solved.r142;
      profitShareDel[m] = solved.r259;
      profitShareNonDel[m] = solved.r260;
      profitShareTotalArr[m] = solved.r258;

      if (useGpNo) {
        const v91Budget = isWave9FormulaV2Active(budgetData);
        staffDel[m] = 0;
        staffNonDel[m] =
          salaryDel[m] +
          salaryNonDel[m] +
          divDel[m] +
          divNonDel[m] +
          solved.r144 +
          solved.r145 +
          solved.r259 +
          solved.r260 +
          (v91Budget && isRevMode && isContrDC ? (rawDirCosts[m] || 0) : (isWave10Both && activeAssumedDc?.enabled ? (contrDirCostsSplit[m] || 0) : 0));
        expDelEffective[m] = 0;
        expNonDelEffective[m] = r41;
      } else {
        staffDel[m] =
          salaryDel[m] +
          divDel[m] +
          solved.r144 +
          solved.r259 +
          (isRevMode && isContrDC ? rawDirCosts[m] : (isWave10Both && activeAssumedDc?.enabled ? (contrDirCostsSplit[m] || 0) : 0));
        staffNonDel[m] =
          salaryNonDel[m] +
          divNonDel[m] +
          solved.r145 +
          solved.r260;
        expDelEffective[m] = expDel[m];
        expNonDelEffective[m] = expNonDel[m];
      }
    }

    // Total Costs of Sale
    const totalCoS = useGpNo
      ? new Array(12).fill(0)
      : isRevMode
        ? staffDel.map((v, i) => v + dirCosts[i] + expDelEffective[i])
        : staffDel.map((v, i) => v + expDelEffective[i]);

    // Gross Profit & Margin
    const gp = useGpNo ? new Array(12).fill(0) : totalRev.map((v, i) => v - totalCoS[i]);
    const gpMargin = gp.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));

    // Total Overheads / Total Outgoings & Ratio
    const totalOverheads = staffNonDel.map((v, i) => v + expNonDelEffective[i]);
    const overheadsPct = totalOverheads.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));

    // Operating Profit & Margin
    const opProfit = useGpNo ? totalRev.map((v, i) => v - totalOverheads[i]) : gp.map((v, i) => v - totalOverheads[i]);
    const opProfitPct = opProfit.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));

    const staffToIncPct = totalRev.map((v, i) =>
      totalRev[i] ? (staffDel[i] + staffNonDel[i]) / totalRev[i] : 0
    );

    const sumArr = (arr) => arr.reduce((acc, n) => acc + (n || 0), 0);
    const withTotal = (arr) => [...arr, sumArr(arr)];

    const confWithTot = withTotal(conf);
    const pipeWithTot = withTotal(pipe);
    const nbWithTot = withTotal(nb);
    const revConfWithTot = withTotal(revConf);
    const dcConfWithTot = withTotal(dcConf);
    const totalRevWithTot = withTotal(totalRev);

    const staffDelWithTot = withTotal(staffDel);
    const dirCostsWithTot = withTotal(dirCosts);
    const expDelWithTot = withTotal(expDelEffective);
    const totalCoSWithTot = withTotal(totalCoS);

    const totRevVal = totalRevWithTot[12];
    const gpTot = totalRevWithTot[12] - totalCoSWithTot[12];
    const gpWithTot = [...gp, gpTot];
    const gpMarginWithTot = [...gpMargin, totRevVal ? gpTot / totRevVal : 0];

    const staffNonDelWithTot = withTotal(staffNonDel);
    const expNonDelWithTot = withTotal(expNonDelEffective);
    const totalOverheadsWithTot = withTotal(totalOverheads);
    const totOverheadsVal = totalOverheadsWithTot[12];
    const overheadsPctWithTot = [...overheadsPct, totRevVal ? totOverheadsVal / totRevVal : 0];

    const opProfitTot = useGpNo ? totRevVal - totOverheadsVal : gpTot - totOverheadsVal;
    const opProfitWithTot = [...opProfit, opProfitTot];
    const opProfitPctWithTot = [...opProfitPct, totRevVal ? opProfitTot / totRevVal : 0];
    const staffToIncWithTot = [
      ...staffToIncPct,
      totRevVal ? (staffDelWithTot[12] + staffNonDelWithTot[12]) / totRevVal : 0,
    ];

    const round2_ = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const hasAnyNonZero_ = (arr) => Array.isArray(arr) && arr.some((v) => Math.abs(Number(v) || 0) >= 0.005);
    const breakdownDirectCosts = [];
    if (isRevMode && (isContrDC || useGpNo)) {
      if (hasAnyNonZero_(dcConf)) {
        breakdownDirectCosts.push({
          name: "Confirmed direct costs",
          detail: "Direct costs on confirmed revenue",
          months: dcConf.map(round2_),
        });
      }
      if (hasAnyNonZero_(dcPipe)) {
        breakdownDirectCosts.push({
          name: "Pipeline direct costs",
          detail: "Direct costs on pipeline",
          months: dcPipe.map(round2_),
        });
      }
      if (hasAnyNonZero_(dcNb)) {
        breakdownDirectCosts.push({
          name: "New business to find direct costs",
          detail: "Direct costs on new business to find",
          months: dcNb.map(round2_),
        });
      }
    }

    const breakdown = {
      useGpMethod,
      wave9FormulaV2: isWave9FormulaV2Active(budgetData),
      isIncomeMode: !isRevMode,
      directCostsMode,
      salaries: breakdownSalaries,
      employmentAllowance: hasAnyNonZero_(eaClaimedArr)
        ? {
            name: "Employment Allowance",
            del: eaDelArr.map(round2_),
            nonDel: eaNonDelArr.map(round2_),
            months: eaClaimedArr.map(round2_),
          }
        : null,
      dividends: hasAnyNonZero_(divVals)
        ? { name: "Dividends as salary", delPct: divDelPct, months: divVals.map(round2_) }
        : null,
      contractors: breakdownContractors,
      directCosts: breakdownDirectCosts,
      makingUpCos: hasAnyNonZero_(makingUpCosVals)
        ? { delPct: del142, months: makingUpCosVals.map(round2_) }
        : null,
      profitShare:
        hasAnyNonZero_(profitShareDel) || hasAnyNonZero_(profitShareNonDel)
          ? { del: profitShareDel.map(round2_), nonDel: profitShareNonDel.map(round2_) }
          : null,
      expenses: breakdownExpenses,
    };

    const commSummary = activeCommCfg?.enabled
      ? {
          baseCommission: round2_(sumArr(activeCommSteps.map((c) => c?.baseCommission || 0))),
          netEmployerOnCosts: round2_(
            sumArr(
              activeCommSteps.map(
                (c) => (Number(c?.empErNic) || 0) + (Number(c?.empErPension) || 0) - (Number(c?.empEaUsed) || 0)
              )
            )
          ),
          totalExpense: round2_(sumArr(commTotalMonths)),
        }
      : null;

    const normNonOpMap = normalizeBudgetNonOperatingByFy(budgetData?.nonOperatingByFy);
    const activeNonOp = activeFyStartYm ? normNonOpMap[activeFyStartYm] || null : null;
    const effectiveCorpTaxConfig =
      activeFrozen?.corpTaxFyConfig && activeFyStartYm
        ? {
            ...(budgetData?.corpTaxConfig || {}),
            byFy: {
              ...((budgetData?.corpTaxConfig && budgetData.corpTaxConfig.byFy) || {}),
              [activeFyStartYm]: activeFrozen.corpTaxFyConfig,
            },
          }
        : budgetData?.corpTaxConfig || null;
    const rawBelowOpProfit = computeFyBelowOperatingProfit({
      fyStartYm: activeFyStartYm,
      fyEndYm: fyConfigs?.[selectedFyIdx]?.months?.[11]?.parsed?.isoMonth || "",
      fyId: `fy${selectedFyIdx + 1}`,
      isBudget: true,
      revenueMonths: totalRev,
      operatingProfitMonths: opProfit,
      dividendsAsSalaryMonths: divVals,
      nonOpIncomeMonths: activeNonOp?.enabled ? activeNonOp.nonOpIncomeMonths : [],
      nonOpExpenseMonths: activeNonOp?.enabled ? activeNonOp.nonOpExpenseMonths : [],
      monthStatuses: new Array(12).fill("Budget"),
      corpTaxConfig: effectiveCorpTaxConfig,
    });
    const belowOperatingProfit = canViewSalaries
      ? rawBelowOpProfit
      : redactBelowOperatingProfitForRestrictedUser(rawBelowOpProfit);

    return {
      useGpMethod,
      useDirectContractorCosts: Boolean(budgetData?.useDirectContractorCosts),
      useDirectPassthroughCosts: Boolean(budgetData?.useDirectPassthroughCosts),
      conf: confWithTot,
      pipe: pipeWithTot,
      nb: nbWithTot,
      revConf: revConfWithTot,
      dcConf: dcConfWithTot,
      assumedDcActive: Boolean(activeAssumedDc?.enabled),
      assumedDcTotal: round2_(sumArr(rawDirCosts)),
      commSummary,
      commDelMonths,
      commNonDelMonths,
      commTotalMonths,
      totalRev: totalRevWithTot,
      staffDel: staffDelWithTot,
      dirCosts: dirCostsWithTot,
      expDel: expDelWithTot,
      totalCoS: totalCoSWithTot,
      gp: gpWithTot,
      gpMargin: gpMarginWithTot,
      staffNonDel: staffNonDelWithTot,
      expNonDel: expNonDelWithTot,
      totalOverheads: totalOverheadsWithTot,
      overheadsPct: overheadsPctWithTot,
      opProfit: opProfitWithTot,
      opProfitPct: opProfitPctWithTot,
      staffToIncPct: staffToIncWithTot,
      makingUpCosVals: withTotal(makingUpCosVals),
      profitShareTotal: round2_(sumArr(profitShareTotalArr)),
      salaryByRow,
      salaryDelTotal: sumArr(salaryDel),
      salaryNonDelTotal: sumArr(salaryNonDel),
      eaSteps: activeEaSteps,
      eaClaimedByMonth: eaClaimedArr,
      eaTotal: sumArr(eaClaimedArr),
      statRecovByMonth: fyStatRecovSelected,
      statRecovTotal: sumArr(fyStatRecovSelected),
      expDelTotal: sumArr(expDelEffective),
      expNonDelTotal: sumArr(expNonDelEffective),
      belowOperatingProfit,
      breakdown,
    };
}
