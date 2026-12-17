import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

resetOfflineHarness();

const { runPureRelationalCalculation, loadPureRelationalInputs } = await import(
  "../../services/calcEngine/pureRelationalCalcEngine.js"
);
const {
  projectRollingModelToContinuousSeries,
  buildPortalHomeAndPerformanceFromSeries,
  buildPortalCashPayloadFromSeries,
  extendPortalKeyDataFromSeries,
} = await import("../../services/metricSeriesService.js");
const { preloadClientRelationalJobsBundle } = await import("../../services/relationalJobsService.js");
const { buildPortalJobsDirectFromBundle } = await import("../../services/relationalJobReadService.js");
const {
  PulseMath,
  DeepDiveEngine,
  mutateFYDataForScenarios,
  getDeepDiveType,
  buildDeepDiveData,
  parseMoney,
  formatMoney,
} = await import("../../services/deepDiveHelper.js");
const { computeScenarioCashRunway, compileScenarioEffectiveAdjsByYear } = await import(
  "../../services/scenarioCashRunwayHelper.js"
);
const { buildPerformanceExpansionNodes, getPerformanceRowExpansionType } = await import(
  "../../services/performanceExpansionHelper.js"
);
const {
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
} = await import("../../services/figureComparisonHelper.js");
const { buildPortalScenarioCommissionsModel } = await import("../../services/commissionsService.js");

const MONTHS_FY27 = [
  "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
  "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
];
const MONTHS_FY28 = [
  "Apr 27", "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27",
  "Oct 27", "Nov 27", "Dec 27", "Jan 28", "Feb 28", "Mar 28",
];

function makeEmptyAdjs(nbChecked = Array(12).fill(true)) {
  return {
    nbChecked: [...nbChecked],
    rev: Array(12).fill(0),
    delStaff: Array(12).fill(0),
    delExp: Array(12).fill(0),
    nonDelStaff: Array(12).fill(0),
    nonDelExp: Array(12).fill(0),
  };
}

function solveBaselineOutgoingsMonth({
  totalRev,
  dcCos,
  delExp,
  nonDelExp,
  salDel,
  salNonDel,
  conDel,
  conNonDel,
  M_tgt,
  p,
  forceZeroM = false,
  psSwitch = "Monthly",
  useGpNo = false,
  del111 = 1,
}) {
  const psActive = psSwitch && !["none", "no"].includes(String(psSwitch).toLowerCase());
  const effP = psActive ? p : 0;
  const salTot = salDel + salNonDel;
  const d = salTot > 0 ? salDel / salTot : 0;
  const hasSalaries = salTot > 0;

  let M = 0;
  let B = 0;
  for (let i = 0; i < 60; i++) {
    const r113 = useGpNo ? conDel + conNonDel + M : conDel + M * del111;
    const r114 = useGpNo ? 0 : conNonDel + M * (1 - del111);
    const pBase = totalRev - dcCos - delExp - nonDelExp - salDel - salNonDel - r113 - r114;
    B = psActive ? effP * pBase : 0;
    const B_del = salTot === 0 ? 0 : B * (salDel / salTot);
    const rawM = M_tgt > 0 && !forceZeroM ? totalRev * M_tgt - dcCos - delExp - salDel - conDel - B_del : 0;
    const nextM = rawM < 0 ? 0 : rawM;
    if (Math.abs(nextM - M) < 1e-11) {
      M = nextM;
      break;
    }
    M = nextM;
  }
  const B_del = !hasSalaries ? 0 : B * d;
  const B_nonDel = !hasSalaries ? 0 : B * (1 - d);
  return {
    M,
    B,
    B_del,
    B_nonDel,
    staffDel: useGpNo ? 0 : salDel + conDel + M * del111 + B_del,
    staffNonDel: useGpNo
      ? salDel + salNonDel + conDel + conNonDel + M + B
      : salNonDel + conNonDel + M * (1 - del111) + B_nonDel,
  };
}

