/**
 * ============================================================================
 * CAT274: SCENARIO PLANNER WAVE 10 DUAL DIRECT COSTS DIFFERENTIAL ORACLE
 * ============================================================================
 * Phase A exhaustive matrix verifying Scenario Planner (`mutateFYDataForScenarios`,
 * `computeScenarioCashRunway`, `buildPerformanceExpansionNodes`, `buildDeepDiveData`)
 * directly against re-running the real Wave 10 pure relational calculation engine
 * (`runPureRelationalCalculation` -> `projectRollingModelToContinuousSeries` ->
 * `buildPortalHomeAndPerformanceFromSeries` -> `buildPortalCashPayloadFromSeries` ->
 * `extendPortalKeyDataFromSeries`) on identically mutated inputs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

function makeSyntheticUuid(label) {
  const h = crypto.createHash("sha256").update(String(label)).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

resetOfflineHarness();

const { runPureRelationalCalculation } = await import(
  "../../services/calcEngine/pureRelationalCalcEngine.js"
);
const {
  projectRollingModelToContinuousSeries,
  buildPortalHomeAndPerformanceFromSeries,
  buildPortalCashPayloadFromSeries,
  extendPortalKeyDataFromSeries,
} = await import("../../services/metricSeriesService.js");
const {
  PulseMath,
  DeepDiveEngine,
  mutateFYDataForScenarios,
  buildDeepDiveData,
  parseMoney,
  formatMoney,
} = await import("../../services/deepDiveHelper.js");
const {
  computeScenarioCashRunway,
  compileScenarioEffectiveAdjsByYear,
} = await import("../../services/scenarioCashRunwayHelper.js");
const {
  buildPerformanceExpansionNodes,
} = await import("../../services/performanceExpansionHelper.js");
const {
  resolveScenarioDualFlags,
  buildScenarioManualAdjRows,
  formatScenarioJobDualTooltip,
} = await import("../../utils/scenarioDualDirectCostsHelper.js");
const {
  evaluateScenarioCommissionsDeltas,
} = await import("../../services/scenarioCommissionsHelper.js");
const {
  buildPortalJobsDirectFromBundle,
} = await import("../../services/relationalJobReadService.js");
const {
  computeParentJobDatesAndMonths_,
  parseDateToExcelSerial,
  excelSerialToYmd,
} = await import("../../services/calcEngine/jobVectors.js");
const {
  computeCommissionAgreementTotal,
  computeJobFeeAndMarginForCommission,
} = await import("../../services/commissionsScheduleEngine.js");
const {
  computeFyBelowOperatingProfit,
} = await import("../../utils/corpTaxCalcHelper.js");
const {
  sanitizeScenarioConfigInput,
} = await import("../../services/portalScenariosService.js");

const FY_START = "2026-04-01";
const TEST_CLIENT_ID = makeSyntheticUuid("cat274-client");

function makeEmptyAdjs(nbChecked = Array(12).fill(true)) {
  return {
    nbChecked: [...nbChecked],
    rev: Array(12).fill(0),
    delStaff: Array(12).fill(0),
    passthrough: Array(12).fill(0),
    delExp: Array(12).fill(0),
    nonDelStaff: Array(12).fill(0),
    nonDelExp: Array(12).fill(0),
  };
}

function numRowVal(row, mIdx = null, sep = ",") {
  if (!row || row.label === "Hide" || row.label === "Hide from here") return 0;
  if (mIdx === null || mIdx === 12) {
    if (typeof row.totalMath === "number" && Number.isFinite(row.totalMath)) return row.totalMath;
    return parseMoney(row.totalVal, sep);
  }
  const mm = row.monthlyMath?.[mIdx];
  if (typeof mm === "number" && Number.isFinite(mm)) return mm;
  return parseMoney(row.monthlyValues?.[mIdx], sep);
}

function buildTenantKeyInfo(overrides = {}) {
  return {
    client_id: TEST_CLIENT_ID,
    client_name: "Cat274 Test Agency",
    fy_start_date: FY_START,
    revenue_or_income_mode: "Revenue",
    use_gross_profit_method: "Yes",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    job_costing_pct: 0,
    uneven_split: "Yes",
    revenue_spread_method: "EvenByMonth",
    vat_rate: 0.2,
    vat_payment_scheme: "Accrual",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    tax_payment_method: "Standard",
    making_up_cos_pct: 0,
    making_up_cos_delivery_pct: 1,
    making_up_cos_vat: "No",
    making_up_cos_timing: "Curr",
    profit_share_accrual: "None",
    profit_share_pct: 0,
    profit_share_payment: "None",
    currency_symbol: "£",
    thousands_separator: ",",
    key_info_extra: {
      wave10DirectCostsMigrated: true,
      templateVersion: "v10.0",
      corpTaxRate: 0.2,
      ...(overrides.key_info_extra || {}),
    },
    ...overrides,
    ...(overrides.key_info_extra
      ? {
          key_info_extra: {
            wave10DirectCostsMigrated: true,
            templateVersion: "v10.0",
            corpTaxRate: 0.2,
            ...overrides.key_info_extra,
          },
        }
      : {}),
  };
}

function dbJobToPortalJob(j, tki, idx) {
  const isContr = String(tki.use_direct_contractor_costs).toLowerCase() === "yes";
  const isPt = String(tki.revenue_or_income_mode).toLowerCase() === "income" ||
    String(tki.use_direct_passthrough_costs).toLowerCase() === "yes";
  const jcPct = Number(tki.job_costing_pct || 0);
  const rawContr = j.jc_contractor_costs !== undefined && j.jc_contractor_costs !== null && j.jc_contractor_costs !== ""
    ? Number(j.jc_contractor_costs)
    : undefined;
  const rawExt = j.jc_external_costs !== undefined && j.jc_external_costs !== null && j.jc_external_costs !== ""
    ? Number(j.jc_external_costs)
    : 0;
  const computedContr = rawContr !== undefined
    ? rawContr
    : (isContr && jcPct > 0 && !j.job_costing_opt_out
        ? Math.round(Math.max(0, Number(j.revenue || 0) - rawExt) * jcPct * 100) / 100
        : 0);
  return {
    id: `pipeline-${idx + 2}`,
    jobUuid: j.id,
    parentId: idx,
    type: j.tab_type === "pipeline" ? "Pipeline" : "Confirmed",
    client: j.customer_name || "Client",
    clientName: j.customer_name || "Client",
    jobName: j.job_name || `Job ${idx + 1}`,
    projectRetainer: j.job_type || "Project",
    startDate: j.start_date,
    endDate: j.end_date,
    eqStartDate: j.start_date,
    erEndDate: j.end_date,
    likelihood: `${Math.round((Number(j.likelihood_pct ?? j.likelihood ?? 1)) * 100)}%`,
    likelihoodNum: Number(j.likelihood_pct ?? j.likelihood ?? 1),
    revenue: Number(j.revenue || 0),
    totalAmount: Number(j.revenue || 0),
    directCosts: computedContr + (isPt ? rawExt : 0),
    contractorCosts: rawContr !== undefined ? rawContr : "",
    externalCosts: j.jc_external_costs !== undefined && j.jc_external_costs !== null ? j.jc_external_costs : "",
    jc_contractor_costs: rawContr !== undefined ? rawContr : "",
    jc_external_costs: j.jc_external_costs !== undefined && j.jc_external_costs !== null ? j.jc_external_costs : "",
    jobCostingPct: jcPct,
    jobCostingOptOut: Boolean(j.job_costing_opt_out),
    useDirectContractorCosts: isContr,
    useDirectPassthroughCosts: isPt,
    isDualDirectCostsV2: true,
    vat: j.vat_applicable || "Yes",
    directExpenses: j._directExpenses || [],
    ...(j._splitMap ? { splitMap: j._splitMap } : {}),
    ...(j._directCostSplitMap ? { directCostSplitMap: j._directCostSplitMap } : {}),
  };
}

function buildWave10Snapshot({
  tenantKeyInfo,
  jobs = [],
  invoices = [],
  expenses = [],
  retainerPeriods = [],
  retainerSeries = [],
  retainerRateTiers = [],
  employees = [],
  employeeTerms = [],
  outgoingItems = [],
  nbToFindRow = null,
  fyCount = 3,
  isSenior = false,
  refDateIso = "2026-04-01",
}) {
  const inputs = {
    clientId: TEST_CLIENT_ID,
    clientRow: { id: TEST_CLIENT_ID, client_name: tenantKeyInfo.client_name, metadata: {} },
    tenantKeyInfo,
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    retainerSeries,
    retainerRateTiers,
    employees,
    employeeTerms,
    employeeAdjustments: [],
    outgoingItems,
    contractorEntries: [],
    budgetItems: [],
    nbToFindRow,
    cashAdjustments: [],
    existingRollups: [],
    existingStatements: [],
    existingVatRows: [],
    existingYear0Rows: [],
    vatPeriodActuals: [],
    outgoingPeriodTransactions: [],
    paymentTranches: [],
    jobRecognitionSchedules: [],
    bookingAdjustments: [],
  };
  const calc = runPureRelationalCalculation(inputs, {
    rollingHorizon: true,
    fyCount,
    refDateIso,
  });
  const series = projectRollingModelToContinuousSeries({
    ok: true,
    fyCount: calc.fyCalendar.fyCount,
    fyCalendar: calc.fyCalendar,
    bridgeFyCalendar: calc.bridgeFyCalendar,
    bridgeOffsetYears: 0,
    result: calc,
    inputs,
  });
  const { performanceData } = buildPortalHomeAndPerformanceFromSeries({
    series,
    keyInfoData: [[""], ["", tenantKeyInfo.client_name]],
    clientName: tenantKeyInfo.client_name,
    isSenior,
  });
  const cashData = buildPortalCashPayloadFromSeries({ series });
  const isRev = String(tenantKeyInfo.revenue_or_income_mode || "Revenue").toLowerCase() !== "income";
  const useContr = String(tenantKeyInfo.use_direct_contractor_costs || "No").toLowerCase() === "yes";
  const usePt = !isRev || String(tenantKeyInfo.use_direct_passthrough_costs || "No").toLowerCase() === "yes";
  const rawDcMode = isRev && !usePt && useContr ? "Contractors" : "Pass-through";
  const pipePortalJobs = jobs
    .filter((j) => j.tab_type === "pipeline")
    .map((j, idx) => dbJobToPortalJob(j, tenantKeyInfo, idx));

  const baseKeyData = {
    currencySymbol: tenantKeyInfo.currency_symbol || "£",
    thousandsSeparator: tenantKeyInfo.thousands_separator || ",",
    isDualDirectCostsV2: true,
    wave10DirectCostsActive: true,
    useDirectContractorCosts: useContr,
    useDirectPassthroughCosts: usePt,
    jobCostingPct: Number(tenantKeyInfo.job_costing_pct || 0),
    mode: isRev ? "Revenue" : "Income",
    directCostsMode: rawDcMode,
    revenueSpreadMethod: tenantKeyInfo.revenue_spread_method || "EvenByMonth",
    splitEnabled: String(tenantKeyInfo.uneven_split || "Yes").toLowerCase() === "yes",
    jobs: { pipeline: pipePortalJobs, confirmed: [], all: pipePortalJobs },
    outgoings: { headers: {}, fyLabels: {}, contractors: [], dividends: [], expenses: [] },
    outgoingsMeta: {
      mode: isRev ? "Revenue" : "Income",
      directCostsMode: rawDcMode,
      isDualDirectCostsV2: true,
      useDirectContractorCosts: useContr,
      useDirectPassthroughCosts: usePt,
      jobCostingPct: Number(tenantKeyInfo.job_costing_pct || 0),
      makingUpCosPct: Number(tenantKeyInfo.making_up_cos_pct || 0),
      makingUpCosDeliveryPct: Number(tenantKeyInfo.making_up_cos_delivery_pct ?? 1),
      makingUpCosVat: tenantKeyInfo.making_up_cos_vat || "No",
      makingUpCosTiming: tenantKeyInfo.making_up_cos_timing || "Curr",
      profitSharePct: Number(tenantKeyInfo.profit_share_pct || 0),
      profitShareSwitch: tenantKeyInfo.profit_share_accrual || "None",
      profitSharePayment: tenantKeyInfo.profit_share_payment || "None",
      revenueSpreadMethod: tenantKeyInfo.revenue_spread_method || "EvenByMonth",
      salariesDel: [],
      salariesNonDel: [],
      salaryDelRatio: [],
      directCostsAsContractors: [],
      makingUpCosBase: [],
      makingUpCosBaseConf: [],
      makingUpCosHardZero: [],
      profitShareBaseDel: [],
      profitShareBaseNonDel: [],
    },
    nbtofind: {
      mode: isRev ? "Revenue" : "Income",
      directCostsMode: rawDcMode,
      headers: {},
      allocations: {},
      totalTargets: {},
      directCosts: {},
      totalDirectCosts: {},
      directContractorCostsPct: nbToFindRow?.direct_contractor_costs_pct ?? "0%",
      directPassthroughCostsPct: nbToFindRow?.direct_passthrough_costs_pct ?? "0%",
    },
  };
  const keyData = extendPortalKeyDataFromSeries(series, baseKeyData, { isSenior });
  return { calc, series, performanceData, cashData, keyData, pipePortalJobs };
}

function makeScenarioCfg(snapshot, overrides = {}) {
  const { keyData, pipePortalJobs } = snapshot;
  return {
    adjs: makeEmptyAdjs(),
    jobs: pipePortalJobs,
    outgoingsMeta: keyData.outgoingsMeta,
    nbtofind: keyData.nbtofind,
    mode: keyData.mode,
    directCostsMode: keyData.directCostsMode,
    isDualDirectCostsV2: true,
    useDirectContractorCosts: keyData.useDirectContractorCosts,
    useDirectPassthroughCosts: keyData.useDirectPassthroughCosts,
    jobCostingPct: keyData.jobCostingPct,
    profitShareSwitch: keyData.outgoingsMeta.profitShareSwitch,
    profitSharePct: keyData.outgoingsMeta.profitSharePct,
    revenueSpreadMethod: keyData.revenueSpreadMethod,
    splitEnabled: keyData.splitEnabled,
    currencySymbol: keyData.currencySymbol,
    thousandsSeparator: keyData.thousandsSeparator,
    ...overrides,
  };
}

function assertRowParity(label, scenYr, oracleYr, rowIndices, { tol = 2, sep = "," } = {}) {
  for (const rIdx of rowIndices) {
    const sRow = scenYr.rows[rIdx];
    const oRow = oracleYr.rows[rIdx];
    if (!oRow || oRow.label === "Hide" || oRow.label === "Hide from here") continue;
    for (let m = 0; m < 12; m++) {
      const sv = numRowVal(sRow, m, sep);
      const ov = numRowVal(oRow, m, sep);
      assert.ok(
        Math.abs(sv - ov) <= tol,
        `${label} row ${rIdx} (${oRow.label}) M${m}: scenario=${sv} vs oracle=${ov} (diff=${sv - ov})`
      );
    }
    const st = numRowVal(sRow, 12, sep);
    const ot = numRowVal(oRow, 12, sep);
    assert.ok(
      Math.abs(st - ot) <= tol * 4,
      `${label} row ${rIdx} (${oRow.label}) TOTAL: scenario=${st} vs oracle=${ot} (diff=${st - ot})`
    );
  }
}

function makeBaseEmployees() {
  const empDelId = makeSyntheticUuid("emp-del-1");
  const empNdId = makeSyntheticUuid("emp-nd-1");
  return {
    employees: [
      {
        id: empDelId,
        employee_name: "Alice Delivery",
        sheet_row_num: 154,
        category: "Delivery",
        role: "Senior Consultant",
        start_date: "2025-01-01",
        end_date: "2050-12-31",
        fte_salary: 60000,
        fte: 1,
        delivery_pct: 1,
        ni_category: "A",
        pension_scheme: "Yes",
        pension_pct: 0.03,
      },
      {
        id: empNdId,
        employee_name: "Bob Ops",
        sheet_row_num: 155,
        category: "Non-Delivery",
        role: "Operations",
        start_date: "2025-01-01",
        end_date: "2050-12-31",
        fte_salary: 36000,
        fte: 1,
        delivery_pct: 0,
        ni_category: "A",
        pension_scheme: "Yes",
        pension_pct: 0.03,
      },
    ],
    employeeTerms: [],
  };
}

function makeBaseNbRow(overrides = {}) {
  const ymTargets = {};
  for (let i = 0; i < 36; i++) {
    const dt = new Date(Date.UTC(2026, 3 + i, 1));
    const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    ymTargets[ym] = overrides._targetAmount ?? 10000;
  }
  const { _targetAmount, ...rest } = overrides;
  return {
    use_targets: "No",
    use_budget_for_targets: "No",
    direct_costs_pct: 0,
    direct_contractor_costs_pct: "0%",
    direct_passthrough_costs_pct: "0%",
    ym_total_income_targets: ymTargets,
    field_notes: {},
    ...rest,
  };
}

// ============================================================================
// 1. ALL 6 VALID WAVE 10 STATES × GP/NO-GP × CONFIRM/EXCLUDE PIPELINE ORACLE
// ============================================================================
test("Cat274.1 — Differential oracle across all 6 valid Wave 10 direct-cost states (Revenue & Income × GP/No-GP)", () => {
  const states = [
    { name: "Rev_NoNo", mode: "Revenue", contr: "No", pt: "No", jcPct: 0, expContr: 0, expPt: 0 },
    { name: "Rev_YesNo_0", mode: "Revenue", contr: "Yes", pt: "No", jcPct: 0, expContr: 3000, expPt: 0 },
    { name: "Rev_YesNo_50", mode: "Revenue", contr: "Yes", pt: "No", jcPct: 0.5, expContr: null, expPt: 0 },
    { name: "Rev_NoYes", mode: "Revenue", contr: "No", pt: "Yes", jcPct: 0, expContr: 0, expPt: 2400 },
    { name: "Rev_YesYes_0", mode: "Revenue", contr: "Yes", pt: "Yes", jcPct: 0, expContr: 3000, expPt: 2400 },
    { name: "Rev_YesYes_50", mode: "Revenue", contr: "Yes", pt: "Yes", jcPct: 0.5, expContr: null, expPt: 2400 },
    { name: "Inc_NoYes", mode: "Income", contr: "No", pt: "Yes", jcPct: 0, expContr: 0, expPt: 2400 },
    { name: "Inc_YesYes_0", mode: "Income", contr: "Yes", pt: "Yes", jcPct: 0, expContr: 3000, expPt: 2400 },
    { name: "Inc_YesYes_50", mode: "Income", contr: "Yes", pt: "Yes", jcPct: 0.5, expContr: null, expPt: 2400 },
  ];

  const { employees, employeeTerms } = makeBaseEmployees();

  for (const useGp of ["Yes", "No"]) {
    for (const st of states) {
      const label = `${st.name}_GP${useGp}`;
      const tki = buildTenantKeyInfo({
        revenue_or_income_mode: st.mode,
        use_gross_profit_method: useGp,
        use_direct_contractor_costs: st.contr,
        use_direct_passthrough_costs: st.pt,
        job_costing_pct: st.jcPct,
      });

      const confJob = {
        id: makeSyntheticUuid(`conf-${label}`),
        tab_type: "confirmed",
        customer_name: "Conf Corp",
        job_name: "Retained Work",
        job_type: "Project",
        start_date: "2026-04-01",
        end_date: "2026-09-30",
        revenue: 60000,
        jc_contractor_costs: st.contr === "Yes" && st.expContr !== null ? 6000 : null,
        jc_external_costs: st.pt === "Yes" ? 4800 : null,
        vat_applicable: "Yes",
        likelihood_pct: 1,
      };
      const pipeConfirm = {
        id: makeSyntheticUuid(`pipe1-${label}`),
        tab_type: "pipeline",
        customer_name: "Pipe Alpha",
        job_name: "Dual Launch",
        job_type: "Project",
        start_date: "2026-05-01",
        end_date: "2026-07-31",
        revenue: 30000,
        jc_contractor_costs: st.contr === "Yes" && st.expContr !== null ? st.expContr : null,
        jc_external_costs: st.pt === "Yes" ? st.expPt : null,
        vat_applicable: "Yes",
        likelihood_pct: 0.5,
        job_costing_opt_out: false,
      };
      const pipeExclude = {
        id: makeSyntheticUuid(`pipe2-${label}`),
        tab_type: "pipeline",
        customer_name: "Pipe Beta",
        job_name: "Opt-out Deal",
        job_type: "Project",
        start_date: "2026-06-01",
        end_date: "2026-08-31",
        revenue: 18000,
        jc_contractor_costs: st.contr === "Yes" ? 0 : null,
        jc_external_costs: st.pt === "Yes" ? 1800 : null,
        vat_applicable: "No",
        likelihood_pct: 0.25,
        job_costing_opt_out: true,
      };

      const baseJobs = [confJob, pipeConfirm, pipeExclude];
      const baseSnap = buildWave10Snapshot({ tenantKeyInfo: tki, jobs: baseJobs, employees, employeeTerms });

      // S0: Zero-edit baseline identity
      const s0 = mutateFYDataForScenarios(
        baseSnap.performanceData.years[1],
        makeScenarioCfg(baseSnap, { yearIndex: 1 })
      );
      const checkRows = useGp === "Yes"
        ? [3, 4, 5, 8, 11, 12, 13, 15, 17, 22, 23, 25, 29]
        : [3, 4, 5, 8, 22, 23, 25, 29];
      assertRowParity(`${label}:S0`, s0, baseSnap.performanceData.years[1], checkRows, { tol: 1 });

      // S1: Confirm pipe1 + Exclude pipe2 -> Compare directly against Wave 10 oracle!
      const s1 = mutateFYDataForScenarios(
        baseSnap.performanceData.years[1],
        makeScenarioCfg(baseSnap, {
          yearIndex: 1,
          confirmedJobs: new Set([pipeConfirm.id]),
          disabledJobs: new Set([pipeExclude.id]),
        })
      );
      const oracleJobs = [
        confJob,
        { ...pipeConfirm, tab_type: "confirmed", likelihood: 1 },
      ];
      const oracleSnap = buildWave10Snapshot({ tenantKeyInfo: tki, jobs: oracleJobs, employees, employeeTerms });
      assertRowParity(`${label}:S1`, s1, oracleSnap.performanceData.years[1], checkRows, { tol: 2 });

      // Verify Addl. pass-through row gating: ONLY Revenue + useDirectPassthroughCosts === true
      const dualFlags = resolveScenarioDualFlags(makeScenarioCfg(baseSnap));
      const expectPtRow = st.mode === "Revenue" && st.pt === "Yes";
      assert.equal(dualFlags.showAddlPassthroughRow, expectPtRow, `${label}: showAddlPassthroughRow mismatch`);
      const adjRows = buildScenarioManualAdjRows({
        isIncomeMode: st.mode === "Income",
        isNoGrossProfitMode: useGp === "No",
        isSenior: false,
        showAddlPassthroughRow: dualFlags.showAddlPassthroughRow,
      });
      assert.equal(
        adjRows.some((r) => r.key === "passthrough"),
        expectPtRow,
        `${label}: manual adj rows passthrough presence mismatch`
      );

      // Verify Yes/Yes hover tooltip matches net-of-passthrough formula
      if (dualFlags.hasBoth) {
        const portalPipe1 = baseSnap.pipePortalJobs.find((p) => p.jobUuid === pipeConfirm.id);
        const tip = formatScenarioJobDualTooltip(
          portalPipe1,
          (v, d) => formatMoney(v, d, "£", ","),
          ",",
          true,
          dualFlags
        );
        const expectedContr = st.expContr !== null ? st.expContr : Math.max(0, 30000 - st.expPt) * st.jcPct;
        assert.ok(tip.includes(formatMoney(expectedContr, 2, "£", ",")), `${label}: tooltip contr ${tip}`);
        assert.ok(tip.includes(formatMoney(st.expPt, 2, "£", ",")), `${label}: tooltip pt ${tip}`);
      }

      // Verify Senior (Restricted) parity against Admin OP & Cashflow Runway
      const seniorSnap = buildWave10Snapshot({
        tenantKeyInfo: tki,
        jobs: baseJobs,
        employees,
        employeeTerms,
        isSenior: true,
      });
      const s1Senior = mutateFYDataForScenarios(
        seniorSnap.performanceData.years[1],
        makeScenarioCfg(seniorSnap, {
          yearIndex: 1,
          isSenior: true,
          confirmedJobs: new Set([pipeConfirm.id]),
          disabledJobs: new Set([pipeExclude.id]),
        })
      );
      if (useGp === "Yes") {
        assert.equal(s1Senior.rows[11].totalVal, "—", `${label}: Senior row 11 must stay masked`);
      }
      assert.equal(s1Senior.rows[22].totalVal, "—", `${label}: Senior row 22 must stay masked`);
      for (let m = 0; m < 12; m++) {
        assert.ok(
          Math.abs(numRowVal(s1Senior.rows[29], m) - numRowVal(s1.rows[29], m)) <= 2,
          `${label}: Senior OP M${m} must match Admin`
        );
      }

      // Verify Cashflow Runway zero-edit delta = 0 & Senior parity on S1
      const mutBase = { 0: baseSnap.performanceData.years[0], 1: s0, 2: baseSnap.performanceData.years[2] };
      const runway0 = computeScenarioCashRunway({
        years: baseSnap.performanceData.years,
        mutatedYearsByIdx: mutBase,
        cashData: baseSnap.cashData,
        keyData: baseSnap.keyData,
        jobs: baseSnap.pipePortalJobs,
      });
      assert.ok(runway0.months.every((rm) => rm.cashDelta === 0), `${label}: zero-edit cashDelta must be 0`);

      const mutAdmin = { 0: baseSnap.performanceData.years[0], 1: s1, 2: baseSnap.performanceData.years[2] };
      const mutSenior = { 0: seniorSnap.performanceData.years[0], 1: s1Senior, 2: seniorSnap.performanceData.years[2] };
      const rAdmin = computeScenarioCashRunway({
        years: baseSnap.performanceData.years,
        mutatedYearsByIdx: mutAdmin,
        cashData: baseSnap.cashData,
        keyData: baseSnap.keyData,
        confirmedJobs: new Set([pipeConfirm.id]),
        disabledJobs: new Set([pipeExclude.id]),
        jobs: baseSnap.pipePortalJobs,
      });
      const rSenior = computeScenarioCashRunway({
        years: seniorSnap.performanceData.years,
        mutatedYearsByIdx: mutSenior,
        cashData: seniorSnap.cashData,
        keyData: seniorSnap.keyData,
        confirmedJobs: new Set([pipeConfirm.id]),
        disabledJobs: new Set([pipeExclude.id]),
        jobs: seniorSnap.pipePortalJobs,
      });
      for (let t = 0; t < rAdmin.months.length; t++) {
        assert.ok(Number.isFinite(rAdmin.months[t].scenarioClosing), `${label}: finite closing balance`);
        assert.ok(
          Math.abs(rAdmin.months[t].cashDelta - rSenior.months[t].cashDelta) <= 2,
          `${label}: Senior cashDelta M${t} mismatch`
        );
      }
    }
  }
});

// ============================================================================
// 2. ROW 12 AUTO-UNHIDE + ADDL. PASS-THROUGH MANUAL & RECURRING ADJUSTMENTS
// ============================================================================
test("Cat274.2 — Row 12 auto-unhides from Hide and Addl. pass-through propagates to P&L, M%, PS, VAT, Corp Tax & Cashflow", () => {
  const tki = buildTenantKeyInfo({
    revenue_or_income_mode: "Revenue",
    use_gross_profit_method: "Yes",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    making_up_cos_pct: 0.45,
    making_up_cos_vat: "Yes",
    making_up_cos_timing: "Next",
    profit_share_accrual: "Monthly",
    profit_share_pct: 0.15,
    profit_share_payment: "Monthly",
  });
  const { employees, employeeTerms } = makeBaseEmployees();
  const confJob = {
    id: makeSyntheticUuid("r12-conf"),
    tab_type: "confirmed",
    customer_name: "Zero PT Client",
    job_name: "Pure Fee",
    job_type: "Project",
    start_date: "2026-04-01",
    end_date: "2027-03-31",
    revenue: 240000,
    jc_contractor_costs: 12000,
    jc_external_costs: 0,
    vat_applicable: "Yes",
    likelihood: 1,
  };
  const snap = buildWave10Snapshot({ tenantKeyInfo: tki, jobs: [confJob], employees, employeeTerms });
  // Simulate baseline Row 12 hidden when pass-through costs are £0
  const hiddenY1 = JSON.parse(JSON.stringify(snap.performanceData.years[1]));
  if (hiddenY1.rows[12]?.label !== "Hide") {
    hiddenY1.rows[12] = {
      rowIndex: 13,
      label: "Hide",
      monthlyValues: Array(12).fill(""),
      monthlyMath: Array(12).fill(0),
      totalVal: "",
      totalMath: 0,
    };
  }

  const adjs = makeEmptyAdjs();
  adjs.rev[2] = 10000;
  adjs.passthrough[2] = 2500;
  adjs.passthrough[3] = 1500;

  const mutY1 = mutateFYDataForScenarios(
    hiddenY1,
    makeScenarioCfg(snap, { yearIndex: 1, adjs })
  );
  assert.notEqual(mutY1.rows[12].label, "Hide", "Row 12 must auto-unhide when passthrough adj is non-zero");
  assert.equal(Math.round(numRowVal(mutY1.rows[12], 2)), 2500);
  assert.equal(Math.round(numRowVal(mutY1.rows[12], 3)), 1500);
  assert.equal(Math.round(numRowVal(mutY1.rows[12], 12)), 4000);

  // Algebraic identities hold after simultaneous Making up CoS (45%) + Profit share (15%)
  for (let m = 0; m < 12; m++) {
    const rev = numRowVal(mutY1.rows[8], m);
    const cos = numRowVal(mutY1.rows[11], m) + numRowVal(mutY1.rows[12], m) + numRowVal(mutY1.rows[13], m);
    const totCos = numRowVal(mutY1.rows[15], m);
    const gp = numRowVal(mutY1.rows[17], m);
    const op = numRowVal(mutY1.rows[29], m);
    const ovh = numRowVal(mutY1.rows[25], m);
    assert.ok(Math.abs(cos - totCos) <= 3, `M${m}: CoS sum ${cos} vs ${totCos}`);
    assert.ok(Math.abs((rev - totCos) - gp) <= 3, `M${m}: GP ${rev - totCos} vs ${gp}`);
    assert.ok(Math.abs((gp - ovh) - op) <= 3, `M${m}: OP ${gp - ovh} vs ${op}`);
  }

  // Recurring passthrough compiles cleanly and persists in sanitizeScenarioConfigInput
  const recCompiled = compileScenarioEffectiveAdjsByYear({
    years: snap.performanceData.years,
    baseAdjsByYear: { 1: adjs },
    recurringAdjustments: [
      { id: "rec-pt-1", category: "passthrough", label: "Media pass-through", monthlyAmount: 500, startYm: "2026-06", endYm: "2026-08", frequency: "monthly" },
    ],
    roleHires: [
      { id: "rh-1", title: "Dev", category: "delivery", annualSalary: 48000, headcount: 1, employerNicPct: 13.8, employerPensionPct: 3, startYm: "2026-07", endYm: "" },
    ],
  });
  assert.equal(recCompiled[1].passthrough[2], 3000); // 2500 manual + 500 recurring
  assert.equal(recCompiled[1].passthrough[3], 2000); // 1500 manual + 500 recurring
  assert.equal(recCompiled[1].passthrough[4], 500);
  assert.ok(recCompiled[1].delStaff[3] > 0 && recCompiled[2].delStaff[0] > 0, "Role hire crosses FY boundary");

  const sanitized = sanitizeScenarioConfigInput({
    adjsByYear: { 1: { passthrough: adjs.passthrough } },
    recurringAdjustments: [
      { id: "rec-pt-1", category: "passthrough", label: "Media pass-through", monthlyAmount: 500, startYm: "2026-06", endYm: "2026-08" },
    ],
  });
  assert.equal(sanitized.adjsByYear[1].passthrough[2], 2500);
  assert.equal(sanitized.recurringAdjustments.length, 1);
  assert.equal(sanitized.recurringAdjustments[0].category, "passthrough");

  // Cashflow runway reacts to passthrough delta
  const mutY1Rec = mutateFYDataForScenarios(
    hiddenY1,
    makeScenarioCfg(snap, { yearIndex: 1, adjs: recCompiled[1] })
  );
  const runway = computeScenarioCashRunway({
    years: snap.performanceData.years,
    mutatedYearsByIdx: { 0: snap.performanceData.years[0], 1: mutY1Rec, 2: snap.performanceData.years[2] },
    effectiveAdjsByYear: recCompiled,
    cashData: snap.cashData,
    keyData: snap.keyData,
    revCashLagMonths: 1,
    jobs: snap.pipePortalJobs,
  });
  assert.ok(runway.months.some((rm) => rm.cashDelta !== 0), "Passthrough + rev + role hire must move cashDelta");
  assert.ok(runway.months.every((rm) => Number.isFinite(rm.scenarioClosing)));
});

// ============================================================================
// 3. NB TO FIND SPLIT % + PARTIAL & FULL UNCHECK DIFFERENTIAL ORACLE
// ============================================================================
test("Cat274.3 — Split NB to find contractor/pass-through % matches Wave 10 oracle on partial and full unchecks", () => {
  const tki = buildTenantKeyInfo({
    revenue_or_income_mode: "Revenue",
    use_gross_profit_method: "Yes",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    job_costing_pct: 0,
  });
  const { employees, employeeTerms } = makeBaseEmployees();
  const nbRow = makeBaseNbRow({
    use_targets: "Yes",
    direct_contractor_costs_pct: "20%",
    direct_passthrough_costs_pct: "15%",
    _targetAmount: 20000,
  });
  const baseSnap = buildWave10Snapshot({ tenantKeyInfo: tki, jobs: [], employees, employeeTerms, nbToFindRow: nbRow });
  assert.equal(Math.round(numRowVal(baseSnap.performanceData.years[1].rows[5], 0)), 20000);
  // 20% contractor = 4000 added to delivery staff, 15% pass-through = 3000 on row 12
  assert.equal(Math.round(numRowVal(baseSnap.performanceData.years[1].rows[12], 0)), 3000);

  // Uncheck odd NB months
  const nbChecked = Array.from({ length: 12 }, (_, m) => m % 2 === 0);
  const adjsPartial = makeEmptyAdjs(nbChecked);
  const sPartial = mutateFYDataForScenarios(
    baseSnap.performanceData.years[1],
    makeScenarioCfg(baseSnap, { yearIndex: 1, adjs: adjsPartial })
  );
  // Full uncheck
  const sNone = mutateFYDataForScenarios(
    baseSnap.performanceData.years[1],
    makeScenarioCfg(baseSnap, { yearIndex: 1, adjs: makeEmptyAdjs(Array(12).fill(false)) })
  );
  const oracleNone = buildWave10Snapshot({
    tenantKeyInfo: tki,
    jobs: [],
    employees,
    employeeTerms,
    nbToFindRow: makeBaseNbRow({
      use_targets: "No",
      direct_contractor_costs_pct: "20%",
      direct_passthrough_costs_pct: "15%",
    }),
  });
  assertRowParity("NB_Partial", sPartial, baseSnap.performanceData.years[1], [3, 4], { tol: 1 });
  for (let m = 0; m < 12; m++) {
    const expNb = m % 2 === 0 ? 20000 : 0;
    const expPt = m % 2 === 0 ? 3000 : 0;
    assert.ok(Math.abs(numRowVal(sPartial.rows[5], m) - expNb) <= 1, `NB partial M${m}`);
    assert.ok(Math.abs(numRowVal(sPartial.rows[12], m) - expPt) <= 1, `PT partial M${m}`);
    assert.ok(
      Math.abs(
        numRowVal(sPartial.rows[11], m) -
          (numRowVal(baseSnap.performanceData.years[1].rows[11], m) - (m % 2 === 0 ? 0 : 4000))
      ) <= 2,
      `Contr NB partial M${m}`
    );
  }
  assertRowParity("NB_AllUnchecked", sNone, oracleNone.performanceData.years[1], [3, 4, 5, 8, 11, 12, 13, 15, 17, 22, 23, 25, 29], { tol: 2 });
});

// ============================================================================
// 4. SPREAD METHODS, [Split], TAGGED DIRECT EXPENSES & POPOVER/EXPANSION RECON
// ============================================================================
test("Cat274.4 — Spread methods, uneven [Split], tagged expenses bucket filtering, and expansion/popover reconciliation", () => {
  const spreads = ["EvenByMonth", "EvenByDay", "EvenByDayFlatMonths"];
  const { employees, employeeTerms } = makeBaseEmployees();

  for (const spread of spreads) {
    const tki = buildTenantKeyInfo({
      revenue_spread_method: spread,
      uneven_split: "Yes",
      use_direct_contractor_costs: "Yes",
      use_direct_passthrough_costs: "Yes",
    });
    const pipeJob = {
      id: makeSyntheticUuid(`spread-${spread}`),
      tab_type: "pipeline",
      customer_name: "Spread Co",
      job_name: `Spread ${spread}`,
      job_type: "Project",
      start_date: "2026-04-16",
      end_date: "2026-07-15",
      revenue: 40000,
      jc_contractor_costs: 8000,
      jc_external_costs: 4000,
      vat_applicable: "Yes",
      likelihood_pct: 0.5,
    };
    const baseSnap = buildWave10Snapshot({ tenantKeyInfo: tki, jobs: [pipeJob], employees, employeeTerms });
    const sConfirm = mutateFYDataForScenarios(
      baseSnap.performanceData.years[1],
      makeScenarioCfg(baseSnap, { yearIndex: 1, confirmedJobs: new Set([pipeJob.id]) })
    );
    const oracleSnap = buildWave10Snapshot({
      tenantKeyInfo: tki,
      jobs: [{ ...pipeJob, tab_type: "confirmed", likelihood_pct: 1 }],
      employees,
      employeeTerms,
    });
    assertRowParity(`Spread_${spread}`, sConfirm, oracleSnap.performanceData.years[1], [3, 4, 8, 11, 12, 15, 17, 29], { tol: 3 });
  }

  // Tagged directExpenses bucket filtering in PulseMath + deep-dive popovers
  const dualJob = {
    id: "pipeline-9",
    jobUuid: makeSyntheticUuid("tagged-exp-job"),
    type: "Pipeline",
    projectRetainer: "Project",
    startDate: "2026-04-01",
    endDate: "2026-06-30",
    eqStartDate: "2026-04-01",
    erEndDate: "2026-06-30",
    likelihood: "100%",
    likelihoodNum: 1,
    revenue: 30000,
    directCosts: 9000,
    contractorCosts: 6000,
    externalCosts: 3000,
    isDualDirectCostsV2: true,
    useDirectContractorCosts: true,
    useDirectPassthroughCosts: true,
    directExpenses: [
      { id: "e1", date: "2026-05-01", amount: 6000, costCategory: "contractor", supplier: "Dev Ltd" },
      { id: "e2", date: "2026-06-01", amount: 3000, costCategory: "passthrough", supplier: "Media Inc" },
    ],
  };
  const flagsDual = resolveScenarioDualFlags({ isDualDirectCostsV2: true, useDirectContractorCosts: true, useDirectPassthroughCosts: true });
  // PulseMath spreads project dual costs evenly across the 3 active months (Apr-Jun)
  assert.equal(PulseMath.calcMonthly(dualJob, new Date(2026, 4, 1), "contractorCosts", false, true, true, "EvenByMonth", ",", flagsDual), 2000);
  assert.equal(PulseMath.calcMonthly(dualJob, new Date(2026, 4, 1), "passthroughCosts", false, true, true, "EvenByMonth", ",", flagsDual), 1000);
  assert.equal(PulseMath.calcMonthly(dualJob, new Date(2026, 5, 1), "contractorCosts", false, true, true, "EvenByMonth", ",", flagsDual), 2000);
  assert.equal(PulseMath.calcMonthly(dualJob, new Date(2026, 5, 1), "passthroughCosts", false, true, true, "EvenByMonth", ",", flagsDual), 1000);

  // DeepDiveEngine.getJobsForMonth filters tagged directExpenses down to the requested cost bucket
  const contrJobsDD = DeepDiveEngine.getJobsForMonth(
    [dualJob],
    new Date(2026, 4, 1),
    "contractorCosts",
    false,
    true,
    flagsDual,
    true,
    "EvenByMonth",
    ","
  );
  assert.equal(contrJobsDD.length, 1);
  assert.equal(contrJobsDD[0].directExpenses.length, 1);
  assert.equal(contrJobsDD[0].directExpenses[0].supplier, "Dev Ltd");
  const ptJobsDD = DeepDiveEngine.getJobsForMonth(
    [dualJob],
    new Date(2026, 4, 1),
    "passthroughCosts",
    false,
    true,
    flagsDual,
    true,
    "EvenByMonth",
    ","
  );
  assert.equal(ptJobsDD.length, 1);
  assert.equal(ptJobsDD[0].directExpenses.length, 1);
  assert.equal(ptJobsDD[0].directExpenses[0].supplier, "Media Inc");

  // Expansion & popover reconciliation on dual-cost keyData
  const tkiDual = buildTenantKeyInfo({ use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes" });
  const snapDual = buildWave10Snapshot({
    tenantKeyInfo: tkiDual,
    jobs: [{
      id: makeSyntheticUuid("exp-conf-1"),
      tab_type: "confirmed",
      customer_name: "Exp Client",
      job_name: "Dual Popover",
      job_type: "Project",
      start_date: "2026-04-01",
      end_date: "2026-06-30",
      revenue: 30000,
      jc_contractor_costs: 6000,
      jc_external_costs: 3000,
      vat_applicable: "Yes",
      likelihood: 1,
    }],
    employees,
    employeeTerms,
  });
  const adjsDual = makeEmptyAdjs();
  adjsDual.passthrough[0] = 750;
  const mutDual = mutateFYDataForScenarios(snapDual.performanceData.years[1], makeScenarioCfg(snapDual, { yearIndex: 1, adjs: adjsDual }));
  const ptNodes = buildPerformanceExpansionNodes({
    expType: "dirCosts",
    headerMonths: mutDual.headerMonths,
    parentMonthlyValues: mutDual.rows[12].monthlyMath,
    parentTotalValue: mutDual.rows[12].totalMath,
    yearIdx: 1,
    keyData: snapDual.keyData,
    scenarioMeta: mutDual.scenarioMeta,
    isRestricted: false,
  });
  assert.ok(Array.isArray(ptNodes));
  const ddPt = buildDeepDiveData({
    ddType: "dirCosts",
    periodLabel: "Apr 26",
    monthIndex: 0,
    cellValue: mutDual.rows[12].monthlyValues[0],
    yearIndex: 1,
    targetDate: new Date(2026, 3, 1),
    keyData: snapDual.keyData,
    scenarioMeta: mutDual.scenarioMeta,
    isRestricted: false,
  });
  assert.equal(Math.round(parseMoney(ddPt.total)), Math.round(numRowVal(mutDual.rows[12], 0)));
});

// ============================================================================
// 5. MAKING UP CoS × PROFIT SHARE × TAX/VAT × CORP TAX BANDS MATRIX
// ============================================================================
test("Cat274.5 — Making up CoS × Profit share simultaneous solver, VAT/Tax schemes & Corp Tax bands", () => {
  const { employees, employeeTerms } = makeBaseEmployees();
  const solverCases = [
    { name: "Zero_Zero", mPct: 0, psSw: "None", psPct: 0, psPay: "None", del111: 1, mVat: "No", mTim: "Curr", vat: "Accrual", tax: "Standard" },
    { name: "M45_NoPS", mPct: 0.45, psSw: "None", psPct: 0, psPay: "None", del111: 1, mVat: "Yes", mTim: "Next", vat: "Cash", tax: "Standard" },
    { name: "NoM_PS15", mPct: 0, psSw: "Monthly", psPct: 0.15, psPay: "Monthly", del111: 1, mVat: "No", mTim: "Curr", vat: "Accrual", tax: "Transfers" },
    { name: "Coupled_45_15_60", mPct: 0.45, psSw: "Monthly", psPct: 0.15, psPay: "YearlyM13", del111: 0.6, mVat: "Yes", mTim: "Next", vat: "Cash", tax: "Transfers" },
  ];

  for (const sc of solverCases) {
    const tki = buildTenantKeyInfo({
      use_direct_contractor_costs: "Yes",
      use_direct_passthrough_costs: "Yes",
      making_up_cos_pct: sc.mPct,
      making_up_cos_delivery_pct: sc.del111,
      making_up_cos_vat: sc.mVat,
      making_up_cos_timing: sc.mTim,
      profit_share_accrual: sc.psSw,
      profit_share_pct: sc.psPct,
      profit_share_payment: sc.psPay,
      vat_payment_scheme: sc.vat,
      tax_payment_method: sc.tax,
    });
    const confJob = {
      id: makeSyntheticUuid(`s-conf-${sc.name}`),
      tab_type: "confirmed",
      customer_name: "Core",
      job_name: "Retainer",
      job_type: "Project",
      start_date: "2026-04-01",
      end_date: "2027-03-31",
      revenue: 360000,
      jc_contractor_costs: 24000,
      jc_external_costs: 12000,
      vat_applicable: "Yes",
      likelihood: 1,
    };
    const pipeJob = {
      id: makeSyntheticUuid(`s-pipe-${sc.name}`),
      tab_type: "pipeline",
      customer_name: "Upside",
      job_name: "Expansion",
      job_type: "Project",
      start_date: "2026-05-01",
      end_date: "2026-10-31",
      revenue: 120000,
      jc_contractor_costs: 12000,
      jc_external_costs: 6000,
      vat_applicable: "Yes",
      likelihood_pct: 0.5,
    };
    const outgoingItems = sc.mPct > 0
      ? [
          {
            id: makeSyntheticUuid(`r111-${sc.name}`),
            sheet_row_num: 111,
            section: "making_up_cos",
            name: "Making up cost of sales",
            delivery_pct: sc.del111,
            vat_applicable: sc.mVat,
            payment_timing: sc.mTim,
            invoice_timing: "Curr",
            raw_scalars: { "4": sc.del111, "5": sc.mVat, "7": sc.mTim, "8": "Curr" },
          },
          {
            id: makeSyntheticUuid(`r112-${sc.name}`),
            sheet_row_num: 112,
            section: "making_up_cos",
            name: String(sc.mPct),
            raw_scalars: { "0": sc.mPct },
          },
        ]
      : [];
    const snap = buildWave10Snapshot({ tenantKeyInfo: tki, jobs: [confJob, pipeJob], employees, employeeTerms, outgoingItems });
    const mutY1 = mutateFYDataForScenarios(
      snap.performanceData.years[1],
      makeScenarioCfg(snap, { yearIndex: 1, confirmedJobs: new Set([pipeJob.id]) })
    );
    const oracleSnap = buildWave10Snapshot({
      tenantKeyInfo: tki,
      jobs: [confJob, { ...pipeJob, tab_type: "confirmed", likelihood_pct: 1 }],
      employees,
      employeeTerms,
      outgoingItems,
    });
    assertRowParity(`Solver_${sc.name}`, mutY1, oracleSnap.performanceData.years[1], [3, 4, 8, 11, 12, 15, 17, 22, 23, 25, 29], { tol: 3 });

    // Cashflow runway finite & zero NaN across VAT/Tax schemes
    const runway = computeScenarioCashRunway({
      years: snap.performanceData.years,
      mutatedYearsByIdx: { 0: snap.performanceData.years[0], 1: mutY1, 2: snap.performanceData.years[2] },
      cashData: snap.cashData,
      keyData: snap.keyData,
      confirmedJobs: new Set([pipeJob.id]),
      jobs: snap.pipePortalJobs,
    });
    assert.ok(runway.months.every((m) => Number.isFinite(m.cashDelta) && Number.isFinite(m.scenarioClosing)));
  }

  // Zero-salary Making up CoS + Profit share (d = 0 -> B = 0)
  const tkiNoSal = buildTenantKeyInfo({
    making_up_cos_pct: 0.5,
    profit_share_accrual: "Monthly",
    profit_share_pct: 0.15,
  });
  const snapNoSal = buildWave10Snapshot({
    tenantKeyInfo: tkiNoSal,
    jobs: [{
      id: makeSyntheticUuid("nosal-conf"),
      tab_type: "confirmed",
      customer_name: "Solo",
      job_name: "Project",
      job_type: "Project",
      start_date: "2026-04-01",
      end_date: "2026-06-30",
      revenue: 60000,
      jc_contractor_costs: 6000,
      jc_external_costs: 3000,
      vat_applicable: "Yes",
      likelihood: 1,
    }],
    employees: [],
    employeeTerms: [],
  });
  const adjsNoSal = makeEmptyAdjs();
  adjsNoSal.rev[0] = 10000;
  const mutNoSal = mutateFYDataForScenarios(snapNoSal.performanceData.years[1], makeScenarioCfg(snapNoSal, { yearIndex: 1, adjs: adjsNoSal }));
  assert.equal(mutNoSal.scenarioMeta.psDel[0], 0);
  assert.equal(mutNoSal.scenarioMeta.psNonDel[0], 0);
  assert.ok(mutNoSal.scenarioMeta.mCos[0] > 0);

  // Corp Tax bands (0%, 19%, 26.5% marginal relief with associatedCompaniesCount, 25%, dividends add-back)
  const ctLoss = computeFyBelowOperatingProfit({
    fyStartYm: "2026-04",
    fyEndYm: "2027-03",
    operatingProfitMonths: Array(12).fill(-1000),
    revenueMonths: Array(12).fill(5000),
    dividendsAsSalaryMonths: Array(12).fill(0),
    corpTaxConfig: { rateMode: "uk_auto", associatedCompaniesCount: 0 },
  });
  assert.equal(ctLoss.effectiveRate, 0);

  const ctSmall = computeFyBelowOperatingProfit({
    fyStartYm: "2026-04",
    fyEndYm: "2027-03",
    operatingProfitMonths: Array(12).fill(3000), // 36k
    revenueMonths: Array(12).fill(10000),
    dividendsAsSalaryMonths: Array(12).fill(0),
    corpTaxConfig: { rateMode: "uk_auto", associatedCompaniesCount: 0 },
  });
  assert.ok(Math.abs(ctSmall.effectiveRate - 0.19) < 0.001, `Small profit rate ${ctSmall.effectiveRate}`);

  const ctMarginal0 = computeFyBelowOperatingProfit({
    fyStartYm: "2026-04",
    fyEndYm: "2027-03",
    operatingProfitMonths: Array(12).fill(10000), // 120k + 24k div = 144k
    revenueMonths: Array(12).fill(20000),
    dividendsAsSalaryMonths: Array(12).fill(2000),
    corpTaxConfig: { rateMode: "uk_auto", associatedCompaniesCount: 0 },
  });
  const ctMarginal2 = computeFyBelowOperatingProfit({
    fyStartYm: "2026-04",
    fyEndYm: "2027-03",
    operatingProfitMonths: Array(12).fill(10000), // 144k > 250k/3 = 83.3k -> 25%
    revenueMonths: Array(12).fill(20000),
    dividendsAsSalaryMonths: Array(12).fill(2000),
    corpTaxConfig: { rateMode: "uk_auto", associatedCompaniesCount: 2 },
  });
  assert.equal(ctMarginal0.taxableProfitTotal, 144000, "Dividends add back into taxable profit");
  assert.ok(ctMarginal2.effectiveRate > ctMarginal0.effectiveRate, "Associated companies push rate to 25%");
  assert.ok(Math.abs(ctMarginal2.effectiveRate - 0.25) < 0.001);
});

// ============================================================================
// 6. COMMISSION BASES WITH DUAL DIRECT COSTS (fee, gross margin, all-direct margin, fixed)
// ============================================================================
test("Cat274.6 — All 4 commission bases respect Wave 10 dual direct cost buckets", () => {
  const job = {
    revenue: 10000,
    jc_external_costs: 1500,
    jc_contractor_costs: 2500,
    direct_costs: 4000,
  };
  const tkiRev = buildTenantKeyInfo({
    revenue_or_income_mode: "Revenue",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
  });
  const rRev = computeJobFeeAndMarginForCommission(job, [], tkiRev);
  assert.equal(rRev.feeRevenue, 10000);
  assert.equal(rRev.grossMargin, 8500); // rev - pass-through
  assert.equal(rRev.allDirectMargin, 6000); // rev - pass-through - contractor

  assert.equal(
    computeCommissionAgreementTotal({ agreement: { calc_basis: "pct_fee_revenue", rate_pct: 10 }, ...rRev }),
    1000
  );
  assert.equal(
    computeCommissionAgreementTotal({ agreement: { calc_basis: "pct_gross_margin", rate_pct: 10 }, ...rRev }),
    850
  );
  assert.equal(
    computeCommissionAgreementTotal({ agreement: { calc_basis: "pct_all_direct_margin", rate_pct: 10 }, ...rRev }),
    600
  );
  assert.equal(
    computeCommissionAgreementTotal({ agreement: { calc_basis: "fixed_amount", fixed_amount: 425 }, ...rRev }),
    425
  );

  // Under Income mode, rev=10000, pass-through=1500, contractor=2500 -> grossMargin=8500, allDirectMargin=6000
  const tkiInc = buildTenantKeyInfo({
    revenue_or_income_mode: "Income",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
  });
  const rInc = computeJobFeeAndMarginForCommission(job, [], tkiInc);
  assert.equal(rInc.grossMargin, 8500);
  assert.equal(rInc.allDirectMargin, 6000);

  // Runtime Scenario Commissions delta injection across external expense & contractor payees
  const pipeId = makeSyntheticUuid("comm-pipe-1");
  const pipePortal = {
    id: "pipeline-2",
    jobUuid: pipeId,
    parentId: 0,
    type: "Pipeline",
    projectRetainer: "Project",
    startDate: "2026-04-01",
    endDate: "2026-05-31",
    likelihood: "50%",
    likelihoodNum: 0.5,
    revenue: 10000,
    contractorCosts: 2500,
    externalCosts: 1500,
    directCosts: 4000,
    isDualDirectCostsV2: true,
    useDirectContractorCosts: true,
    useDirectPassthroughCosts: true,
  };
  const gmTotal = computeCommissionAgreementTotal({ agreement: { calc_basis: "pct_gross_margin", rate_pct: 10 }, ...rRev });
  const admTotal = computeCommissionAgreementTotal({ agreement: { calc_basis: "pct_all_direct_margin", rate_pct: 10 }, ...rRev });
  const commModel = {
    enabled: true,
    byJob: {
      [pipeId]: {
        portalJobId: pipeId,
        external: {
          weighted: {
            pnlDelExp: { "2026-04": gmTotal * 0.5 },
            pnlDelStaff: { "2026-05": admTotal * 0.5 },
            expByCategoryDel: { "2026-04": { Commission: gmTotal * 0.5 } },
            contractorByNameDel: { "2026-05": { "Partner A": admTotal * 0.5 } },
          },
          confirmed: {
            pnlDelExp: { "2026-04": gmTotal },
            pnlDelStaff: { "2026-05": admTotal },
            expByCategoryDel: { "2026-04": { Commission: gmTotal } },
            contractorByNameDel: { "2026-05": { "Partner A": admTotal } },
          },
        },
      },
    },
  };
  const commEval = evaluateScenarioCommissionsDeltas({
    jobs: [pipePortal],
    confirmedJobs: new Set([pipeId]),
    disabledJobs: new Set(),
    scenarioCommissions: commModel,
  });
  assert.ok(Math.abs(commEval.pnlDelExpByYm["2026-04"] - 425) <= 0.01, `ext exp delta ${commEval.pnlDelExpByYm["2026-04"]}`);
  assert.ok(Math.abs(commEval.pnlDelStaffByYm["2026-05"] - 300) <= 0.01, `ext contr delta ${commEval.pnlDelStaffByYm["2026-05"]}`);
});

// ============================================================================
// 7. BLANK job_type PROJECT DATE RULES & OVERDUE PIPELINE DATE-SHIFT ORACLE
// ============================================================================
test("Cat274.7 — Blank job_type defaults to Project with date_adjustment_rules, and overdue shifted pipeline deals confirm on shifted window", () => {
  const { employees, employeeTerms } = makeBaseEmployees();

  // 7a. Blank job_type pipeline deal (Eleven / TOAST shape: 6-Jan-26 .. 5-Apr-26, £3,500, 0% likelihood, 5-day adjust)
  const toastId = makeSyntheticUuid("cat274-toast-blank-type");
  const tkiEleven = buildTenantKeyInfo({
    fy_start_date: "2025-04-01",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "No",
    date_adjustment_rules: {
      projectStartDate: "5-day adjust",
      projectEndDate: "5-day adjust",
      retainerDates: "10-day min",
      retainerDur: "Raw date rounding",
      moveCrmDatesIfPast: "Yes - to curr month",
      noEndDateRetainerMonths: 18,
    },
  });
  const toastDbJob = {
    id: toastId,
    tab_type: "pipeline",
    sheet_row_num: 2,
    customer_name: "TOAST",
    job_name: "",
    job_type: "",
    start_date: "6-Jan-26",
    end_date: "5-Apr-26",
    revenue: 3500,
    direct_costs: 0,
    vat_applicable: "Yes",
    likelihood_pct: 0,
    copied_to_confirmed: "No",
    raw_scalars: {},
    extra_fields: {},
  };
  const toastBundle = {
    tenantKeyInfo: tkiEleven,
    jobsByTab: { Pipeline: [toastDbJob], Confirmed: [] },
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    retainerSeries: [],
    retainerRateTiers: [],
    paymentTranches: [],
    jobRecognitionSchedules: [],
    relLookup: {
      seriesById: new Map(),
      periodsByJobId: new Map(),
      jobRecognitionSchedulesByJobId: new Map(),
    },
  };
  const toastPortal = buildPortalJobsDirectFromBundle(toastBundle, "Pipeline", { isJobCosting: false });
  assert.equal(toastPortal.length, 1);
  assert.equal(toastPortal[0].projectRetainer, "Project");
  assert.equal(toastPortal[0].eqStartDate, "2026-01-01", "Blank job_type must apply Project start date rules");
  assert.equal(toastPortal[0].erEndDate, "2026-03-31", "Blank job_type must apply 5-day adjust end date rule (5-Apr-26 -> 31-Mar-26)");

  const toastSnap = buildWave10Snapshot({
    tenantKeyInfo: tkiEleven,
    jobs: [toastDbJob],
    employees,
    employeeTerms,
    refDateIso: "2026-01-15",
  });
  const toastMut = mutateFYDataForScenarios(
    toastSnap.performanceData.years[1],
    makeScenarioCfg(toastSnap, {
      yearIndex: 1,
      jobs: toastPortal,
      confirmedJobs: new Set([toastId]),
    })
  );
  const toastOracle = buildWave10Snapshot({
    tenantKeyInfo: tkiEleven,
    jobs: [{ ...toastDbJob, tab_type: "confirmed", job_type: "Project", likelihood_pct: 1 }],
    employees,
    employeeTerms,
    refDateIso: "2026-01-15",
  });
  // Jan-Mar 2026 (M9, M10, M11 of FY25/26) get £1,167/mo; Apr 2026 (Y2 M0) stays £0
  assertRowParity("BlankType_TOAST", toastMut, toastOracle.performanceData.years[1], [3, 4, 8], { tol: 1 });
  assert.equal(Math.round(numRowVal(toastMut.rows[3], 9)), 1167);
  assert.equal(Math.round(numRowVal(toastMut.rows[3], 10)), 1167);
  assert.equal(Math.round(numRowVal(toastMut.rows[3], 11)), 1167);

  // 7b. Overdue pipeline deal rolled forward by moveCrmDatesIfPast (The Anteroom shape: 30-Nov-26 .. 30-Jan-27 at 2027-01-01)
  const anteroomId = makeSyntheticUuid("cat274-anteroom-shifted");
  const tkiAnteroom = buildTenantKeyInfo({
    fy_start_date: "2026-07-01",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "No",
    uneven_split: "No",
    date_adjustment_rules: {
      projectStartDate: "5-day adjust",
      projectEndDate: "10-day adjust",
      retainerDates: "10-day min",
      retainerDur: "Raw date rounding",
      moveCrmDatesIfPast: "Yes - to next month",
      noEndDateRetainerMonths: 18,
    },
  });
  const shiftedDates = computeParentJobDatesAndMonths_({
    jobType: "Project",
    alSerial: parseDateToExcelSerial("30-Nov-26"),
    amSerial: parseDateToExcelSerial("30-Jan-27"),
    likelihoodPct: 0.1,
    copiedToConfirmed: false,
    dateRules: tkiAnteroom.date_adjustment_rules,
    isPipeline: true,
    todaySerial: parseDateToExcelSerial("2027-01-01"),
  });
  const fmtSer = (s) => {
    const ymd = excelSerialToYmd(s);
    return `${ymd.year}-${String(ymd.month1).padStart(2, "0")}-${String(ymd.day).padStart(2, "0")}`;
  };
  const shiftedStart = fmtSer(shiftedDates.eqSerial);
  const shiftedEnd = fmtSer(shiftedDates.erSerial);
  assert.equal(shiftedStart, "2027-02-01");
  assert.equal(shiftedEnd, "2027-03-31");

  const antDbJob = {
    id: anteroomId,
    tab_type: "pipeline",
    sheet_row_num: 2,
    customer_name: "Bentry Infrastructure",
    job_name: "Workshop 2",
    job_type: "Project",
    start_date: "30-Nov-26",
    end_date: "30-Jan-27",
    revenue: 5000,
    direct_costs: 0,
    vat_applicable: "Yes",
    likelihood_pct: 0.1,
    copied_to_confirmed: "No",
  };
  const antBaseSnap = buildWave10Snapshot({
    tenantKeyInfo: tkiAnteroom,
    jobs: [antDbJob],
    employees,
    employeeTerms,
    refDateIso: "2027-01-01",
  });
  const antPortalJob = {
    ...antBaseSnap.pipePortalJobs[0],
    eqStartDate: shiftedStart,
    erEndDate: shiftedEnd,
  };
  const antMut = mutateFYDataForScenarios(
    antBaseSnap.performanceData.years[1],
    makeScenarioCfg(antBaseSnap, {
      yearIndex: 1,
      jobs: [antPortalJob],
      confirmedJobs: new Set([anteroomId]),
    })
  );
  // Oracle promotes deal using its shifted pipeline forecast window (Feb-Mar 2027)
  const antOracle = buildWave10Snapshot({
    tenantKeyInfo: tkiAnteroom,
    jobs: [{ ...antDbJob, tab_type: "confirmed", start_date: shiftedStart, end_date: shiftedEnd, likelihood_pct: 1 }],
    employees,
    employeeTerms,
    refDateIso: "2027-01-01",
  });
  assertRowParity("ShiftedPipe_Anteroom", antMut, antOracle.performanceData.years[1], [3, 4, 8], { tol: 1 });
  assert.equal(Math.round(numRowVal(antMut.rows[3], 5)), 0, "Elapsed Dec 2026 must remain £0");
  assert.equal(Math.round(numRowVal(antMut.rows[3], 7)), 2500, "Feb 2027 gets £2,500");
  assert.equal(Math.round(numRowVal(antMut.rows[3], 8)), 2500, "Mar 2027 gets £2,500");
});
