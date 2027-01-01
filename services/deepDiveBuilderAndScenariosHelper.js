// Split module from services/deepDiveHelper.js — verbatim extraction (no logic changes).

import { isCommissionPhasingExpenseLabel, isEmployeeCommissionExpenseLabel, isEmployeeCommissionOutgoingRow } from "../utils/outgoingFyVisibilityHelpers.js";
import { evaluateScenarioCommissionsDeltas, normalizeHeaderMonthToYm } from "./scenarioCommissionsHelper.js";
import { recomputeScenarioBelowOperatingProfit } from "../utils/corpTaxCalcHelper.js";
import { foldCommissionExpenseScope, isCommissionPhasingItem, isEmployeeCommissionItem, resolveUnifiedExternalChildLabel, resolveCommissionJobSeriesForScope, formatCommissionRecognisedDetail, buildCommissionTopPopoverSections } from "../utils/commissionExpenseFolding.js";
import { CashDeepDiveEngine, DeepDiveEngine, PulseMath, formatAdjustmentLabel, formatMoney, getCurrencySymbol, getSortedYearNums_, getThousandsSeparator, parseMoney, resolveJobDirectCostBreakdownForMonth_, resolvePopoverTotal_ } from "./deepDiveHelper.js";
import { resolveNbMonthlyDualDirectCosts, resolveScenarioDualFlags } from "../utils/scenarioDualDirectCostsHelper.js";