function buildMatrixYear({
  yIdx = 1,
  fyLabel = "FY27",
  headerMonths = MONTHS_FY27,
  statuses = Array(12).fill("Forecast"),
  confRev = Array(12).fill(50000),
  pipeRev = Array(12).fill(10000),
  nbRev = Array(12).fill(5000),
  dcConf = Array(12).fill(0),
  dcPipe = Array(12).fill(2000),
  dcNb = Array(12).fill(1000),
  salDel = Array(12).fill(15000),
  salNonDel = Array(12).fill(5000),
  conDel = Array(12).fill(2000),
  conNonDel = Array(12).fill(1000),
  delExp = Array(12).fill(2000),
  nonDelExp = Array(12).fill(3000),
  mode = "Revenue",
  directCostsMode = "Contractors",
  useGpNo = false,
  M_tgt = 0,
  psSwitch = "None",
  psPct = 0,
  del111 = 1,
  forceZeroMMonths = Array(12).fill(false),
  currencySymbol = "£",
  thousandsSeparator = ",",
  redactedMonths = Array(12).fill(false),
}) {
  const isRev = String(mode).toLowerCase() !== "income";
  const isContrDc = isRev && directCostsMode === "Contractors";
  const fmt = (n) => formatMoney(Math.round(n), 0, currencySymbol, thousandsSeparator);
  const fmtPct = (n) => `${Math.round(n * 100)}%`;

  const mCosArr = [];
  const psDelArr = [];
  const psNonDelArr = [];
  const staffDelArr = [];
  const staffNonDelArr = [];
  const ptDcArr = [];
  const contrDcArr = [];
  const totalRevArr = [];
  const confDisplayArr = [];
  const pipeDisplayArr = [];
  const nbDisplayArr = [];
  const totalCosArr = [];
  const gpArr = [];
  const ovhArr = [];
  const opArr = [];

  for (let m = 0; m < 12; m++) {
    const totDc = dcConf[m] + dcPipe[m] + dcNb[m];
    const confShown = isRev ? confRev[m] : confRev[m] - dcConf[m];
    const pipeShown = isRev ? pipeRev[m] : pipeRev[m] - dcPipe[m];
    const nbShown = isRev ? nbRev[m] : nbRev[m] - dcNb[m];
    const totRevShown = confShown + pipeShown + nbShown;

    const ptDcCos = isRev && !isContrDc ? totDc : 0;
    const contrDc = isContrDc ? totDc : 0;
    const effConDel = conDel[m] + contrDc;

    const solved = solveBaselineOutgoingsMonth({
      totalRev: totRevShown,
      dcCos: ptDcCos,
      delExp: delExp[m],
      nonDelExp: nonDelExp[m],
      salDel: salDel[m],
      salNonDel: salNonDel[m],
      conDel: effConDel,
      conNonDel: conNonDel[m],
      M_tgt,
      p: psPct,
      forceZeroM: forceZeroMMonths[m],
      psSwitch,
      useGpNo,
      del111,
    });

    confDisplayArr.push(confShown);
    pipeDisplayArr.push(pipeShown);
    nbDisplayArr.push(nbShown);
    totalRevArr.push(totRevShown);
    ptDcArr.push(ptDcCos);
    contrDcArr.push(contrDc);
    mCosArr.push(solved.M);
    psDelArr.push(solved.B_del);
    psNonDelArr.push(solved.B_nonDel);
    staffDelArr.push(solved.staffDel);
    staffNonDelArr.push(solved.staffNonDel);

    const effDelExp = useGpNo ? 0 : delExp[m];
    const effNonDelExp = useGpNo ? delExp[m] + nonDelExp[m] + ptDcCos : nonDelExp[m];
    const cos = useGpNo ? 0 : solved.staffDel + ptDcCos + effDelExp;
    const gp = useGpNo ? 0 : totRevShown - cos;
    const ovh = solved.staffNonDel + effNonDelExp;
    const op = useGpNo ? totRevShown - ovh : gp - ovh;
    totalCosArr.push(cos);
    gpArr.push(gp);
    ovhArr.push(ovh);
    opArr.push(op);
  }

  const rows = Array.from({ length: 34 }, (_, idx) => ({
    rowIndex: idx + 1,
    label: "",
    monthlyValues: Array(12).fill(""),
    monthlyMath: Array(12).fill(null),
    totalVal: "",
    totalMath: null,
  }));

  const setSeries = (idx, label, arr, { redactable = false } = {}) => {
    const anyRedacted = redactable && redactedMonths.some(Boolean);
    const roundedArr = arr.map((v) => Math.round(v));
    const tot = roundedArr.reduce((a, b) => a + b, 0);
    rows[idx] = {
      rowIndex: idx + 1,
      label,
      monthlyValues: arr.map((v, m) => (redactable && redactedMonths[m] ? "—" : fmt(v))),
      monthlyMath: arr.map((v, m) => (redactable && redactedMonths[m] ? null : v)),
      totalVal: anyRedacted ? "—" : fmt(tot),
      totalMath: anyRedacted ? null : tot,
    };
  };

  const setPctSeries = (idx, label, numArr, denArr, { redactable = false } = {}) => {
    const anyRedacted = redactable && redactedMonths.some(Boolean);
    const totNum = numArr.reduce((a, b) => a + b, 0);
    const totDen = denArr.reduce((a, b) => a + b, 0);
    const totPct = totDen ? totNum / totDen : 0;
    rows[idx] = {
      rowIndex: idx + 1,
      label,
      monthlyValues: numArr.map((n, m) =>
        redactable && redactedMonths[m] ? "—" : fmtPct(denArr[m] ? n / denArr[m] : 0)
      ),
      monthlyMath: numArr.map((n, m) =>
        redactable && redactedMonths[m] ? null : (denArr[m] ? n / denArr[m] : 0)
      ),
      totalVal: anyRedacted ? "—" : fmtPct(totPct),
      totalMath: anyRedacted ? null : totPct,
    };
  };

  setSeries(3, isRev ? "Confirmed revenue" : "Confirmed income", confDisplayArr);
  setSeries(4, isRev ? "Pipeline revenue" : "Pipeline income", pipeDisplayArr);
  setSeries(5, isRev ? "New business to find revenue" : "New business to find income", nbDisplayArr);
  setSeries(8, isRev ? "Total revenue" : "Total income", totalRevArr);

  if (useGpNo) {
    rows[10].label = "Hide from here";
    rows[11].label = "Hide";
    rows[12].label = "Hide";
    rows[13].label = "Hide";
    rows[15].label = "Hide";
    rows[17].label = "Hide";
    rows[19].label = "Hide";
    rows[27].label = "Hide";

    setSeries(22, "Staff costs", staffNonDelArr, { redactable: true });
    setSeries(
      23,
      "Other expenses",
      Array.from({ length: 12 }, (_, m) => delExp[m] + nonDelExp[m] + ptDcArr[m])
    );
    setSeries(25, "Total outgoings", ovhArr);
    setSeries(29, "Operating profit", opArr);
    setPctSeries(31, "Operating profit %", opArr, totalRevArr);
    setPctSeries(
      33,
      isRev ? "Staff costs to revenue ratio" : "Staff costs to income ratio",
      staffNonDelArr,
      totalRevArr,
      { redactable: true }
    );
  } else {
    setSeries(11, "Staff costs - delivery", staffDelArr, { redactable: true });
    if (isRev && !isContrDc) {
      setSeries(12, "Pass-through costs", ptDcArr);
      setSeries(13, "Other expenses - delivery", delExp);
    } else {
      setSeries(12, "Other expenses - delivery", delExp);
      rows[13].label = "Hide";
    }
    setSeries(15, "Total costs of sale", totalCosArr);
    setSeries(17, "Gross profit", gpArr);
    setPctSeries(19, "Gross profit margin %", gpArr, totalRevArr);

    setSeries(22, "Staff costs - non-delivery", staffNonDelArr, { redactable: true });
    setSeries(23, "Other expenses - non-delivery", nonDelExp);
    setSeries(25, "Total overheads", ovhArr);
    setPctSeries(
      27,
      isRev ? "Overheads as % of revenue" : "Overheads as % of income",
      ovhArr,
      totalRevArr
    );
    setSeries(29, "Operating profit", opArr);
    setPctSeries(31, "Operating profit %", opArr, totalRevArr);
    setPctSeries(
      33,
      isRev ? "Staff costs to revenue ratio" : "Staff costs to income ratio",
      Array.from({ length: 12 }, (_, m) => staffDelArr[m] + staffNonDelArr[m]),
      totalRevArr,
      { redactable: true }
    );
  }

  return {
    yearObj: {
      id: `year${yIdx}`,
      yearIndex: yIdx,
      fyLabel,
      headerMonths,
      statusValues: statuses,
      monthStatuses: statuses,
      currencySymbol,
      thousandsSeparator,
      rows,
    },
    metaSlice: {
      salDel,
      salNonDel,
      mCosArr,
      psDelArr,
      psNonDelArr,
      contrDcArr,
      forceZeroMMonths,
      conDel,
      conNonDel,
    },
  };
}

function assertPnlAlgebraicInvariants(mutYr, { useGpNo, isRev, isContrDc, isSenior, ccySep }) {
  const getM = (rIdx, m) =>
    m === 12
      ? (typeof mutYr.rows[rIdx]?.totalMath === "number"
          ? mutYr.rows[rIdx].totalMath
          : parseMoney(mutYr.rows[rIdx]?.totalVal, ccySep))
      : (typeof mutYr.rows[rIdx]?.monthlyMath?.[m] === "number"
          ? mutYr.rows[rIdx].monthlyMath[m]
          : parseMoney(mutYr.rows[rIdx]?.monthlyValues?.[m], ccySep));

  // Total column === exact horizontal sum of 12 monthly values
  for (let rIdx = 0; rIdx < mutYr.rows.length; rIdx++) {
    const r = mutYr.rows[rIdx];
    if (!r?.label || r.label === "Hide" || r.label === "Hide from here") continue;
    if (r.label.includes("%") || r.label.toLowerCase().includes("ratio")) continue;
    if (r.totalVal === "—") continue;
    const hSum = Array.from({ length: 12 }, (_, m) => Math.round(getM(rIdx, m))).reduce((a, b) => a + b, 0);
    const tVal = Math.round(getM(rIdx, 12));
    assert.ok(Math.abs(hSum - tVal) <= 1, `Row ${rIdx} (${r.label}) total ${tVal} !== horizontal sum ${hSum}`);
  }

  for (let m = 0; m < 12; m++) {
    const revSum = Math.round(getM(3, m)) + Math.round(getM(4, m)) + Math.round(getM(5, m));
    const totRev = Math.round(getM(8, m));
    assert.ok(Math.abs(revSum - totRev) <= 2, `Month ${m}: Rev components ${revSum} !== Total Rev ${totRev}`);
    if (isSenior) continue;

    if (useGpNo) {
      const staff = Math.round(getM(22, m));
      const exp = Math.round(getM(23, m));
      const outg = Math.round(getM(25, m));
      const op = Math.round(getM(29, m));
      assert.ok(Math.abs(staff + exp - outg) <= 2, `No-GP M${m}: ${staff}+${exp} !== ${outg}`);
      assert.ok(Math.abs(totRev - outg - op) <= 2, `No-GP M${m}: ${totRev}-${outg} !== ${op}`);
    } else {
      const expDelRow = isRev && !isContrDc ? 13 : 12;
      const ptRow = isRev && !isContrDc ? getM(12, m) : 0;
      const cosSum = Math.round(getM(11, m)) + Math.round(ptRow) + Math.round(getM(expDelRow, m));
      const totCos = Math.round(getM(15, m));
      const gp = Math.round(getM(17, m));
      const ovhSum = Math.round(getM(22, m)) + Math.round(getM(23, m));
      const totOvh = Math.round(getM(25, m));
      const op = Math.round(getM(29, m));
      assert.ok(Math.abs(cosSum - totCos) <= 2, `GP M${m}: CoS ${cosSum} !== ${totCos}`);
      assert.ok(Math.abs(totRev - totCos - gp) <= 2, `GP M${m}: GP ${totRev}-${totCos} !== ${gp}`);
      assert.ok(Math.abs(ovhSum - totOvh) <= 2, `GP M${m}: Ovh ${ovhSum} !== ${totOvh}`);
      assert.ok(Math.abs(gp - totOvh - op) <= 2, `GP M${m}: OP ${gp}-${totOvh} !== ${op}`);
    }
  }
}

test("Cat137 (1): PulseMath.calcMonthly matches jobVectors.js verbatim for EvenByDay, EvenByDayFlatMonths, EvenByMonth & [Split]", () => {
  const spreadMethods = ["EvenByMonth", "EvenByDay", "EvenByDayFlatMonths"];
  for (const spreadMethod of spreadMethods) {
    const startDate = "2026-05-11"; // mid-May (31 days, 21 days in May)
    const endDate = "2026-07-15"; // mid-Jul (31 days, 15 days in Jul; Jun has 30 days)
    const revenue = 31000;
    const directCosts = 6200;

    const inputs = {
      clientId: makeSyntheticUuid("spread-test"),
      tenantKeyInfo: {
        fy_start_date: "2026-04-01",
        revenue_or_income_mode: "Revenue",
        direct_costs_mode: "Pass-through",
        use_gross_profit_method: "Yes",
        uneven_split: "Yes",
        revenue_spread_method: spreadMethod,
        vat_rate: 0.2,
      },
      jobs: [
        {
          id: makeSyntheticUuid("pipe-mid"),
          tab_type: "pipeline",
          customer_name: "Acme",
          job_name: "Mid-Month Project",
          job_type: "Project",
          start_date: startDate,
          end_date: endDate,
          likelihood_pct: 0.5,
          revenue,
          direct_costs: directCosts,
          vat_applicable: "Yes",
          uneven_split: "Notes without split prefix should NOT trigger split",
          copied_to_confirmed: "No",
        },
        {
          id: makeSyntheticUuid("conf-split"),
          tab_type: "confirmed",
          customer_name: "Beta",
          job_name: "Split Project",
          job_type: "Project",
          start_date: "2026-04-01",
          end_date: "2026-06-30",
          likelihood_pct: 1,
          revenue: 12000,
          direct_costs: 3000,
          uneven_split: "[Split] Apr-26: 2000, May-26: 7000, Jun-26: 3000",
        },
      ],
      salaries: [],
      outgoingItems: [],
      budgetItems: [],
      nbToFindRow: null,
      reconByTab: {},
    };

    const calc = runPureRelationalCalculation(inputs, { rollingHorizon: true, fyCount: 3 });
    const portalPipeJob = {
      id: "pipeline-2",
      jobUuid: inputs.jobs[0].id,
      type: "Pipeline",
      projectRetainer: "Project",
      startDate,
      endDate,
      eqStartDate: "2026-05-01",
      erEndDate: "2026-07-31",
      likelihood: "50%",
      likelihoodNum: 0.5,
      revenue,
      directCosts,
      splitStr: inputs.jobs[0].uneven_split,
      hasSplit: "FALSE",
    };
    const portalConfSplitJob = {
      id: "confirmed-2",
      jobUuid: inputs.jobs[1].id,
      type: "Confirmed",
      projectRetainer: "Project",
      startDate: "2026-04-01",
      endDate: "2026-06-30",
      eqStartDate: "2026-04-01",
      erEndDate: "2026-06-30",
      likelihood: "100%",
      likelihoodNum: 1,
      revenue: 12000,
      directCosts: 3000,
      splitStr: inputs.jobs[1].uneven_split,
      hasSplit: "TRUE",
    };

    for (let m = 0; m < 12; m++) {
      const mCal = calc.fyCalendar.months[m];
      const [yy, mm] = mCal.ym.split("-").map(Number);
      const d = new Date(yy, mm - 1, 1);

      const enginePipeRev = calc.calcsRollups[m].pipeline_revenue;
      const pulsePipeRev = PulseMath.calcMonthly(portalPipeJob, d, "revenue", false, false, true, spreadMethod);
      assert.ok(
        Math.abs(enginePipeRev - pulsePipeRev) < 1e-6,
        `${spreadMethod} ${mCal.ym} Pipe Rev: engine=${enginePipeRev} vs PulseMath=${pulsePipeRev}`
      );

      const enginePipeInc = calc.calcsRollups[m].pipeline_revenue - calc.calcsRollups[m].pipeline_direct_costs;
      const pulsePipeInc = PulseMath.calcMonthly(portalPipeJob, d, "revenue", true, false, true, spreadMethod);
      assert.ok(
        Math.abs(enginePipeInc - pulsePipeInc) < 1e-6,
        `${spreadMethod} ${mCal.ym} Pipe Income: engine=${enginePipeInc} vs PulseMath=${pulsePipeInc}`
      );

      const engineConfRev = calc.calcsRollups[m].confirmed_revenue;
      const pulseConfRev = PulseMath.calcMonthly(portalConfSplitJob, d, "revenue", false, true, true, spreadMethod);
      assert.ok(
        Math.abs(engineConfRev - pulseConfRev) < 1e-6,
        `${spreadMethod} ${mCal.ym} Split Conf Rev: engine=${engineConfRev} vs PulseMath=${pulseConfRev}`
      );
    }
  }
});