export function buildDeepDiveData({
  ddType = undefined,
  periodLabel = undefined,
  monthIndex = undefined, // 0 to 11, or -1 for FY total
  cellValue,
  yearIndex = 1, // 1, 2, or 3
  targetDate = null,
  aggregateCount = 1,
  keyData,
  isIncomeMode = false,
  isRestricted = false,
  isScenarioView = false,
  scenariosConfig = null,
  cellNote = "",
  flatBreakdown = null,
  adjustmentItems = null,
}) {
  if (!keyData || yearIndex === 0) {
    return {
      title: "Breakdown",
      period: periodLabel,
      total: cellValue,
      items: [],
      sections: null,
    };
  }

  const isFYTotal = monthIndex === -1;
  const count = aggregateCount > 1 ? aggregateCount : (isFYTotal ? 12 : 1);
  const effectiveDate = targetDate || new Date(2025 + (yearIndex - 1), Math.max(0, monthIndex), 1);
  const mIdx = monthIndex >= 0 ? monthIndex : 0;
  const yIdx = Math.max(0, yearIndex - 1);
  const rawTenantVat = keyData?.vatRate ?? keyData?.keyInfo?.vatRate;
  const tenantVatRate = (() => {
    if (rawTenantVat === undefined || rawTenantVat === null || rawTenantVat === "") return 0.2;
    const n = parseFloat(String(rawTenantVat).replace(/[^0-9.-]/g, ""));
    if (!Number.isFinite(n) || n < 0) return 0.2;
    return n > 1 ? n / 100 : n;
  })();
  const outgHeaderYmMap = CashDeepDiveEngine.getOutgoingsHeaderYmMap(keyData.outgoings?.headers);
  const effectiveIncomeMode =
    Boolean(isIncomeMode) ||
    String(keyData?.outgoingsMeta?.mode || "").toLowerCase() === "income" ||
    String(periodLabel || "").toLowerCase().includes("income") ||
    String(ddType || "").toLowerCase().replace(/_incl\b|cash(?:conf|pipe)inc\b|nonopinccash\b/g, "").includes("inc");
  const rawDirectCostsMode =
    keyData?.outgoingsMeta?.directCostsMode ||
    keyData?.directCostsMode ||
    keyData?.nbtofind?.directCostsMode ||
    "Contractors";
  const directCostsMode = effectiveIncomeMode
    ? "Pass-through"
    : String(rawDirectCostsMode).trim() === "Pass-through"
      ? "Pass-through"
      : "Contractors";
  const dualFlags = resolveScenarioDualFlags(scenariosConfig, keyData, !effectiveIncomeMode);
  const effectiveSplitEnabled =
    keyData?.splitEnabled !== undefined
      ? Boolean(keyData.splitEnabled)
      : (keyData?.formOptions?.splitEnabled !== undefined ? Boolean(keyData.formOptions.splitEnabled) : true);
  const ccySep = keyData?.thousandsSeparator || null;
  const ccySymbol = keyData?.currencySymbol || keyData?.clientInfo?.currencySymbol || scenariosConfig?.currencySymbol || getCurrencySymbol();
  const effectiveSpreadMethod =
    scenariosConfig?.revenueSpreadMethod ||
    keyData?.revenueSpreadMethod ||
    keyData?.outgoingsMeta?.revenueSpreadMethod ||
    keyData?.splitMethod ||
    keyData?.formOptions?.splitMethod ||
    "EvenByMonth";

  const calcNbDirectCosts = (startDateObj, numMonths, bucket = "all") => {
    if (!keyData?.nbtofind?.directCosts || (effectiveIncomeMode && bucket !== "contractor")) return 0;
    const baseY = startDateObj.getFullYear(), baseM = startDateObj.getMonth();
    let totalNbDc = 0;
    for (let i = 0; i < numMonths; i++) {
      const currDate = new Date(baseY, baseM + i, 1);
      let foundY = yearIndex, foundC = (mIdx + i) % 12;
      const hdrSource = keyData.nbtofind?.headers || keyData.outgoings?.headers;
      if (hdrSource) {
        for (const y of getSortedYearNums_(hdrSource)) {
          const hdrs = hdrSource[y] || [];
          for (let c = 0; c < hdrs.length; c++) {
            const hd = DeepDiveEngine.parseHeaderDate(hdrs[c]);
            if (hd && hd.getFullYear() === currDate.getFullYear() && hd.getMonth() === currDate.getMonth()) { foundY = y; foundC = c; break; }
          }
        }
      }
      if (isScenarioView && scenariosConfig?.adjs?.nbChecked && scenariosConfig.adjs.nbChecked[foundC] === false) continue;
      const d = resolveNbMonthlyDualDirectCosts(keyData.nbtofind, foundY, foundC, dualFlags, ccySep);
      totalNbDc += bucket === "contractor" ? d.contrNbDc : bucket === "passthrough" ? d.ptNbDc : d.totalNbDc;
    }
    return Math.round(totalNbDc * 100) / 100;
  };

  // 1. Confirmed Revenue / Income
  if (ddType === "confRev") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    let items = [];

    if (count > 1) {
      items = DeepDiveEngine.aggregatePeriods(effectiveDate, count, (d) =>
        DeepDiveEngine.getJobsForMonth(allJobs, d, "confRev", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags)
      );
    } else {
      items = DeepDiveEngine.getJobsForMonth(allJobs, effectiveDate, "confRev", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags);
    }

    const totalJobs = items.reduce((s, i) => s + i.amount, 0);
    let manualRevAdj = 0;
    if (isScenarioView && scenariosConfig?.scenarioMeta?.adjRev) {
      if (count > 1) {
        const endM = Math.min(12, Math.max(0, monthIndex) + count);
        manualRevAdj = scenariosConfig.scenarioMeta.adjRev
          .slice(Math.max(0, monthIndex), endM)
          .reduce((s, v) => s + (Number(v) || 0), 0);
      } else if (monthIndex >= 0 && monthIndex < 12) {
        manualRevAdj = Number(scenariosConfig.scenarioMeta.adjRev[monthIndex]) || 0;
      }
    }
    if (isScenarioView && Math.abs(manualRevAdj) >= 0.01) {
      items.push({ name: "Manual scenario adjustment", amount: manualRevAdj });
    }
    let drift = Math.round((parseMoney(cellValue, ccySep) - (totalJobs + manualRevAdj)) * 100) / 100;
    const hasDriftAdj = isScenarioView ? Math.abs(drift) > 0.02 : Math.abs(drift) > 2;
    if (hasDriftAdj) {
      items.push({
        name: isScenarioView && !scenariosConfig?.scenarioMeta ? "Manual scenario adjustment" : "Rounding adjustment",
        amount: drift,
      });
    }

    return {
      title: effectiveIncomeMode ? "Confirmed income" : "Confirmed revenue",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalJobs + manualRevAdj, hasDriftAdj, items.length > 0),
      items: items.map((i) => ({
        name: i.name,
        client: i.client,
        detail: i.detail,
        amount: i.amount,
        ...(i.jobTarget ? { jobTarget: i.jobTarget } : {}),
      })),
      sections: null,
    };
  }

  // 2. Pipeline Revenue / Income
  if (ddType === "pipeRev") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    let items = [];

    if (count > 1) {
      items = DeepDiveEngine.aggregatePeriods(effectiveDate, count, (d) =>
        DeepDiveEngine.getJobsForMonth(allJobs, d, "pipeRev", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags)
      );
    } else {
      items = DeepDiveEngine.getJobsForMonth(allJobs, effectiveDate, "pipeRev", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags);
    }

    const totalJobs = items.reduce((s, i) => s + i.amount, 0);
    const drift = Math.round((parseMoney(cellValue, ccySep) - totalJobs) * 100) / 100;
    const hasDriftAdj = isScenarioView ? Math.abs(drift) > 0.02 : Math.abs(drift) > 1;
    if (isScenarioView && hasDriftAdj) {
      items.push({ name: "Scenario adjustment", amount: drift });
    } else if (!isScenarioView && hasDriftAdj) {
      items.push({ name: "Rounding adjustment", amount: drift });
    }

    return {
      title: effectiveIncomeMode ? "Pipeline income" : "Pipeline revenue",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalJobs, hasDriftAdj, items.length > 0),
      items: items.map((i) => ({
        name: i.name,
        client: i.client,
        detail: `${i.likelihood} likelihood • ${i.detail}`,
        amount: i.amount,
        ...(i.jobTarget ? { jobTarget: i.jobTarget } : {}),
      })),
      sections: null,
    };
  }

  // 3 & 4. Staff Costs - Delivery, Non-Delivery & Combined No-GP (Matching Original WebApp lines 16413-16527)
  if (ddType === "staffDel" || ddType === "staffNonDel" || ddType === "staffCombined") {
    const includeBothStaff = ddType === "staffCombined";
    const isDel = ddType === "staffDel";
    const staffDelModes = includeBothStaff ? [true, false] : [isDel];
    const targetYear = effectiveDate.getFullYear();
    const targetMonth = effectiveDate.getMonth();
    const monthCount = count > 1 ? count : 1;

    // A. Salaries
    const excludeEmployeeCommissions = Boolean(
      keyData?.outgoings?.expenses?.some((e) => isEmployeeCommissionOutgoingRow(e))
    );
    const salOpts = excludeEmployeeCommissions ? { excludeEmployeeCommissions: true } : undefined;
    let salaries = [];
    if (includeBothStaff) {
      const mergedSalMap = new Map();
      const collectSalSide = (delFlag) => {
        const list = count > 1
          ? DeepDiveEngine.aggregatePeriods(effectiveDate, count, (d) =>
              DeepDiveEngine.getSalariesForMonth(keyData.salaries, d, delFlag, salOpts)
            )
          : DeepDiveEngine.getSalariesForMonth(keyData.salaries, effectiveDate, delFlag, salOpts);
        for (const emp of list) {
          const k = `${emp.name || ""}|${emp.role || ""}`;
          const prev = mergedSalMap.get(k);
          if (prev) {
            prev.amount = Math.round((prev.amount + (emp.amount || 0)) * 100) / 100;
            prev.pct = Math.min(1, (prev.pct || 0) + (emp.pct || 0));
          } else {
            mergedSalMap.set(k, { ...emp });
          }
        }
      };
      collectSalSide(true);
      collectSalSide(false);
      salaries = Array.from(mergedSalMap.values());
    } else if (count > 1) {
      salaries = DeepDiveEngine.aggregatePeriods(effectiveDate, count, (d) =>
        DeepDiveEngine.getSalariesForMonth(keyData.salaries, d, isDel, salOpts)
      );
    } else {
      salaries = DeepDiveEngine.getSalariesForMonth(keyData.salaries, effectiveDate, isDel, salOpts);
    }

    let calcSalTotal = salaries.reduce((s, item) => s + item.amount, 0);

    // Calculate actualSalaries from Outgoings to compute employment allowance
    // Matching WebApp.html lines 16437-16468
    let actualSalaries = 0;
    for (let i = 0; i < monthCount; i++) {
      const currDate = new Date(targetYear, targetMonth + i, 1);
      const cy = currDate.getFullYear();
      const cm = currDate.getMonth();
      let foundYIdx = -1;
      let foundMIdx = -1;

      if (keyData.outgoings?.headers && keyData.outgoingsMeta) {
        const hHit = outgHeaderYmMap.get(`${cy}-${cm}`);
        if (hHit) {
          foundYIdx = hHit.y - 1;
          foundMIdx = hHit.c;
        }
      }

      if (foundYIdx !== -1 && foundMIdx !== -1) {
        for (const delFlag of staffDelModes) {
          if (delFlag && keyData.outgoingsMeta.salariesDel?.[foundYIdx]) {
            actualSalaries +=
              parseMoney(keyData.outgoingsMeta.salariesDel[foundYIdx][foundMIdx], ccySep) +
              parseMoney(keyData.outgoingsMeta.profitShareReleaseDel?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
          } else if (!delFlag && keyData.outgoingsMeta.salariesNonDel?.[foundYIdx]) {
            actualSalaries +=
              parseMoney(keyData.outgoingsMeta.salariesNonDel[foundYIdx][foundMIdx], ccySep) +
              parseMoney(keyData.outgoingsMeta.profitShareReleaseNonDel?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
          }
        }
      } else if (!keyData.outgoings?.headers && yearIndex >= 1) {
        // Fallback to yearIndex - 1 and (mIdx + i) when headers are absent
        const fallbackY = yearIndex - 1;
        const fallbackM = (mIdx + i) % 12;
        for (const delFlag of staffDelModes) {
          if (delFlag && keyData.outgoingsMeta?.salariesDel?.[fallbackY]) {
            actualSalaries +=
              parseMoney(keyData.outgoingsMeta.salariesDel[fallbackY][fallbackM], ccySep) +
              parseMoney(keyData.outgoingsMeta.profitShareReleaseDel?.[fallbackY]?.[fallbackM] || 0, ccySep);
          } else if (!delFlag && keyData.outgoingsMeta?.salariesNonDel?.[fallbackY]) {
            actualSalaries +=
              parseMoney(keyData.outgoingsMeta.salariesNonDel[fallbackY][fallbackM], ccySep) +
              parseMoney(keyData.outgoingsMeta.profitShareReleaseNonDel?.[fallbackY]?.[fallbackM] || 0, ccySep);
          }
        }
      }
    }

    const scenMonthIndices = [];
    for (let i = 0; i < monthCount; i++) {
      const currDate = new Date(targetYear, targetMonth + i, 1);
      let foundYIdx = -1;
      let foundMIdx = -1;
      if (keyData.outgoings?.headers && outgHeaderYmMap.size > 0) {
        const hHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (hHit) {
          foundYIdx = hHit.y - 1;
          foundMIdx = hHit.c;
        }
      } else if (yearIndex >= 1) {
        foundYIdx = yearIndex - 1;
        foundMIdx = (mIdx + i) % 12;
      }
      if (foundYIdx === yearIndex - 1 && foundMIdx >= 0 && foundMIdx < 12) {
        scenMonthIndices.push(foundMIdx);
      }
    }

    const allowanceDiff = Math.round((actualSalaries - calcSalTotal) * 100) / 100;
    if (Math.abs(allowanceDiff) > 2) {
      salaries.push({
        name: "Employment allowance",
        role: "",
        amount: allowanceDiff,
        totalCost: allowanceDiff,
        pct: 1,
      });
      calcSalTotal = Math.round((calcSalTotal + allowanceDiff) * 100) / 100;
    }

    if (isScenarioView && !isRestricted && scenariosConfig?.scenarioMeta) {
      const sm = scenariosConfig.scenarioMeta;
      for (const delFlag of staffDelModes) {
        let empCommDelta = 0;
        let eaCommDelta = 0;
        for (const smM of scenMonthIndices) {
          empCommDelta += Number(delFlag ? sm.commEmpDelStaff?.[smM] : sm.commEmpNonDelStaff?.[smM]) || 0;
          eaCommDelta += Number(delFlag ? sm.commEaDelStaff?.[smM] : sm.commEaNonDelStaff?.[smM]) || 0;
        }
        empCommDelta = Math.round(empCommDelta * 100) / 100;
        eaCommDelta = Math.round(eaCommDelta * 100) / 100;

        if (Math.abs(empCommDelta) >= 0.01) {
          const empCommLabel = delFlag ? "Employee commissions (delivery)" : "Employee commissions (non-delivery)";
          const existingIdx = salaries.findIndex(
            (s) => String(s.name || "").trim().toLowerCase() === empCommLabel.toLowerCase()
          );
          if (existingIdx !== -1) {
            const nextAmt = Math.round((salaries[existingIdx].amount + empCommDelta) * 100) / 100;
            if (Math.abs(nextAmt) < 0.01) {
              salaries.splice(existingIdx, 1);
            } else {
              salaries[existingIdx].amount = nextAmt;
              salaries[existingIdx].totalCost = Math.round(((salaries[existingIdx].totalCost ?? nextAmt - empCommDelta) + empCommDelta) * 100) / 100;
            }
          } else {
            salaries.push({
              name: empCommLabel,
              role: "Auto-calculated commissions",
              amount: empCommDelta,
              totalCost: empCommDelta,
              pct: 1,
            });
          }
          calcSalTotal = Math.round((calcSalTotal + empCommDelta) * 100) / 100;
        }

        if (Math.abs(eaCommDelta) >= 0.01) {
          const eaIdx = salaries.findIndex(
            (s) => String(s.name || "").trim().toLowerCase() === "employment allowance"
          );
          if (eaIdx !== -1) {
            const nextEa = Math.round((salaries[eaIdx].amount + eaCommDelta) * 100) / 100;
            if (Math.abs(nextEa) < 0.01) {
              salaries.splice(eaIdx, 1);
            } else {
              salaries[eaIdx].amount = nextEa;
              salaries[eaIdx].totalCost = Math.round(((salaries[eaIdx].totalCost ?? nextEa - eaCommDelta) + eaCommDelta) * 100) / 100;
            }
          } else {
            salaries.push({
              name: "Employment allowance",
              role: "",
              amount: eaCommDelta,
              totalCost: eaCommDelta,
              pct: 1,
            });
          }
          calcSalTotal = Math.round((calcSalTotal + eaCommDelta) * 100) / 100;
        }
      }
    }
    const salTotal = Math.round(calcSalTotal * 100) / 100;

    // B. Dividends as salary
    const dividends = [];
    (keyData.outgoings?.dividends || []).forEach((d) => {
      let delPct = 0.5; // default 50%
      if (d.deliveryPct !== undefined && String(d.deliveryPct).trim() !== "") {
        delPct = parseMoney(d.deliveryPct, ccySep);
        if (String(d.deliveryPct).includes("%")) delPct = delPct / 100;
        else if (delPct > 1) delPct = delPct / 100;
      }
      const applicablePct = includeBothStaff ? 1 : (isDel ? delPct : (1 - delPct));
      if (applicablePct <= 0.001) return;

      let rawAmt = 0;
      for (let i = 0; i < monthCount; i++) {
        const currDate = new Date(targetYear, targetMonth + i, 1);
        let foundY = yearIndex;
        let foundC = (mIdx + i) % 12;
        const dHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (dHit) { foundY = dHit.y; foundC = dHit.c; }
        const allocs = d.rawAllocations?.[foundY] || d.allocations?.[foundY] || d.rawMonthlyAllocations || d.monthlyAllocations || [];
        rawAmt += parseMoney(allocs[foundC] || 0, ccySep);
      }

      const amt = Math.round(rawAmt * applicablePct * 100) / 100;
      if (amt > 0) {
        dividends.push({
          name: d.name || d.label || "Dividends as salary",
          role: "",
          amount: amt,
          totalCost: rawAmt,
          pct: applicablePct,
        });
      }
    });
    const divTotal = Math.round(dividends.reduce((s, d) => s + d.amount, 0) * 100) / 100;

    // C. Contractors
    const contractors = [];
    (keyData.outgoings?.contractors || []).forEach((c) => {
      let delPct = 1.0; // default 100%
      if (c.deliveryPct !== undefined && String(c.deliveryPct).trim() !== "") {
        delPct = parseMoney(c.deliveryPct, ccySep);
        if (String(c.deliveryPct).includes("%")) delPct = delPct / 100;
        else if (delPct > 1) delPct = delPct / 100;
      }
      const applicablePct = includeBothStaff ? 1 : (isDel ? delPct : (1 - delPct));
      if (applicablePct <= 0.001) return;

      let rawAmt = 0;
      for (let i = 0; i < monthCount; i++) {
        const currDate = new Date(targetYear, targetMonth + i, 1);
        let foundY = yearIndex;
        let foundC = (mIdx + i) % 12;
        const cHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (cHit) { foundY = cHit.y; foundC = cHit.c; }
        const allocs = c.rawAllocations?.[foundY] || c.allocations?.[foundY] || c.rawMonthlyAllocations || c.monthlyAllocations || [];
        rawAmt += parseMoney(allocs[foundC] || 0, ccySep);
      }

      const amt = Math.round(rawAmt * applicablePct * 100) / 100;
      if (amt > 0) {
        contractors.push({
          name: c.name,
          role: "",
          staffKind: "contractor",
          amount: amt,
          totalCost: rawAmt,
          pct: applicablePct,
        });
      }
    });

    if ((isDel || includeBothStaff) && dualFlags.useContr) {
      const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
      const expandContractorDcForDate = (d) => {
        const rawJobDc = DeepDiveEngine.getJobsForMonth(allJobs, d, "contractorCosts", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags);
        const expanded = [];
        for (const jItem of rawJobDc) {
          const amt = Math.round((jItem.amount || 0) * 100) / 100;
          if (Math.abs(amt) < 0.01) continue;
          const jobLabel = jItem.client ? `${jItem.client} – ${jItem.name}` : jItem.name;
          const jobDetail = jItem.status === "pipeline"
            ? `${jItem.likelihood || "50%"} likelihood • ${jItem.detail || ""}`
            : (jItem.detail || "");
          const breakdown = resolveJobDirectCostBreakdownForMonth_(jItem, d, amt, false);
          for (const b of breakdown) {
            expanded.push({
              name: b.vendor,
              vendor: b.vendor,
              isVendorTbc: b.isVendorTbc,
              client: jItem.client || "",
              jobName: jItem.name || "",
              jobLabel,
              isJobDirectCost: true,
              isDirectCost: true,
              role: "",
              detail: jobDetail,
              amount: b.amount,
              totalCost: b.amount,
              pct: 1,
              ...(jItem.jobTarget ? { jobTarget: jItem.jobTarget } : {}),
            });
          }
        }
        return expanded;
      };
      const jobDcEntries = count > 1
        ? DeepDiveEngine.aggregatePeriods(effectiveDate, count, expandContractorDcForDate)
        : expandContractorDcForDate(effectiveDate);
      contractors.push(...jobDcEntries);
      contractors.sort((a, b) => String(a.vendor || a.name || "").localeCompare(String(b.vendor || b.name || ""), undefined, { sensitivity: "base" }));
      const nbDcAmt = calcNbDirectCosts(effectiveDate, monthCount, "contractor");
      if (Math.abs(nbDcAmt) >= 0.01) {
        contractors.push({
          name: "New business to find",
          role: "",
          detail: "Direct costs on new business to find",
          amount: nbDcAmt,
          totalCost: nbDcAmt,
          pct: 1,
        });
      }
    }

    if (isScenarioView && scenariosConfig?.scenarioMeta) {
      const sm = scenariosConfig.scenarioMeta;
      const conByNameMap = new Map();
      const mapArrs = includeBothStaff
        ? [sm.commContractorByNameDel, sm.commContractorByNameNonDel]
        : [isDel ? sm.commContractorByNameDel : sm.commContractorByNameNonDel];
      for (const mapArr of mapArrs) {
        if (!Array.isArray(mapArr)) continue;
        for (const smM of scenMonthIndices) {
          const monthMap = mapArr[smM];
          if (!monthMap || typeof monthMap !== "object") continue;
          for (const [cName, dVal] of Object.entries(monthMap)) {
            const dNum = Number(dVal) || 0;
            if (Math.abs(dNum) < 0.005) continue;
            const prev = conByNameMap.get(cName) || 0;
            conByNameMap.set(cName, Math.round((prev + dNum) * 100) / 100);
          }
        }
      }
      conByNameMap.forEach((delta, cName) => {
        if (Math.abs(delta) < 0.01) return;
        const cIdx = contractors.findIndex(
          (c) => !c.isJobDirectCost && String(c.name || "").trim().toLowerCase() === String(cName).trim().toLowerCase()
        );
        if (cIdx !== -1) {
          const nextAmt = Math.round((contractors[cIdx].amount + delta) * 100) / 100;
          if (Math.abs(nextAmt) < 0.01) {
            contractors.splice(cIdx, 1);
          } else {
            contractors[cIdx].amount = nextAmt;
            contractors[cIdx].totalCost = Math.round(((contractors[cIdx].totalCost ?? nextAmt - delta) + delta) * 100) / 100;
          }
        } else {
          contractors.push({
            name: cName,
            role: "",
            staffKind: "contractor",
            amount: Math.round(delta * 100) / 100,
            totalCost: Math.round(delta * 100) / 100,
            pct: 1,
          });
        }
      });
    }

    const conTotal = Math.round(contractors.reduce((s, c) => s + c.amount, 0) * 100) / 100;

    // D. Additional staff costs: Making up CoS, Profit share & Profit share accrual release
    let cosTotal = 0;
    let psTotal = 0;
    let psReleaseTotal = 0;
    let manualStaffAdjTotal = 0;
    const del111Pct = Number.isFinite(Number(keyData?.outgoingsMeta?.makingUpCosDeliveryPct))
      ? Number(keyData.outgoingsMeta.makingUpCosDeliveryPct)
      : 1;
    const cosShare = includeBothStaff ? 1 : (isDel ? del111Pct : (1 - del111Pct));

    for (let i = 0; i < monthCount; i++) {
      const currDate = new Date(targetYear, targetMonth + i, 1);
      let foundYIdx = -1;
      let foundMIdx = -1;

      if (keyData.outgoings?.headers) {
        const mHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (mHit) { foundYIdx = mHit.y - 1; foundMIdx = mHit.c; }
      } else if (yearIndex >= 1) {
        foundYIdx = yearIndex - 1;
        foundMIdx = (mIdx + i) % 12;
      }

      if (foundYIdx !== -1 && foundMIdx !== -1) {
        if (isScenarioView && scenariosConfig?.scenarioMeta) {
          const sm = scenariosConfig.scenarioMeta;
          if (cosShare > 0) {
            const mVal = sm.mCos?.[foundMIdx] !== undefined
              ? sm.mCos[foundMIdx]
              : parseMoney(keyData.outgoingsMeta?.makingUpCosBase?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
            cosTotal += mVal * cosShare;
          }
          if (isDel || includeBothStaff) {
            psTotal += (sm.psDel?.[foundMIdx] !== undefined)
              ? sm.psDel[foundMIdx]
              : parseMoney(keyData.outgoingsMeta?.profitShareBaseDel?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
            manualStaffAdjTotal += sm.adjDelStaff?.[foundMIdx] || 0;
          }
          if (!isDel || includeBothStaff) {
            psTotal += (sm.psNonDel?.[foundMIdx] !== undefined)
              ? sm.psNonDel[foundMIdx]
              : parseMoney(keyData.outgoingsMeta?.profitShareBaseNonDel?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
            manualStaffAdjTotal += sm.adjNonDelStaff?.[foundMIdx] || 0;
          }
        } else {
          if (cosShare > 0 && keyData.outgoingsMeta?.makingUpCosBase?.[foundYIdx]) {
            cosTotal += parseMoney(keyData.outgoingsMeta.makingUpCosBase[foundYIdx][foundMIdx] || 0, ccySep) * cosShare;
          }

          if (keyData.outgoingsMeta) {
            for (const delFlag of staffDelModes) {
              const psArr = delFlag
                ? keyData.outgoingsMeta.profitShareBaseDel?.[foundYIdx]
                : keyData.outgoingsMeta.profitShareBaseNonDel?.[foundYIdx];
              if (psArr) {
                psTotal += parseMoney(psArr[foundMIdx] || 0, ccySep);
              }
            }
          }
        }
        if (keyData.outgoingsMeta) {
          for (const delFlag of staffDelModes) {
            const psRelArr = delFlag
              ? keyData.outgoingsMeta.profitShareReleaseDel?.[foundYIdx]
              : keyData.outgoingsMeta.profitShareReleaseNonDel?.[foundYIdx];
            if (psRelArr) {
              psReleaseTotal += parseMoney(psRelArr[foundMIdx] || 0, ccySep);
            }
          }
        }
      }
    }
    cosTotal = Math.round(cosTotal * 100) / 100;
    psTotal = Math.round(psTotal * 100) / 100;
    psReleaseTotal = Math.round(psReleaseTotal * 100) / 100;
    manualStaffAdjTotal = Math.round(manualStaffAdjTotal * 100) / 100;

    // Build expandable and flat sections matching original WebApp (WebApp.html lines 16428-16520)
    const sections = [];
    const targetCellVal = parseMoney(cellValue, ccySep);

    if (isRestricted) {
      // In the original app (WebApp.html line 16431):
      // restrictedTotal = cellTotal - conTotal - addTotal;
      // This includes salaries and dividends combined in the cell, without exposing dividend details.
      const restrictedTotal = Math.round((targetCellVal - conTotal - cosTotal - psTotal + psReleaseTotal - manualStaffAdjTotal) * 100) / 100;
      if (Math.abs(restrictedTotal) >= 0.01) {
        sections.push({
          key: "salaries",
          title: "Salaries",
          amount: restrictedTotal,
          isAccordion: false,
          items: [],
        });
      }
    } else {
      if (Math.abs(salTotal) >= 0.01) {
        sections.push({
          key: "salaries",
          title: "Salaries",
          amount: salTotal,
          isAccordion: true,
          items: salaries,
        });
      }

      if (Math.abs(divTotal) >= 0.01) {
        sections.push({
          key: "dividends",
          title: "Dividends as salary",
          amount: divTotal,
          isAccordion: false,
          items: dividends,
        });
      }
    }

    if (Math.abs(conTotal) >= 0.01) {
      sections.push({
        key: "contractors",
        title: "Contractors",
        amount: conTotal,
        isAccordion: true,
        items: contractors,
      });
    }

    if (Math.abs(cosTotal) >= 0.01) {
      sections.push({
        key: "cos",
        title: "Making up CoS",
        amount: cosTotal,
        isAccordion: false,
        items: [],
      });
    }

    if (Math.abs(psTotal) >= 0.01) {
      sections.push({
        key: "profitShare",
        title: "Profit share",
        amount: psTotal,
        isAccordion: false,
        items: [],
      });
    }

    if (Math.abs(psReleaseTotal) >= 0.01) {
      sections.push({
        key: "profitShareRelease",
        title: "Profit share accrual release",
        amount: -psReleaseTotal,
        isAccordion: false,
        items: [],
      });
    }

    if (Math.abs(manualStaffAdjTotal) >= 0.01) {
      sections.push({
        key: "manualStaffAdj",
        title: "Manual scenario adjustment",
        amount: manualStaffAdjTotal,
        isAdjustment: true,
        items: [],
      });
    }

    // Drift / Rounding adjustment is strictly restricted to full users (WebApp.html line 16513)
    const calculatedTotal = salTotal + divTotal + conTotal + cosTotal + psTotal - psReleaseTotal + manualStaffAdjTotal;
    let hasStaffDriftAdj = isRestricted;
    if (!isRestricted) {
      let drift = Math.round((targetCellVal - calculatedTotal) * 100) / 100;
      hasStaffDriftAdj = isScenarioView ? Math.abs(drift) > 0.02 : Math.abs(drift) > 2;

      if (isScenarioView && hasStaffDriftAdj) {
        sections.push({
          key: "scenarioAdj",
          title: "Scenario adjustment",
          amount: drift,
          isAdjustment: true,
        });
      } else if (!isScenarioView && hasStaffDriftAdj) {
        sections.push({
          key: "roundingAdj",
          title: "Rounding adjustment",
          amount: drift,
          isAdjustment: true,
        });
      }
    }

    return {
      title: includeBothStaff ? "Staff costs" : (isDel ? "Delivery staff costs" : "Non-delivery staff costs"),
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, calculatedTotal, hasStaffDriftAdj, sections.length > 0),
      sections,
      items: [],
    };
  }

  // 5. Direct Costs / Pass-through Costs
  if (ddType === "dirCosts") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    const isPassThroughMode = dualFlags.isWave10 ? true : (directCostsMode === "Pass-through" || effectiveIncomeMode);
    const expandDirCostsForDate = (d) => {
      const rawJobs = DeepDiveEngine.getJobsForMonth(
        allJobs,
        d,
        dualFlags.isWave10 ? "passthroughCosts" : "dirCosts",
        effectiveIncomeMode,
        isScenarioView,
        scenariosConfig,
        effectiveSplitEnabled,
        effectiveSpreadMethod,
        ccySep,
        dualFlags
      );
      const expanded = [];
      for (const jItem of rawJobs) {
        const amt = Math.round((jItem.amount || 0) * 100) / 100;
        if (Math.abs(amt) < 0.01) continue;
        const jobLabel = jItem.client ? `${jItem.client} – ${jItem.name}` : jItem.name;
        const jobDetail = jItem.status === "pipeline"
          ? `${jItem.likelihood || "50%"} likelihood • ${jItem.detail || ""}`
          : (jItem.detail || "");
        const breakdown = resolveJobDirectCostBreakdownForMonth_(jItem, d, amt, isPassThroughMode);
        for (const b of breakdown) {
          expanded.push({
            name: b.vendor,
            vendor: b.vendor,
            isVendorTbc: b.isVendorTbc,
            isPassThrough: b.isPassThrough,
            isDirectCost: true,
            client: jItem.client || "",
            jobName: jItem.name || "",
            jobLabel,
            detail: jobDetail,
            amount: b.amount,
            status: jItem.status,
            type: jItem.type,
            likelihood: jItem.likelihood,
            ...(jItem.jobTarget ? { jobTarget: jItem.jobTarget } : {}),
          });
        }
      }
      return expanded;
    };

    let items = count > 1
      ? DeepDiveEngine.aggregatePeriods(effectiveDate, count, expandDirCostsForDate)
      : expandDirCostsForDate(effectiveDate);

    items.sort((a, b) => {
      const vCmp = String(a.vendor || a.name || "").localeCompare(String(b.vendor || b.name || ""), undefined, { sensitivity: "base" });
      if (vCmp !== 0) return vCmp;
      return String(a.jobLabel || "").localeCompare(String(b.jobLabel || ""), undefined, { sensitivity: "base" });
    });

    const nbDcAmt = calcNbDirectCosts(effectiveDate, count > 1 ? count : 1, dualFlags.isWave10 ? "passthrough" : "all");
    if (Math.abs(nbDcAmt) >= 0.01) {
      items.push({ name: "New business to find", client: "", detail: isPassThroughMode ? "Pass-through costs on new business to find" : "Direct costs on new business to find", amount: nbDcAmt });
    }
    const manualPtAdj = isScenarioView && Array.isArray(scenariosConfig?.scenarioMeta?.adjPassthrough)
      ? scenariosConfig.scenarioMeta.adjPassthrough.slice(Math.max(0, monthIndex), Math.min(12, Math.max(0, monthIndex) + count)).reduce((s, v) => s + (Number(v) || 0), 0)
      : 0;
    if (isScenarioView && Math.abs(manualPtAdj) >= 0.01) items.push({ name: "Manual scenario adjustment", amount: manualPtAdj });
    const totalJobs = items.reduce((s, i) => s + i.amount, 0);
    let drift = Math.round((parseMoney(cellValue, ccySep) - totalJobs) * 100) / 100;
    const hasDriftAdj = isScenarioView ? Math.abs(drift) > 0.02 : Math.abs(drift) > 2;
    if (hasDriftAdj) {
      items.push({ name: "Rounding adjustment", amount: drift });
    }

    return {
      title: dualFlags.isWave10 ? "Direct pass-through costs" : (isPassThroughMode ? "Pass-through costs" : "Direct costs"),
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalJobs, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 6. Overhead & Delivery Expenses (NO VAT or Timing per user instructions)
  if (ddType === "expNonDel" || ddType === "expDel" || ddType === "expCombined") {
    const includeAllExp = ddType === "expCombined";
    const isDel = ddType === "expDel";
    const allOutgoingsExpenses = keyData.outgoings?.expenses || [];
    const expenses = includeAllExp
      ? allOutgoingsExpenses
      : allOutgoingsExpenses.filter((e) => (isDel ? e.isDelivery : !e.isDelivery));
    const targetYear = effectiveDate.getFullYear();
    const targetMonth = effectiveDate.getMonth();
    const monthCount = count > 1 ? count : 1;

    const txnsByMonth = keyData.outgoings?.transactionsByMonth || {};
    const normCategory = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const sumVec = (arr) => r2((arr || []).reduce((s, v) => s + (Number(v) || 0), 0));
    const monthDates = Array.from({ length: monthCount }, (_, i) => new Date(targetYear, targetMonth + i, 1));
    const periodYms = monthDates.map((d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
    const lastDayLabel = (idx) => {
      const d = monthDates[idx] || new Date(targetYear, targetMonth + idx, 1);
      return DeepDiveEngine.formatShortDate(new Date(d.getFullYear(), d.getMonth() + 1, 0));
    };

    // Map all outgoings categories by normCategory to quickly look up isDelivery status
    const allExpMap = new Map();
    allOutgoingsExpenses.forEach((e) => {
      allExpMap.set(normCategory(e.name), e);
    });

    const rawRecords = expenses.map((e) => {
      const eNorm = normCategory(e.name);
      const monthlyBaseline = new Array(monthCount).fill(0);
      const monthlyTxnSum = new Array(monthCount).fill(0);
      const monthlyMatched = new Array(monthCount).fill(false);
      const categoryTxns = [];

      for (let i = 0; i < monthCount; i++) {
        const currDate = monthDates[i];
        let foundY = yearIndex;
        let foundC = (mIdx + i) % 12;
        const eHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (eHit) { foundY = eHit.y; foundC = eHit.c; }
        const allocs = e.rawAllocations?.[foundY] || e.allocations?.[foundY] || e.rawMonthlyAllocations || e.monthlyAllocations || [];
        let monthAllocAmt = parseMoney(allocs[foundC] || 0, ccySep);

        // Extract transactions for this month matching category name
        const mList = txnsByMonth[foundY]?.[foundC] || [];
        let matchedInMonth = false;
        let txnMonthSum = 0;
        mList.forEach((t) => {
          if (normCategory(t.c) === eNorm) {
            matchedInMonth = true;
            const tAmt = t.n !== undefined ? Number(t.n) : Number(t.g || 0);
            const cleanAmt = isNaN(tAmt) ? 0 : tAmt;
            txnMonthSum += cleanAmt;
            categoryTxns.push({
              date: t.d || "",
              supplier: t.s || "",
              ref: t.r || "",
              net: t.n || 0,
              vat: t.v || 0,
              gross: t.g || 0,
              amount: t.n !== undefined ? t.n : (t.g || 0),
              datePaid: t.p || "",
              isUnreconciled: Boolean(t.u),
            });
          }
        });

        // If the sheet cell was rounded to the nearest pound when written, but matched transactions carry exact pence
        if (
          matchedInMonth &&
          Math.abs(monthAllocAmt - Math.round(monthAllocAmt)) < 0.001 &&
          Math.abs(txnMonthSum - monthAllocAmt) <= 1 &&
          Math.abs(txnMonthSum - Math.round(txnMonthSum)) >= 0.001
        ) {
          monthAllocAmt = r2(txnMonthSum);
        }

        monthlyBaseline[i] = r2(monthAllocAmt);
        monthlyTxnSum[i] = r2(txnMonthSum);
        monthlyMatched[i] = matchedInMonth;

        // Synthesize a transaction entry for depreciation or recharged expenses system rows when no P&L txn exists
        const isMonthReconciled =
          Boolean(keyData.outgoings?.reconciledMonths?.[foundY]?.[foundC]) || mList.length > 0;
        const isRechForecast = eNorm === "recharged expenses (forecast)";
        const isRechRecovery = eNorm === "recharged expenses recovery";
        if (!matchedInMonth && Math.abs(monthAllocAmt) >= 0.01 && ((eNorm.includes("depreciation") && isMonthReconciled) || isRechForecast || isRechRecovery)) {
          const synthSupplier = isRechForecast
            ? "Recharged expenses forecast (from Confirmed jobs)"
            : isRechRecovery
              ? "Recharged expenses offset (contra recovery)"
              : "Depreciation (from P&L)";
          categoryTxns.push({
            date: lastDayLabel(i),
            supplier: synthSupplier,
            ref: (isRechForecast || isRechRecovery) ? "System" : "P&L",
            net: monthAllocAmt,
            vat: 0,
            gross: monthAllocAmt,
            amount: monthAllocAmt,
            datePaid: "",
            isUnreconciled: false,
          });
          monthlyTxnSum[i] = r2(monthlyTxnSum[i] + monthAllocAmt);
        }
      }

      return {
        rawExpense: e,
        outgoingItemUuid: e.outgoingItemUuid || e.id || null,
        name: e.name,
        isCommissionPhasingRow: Boolean(e.isCommissionPhasingRow || isCommissionPhasingItem(e)),
        isEmployeeCommissionRow: Boolean(e.isEmployeeCommissionRow || isEmployeeCommissionItem(e)),
        commissionExclusiveRow: Boolean(e.commissionExclusiveRow),
        hasCommissionProjected: Boolean(e.hasCommissionProjected),
        commissionPhasingByTarget: e.commissionPhasingByTarget || e.raw_scalars?._commissionPhasingByTarget || null,
        monthlyBaseline,
        monthlyTxnSum,
        monthlyMatched,
        scenarioDeltas: new Array(monthCount).fill(0),
        categoryTxns,
      };
    });

    // For any category in transactionsByMonth that is NOT on Outgoings at all,
    // only include it if its category delivery classification matches isDel!
    const unmappedCatMap = new Map(); // normCat -> { name, txns, monthlyBaseline, monthlyTxnSum }

    for (let i = 0; i < monthCount; i++) {
      const currDate = monthDates[i];
      let foundY = yearIndex;
      let foundC = (mIdx + i) % 12;
      const uHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
      if (uHit) { foundY = uHit.y; foundC = uHit.c; }

      const mList = txnsByMonth[foundY]?.[foundC] || [];
      mList.forEach((t) => {
        const norm = normCategory(t.c);
        if (norm && !allExpMap.has(norm)) {
          // Ignore categories that belong to salaries, pensions, payroll, tax, dividends, or balance sheet
          const isNonExpense =
            norm.includes("pension") ||
            norm.includes("salary") ||
            norm.includes("salaries") ||
            norm.includes("wages") ||
            norm.includes("paye") ||
            norm.includes("nic") ||
            norm.includes("national insurance") ||
            norm.includes("director") ||
            norm.includes("dividend") ||
            norm.includes("corporation tax") ||
            norm.includes("tax") ||
            norm.includes("vat") ||
            norm.includes("loan") ||
            norm.includes("bank") ||
            norm.includes("capital");

          if (isNonExpense) return;

          // Check if unknown category is delivery vs non-delivery
          const isCategoryDelivery = norm.includes("cost of sale") || norm.includes("direct expense") || norm.includes("direct cost");
          if (includeAllExp || isCategoryDelivery === isDel) {
            if (!unmappedCatMap.has(norm)) {
              unmappedCatMap.set(norm, {
                name: t.c,
                txns: [],
                monthlyBaseline: new Array(monthCount).fill(0),
                monthlyTxnSum: new Array(monthCount).fill(0),
              });
            }
            const entry = unmappedCatMap.get(norm);
            const tVal = Number(t.n !== undefined ? t.n : (t.g || 0)) || 0;
            entry.monthlyBaseline[i] = r2(entry.monthlyBaseline[i] + tVal);
            entry.monthlyTxnSum[i] = r2(entry.monthlyTxnSum[i] + tVal);
            entry.txns.push({
              date: t.d || "",
              supplier: t.s || "",
              ref: t.r || "",
              net: t.n || 0,
              vat: t.v || 0,
              gross: t.g || 0,
              amount: t.n !== undefined ? t.n : (t.g || 0),
              datePaid: t.p || "",
              isUnreconciled: Boolean(t.u),
            });
          }
        }
      });
    }

    unmappedCatMap.forEach(({ name, txns, monthlyBaseline, monthlyTxnSum }) => {
      rawRecords.push({
        rawExpense: null,
        outgoingItemUuid: null,
        name,
        isCommissionPhasingRow: isCommissionPhasingItem({ name }),
        isEmployeeCommissionRow: isEmployeeCommissionItem({ name }),
        commissionExclusiveRow: false,
        hasCommissionProjected: false,
        commissionPhasingByTarget: null,
        monthlyBaseline,
        monthlyTxnSum,
        monthlyMatched: monthlyBaseline.map(() => true),
        scenarioDeltas: new Array(monthCount).fill(0),
        categoryTxns: txns,
      });
    });

    if (isScenarioView && scenariosConfig?.scenarioMeta) {
      const sm = scenariosConfig.scenarioMeta;
      const mapArrs = includeAllExp
        ? [sm.commExpByCategoryDel, sm.commExpByCategoryNonDel]
        : [isDel ? sm.commExpByCategoryDel : sm.commExpByCategoryNonDel];
      const deltaByCatNorm = new Map();

      for (let i = 0; i < monthCount; i++) {
        const currDate = monthDates[i];
        let foundY = yearIndex;
        let foundC = (mIdx + i) % 12;
        if (keyData.outgoings?.headers && outgHeaderYmMap.size > 0) {
          const eHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
          if (eHit) {
            foundY = eHit.y;
            foundC = eHit.c;
          }
        }
        if (foundY !== yearIndex || foundC < 0 || foundC >= 12) continue;
        for (const mapArr of mapArrs) {
          if (!Array.isArray(mapArr)) continue;
          const monthMap = mapArr[foundC];
          if (!monthMap || typeof monthMap !== "object") continue;
          for (const [catName, dVal] of Object.entries(monthMap)) {
            const dNum = r2(Number(dVal) || 0);
            if (Math.abs(dNum) < 0.005) continue;
            const nKey = normCategory(catName);
            let cur = deltaByCatNorm.get(nKey);
            if (!cur) {
              cur = { name: catName, monthly: new Array(monthCount).fill(0) };
              deltaByCatNorm.set(nKey, cur);
            }
            cur.monthly[i] = r2(cur.monthly[i] + dNum);
          }
        }
      }

      deltaByCatNorm.forEach(({ name: catName, monthly }, nKey) => {
        if (!monthly.some((v) => Math.abs(v) >= 0.005)) return;
        const existingRec = rawRecords.find((r) => normCategory(r.name) === nKey);
        if (existingRec) {
          for (let i = 0; i < monthCount; i++) {
            existingRec.monthlyBaseline[i] = r2(existingRec.monthlyBaseline[i] + monthly[i]);
            existingRec.scenarioDeltas[i] = r2(existingRec.scenarioDeltas[i] + monthly[i]);
          }
        } else {
          rawRecords.push({
            rawExpense: null,
            outgoingItemUuid: null,
            name: catName,
            isCommissionPhasingRow: isCommissionPhasingItem({ name: catName }),
            isEmployeeCommissionRow: isEmployeeCommissionItem({ name: catName }),
            commissionExclusiveRow: false,
            hasCommissionProjected: false,
            commissionPhasingByTarget: null,
            monthlyBaseline: [...monthly],
            monthlyTxnSum: new Array(monthCount).fill(0),
            monthlyMatched: new Array(monthCount).fill(false),
            scenarioDeltas: [...monthly],
            categoryTxns: [],
          });
        }
      });
    }

    const folded = foldCommissionExpenseScope({
      items: rawRecords,
      periodCount: monthCount,
      periodYms,
      commissionsMeta: keyData.outgoings?.commissionsMeta || null,
      getMonthlyBaseline: (rec) => rec.monthlyBaseline,
      getPhasingByTarget: (rec) => rec.commissionPhasingByTarget || null,
      hasItemTransactions: (rec) => rec.categoryTxns.length > 0,
    });

    const items = [];

    const pushPlainRecord = (rec, valsVec) => {
      const totalAmt = sumVec(valsVec);
      const txns = [...rec.categoryTxns];
      const totalScenDelta = sumVec(rec.scenarioDeltas);
      if (txns.length > 0 && Math.abs(totalScenDelta) >= 0.01) {
        txns.push({
          date: "",
          supplier: "Scenario pipeline commission adjustment",
          ref: "Scenario",
          net: totalScenDelta,
          vat: 0,
          gross: totalScenDelta,
          amount: totalScenDelta,
          datePaid: "",
          isUnreconciled: false,
        });
      }
      if (Math.abs(totalAmt) >= 0.01 || txns.length > 0) {
        items.push({
          name: rec.name,
          detail: "",
          amount: totalAmt,
          transactions: txns,
        });
      }
    };

    for (const reg of folded.regularItems) {
      pushPlainRecord(reg.item, reg.monthly);
    }
    for (const inact of folded.inactiveExt) {
      if (inact.item.categoryTxns.length > 0) {
        pushPlainRecord(inact.item, inact.baseline);
      }
    }

    const buildSynthBaselineTxns = (rec, catDisplayName, baselineVec, { includeForecastSynth = true, prefixCat = false } = {}) => {
      const txns = (rec.categoryTxns || []).map((t) =>
        prefixCat && t.supplier
          ? { ...t, supplier: `${catDisplayName} · ${t.supplier}` }
          : { ...t }
      );
      for (let i = 0; i < monthCount; i++) {
        const remBase = r2((baselineVec[i] || 0) - (rec.monthlyTxnSum[i] || 0) - (rec.scenarioDeltas[i] || 0));
        if (includeForecastSynth && Math.abs(remBase) >= 0.01) {
          txns.push({
            date: lastDayLabel(i),
            supplier: `${catDisplayName} (forecast)`,
            ref: "Forecast",
            net: remBase,
            vat: 0,
            gross: remBase,
            amount: remBase,
            datePaid: "",
            isUnreconciled: false,
          });
        }
        const sd = r2(rec.scenarioDeltas[i] || 0);
        if (Math.abs(sd) >= 0.01 && (includeForecastSynth || rec.categoryTxns.length > 0)) {
          txns.push({
            date: lastDayLabel(i),
            supplier: prefixCat
              ? `${catDisplayName} — Scenario pipeline commission adjustment`
              : "Scenario pipeline commission adjustment",
            ref: "Scenario",
            net: sd,
            vat: 0,
            gross: sd,
            amount: sd,
            datePaid: "",
            isUnreconciled: false,
          });
        }
      }
      return txns;
    };

    const buildRecognisedJobTxns = (targetItems) => {
      const commDetails = keyData.outgoings?.commissionExpenseDetails || null;
      if (!commDetails) return null;
      const jobSeries = resolveCommissionJobSeriesForScope(commDetails, {
        targetItems,
        periodYms,
        isDel,
        includeAll: includeAllExp,
      });
      if (jobSeries.length === 0) return null;
      const out = [];
      for (const js of jobSeries) {
        const recTot = sumVec(js.monthlyRecognised);
        if (Math.abs(recTot) < 0.01) continue;
        const baseTot = sumVec(js.monthlyBaseline);
        const phTot = sumVec(js.monthlyPhasing);
        out.push({
          date: "",
          supplier: `${js.payee} · ${js.jobLabel}`,
          ref: formatCommissionRecognisedDetail({
            baseline: baseTot,
            phasing: phTot,
            spanLabel: js.spanLabel,
            formatAmt: (n) => formatMoney(n, 0, ccySymbol, ccySep),
          }),
          net: recTot,
          vat: 0,
          gross: recTot,
          amount: recTot,
          datePaid: "",
          isUnreconciled: false,
          ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
        });
      }
      return out.sort((a, b) =>
        String(a.supplier || "").localeCompare(String(b.supplier || ""), undefined, {
          sensitivity: "base",
          numeric: true,
        })
      );
    };

    if (folded.mode === "employee_only") {
      const empTxns = [];
      for (let i = 0; i < monthCount; i++) {
        const amt = r2(folded.empCommMonthly[i] || 0);
        if (Math.abs(amt) >= 0.01) {
          empTxns.push({
            date: lastDayLabel(i),
            supplier: "Employee commissions (from Commissions)",
            ref: "System",
            net: amt,
            vat: 0,
            gross: amt,
            amount: amt,
            datePaid: "",
            isUnreconciled: false,
          });
        }
      }
      const empTot = sumVec(folded.empCommMonthly);
      if (Math.abs(empTot) >= 0.01 || empTxns.length > 0) {
        items.push({
          name: "Employee commissions",
          detail: "",
          amount: empTot,
          transactions: empTxns,
        });
      }
    } else if (folded.mode === "multi_external_unphased") {
      for (const ext of folded.activeExt) {
        pushPlainRecord(ext.item, ext.baseline);
      }
    } else if (folded.mode === "single_external") {
      const ext = folded.activeExt[0];
      const rec = ext.item;
      const netTot = sumVec(ext.netValues);
      const recognisedTxns = ext.hasPhasing ? buildRecognisedJobTxns([rec]) : null;
      let txns = [];
      if (recognisedTxns && recognisedTxns.length > 0) {
        txns = [...recognisedTxns];
        const recSum = r2(txns.reduce((s, t) => s + (Number(t.amount) || 0), 0));
        const rem = r2(netTot - recSum);
        if (Math.abs(rem) >= 0.01) {
          txns.push({
            date: "",
            supplier: "Other / manual expenses",
            ref: "Unallocated",
            net: rem,
            vat: 0,
            gross: rem,
            amount: rem,
            datePaid: "",
            isUnreconciled: false,
          });
        }
      } else {
        txns = buildSynthBaselineTxns(rec, ext.name, ext.baseline, {
          includeForecastSynth: ext.hasPhasing,
          prefixCat: false,
        });
        if (ext.hasPhasing) {
          for (let i = 0; i < monthCount; i++) {
            const pAmt = r2(ext.attributedPhasing[i] || 0);
            if (Math.abs(pAmt) >= 0.01) {
              txns.push({
                date: lastDayLabel(i),
                supplier: "Commission phasing (from Commissions)",
                ref: "System",
                net: pAmt,
                vat: 0,
                gross: pAmt,
                amount: pAmt,
                datePaid: "",
                isUnreconciled: false,
              });
            }
          }
        }
      }
      if (Math.abs(netTot) >= 0.01 || txns.length > 0) {
        items.push({
          name: ext.name,
          detail: "",
          amount: netTot,
          transactions: txns,
        });
      }
    } else if (folded.mode === "unified_commissions") {
      const unifiedTot = sumVec(folded.unifiedNetValues);
      const recognisedTxns = folded.hasPhasingTotal
        ? buildRecognisedJobTxns(folded.activeExt.map((e) => e.item))
        : null;
      let commTxns = [];
      if (recognisedTxns && recognisedTxns.length > 0) {
        commTxns = [...recognisedTxns];
        if (folded.hasEmpActivity) {
          const empTot = sumVec(folded.empCommMonthly);
          if (Math.abs(empTot) >= 0.01) {
            commTxns.push({
              date: "",
              supplier: "Employee commissions",
              ref: "Recognised employee commissions",
              net: empTot,
              vat: 0,
              gross: empTot,
              amount: empTot,
              datePaid: "",
              isUnreconciled: false,
            });
          }
        }
        const recSum = r2(commTxns.reduce((s, t) => s + (Number(t.amount) || 0), 0));
        const rem = r2(unifiedTot - recSum);
        if (Math.abs(rem) >= 0.01) {
          commTxns.push({
            date: "",
            supplier: "Other / manual expenses",
            ref: "Unallocated",
            net: rem,
            vat: 0,
            gross: rem,
            amount: rem,
            datePaid: "",
            isUnreconciled: false,
          });
        }
      } else {
        const prefixExt = folded.activeExt.length > 1;
        for (const ext of folded.activeExt) {
          const lbl = resolveUnifiedExternalChildLabel(ext.name);
          commTxns.push(
            ...buildSynthBaselineTxns(ext.item, lbl, ext.baseline, {
              includeForecastSynth: true,
              prefixCat: prefixExt,
            })
          );
        }
        if (folded.hasEmpActivity) {
          for (let i = 0; i < monthCount; i++) {
            const empAmt = r2(folded.empCommMonthly[i] || 0);
            if (Math.abs(empAmt) >= 0.01) {
              commTxns.push({
                date: lastDayLabel(i),
                supplier: "Employee commissions (from Commissions)",
                ref: "System",
                net: empAmt,
                vat: 0,
                gross: empAmt,
                amount: empAmt,
                datePaid: "",
                isUnreconciled: false,
              });
            }
          }
        }
        if (folded.hasPhasingTotal) {
          for (let i = 0; i < monthCount; i++) {
            const pAmt = r2(folded.totalPhasing[i] || 0);
            if (Math.abs(pAmt) >= 0.01) {
              commTxns.push({
                date: lastDayLabel(i),
                supplier: "Commission phasing (from Commissions)",
                ref: "System",
                net: pAmt,
                vat: 0,
                gross: pAmt,
                amount: pAmt,
                datePaid: "",
                isUnreconciled: false,
              });
            }
          }
        }
      }
      if (Math.abs(unifiedTot) >= 0.01 || commTxns.length > 0) {
        items.push({
          name: "Commissions",
          detail: "",
          amount: unifiedTot,
          transactions: commTxns,
        });
      }
    }

    if (includeAllExp && !effectiveIncomeMode && dualFlags.usePt) {
      const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
      const expandPtDcForDate = (d) =>
        DeepDiveEngine.getJobsForMonth(allJobs, d, dualFlags.isWave10 ? "passthroughCosts" : "dirCosts", false, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags);
      const ptList = count > 1 ? DeepDiveEngine.aggregatePeriods(effectiveDate, count, expandPtDcForDate) : expandPtDcForDate(effectiveDate);
      const ptTotal = Math.round((ptList.reduce((s, x) => s + (x.amount || 0), 0) + calcNbDirectCosts(effectiveDate, monthCount, dualFlags.isWave10 ? "passthrough" : "all")) * 100) / 100;
      if (Math.abs(ptTotal) >= 0.01) items.push({ name: "Pass-through costs", detail: "", amount: ptTotal });
    }

    const totalExp = items.reduce((s, i) => s + i.amount, 0);
    let manualExpAdj = 0;
    if (isScenarioView && scenariosConfig?.scenarioMeta) {
      const sm = scenariosConfig.scenarioMeta;
      if (includeAllExp) {
          const readSum = (arr) => !Array.isArray(arr) ? 0 : count > 1 ? arr.slice(Math.max(0, monthIndex), Math.min(12, Math.max(0, monthIndex) + count)).reduce((s, v) => s + (Number(v) || 0), 0) : (monthIndex >= 0 && monthIndex < 12 ? Number(arr[monthIndex]) || 0 : 0);
          manualExpAdj = readSum(sm.adjDelExp) + readSum(sm.adjNonDelExp) + readSum(sm.adjPassthrough);
      } else {
        const adjArr = isDel ? sm.adjDelExp : sm.adjNonDelExp;
        if (adjArr) {
          if (count > 1) {
            manualExpAdj = adjArr
              .slice(Math.max(0, monthIndex), Math.min(12, Math.max(0, monthIndex) + count))
              .reduce((s, v) => s + (Number(v) || 0), 0);
          } else if (monthIndex >= 0 && monthIndex < 12) {
            manualExpAdj = Number(adjArr[monthIndex]) || 0;
          }
        }
      }
    }
    if (isScenarioView && Math.abs(manualExpAdj) >= 0.01) {
      items.push({ name: "Manual scenario adjustment", amount: manualExpAdj });
    }
    let drift = Math.round((parseMoney(cellValue, ccySep) - (totalExp + manualExpAdj)) * 100) / 100;
    const hasDriftAdj = isScenarioView ? Math.abs(drift) > 0.02 : Math.abs(drift) > 2;
    if (hasDriftAdj) {
      items.push({
        name: isScenarioView && !scenariosConfig?.scenarioMeta ? "Manual scenario adjustment" : "Rounding adjustment",
        amount: drift,
      });
    }

    // Sort categories alphabetically by name, keeping any adjustment line at the bottom
    items.sort((a, b) => {
      const isAdjA = a.name.toLowerCase().includes("adjustment");
      const isAdjB = b.name.toLowerCase().includes("adjustment");
      if (isAdjA && !isAdjB) return 1;
      if (!isAdjA && isAdjB) return -1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });

    return {
      title: includeAllExp ? "Other expenses" : (isDel ? "Delivery expenses" : "Non-delivery expenses"),
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalExp + manualExpAdj, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 7. Dividends (Performance)
  if (ddType === "dividends") {
    if (isRestricted) {
      return {
        title: "Dividends as salary",
        period: periodLabel,
        total: "Restricted",
        items: [],
        sections: null,
        isRestricted: true,
      };
    }
    const dividends = keyData.outgoings?.dividends || [];
    const items = dividends
      .map((d) => {
        let amt = 0;
        if (isFYTotal) {
          amt = parseMoney(d.totals?.[yearIndex] || 0, keyData?.thousandsSeparator);
        } else if (effectiveDate && outgHeaderYmMap.size > 0) {
          for (let m = 0; m < Math.max(1, count); m++) {
            const cur = new Date(effectiveDate.getFullYear(), effectiveDate.getMonth() + m, 1);
            const hit = outgHeaderYmMap.get(`${cur.getFullYear()}-${cur.getMonth()}`);
            if (hit) {
              const allocs = d.rawAllocations?.[hit.y] || d.allocations?.[hit.y] || [];
              amt += parseMoney(allocs[hit.c] || "0", keyData?.thousandsSeparator);
            }
          }
        } else {
          const allocs = d.rawAllocations?.[yearIndex] || d.allocations?.[yearIndex] || d.rawMonthlyAllocations || d.monthlyAllocations || [];
          if (count > 1) {
            const endM = Math.min(12, Math.max(0, monthIndex) + count);
            for (let m = Math.max(0, monthIndex); m < endM; m++) {
              amt += parseMoney(allocs[m] || "0", keyData?.thousandsSeparator);
            }
          } else {
            amt = parseMoney(allocs[monthIndex] || "0", keyData?.thousandsSeparator);
          }
        }
        return {
          name: d.name,
          amount: Math.round(amt * 100) / 100,
        };
      })
      .filter((item) => item.amount > 0);

    const totalDivs = items.reduce((s, i) => s + i.amount, 0);
    const divDrift = Math.round((parseMoney(cellValue, keyData?.thousandsSeparator) - totalDivs) * 100) / 100;

    return {
      title: "Dividends as salary",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalDivs, Math.abs(divDrift) > 2, items.length > 0),
      items,
      sections: null,
    };
  }

  const appendItemizedOrFallbackCashAdjustment_ = (targetList, driftVal, { asSection = false, tolerance = 2 } = {}) => {
    const rawList = Array.isArray(adjustmentItems) ? adjustmentItems.filter((it) => it && typeof it === "object") : [];
    const list = rawList.filter((it) => !it.supersededByRecon);
    const driftRounded = Math.round((Number(driftVal) || 0) * 100) / 100;
    if (list.length > 0) {
      let sumNonPinDeltas = 0;
      for (const it of list) {
        if ((it.effectMode || "delta") !== "pin_total" && (it.effectMode || "delta") !== "recon_pin") {
          sumNonPinDeltas += Number(it.amount) || 0;
        }
      }
      let displayedSum = 0;
      for (const it of list) {
        const mode = it.effectMode || "delta";
        const isPin = mode === "pin_total" || mode === "recon_pin";
        const hasResolvedDelta = Number.isFinite(Number(it.resolvedDelta));
        const amt = hasResolvedDelta
          ? Math.round(Number(it.resolvedDelta) * 100) / 100
          : isPin
            ? Math.round((driftRounded - sumNonPinDeltas) * 100) / 100
            : Math.round((Number(it.amount) || 0) * 100) / 100;
        displayedSum += amt;
        const cleanTitle = String(it.displayTitle || it.title || "Forecast adjustment").trim();
        const cleanNote = String(it.fullDescription ?? it.clientNote ?? "").trim();
        const showSub = Boolean(cleanNote && cleanNote !== cleanTitle);
        if (asSection) {
          targetList.push({
            id: it.id,
            title: cleanTitle,
            ...(it.sourceBadge ? { sourceBadge: it.sourceBadge } : {}),
            ...(showSub ? { subtitle: cleanNote } : {}),
            amount: amt,
            isAdjustment: true,
            adjustmentItem: it,
          });
        } else {
          const fullLabel = showSub ? `${cleanTitle} — ${cleanNote}` : cleanTitle;
          targetList.push({
            id: it.id,
            name: fullLabel,
            amount: amt,
            isAdjustment: true,
            adjustmentItem: it,
          });
        }
      }
      const residual = Math.round((driftRounded - displayedSum) * 100) / 100;
      if (Math.abs(residual) > Math.max(tolerance, 1)) {
        if (asSection) {
          targetList.push({
            title: "Forecast adjustment",
            amount: residual,
            isAdjustment: true,
          });
        } else {
          targetList.push({
            name: "Forecast adjustment",
            amount: residual,
            isAdjustment: true,
          });
        }
      }
      return true;
    }
    if (Math.abs(driftRounded) > tolerance) {
      if (asSection) {
        targetList.push({
          title: formatAdjustmentLabel("Manual adjustment", cellNote),
          amount: driftRounded,
          isAdjustment: true,
        });
      } else {
        targetList.push({
          name: formatAdjustmentLabel("Manual adjustment", cellNote),
          amount: driftRounded,
          isAdjustment: true,
        });
      }
      return true;
    }
    return false;
  };

  // 8. Confirmed Cash Incoming (Matching WebApp.html lines 17118-17131)
  if (ddType === "cashConfInflow" || ddType === "cashConfInc" || ddType === "confCash") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    const jobCash = CashDeepDiveEngine.getJobCash(allJobs, effectiveDate, "confCash", tenantVatRate);
    const targetCellVal = parseMoney(cellValue);
    const sumItems = jobCash.reduce((s, i) => s + i.amount, 0);
    const drift = Math.round((targetCellVal - sumItems) * 100) / 100;

    const items = jobCash.map((j) => ({
      name: j.name,
      client: j.client,
      desc: j.desc || "",
      payDate: j.payDate,
      payDateStr: DeepDiveEngine.formatShortDate(j.payDate),
      status: j.status || "",
      amount: j.amount,
      isPipeline: false,
      isPartPayment: j.isPartPayment || false,
      ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
    }));

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(items, drift, { tolerance: 2 });

    return {
      title: "Confirmed cash incoming",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, sumItems, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 9. Pipeline Cash Incoming (Matching WebApp.html lines 17118-17131)
  if (ddType === "cashPipeInflow" || ddType === "cashPipeInc" || ddType === "pipeCash") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    const jobCash = CashDeepDiveEngine.getJobCash(allJobs, effectiveDate, "pipeCash", tenantVatRate);
    const targetCellVal = parseMoney(cellValue);
    const sumItems = jobCash.reduce((s, i) => s + i.amount, 0);
    const drift = Math.round((targetCellVal - sumItems) * 100) / 100;

    const items = jobCash.map((j) => ({
      name: j.name,
      client: j.client,
      desc: j.desc || "",
      payDate: j.payDate,
      payDateStr: DeepDiveEngine.formatShortDate(j.payDate),
      status: j.status || "",
      amount: j.amount,
      isPipeline: true,
      ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
    }));

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(items, drift, { tolerance: 2 });

    return {
      title: "Pipeline cash incoming",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, sumItems, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 10. Cash Salaries Outflows (Matching WebApp.html lines 17150-17185)
  if (ddType === "cashSalaries" || ddType === "salCash") {
    if (isRestricted) {
      return {
        title: "Salary payments",
        period: periodLabel,
        total: cellValue,
        items: [],
        sections: [
          {
            title: "Salary payments",
            amount: parseMoney(cellValue),
            isAccordion: false,
          },
        ],
      };
    }

    const items = CashDeepDiveEngine.getSalariesCash(effectiveDate, keyData.salaries, keyData);
    let total = items.reduce((sum, item) => sum + item.amount, 0);

    const targetCellVal = parseMoney(cellValue);
    const drift = Math.round((targetCellVal - total) * 100) / 100;
    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(items, drift, { tolerance: 2 });

    return {
      title: "Salaries outgoing",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, total, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 11. Cash Contractors (Matching WebApp.html lines 17132-17149; merges job direct costs in Contractors mode)
  if (ddType === "cashContractors" || ddType === "conCash" || ddType === "conCash_incl" || ddType === "conCash_excl") {
    const actualConType = ddType === "conCash_excl" ? "conCash_excl" : "conCash_incl";
    const outgoingsItemsRaw = CashDeepDiveEngine.getOutgoingsCash(effectiveDate, actualConType, keyData, tenantVatRate);
    const isNotesMode = String(
      keyData?.outgoingsMeta?.contractorSource || keyData?.outgoings?.contractorSource || ""
    ).toLowerCase().includes("notes");

    let outgoingsItems = outgoingsItemsRaw;
    if (isNotesMode && outgoingsItemsRaw.length > 0) {
      const groupedMap = new Map();
      for (const it of outgoingsItemsRaw) {
        const isCos = /^making\s+up\s+cos\b/i.test(String(it?.name || "").trim());
        const gKey = isCos ? "making_up_cos" : (it.contractorKey || String(it.vendor || it.name || "").trim().toLowerCase());
        if (!groupedMap.has(gKey)) groupedMap.set(gKey, []);
        groupedMap.get(gKey).push(it);
      }
      outgoingsItems = [];
      for (const groupItems of groupedMap.values()) {
        if (groupItems.length === 1) {
          outgoingsItems.push(groupItems[0]);
          continue;
        }
        const sortedGroup = [...groupItems].sort((a, b) => {
          const da = CashDeepDiveEngine.parsePayDate(a.payDate);
          const db = CashDeepDiveEngine.parsePayDate(b.payDate);
          const ta = da ? da.getTime() : 0;
          const tb = db ? db.getTime() : 0;
          return ta - tb;
        });
        const first = sortedGroup[0];
        const sumGross = Math.round(sortedGroup.reduce((s, x) => s + (Number(x.amount) || 0), 0) * 100) / 100;
        const sumNet = Math.round(sortedGroup.reduce((s, x) => s + (Number(x.amountNet) || 0), 0) * 100) / 100;
        const sumVat = Math.round(sortedGroup.reduce((s, x) => s + (Number(x.vatAmount) || 0), 0) * 100) / 100;
        outgoingsItems.push({
          ...first,
          name: first.vendor || first.name,
          vendor: first.vendor || first.name,
          client: first.vendor || first.name,
          desc: "",
          itemDesc: "",
          status: "",
          amount: sumGross,
          grossAmount: sumGross,
          amountNet: sumNet,
          vatAmount: sumVat,
          isCash: true,
          transactions: sortedGroup.map((tx) => {
            const st = String(tx.status || "").trim();
            const isPaid = st.toLowerCase() === "paid" || st.toLowerCase() === "complete";
            const statusLabel = st
              ? (tx.isPartPayment && st.toLowerCase() === "paid" ? "Paid (part)" : st)
              : "";
            const baseDesc = tx.desc || (tx.isPlaceholder ? "Forecast" : "Payment");
            return {
              date: isPaid ? (tx.payDateStr || "") : (tx.payDateStr ? `Expected: ${tx.payDateStr}` : "—"),
              paidDate: isPaid ? (tx.payDateStr || "") : "",
              supplier: statusLabel && !isPaid ? `${baseDesc} (${statusLabel})` : baseDesc,
              ref: "",
              net: Math.abs(Number(tx.amountNet) || 0),
              vat: Math.abs(Number(tx.vatAmount) || 0),
              gross: Math.abs(Number(tx.amount) || 0),
              amount: Number(tx.amount) || 0,
              isCash: true,
            };
          }),
        });
      }
      outgoingsItems.sort((a, b) => {
        const aCos = /^making\s+up\s+cos\b/i.test(String(a?.name || "").trim());
        const bCos = /^making\s+up\s+cos\b/i.test(String(b?.name || "").trim());
        if (aCos !== bCos) return aCos ? 1 : -1;
        return String(a.vendor || a.name || "").localeCompare(String(b.vendor || b.name || ""), undefined, { sensitivity: "base" });
      });
    }

    const isContractorsMode = !effectiveIncomeMode && directCostsMode === "Contractors";
    let list = outgoingsItems;

    if (isContractorsMode) {
      const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
      const actualDirType = ddType === "conCash_excl" ? "dirCash_excl" : "cashDirCosts";
      const jobCash = CashDeepDiveEngine.getJobCash(allJobs, effectiveDate, actualDirType, tenantVatRate, false);
      if (jobCash.length > 0) {
        const mappedJobItems = jobCash.map((j) => ({
          isDirectCost: true,
          isJobDirectCost: true,
          name: j.vendor || j.name,
          vendor: j.vendor || "",
          isVendorTbc: Boolean(j.isVendorTbc),
          isPassThrough: false,
          billDesc: j.billDesc || "",
          client: j.client,
          jobName: j.name || "",
          jobLabel: j.jobLabel || (j.client ? `${j.client} – ${j.name || ""}` : (j.name || "")),
          desc: j.billDesc || "",
          payDate: j.payDate,
          payDateStr: DeepDiveEngine.formatShortDate(j.payDate),
          status: j.status || "",
          amount: j.amount,
          isPipeline: false,
          isPartPayment: j.isPartPayment || false,
          ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
        }));
        const combined = [...outgoingsItems, ...mappedJobItems];
        const operational = [];
        const makingUpCosItems = [];
        for (const it of combined) {
          if (/^making\s+up\s+cos\b/i.test(String(it?.name || "").trim())) makingUpCosItems.push(it);
          else operational.push(it);
        }
        operational.sort((a, b) => {
          return String(a.vendor || a.name || "").localeCompare(String(b.vendor || b.name || ""), undefined, { sensitivity: "base" });
        });
        list = [...operational, ...makingUpCosItems];
      }
    }

    const targetCellVal = parseMoney(cellValue);
    const total = list.reduce((sum, item) => sum + item.amount, 0);
    const drift = Math.round((targetCellVal - total) * 100) / 100;

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(list, drift, { tolerance: 2 });

    return {
      title: "Contractors outgoing",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, total, hasDriftAdj, list.length > 0),
      items: list,
      sections: null,
    };
  }

  // 12. Cash Direct / Pass-through Costs (Matching WebApp.html lines 17118-17131)
  if (ddType === "cashDirCosts" || ddType === "dirCash" || ddType === "dirCash_incl" || ddType === "dirCash_excl" || ddType === "cashDirCostsExcl") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    const actualDirType = (ddType === "dirCash_excl" || ddType === "cashDirCostsExcl") ? "dirCash_excl" : "cashDirCosts";
    const isPassThroughCash = effectiveIncomeMode || directCostsMode === "Pass-through";
    const jobCash = CashDeepDiveEngine.getJobCash(allJobs, effectiveDate, actualDirType, tenantVatRate, isPassThroughCash);
    const targetCellVal = parseMoney(cellValue);
    const sumItems = jobCash.reduce((s, i) => s + i.amount, 0);
    const drift = Math.round((targetCellVal - sumItems) * 100) / 100;

    const items = jobCash.map((j) => ({
      isDirectCost: true,
      name: j.vendor || j.name,
      vendor: j.vendor || "",
      isVendorTbc: Boolean(j.isVendorTbc),
      isPassThrough: Boolean(j.isPassThrough),
      billDesc: j.billDesc || "",
      client: j.client,
      jobName: j.name || "",
      jobLabel: j.jobLabel || (j.client ? `${j.client} – ${j.name || ""}` : (j.name || "")),
      desc: j.billDesc || "",
      payDate: j.payDate,
      payDateStr: DeepDiveEngine.formatShortDate(j.payDate),
      status: j.status || "",
      amount: j.amount,
      isPipeline: false,
      isPartPayment: j.isPartPayment || false,
      ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
    }));

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(items, drift, { tolerance: 2 });

    return {
      title: isPassThroughCash ? "Pass-through cost payments" : "Direct cost payments",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, sumItems, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 13. Cash Outgoings / Other Expenses (Matching WebApp.html lines 17132-17149)
  if (ddType === "cashOutgoings" || ddType === "expCash") {
    const list = CashDeepDiveEngine.getOutgoingsCash(effectiveDate, "expCash", keyData, tenantVatRate);
    const targetCellVal = parseMoney(cellValue);
    const total = list.reduce((sum, item) => sum + (item.amount || 0), 0);
    const drift = Math.round((targetCellVal - total) * 100) / 100;

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(list, drift, { tolerance: 0.05 });

    return {
      title: "Other expenses",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, total, hasDriftAdj, list.length > 0),
      items: list,
      sections: null,
    };
  }

  // 14. Cash Dividends & 15. Flat Cash Flow Detail Rows (Matching WebApp.html lines 17272-17283)
  const cashFlatTitles = {
    cashDividends: "Dividends as salary",
    divCash: "Dividends as salary",
    taxCash: "Corporation tax",
    vatCash: "VAT",
    nonOpIncCash: "Non-operating income",
    nonOpExpCash: "Non-operating expenses",
    otherMoveCash: "Other cash movements",
    cashTaxes: "Tax payments",
    cashOther: "Other cash movements",
  };

  if (cashFlatTitles[ddType]) {
    const isTransfersTax = String(
      keyData?.outgoingsMeta?.taxPaymentMethod || keyData?.taxPaymentMethod || ""
    )
      .trim()
      .toLowerCase()
      .includes("transfer");
    const displayTitle =
      ddType === "cashTaxes" && isTransfersTax ? "Tax transfers" : cashFlatTitles[ddType];
    const sections = [];

    if (flatBreakdown && (Array.isArray(flatBreakdown.baseItems) || Math.abs(Number(flatBreakdown.adjTotal) || 0) > 0.01)) {
      (flatBreakdown.baseItems || []).forEach((item) => {
        if (Math.abs(Number(item.amount) || 0) > 0.01) {
          sections.push({
            title: item.title || displayTitle,
            amount: Number(item.amount) || 0,
            isAccordion: false,
          });
        }
      });
      const adjVal = Number(flatBreakdown.adjTotal) || 0;
      appendItemizedOrFallbackCashAdjustment_(sections, adjVal, { asSection: true, tolerance: 0.01 });
    }

    if (sections.length === 0) {
      sections.push({
        title: cellNote ? formatAdjustmentLabel(displayTitle, cellNote) : displayTitle,
        amount: parseMoney(cellValue),
        isAccordion: false,
      });
    }

    const sectionsSum = sections.reduce((s, sec) => s + (Number(sec.amount) || 0), 0);
    const flatDrift = Math.round((parseMoney(cellValue) - sectionsSum) * 100) / 100;

    return {
      title: displayTitle,
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, sectionsSum, Math.abs(flatDrift) > 2, sections.length > 0),
      items: [],
      sections,
    };
  }

  return {
    title: "Breakdown",
    period: periodLabel,
    total: cellValue,
    items: [],
    sections: null,
  };
}

export function buildExpenseCategoryDeepDiveData({
  categoryName,
  periodLabel,
  monthIndex,
  yearIndex = 2,
  cellValue,
  outgoingsData,
  commissionBreakdown = null,
}) {
  const parsedCellVal = parseMoney(cellValue);
  if (!outgoingsData || !categoryName) {
    return {
      title: categoryName || "Expense breakdown",
      period: periodLabel,
      total: parsedCellVal,
      items: [],
      sections: null,
    };
  }

  const normCategory = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
  const targetNorm = normCategory(categoryName);
  const mList = outgoingsData.transactionsByMonth?.[yearIndex]?.[monthIndex] || [];

  const hdrLabel = periodLabel || outgoingsData.headers?.[yearIndex]?.[monthIndex] || "";
  const hd = DeepDiveEngine.parseHeaderDate(hdrLabel);
  const monthEndStr = hd
    ? DeepDiveEngine.formatShortDate(new Date(hd.getFullYear(), hd.getMonth() + 1, 0))
    : hdrLabel || "—";

  if (commissionBreakdown && typeof commissionBreakdown === "object" && commissionBreakdown.topBreakdown) {
    const tb = commissionBreakdown.topBreakdown;
    const netTotal = Math.round(((Number(tb.netTotal ?? parsedCellVal) || 0)) * 100) / 100;
    const sections = buildCommissionTopPopoverSections({
      recognisedItems: tb.recognisedItems || [],
      payoutItems: tb.payoutItems || [],
      phasingItems: tb.phasingItems || [],
      employeeAmount: Number(tb.employeeAmount) || 0,
      baselineTotal: Number(tb.baselineTotal) || 0,
      phasingTotal: Number(tb.phasingTotal) || 0,
      netTotal,
      otherLabel: "Other / manual expenses",
    });
    const flatItems = (sections[0]?.items || []).map((it) => ({
      isTransaction: true,
      date: "",
      supplier: it.jobLabel ? `${it.vendor} · ${it.jobLabel}` : (it.vendor || it.name || ""),
      ref: it.detail || "",
      net: Number(it.amount) || 0,
      vat: 0,
      gross: Number(it.amount) || 0,
      amount: Number(it.amount) || 0,
      isUnreconciled: false,
      ...(it.jobTarget ? { jobTarget: it.jobTarget } : {}),
    }));
    return {
      title: categoryName,
      period: periodLabel,
      total: netTotal,
      items: flatItems,
      sections,
    };
  }

  const items = [];
  if (commissionBreakdown && typeof commissionBreakdown === "object") {
    const extItems = Array.isArray(commissionBreakdown.externalItems)
      ? commissionBreakdown.externalItems
      : commissionBreakdown.baselineAmount !== undefined
        ? [{ name: categoryName, baselineAmount: Number(commissionBreakdown.baselineAmount) || 0 }]
        : [];
    const prefixExt = extItems.length > 1;
    for (const ext of extItems) {
      const extNorm = normCategory(ext.name);
      const extLabel = prefixExt ? resolveUnifiedExternalChildLabel(ext.name) : ext.name;
      let extTxnSum = 0;
      mList.forEach((t) => {
        if (normCategory(t.c) === extNorm) {
          const netVal = t.n !== undefined ? Number(t.n) || 0 : (Number(t.g) || 0);
          extTxnSum += netVal;
          items.push({
            isTransaction: true,
            date: t.d || "",
            supplier: prefixExt && t.s ? `${extLabel} · ${t.s}` : (t.s || ""),
            ref: t.r || "",
            net: netVal,
            vat: Number(t.v) || 0,
            gross: Number(t.g) || 0,
            amount: netVal,
            datePaid: t.p || "",
            isUnreconciled: Boolean(t.u),
          });
        }
      });
      const remBase = Math.round(((Number(ext.baselineAmount) || 0) - extTxnSum) * 100) / 100;
      if (Math.abs(remBase) >= 0.01) {
        items.push({
          isTransaction: true,
          date: monthEndStr,
          supplier: `${extLabel} (forecast)`,
          ref: "Forecast",
          net: remBase,
          vat: 0,
          gross: remBase,
          amount: remBase,
          datePaid: "",
          isUnreconciled: false,
        });
      }
    }
    const empAmt = Math.round((Number(commissionBreakdown.employeeCommAmount) || 0) * 100) / 100;
    if (Math.abs(empAmt) >= 0.01) {
      items.push({
        isTransaction: true,
        date: monthEndStr,
        supplier: "Employee commissions (from Commissions)",
        ref: "System",
        net: empAmt,
        vat: 0,
        gross: empAmt,
        amount: empAmt,
        datePaid: "",
        isUnreconciled: false,
      });
    }
    const phAmt = Math.round((Number(commissionBreakdown.phasingAmount) || 0) * 100) / 100;
    if (Math.abs(phAmt) >= 0.01) {
      items.push({
        isTransaction: true,
        date: monthEndStr,
        supplier: "Commission phasing (from Commissions)",
        ref: "System",
        net: phAmt,
        vat: 0,
        gross: phAmt,
        amount: phAmt,
        datePaid: "",
        isUnreconciled: false,
      });
    }
  } else {
    mList.forEach((t) => {
      if (normCategory(t.c) === targetNorm) {
        const netVal = t.n !== undefined ? Number(t.n) || 0 : (Number(t.g) || 0);
        items.push({
          isTransaction: true,
          date: t.d || "",
          supplier: t.s || "",
          ref: t.r || "",
          net: netVal,
          vat: Number(t.v) || 0,
          gross: Number(t.g) || 0,
          amount: netVal,
          datePaid: t.p || "",
          isUnreconciled: Boolean(t.u),
        });
      }
    });

    const isRechForecast = targetNorm === "recharged expenses (forecast)";
    const isRechRecovery = targetNorm === "recharged expenses recovery";
    const isCommPhasing = isCommissionPhasingExpenseLabel(targetNorm);
    const isEmpCommExp = isEmployeeCommissionExpenseLabel(targetNorm);
    if (items.length === 0 && (targetNorm.includes("depreciation") || isRechForecast || isRechRecovery || isCommPhasing || isEmpCommExp) && Math.abs(parsedCellVal) >= 0.01) {
      items.push({
        isTransaction: true,
        date: monthEndStr,
        supplier: isRechForecast
          ? "Recharged expenses forecast (from Confirmed jobs)"
          : isRechRecovery
            ? "Recharged expenses offset (contra recovery)"
            : isCommPhasing
              ? "Commission phasing (from Commissions)"
              : isEmpCommExp
                ? "Employee commissions (from Commissions)"
                : "Depreciation (from P&L)",
        ref: (isRechForecast || isRechRecovery || isCommPhasing || isEmpCommExp) ? "System" : "P&L",
        net: parsedCellVal,
        vat: 0,
        gross: parsedCellVal,
        amount: parsedCellVal,
        datePaid: "",
        isUnreconciled: false,
      });
    }
  }

  const txnsSum = Math.round(items.reduce((s, i) => s + (Number(i.amount) || 0), 0) * 100) / 100;
  let totalToDisplay = parsedCellVal;

  if (items.length > 0) {
    const diff = Math.round((parsedCellVal - txnsSum) * 100) / 100;
    if (Math.abs(diff) <= 1) {
      totalToDisplay = txnsSum;
    } else if (Math.abs(diff) > 1) {
      items.push({
        name: "Rounding adjustment",
        amount: diff,
      });
      totalToDisplay = parsedCellVal;
    }
  }

  return {
    title: categoryName,
    period: periodLabel,
    total: totalToDisplay,
    items,
    sections: null,
  };
}

/**
 * Adapts the PMA `/api/pma/expenses` payload into the `outgoingsData` shape
 * consumed by `buildExpenseCategoryDeepDiveData` and `buildDeepDiveData`.
 */
export function buildPmaExpensesOutgoingsAdapter(expensesData, thousandsSeparator = ",") {
  if (!expensesData) return null;

  const fyConfigs = Array.isArray(expensesData.fyConfigs) ? expensesData.fyConfigs : [];
  const fyCount = Math.max(3, fyConfigs.length);
  const headers = {};
  const reconciledMonths = {};
  for (let i = 0; i < fyCount; i++) {
    const yearNum = i + 1;
    const cols = fyConfigs[i]?.monthCols || [];
    headers[yearNum] = cols.map((m) => m.label || "");
    reconciledMonths[yearNum] = cols.map((m) => Boolean(m.isReconciled));
  }

  const expenses = (expensesData.expenses || [])
    .filter((e) => e && e.isPopulated)
    .map((e) => {
      const allocations = {};
      const rawAllocations = {};
      for (let i = 0; i < fyCount; i++) {
        const yearNum = i + 1;
        const mArr = e.fyData?.[`fy${yearNum}`]?.months || [];
        allocations[yearNum] = mArr.map((m) => m.value);
        rawAllocations[yearNum] = mArr.map((m) => parseMoney(m.value, thousandsSeparator));
      }
      return {
        rowNumber: e.sheetRow,
        outgoingItemUuid: e.outgoingItemUuid || null,
        name: e.category,
        isDelivery: Boolean(e.isDelivery),
        isSystemRow: Boolean(e.isSystemRow),
        isCommissionPhasingRow: Boolean(e.isCommissionPhasingRow),
        isEmployeeCommissionRow: Boolean(e.isEmployeeCommissionRow),
        commissionExclusiveRow: Boolean(e.commissionExclusiveRow),
        hasCommissionProjected: Boolean(e.hasCommissionProjected),
        ...(e.commissionPhasingByTarget ? { commissionPhasingByTarget: e.commissionPhasingByTarget } : {}),
        allocations,
        rawAllocations,
      };
    });

  return {
    headers,
    reconciledMonths,
    expenses,
    transactionsByMonth: expensesData.transactionsByMonth || { 1: [], 2: [], 3: [] },
  };
}

/**
 * Builds DeepDivePopover payload (`title`, `period`, `total`, `sections`, `items`)
 * for the 4 Budget overview rows (`staffDel`, `staffNonDel`, `expDel`, `expNonDel`).
 */
export function buildBudgetDeepDiveData({
  ddType = undefined,
  periodLabel = undefined,
  yearIndex = 0,
  monthIndex = 0,
  cellValue = 0,
  breakdown = null,
  isRestricted = false,
} = {}) {
  if (
    ddType !== "staffDel" &&
    ddType !== "staffNonDel" &&
    ddType !== "expDel" &&
    ddType !== "expNonDel"
  ) {
    return null;
  }

  const startM =
    Math.max(0, Number(yearIndex) || 0) * 12 +
    (monthIndex === -1 ? 0 : Math.max(0, Number(monthIndex) || 0));
  const spanCount = monthIndex === -1 ? 12 : 1;

  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const clamp01 = (v) => {
    const num = Number(v);
    if (!Number.isFinite(num)) return 0;
    return Math.max(0, Math.min(1, num));
  };
  const sumSlice = (arr) => {
    if (!Array.isArray(arr) || arr.length === 0) return 0;
    let s = 0;
    const end = Math.min(arr.length, startM + spanCount);
    for (let i = startM; i < end; i++) {
      const n = Number(arr[i]);
      if (Number.isFinite(n)) s += n;
    }
    return s;
  };

  const useGpMethod = breakdown?.useGpMethod !== false;
  const targetCellVal = parseMoney(cellValue);

  if (ddType === "staffDel" || ddType === "staffNonDel") {
    if (isRestricted) return null;
    const isDel = ddType === "staffDel";
    const title = isDel ? "Delivery staff costs" : "Non-delivery staff costs";
    const applicablePct = (delPct) => {
      if (!useGpMethod) return isDel ? 0 : 1;
      const p = clamp01(delPct);
      return isDel ? p : 1 - p;
    };

    const salaries = (breakdown?.salaries || [])
      .map((s) => {
        const pct = applicablePct(s?.delPct ?? 0);
        const totalCost = sumSlice(s?.months);
        const amount = round2(totalCost * pct);
        return {
          name: String(s?.name || "").trim() || "Unnamed employee",
          role: "",
          staffKind: "employee",
          amount,
          totalCost: round2(totalCost),
          pct,
        };
      })
      .filter((x) => Math.abs(x.amount) >= 0.01)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const salTotal = round2(salaries.reduce((s, x) => s + x.amount, 0));

    let eaTotal = 0;
    if (breakdown?.employmentAllowance) {
      eaTotal =
        !useGpMethod && !isDel
          ? round2(sumSlice(breakdown.employmentAllowance.del) + sumSlice(breakdown.employmentAllowance.nonDel))
          : round2(sumSlice(isDel ? breakdown.employmentAllowance.del : breakdown.employmentAllowance.nonDel));
    }

    let divTotal = 0;
    if (breakdown?.dividends) {
      const divPct = applicablePct(breakdown.dividends.delPct ?? 0.5);
      divTotal = round2(sumSlice(breakdown.dividends.months) * divPct);
    }

    const contractors = (breakdown?.contractors || [])
      .map((c) => {
        const pct = applicablePct(c?.delPct ?? 1);
        const totalCost = sumSlice(c?.months);
        const amount = round2(totalCost * pct);
        return {
          name: String(c?.name || "").trim() || "Unnamed contractor",
          role: "",
          staffKind: "contractor",
          amount,
          totalCost: round2(totalCost),
          pct,
        };
      })
      .filter((x) => Math.abs(x.amount) >= 0.01)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    if (isDel && useGpMethod && Array.isArray(breakdown?.directCosts)) {
      for (const dc of breakdown.directCosts) {
        const amount = round2(sumSlice(dc?.months));
        if (Math.abs(amount) >= 0.01) {
          contractors.push({
            name: String(dc?.name || "").trim() || "Other direct costs",
            isJobDirectCost: true,
            role: "",
            detail: dc?.detail || "",
            amount,
            totalCost: amount,
            pct: 1,
          });
        }
      }
    }
    const conTotal = round2(contractors.reduce((s, x) => s + x.amount, 0));

    let cosTotal = 0;
    if (breakdown?.makingUpCos) {
      const cosPct = applicablePct(breakdown.makingUpCos.delPct ?? 1);
      cosTotal = round2(sumSlice(breakdown.makingUpCos.months) * cosPct);
    }

    let psTotal = 0;
    if (breakdown?.profitShare) {
      psTotal =
        !useGpMethod && !isDel
          ? round2(sumSlice(breakdown.profitShare.del) + sumSlice(breakdown.profitShare.nonDel))
          : round2(sumSlice(isDel ? breakdown.profitShare.del : breakdown.profitShare.nonDel));
    }

    let psReleaseTotal = 0;
    if (breakdown?.profitShareRelease) {
      psReleaseTotal =
        !useGpMethod && !isDel
          ? round2(sumSlice(breakdown.profitShareRelease.del) + sumSlice(breakdown.profitShareRelease.nonDel))
          : round2(sumSlice(isDel ? breakdown.profitShareRelease.del : breakdown.profitShareRelease.nonDel));
    }

    const sections = [];
    if (Math.abs(salTotal) >= 0.01) {
      sections.push({
        key: "salaries",
        title: "Salaries",
        amount: salTotal,
        isAccordion: true,
        items: salaries,
      });
    }
    if (Math.abs(eaTotal) >= 0.01) {
      sections.push({
        key: "employmentAllowance",
        title: "Employment allowance",
        amount: -eaTotal,
        isAccordion: false,
        items: [],
      });
    }
    if (Math.abs(divTotal) >= 0.01) {
      sections.push({
        key: "dividends",
        title: "Dividends as salary",
        amount: divTotal,
        isAccordion: false,
        items: [],
      });
    }
    if (Math.abs(conTotal) >= 0.01) {
      sections.push({
        key: "contractors",
        title: "Contractors",
        amount: conTotal,
        isAccordion: true,
        items: contractors,
      });
    }
    if (Math.abs(cosTotal) >= 0.01) {
      sections.push({
        key: "cos",
        title: "Making up CoS",
        amount: cosTotal,
        isAccordion: false,
        items: [],
      });
    }
    if (Math.abs(psTotal) >= 0.01) {
      sections.push({
        key: "profitShare",
        title: "Profit share",
        amount: psTotal,
        isAccordion: false,
        items: [],
      });
    }
    if (Math.abs(psReleaseTotal) >= 0.01) {
      sections.push({
        key: "profitShareRelease",
        title: "Profit share accrual release",
        amount: -psReleaseTotal,
        isAccordion: false,
        items: [],
      });
    }

    const calculatedTotal = round2(salTotal - eaTotal + divTotal + conTotal + cosTotal + psTotal - psReleaseTotal);
    const drift = round2(targetCellVal - calculatedTotal);
    const hasDriftAdj = Math.abs(drift) > 2;
    if (hasDriftAdj) {
      sections.push({
        key: "roundingAdj",
        title: "Rounding adjustment",
        amount: drift,
        isAdjustment: true,
      });
    }

    return {
      title,
      period: periodLabel,
      total: resolvePopoverTotal_(targetCellVal, calculatedTotal, hasDriftAdj, sections.length > 0),
      sections,
      items: [],
    };
  }

  // expDel / expNonDel
  const isDel = ddType === "expDel";
  const title = isDel ? "Delivery expenses" : "Non-delivery expenses";
  const applicablePct = (delPct) => {
    if (!useGpMethod) return isDel ? 0 : 1;
    const p = clamp01(delPct);
    return isDel ? p : 1 - p;
  };

  const items = (breakdown?.expenses || [])
    .map((e) => {
      const amount =
        Array.isArray(e?.del) && Array.isArray(e?.nonDel)
          ? round2(
              !useGpMethod && !isDel
                ? sumSlice(e?.months)
                : useGpMethod
                  ? sumSlice(isDel ? e.del : e.nonDel)
                  : 0
            )
          : round2(sumSlice(e?.months) * applicablePct(e?.delPct ?? 0));
      return {
        name: String(e?.name || "").trim() || "Unnamed expense",
        detail: "",
        amount,
      };
    })
    .filter((x) => Math.abs(x.amount) >= 0.01);

  if (
    !useGpMethod &&
    !isDel &&
    !breakdown?.isIncomeMode &&
    breakdown?.directCostsMode !== "Contractors" &&
    Array.isArray(breakdown?.directCosts)
  ) {
    for (const dc of breakdown.directCosts) {
      const amount = round2(sumSlice(dc?.months));
      if (Math.abs(amount) >= 0.01) {
        items.push({
          name: String(dc?.name || "").trim() || "Other direct costs",
          detail: dc?.detail || "",
          amount,
        });
      }
    }
  }

  items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const totalExp = round2(items.reduce((s, x) => s + x.amount, 0));
  const drift = round2(targetCellVal - totalExp);
  const hasDriftAdj = Math.abs(drift) > 2;
  if (hasDriftAdj) {
    items.push({
      name: "Rounding adjustment",
      amount: drift,
    });
  }

  return {
    title,
    period: periodLabel,
    total: resolvePopoverTotal_(targetCellVal, totalExp, hasDriftAdj, items.length > 0),
    items,
    sections: null,
  };
}

/**
 * mutateFYDataForScenarios
 * Direct algebraic resolution engine ported from client-GAS-scripts/WebApp.html (lines 14512-14910)
 */
export function mutateFYDataForScenarios(activeYear, scenariosConfig = {}) {
  if (!activeYear || !activeYear.rows) return null;
  const yearData = JSON.parse(JSON.stringify(activeYear));
  const rows = yearData.rows;
  const headerMonths = yearData.headerMonths || yearData.months || [];

  const ccySymbol = scenariosConfig.currencySymbol || yearData.currencySymbol || getCurrencySymbol();
  const ccySep = scenariosConfig.thousandsSeparator || yearData.thousandsSeparator || getThousandsSeparator();
  const formatCurrency = (num) => (num === 0 ? `${ccySymbol}0` : formatMoney(num, 0, ccySymbol, ccySep));
  const formatPercent = (num) => Math.round(num * 100) + "%";

  const monthDates = [];
  for (let m = 0; m < 12; m++) {
    const str = headerMonths[m] || "";
    const ukDate = String(str).match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (ukDate) {
      monthDates[m] = new Date(parseInt(ukDate[3], 10), parseInt(ukDate[2], 10) - 1, parseInt(ukDate[1], 10));
    } else {
      const shortDate = String(str).match(/^([a-zA-Z]{3})[\s\-](\d{2,4})$/);
      if (shortDate) {
        const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
        const mi = months[shortDate[1].toLowerCase()];
        let yr = parseInt(shortDate[2], 10);
        if (yr < 100) yr += 2000;
        monthDates[m] = new Date(yr, mi, 1);
      } else {
        const d = new Date(str);
        monthDates[m] = isNaN(d.getTime()) ? null : d;
      }
    }
  }

  const confirmedJobs = scenariosConfig.confirmedJobs || new Set();
  const disabledJobs = scenariosConfig.disabledJobs || new Set();
  const hasPipelineToggles = confirmedJobs.size > 0 || disabledJobs.size > 0;
  const adjs = scenariosConfig.adjs || { rev: Array(12).fill(0), delStaff: Array(12).fill(0), passthrough: Array(12).fill(0), delExp: Array(12).fill(0), nonDelStaff: Array(12).fill(0), nonDelExp: Array(12).fill(0), nbChecked: Array(12).fill(true) };
  const jobsList = scenariosConfig.jobs || [];
  const outgoingsMeta = scenariosConfig.outgoingsMeta || {};
  const nbtofind = scenariosConfig.nbtofind || {};
  const yearIdx = scenariosConfig.yearIndex !== undefined ? scenariosConfig.yearIndex : 2;
  const outIdx = yearIdx - 1;

  // Historical Year 0 is read-only and has no Outgoings model (outIdx < 0)
  if (yearIdx === 0 || outIdx < 0) {
    yearData.scenarioMeta = {
      mCos: new Array(12).fill(0),
      psDel: new Array(12).fill(0),
      psNonDel: new Array(12).fill(0),
      adjDelStaff: new Array(12).fill(0),
      adjNonDelStaff: new Array(12).fill(0),
      adjDelExp: new Array(12).fill(0),
      adjNonDelExp: new Array(12).fill(0),
      adjRev: new Array(12).fill(0),
      commDelStaff: new Array(12).fill(0),
      commNonDelStaff: new Array(12).fill(0),
      commDelExp: new Array(12).fill(0),
      commNonDelExp: new Array(12).fill(0),
      commEmpDelStaff: new Array(12).fill(0),
      commEmpNonDelStaff: new Array(12).fill(0),
      commEaDelStaff: new Array(12).fill(0),
      commEaNonDelStaff: new Array(12).fill(0),
      commExpByCategoryDel: Array.from({ length: 12 }, () => ({})),
      commExpByCategoryNonDel: Array.from({ length: 12 }, () => ({})),
      commContractorByNameDel: Array.from({ length: 12 }, () => ({})),
      commContractorByNameNonDel: Array.from({ length: 12 }, () => ({})),
    };
    return yearData;
  }

  // Determine mode and directCostsMode
  const row12Label = String(rows[12]?.label || "").toLowerCase();
  const modeStr = String(
    scenariosConfig.mode ||
    outgoingsMeta.mode ||
    nbtofind.mode ||
    (String(rows[8]?.label || rows[3]?.label || "").toLowerCase().includes("income") ? "Income" : "Revenue")
  ).trim().toLowerCase();
  const isRevMode = modeStr !== "income";
  const isNoGrossProfitMode =
    String(rows[10]?.label || "").trim().toLowerCase().includes("hide from here") ||
    String(rows[25]?.label || "").trim().toLowerCase() === "total outgoings";
  const rawDcMode = String(
    scenariosConfig.directCostsMode ||
    outgoingsMeta.directCostsMode ||
    nbtofind.directCostsMode ||
    (row12Label.includes("pass-through") ? "Pass-through" : "Contractors")
  ).trim();
  const directCostsMode = !isRevMode ? "Pass-through" : rawDcMode === "Pass-through" ? "Pass-through" : "Contractors";
  const dualFlags = resolveScenarioDualFlags(scenariosConfig, { outgoingsMeta, nbtofind }, isRevMode);
  const otherExpDelRowIdx = String(rows[12]?.label || "").toLowerCase().includes("other expenses") ? 12 : 13;
  const effectiveSplitEnabled = scenariosConfig?.splitEnabled !== undefined ? Boolean(scenariosConfig.splitEnabled) : true;
  const effectiveSpreadMethod = scenariosConfig?.revenueSpreadMethod || outgoingsMeta?.revenueSpreadMethod || "EvenByMonth";

  const baseNbContrDCArr = new Array(12).fill(0), baseNbPtDCArr = new Array(12).fill(0), baseNbDCArr = new Array(12).fill(0);
  if (yearIdx > 0 && nbtofind?.directCosts) {
    for (let m = 0; m < 12; m++) {
      const nbD = resolveNbMonthlyDualDirectCosts(nbtofind, yearIdx, m, dualFlags, ccySep);
      baseNbContrDCArr[m] = nbD.contrNbDc;
      baseNbPtDCArr[m] = nbD.ptNbDc;
      baseNbDCArr[m] = nbD.totalNbDc;
    }
  }
  let sumDeltaConfRev = 0, sumDeltaPipeRev = 0, sumDeltaNB = 0, sumDeltaContrDC = 0, sumDeltaPtDC = 0, sumDeltaDelStaff = 0, sumDeltaDelExp = 0, sumDeltaNonDelStaff = 0, sumDeltaNonDelExp = 0;

  const scenarioMeta = {
    mCos: new Array(12).fill(0),
    mCosDel: new Array(12).fill(0),
    mCosNonDel: new Array(12).fill(0),
    psDel: new Array(12).fill(0),
    psNonDel: new Array(12).fill(0),
    adjDelStaff: new Array(12).fill(0),
    adjNonDelStaff: new Array(12).fill(0),
    adjDelExp: new Array(12).fill(0),
    adjPassthrough: new Array(12).fill(0),
    exactAdjPassthrough: new Array(12).fill(0),
    adjNonDelExp: new Array(12).fill(0),
    adjRev: new Array(12).fill(0),
    // Auto-calculated pipeline commission deltas
    commDelStaff: new Array(12).fill(0),
    commNonDelStaff: new Array(12).fill(0),
    commDelExp: new Array(12).fill(0),
    commNonDelExp: new Array(12).fill(0),
    commEmpDelStaff: new Array(12).fill(0),
    commEmpNonDelStaff: new Array(12).fill(0),
    commEaDelStaff: new Array(12).fill(0),
    commEaNonDelStaff: new Array(12).fill(0),
    commExpByCategoryDel: Array.from({ length: 12 }, () => ({})),
    commExpByCategoryNonDel: Array.from({ length: 12 }, () => ({})),
    commContractorByNameDel: Array.from({ length: 12 }, () => ({})),
    commContractorByNameNonDel: Array.from({ length: 12 }, () => ({})),
    // Cash Runway decomposition metadata (used by scenarioCashRunwayHelper.js)
    hasCashDecomposition: true,
    mode: isRevMode ? "Revenue" : "Income",
    directCostsMode,
    isNoGrossProfitMode,
    exactAdjDelExp: new Array(12).fill(0),
    exactAdjNonDelExp: new Array(12).fill(0),
    confirmedJobsGrossRev: new Array(12).fill(0),
    confirmedJobsWeightedRev: new Array(12).fill(0),
    disabledJobsWeightedRev: new Array(12).fill(0),
    basePipeRev: new Array(12).fill(0),
    baseNbRev: new Array(12).fill(0),
    activeNbRev: new Array(12).fill(0),
    confirmedJobsGrossDC: new Array(12).fill(0),
    confirmedJobsWeightedDC: new Array(12).fill(0),
    disabledJobsWeightedDC: new Array(12).fill(0),
    basePipeDC: new Array(12).fill(0),
    baseNbDC: new Array(12).fill(0),
    activeNbDC: new Array(12).fill(0),
    // Gross cash streams (separated Revenue & Direct Costs even when P&L is Income mode, plus job VAT tracking)
    cashConfirmedJobsGrossRev: new Array(12).fill(0),
    cashConfirmedJobsWeightedRev: new Array(12).fill(0),
    cashDisabledJobsWeightedRev: new Array(12).fill(0),
    cashConfirmedJobsVatRev: new Array(12).fill(0),
    cashConfirmedJobsWeightedVatRev: new Array(12).fill(0),
    cashDisabledJobsWeightedVatRev: new Array(12).fill(0),
    cashConfirmedJobsGrossDC: new Array(12).fill(0),
    cashConfirmedJobsWeightedDC: new Array(12).fill(0),
    cashDisabledJobsWeightedDC: new Array(12).fill(0),
    cashConfirmedJobsVatDC: new Array(12).fill(0),
    cashConfirmedJobsWeightedVatDC: new Array(12).fill(0),
    cashDisabledJobsWeightedVatDC: new Array(12).fill(0),
    cashBaseNbGrossRev: new Array(12).fill(0),
    cashActiveNbGrossRev: new Array(12).fill(0),
    cashBaseNbDC: new Array(12).fill(0),
    cashActiveNbDC: new Array(12).fill(0),
    deltaMCos: new Array(12).fill(0),
    deltaProfitShare: new Array(12).fill(0),
    outgoingsSolveBase: new Array(12).fill(null),
    outgoingsSolveBaseConf: new Array(12).fill(null),
  };

  const isSeniorRestricted = Boolean(scenariosConfig?.isSenior);
  const isSourceRowRedacted = (rIdx, colM = null) => {
    const row = activeYear.rows?.[rIdx];
    if (!row || row.label === "Hide") return false;
    if (colM === null || colM === 12) {
      return row.totalVal === "—" || (row.totalMath === null && (row.totalVal === "" || row.totalVal === "—"));
    }
    const mv = row.monthlyValues?.[colM];
    const mm = row.monthlyMath?.[colM];
    return mv === "—" || (mm === null && (mv === undefined || mv === "" || mv === "—"));
  };

  const monthYms = Array.from({ length: 12 }, (_, m) => normalizeHeaderMonthToYm(headerMonths[m]));
  const commEval = evaluateScenarioCommissionsDeltas({
    jobs: jobsList,
    confirmedJobs,
    disabledJobs,
    scenarioCommissions: scenariosConfig.scenarioCommissions || null,
  });

  for (let m = 0; m <= 12; m++) {
    const isTotalCol = m === 12;

    const getExactVal = (rIdx) => {
      const row = activeYear.rows[rIdx];
      if (!row) return 0;
      if (isTotalCol) {
        return typeof row.totalMath === "number" ? row.totalMath : parseMoney(row.totalVal, ccySep);
      }
      const rawNum = row.monthlyMath?.[m];
      return typeof rawNum === "number" ? rawNum : parseMoney(row.monthlyValues?.[m], ccySep);
    };

    const getVisualVal = (rIdx) => {
      const row = activeYear.rows[rIdx];
      if (!row) return 0;
      if (isTotalCol) return parseMoney(row.totalVal, ccySep);
      return parseMoney(row.monthlyValues?.[m], ccySep);
    };

    const getOldVal = getExactVal;

    let deltaConfRev = 0, deltaPipeRev = 0, deltaNB = 0, deltaContrDC = 0, deltaPtDC = 0, adjDelStaff = 0, adjDelExp = 0, adjNonDelStaff = 0, adjNonDelExp = 0;
    if (!isTotalCol) {
      let exactPipeRevDeduction = 0, exactAssumedConfRev = 0, exactContrDed = 0, exactPtDed = 0, exactAssumedConfContrAdd = 0, exactAssumedConfPtAdd = 0;
      let exactConfirmedPipeWeightedRev = 0, exactDisabledPipeWeightedRev = 0, exactConfirmedPipeGrossPnlDC = 0, exactConfirmedPipeWeightedPnlDC = 0, exactTotalPipeContrDC = 0, exactTotalPipePtDC = 0;
      let cashConfirmedPipeGrossRev = 0, cashConfirmedPipeWeightedRev = 0, cashDisabledPipeWeightedRev = 0, cashConfirmedPipeVatRev = 0, cashConfirmedPipeWeightedVatRev = 0, cashDisabledPipeWeightedVatRev = 0;
      let cashConfirmedPipeGrossDC = 0, cashConfirmedPipeWeightedDC = 0, cashDisabledPipeWeightedDC = 0, cashConfirmedPipeVatDC = 0, cashConfirmedPipeWeightedVatDC = 0, cashDisabledPipeWeightedVatDC = 0;
      let hasActivePipeJobs = false;
      jobsList.forEach((job) => {
        const pId = Number(job.parentId !== undefined ? job.parentId : (job.rowNumber - 2));
        const isConfirmed = confirmedJobs.has(pId) || confirmedJobs.has(job.id) || (job.jobUuid && confirmedJobs.has(job.jobUuid));
        const isUnchecked = disabledJobs.has(pId) || disabledJobs.has(job.id) || (job.jobUuid && disabledJobs.has(job.jobUuid));
        if (!monthDates[m]) return;
        const jobRevMonthWeighted = PulseMath.calcMonthly(job, monthDates[m], "revenue", !isRevMode, false, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags);
        const jobContrW = dualFlags.useContr ? PulseMath.calcMonthly(job, monthDates[m], "contractorCosts", !isRevMode, false, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags) : 0;
        const jobPtW = dualFlags.usePt ? PulseMath.calcMonthly(job, monthDates[m], "passthroughCosts", !isRevMode, false, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags) : 0;
        const jobPnlDcW = jobContrW + (isRevMode ? jobPtW : 0);
        const rawGrossRevWeighted = isRevMode ? jobRevMonthWeighted : PulseMath.calcMonthly(job, monthDates[m], "revenue", false, false, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags);
        const rawGrossDcWeighted = jobContrW + jobPtW;
        const jobVatYes = String(job.vat ?? "Yes").trim().toLowerCase() !== "no";
        exactTotalPipeContrDC += jobContrW;
        exactTotalPipePtDC += jobPtW;
        if (isConfirmed || isUnchecked) exactPipeRevDeduction += jobRevMonthWeighted;
        else if (Math.abs(jobRevMonthWeighted) >= 0.001) hasActivePipeJobs = true;
        if (isConfirmed) {
          const grossRevMonth = PulseMath.calcMonthly(job, monthDates[m], "revenue", !isRevMode, true, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags);
          const grossContrM = dualFlags.useContr ? PulseMath.calcMonthly(job, monthDates[m], "contractorCosts", !isRevMode, true, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags) : 0;
          const grossPtM = dualFlags.usePt ? PulseMath.calcMonthly(job, monthDates[m], "passthroughCosts", !isRevMode, true, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags) : 0;
          const grossPnlDcM = grossContrM + (isRevMode ? grossPtM : 0);
          const grossCashDcM = grossContrM + grossPtM;
          const rawGrossRev100 = isRevMode ? grossRevMonth : PulseMath.calcMonthly(job, monthDates[m], "revenue", false, true, effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlags);
          exactAssumedConfRev += grossRevMonth; exactConfirmedPipeWeightedRev += jobRevMonthWeighted;
          cashConfirmedPipeGrossRev += rawGrossRev100; cashConfirmedPipeWeightedRev += rawGrossRevWeighted;
          cashConfirmedPipeGrossDC += grossCashDcM; cashConfirmedPipeWeightedDC += rawGrossDcWeighted;
          if (jobVatYes) { cashConfirmedPipeVatRev += rawGrossRev100; cashConfirmedPipeWeightedVatRev += rawGrossRevWeighted; cashConfirmedPipeVatDC += grossCashDcM; cashConfirmedPipeWeightedVatDC += rawGrossDcWeighted; }
          exactAssumedConfContrAdd += grossContrM - jobContrW;
          exactAssumedConfPtAdd += isRevMode ? (grossPtM - jobPtW) : 0;
          exactConfirmedPipeGrossPnlDC += grossPnlDcM; exactConfirmedPipeWeightedPnlDC += jobPnlDcW;
        } else if (isUnchecked) {
          exactDisabledPipeWeightedRev += jobRevMonthWeighted; cashDisabledPipeWeightedRev += rawGrossRevWeighted;
          cashDisabledPipeWeightedDC += rawGrossDcWeighted;
          if (jobVatYes) { cashDisabledPipeWeightedVatRev += rawGrossRevWeighted; cashDisabledPipeWeightedVatDC += rawGrossDcWeighted; }
          exactContrDed += jobContrW;
          exactPtDed += isRevMode ? jobPtW : 0;
        }
      });

      const exactOldConfRev = getOldVal(3);
      const exactNewConfRev = exactOldConfRev + exactAssumedConfRev + (adjs.rev[m] || 0);

      const exactOldPipeRev = getOldVal(4);
      let exactNewPipeRev = exactOldPipeRev - exactPipeRevDeduction;
      if (hasPipelineToggles) {
        if (isRevMode && exactNewPipeRev < 0.001) {
          exactNewPipeRev = 0;
        } else if ((jobsList.length > 0 && !hasActivePipeJobs) || Math.abs(exactNewPipeRev) < 0.001) {
          exactNewPipeRev = 0;
        }
      }

      const exactOldNB = getOldVal(5);
      const exactNewNB = adjs.nbChecked[m] ? exactOldNB : 0;

      scenarioMeta.confirmedJobsGrossRev[m] = exactAssumedConfRev;
      scenarioMeta.confirmedJobsWeightedRev[m] = exactConfirmedPipeWeightedRev;
      scenarioMeta.disabledJobsWeightedRev[m] = exactDisabledPipeWeightedRev;
      scenarioMeta.basePipeRev[m] = exactOldPipeRev;
      scenarioMeta.baseNbRev[m] = exactOldNB;
      scenarioMeta.activeNbRev[m] = exactNewNB;
      scenarioMeta.confirmedJobsGrossDC[m] = exactConfirmedPipeGrossPnlDC;
      scenarioMeta.confirmedJobsWeightedDC[m] = exactConfirmedPipeWeightedPnlDC;
      scenarioMeta.disabledJobsWeightedDC[m] = exactContrDed + exactPtDed;
      scenarioMeta.basePipeDC[m] = exactTotalPipeContrDC + (isRevMode ? exactTotalPipePtDC : 0);
      const baseNbPnlDcM = baseNbContrDCArr[m] + (isRevMode ? baseNbPtDCArr[m] : 0);
      scenarioMeta.baseNbDC[m] = baseNbPnlDcM;
      scenarioMeta.activeNbDC[m] = adjs.nbChecked[m] ? baseNbPnlDcM : 0;
      scenarioMeta.cashConfirmedJobsGrossRev[m] = cashConfirmedPipeGrossRev;
      scenarioMeta.cashConfirmedJobsWeightedRev[m] = cashConfirmedPipeWeightedRev;
      scenarioMeta.cashDisabledJobsWeightedRev[m] = cashDisabledPipeWeightedRev;
      scenarioMeta.cashConfirmedJobsVatRev[m] = cashConfirmedPipeVatRev;
      scenarioMeta.cashConfirmedJobsWeightedVatRev[m] = cashConfirmedPipeWeightedVatRev;
      scenarioMeta.cashDisabledJobsWeightedVatRev[m] = cashDisabledPipeWeightedVatRev;
      scenarioMeta.cashConfirmedJobsGrossDC[m] = cashConfirmedPipeGrossDC;
      scenarioMeta.cashConfirmedJobsWeightedDC[m] = cashConfirmedPipeWeightedDC;
      scenarioMeta.cashDisabledJobsWeightedDC[m] = cashDisabledPipeWeightedDC;
      scenarioMeta.cashConfirmedJobsVatDC[m] = cashConfirmedPipeVatDC;
      scenarioMeta.cashConfirmedJobsWeightedVatDC[m] = cashConfirmedPipeWeightedVatDC;
      scenarioMeta.cashDisabledJobsWeightedVatDC[m] = cashDisabledPipeWeightedVatDC;
      const nbGrossRevM = isRevMode ? exactOldNB : (exactOldNB + baseNbDCArr[m]);
      scenarioMeta.cashBaseNbGrossRev[m] = nbGrossRevM;
      scenarioMeta.cashActiveNbGrossRev[m] = adjs.nbChecked[m] ? nbGrossRevM : 0;
      scenarioMeta.cashBaseNbDC[m] = baseNbDCArr[m];
      scenarioMeta.cashActiveNbDC[m] = adjs.nbChecked[m] ? baseNbDCArr[m] : 0;

      deltaConfRev = Math.round(exactNewConfRev) - Math.round(exactOldConfRev);
      deltaPipeRev = Math.round(exactNewPipeRev) - Math.round(exactOldPipeRev);
      deltaNB = Math.round(exactNewNB) - Math.round(exactOldNB);

      let newTotalRev = getOldVal(8) + (exactNewConfRev - exactOldConfRev) + (exactNewPipeRev - exactOldPipeRev) + (exactNewNB - exactOldNB);

      let exactOldContrDC = 0, exactNewContrDC = 0, exactOldPtDC = 0, exactNewPtDC = 0, exactPtShift = 0;
      const exactAdjPassthrough = isRevMode ? (Number(adjs.passthrough?.[m]) || 0) : 0;
      if (dualFlags.useContr) {
        exactOldContrDC = outIdx >= 0 && outgoingsMeta.directCostsAsContractors?.[outIdx] !== undefined ? parseMoney(outgoingsMeta.directCostsAsContractors[outIdx][m], ccySep) : 0;
        const nbContrDed = !adjs.nbChecked[m] ? baseNbContrDCArr[m] : 0;
        exactNewContrDC = Math.max(0, exactOldContrDC - exactContrDed - nbContrDed + exactAssumedConfContrAdd);
        if (exactNewContrDC < 0.001) exactNewContrDC = 0;
        deltaContrDC = Math.round(exactNewContrDC) - Math.round(exactOldContrDC);
      }
      if (isRevMode && (dualFlags.usePt || Math.abs(exactAdjPassthrough) >= 0.001)) {
        const nbPtDed = !adjs.nbChecked[m] ? baseNbPtDCArr[m] : 0;
        exactPtShift = -exactPtDed - nbPtDed + exactAssumedConfPtAdd + exactAdjPassthrough;
        if (isNoGrossProfitMode) {
          deltaPtDC = Math.round(exactPtShift);
        } else {
          exactOldPtDC = rows[12]?.label === "Hide" ? 0 : getOldVal(12);
          exactNewPtDC = Math.max(0, exactOldPtDC + exactPtShift);
          if (exactNewPtDC < 0.001) exactNewPtDC = 0;
          deltaPtDC = Math.round(exactNewPtDC) - Math.round(exactOldPtDC);
        }
      }
      scenarioMeta.adjPassthrough[m] = Math.round(exactAdjPassthrough * 100) / 100;
      scenarioMeta.exactAdjPassthrough[m] = exactAdjPassthrough;

      let adjDelStaffRaw = Number(adjs.delStaff?.[m]) || 0;
      let adjNonDelStaffRaw = Number(adjs.nonDelStaff?.[m]) || 0;
      let exactAdjDelExp = adjs.delExp[m] || 0;
      let exactAdjNonDelExp = adjs.nonDelExp[m] || 0;

      const ym = monthYms[m] || "";
      const commDelStaffRaw = ym ? (Number(commEval.pnlDelStaffByYm[ym]) || 0) : 0;
      const commNonDelStaffRaw = ym ? (Number(commEval.pnlNonDelStaffByYm[ym]) || 0) : 0;
      const commDelExpRaw = ym ? (Number(commEval.pnlDelExpByYm[ym]) || 0) : 0;
      const commNonDelExpRaw = ym ? (Number(commEval.pnlNonDelExpByYm[ym]) || 0) : 0;

      scenarioMeta.commDelStaff[m] = commDelStaffRaw;
      scenarioMeta.commNonDelStaff[m] = commNonDelStaffRaw;
      scenarioMeta.commDelExp[m] = commDelExpRaw;
      scenarioMeta.commNonDelExp[m] = commNonDelExpRaw;
      scenarioMeta.commEmpDelStaff[m] = ym ? (Number(commEval.empDelStaffByYm[ym]) || 0) : 0;
      scenarioMeta.commEmpNonDelStaff[m] = ym ? (Number(commEval.empNonDelStaffByYm[ym]) || 0) : 0;
      scenarioMeta.commEaDelStaff[m] = ym ? (Number(commEval.empEaDelByYm[ym]) || 0) : 0;
      scenarioMeta.commEaNonDelStaff[m] = ym ? (Number(commEval.empEaNonDelByYm[ym]) || 0) : 0;
      scenarioMeta.commExpByCategoryDel[m] = ym && commEval.expByCategoryDelByYm[ym] ? { ...commEval.expByCategoryDelByYm[ym] } : {};
      scenarioMeta.commExpByCategoryNonDel[m] = ym && commEval.expByCategoryNonDelByYm[ym] ? { ...commEval.expByCategoryNonDelByYm[ym] } : {};
      scenarioMeta.commContractorByNameDel[m] = ym && commEval.contractorByNameDelByYm[ym] ? { ...commEval.contractorByNameDelByYm[ym] } : {};
      scenarioMeta.commContractorByNameNonDel[m] = ym && commEval.contractorByNameNonDelByYm[ym] ? { ...commEval.contractorByNameNonDelByYm[ym] } : {};

      adjDelExp = Math.round(exactAdjDelExp + commDelExpRaw);
      adjNonDelExp = Math.round(exactAdjNonDelExp + commNonDelExpRaw);

      let salaryDel = 0, salaryNonDel = 0;
      if (outIdx >= 0 && outgoingsMeta.salariesDel && outgoingsMeta.salariesDel[outIdx]) {
        salaryDel = parseMoney(outgoingsMeta.salariesDel[outIdx][m], ccySep);
      }
      if (outIdx >= 0 && outgoingsMeta.salariesNonDel && outgoingsMeta.salariesNonDel[outIdx]) {
        salaryNonDel = parseMoney(outgoingsMeta.salariesNonDel[outIdx][m], ccySep);
      }

      let baseM = 0, basePS_del = 0, basePS_nonDel = 0, forceZeroM = false;
      let M_tgt = outgoingsMeta.makingUpCosPct || 0;

      if (outIdx >= 0 && outgoingsMeta.makingUpCosBase && outgoingsMeta.makingUpCosBase[outIdx]) {
        baseM = parseMoney(outgoingsMeta.makingUpCosBase[outIdx][m], ccySep);
      }
      if (outIdx >= 0 && outgoingsMeta.profitShareBaseDel && outgoingsMeta.profitShareBaseDel[outIdx]) {
        basePS_del = parseMoney(outgoingsMeta.profitShareBaseDel[outIdx][m], ccySep);
      }
      if (outIdx >= 0 && outgoingsMeta.profitShareBaseNonDel && outgoingsMeta.profitShareBaseNonDel[outIdx]) {
        basePS_nonDel = parseMoney(outgoingsMeta.profitShareBaseNonDel[outIdx][m], ccySep);
      }
      if (outIdx >= 0 && outgoingsMeta.makingUpCosHardZero && outgoingsMeta.makingUpCosHardZero[outIdx]) {
        if (outgoingsMeta.makingUpCosHardZero[outIdx][m] === true) forceZeroM = true;
      }

      let p = 0;
      const psSwitch = String(scenariosConfig.profitShareSwitch || outgoingsMeta.profitShareSwitch || "").trim().toLowerCase();
      if (psSwitch && psSwitch !== "none" && psSwitch !== "no") {
        p = scenariosConfig.profitSharePct !== undefined ? scenariosConfig.profitSharePct : (outgoingsMeta.profitSharePct || 0);
      }
      const del111 =
        outgoingsMeta.makingUpCosDeliveryPct !== undefined && Number.isFinite(Number(outgoingsMeta.makingUpCosDeliveryPct))
          ? Math.max(0, Math.min(1, Number(outgoingsMeta.makingUpCosDeliveryPct)))
          : 1;

      const preRatio = outIdx >= 0 ? outgoingsMeta.salaryDelRatio?.[outIdx]?.[m] : undefined;
      const hasPreRatio = typeof preRatio === "number" && Number.isFinite(preRatio);
      const totalSalaries = salaryDel + salaryNonDel;
      const commEmpDelNet = (scenarioMeta.commEmpDelStaff[m] || 0) + (scenarioMeta.commEaDelStaff[m] || 0);
      const commEmpNonDelNet = (scenarioMeta.commEmpNonDelStaff[m] || 0) + (scenarioMeta.commEaNonDelStaff[m] || 0);
      const hasUnredactedSalaryArrays =
        !isSeniorRestricted &&
        outIdx >= 0 &&
        Array.isArray(outgoingsMeta.salariesDel?.[outIdx]) &&
        Array.isArray(outgoingsMeta.salariesNonDel?.[outIdx]);
      let hasSalaries = hasPreRatio || totalSalaries > 0;
      let d = hasPreRatio ? preRatio : (totalSalaries > 0 ? (salaryDel / totalSalaries) : 0);
      if (hasUnredactedSalaryArrays && (Math.abs(commEmpDelNet) > 1e-6 || Math.abs(commEmpNonDelNet) > 1e-6)) {
        const effSalDel = Math.max(0, salaryDel + commEmpDelNet);
        const effSalNonDel = Math.max(0, salaryNonDel + commEmpNonDelNet);
        const effSalTot = effSalDel + effSalNonDel;
        hasSalaries = effSalTot > 0;
        d = effSalTot > 0 ? (effSalDel / effSalTot) : 0;
      }

      let hasFinancialDeltas = (
        deltaConfRev !== 0 || deltaPipeRev !== 0 || deltaNB !== 0 || deltaContrDC !== 0 || deltaPtDC !== 0 ||
        adjDelStaffRaw !== 0 || adjNonDelStaffRaw !== 0 || commDelStaffRaw !== 0 || commNonDelStaffRaw !== 0 ||
        adjDelExp !== 0 || adjNonDelExp !== 0 || commDelExpRaw !== 0 || commNonDelExpRaw !== 0
      );

      let M = 0, B = 0, B_del = 0, B_nonDel = 0;

      if (isNoGrossProfitMode) {
        // KeyInfo!B16 = "No": Outgoings!G122 = G6+G9+G113+G118+G234 rolled into Row 22 (Staff costs),
        // expenses + PT DC rolled into Row 23 (Other expenses), Row 25 = Total outgoings.
        const dcInExpDelta = isRevMode ? exactPtShift : 0;
        const dcInStaffDelta = exactNewContrDC - exactOldContrDC;
        const row22Masked = isSeniorRestricted || isSourceRowRedacted(22, m);
        const derivedStaffTotal = row22Masked
          ? (isSourceRowRedacted(25, m) ? null : (getOldVal(25) - getOldVal(23)))
          : getOldVal(22);

        if (derivedStaffTotal === null) {
          M = baseM;
          B_del = basePS_del;
          B_nonDel = basePS_nonDel;
          B = B_del + B_nonDel;
        } else {
          const trueStaffTotal = (derivedStaffTotal - baseM - basePS_del - basePS_nonDel) + dcInStaffDelta + adjDelStaffRaw + adjNonDelStaffRaw + commDelStaffRaw + commNonDelStaffRaw;
          const newOtherExpTotal = getOldVal(23) + exactAdjDelExp + exactAdjNonDelExp + commDelExpRaw + commNonDelExpRaw + dcInExpDelta;
          const pBaseNoGP = newTotalRev - trueStaffTotal - newOtherExpTotal;

          if (!hasFinancialDeltas) {
            M = baseM;
            B_del = basePS_del;
            B_nonDel = basePS_nonDel;
            B = B_del + B_nonDel;
          } else if (M_tgt > 0 && !forceZeroM && derivedStaffTotal > 0 && hasSalaries && baseM >= 0) {
            // Exact incremental No-GP solve preserving baseline M when delivery costs exceed M_tgt * rev
            const revOld = getOldVal(8);
            const rawNoGpTargetShift = (newTotalRev - revOld) * M_tgt - dcInStaffDelta - dcInExpDelta - exactAdjDelExp - commDelExpRaw - adjDelStaffRaw - commDelStaffRaw;
            const denom = Math.abs(1 - p * d) < 1e-9 ? 1 : (1 - p * d);
            const baseTrueBaseCoSNoGp = Math.max(0, revOld * M_tgt - baseM - basePS_del);
            const newTargetCoSNoGp = newTotalRev * M_tgt;
            const newTrueBaseCoSNoGp = baseTrueBaseCoSNoGp + dcInStaffDelta + dcInExpDelta + adjDelStaffRaw + commDelStaffRaw + exactAdjDelExp + commDelExpRaw;
            const bTemp = (p * (pBaseNoGP - newTargetCoSNoGp + newTrueBaseCoSNoGp)) / denom;
            const mTemp = newTargetCoSNoGp - newTrueBaseCoSNoGp - (bTemp * d);
            if (mTemp < 0 || (baseM === 0 && rawNoGpTargetShift <= 0)) {
              M = 0;
              B = p * pBaseNoGP;
            } else {
              M = mTemp;
              B = bTemp;
            }
            B_del = B * d;
            B_nonDel = B * (1 - d);
          } else {
            M = 0;
            B = p * pBaseNoGP;
            B_del = B * d;
            B_nonDel = B * (1 - d);
          }
        }

        scenarioMeta.mCos[m] = Math.round(M);
        scenarioMeta.mCosDel[m] = Math.round(M);
        scenarioMeta.mCosNonDel[m] = 0;
        scenarioMeta.psDel[m] = Math.round(B_del);
        scenarioMeta.psNonDel[m] = Math.round(B_nonDel);
        scenarioMeta.adjDelStaff[m] = adjDelStaffRaw;
        scenarioMeta.adjNonDelStaff[m] = adjNonDelStaffRaw;
        scenarioMeta.adjDelExp[m] = Math.round(exactAdjDelExp * 100) / 100;
        scenarioMeta.adjNonDelExp[m] = Math.round(exactAdjNonDelExp * 100) / 100;
        scenarioMeta.adjRev[m] = adjs.rev[m] || 0;
        scenarioMeta.exactAdjDelExp[m] = exactAdjDelExp;
        scenarioMeta.exactAdjNonDelExp[m] = exactAdjNonDelExp;
        scenarioMeta.deltaMCos[m] = M - baseM;
        scenarioMeta.deltaProfitShare[m] = (B_del - basePS_del) + (B_nonDel - basePS_nonDel);
        const revOldNoGp = getOldVal(8);
        const baseTargetCoSNoGp = revOldNoGp * M_tgt;
        const baseTrueBaseCoSNoGp = M_tgt > 0 ? Math.max(0, baseTargetCoSNoGp - baseM - basePS_del) : 0;
        scenarioMeta.outgoingsSolveBase[m] =
          derivedStaffTotal !== null && (M_tgt !== 0 || p !== 0)
            ? {
                canSolve: true,
                isNoGp: true,
                M_tgt,
                p,
                d,
                del111: 1,
                forceZeroM,
                hasSalaries,
                baseM,
                basePS: basePS_del + basePS_nonDel,
                basePBase: revOldNoGp - (derivedStaffTotal - baseM - basePS_del - basePS_nonDel) - getOldVal(23),
                baseTargetCoS: baseTargetCoSNoGp,
                baseTrueBaseCoS: baseTrueBaseCoSNoGp,
              }
            : null;

        adjDelStaff = 0;
        adjNonDelStaff = Math.round((M - baseM) + (B - (basePS_del + basePS_nonDel)) + adjDelStaffRaw + adjNonDelStaffRaw + commDelStaffRaw + commNonDelStaffRaw) + deltaContrDC;
        adjDelExp = 0;
        adjNonDelExp = Math.round(exactAdjDelExp + exactAdjNonDelExp + commDelExpRaw + commNonDelExpRaw) + (isRevMode ? deltaPtDC : 0);
      } else {
        let newDirectCosts = isRevMode ? exactNewPtDC : 0;
        let newOtherExpDel = getOldVal(otherExpDelRowIdx) + exactAdjDelExp + commDelExpRaw;
        let newOtherExpNonDel = getOldVal(23) + exactAdjNonDelExp + commNonDelExpRaw;

        const mBaseDel = baseM * del111;
        const mBaseNonDel = baseM * (1 - del111);
        const row11Masked = isSeniorRestricted || isSourceRowRedacted(11, m);
        const row22Masked = isSeniorRestricted || isSourceRowRedacted(22, m);
        const oldStaffDel = row11Masked
          ? (isSourceRowRedacted(15, m) ? null : (getOldVal(15) - (isRevMode ? exactOldPtDC : 0) - getOldVal(otherExpDelRowIdx)))
          : getOldVal(11);
        const oldStaffNonDel = row22Masked
          ? (isSourceRowRedacted(25, m) ? null : (getOldVal(25) - getOldVal(23)))
          : getOldVal(22);

        if (oldStaffDel === null || oldStaffNonDel === null) {
          M = baseM;
          B_del = basePS_del;
          B_nonDel = basePS_nonDel;
          B = B_del + B_nonDel;
        } else {
          let trueStaffDel = (oldStaffDel - mBaseDel - basePS_del) + (exactNewContrDC - exactOldContrDC) + adjDelStaffRaw + commDelStaffRaw;
          let trueStaffNonDel = (oldStaffNonDel - mBaseNonDel - basePS_nonDel) + adjNonDelStaffRaw + commNonDelStaffRaw;

          let pBase = newTotalRev - newDirectCosts - newOtherExpDel - newOtherExpNonDel - trueStaffDel - trueStaffNonDel;

          let targetCoS = newTotalRev * M_tgt;
          let trueBaseCoS = newDirectCosts + newOtherExpDel + trueStaffDel;

          if (!hasFinancialDeltas) {
            M = baseM;
            B_del = basePS_del;
            B_nonDel = basePS_nonDel;
            B = B_del + B_nonDel;
          } else if (!hasSalaries) {
            // Outgoings!G235 = IFERROR(G234*(G6/(G6+G7))) returns 0 when G6+G7=0
            B = 0;
            B_del = 0;
            B_nonDel = 0;
            M = (M_tgt > 0 && !forceZeroM) ? Math.max(0, targetCoS - trueBaseCoS) : 0;
          } else {
            if (M_tgt > 0 && !forceZeroM) {
              let denom = 1 - (p * d);
              if (Math.abs(denom) < 1e-9) denom = 1;
              let B_temp = (p * (pBase - targetCoS + trueBaseCoS)) / denom;
              let M_temp = targetCoS - trueBaseCoS - (B_temp * d);

              if (M_temp < 0) {
                M = 0;
                B = p * pBase;
              } else {
                M = M_temp;
                B = B_temp;
              }
            } else {
              M = 0;
              B = p * pBase;
            }

            if (M < 0) M = 0;

            B_del = B * d;
            B_nonDel = B * (1 - d);
          }
        }

        const mDel = M * del111;
        const mNonDel = M * (1 - del111);
        scenarioMeta.mCos[m] = Math.round(M);
        scenarioMeta.mCosDel[m] = Math.round(mDel);
        scenarioMeta.mCosNonDel[m] = Math.round(mNonDel);
        scenarioMeta.psDel[m] = Math.round(B_del);
        scenarioMeta.psNonDel[m] = Math.round(B_nonDel);
        scenarioMeta.adjDelStaff[m] = adjDelStaffRaw;
        scenarioMeta.adjNonDelStaff[m] = adjNonDelStaffRaw;
        scenarioMeta.adjDelExp[m] = Math.round(exactAdjDelExp * 100) / 100;
        scenarioMeta.adjNonDelExp[m] = Math.round(exactAdjNonDelExp * 100) / 100;
        scenarioMeta.adjRev[m] = adjs.rev[m] || 0;
        scenarioMeta.exactAdjDelExp[m] = exactAdjDelExp;
        scenarioMeta.exactAdjNonDelExp[m] = exactAdjNonDelExp;
        scenarioMeta.deltaMCos[m] = M - baseM;
        scenarioMeta.deltaProfitShare[m] = (B_del - basePS_del) + (B_nonDel - basePS_nonDel);
        if (oldStaffDel !== null && oldStaffNonDel !== null && (M_tgt !== 0 || p !== 0)) {
          const baseOldRev = getOldVal(8);
          const baseDcCos = isRevMode ? exactOldPtDC : 0;
          const baseTrueStaffDel = oldStaffDel - mBaseDel - basePS_del;
          const baseTrueStaffNonDel = oldStaffNonDel - mBaseNonDel - basePS_nonDel;
          const baseOtherExpDel = getOldVal(otherExpDelRowIdx);
          const baseOtherExpNonDel = getOldVal(23);
          const baseSolveP = baseOldRev - baseDcCos - baseOtherExpDel - baseOtherExpNonDel - baseTrueStaffDel - baseTrueStaffNonDel;
          scenarioMeta.outgoingsSolveBase[m] = {
            canSolve: true,
            isNoGp: false,
            M_tgt,
            p,
            d,
            del111,
            forceZeroM,
            hasSalaries,
            baseM,
            basePS: basePS_del + basePS_nonDel,
            basePBase: baseSolveP,
            baseTargetCoS: baseOldRev * M_tgt,
            baseTrueBaseCoS: baseDcCos + baseOtherExpDel + baseTrueStaffDel,
          };
          const hasBaseConfArr = outIdx >= 0 && Array.isArray(outgoingsMeta.makingUpCosBaseConf?.[outIdx]);
          if (hasBaseConfArr) {
            const baseConfM = parseMoney(outgoingsMeta.makingUpCosBaseConf[outIdx][m], ccySep);
            const confDcCos = Math.max(0, baseDcCos - (isRevMode ? exactTotalPipePtDC + baseNbPtDCArr[m] : 0));
            const confTrueStaffDel = Math.max(0, baseTrueStaffDel - (exactTotalPipeContrDC + baseNbContrDCArr[m]));
            const nonConfPnlRev = exactOldPipeRev + exactOldNB;
            const baseConfRev = isRevMode ? exactOldConfRev : Math.max(0, baseOldRev - nonConfPnlRev);
            const confTrueBaseCoS = confDcCos + baseOtherExpDel + confTrueStaffDel;
            const confPBase = baseConfRev - confDcCos - baseOtherExpDel - baseOtherExpNonDel - confTrueStaffDel - baseTrueStaffNonDel;
            scenarioMeta.outgoingsSolveBaseConf[m] = {
              canSolve: true,
              isNoGp: false,
              M_tgt,
              p,
              d,
              del111,
              forceZeroM,
              hasSalaries,
              baseM: baseConfM,
              basePS: basePS_del + basePS_nonDel,
              basePBase: confPBase,
              baseTargetCoS: baseConfRev * M_tgt,
              baseTrueBaseCoS: confTrueBaseCoS,
            };
          } else {
            scenarioMeta.outgoingsSolveBaseConf[m] = null;
          }
        } else {
          scenarioMeta.outgoingsSolveBase[m] = null;
          scenarioMeta.outgoingsSolveBaseConf[m] = null;
        }

        adjDelStaff = Math.round((mDel - mBaseDel) + (B_del - basePS_del) + adjDelStaffRaw + commDelStaffRaw) + deltaContrDC;
        adjNonDelStaff = Math.round((mNonDel - mBaseNonDel) + (B_nonDel - basePS_nonDel) + adjNonDelStaffRaw + commNonDelStaffRaw);
      }
      sumDeltaConfRev += deltaConfRev; sumDeltaPipeRev += deltaPipeRev; sumDeltaNB += deltaNB;
      sumDeltaContrDC += deltaContrDC; sumDeltaPtDC += deltaPtDC;
      sumDeltaDelStaff += adjDelStaff; sumDeltaDelExp += adjDelExp; sumDeltaNonDelStaff += adjNonDelStaff; sumDeltaNonDelExp += adjNonDelExp;
    } else {
      deltaConfRev = sumDeltaConfRev; deltaPipeRev = sumDeltaPipeRev; deltaNB = sumDeltaNB;
      deltaContrDC = sumDeltaContrDC; deltaPtDC = sumDeltaPtDC;
      adjDelStaff = sumDeltaDelStaff; adjDelExp = sumDeltaDelExp; adjNonDelStaff = sumDeltaNonDelStaff; adjNonDelExp = sumDeltaNonDelExp;
    }

    const setRowCellVal = (rIdx, formattedVal, mathVal) => {
      if (!rows[rIdx]) return;
      if (isTotalCol) {
        rows[rIdx].totalVal = formattedVal;
        rows[rIdx].totalMath = mathVal;
      } else {
        if (!Array.isArray(rows[rIdx].monthlyValues)) rows[rIdx].monthlyValues = new Array(12).fill("");
        rows[rIdx].monthlyValues[m] = formattedVal;
        if (!Array.isArray(rows[rIdx].monthlyMath)) rows[rIdx].monthlyMath = new Array(12).fill(null);
        rows[rIdx].monthlyMath[m] = mathVal;
      }
    };

    const colSelector = isTotalCol ? null : m;
    const applyDelta = (rIdx, delta) => {
      if (rows[rIdx] && rows[rIdx].label !== "Hide") {
        if ((isSeniorRestricted && (rIdx === 11 || rIdx === 22)) || isSourceRowRedacted(rIdx, colSelector)) {
          setRowCellVal(rIdx, "—", null);
          return;
        }
        const curRawMv = isTotalCol ? rows[rIdx].totalVal : rows[rIdx].monthlyValues?.[m];
        if (Math.abs(delta) < 1e-6 && curRawMv !== undefined && curRawMv !== null && curRawMv !== "") {
          return;
        }
        const visualBaseline = getVisualVal(rIdx);
        let valToFormat = visualBaseline + delta;
        if (rIdx === 4) {
          if (isTotalCol) {
            const hasAnyMonthlyPipe = rows[rIdx].monthlyValues.some((v) => Math.abs(parseMoney(v, ccySep)) > 0);
            if (!hasAnyMonthlyPipe || (isRevMode && valToFormat < 0)) {
              valToFormat = 0;
            }
          } else if (isRevMode && valToFormat < 0) {
            valToFormat = 0;
          }
        }
        const newVal = formatCurrency(valToFormat);
        setRowCellVal(rIdx, newVal, valToFormat);
      }
    };

    applyDelta(3, deltaConfRev); // Confirmed Revenue
    applyDelta(4, deltaPipeRev); // Pipeline Revenue
    applyDelta(5, deltaNB); // NB to Find

    const totalDeltaRev = deltaConfRev + deltaPipeRev + deltaNB;
    applyDelta(8, totalDeltaRev); // Total Rev

    // Recalculate Margins
    const getNewVal = (rIdx) => {
      if (!rows[rIdx] || rows[rIdx].label === "Hide") return 0;
      const rawMath = isTotalCol ? rows[rIdx].totalMath : rows[rIdx].monthlyMath?.[m];
      if (typeof rawMath === "number" && Number.isFinite(rawMath)) return rawMath;
      return parseMoney(isTotalCol ? rows[rIdx].totalVal : rows[rIdx].monthlyValues[m], ccySep);
    };

    if (isNoGrossProfitMode) {
      applyDelta(22, adjNonDelStaff); // Staff costs
      applyDelta(23, adjNonDelExp); // Other expenses
      const deltaOutgoings = adjNonDelStaff + adjNonDelExp;
      applyDelta(25, deltaOutgoings); // Total outgoings
      applyDelta(29, totalDeltaRev - deltaOutgoings); // Operating Profit

      const newTotalRev = getNewVal(8);
      if (rows[31] && rows[31].label !== "Hide") {
        const newOp = getNewVal(29);
        const opSign = newTotalRev < 0 && newOp < 0 ? -1 : 1;
        const pctRatio = newTotalRev ? (newOp / newTotalRev) * opSign : 0;
        setRowCellVal(31, formatPercent(pctRatio), pctRatio);
      }
      if (rows[33] && rows[33].label !== "Hide") {
        if (isSeniorRestricted || isSourceRowRedacted(33, colSelector) || isSourceRowRedacted(22, colSelector)) {
          setRowCellVal(33, "—", null);
        } else {
          const pctRatio = newTotalRev ? getNewVal(22) / newTotalRev : 0;
          setRowCellVal(33, formatPercent(pctRatio), pctRatio);
        }
      }
    } else {
      applyDelta(11, adjDelStaff); // Staff costs delivery

      let deltaCOS = 0;
      if (isRevMode && Math.abs(deltaPtDC) >= 1 && rows[12] && rows[12].label === "Hide") {
        rows[12].label = "Direct pass-through costs";
        rows[12].monthlyValues = new Array(12).fill(formatCurrency(0));
        rows[12].monthlyMath = new Array(12).fill(0);
        rows[12].totalVal = formatCurrency(0);
        rows[12].totalMath = 0;
      }
      if (isRevMode && rows[12] && rows[12].label !== "Hide" && otherExpDelRowIdx !== 12) {
        applyDelta(12, deltaPtDC); // Pass-through costs
        applyDelta(otherExpDelRowIdx, adjDelExp); // Other expenses - delivery
        deltaCOS = deltaPtDC + adjDelStaff + adjDelExp;
      } else {
        applyDelta(otherExpDelRowIdx, adjDelExp);
        deltaCOS = adjDelStaff + adjDelExp;
      }
      applyDelta(15, deltaCOS); // Total Costs of Sale

      const deltaGP = totalDeltaRev - deltaCOS;
      applyDelta(17, deltaGP); // Gross Profit

      applyDelta(22, adjNonDelStaff); // Staff costs non-delivery
      applyDelta(23, adjNonDelExp); // Other expenses non-delivery

      const deltaOverheads = adjNonDelStaff + adjNonDelExp;
      applyDelta(25, deltaOverheads); // Total Overheads

      applyDelta(29, deltaGP - deltaOverheads); // Operating Profit

      const newTotalRev = getNewVal(8);

      if (rows[19] && rows[19].label !== "Hide") {
        const pctRatio = newTotalRev ? getNewVal(17) / newTotalRev : 0;
        setRowCellVal(19, formatPercent(pctRatio), pctRatio);
      }
      if (rows[27] && rows[27].label !== "Hide") {
        const pctRatio = newTotalRev ? getNewVal(25) / newTotalRev : 0;
        setRowCellVal(27, formatPercent(pctRatio), pctRatio);
      }
      if (rows[31] && rows[31].label !== "Hide") {
        const newOp = getNewVal(29);
        const opSign = newTotalRev < 0 && newOp < 0 ? -1 : 1;
        const pctRatio = newTotalRev ? (newOp / newTotalRev) * opSign : 0;
        setRowCellVal(31, formatPercent(pctRatio), pctRatio);
      }
      if (rows[33] && rows[33].label !== "Hide") {
        if (isSeniorRestricted || isSourceRowRedacted(33, colSelector) || isSourceRowRedacted(11, colSelector) || isSourceRowRedacted(22, colSelector)) {
          setRowCellVal(33, "—", null);
        } else {
          const pctRatio = newTotalRev ? (getNewVal(22) + getNewVal(11)) / newTotalRev : 0;
          setRowCellVal(33, formatPercent(pctRatio), pctRatio);
        }
      }
    }
  }

  yearData.scenarioMeta = scenarioMeta;
  if (activeYear?.belowOperatingProfit) {
    const readRow12 = (rIdx) =>
      Array.from({ length: 12 }, (_, m) => {
        const rawM = rows[rIdx]?.monthlyMath?.[m];
        if (typeof rawM === "number" && Number.isFinite(rawM)) return rawM;
        const mv = rows[rIdx]?.monthlyValues?.[m];
        if (mv !== undefined && mv !== null && mv !== "" && mv !== "—") {
          return parseMoney(mv, ccySep);
        }
        return 0;
      });
    yearData.belowOperatingProfit = recomputeScenarioBelowOperatingProfit(activeYear.belowOperatingProfit, {
      revenueMonths: readRow12(8),
      operatingProfitMonths: readRow12(29),
      monthStatuses: yearData.statusValues || yearData.monthStatuses,
      priorFyEffectiveRate: scenariosConfig.priorFyEffectiveRate,
    });
  }
  return yearData;
}

export function getKPIColor(valStr, t1, t2, higherBetter = true) {
  if (!valStr || !String(valStr).includes("%")) return null;
  const num = parseFloat(String(valStr).replace(/%/g, "")) / 100;
  if (isNaN(num)) return null;

  let bg = "#d9ead3"; // sage green
  if (higherBetter) {
    if (num < t2) bg = "#f4cccc"; // rose pink
    else if (num <= t1) bg = "#fce5cd"; // peach
    else bg = "#d9ead3";
  } else {
    if (num > t1) bg = "#f4cccc";
    else if (num >= t2) bg = "#d9ead3";
    else bg = "#fce5cd";
  }
  return bg;
}

/**
 * Returns true when a performance/budget row label represents "New business to find".
 */
export function isNBToFindLabel(label) {
  const norm = String(label || "").trim().toLowerCase();
  if (!norm) return false;
  return (
    norm.startsWith("new business to find") ||
    norm.startsWith("nb to find") ||
    norm === "new business" ||
    norm === "new business revenue" ||
    norm === "new business income"
  );
}

/**
 * Checks whether a client uses "New business to find" anywhere in their performance data
 * (Year 0 + FY1–FY3). Returns boolean when determinable, or null when data is unavailable.
 */
export function hasNBToFindInPerformance(performanceData) {
  if (!performanceData) return null;
  if (typeof performanceData.hasNBToFind === "boolean") {
    return performanceData.hasNBToFind;
  }

  const years = performanceData.years;
  if (!Array.isArray(years) || years.length === 0) return null;

  const thousandsSeparator = performanceData.thousandsSeparator || ",";
  const isNonZeroValue = (raw) => {
    if (typeof raw === "number") return Number.isFinite(raw) && Math.abs(raw) >= 0.005;
    if (raw === undefined || raw === null) return false;
    const str = String(raw).trim();
    if (!str) return false;
    return Math.abs(parseMoney(str, thousandsSeparator)) >= 0.005;
  };

  for (const yr of years) {
    const rows = yr?.rows;
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const nbRow = isNBToFindLabel(rows[5]?.label)
      ? rows[5]
      : rows.find((r) => isNBToFindLabel(r?.label));
    if (!nbRow) continue;

    if (Array.isArray(nbRow.monthlyMath) && nbRow.monthlyMath.some(isNonZeroValue)) return true;
    if (Array.isArray(nbRow.monthlyValues) && nbRow.monthlyValues.some(isNonZeroValue)) return true;
    if (isNonZeroValue(nbRow.totalMath) || isNonZeroValue(nbRow.totalVal)) return true;
  }

  return false;
}

/**
 * Checks whether a client has any non-zero "New business to find" values across all 3 budget years.
 * Returns boolean when determinable, or null when budget data is unavailable.
 */
export function hasNBToFindInBudget(budgetData, isRevMode = null) {
  if (!budgetData) return null;
  if (typeof budgetData.hasNBToFind === "boolean") {
    return budgetData.hasNBToFind;
  }

  const rawVals = budgetData.rawVals;
  if (!Array.isArray(rawVals) || rawVals.length === 0) return null;
  const mathVals = Array.isArray(budgetData.mathVals) ? budgetData.mathVals : rawVals;

  const effectiveRevMode =
    typeof isRevMode === "boolean"
      ? isRevMode
      : String(budgetData.mode || "Revenue").toLowerCase() !== "income";

  let rowIdx = effectiveRevMode ? 6 : 22;
  if (!rawVals[rowIdx] || !isNBToFindLabel(rawVals[rowIdx]?.[0])) {
    rowIdx = rawVals.findIndex((r) => isNBToFindLabel(r?.[0]));
  }
  if (rowIdx < 0) return false;

  const rowLen = Math.max(
    Array.isArray(rawVals?.[rowIdx]) ? rawVals[rowIdx].length : 0,
    Array.isArray(mathVals?.[rowIdx]) ? mathVals[rowIdx].length : 0,
    49
  );
  const yearStarts = [];
  for (let startCol = 6; startCol < rowLen; startCol += 15) {
    yearStarts.push(startCol);
  }
  for (const startCol of yearStarts) {
    for (let offset = 0; offset < 12; offset++) {
      const col = startCol + offset;
      const mVal = mathVals?.[rowIdx]?.[col];
      if (typeof mVal === "number" && Number.isFinite(mVal) && Math.abs(mVal) >= 0.005) return true;
      const rVal = rawVals?.[rowIdx]?.[col];
      if (rVal !== undefined && rVal !== null && String(rVal).trim() !== "" && Math.abs(parseMoney(rVal)) >= 0.005) {
        return true;
      }
    }
    const totalCol = startCol + 13;
    const tmVal = mathVals?.[rowIdx]?.[totalCol];
    if (typeof tmVal === "number" && Number.isFinite(tmVal) && Math.abs(tmVal) >= 0.005) return true;
    const trVal = rawVals?.[rowIdx]?.[totalCol];
    if (trVal !== undefined && trVal !== null && String(trVal).trim() !== "" && Math.abs(parseMoney(trVal)) >= 0.005) {
      return true;
    }
  }

  return false;
}

/**
 * Formats the secondary metadata line for cash items in DeepDivePopover.
 * Order: <ref/desc> | <status> | <date or Expected date>
 * - Paid/settled items omit "Expected" (e.g. "0825 | Paid | 10-Dec-26")
 * - Unpaid items prefix date with "Expected " (no colon, e.g. "0852 | Sent | Expected 17-Dec-26")
 * - Pipeline items render "Expected <date>"
 */
export function formatCashPopoverMeta(item) {
  if (!item || typeof item !== "object") {
    return { descPart: "", statusLabel: "", dateLabel: "", tailText: "", fullText: "", isPaid: false };
  }

  const rawPayDate = String(item.payDateStr || "").trim();
  const hasPayDate = Boolean(rawPayDate && rawPayDate !== "—");

  if (item.isPipeline) {
    const dateLabel = hasPayDate ? `Expected ${rawPayDate}` : "";
    return {
      descPart: "",
      statusLabel: "",
      dateLabel,
      tailText: dateLabel,
      fullText: dateLabel,
      isPaid: false,
    };
  }

  const descPart =
    !item.isDirectCost && item.desc && item.desc !== item.name
      ? String(item.desc).trim()
      : "";

  const rawStatus = String(item.status || "").trim();
  const statusLower = rawStatus.toLowerCase();
  const statusLabel = rawStatus
    ? (item.isPartPayment && statusLower === "paid" ? "Paid (part)" : rawStatus)
    : "";

  const isPaid =
    statusLower === "paid" ||
    statusLower === "complete" ||
    ((statusLower.includes("part-paid") || statusLower.includes("part paid") || statusLower.includes("partpaid")) &&
      !statusLower.includes("balance"));

  const dateLabel = hasPayDate ? (isPaid ? rawPayDate : `Expected ${rawPayDate}`) : "";
  const tailText = [statusLabel, dateLabel].filter(Boolean).join(" | ");
  const fullText = [descPart, tailText].filter(Boolean).join(" | ");

  return { descPart, statusLabel, dateLabel, tailText, fullText, isPaid };
}

/**
 * Sorts flat Performance breakdown items (confirmed/pipeline revenue, direct costs, expenses).
 * - Keeps adjustment rows ("Rounding adjustment", "Scenario adjustment", etc.) pinned to the bottom.
 * - For amount_desc, sorts highest amount first, falling back to name order on ties.
 * - For name_asc (and tie-breaks):
 *   - Direct cost rows (`isDirectCost: true`) sort by vendor/name, then `jobLabel`/`jobName`.
 *   - Job revenue/pipeline rows sort by client name (`client`), then job name (`jobName`/`name`).
 *   - Expense categories (no `client`/`vendor`) sort by category `name`.
 */
export function sortPerformanceBreakdownItems(list, sortBy = "name_asc") {
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => {
    const isAdjA = String(a?.name || "").toLowerCase().includes("adjustment");
    const isAdjB = String(b?.name || "").toLowerCase().includes("adjustment");
    if (isAdjA && !isAdjB) return 1;
    if (!isAdjA && isAdjB) return -1;
    if (sortBy === "amount_desc") {
      const diff = (Number(b?.amount) || 0) - (Number(a?.amount) || 0);
      if (Math.abs(diff) > 0.001) return diff;
    }
    const primaryA = a?.isDirectCost
      ? String(a?.vendor || a?.name || "").trim()
      : (String(a?.client || "").trim() || String(a?.vendor || "").trim() || String(a?.name || "").trim());
    const primaryB = b?.isDirectCost
      ? String(b?.vendor || b?.name || "").trim()
      : (String(b?.client || "").trim() || String(b?.vendor || "").trim() || String(b?.name || "").trim());
    const cmp = primaryA.localeCompare(primaryB, undefined, { sensitivity: "base" });
    if (cmp !== 0) return cmp;
    const secondaryA = a?.isDirectCost
      ? (String(a?.jobLabel || "").trim() || String(a?.jobName || "").trim())
      : (String(a?.jobName || "").trim() || String(a?.name || "").trim() || String(a?.jobLabel || "").trim());
    const secondaryB = b?.isDirectCost
      ? (String(b?.jobLabel || "").trim() || String(b?.jobName || "").trim())
      : (String(b?.jobName || "").trim() || String(b?.name || "").trim() || String(b?.jobLabel || "").trim());
    return secondaryA.localeCompare(secondaryB, undefined, { sensitivity: "base" });
  });
}