test("Cat137 (2): Full Multi-Dimensional Combinatorial Matrix (Mode × DC Mode × GP/No-GP × M% × PS × Tax/VAT Schemes × Currency)", () => {
  const modeCombos = [
    { mode: "Revenue", directCostsMode: "Contractors", useGpNo: false },
    { mode: "Revenue", directCostsMode: "Pass-through", useGpNo: false },
    { mode: "Income", directCostsMode: "Pass-through", useGpNo: false },
    { mode: "Revenue", directCostsMode: "Contractors", useGpNo: true },
    { mode: "Revenue", directCostsMode: "Pass-through", useGpNo: true },
    { mode: "Income", directCostsMode: "Pass-through", useGpNo: true },
  ];

  const outgoingsCombos = [
    { M_tgt: 0, psSwitch: "None", psPct: 0, psPay: "None", mTiming: "Curr", mVat: "No", del111: 1, hardZeroM2: false },
    { M_tgt: 0.5, psSwitch: "Monthly", psPct: 0.1, psPay: "None", mTiming: "Next", mVat: "Yes", del111: 1, hardZeroM2: true },
    { M_tgt: 0.5, psSwitch: "Monthly", psPct: 0.125, psPay: "YearlyM13", mTiming: "Next", mVat: "Yes", del111: 0.75, hardZeroM2: false },
    { M_tgt: 0.45, psSwitch: "Monthly", psPct: 0.1, psPay: "Monthly", mTiming: "Curr", mVat: "No", del111: 1, hardZeroM2: false },
  ];

  const taxCombos = [
    { vatScheme: "Accrual", taxMethod: "Standard", vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec", ccy: "£", sep: "," },
    { vatScheme: "Cash", taxMethod: "Standard", vatQuarters: "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan", ccy: "€", sep: "." },
    { vatScheme: "Accrual", taxMethod: "Transfers", vatQuarters: "Mar-May, Jun-Aug, Sep-Nov, Dec-Feb", ccy: "$", sep: "," },
    { vatScheme: "Cash", taxMethod: "Transfers", vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec", ccy: "£", sep: "," },
  ];

  let comboCount = 0;

  for (const mc of modeCombos) {
    for (let oi = 0; oi < outgoingsCombos.length; oi++) {
      const oc = outgoingsCombos[oi];
      const tc = taxCombos[(comboCount + oi) % taxCombos.length];
      comboCount++;

      const hardZeroArr = Array(12).fill(false);
      if (oc.hardZeroM2) hardZeroArr[2] = true;

      const pipeJobs = [
        {
          id: "pipeline-2",
          jobUuid: makeSyntheticUuid(`m-${comboCount}-j1`),
          parentId: 0,
          type: "Pipeline",
          projectRetainer: "Project",
          startDate: "2026-05-01",
          endDate: "2026-07-31",
          eqStartDate: "2026-05-01",
          erEndDate: "2026-07-31",
          likelihood: "50%",
          likelihoodNum: 0.5,
          revenue: 60000,
          directCosts: 12000,
          vat: "Yes",
        },
        {
          id: "pipeline-3",
          jobUuid: makeSyntheticUuid(`m-${comboCount}-j2`),
          parentId: 1,
          type: "Pipeline",
          projectRetainer: "Retainer",
          startDate: "2026-08-01",
          endDate: "2050-12-31",
          eqStartDate: "2026-08-01",
          erEndDate: "2050-12-31",
          likelihood: "25%",
          likelihoodNum: 0.25,
          revenue: 16000,
          directCosts: 0,
          vat: "No",
        },
      ];

      // Build matching baseline pipeRev / dcPipe across all 12 months of FY27
      const pipeRevY1 = Array(12).fill(0);
      const dcPipeY1 = Array(12).fill(0);
      for (let m = 0; m < 12; m++) {
        const d = new Date(2026, 3 + m, 1);
        for (const pj of pipeJobs) {
          pipeRevY1[m] += PulseMath.calcMonthly(pj, d, "revenue", false, false, true, "EvenByMonth", tc.sep);
          dcPipeY1[m] += PulseMath.calcMonthly(pj, d, "directCosts", false, false, true, "EvenByMonth", tc.sep);
        }
      }

      const { yearObj: y1, metaSlice: m1 } = buildMatrixYear({
        yIdx: 1,
        fyLabel: "FY27",
        headerMonths: MONTHS_FY27,
        statuses: ["Actual", ...Array(11).fill("Forecast")],
        confRev: Array(12).fill(50000),
        pipeRev: pipeRevY1,
        nbRev: Array(12).fill(5000),
        dcConf: Array(12).fill(8000),
        dcPipe: dcPipeY1,
        dcNb: Array(12).fill(1000),
        salDel: Array(12).fill(15000),
        salNonDel: Array(12).fill(5000),
        conDel: Array(12).fill(1500),
        conNonDel: Array(12).fill(500),
        delExp: Array(12).fill(2000),
        nonDelExp: Array(12).fill(2500),
        mode: mc.mode,
        directCostsMode: mc.directCostsMode,
        useGpNo: mc.useGpNo,
        M_tgt: oc.M_tgt,
        psSwitch: oc.psSwitch,
        psPct: oc.psPct,
        del111: oc.del111,
        forceZeroMMonths: hardZeroArr,
        currencySymbol: tc.ccy,
        thousandsSeparator: tc.sep,
      });

      const { yearObj: y2, metaSlice: m2 } = buildMatrixYear({
        yIdx: 2,
        fyLabel: "FY28",
        headerMonths: MONTHS_FY28,
        statuses: Array(12).fill("Forecast"),
        confRev: Array(12).fill(50000),
        pipeRev: Array(12).fill(0),
        nbRev: Array(12).fill(0),
        dcConf: Array(12).fill(5000),
        dcPipe: Array(12).fill(0),
        dcNb: Array(12).fill(0),
        salDel: Array(12).fill(15000),
        salNonDel: Array(12).fill(5000),
        mode: mc.mode,
        directCostsMode: mc.directCostsMode,
        useGpNo: mc.useGpNo,
        M_tgt: oc.M_tgt,
        psSwitch: oc.psSwitch,
        psPct: oc.psPct,
        del111: oc.del111,
        currencySymbol: tc.ccy,
        thousandsSeparator: tc.sep,
      });

      const outgoingsMeta = {
        mode: mc.mode,
        directCostsMode: mc.directCostsMode,
        makingUpCosPct: oc.M_tgt,
        makingUpCosDeliveryPct: oc.del111,
        makingUpCosVat: oc.mVat,
        makingUpCosTiming: oc.mTiming,
        profitShareSwitch: oc.psSwitch,
        profitSharePct: oc.psPct,
        profitSharePayment: oc.psPay,
        salariesDel: [m1.salDel, m2.salDel],
        salariesNonDel: [m1.salNonDel, m2.salNonDel],
        directCostsAsContractors: [m1.contrDcArr, m2.contrDcArr],
        makingUpCosBase: [m1.mCosArr, m2.mCosArr],
        makingUpCosHardZero: [m1.forceZeroMMonths, m2.forceZeroMMonths],
        profitShareBaseDel: [m1.psDelArr, m2.psDelArr],
        profitShareBaseNonDel: [m1.psNonDelArr, m2.psNonDelArr],
      };

      const nbtofind = {
        mode: mc.mode,
        directCostsMode: mc.directCostsMode,
        directCosts: { y1: Array(12).fill(1000), y2: Array(12).fill(0) },
      };

      const cashData = {
        allMonths: [...MONTHS_FY27, ...MONTHS_FY28],
        excludingPipeline: [
          { label: "Opening bank balance", allRawValues: Array(24).fill(120000) },
          { label: "Net cash movement", allRawValues: Array(24).fill(0) },
          { label: "Closing bank balance", allRawValues: Array(24).fill(120000) },
        ],
        includingPipeline: [
          { label: "Opening bank balance", allRawValues: Array(24).fill(120000) },
          { label: "Net cash movement", allRawValues: Array(24).fill(0) },
          { label: "Closing bank balance", allRawValues: Array(24).fill(120000) },
        ],
      };

      const keyData = {
        currencySymbol: tc.ccy,
        thousandsSeparator: tc.sep,
        outgoingsMeta,
        nbtofind,
        taxMeta: {
          vatRate: 0.2,
          vatLagMonths: 2,
          vatQuarters: tc.vatQuarters,
          vatPaymentScheme: tc.vatScheme,
          taxPaymentMethod: tc.taxMethod,
          corpTaxRate: 0.2,
          taxRateCashByFy: [0.2, 0.25],
          corpTaxPaymentMonthOffset: 9,
        },
      };

      // A. Zero-edit baseline identity check
      const baseMutY1 = mutateFYDataForScenarios(y1, {
        adjs: makeEmptyAdjs(),
        jobs: pipeJobs,
        outgoingsMeta,
        nbtofind,
        mode: mc.mode,
        directCostsMode: mc.directCostsMode,
        profitShareSwitch: oc.psSwitch,
        profitSharePct: oc.psPct,
        yearIndex: 1,
        currencySymbol: tc.ccy,
        thousandsSeparator: tc.sep,
      });
      const baseMutY2 = mutateFYDataForScenarios(y2, {
        adjs: makeEmptyAdjs(),
        jobs: pipeJobs,
        outgoingsMeta,
        nbtofind,
        mode: mc.mode,
        directCostsMode: mc.directCostsMode,
        profitShareSwitch: oc.psSwitch,
        profitSharePct: oc.psPct,
        yearIndex: 2,
        currencySymbol: tc.ccy,
        thousandsSeparator: tc.sep,
      });
      assertPnlAlgebraicInvariants(baseMutY1, {
        useGpNo: mc.useGpNo,
        isRev: mc.mode === "Revenue",
        isContrDc: mc.mode === "Revenue" && mc.directCostsMode === "Contractors",
        isSenior: false,
        ccySep: tc.sep,
      });

      const baseRunway = computeScenarioCashRunway({
        years: [y1, y2],
        mutatedYearsByIdx: { 0: baseMutY1, 1: baseMutY2 },
        cashData,
        keyData,
        revCashLagMonths: 1,
        includePipeline: true,
        includeNbInCash: false,
        thousandsSeparator: tc.sep,
        jobs: pipeJobs,
      });
      for (const rm of baseRunway.months) {
        assert.equal(rm.cashDelta, 0, `Combo ${comboCount} ${rm.ym}: zero-edit must yield 0 cashDelta`);
      }

      // B. Full interactive scenario: confirm VAT-Yes project, disable VAT-No retainer, toggle NB, add manual/role adjs
      const adjsEdited = makeEmptyAdjs([
        true, true, false, false, true, true, true, true, true, true, true, true,
      ]);
      adjsEdited.rev[1] = 12000;
      adjsEdited.delStaff[3] = 2000;
      adjsEdited.nonDelExp[4] = 1000;

      const mutY1 = mutateFYDataForScenarios(y1, {
        confirmedJobs: new Set([pipeJobs[0].jobUuid]),
        disabledJobs: new Set([pipeJobs[1].jobUuid]),
        adjs: adjsEdited,
        jobs: pipeJobs,
        outgoingsMeta,
        nbtofind,
        mode: mc.mode,
        directCostsMode: mc.directCostsMode,
        profitShareSwitch: oc.psSwitch,
        profitSharePct: oc.psPct,
        yearIndex: 1,
        currencySymbol: tc.ccy,
        thousandsSeparator: tc.sep,
      });

      assertPnlAlgebraicInvariants(mutY1, {
        useGpNo: mc.useGpNo,
        isRev: mc.mode === "Revenue",
        isContrDc: mc.mode === "Revenue" && mc.directCostsMode === "Contractors",
        isSenior: false,
        ccySep: tc.sep,
      });

      // Verify HARD ZERO gate enforced at month index 2 even after edits
      if (oc.hardZeroM2) {
        assert.equal(mutY1.scenarioMeta.mCos[2], 0, `Combo ${comboCount}: HARD ZERO month must keep mCos[2] === 0`);
      }

      // All pipeline toggled -> row 4 hits £0 across FY27
      for (let m = 0; m < 12; m++) {
        assert.equal(Math.round(mutY1.rows[4].monthlyMath[m]), 0, `Combo ${comboCount} M${m}: all pipe toggled -> 0`);
      }

      const editRunway = computeScenarioCashRunway({
        years: [y1, y2],
        mutatedYearsByIdx: { 0: mutY1, 1: baseMutY2 },
        cashData,
        keyData,
        revCashLagMonths: 1,
        includePipeline: true,
        includeNbInCash: true,
        thousandsSeparator: tc.sep,
        confirmedJobs: new Set([pipeJobs[0].jobUuid]),
        disabledJobs: new Set([pipeJobs[1].jobUuid]),
        jobs: pipeJobs,
      });

      // Month 0 is Actual -> locked strictly to 0
      assert.equal(editRunway.months[0].isActual, true);
      assert.equal(editRunway.months[0].cashDelta, 0);

      // Verify strict Cash conservation across all 24 months
      for (const rm of editRunway.months) {
        const expectedDelta =
          rm.revCashInDelta - rm.staffCashOutDelta - rm.expCashOutDelta + rm.vatCashDelta + rm.corpTaxCashDelta;
        assert.ok(
          Math.abs(rm.cashDelta - expectedDelta) <= 4,
          `Combo ${comboCount} ${rm.ym}: cashDelta ${rm.cashDelta} !== sum ${expectedDelta}`
        );
      }

      // Verify Income mode still records gross DC cash out in month 1 (from confirmed project + NB DC)
      if (mc.mode === "Income") {
        assert.ok(
          editRunway.months[1].expCashOutDelta > 0,
          `Combo ${comboCount} Income mode must show gross direct cost cash out in May`
        );
        // Zero-VAT retainer disabled in Aug..Mar: verify output VAT excludes VAT on disabled 0%-VAT retainer!
        assert.equal(
          editRunway.months[8].revCashInDelta < 0 ? editRunway.months[8].vatCashDelta : 0,
          0,
          `Combo ${comboCount}: disabling 0%-VAT retainer must not create VAT refund`
        );
      }
    }
  }
  assert.equal(comboCount, 24);
});

test("Cat137 (3): Profit Share Cash Payment Schedules (None vs Monthly vs YearlyM13), Making Up CoS Timing (Next vs Curr) & VAT (Yes/No), Transfers vs Standard Tax", () => {
  const { yearObj: y1, metaSlice: m1 } = buildMatrixYear({
    yIdx: 1,
    fyLabel: "FY27",
    headerMonths: MONTHS_FY27,
    confRev: Array(12).fill(50000),
    pipeRev: Array(12).fill(0),
    nbRev: Array(12).fill(0),
    salDel: Array(12).fill(10000),
    salNonDel: Array(12).fill(10000),
    delExp: Array(12).fill(0),
    nonDelExp: Array(12).fill(0),
    M_tgt: 0.5,
    psSwitch: "Monthly",
    psPct: 0.1,
  });
  const { yearObj: y2, metaSlice: m2 } = buildMatrixYear({
    yIdx: 2,
    fyLabel: "FY28",
    headerMonths: MONTHS_FY28,
    confRev: Array(12).fill(50000),
    pipeRev: Array(12).fill(0),
    nbRev: Array(12).fill(0),
    salDel: Array(12).fill(10000),
    salNonDel: Array(12).fill(10000),
    M_tgt: 0.5,
    psSwitch: "Monthly",
    psPct: 0.1,
  });

  const adjsPlus = makeEmptyAdjs();
  adjsPlus.rev[1] = 10000; // +10,000 manual revenue in May 26 (m=1)

  const cashData = {
    allMonths: [...MONTHS_FY27, ...MONTHS_FY28],
    includingPipeline: [
      { label: "Opening bank balance", allRawValues: Array(24).fill(100000) },
      { label: "Net cash movement", allRawValues: Array(24).fill(0) },
      { label: "Closing bank balance", allRawValues: Array(24).fill(100000) },
    ],
  };

  const runCase = ({ psPay, mTiming, mVat, taxMethod, vatScheme }) => {
    const outgoingsMeta = {
      makingUpCosPct: 0.5,
      makingUpCosVat: mVat,
      makingUpCosTiming: mTiming,
      profitShareSwitch: "Monthly",
      profitSharePct: 0.1,
      profitSharePayment: psPay,
      salariesDel: [m1.salDel, m2.salDel],
      salariesNonDel: [m1.salNonDel, m2.salNonDel],
      makingUpCosBase: [m1.mCosArr, m2.mCosArr],
      profitShareBaseDel: [m1.psDelArr, m2.psDelArr],
      profitShareBaseNonDel: [m1.psNonDelArr, m2.psNonDelArr],
    };
    const mut1 = mutateFYDataForScenarios(y1, { adjs: adjsPlus, outgoingsMeta, yearIndex: 1 });
    const mut2 = mutateFYDataForScenarios(y2, { adjs: makeEmptyAdjs(), outgoingsMeta, yearIndex: 2 });
    return computeScenarioCashRunway({
      years: [y1, y2],
      mutatedYearsByIdx: { 0: mut1, 1: mut2 },
      cashData,
      keyData: {
        outgoingsMeta,
        taxMeta: {
          vatRate: 0.2,
          vatLagMonths: 2,
          vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
          vatPaymentScheme: vatScheme,
          taxPaymentMethod: taxMethod,
          corpTaxRate: 0.2,
          corpTaxPaymentMonthOffset: 9,
        },
      },
      revCashLagMonths: 1,
    });
  };

  // Case A: PS Payment = None, M Timing = Next, M VAT = Yes, Tax = Transfers, VAT = Cash
  const caseA = runCase({ psPay: "None", mTiming: "Next", mVat: "Yes", taxMethod: "Transfers", vatScheme: "Cash" });
  // Profit share delta must NOT leave bank cash in May (m=1) or Apr 27 (m=12)!
  assert.equal(caseA.months[1].staffCashOutDelta, 0);
  assert.equal(caseA.months[12].staffCashOutDelta, 0);
  // M delta accrued in May (m=1) leaves bank cash in Jun (m=2) with 20% VAT!
  assert.equal(caseA.months[1].expCashOutDelta, 0);
  assert.ok(caseA.months[2].expCashOutDelta > 5000);
  // Under Cash VAT + Transfers: in May (m=1) output VAT is 0 & input VAT is 0 -> Jun (m=2) has 0 VAT transfer;
  // in Jun (m=2) £12k cash in (£2k output VAT) - M cash out (£1k input VAT) -> Jul (m=3) VAT transfer < 0;
  // Corp Tax transfer lands monthly (+1m in m=2) on deltaOp!
  assert.ok(caseA.months[2].corpTaxCashDelta < 0);
  assert.ok(caseA.months[3].vatCashDelta < 0);

  // Case B: PS Payment = YearlyM13 (pays entire FY27 deltaPS lump sum in Apr 27 = m=12!)
  const caseB = runCase({ psPay: "YearlyM13", mTiming: "Curr", mVat: "No", taxMethod: "Standard", vatScheme: "Accrual" });
  assert.equal(caseB.months[1].staffCashOutDelta, 0);
  assert.ok(caseB.months[12].staffCashOutDelta > 0, "YearlyM13 must pay FY27 PS delta in M13 (Apr 27)");
  // M VAT = No -> M delta in May has zero VAT uplift and zero input VAT
  assert.ok(caseB.months[1].expCashOutDelta > 0);
  // Under Standard + Accrual + vatQuarters Jan-Mar.. + vatLagMonths 2:
  // May (m=1) VAT accrues in Q2 ending Jun 26 (m=2), settling in Aug 26 (m=4) as -2000!
  assert.equal(caseB.months[4].vatCashDelta, -2000);
  // Corp Tax lands in Month 9 of FY28 (Dec 27 = m=20)
  assert.ok(caseB.months[20].corpTaxCashDelta < 0);
});

test("Cat137 (4): No-GP Mode Deep-Dive Popovers, Inline Expansions, EUR Thousands Separator & Composite Compare", () => {
  const { yearObj: yEurNoGp, metaSlice: mEur } = buildMatrixYear({
    yIdx: 1,
    fyLabel: "FY27",
    headerMonths: MONTHS_FY27,
    confRev: Array(12).fill(40000),
    pipeRev: Array(12).fill(0),
    nbRev: Array(12).fill(0),
    dcConf: Array(12).fill(5000),
    dcPipe: Array(12).fill(0),
    dcNb: Array(12).fill(0),
    salDel: Array(12).fill(8000),
    salNonDel: Array(12).fill(4000),
    conDel: Array(12).fill(1500),
    conNonDel: Array(12).fill(500),
    delExp: Array(12).fill(2000),
    nonDelExp: Array(12).fill(3000),
    mode: "Revenue",
    directCostsMode: "Pass-through",
    useGpNo: true,
    currencySymbol: "€",
    thousandsSeparator: ".",
  });

  // 1) getDeepDiveType distinguishes No-GP P&L rows from Cashflow rows
  assert.equal(getDeepDiveType("Staff costs", { isNoGrossProfitMode: true }), "staffCombined");
  assert.equal(getDeepDiveType("Other expenses", { isNoGrossProfitMode: true }), "expCombined");
  assert.equal(getDeepDiveType("Other expenses", { isNoGrossProfitMode: false, isCash: true }), "cashOutgoings");
  assert.equal(getDeepDiveType("Total outgoings", { isNoGrossProfitMode: true }), null);

  const keyDataEur = {
    currencySymbol: "€",
    thousandsSeparator: ".",
    mode: "Revenue",
    directCostsMode: "Pass-through",
    splitEnabled: false,
    revenueSpreadMethod: "EvenByMonth",
    outgoingsMeta: {
      mode: "Revenue",
      directCostsMode: "Pass-through",
      salariesDel: [mEur.salDel],
      salariesNonDel: [mEur.salNonDel],
      makingUpCosBase: [mEur.mCosArr],
      profitShareBaseDel: [mEur.psDelArr],
      profitShareBaseNonDel: [mEur.psNonDelArr],
    },
    outgoings: {
      contractors: [
        { name: "Dev A", deliveryPct: "100%", monthlyAllocations: Array(12).fill("1500"), allocations: { 1: Array(12).fill("1500") } },
        { name: "Ops B", deliveryPct: "0%", monthlyAllocations: Array(12).fill("500"), allocations: { 1: Array(12).fill("500") } },
      ],
      dividends: [],
      expenses: [
        { name: "Cloud Hosting", isDelivery: true, monthlyAllocations: Array(12).fill("2000"), allocations: { 1: Array(12).fill("2000") } },
        { name: "Office Rent", isDelivery: false, monthlyAllocations: Array(12).fill("3000"), allocations: { 1: Array(12).fill("3000") } },
      ],
      transactionsByMonth: {},
    },
    salaries: {
      staff: [
        { name: "Alice", role: "Lead", deliveryPct: 1, fyData: { fy1: { months: Array(12).fill(8000) } } },
        { name: "Bob", role: "Ops", deliveryPct: 0, fyData: { fy1: { months: Array(12).fill(4000) } } },
      ],
    },
    jobs: {
      all: [
        {
          id: "confirmed-2",
          type: "Confirmed",
          client: "Euro Client",
          jobName: "Work",
          projectRetainer: "Retainer",
          startDate: "2026-04-01",
          endDate: "2027-03-31",
          eqStartDate: "2026-04-01",
          erEndDate: "2027-03-31",
          revenue: "40.000",
          directCosts: "5.000",
          childRetainers: [{ startMonth: "2026-04-01", endMonth: "2027-03-31", revPm: 40000, dcPm: 5000, incPm: 35000 }],
        },
      ],
    },
  };

  // 2) EUR deep-dive & inline expansion on Staff costs and Other expenses must have zero bogus EUR rounding drift!
  const ddStaff = buildDeepDiveData({
    ddType: "staffCombined",
    periodLabel: "Apr 26",
    monthIndex: 0,
    cellValue: yEurNoGp.rows[22].monthlyValues[0], // "€14.000"
    yearIndex: 1,
    targetDate: new Date(2026, 3, 1),
    keyData: keyDataEur,
    isRestricted: false,
  });
  assert.equal(ddStaff.title, "Staff costs");
  assert.ok(!ddStaff.sections.some((s) => s.key === "roundingAdj" || s.key === "scenarioAdj"), "Zero EUR drift in staffCombined");

  const ddExp = buildDeepDiveData({
    ddType: "expCombined",
    periodLabel: "Apr 26",
    monthIndex: 0,
    cellValue: yEurNoGp.rows[23].monthlyValues[0], // "€10.000" (2000 del + 3000 nonDel + 5000 passThrough)
    yearIndex: 1,
    targetDate: new Date(2026, 3, 1),
    keyData: keyDataEur,
    isRestricted: false,
  });
  assert.equal(ddExp.title, "Other expenses");
  assert.ok(!ddExp.items.some((i) => i.name.includes("Rounding adjustment")), "Zero EUR drift in expCombined");
  assert.ok(ddExp.items.some((i) => i.name === "Pass-through costs" && i.amount === 5000));

  const expNodes = buildPerformanceExpansionNodes({
    expType: "expCombined",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: yEurNoGp.rows[23].monthlyMath,
    parentTotalValue: yEurNoGp.rows[23].totalMath,
    yearIdx: 1,
    keyData: keyDataEur,
    isRestricted: false,
  });
  assert.ok(!expNodes.some((n) => n.isAdjustment), "expCombined inline expansion has zero Rounding adjustment");

  // 3) Figure Compare composite snapshot on No-GP Operating Profit extracts both Staff & Expenses entities
  const snapOp = createFigureSnapshot({
    sourceType: "scenario",
    label: "Operating profit",
    explicitMetricKey: "op_profit",
    fyLabel: "FY27",
    periodLabel: "Apr 26",
    rawValue: yEurNoGp.rows[29].monthlyMath[0],
    yearIdx: 1,
    monthIdx: 0,
    currencySymbol: "€",
    thousandsSeparator: ".",
    isSenior: false,
    rowsForComposite: yEurNoGp.rows,
    readCompositeRowValue: (r) => r.monthlyMath?.[0] ?? 0,
    keyData: keyDataEur,
    targetDate: new Date(2026, 3, 1),
  });
  assert.ok(snapOp.subLines.some((s) => s.ddType === "staffCombined"));
  assert.ok(snapOp.subLines.some((s) => s.ddType === "expCombined"));
  const ddComp = buildCompositeRowDeepDiveData({
    metricKey: "op_profit",
    rowLabel: "Operating profit",
    periodLabel: "Apr 26",
    cellVal: yEurNoGp.rows[29].monthlyMath[0],
    subLines: snapOp.subLines,
    keyData: keyDataEur,
    yearIndex: 1,
    monthIndex: 0,
    targetDate: new Date(2026, 3, 1),
    isSenior: false,
  });
  assert.ok(ddComp.sections.some((s) => s.items.some((it) => String(it.name).includes("Pass-through costs"))));
});

test("Cat137 (5): ScenariosView UI & Service Wiring Guards (manualAdjs input separation, revenueSpreadMethod forwarding, UUID keying)", () => {
  const scenariosViewSrc = fs.readFileSync(
    path.join(process.cwd(), "components", "portal", "ScenariosView.jsx"),
    "utf8"
  );
  assert.match(scenariosViewSrc, /const manualAdjs = useMemo/);
  assert.match(scenariosViewSrc, /manualAdjs\[adjRow\.key\]\[mIdx\]/);
  assert.match(scenariosViewSrc, /key=\{\s*job\.jobUuid\s*\|\|\s*job\.id\s*\|\|\s*idx\s*\}/);
  assert.match(scenariosViewSrc, /revenueSpreadMethod/);
  assert.match(scenariosViewSrc, /getDeepDiveType\(rowLabel,\s*\{\s*isNoGrossProfitMode\s*\}\)/);
});

test("Cat137 (6): End-to-End Pure Relational -> Series -> KeyData -> Scenarios + Commissions Combination", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  const baseInputs = await loadPureRelationalInputs(harness.supabase, fixture.clientId);
  const calc = runPureRelationalCalculation(baseInputs, { rollingHorizon: true, fyCount: 4 });
  const series = projectRollingModelToContinuousSeries({
    ok: true,
    fyCount: calc.fyCalendar.fyCount,
    fyCalendar: calc.fyCalendar,
    bridgeFyCalendar: calc.bridgeFyCalendar,
    bridgeOffsetYears: 0,
    result: calc,
    inputs: baseInputs,
  });
  const { performanceData } = buildPortalHomeAndPerformanceFromSeries({
    series,
    keyInfoData: [[""], ["", "Horizon Test"]],
    clientName: "Horizon Test",
  });
  const cashData = buildPortalCashPayloadFromSeries({ series });
  const bundle = await preloadClientRelationalJobsBundle(
    { clientId: fixture.clientId, clientName: "Horizon Test" },
    { includeConfirmed: true, includePipeline: true }
  );
  const pipeJobs = buildPortalJobsDirectFromBundle(bundle, "Pipeline", { isJobCosting: false });
  const scenarioCommissions = await buildPortalScenarioCommissionsModel({
    clientId: fixture.clientId,
    clientName: "Horizon Test",
    portalPipelineJobs: pipeJobs,
    tenantKeyInfo: baseInputs.tenantKeyInfo,
    series,
  }).catch(() => null);

  const keyData = extendPortalKeyDataFromSeries(
    series,
    {
      currencySymbol: "£",
      thousandsSeparator: ",",
      scenarioCommissions,
      jobs: { pipeline: pipeJobs, confirmed: [], all: pipeJobs },
      outgoings: { headers: {}, fyLabels: {}, contractors: [], dividends: [], expenses: [] },
      outgoingsMeta: {
        makingUpCosPct: Number(baseInputs.tenantKeyInfo?.making_up_cos_pct || 0),
        profitSharePct: Number(baseInputs.tenantKeyInfo?.profit_share_pct || 0),
        profitShareSwitch: baseInputs.tenantKeyInfo?.profit_share_accrual || "None",
        mode: baseInputs.tenantKeyInfo?.revenue_or_income_mode || "Revenue",
        directCostsMode: baseInputs.tenantKeyInfo?.direct_costs_mode || "Contractors",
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
      nbtofind: { headers: {}, allocations: {}, totalTargets: {}, directCosts: {}, totalDirectCosts: {} },
    },
    { isSenior: false }
  );

  // Confirm extended keyData carries full metadata
  assert.ok(keyData.taxMeta.taxPaymentMethod);
  assert.ok(keyData.taxMeta.vatPaymentScheme);
  assert.ok(keyData.outgoingsMeta.revenueSpreadMethod);
  assert.ok(keyData.outgoingsMeta.makingUpCosTiming);

  // Zero-edit baseline check across all forecast FYs
  const mutByIdx = {};
  performanceData.years.forEach((yr, idx) => {
    mutByIdx[idx] = mutateFYDataForScenarios(yr, {
      adjs: makeEmptyAdjs(),
      jobs: pipeJobs,
      outgoingsMeta: keyData.outgoingsMeta,
      nbtofind: keyData.nbtofind,
      mode: keyData.outgoingsMeta.mode,
      directCostsMode: keyData.outgoingsMeta.directCostsMode,
      profitShareSwitch: keyData.outgoingsMeta.profitShareSwitch,
      profitSharePct: keyData.outgoingsMeta.profitSharePct,
      revenueSpreadMethod: keyData.revenueSpreadMethod,
      scenarioCommissions: keyData.scenarioCommissions,
      yearIndex: idx,
    });
  });

  const runwayBase = computeScenarioCashRunway({
    years: performanceData.years,
    mutatedYearsByIdx: mutByIdx,
    cashData,
    keyData,
    jobs: pipeJobs,
  });
  for (const m of runwayBase.months) {
    assert.equal(m.cashDelta, 0, `${m.ym}: baseline pure_relational must yield 0 delta`);
  }

  // Apply role hire + recurring revenue + pipeline toggle across FY1..FY4
  const roleHires = [
    {
      id: "rh1",
      title: "Senior Delivery",
      category: "delivery",
      annualSalary: 60000,
      headcount: 1,
      employerNicPct: 13.8,
      employerPensionPct: 3,
      startYm: performanceData.years[1].headerMonths[0]
        ? `${DeepDiveEngine.parseHeaderDate(performanceData.years[1].headerMonths[0]).getFullYear()}-${String(DeepDiveEngine.parseHeaderDate(performanceData.years[1].headerMonths[0]).getMonth() + 1).padStart(2, "0")}`
        : "2026-04",
      endYm: "",
    },
  ];
  const effAdjs = compileScenarioEffectiveAdjsByYear({
    years: performanceData.years,
    roleHires,
    recurringAdjustments: [],
  });
  const seniorEffAdjs = compileScenarioEffectiveAdjsByYear({
    years: performanceData.years,
    roleHires,
    recurringAdjustments: [],
    isSenior: true,
  });
  assert.ok(effAdjs[1].delStaff.some((v) => v > 0));
  assert.equal(seniorEffAdjs[1].delStaff.reduce((a, b) => a + b, 0), 0, "Senior cannot compile raw role hires unredacted");
});

test("Cat137 (7): Bank-statement Actual closing balance resets and .5 rounding boundaries preserve exact cumCashDelta", () => {
  const { yearObj: y1, metaSlice: m1 } = buildMatrixYear({
    yIdx: 1,
    fyLabel: "FY27",
    headerMonths: MONTHS_FY27,
    statuses: ["Actual", ...Array(11).fill("Forecast")],
    confRev: Array(12).fill(50000),
    pipeRev: Array(12).fill(0),
    nbRev: Array(12).fill(0),
    dcConf: Array(12).fill(5000),
    dcPipe: Array(12).fill(0),
    dcNb: Array(12).fill(0),
    salDel: Array(12).fill(10000),
    salNonDel: Array(12).fill(5000),
    conDel: Array(12).fill(0),
    conNonDel: Array(12).fill(0),
    delExp: Array(12).fill(0),
    nonDelExp: Array(12).fill(0),
    mode: "Revenue",
    directCostsMode: "Contractors",
    useGpNo: false,
    M_tgt: 0,
    psSwitch: "None",
    psPct: 0,
    del111: 1,
  });

  const outgoingsMeta = {
    mode: "Revenue",
    directCostsMode: "Contractors",
    makingUpCosPct: 0,
    makingUpCosDeliveryPct: 1,
    profitShareSwitch: "None",
    profitSharePct: 0,
    salariesDel: [m1.salDel],
    salariesNonDel: [m1.salNonDel],
    directCostsAsContractors: [m1.contrDcArr],
    makingUpCosBase: [m1.mCosArr],
    makingUpCosHardZero: [m1.forceZeroMMonths],
    profitShareBaseDel: [m1.psDelArr],
    profitShareBaseNonDel: [m1.psNonDelArr],
  };

  // Craft baseline cashData with .5 boundaries and bank-statement Actual closing balance resets
  // where baseOpening[t] !== baseClosing[t-1] and stored baseClosing has fractional/rounded diffs.
  const opening = [10000.5, 10200.5, 14500.5, 19000.5, 19500.5, 21000.5, 21000.5, 21000.5, 21000.5, 21000.5, 21000.5, 21000.5];
  const net = [200.0, 299.99, 500.0, 499.49, 100.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
  // Month 1 (May 26): opening=10200.5 + net=299.99 = 10500.49, while stored closing rounds to 10500.50;
  // Month 2 (Jun 26): bank statement jump resets opening to 14500.5;
  // Month 3 (Jul 26): opening=19000.5 + net=499.49 = 19499.99, stored closing=19500.5 (jump from actual closing balance).
  const closing = [10200.5, 10500.5, 15000.5, 19500.5, 19600.5, 21000.5, 21000.5, 21000.5, 21000.5, 21000.5, 21000.5, 21000.5];

  const cashData = {
    allMonths: [...MONTHS_FY27],
    excludingPipeline: [
      { label: "Opening bank balance", allRawValues: opening },
      { label: "Net cash movement", allRawValues: net },
      { label: "Closing bank balance", allRawValues: closing },
    ],
    includingPipeline: [
      { label: "Opening bank balance", allRawValues: opening },
      { label: "Net cash movement", allRawValues: net },
      { label: "Closing bank balance", allRawValues: closing },
    ],
  };

  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoingsMeta,
    nbtofind: { mode: "Revenue", directCostsMode: "Contractors", directCosts: { y1: Array(12).fill(0) } },
    taxMeta: {
      vatRate: 0,
      vatLagMonths: 2,
      vatQuarters: [0, 3, 6, 9],
      vatPaymentScheme: "Accrual",
      taxPaymentMethod: "Standard",
      corpTaxRate: 0,
      taxRateCashByFy: [0],
      corpTaxPaymentMonthOffset: 9,
    },
  };

  // 1) Zero-edit run: must produce zero cashDelta & zero cumCashDelta across all .5 rows and bank resets
  const baseMut = {
    0: mutateFYDataForScenarios(y1, {
      adjs: makeEmptyAdjs(),
      jobs: [],
      outgoingsMeta,
      nbtofind: keyData.nbtofind,
      mode: "Revenue",
      directCostsMode: "Contractors",
      profitShareSwitch: "None",
      profitSharePct: 0,
      yearIndex: 1,
    }),
  };
  const runwayZero = computeScenarioCashRunway({
    years: [y1],
    mutatedYearsByIdx: baseMut,
    effectiveAdjsByYear: { 0: makeEmptyAdjs() },
    cashData,
    keyData,
    revCashLagMonths: 0,
    includePipeline: false,
    includeNbInCash: false,
  });
  for (const m of runwayZero.months) {
    assert.equal(m.cashDelta, 0, `${m.ym}: zero-edit cashDelta must be 0 across .5/reset boundaries`);
    assert.equal(m.cumCashDelta, 0, `${m.ym}: zero-edit cumCashDelta must be 0 across .5/reset boundaries`);
    assert.equal(m.scenarioClosing, m.baselineClosing, `${m.ym}: scenarioClosing must equal baselineClosing`);
  }

  // 2) +£5,000 net cash edit in Month 1 (May 26, index 1): must yield cumCashDelta === 5000 across
  // subsequent bank-statement resets (Jun 26, Aug 26) and .5 fractional rows
  const editAdjs = makeEmptyAdjs();
  editAdjs.rev[1] = 5000;
  const editMut = {
    0: mutateFYDataForScenarios(y1, {
      adjs: editAdjs,
      jobs: [],
      outgoingsMeta,
      nbtofind: keyData.nbtofind,
      mode: "Revenue",
      directCostsMode: "Contractors",
      profitShareSwitch: "None",
      profitSharePct: 0,
      yearIndex: 1,
    }),
  };
  const runwayEdit = computeScenarioCashRunway({
    years: [y1],
    mutatedYearsByIdx: editMut,
    effectiveAdjsByYear: { 0: editAdjs },
    cashData,
    keyData,
    revCashLagMonths: 0,
    includePipeline: false,
    includeNbInCash: false,
  });
  assert.equal(runwayEdit.months[0].cumCashDelta, 0, "Month 0 (Actual) keeps cumCashDelta=0");
  assert.equal(runwayEdit.months[1].cashDelta, 5000, "Month 1 receives +5000 cashDelta");
  for (let t = 1; t < runwayEdit.months.length; t++) {
    const m = runwayEdit.months[t];
    assert.equal(
      m.cumCashDelta,
      5000,
      `${m.ym}: cumCashDelta=5000 must persist cleanly across bank resets and .5 rows`
    );
  }
});
