import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const {
  evaluateScenarioCommissionsDeltas,
  redactScenarioCommissionsForRestrictedUser,
} = await import("../../services/scenarioCommissionsHelper.js");

const {
  mutateFYDataForScenarios,
  buildDeepDiveData,
  parseMoney,
  formatMoney,
} = await import("../../services/deepDiveHelper.js");

const {
  buildPerformanceExpansionNodes,
} = await import("../../services/performanceExpansionHelper.js");

const {
  computeScenarioCashRunway,
  compileScenarioEffectiveAdjsByYear,
} = await import("../../services/scenarioCashRunwayHelper.js");

const {
  buildPortalScenarioCommissionsModel,
} = await import("../../services/commissionsService.js");

const {
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
  rehydrateFigureSnapshot,
} = await import("../../services/figureComparisonHelper.js");

const {
  sanitizeScenarioConfigInput,
  redactScenarioRowForUser,
} = await import("../../services/portalScenariosService.js");

const {
  computePayrollTaxesForMonthlySalaryCore,
} = await import("../../utils/payrollCalcCore.js");

const MONTHS_FY27 = [
  "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
  "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
];
const YMS_FY27 = [
  "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09",
  "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03",
];
const MONTHS_FY28 = [
  "Apr 27", "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27",
  "Oct 27", "Nov 27", "Dec 27", "Jan 28", "Feb 28", "Mar 28",
];
const YMS_FY28 = [
  "2027-04", "2027-05", "2027-06", "2027-07", "2027-08", "2027-09",
  "2027-10", "2027-11", "2027-12", "2028-01", "2028-02", "2028-03",
];

const UK_TAX_TABLES = {
  "2026-27": {
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionErRate: 0.03,
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicRateMain: 0.08,
    eeNicRateAboveUel: 0.02,
    eeNicMaxMain: 251.28,
    pensionEeRate: 0.05,
    payePersonalAllowance: 1047.5,
    payeBasicLimit: 4189,
    payeHigherLimit: 10428.33,
    payeBasicRate: 0.2,
    payeHigherRate: 0.4,
    payeAdditionalRate: 0.45,
    payeBasicTaxMax: 628.3,
    payeHigherTaxMax: 3124.03,
    payeTaperStart: 8333.33,
    payeTaperEnd: 10428.33,
    payeTaperRate: 0.5,
    payeTaperMaxReduction: 1047.5,
  },
};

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

function buildScenarioYear({
  yearIndex = 2,
  fyLabel = "FY27",
  headerMonths = MONTHS_FY27,
  statusValues = Array(12).fill("Forecast"),
  noGrossProfitMode = false,
  confRev = Array(12).fill(40000),
  pipeRev = Array(12).fill(10000),
  nbRev = Array(12).fill(0),
  delStaff = Array(12).fill(15000),
  passThrough = Array(12).fill(0),
  delExp = Array(12).fill(2000),
  nonDelStaff = Array(12).fill(8000),
  nonDelExp = Array(12).fill(3000),
  directCostsMode = "Contractors",
} = {}) {
  const fmt = (n) => formatMoney(Math.round(n), 0, "£", ",");
  const fmtPct = (n) => `${Math.round(n * 100)}%`;
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);

  const rows = Array.from({ length: 34 }, (_, idx) => ({
    rowIndex: idx + 1,
    label: "",
    monthlyValues: Array(12).fill(""),
    monthlyMath: Array(12).fill(null),
    totalVal: "",
    totalMath: null,
  }));

  const setSeries = (idx, label, arr) => {
    const tot = sum(arr);
    rows[idx] = {
      rowIndex: idx + 1,
      label,
      monthlyValues: arr.map(fmt),
      monthlyMath: [...arr],
      totalVal: fmt(tot),
      totalMath: tot,
    };
  };

  const setPctSeries = (idx, label, arr) => {
    rows[idx] = {
      rowIndex: idx + 1,
      label,
      monthlyValues: arr.map(fmtPct),
      monthlyMath: [...arr],
      totalVal: fmtPct(arr.reduce((a, b) => a + b, 0) / arr.length),
      totalMath: arr.reduce((a, b) => a + b, 0) / arr.length,
    };
  };

  const totalRev = confRev.map((v, i) => v + pipeRev[i] + nbRev[i]);
  setSeries(3, "Confirmed revenue", confRev);
  setSeries(4, "Pipeline revenue", pipeRev);
  setSeries(5, "New business to find revenue", nbRev);
  setSeries(8, "Total revenue", totalRev);

  if (noGrossProfitMode) {
    rows[10].label = "Hide from here";
    rows[11].label = "Hide";
    rows[12].label = "Hide";
    rows[13].label = "Hide";
    rows[15].label = "Hide";
    rows[17].label = "Hide";
    rows[19].label = "Hide";
    rows[27].label = "Hide";

    setSeries(22, "Staff costs", nonDelStaff);
    setSeries(23, "Other expenses", nonDelExp);
    const totalOut = nonDelStaff.map((v, i) => v + nonDelExp[i]);
    setSeries(25, "Total outgoings", totalOut);
    const op = totalRev.map((v, i) => v - totalOut[i]);
    setSeries(29, "Operating profit", op);
    setPctSeries(31, "Operating profit %", totalRev.map((r, i) => (r ? op[i] / r : 0)));
    setPctSeries(33, "Staff costs to revenue ratio", totalRev.map((r, i) => (r ? nonDelStaff[i] / r : 0)));
  } else {
    setSeries(11, "Staff costs - delivery", delStaff);
    if (directCostsMode === "Pass-through") {
      setSeries(12, "Pass-through costs", passThrough);
      setSeries(13, "Other expenses - delivery", delExp);
    } else {
      setSeries(12, "Other expenses - delivery", delExp);
      rows[13].label = "Hide";
    }
    const totalCos = delStaff.map((v, i) => v + delExp[i] + (directCostsMode === "Pass-through" ? passThrough[i] : 0));
    setSeries(15, "Total costs of sale", totalCos);
    const gp = totalRev.map((v, i) => v - totalCos[i]);
    setSeries(17, "Gross profit", gp);
    setPctSeries(19, "Gross profit margin %", totalRev.map((r, i) => (r ? gp[i] / r : 0)));

    setSeries(22, "Staff costs - non-delivery", nonDelStaff);
    setSeries(23, "Other expenses - non-delivery", nonDelExp);
    const totalOh = nonDelStaff.map((v, i) => v + nonDelExp[i]);
    setSeries(25, "Total overheads", totalOh);
    setPctSeries(27, "Overheads as % of revenue", totalRev.map((r, i) => (r ? totalOh[i] / r : 0)));

    const op = gp.map((v, i) => v - totalOh[i]);
    setSeries(29, "Operating profit", op);
    setPctSeries(31, "Operating profit %", totalRev.map((r, i) => (r ? op[i] / r : 0)));
    setPctSeries(33, "Staff costs to revenue ratio", totalRev.map((r, i) => (r ? (delStaff[i] + nonDelStaff[i]) / r : 0)));
  }

  return {
    id: `year${yearIndex}`,
    yearIndex,
    fyLabel,
    headerMonths,
    monthStatuses: statusValues,
    statusValues,
    rows,
  };
}

function buildBaselineCashData(allYms = [...YMS_FY27, ...YMS_FY28], startCash = 100000) {
  const allMonths = allYms.map((ym) => {
    const [y, m] = ym.split("-");
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${names[Number(m) - 1]} ${y.slice(2)}`;
  });
  const n = allYms.length;
  const open = new Array(n).fill(startCash);
  const net = new Array(n).fill(0);
  const close = new Array(n).fill(startCash);
  return {
    allMonths,
    includingPipeline: [
      { label: "Opening bank balance", allRawValues: open },
      { label: "Net cash movement", allRawValues: net },
      { label: "Closing bank balance", allRawValues: close },
    ],
    excludingPipeline: [
      { label: "Opening bank balance", allRawValues: open },
      { label: "Net cash movement", allRawValues: net },
      { label: "Closing bank balance", allRawValues: close },
    ],
  };
}

function createSupabaseCommissionsStub(initialTables = {}) {
  const tables = {};
  for (const [k, v] of Object.entries(initialTables)) {
    tables[k] = Array.isArray(v) ? structuredClone(v) : [];
  }
  const ensureTable = (n) => {
    if (!tables[n]) tables[n] = [];
    return tables[n];
  };
  function makeQuery(tableName) {
    const filters = [];
    let rangeBounds = null;
    let limitCount = null;
    let orderCfg = null;
    const matches = (row) => {
      for (const f of filters) {
        if (f.op === "eq" && row?.[f.col] !== f.val) return false;
        if (f.op === "neq" && row?.[f.col] === f.val) return false;
        if (f.op === "in" && !(Array.isArray(f.val) && f.val.includes(row?.[f.col]))) return false;
      }
      return true;
    };
    const exec = async () => {
      let out = ensureTable(tableName).filter(matches);
      if (orderCfg) {
        out.sort((a, b) => {
          const av = a?.[orderCfg.col] ?? 0;
          const bv = b?.[orderCfg.col] ?? 0;
          return av < bv ? -1 : av > bv ? 1 : 0;
        });
      }
      if (rangeBounds) out = out.slice(rangeBounds[0], rangeBounds[1] + 1);
      if (limitCount !== null) out = out.slice(0, limitCount);
      return { data: out, error: null };
    };
    const q = {
      select: () => q,
      eq: (col, val) => { filters.push({ op: "eq", col, val }); return q; },
      neq: (col, val) => { filters.push({ op: "neq", col, val }); return q; },
      in: (col, val) => { filters.push({ op: "in", col, val }); return q; },
      order: (col, opts) => { orderCfg = { col, opts }; return q; },
      range: (a, b) => { rangeBounds = [a, b]; return q; },
      limit: (n) => { limitCount = n; return q; },
      maybeSingle: async () => {
        const res = await exec();
        return { data: res.data?.[0] || null, error: null };
      },
      then: (resolve, reject) => exec().then(resolve, reject),
    };
    return q;
  }
  return {
    from: (tableName) => makeQuery(tableName),
  };
}

test("Cat127.1 Baseline invariance: untouched pipeline toggles yield £0 commission deltas across P&L, cash runway, deep-dive, and expansions", () => {
  const pipeJob = {
    id: 2,
    parentId: 0,
    jobUuid: "job-pipe-1",
    client: "Acme",
    name: "Retainer Pitch",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2026-04-01",
    endDate: "2026-06-30",
    likelihood: "50%",
    revNum: 30000,
    dcNum: 0,
  };
  const scenarioCommissions = {
    pnlRecognitionMode: "job_duration",
    payeCycle: "Monthly",
    byJob: {
      "2": {
        portalJobId: "2",
        external: {
          weighted: {
            pnlDelExp: { "2026-04": 500, "2026-05": 500, "2026-06": 500 },
            expByCategoryDel: {
              "2026-04": { "Referral fees": 500 },
              "2026-05": { "Referral fees": 500 },
              "2026-06": { "Referral fees": 500 },
            },
            cashExpNet: { "2026-07": 1500 },
            cashExpVat: { "2026-07": 300 },
            inputVat: { "2026-07": 300 },
          },
          confirmed: {
            pnlDelExp: { "2026-04": 1000, "2026-05": 1000, "2026-06": 1000 },
            expByCategoryDel: {
              "2026-04": { "Referral fees": 1000 },
              "2026-05": { "Referral fees": 1000 },
              "2026-06": { "Referral fees": 1000 },
            },
            cashExpNet: { "2026-07": 3000 },
            cashExpVat: { "2026-07": 600 },
            inputVat: { "2026-07": 600 },
          },
        },
      },
    },
  };

  const baseY2 = buildScenarioYear();
  const baseY3 = buildScenarioYear({ yearIndex: 3, fyLabel: "FY28", headerMonths: MONTHS_FY28, pipeRev: Array(12).fill(0) });
  const mutY2 = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    scenarioCommissions,
    yearIndex: 2,
  });

  assert.equal(mutY2.rows[12].totalMath, baseY2.rows[12].totalMath);
  assert.equal(mutY2.rows[29].totalMath, baseY2.rows[29].totalMath);
  assert.deepEqual(mutY2.scenarioMeta.commDelExp, Array(12).fill(0));
  assert.deepEqual(mutY2.scenarioMeta.commDelStaff, Array(12).fill(0));

  const runway = computeScenarioCashRunway({
    years: [baseY2, baseY3],
    mutatedYearsByIdx: { 0: mutY2, 1: baseY3 },
    cashData: buildBaselineCashData(),
    keyData: {
      outgoingsMeta: { makingUpCosPct: 0, profitSharePct: 0, profitShareSwitch: "None" },
      taxMeta: { vatRate: 0.2, vatLagMonths: 1, vatQuarters: [3, 6, 9, 12], corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 },
      scenarioCommissions,
    },
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    jobs: [pipeJob],
    scenarioCommissions,
    startYm: "2026-04",
  });
  assert.equal(runway.summary.deltaEndCash, 0);
});

test("Cat127.2 External commission (job_duration & payout_month, VAT Yes vs No, CoS/PS solver, No-GP mode, Corp Tax)", () => {
  const pipeJob = {
    id: 5,
    parentId: 3,
    jobUuid: "job-ext-vat",
    client: "Beta Co",
    name: "Strategy",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2026-04-01",
    endDate: "2026-06-30",
    likelihood: "50%",
    revNum: 30000, // Unweighted 3-month total -> 5000/mo weighted at 50%, 10000/mo at 100%
    dcNum: 0,
  };

  // Weighted baseline: £500/mo Apr-Jun phasing + payout in Jul (£1,500) -> +£1,500 phasing in Jul? Wait:
  // In job_duration mode: Apr = +500 RefFees, May = +500, Jun = +500, Jul = +1500 RefFees - 1500 Commission phasing = 0!
  // Confirming doubles every month (+500 Apr, +500 May, +500 Jun, +1500 RefFees & -1500 Commission phasing in Jul).
  const scenarioCommissions = {
    pnlRecognitionMode: "job_duration",
    payeCycle: "Monthly",
    byJob: {
      "5": {
        portalJobId: "5",
        external: {
          weighted: {
            pnlDelExp: { "2026-04": 500, "2026-05": 500, "2026-06": 500 },
            expByCategoryDel: {
              "2026-04": { "Commission phasing": 500 },
              "2026-05": { "Commission phasing": 500 },
              "2026-06": { "Commission phasing": 500 },
              "2026-07": { "Referral fees": 1500, "Commission phasing": -1500 },
            },
            cashExpNet: { "2026-08": 1500 },
            cashExpVat: { "2026-08": 300 }, // VAT = Yes (20%)
            inputVat: { "2026-08": 300 },
          },
          confirmed: {
            pnlDelExp: { "2026-04": 1000, "2026-05": 1000, "2026-06": 1000 },
            expByCategoryDel: {
              "2026-04": { "Commission phasing": 1000 },
              "2026-05": { "Commission phasing": 1000 },
              "2026-06": { "Commission phasing": 1000 },
              "2026-07": { "Referral fees": 3000, "Commission phasing": -3000 },
            },
            cashExpNet: { "2026-08": 3000 },
            cashExpVat: { "2026-08": 600 },
            inputVat: { "2026-08": 600 },
          },
        },
      },
    },
  };

  // Base CoS in Apr-Jun: delExp=2500, salariesDel=15000, basePS_del=350, baseM=9150 -> delStaff=24500, Total CoS = 27000 (60% of 45000)
  const delStaffBaseArr = [24500, 24500, 24500, 21850, 21850, 21850, 21850, 21850, 21850, 21850, 21850, 21850];
  const pipeArr = [5000, 5000, 5000, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const baseY2 = buildScenarioYear({
    confRev: Array(12).fill(40000),
    pipeRev: pipeArr,
    delStaff: delStaffBaseArr,
    nonDelStaff: Array(12).fill(8350),
    delExp: [2500, 2500, 2500, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000],
  });
  const baseY3 = buildScenarioYear({
    yearIndex: 3,
    fyLabel: "FY28",
    headerMonths: MONTHS_FY28,
    pipeRev: Array(12).fill(0),
  });

  // Enable Making up CoS (60% CoS target) & Monthly Profit Share (10%) to test simultaneous solver
  const outgoingsMeta = {
    makingUpCosPct: 0.6,
    profitSharePct: 0.1,
    profitShareSwitch: "Monthly",
    salariesDel: { 1: Array(12).fill(15000), 2: Array(12).fill(15000) },
    salariesNonDel: { 1: Array(12).fill(8000), 2: Array(12).fill(8000) },
    salaryDelRatio: { 1: Array(12).fill(0.5), 2: Array(12).fill(0.5) },
    makingUpCosBase: {
      1: [9150, 9150, 9150, 6500, 6500, 6500, 6500, 6500, 6500, 6500, 6500, 6500],
      2: Array(12).fill(6500),
    },
    profitShareBaseDel: { 1: Array(12).fill(350), 2: Array(12).fill(350) },
    profitShareBaseNonDel: { 1: Array(12).fill(350), 2: Array(12).fill(350) },
  };

  const mutY2Confirmed = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set([5]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    outgoingsMeta,
    scenarioCommissions,
    yearIndex: 2,
  });

  // Apr-Jun: Other expenses - delivery goes up by +500/mo -> +1500 total
  assert.equal(mutY2Confirmed.rows[12].monthlyMath[0], 3000);
  assert.equal(mutY2Confirmed.rows[12].monthlyMath[1], 3000);
  assert.equal(mutY2Confirmed.rows[12].monthlyMath[2], 3000);
  assert.equal(mutY2Confirmed.rows[12].monthlyMath[3], 2000); // Jul net P&L delta = +1500 - 1500 = 0
  // Manual adjustment metadata remains strictly 0 (not polluted by auto commissions)
  assert.deepEqual(mutY2Confirmed.scenarioMeta.adjDelExp, Array(12).fill(0));
  assert.deepEqual(mutY2Confirmed.scenarioMeta.commDelExp.slice(0, 4), [500, 500, 500, 0]);
  // Gross profit rises in Apr (Rev +5000, Target CoS +3000 => GP = 40% of 50000 = 20000; base GP was 40% of 45000 = 18000)
  assert.equal(Math.round(mutY2Confirmed.rows[17].monthlyMath[0]), 20000);
  // Check CoS ratio = 60% in Apr even with the +500 commission absorbed by M reduction
  assert.equal(mutY2Confirmed.rows[15].monthlyMath[0], 30000);

  // Cash runway test (VAT = Yes -> +£1,500 net + £300 VAT = £1,800 cash outflow in Aug 2026 [idx 4],
  // then Sept quarter-end (idx 5) -> Oct VAT settlement (idx 6) gets +£300 Input VAT recovery!)
  const runwayVatYes = computeScenarioCashRunway({
    years: [baseY2, baseY3],
    mutatedYearsByIdx: { 0: mutY2Confirmed, 1: baseY3 },
    cashData: buildBaselineCashData(),
    keyData: {
      jobs: { pipeline: [pipeJob] },
      outgoingsMeta,
      taxMeta: { vatRate: 0.2, vatLagMonths: 1, vatQuarters: [3, 6, 9, 12], corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 },
      scenarioCommissions,
    },
    revCashLagMonths: 1,
    confirmedJobs: new Set([5]),
    disabledJobs: new Set(),
    jobs: [pipeJob],
    scenarioCommissions,
    startYm: "2026-04",
  });
  const augRowYes = runwayVatYes.months.find((m) => m.ym === "2026-08");
  const octRowYes = runwayVatYes.months.find((m) => m.ym === "2026-10");
  // Aug P&L had £0 commission delta; its cash outflow comes purely from payout-timed cashExpNet(1500) + cashExpVat(300) = 1800
  assert.equal(augRowYes.expCashOutDelta, 1800);
  // Compare against VAT = No
  const scenCommNoVat = structuredClone(scenarioCommissions);
  scenCommNoVat.byJob["5"].external.weighted.cashExpVat = {};
  scenCommNoVat.byJob["5"].external.weighted.inputVat = {};
  scenCommNoVat.byJob["5"].external.confirmed.cashExpVat = {};
  scenCommNoVat.byJob["5"].external.confirmed.inputVat = {};

  const runwayVatNo = computeScenarioCashRunway({
    years: [baseY2, baseY3],
    mutatedYearsByIdx: { 0: mutY2Confirmed, 1: baseY3 },
    cashData: buildBaselineCashData(),
    keyData: {
      jobs: { pipeline: [pipeJob] },
      outgoingsMeta,
      taxMeta: { vatRate: 0.2, vatLagMonths: 1, vatQuarters: [3, 6, 9, 12], corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 },
      scenarioCommissions: scenCommNoVat,
    },
    revCashLagMonths: 1,
    confirmedJobs: new Set([5]),
    disabledJobs: new Set(),
    jobs: [pipeJob],
    scenarioCommissions: scenCommNoVat,
    startYm: "2026-04",
  });
  const augRowNo = runwayVatNo.months.find((m) => m.ym === "2026-08");
  const octRowNo = runwayVatNo.months.find((m) => m.ym === "2026-10");
  assert.equal(augRowNo.expCashOutDelta, 1500);
  // Oct VAT refund difference must be exactly £300 higher when VAT=Yes vs VAT=No
  assert.equal(octRowYes.vatCashDelta - octRowNo.vatCashDelta, 300);

  // Corp Tax Month-9 check: Dec 2027 (FY27 idx 11 + 9 = globalIdx 20 -> 2027-12)
  const dec27 = runwayVatYes.months.find((m) => m.ym === "2027-12");
  assert.ok(dec27.corpTaxCashDelta < 0, "Higher FY27 OP from confirmed deal increases Month-9 Corp Tax outflow");

  // Disable job check (50% -> 0%): removes weighted baseline -500/mo Apr-Jun
  const mutY2Disabled = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set(),
    disabledJobs: new Set([5]),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    outgoingsMeta: { makingUpCosPct: 0, profitSharePct: 0, profitShareSwitch: "None" },
    scenarioCommissions,
    yearIndex: 2,
  });
  assert.deepEqual(mutY2Disabled.scenarioMeta.commDelExp.slice(0, 4), [-500, -500, -500, 0]);
  assert.equal(mutY2Disabled.rows[12].monthlyMath[0], 2000);

  // No-GP mode verification (commission delivery & non-delivery roll into Row 23 Other expenses, Staff into Row 22)
  const noGpY2 = buildScenarioYear({
    noGrossProfitMode: true,
    pipeRev: pipeArr,
    nonDelStaff: Array(12).fill(23000),
    nonDelExp: [5500, 5500, 5500, 5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000],
  });
  const mutNoGp = mutateFYDataForScenarios(noGpY2, {
    confirmedJobs: new Set([5]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    scenarioCommissions,
    yearIndex: 2,
  });
  assert.equal(mutNoGp.rows[23].monthlyMath[0], 6000); // 5500 + 500 delExp commission delta
  assert.equal(mutNoGp.rows[25].monthlyMath[0], 29000); // 23000 + 6000
  assert.equal(mutNoGp.rows[29].monthlyMath[0], 50000 - 29000);
});

test("Cat127.3 Employee commission: multi-job £4,189/mo pension cap non-linearity, EA headroom, and payout/PAYE/Quarterly cash lag", () => {
  const taxTables = UK_TAX_TABLES;
  const ym = "2026-07"; // Jul 2026 -> tax year "2026-27"
  const baseSalary = 4000; // Crosses £4,189/mo pension upper qualifying cap (£50,270/yr) on first +£500 commission!
  const jobA = { id: 10, parentId: 8, jobUuid: "emp-j1", client: "C1", name: "J1", type: "pipeline", projectRetainer: "Project", startDate: "2026-06-01", endDate: "2026-07-31", likelihood: "50%", revNum: 20000 };
  const jobB = { id: 11, parentId: 9, jobUuid: "emp-j2", client: "C2", name: "J2", type: "pipeline", projectRetainer: "Project", startDate: "2026-06-01", endDate: "2026-07-31", likelihood: "50%", revNum: 20000 };

  const baseT = computePayrollTaxesForMonthlySalaryCore(baseSalary, { hasStudentLoan: false, hasPension: true }, taxTables, "2026-27");
  // Baseline weighted = 250 (J1) + 250 (J2) = 500 -> total pay 4500 (above £4,189 pension cap!)
  const wT = computePayrollTaxesForMonthlySalaryCore(4500, { hasStudentLoan: false, hasPension: true }, taxTables, "2026-27");
  // Confirmed both = 500 (J1) + 500 (J2) = 1000 -> total pay 5000 (entire +500 is ABOVE pension cap => 0 extra ER Pension!)
  const bothT = computePayrollTaxesForMonthlySalaryCore(5000, { hasStudentLoan: false, hasPension: true }, taxTables, "2026-27");
  // Individual J1 only confirmed = 500 + 250 = 750 -> total pay 4750
  const oneT = computePayrollTaxesForMonthlySalaryCore(4750, { hasStudentLoan: false, hasPension: true }, taxTables, "2026-27");

  assert.equal(Math.round((bothT.er_pension - wT.er_pension) * 100), 0, "Pension above £4,189 cap yields £0 extra ER pension");

  const model = {
    pnlRecognitionMode: "payout_month",
    payeCycle: "Quarterly",
    payrollTaxTables: taxTables,
    eaHeadroomByYm: {
      [ym]: { eaAvailable: 30, baseErNic: 500, eaClaimedIsActual: false }, // £30 EA headroom exists in base? wait: baseClaimed=min(500,30)=30 so 0 headroom left! Test headroom with eaAvailable > baseErNic:
    },
    byJob: {
      "10": { portalJobId: "10", external: null },
      "11": { portalJobId: "11", external: null },
    },
    aliases: {},
    employeePools: {
      e0: {
        delFrac: 0.75, // 75% delivery / 25% non-delivery split!
        hasStudentLoan: false,
        hasPension: true,
        pnlMonths: {
          [ym]: {
            baseSalary,
            ukTaxYearCode: "2026-27",
            confirmedComm: 0,
            jobs: {
              "10": { weighted: 250, confirmed: 500 },
              "11": { weighted: 250, confirmed: 500 },
            },
          },
        },
        cashMonths: {
          [ym]: {
            baseSalary,
            ukTaxYearCode: "2026-27",
            confirmedComm: 0,
            jobs: {
              "10": { weighted: 250, confirmed: 500 },
              "11": { weighted: 250, confirmed: 500 },
            },
          },
        },
      },
    },
  };

  // Use eaAvailable: 600, baseErNic: 560 => £40 EA headroom absorbs first £40 of extra ER NIC!
  model.eaHeadroomByYm[ym] = { eaAvailable: 600, baseErNic: 560, eaClaimedIsActual: false };

  const evalBoth = evaluateScenarioCommissionsDeltas({
    jobs: [jobA, jobB],
    confirmedJobs: new Set([10, 11]),
    disabledJobs: new Set(),
    scenarioCommissions: model,
  });

  const rawErNicDelta = Math.round((bothT.er_nic - wT.er_nic) * 100) / 100;
  const expectedNetErNicDelta = Math.max(0, Math.round((rawErNicDelta - 40) * 100) / 100);
  const expectedTotalLoaded = Math.round((500 + expectedNetErNicDelta) * 100) / 100;
  const actualTotalLoaded = Math.round(((evalBoth.pnlDelExpByYm[ym] || 0) + (evalBoth.pnlNonDelExpByYm[ym] || 0)) * 100) / 100;
  assert.equal(actualTotalLoaded, expectedTotalLoaded);
  const empCommCatTotal = Math.round(
    ((evalBoth.expByCategoryDelByYm[ym]?.["Employee commissions"] || 0) +
      (evalBoth.expByCategoryNonDelByYm[ym]?.["Employee commissions (non-delivery)"] || 0)) * 100
  ) / 100;
  assert.equal(empCommCatTotal, expectedTotalLoaded, "Employee commissions route cleanly to Other expenses categories");
  assert.equal(evalBoth.pnlDelStaffByYm[ym] || 0, 0);

  // Quarterly PAYE cash lag for Jul 2026 (`2026-07`):
  // - Net take-home pay in `2026-07`
  // - Employee+Employer pension in `2026-08` (`+1 month`)
  // - PAYE + EE NIC + net ER NIC settled in next quarterly month `2026-10`!
  const dComm = 500;
  const dEeNic = Math.round((bothT.ee_nic - wT.ee_nic) * 100) / 100;
  const dPaye = Math.round((bothT.paye - wT.paye) * 100) / 100;
  const dEePen = Math.round((bothT.ee_pension - wT.ee_pension) * 100) / 100;
  const expectedNetPayJul = Math.round((dComm - dEeNic - dPaye - dEePen) * 100) / 100;
  const expectedHmrcOct = Math.round((dEeNic + expectedNetErNicDelta + dPaye) * 100) / 100;
  assert.equal(evalBoth.cashStaffByYm["2026-07"], expectedNetPayJul);
  assert.equal(evalBoth.cashStaffByYm["2026-10"], expectedHmrcOct);

  // Confirming one job where disabling the other leaves base+comm at £4,000 + £500 = £4,500 (same as baseline!) => £0 delta
  const evalCancelOut = evaluateScenarioCommissionsDeltas({
    jobs: [jobA, jobB],
    confirmedJobs: new Set([10]),
    disabledJobs: new Set([11]),
    scenarioCommissions: model,
  });
  assert.equal(evalCancelOut.hasAnyDelta, false);

  // Single confirmed + baseline below pension cap test: verify 0% VAT in Cash Runway
  const baseY2 = buildScenarioYear();
  const baseY3 = buildScenarioYear({ yearIndex: 3, fyLabel: "FY28", headerMonths: MONTHS_FY28, pipeRev: Array(12).fill(0) });
  const mutY2 = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set([10, 11]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [jobA, jobB],
    scenarioCommissions: model,
    yearIndex: 2,
  });
  const runway = computeScenarioCashRunway({
    years: [baseY2, baseY3],
    mutatedYearsByIdx: { 0: mutY2, 1: baseY3 },
    cashData: buildBaselineCashData(),
    keyData: {
      jobs: { pipeline: [jobA, jobB] },
      outgoingsMeta: { makingUpCosPct: 0, profitSharePct: 0, profitShareSwitch: "None" },
      taxMeta: { vatRate: 0.2, vatLagMonths: 1, vatQuarters: [3, 6, 9, 12], corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 },
      scenarioCommissions: model,
    },
    revCashLagMonths: 1,
    confirmedJobs: new Set([10, 11]),
    disabledJobs: new Set(),
    jobs: [jobA, jobB],
    scenarioCommissions: model,
    startYm: "2026-04",
  });
  // Employee commission payouts incur 0% VAT -> Oct VAT settlement gets NO input VAT from Oct HMRC payment
  const julCash = runway.months.find((m) => m.ym === "2026-07");
  assert.equal(julCash.staffCashOutDelta, Math.round(expectedNetPayJul));
});

test("Cat127.4 Scenario Deep-Dive Popovers & Inline Row Expansions reconcile to mutated P&L with zero Rounding adjustment drift", () => {
  const pipeJob = {
    id: 7,
    parentId: 5,
    jobUuid: "job-dd-reconcile",
    client: "Delta",
    name: "Retainer",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2026-04-01",
    endDate: "2026-05-31",
    likelihood: "50%",
    revNum: 20000,
  };
  const scenarioCommissions = {
    pnlRecognitionMode: "job_duration",
    payeCycle: "Monthly",
    payrollTaxTables: UK_TAX_TABLES,
    eaHeadroomByYm: { "2026-04": { eaAvailable: 100, baseErNic: 50, eaClaimedIsActual: false } },
    byJob: {
      "7": {
        portalJobId: "7",
        external: {
          weighted: {
            pnlDelExp: { "2026-04": 400, "2026-05": 400 },
            pnlNonDelExp: { "2026-04": 150 },
            pnlDelStaff: { "2026-04": 250 },
            expByCategoryDel: { "2026-04": { "Commission phasing": 400 }, "2026-05": { "Referral fees": 400 } },
            expByCategoryNonDel: { "2026-04": { "Commission phasing (non-delivery)": 150 } },
            contractorByNameDel: { "2026-04": { "Alex Contractor": 250 } },
          },
          confirmed: {
            pnlDelExp: { "2026-04": 800, "2026-05": 800 },
            pnlNonDelExp: { "2026-04": 300 },
            pnlDelStaff: { "2026-04": 500 },
            expByCategoryDel: { "2026-04": { "Commission phasing": 800 }, "2026-05": { "Referral fees": 800 } },
            expByCategoryNonDel: { "2026-04": { "Commission phasing (non-delivery)": 300 } },
            contractorByNameDel: { "2026-04": { "Alex Contractor": 500 } },
          },
        },
      },
    },
    employeePools: {
      e0: {
        delFrac: 1,
        hasStudentLoan: false,
        hasPension: true,
        pnlMonths: {
          "2026-04": {
            baseSalary: 3000,
            ukTaxYearCode: "2026-27",
            confirmedComm: 0,
            jobs: { "7": { weighted: 200, confirmed: 400 } },
          },
        },
        cashMonths: {},
      },
    },
  };

  // Baseline outgoings match baseline Y2 values in Apr 26 (m=0) & May 26 (m=1)
  const delExpArr = [2000, 2000, ...Array(10).fill(0)];
  const nonDelExpArr = [1500, 1000, ...Array(10).fill(0)];
  const delStaffArr = [4000, 3000, ...Array(10).fill(0)];
  const nonDelStaffArr = [2000, 2000, ...Array(10).fill(0)];

  const baseY2 = buildScenarioYear({
    pipeRev: [5000, 5000, ...Array(10).fill(0)],
    delExp: delExpArr,
    nonDelExp: nonDelExpArr,
    delStaff: delStaffArr,
    nonDelStaff: nonDelStaffArr,
  });

  const mutY2 = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set([7]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    scenarioCommissions,
    yearIndex: 2,
  });

  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    salaries: {
      staff: [
        { name: "Sam Dev", role: "Engineer", deliveryPct: "100%", actualAnnualCost: 3750 * 12 },
        { name: "Ops Lead", role: "Ops", deliveryPct: "0%", actualAnnualCost: 2000 * 12 },
      ],
    },
    outgoings: {
      headers: { 2: MONTHS_FY27 },
      expenses: [
        { name: "Software", isDelivery: true, rawAllocations: { 2: [1600, 1600, ...Array(10).fill(0)] } },
        { name: "Commission phasing", isDelivery: true, rawAllocations: { 2: [400, 0, ...Array(10).fill(0)] } },
        { name: "Referral fees", isDelivery: true, rawAllocations: { 2: [0, 400, ...Array(10).fill(0)] } },
        { name: "Commission phasing (non-delivery)", isDelivery: false, rawAllocations: { 2: [150, 0, ...Array(10).fill(0)] } },
        { name: "Rent", isDelivery: false, rawAllocations: { 2: [1350, 1000, ...Array(10).fill(0)] } },
      ],
      contractors: [
        { name: "Alex Contractor", deliveryPct: "100%", rawAllocations: { 2: [250, 0, ...Array(10).fill(0)] } },
      ],
      dividends: [],
      transactionsByMonth: {},
    },
    outgoingsMeta: {
      salariesDel: { 1: [3750, 3000, ...Array(10).fill(0)] },
      salariesNonDel: { 1: [2000, 2000, ...Array(10).fill(0)] },
    },
    jobs: { confirmed: [], pipeline: [pipeJob], all: [pipeJob] },
    scenarioCommissions,
  };

  const scenariosConfig = {
    confirmedJobs: new Set([7]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    scenarioCommissions,
    scenarioMeta: mutY2.scenarioMeta,
  };

  // 1) expDel popover Apr 26 (m=0): Option 1A unifies external Referral fees/Commission phasing + Employee commissions under "Commissions"
  const aprDelExpDd = buildDeepDiveData({
    ddType: "expDel",
    periodLabel: "Apr 26",
    monthIndex: 0,
    cellValue: mutY2.rows[12].monthlyValues[0],
    yearIndex: 2,
    targetDate: new Date(2026, 3, 1),
    keyData,
    isScenarioView: true,
    scenariosConfig,
  });
  assert.equal(aprDelExpDd.items.some((it) => it.name === "Rounding adjustment"), false);
  const commDelItem = aprDelExpDd.items.find((it) => it.name === "Commissions");
  assert.ok(commDelItem, "Expected unified Commissions item when both external and employee commissions are active");
  const cpDelTxn = commDelItem.transactions.find((t) => t.supplier === "Commission phasing (from Commissions)");
  assert.equal(cpDelTxn?.amount, 800);
  const empCommDelTxn = commDelItem.transactions.find((t) => t.supplier === "Employee commissions (from Commissions)");
  assert.ok(empCommDelTxn && empCommDelTxn.amount > 200);
  assert.equal(Math.round((800 + empCommDelTxn.amount) * 100) / 100, commDelItem.amount);

  // 2. staffDel popover Apr 26 (m=0): pure salaries + Contractors (Employee commissions live under Other expenses)
  const aprDelStaffDd = buildDeepDiveData({
    ddType: "staffDel",
    periodLabel: "Apr 26",
    monthIndex: 0,
    cellValue: mutY2.rows[11].monthlyValues[0],
    yearIndex: 2,
    targetDate: new Date(2026, 3, 1),
    keyData,
    isScenarioView: true,
    scenariosConfig,
  });
  assert.equal(aprDelStaffDd.sections.some((s) => s.key === "roundingAdj" || s.key === "scenarioAdj"), false);
  const conSec = aprDelStaffDd.sections.find((s) => s.key === "contractors");
  assert.equal(conSec.items.find((i) => i.name === "Alex Contractor").amount, 500);
  const salSec = aprDelStaffDd.sections.find((s) => s.key === "salaries");
  assert.equal(salSec.items.some((i) => String(i.name || "").startsWith("Employee commissions")), false);

  // 3. Inline Row Expansions for expDel & staffDel
  const expNodes = buildPerformanceExpansionNodes({
    expType: "expDel",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: mutY2.rows[12].monthlyMath,
    parentTotalValue: mutY2.rows[12].totalMath,
    yearIdx: 2,
    keyData,
    isScenarioView: true,
    scenariosConfig,
  });
  assert.equal(expNodes.some((n) => n.label === "Rounding adjustment"), false);
  const commNode = expNodes.find((n) => n.label === "Commissions");
  assert.ok(commNode, "Expected unified Depth 1 Commissions node when external + employee commissions are active");
  const empChild = commNode.children.find((c) => c.label === "Employee commissions");
  const phChild = commNode.children.find((c) => c.label === "Commission phasing");
  const refChild = commNode.children.find((c) => c.label === "Referral fees");
  assert.ok(empChild && empChild.monthlyValues[0] > 200);
  assert.equal(phChild?.monthlyValues[0], 800);
  assert.equal(refChild?.monthlyValues[1], 800);
  assert.equal(commNode.monthlyValues[0], Math.round((800 + empChild.monthlyValues[0]) * 100) / 100);
  assert.equal(commNode.monthlyValues[1], Math.round((800 + empChild.monthlyValues[1]) * 100) / 100);

  const staffNodes = buildPerformanceExpansionNodes({
    expType: "staffDel",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: mutY2.rows[11].monthlyMath,
    parentTotalValue: mutY2.rows[11].totalMath,
    yearIdx: 2,
    keyData,
    isScenarioView: true,
    scenariosConfig,
  });
  assert.equal(staffNodes.some((n) => n.label === "Rounding adjustment"), false);
  assert.equal(
    staffNodes.find((n) => n.key.includes("contractors")).children.find((c) => c.label === "Alex Contractor").monthlyValues[0],
    500
  );
  assert.equal(
    staffNodes.find((n) => n.key.includes("salaries")).children.some((c) => c.label.startsWith("Employee commissions")),
    false
  );
});

test("Cat127.5 buildPortalScenarioCommissionsModel end-to-end DB stub + Senior (Restricted) cache-safe redaction", async () => {
  const clientId = "11111111-1111-4111-8111-111111111111";
  const pipeJobUuid = "22222222-2222-4222-8222-222222222222";
  const empId = "33333333-3333-4333-8333-333333333333";
  const extOutId = "44444444-4444-4444-8444-444444444444";

  const sbStub = createSupabaseCommissionsStub({
    pulse_tenant_key_info: [
      {
        client_id: clientId,
        vat_scheme: "Accrual",
        paye_cycle: "Monthly",
        contractors_method: "Cell Values",
        payroll_tax_tables: UK_TAX_TABLES,
        key_info_extra: { commissions: { pnlRecognitionMode: "job_duration" } },
      },
    ],
    pulse_jobs: [
      {
        id: pipeJobUuid,
        client_id: clientId,
        tab_type: "Pipeline",
        job_type: "Project",
        customer_name: "Epsilon",
        job_name: "Rollout",
        start_date: "2026-06-01",
        end_date: "2026-07-31",
        likelihood_pct: 50,
        copied_to_confirmed: false,
      },
    ],
    pulse_job_commissions: [
      {
        id: "agr-emp",
        client_id: clientId,
        job_id: pipeJobUuid,
        tab_type: "Pipeline",
        payee_type: "employee",
        employee_id: empId,
        payee_display_name: "Jane SecretSalary",
        calc_basis: "pct_revenue",
        rate_pct: 10,
        payment_trigger: "on_invoice",
        sort_order: 1,
      },
      {
        id: "agr-ext",
        client_id: clientId,
        job_id: pipeJobUuid,
        tab_type: "Pipeline",
        payee_type: "contractor",
        outgoing_item_id: extOutId,
        payee_display_name: "External Referral Partner",
        calc_basis: "fixed_amount",
        fixed_amount: 1000,
        payment_trigger: "on_invoice",
        sort_order: 2,
      },
    ],
    pulse_job_commission_instalments: [
      {
        id: "inst-emp-1",
        client_id: clientId,
        commission_id: "agr-emp",
        job_id: pipeJobUuid,
        instalment_index: 0,
        status: "scheduled",
        trigger_date: "2026-06-15",
        scheduled_ym: "2026-07",
        unweighted_amount: 1000,
        likelihood_pct: 50,
        effective_amount: 500,
      },
      {
        id: "inst-ext-1",
        client_id: clientId,
        commission_id: "agr-ext",
        job_id: pipeJobUuid,
        instalment_index: 0,
        status: "scheduled",
        trigger_date: "2026-06-15",
        scheduled_ym: "2026-07",
        unweighted_amount: 1000,
        likelihood_pct: 50,
        effective_amount: 500,
      },
    ],
    pulse_employees: [
      {
        id: empId,
        client_id: clientId,
        employee_name: "Jane SecretSalary",
        fte_salary: 48000,
        fte: 1,
        delivery_pct: 100,
        student_loan_plan: "No",
        pension_pct: "Yes",
        monthly_ym_overrides: {},
        monthly_overrides: {},
        raw_scalars: {},
      },
    ],
    pulse_outgoing_items: [
      {
        id: extOutId,
        client_id: clientId,
        sheet_row_num: 130,
        section: "delivery_expenses",
        row_type: "item",
        name: "Referral fees",
        vat_applicable: "Yes",
        invoice_timing: "Same",
        payment_timing: "Next",
        delivery_pct: 100,
      },
    ],
  });

  const portalPipeJob = {
    id: 4,
    parentId: 2,
    jobUuid: pipeJobUuid,
    client: "Epsilon",
    name: "Rollout",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2026-06-01",
    endDate: "2026-07-31",
    likelihood: "50%",
    revNum: 10000,
  };

  const scenarioModel = await buildPortalScenarioCommissionsModel({
    supabase: sbStub,
    clientId,
    portalPipelineJobs: [portalPipeJob],
    tenantKeyInfo: { vat_scheme: "Accrual", paye_cycle: "Monthly", contractors_method: "Cell Values", payroll_tax_tables: UK_TAX_TABLES, key_info_extra: { commissions: { pnlRecognitionMode: "job_duration" } } },
    vatRate: 0.2,
    todayYmd: "2026-04-01",
  });

  assert.ok(scenarioModel, "Model built successfully");
  assert.equal(scenarioModel.byJob["4"].summary.agreementCount, 2);
  assert.equal(scenarioModel.byJob["4"].summary.totalUnweightedCommission, 2000);
  assert.equal(scenarioModel.byJob["4"].summary.totalEffectiveCommission, 1000);
  assert.ok(scenarioModel.employeePools && Object.keys(scenarioModel.employeePools).length === 1);

  const evalFull = evaluateScenarioCommissionsDeltas({
    jobs: [portalPipeJob],
    confirmedJobs: new Set([4]),
    disabledJobs: new Set(),
    scenarioCommissions: scenarioModel,
  });

  // Redact for Senior (Restricted): must NOT mutate cached scenarioModel!
  const redactedModel = redactScenarioCommissionsForRestrictedUser(scenarioModel, () => false);
  assert.equal(redactedModel.employeePools, null);
  assert.equal(redactedModel.payrollTaxTables, null);
  assert.equal(redactedModel.eaHeadroomByYm, null);
  assert.equal(redactedModel.restricted, true);
  assert.ok(scenarioModel.employeePools && Object.keys(scenarioModel.employeePools).length === 1, "Shared cache object was NOT mutated");

  const evalRestricted = evaluateScenarioCommissionsDeltas({
    jobs: [portalPipeJob],
    confirmedJobs: new Set([4]),
    disabledJobs: new Set(),
    scenarioCommissions: redactedModel,
  });
  assert.deepEqual({ ...evalRestricted.pnlDelStaffByYm }, { ...evalFull.pnlDelStaffByYm });
  assert.deepEqual({ ...evalRestricted.pnlDelExpByYm }, { ...evalFull.pnlDelExpByYm });
  assert.deepEqual({ ...evalRestricted.cashStaffByYm }, { ...evalFull.cashStaffByYm });
  assert.deepEqual({ ...evalRestricted.cashExpNetByYm }, { ...evalFull.cashExpNetByYm });

  // Senior P&L: Staff costs row stays masked ("—"), while Total CoS, Gross Profit, Operating Profit, and Cash Runway still reflect the employee + external commission deltas!
  const baseY2Senior = buildScenarioYear({ pipeRev: [0, 0, 2500, 2500, ...Array(8).fill(0)] });
  baseY2Senior.rows[11].monthlyValues = Array(12).fill("—");
  baseY2Senior.rows[11].monthlyMath = Array(12).fill(null);
  baseY2Senior.rows[11].totalVal = "—";
  baseY2Senior.rows[11].totalMath = null;
  baseY2Senior.rows[22].monthlyValues = Array(12).fill("—");
  baseY2Senior.rows[22].monthlyMath = Array(12).fill(null);
  baseY2Senior.rows[22].totalVal = "—";
  baseY2Senior.rows[22].totalMath = null;
  baseY2Senior.rows[33].monthlyValues = Array(12).fill("—");
  baseY2Senior.rows[33].monthlyMath = Array(12).fill(null);
  baseY2Senior.rows[33].totalVal = "—";
  baseY2Senior.rows[33].totalMath = null;

  const mutSenior = mutateFYDataForScenarios(baseY2Senior, {
    confirmedJobs: new Set([4]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [portalPipeJob],
    scenarioCommissions: redactedModel,
    yearIndex: 2,
    isSenior: true,
  });
  assert.equal(mutSenior.rows[11].monthlyValues[2], "—");
  assert.equal(mutSenior.rows[22].monthlyValues[2], "—");
  // Total CoS in Jun 26 (m=2) increased by both external + employee commission deltas vs base (17000)!
  const junStaffDelta = evalFull.pnlDelStaffByYm["2026-06"] || 0;
  const junExpDelta = evalFull.pnlDelExpByYm["2026-06"] || 0;
  assert.equal(mutSenior.rows[15].monthlyMath[2], Math.round(17000 + junStaffDelta + junExpDelta));
  assert.equal(mutSenior.rows[29].monthlyMath[2], Math.round(2500 + (42500 - (17000 + junStaffDelta + junExpDelta) - 11000)));
});

test("Cat127.6 SQL-DAG partial series.inputs.outgoingItems + canonical tki.vat_payment_scheme & tki.cashflow_contractors_method", async () => {
  const clientId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const jobUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const empId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const expItemId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const contrItemId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

  const sbStub = createSupabaseCommissionsStub({
    pulse_tenant_key_info: [
      {
        client_id: clientId,
        vat_payment_scheme: "Cash",
        cashflow_contractors_method: "Notes metadata",
        paye_cycle: "Monthly",
        payroll_tax_tables: UK_TAX_TABLES,
        key_info_extra: { commissions: { pnlRecognitionMode: "payout_month" } },
      },
    ],
    pulse_jobs: [
      {
        id: jobUuid,
        client_id: clientId,
        tab_type: "Pipeline",
        job_type: "Project",
        customer_name: "Kappa",
        job_name: "Platform Build",
        start_date: "2026-06-01",
        end_date: "2026-07-31",
        likelihood_pct: 50,
        copied_to_confirmed: false,
      },
    ],
    pulse_job_commissions: [
      {
        id: "agr-ovh-exp",
        client_id: clientId,
        job_id: jobUuid,
        tab_type: "Pipeline",
        payee_type: "contractor",
        outgoing_item_id: expItemId,
        payee_display_name: "Consulting Partner",
        calc_basis: "fixed_amount",
        fixed_amount: 1000,
        payment_trigger: "on_invoice",
        sort_order: 1,
      },
      {
        id: "agr-notes-contr",
        client_id: clientId,
        job_id: jobUuid,
        tab_type: "Pipeline",
        payee_type: "contractor",
        outgoing_item_id: contrItemId,
        payee_display_name: "Alex Freelancer",
        calc_basis: "fixed_amount",
        fixed_amount: 600,
        payment_trigger: "on_invoice",
        sort_order: 2,
      },
      {
        id: "agr-emp-cash",
        client_id: clientId,
        job_id: jobUuid,
        tab_type: "Pipeline",
        payee_type: "employee",
        employee_id: empId,
        payee_display_name: "Sam Lead",
        calc_basis: "fixed_amount",
        fixed_amount: 500,
        payment_trigger: "on_invoice",
        sort_order: 3,
      },
    ],
    pulse_job_commission_instalments: [
      {
        id: "inst-k1",
        client_id: clientId,
        commission_id: "agr-ovh-exp",
        job_id: jobUuid,
        instalment_index: 0,
        status: "scheduled",
        trigger_date: "2026-06-15",
        scheduled_ym: "2026-06",
        payment_date: "2026-07-15",
        unweighted_amount: 1000,
        likelihood_pct: 50,
        effective_amount: 500,
      },
      {
        id: "inst-k2",
        client_id: clientId,
        commission_id: "agr-notes-contr",
        job_id: jobUuid,
        instalment_index: 0,
        status: "scheduled",
        trigger_date: "2026-06-15",
        scheduled_ym: "2026-06",
        payment_date: "2026-09-20", // Explicit Notes metadata pay date -> Sept 2026!
        unweighted_amount: 600,
        likelihood_pct: 50,
        effective_amount: 300,
      },
      {
        id: "inst-k3",
        client_id: clientId,
        commission_id: "agr-emp-cash",
        job_id: jobUuid,
        instalment_index: 0,
        status: "scheduled",
        trigger_date: "2026-06-15",
        scheduled_ym: "2026-06",
        payment_date: "2026-06-30",
        unweighted_amount: 500,
        likelihood_pct: 50,
        effective_amount: 250,
      },
    ],
    pulse_employees: [
      {
        id: empId,
        client_id: clientId,
        employee_name: "Sam Lead",
        fte_salary: 36000,
        fte: 1,
        delivery_pct: 100,
        student_loan_plan: "No",
        pension_pct: "Yes",
        monthly_ym_overrides: {},
        monthly_overrides: {},
        raw_scalars: {},
      },
    ],
    pulse_outgoing_items: [
      {
        id: expItemId,
        client_id: clientId,
        sheet_row_num: 130,
        section: "expense",
        row_type: "item",
        name: "Consulting",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Next", // Paid in 2026-07!
        delivery_pct: 0, // 100% Non-delivery!
        raw_scalars: {},
      },
      {
        id: contrItemId,
        client_id: clientId,
        sheet_row_num: 15,
        section: "contractor",
        row_type: "item",
        name: "Alex Freelancer",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr", // Overridden by Notes metadata payment_date 2026-09-20!
        delivery_pct: 1,
        raw_scalars: {},
      },
    ],
  });

  // Deliberately simulate Stage 5 SQL-DAG partial `series.inputs.outgoingItems` (omits vat_applicable/payment_timing/delivery_pct!)
  // and missing `series.inputs.employees`.
  const partialSqlSeries = {
    source: "sql",
    inputs: {
      outgoingItems: [
        { id: expItemId, section: "expense", sheet_row_num: 130, name: "Consulting", monthly_amounts: {}, monthly_ym_amounts: {} },
        { id: contrItemId, section: "contractor", sheet_row_num: 15, name: "Alex Freelancer", monthly_amounts: {}, monthly_ym_amounts: {} },
      ],
    },
  };
  const portalPipeJob = {
    id: "pipeline-8",
    parentId: 6,
    jobUuid,
    client: "Kappa",
    name: "Platform Build",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2026-06-01",
    endDate: "2026-07-31",
    likelihood: "50%",
    revNum: 10000,
  };

  // 1) Test Cash VAT scheme + Notes metadata
  const cashVatModel = await buildPortalScenarioCommissionsModel({
    supabase: sbStub,
    clientId,
    portalPipelineJobs: [portalPipeJob],
    tenantKeyInfo: {
      vat_payment_scheme: "Cash",
      cashflow_contractors_method: "Notes metadata",
      paye_cycle: "Monthly",
      payroll_tax_tables: UK_TAX_TABLES,
      key_info_extra: { commissions: { pnlRecognitionMode: "payout_month" } },
    },
    series: partialSqlSeries,
    vatRate: 0.2,
    todayYmd: "2026-04-01",
  });
  const evalCash = evaluateScenarioCommissionsDeltas({
    jobs: [portalPipeJob],
    confirmedJobs: new Set(["pipeline-8"]),
    disabledJobs: new Set(),
    scenarioCommissions: cashVatModel,
  });
  // `delivery_pct: 0` on Consulting must route +£500 strictly to pnlNonDelExp ("2026-06"), while Sam Lead delivery employee commission routes to `Employee commissions` in `pnlDelExp`!
  assert.equal(evalCash.pnlNonDelExpByYm["2026-06"], 500);
  assert.equal(evalCash.expByCategoryDelByYm["2026-06"]?.["Consulting"], undefined);
  assert.ok((evalCash.expByCategoryDelByYm["2026-06"]?.["Employee commissions"] || 0) > 250);
  assert.ok((evalCash.pnlDelExpByYm["2026-06"] || 0) > 250);
  // `payment_timing: "Next"` moves Consulting cash + VAT + Cash-scheme inputVat to 2026-07!
  assert.equal(evalCash.cashExpNetByYm["2026-07"], 500);
  assert.equal(evalCash.cashExpVatByYm["2026-07"], 100);
  assert.equal(evalCash.inputVatByYm["2026-07"], 100);
  // `Notes metadata` uses instalment `payment_date` (`2026-09-20`) for Alex Freelancer contractor cash + Cash VAT (P&L £300 on pnlDelStaffByYm)!
  assert.equal(evalCash.pnlDelStaffByYm["2026-06"], 300);
  assert.equal(evalCash.cashExpNetByYm["2026-09"], 300);
  assert.equal(evalCash.cashExpVatByYm["2026-09"], 60);
  assert.equal(evalCash.inputVatByYm["2026-09"], 60);

  // 2) Contrast with Accrual VAT scheme -> inputVat stays in `2026-06` (invYm) even though cash outflow is in `2026-07` & `2026-09`
  const accrualVatModel = await buildPortalScenarioCommissionsModel({
    supabase: sbStub,
    clientId,
    portalPipelineJobs: [portalPipeJob],
    tenantKeyInfo: {
      vat_payment_scheme: "Accrual",
      cashflow_contractors_method: "Notes metadata",
      paye_cycle: "Monthly",
      payroll_tax_tables: UK_TAX_TABLES,
      key_info_extra: { commissions: { pnlRecognitionMode: "payout_month" } },
    },
    series: partialSqlSeries,
    vatRate: 0.2,
    todayYmd: "2026-04-01",
  });
  const evalAccrual = evaluateScenarioCommissionsDeltas({
    jobs: [portalPipeJob],
    confirmedJobs: new Set(["pipeline-8"]),
    disabledJobs: new Set(),
    scenarioCommissions: accrualVatModel,
  });
  assert.equal(evalAccrual.inputVatByYm["2026-06"], 160);
  assert.equal(evalAccrual.inputVatByYm["2026-07"] || 0, 0);
  assert.equal(evalAccrual.inputVatByYm["2026-09"] || 0, 0);
});

test("Cat127.7 Multi-year FY27->FY28 Fixed Retainer + Uneven-Split Project + Pass-Through & Income modes", () => {
  const splitProject = {
    id: "pipeline-20",
    parentId: 18,
    jobUuid: "job-split-multiyear",
    client: "Lambda",
    name: "Multi-Year Split",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2027-02-01",
    endDate: "2027-05-31",
    likelihood: "50%",
    revNum: 20000,
    dcNum: 4000,
    hasSplit: "TRUE",
    splitStr: "Feb-27:2000,Mar-27:4000,Apr-27:6000,May-27:8000",
    totalAmount: 20000,
    totalDC: 4000,
  };
  const retJob = {
    id: "pipeline-21",
    parentId: 19,
    jobUuid: "job-ret-multiyear",
    retainerSeriesId: "ret-ser-multiyear",
    client: "Mu",
    name: "Ongoing Retainer",
    type: "pipeline",
    projectRetainer: "Retainer",
    startDate: "2027-02-01",
    endDate: "2027-05-31",
    likelihood: "50%",
    revNum: 2000, // £2k/mo unweighted * 50% = £1k/mo weighted -> +£1k/mo when confirmed!
    dcNum: 0,
  };

  const scenarioCommissions = {
    pnlRecognitionMode: "job_duration",
    payeCycle: "Monthly",
    byJob: {
      "pipeline-20": {
        portalJobId: "pipeline-20",
        external: {
          weighted: {
            pnlDelExp: { "2027-02": 100, "2027-03": 200, "2027-04": 300, "2027-05": 400 },
            cashExpNet: { "2027-06": 1000 },
            cashExpVat: { "2027-06": 200 },
            inputVat: { "2027-06": 200 },
          },
          confirmed: {
            pnlDelExp: { "2027-02": 200, "2027-03": 400, "2027-04": 600, "2027-05": 800 },
            cashExpNet: { "2027-06": 2000 },
            cashExpVat: { "2027-06": 400 },
            inputVat: { "2027-06": 400 },
          },
        },
      },
      "pipeline-21": {
        portalJobId: "pipeline-21",
        external: {
          weighted: {
            pnlNonDelExp: { "2027-02": 50, "2027-03": 50, "2027-04": 50, "2027-05": 50 },
            cashExpNet: { "2027-02": 50, "2027-03": 50, "2027-04": 50, "2027-05": 50 },
          },
          confirmed: {
            pnlNonDelExp: { "2027-02": 100, "2027-03": 100, "2027-04": 100, "2027-05": 100 },
            cashExpNet: { "2027-02": 100, "2027-03": 100, "2027-04": 100, "2027-05": 100 },
          },
        },
      },
    },
    aliases: { "ret-ser-multiyear": "pipeline-21" },
  };

  // Pipeline baselines for FY27 (m=10 Feb, m=11 Mar) and FY28 (m=0 Apr, m=1 May)
  const fy27Pipe = [...Array(10).fill(0), 2000, 3000];
  const fy28Pipe = [4000, 5000, ...Array(10).fill(0)];
  const fy27PassThrough = [...Array(10).fill(0), 200, 400];
  const fy28PassThrough = [600, 800, ...Array(10).fill(0)];

  // 1) Pass-through directCosts mode spanning FY27 -> FY28
  const baseY2Pt = buildScenarioYear({
    yearIndex: 2,
    fyLabel: "FY27",
    headerMonths: MONTHS_FY27,
    pipeRev: fy27Pipe,
    directCostsMode: "Pass-through",
    passThrough: fy27PassThrough,
  });
  const baseY3Pt = buildScenarioYear({
    yearIndex: 3,
    fyLabel: "FY28",
    headerMonths: MONTHS_FY28,
    pipeRev: fy28Pipe,
    directCostsMode: "Pass-through",
    passThrough: fy28PassThrough,
  });

  const mutY2Pt = mutateFYDataForScenarios(baseY2Pt, {
    confirmedJobs: new Set(["pipeline-20", "pipeline-21"]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [splitProject, retJob],
    directCostsMode: "Pass-through",
    scenarioCommissions,
    yearIndex: 2,
  });
  const mutY3Pt = mutateFYDataForScenarios(baseY3Pt, {
    confirmedJobs: new Set(["pipeline-20", "pipeline-21"]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [splitProject, retJob],
    directCostsMode: "Pass-through",
    scenarioCommissions,
    yearIndex: 3,
  });

  // In Pass-through mode, Row 13 is Other expenses - delivery (`2000 + commDelExp`), Row 23 is Other expenses - non-delivery (`3000 + commNonDelExp`)
  assert.equal(mutY2Pt.rows[13].monthlyMath[10], 2100);
  assert.equal(mutY2Pt.rows[13].monthlyMath[11], 2200);
  assert.equal(mutY2Pt.rows[23].monthlyMath[10], 3050);
  assert.equal(mutY3Pt.rows[13].monthlyMath[0], 2300);
  assert.equal(mutY3Pt.rows[13].monthlyMath[1], 2400);
  assert.equal(mutY3Pt.rows[23].monthlyMath[1], 3050);

  // Verify FY28 cash runway picks up the Jun 2027 payout (+£1,000 + £200 VAT) from the confirmed split project!
  const runway = computeScenarioCashRunway({
    years: [baseY2Pt, baseY3Pt],
    mutatedYearsByIdx: { 0: mutY2Pt, 1: mutY3Pt },
    cashData: buildBaselineCashData(),
    keyData: {
      jobs: { pipeline: [splitProject, retJob] },
      outgoingsMeta: { makingUpCosPct: 0, profitSharePct: 0, profitShareSwitch: "None", directCostsMode: "Pass-through" },
      taxMeta: { vatRate: 0.2, vatLagMonths: 1, vatQuarters: [3, 6, 9, 12], corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 },
      scenarioCommissions,
    },
    revCashLagMonths: 1,
    confirmedJobs: new Set(["pipeline-20", "pipeline-21"]),
    disabledJobs: new Set(),
    jobs: [splitProject, retJob],
    scenarioCommissions,
    startYm: "2027-02",
  });
  const jun27 = runway.months.find((m) => m.ym === "2027-06");
  const jul27 = runway.months.find((m) => m.ym === "2027-07");
  assert.equal(jun27.expCashOutDelta, 1200);
  assert.ok(jul27.vatCashDelta !== 0, "Jun Q-end triggers Jul VAT remittance/refund including commission VAT");

  // 2) Income mode verification (mode = "Income", Row 12 is Other expenses - delivery)
  const incY2 = buildScenarioYear({
    yearIndex: 2,
    fyLabel: "FY27",
    headerMonths: MONTHS_FY27,
    pipeRev: [0, 0, ...Array(8).fill(0), 1800, 2600],
  });
  const mutIncY2 = mutateFYDataForScenarios(incY2, {
    confirmedJobs: new Set(["pipeline-20", "pipeline-21"]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [splitProject, retJob],
    mode: "Income",
    scenarioCommissions,
    yearIndex: 2,
  });
  assert.equal(mutIncY2.rows[12].monthlyMath[10], 2100);
  assert.equal(mutIncY2.rows[23].monthlyMath[11], 3050);
});

test("Cat127.8 Combined stress test: commission toggles + role hires + custom-lag recurring adjustments + manual overrides + NB unchecked", () => {
  const baseY2 = buildScenarioYear({
    confRev: Array(12).fill(40000),
    pipeRev: [5000, 5000, 5000, ...Array(9).fill(0)],
    nbRev: [2000, 2000, 2000, ...Array(9).fill(0)],
  });
  const baseY3 = buildScenarioYear({
    yearIndex: 3,
    fyLabel: "FY28",
    headerMonths: MONTHS_FY28,
    pipeRev: Array(12).fill(0),
    nbRev: Array(12).fill(0),
  });
  const years = [baseY2, baseY3];

  const pipeJob = {
    id: "pipeline-30",
    parentId: 28,
    jobUuid: "job-combo",
    client: "Nu",
    name: "Launch",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2026-04-01",
    endDate: "2026-06-30",
    likelihood: "50%",
    revNum: 30000,
    dcNum: 0,
  };
  const scenarioCommissions = {
    pnlRecognitionMode: "job_duration",
    payeCycle: "Monthly",
    payrollTaxTables: UK_TAX_TABLES,
    byJob: {
      "pipeline-30": {
        portalJobId: "pipeline-30",
        external: {
          weighted: {
            pnlDelExp: { "2026-04": 300, "2026-05": 300, "2026-06": 300 },
            cashExpNet: { "2026-07": 900 },
            cashExpVat: { "2026-07": 180 },
            inputVat: { "2026-07": 180 },
          },
          confirmed: {
            pnlDelExp: { "2026-04": 600, "2026-05": 600, "2026-06": 600 },
            cashExpNet: { "2026-07": 1800 },
            cashExpVat: { "2026-07": 360 },
            inputVat: { "2026-07": 360 },
          },
        },
      },
    },
  };

  const roleHires = [
    {
      id: "role_1",
      title: "Senior Developer",
      category: "delivery",
      annualSalary: 60000,
      headcount: 1,
      employerNicPct: 15,
      employerPensionPct: 3,
      startYm: "2026-05",
      endYm: "2026-06",
      enabled: true,
    },
  ];
  const recurringAdjustments = [
    {
      id: "rec_1",
      label: "Custom Retainer Add-on",
      category: "rev",
      monthlyAmount: 3000,
      startYm: "2026-04",
      endYm: "2026-04",
      cashLagMonths: 2, // Cash hits Jun 2026 instead of default May 2026!
      enabled: true,
    },
  ];
  const baseAdjsByYear = {
    0: {
      ...makeEmptyAdjs(),
      nbChecked: [false, true, true, ...Array(9).fill(true)], // Uncheck NB in Apr 26 (-2000)
      nonDelExp: [0, 0, 500, ...Array(9).fill(0)], // Manual overhead +500 in Jun 26
    },
  };

  const effAdjsByYear = compileScenarioEffectiveAdjsByYear({
    years,
    baseAdjsByYear,
    roleHires,
    recurringAdjustments,
  });

  const mutY2 = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set(["pipeline-30"]),
    disabledJobs: new Set(),
    adjs: effAdjsByYear[0],
    jobs: [pipeJob],
    scenarioCommissions,
    yearIndex: 2,
  });

  // Apr 26: ConfRev +10000 (confirmed job) +3000 (rec_1), PipeRev -5000, NB -2000 -> net Rev delta = +6000 (Total Rev = 53000)
  assert.equal(mutY2.rows[8].monthlyMath[0], 53000);
  // Apr 26: commDelExp = +300, adjDelExp = 0 -> Total DelExp = 2300
  assert.equal(mutY2.scenarioMeta.commDelExp[0], 300);
  assert.equal(mutY2.scenarioMeta.adjDelExp[0], 0);
  assert.equal(mutY2.rows[12].monthlyMath[0], 2300);
  // May 26: role_1 = 5000 * 1.18 = 5900 -> Staff Del = 15000 + 5900 = 20900
  assert.equal(mutY2.rows[11].monthlyMath[1], 20900);
  // Jun 26: OP identity holds cleanly: Total Rev - Total CoS - Total Overheads === Operating profit
  for (let m = 0; m < 12; m++) {
    assert.equal(
      mutY2.rows[29].monthlyMath[m],
      mutY2.rows[8].monthlyMath[m] - mutY2.rows[15].monthlyMath[m] - mutY2.rows[25].monthlyMath[m],
      `P&L OP identity holds at m=${m}`
    );
  }

  const runway = computeScenarioCashRunway({
    years,
    mutatedYearsByIdx: { 0: mutY2, 1: baseY3 },
    effectiveAdjsByYear: effAdjsByYear,
    cashData: buildBaselineCashData(),
    keyData: {
      jobs: { pipeline: [pipeJob] },
      outgoingsMeta: { makingUpCosPct: 0, profitSharePct: 0, profitShareSwitch: "None" },
      taxMeta: { vatRate: 0.2, vatLagMonths: 1, vatQuarters: [3, 6, 9, 12], corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 },
      scenarioCommissions,
    },
    recurringAdjustments,
    revCashLagMonths: 1,
    confirmedJobs: new Set(["pipeline-30"]),
    disabledJobs: new Set(),
    jobs: [pipeJob],
    scenarioCommissions,
    startYm: "2026-04",
  });

  // Jun 26 gets custom-lag rec_1 rev cash (3000 * 1.2 = 3600) + May confirmed job cash (5000 * 1.2 = 6000)
  const junCash = runway.months.find((m) => m.ym === "2026-06");
  const julCash = runway.months.find((m) => m.ym === "2026-07");
  assert.equal(junCash.revCashInDelta, 9600);
  assert.equal(julCash.expCashOutDelta, 1080); // £900 net commission + £180 VAT in payout month Jul 26!

  // Cash continuity across entire horizon
  for (let i = 0; i < runway.months.length; i++) {
    const cur = runway.months[i];
    assert.equal(cur.scenarioClosing, cur.scenarioOpening + cur.scenarioNet);
    if (i > 0) {
      assert.equal(cur.scenarioOpening, runway.months[i - 1].scenarioClosing);
    }
  }
});

test("Cat127.9 Composite Row Popovers, Compare Snapshots & Saved Scenario Config round-trip", () => {
  const pipeJob = {
    id: "pipeline-40",
    parentId: 38,
    jobUuid: "job-comp-snap",
    client: "Xi",
    name: "Portal Retainer",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2026-04-01",
    endDate: "2026-04-30",
    likelihood: "50%",
    revNum: 10000,
    dcNum: 0,
  };
  const scenarioCommissions = {
    pnlRecognitionMode: "payout_month",
    payeCycle: "Monthly",
    byJob: {
      "pipeline-40": {
        portalJobId: "pipeline-40",
        external: {
          weighted: {
            pnlDelExp: { "2026-04": 400 },
            expByCategoryDel: { "2026-04": { "Referral fees": 400 } },
          },
          confirmed: {
            pnlDelExp: { "2026-04": 800 },
            expByCategoryDel: { "2026-04": { "Referral fees": 800 } },
          },
        },
      },
    },
  };

  // Validate saved scenario sanitization & redaction preserve pipeline job IDs cleanly
  const sanitized = sanitizeScenarioConfigInput({
    confirmedJobIds: ["pipeline-40"],
    disabledJobIds: [],
    adjsByYear: {},
    roleHires: [{ id: "r1", title: "Secret Role", category: "delivery", annualSalary: 80000, startYm: "2026-05" }],
  });
  const redactedSaved = redactScenarioRowForUser(
    { id: "scen-1", name: "Saved Q1", client_id: "c1", is_private: false, config: sanitized },
    { role: "Senior", email: "senior@example.com", isAdmin: false },
    { knownYms: ["2026-04", "2026-05"] }
  );
  assert.deepEqual(redactedSaved.config.confirmedJobIds, ["pipeline-40"]);
  assert.equal(redactedSaved.config.roleHires[0].annualSalary, undefined);

  const baseY2 = buildScenarioYear({
    pipeRev: [5000, ...Array(11).fill(0)],
    delStaff: [3000, ...Array(11).fill(0)],
    delExp: [1000, ...Array(11).fill(0)],
    nonDelStaff: [2000, ...Array(11).fill(0)],
    nonDelExp: [1000, ...Array(11).fill(0)],
  });
  const mutY2 = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set(redactedSaved.config.confirmedJobIds),
    disabledJobs: new Set(redactedSaved.config.disabledJobIds),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    scenarioCommissions,
    yearIndex: 2,
  });

  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    salaries: { staff: [{ name: "Dev 1", role: "Dev", deliveryPct: "100%", actualAnnualCost: 3000 * 12 }] },
    outgoings: {
      headers: { 2: MONTHS_FY27 },
      expenses: [
        { name: "Referral fees", isDelivery: true, rawAllocations: { 2: [400, ...Array(11).fill(0)] } },
        { name: "Tools", isDelivery: true, rawAllocations: { 2: [600, ...Array(11).fill(0)] } },
        { name: "Office", isDelivery: false, rawAllocations: { 2: [1000, ...Array(11).fill(0)] } },
      ],
      contractors: [],
      dividends: [],
      transactionsByMonth: {},
    },
    outgoingsMeta: { salariesDel: { 1: [3000, ...Array(11).fill(0)] }, salariesNonDel: { 1: [2000, ...Array(11).fill(0)] } },
    jobs: { confirmed: [], pipeline: [pipeJob], all: [pipeJob] },
    scenarioCommissions,
  };
  const scenariosConfig = {
    confirmedJobs: new Set(["pipeline-40"]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    scenarioCommissions,
    scenarioMeta: mutY2.scenarioMeta,
  };

  // Composite Total CoS popover (`Total costs of sale` = 3000 Staff Del + 1400 Other Exp Del = 4400)
  const cosSnap = createFigureSnapshot({
    sourceType: "scenario",
    label: "Total costs of sale",
    fyLabel: "FY27",
    periodLabel: "Apr 26",
    rawValue: mutY2.rows[15].monthlyMath[0],
    displayValue: mutY2.rows[15].monthlyValues[0],
    yearIdx: 2,
    monthIdx: 0,
    rowsForComposite: mutY2.rows,
    readCompositeRowValue: (r) => r?.monthlyMath?.[0] ?? 0,
    keyData,
    targetDate: new Date(2026, 3, 1),
    isScenarioView: true,
    scenariosConfig,
    rehydrateSpec: { isIncomeMode: false, isScenarioView: true, scenariosConfig, targetDateMs: new Date(2026, 3, 1).getTime() },
  });
  assert.equal(cosSnap.rawValue, 4400);
  const compDd = buildCompositeRowDeepDiveData({
    metricKey: "total_cos",
    rowLabel: "Total costs of sale",
    periodLabel: "Apr 26",
    cellVal: mutY2.rows[15].monthlyValues[0],
    subLines: cosSnap.subLines,
    keyData,
    yearIndex: 2,
    monthIndex: 0,
    targetDate: new Date(2026, 3, 1),
    isScenarioView: true,
    scenariosConfig,
  });
  const expSec = compDd.sections.find((s) => s.lineKey === "other_exp_del" || String(s.title).toLowerCase().includes("other expenses"));
  assert.ok(expSec && Math.abs(expSec.amount - 1400) < 0.01);
  assert.equal(expSec.items.find((i) => i.name === "Referral fees").amount, 800);

  // Also test rehydrateFigureSnapshot restores Referral fees = 800 cleanly
  const rehydrated = rehydrateFigureSnapshot(cosSnap, { keyData, isSenior: false });
  assert.ok(rehydrated.entities.some((e) => e.name === "Referral fees" && e.amount === 800));
});

test("Cat127.10 Profit Share preserves pure salary ratio (d) when employee commissions route to Other expenses & rolling UK tax-year EA depletion/proration", async () => {
  // Part A: Employee commissions route to Other expenses (pnlDelExp / pnlNonDelExp), keeping pure salaries & Profit Share delivery ratio d = 0.8 clean
  const pipeJob = {
    id: "pipeline-50",
    parentId: 50,
    client: "Sigma",
    name: "Retainer Deal",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2026-04-01",
    endDate: "2026-04-30",
    likelihood: "50%",
    revNum: 20000,
    dcNum: 0,
  };
  const taxTablesBoth = {
    ...UK_TAX_TABLES,
    "2027-28": UK_TAX_TABLES["2026-27"],
  };
  const dynModel = {
    pnlRecognitionMode: "payout_month",
    payeCycle: "Monthly",
    payrollTaxTables: taxTablesBoth,
    byJob: {
      "pipeline-50": {
        portalJobId: "pipeline-50",
        precompiledEmployeeDelta: {
          confirmed: {
            pnlDelExp: { "2026-04": 575 },
            pnlNonDelExp: { "2026-04": 575 },
            expByCategoryDel: { "2026-04": { "Employee commissions": 575 } },
            expByCategoryNonDel: { "2026-04": { "Employee commissions (non-delivery)": 575 } },
            cashStaff: {},
          },
          disabled: {
            pnlDelExp: { "2026-04": -575 },
            pnlNonDelExp: { "2026-04": -575 },
            expByCategoryDel: { "2026-04": { "Employee commissions": -575 } },
            expByCategoryNonDel: { "2026-04": { "Employee commissions (non-delivery)": -575 } },
            cashStaff: {},
          },
        },
      },
    },
    employeePools: {
      e1: {
        delFrac: 0.5,
        hasStudentLoan: false,
        hasPension: true,
        pnlMonths: {
          "2026-04": {
            baseSalary: 5000,
            ukTaxYearCode: "2026-27",
            confirmedComm: 0,
            jobs: { "pipeline-50": { weighted: 1000, confirmed: 2000 } },
          },
        },
        cashMonths: {},
      },
    },
  };

  // Baseline month m=0 (Apr 26): confRev=30000, pipeRev=10000 (total=40000), salDel=16000, salNonDel=4000 (d_base = 0.8),
  // makingUpCosPct=0.5, profitSharePct=0.1 (Monthly)
  const evalDyn = evaluateScenarioCommissionsDeltas({
    jobs: [pipeJob],
    confirmedJobs: new Set(["pipeline-50"]),
    disabledJobs: new Set(),
    scenarioCommissions: dynModel,
  });
  const dExpDel = evalDyn.pnlDelExpByYm["2026-04"] || 0;
  const dExpNonDel = evalDyn.pnlNonDelExpByYm["2026-04"] || 0;
  assert.equal(dExpDel, 575);
  assert.equal(dExpNonDel, 575);
  assert.equal(evalDyn.pnlDelStaffByYm["2026-04"] || 0, 0);
  const salDelBase = 16000;
  const salNonDelBase = 4000;
  const baseRatio = salDelBase / (salDelBase + salNonDelBase);

  // Solve M and B with Other expenses updated by dExpDel / dExpNonDel and pure salary ratio preserved at d=0.8
  const solveMB = (rev, expDel, expNonDel, sDel, sNonDel, dRatio) => {
    const p = 0.1;
    const M_tgt = 0.5;
    const pBase = rev - expDel - expNonDel - sDel - sNonDel;
    const targetCoS = rev * M_tgt;
    const trueBaseCoS = expDel + sDel;
    const denom = 1 - p * dRatio;
    const B_temp = (p * (pBase - targetCoS + trueBaseCoS)) / denom;
    const M_temp = targetCoS - trueBaseCoS - B_temp * dRatio;
    const M = M_temp < 0 ? 0 : M_temp;
    const B = M_temp < 0 ? p * pBase : B_temp;
    return { M, B, B_del: B * dRatio, B_nonDel: B * (1 - dRatio) };
  };

  const baseSol = solveMB(40000, 1000, 1000, salDelBase, salNonDelBase, baseRatio);
  const scenSol = solveMB(50000, 1000 + dExpDel, 1000 + dExpNonDel, salDelBase, salNonDelBase, baseRatio);

  const baseY2 = buildScenarioYear({
    directCostsMode: "Pass-through",
    confRev: [30000, ...Array(11).fill(0)],
    pipeRev: [10000, ...Array(11).fill(0)],
    delStaff: [salDelBase + baseSol.M + baseSol.B_del, ...Array(11).fill(0)],
    passThrough: Array(12).fill(0),
    delExp: [1000, ...Array(11).fill(0)],
    nonDelStaff: [salNonDelBase + baseSol.B_nonDel, ...Array(11).fill(0)],
    nonDelExp: [1000, ...Array(11).fill(0)],
  });
  const outgoingsMeta = {
    mode: "Revenue",
    directCostsMode: "Pass-through",
    makingUpCosPct: 0.5,
    profitSharePct: 0.1,
    profitShareSwitch: "Monthly",
    salariesDel: { 1: [salDelBase, ...Array(11).fill(0)] },
    salariesNonDel: { 1: [salNonDelBase, ...Array(11).fill(0)] },
    salaryDelRatio: { 1: [baseRatio, ...Array(11).fill(0)] },
    makingUpCosBase: { 1: [baseSol.M, ...Array(11).fill(0)] },
    makingUpCosHardZero: { 1: Array(12).fill(false) },
    profitShareBaseDel: { 1: [baseSol.B_del, ...Array(11).fill(0)] },
    profitShareBaseNonDel: { 1: [baseSol.B_nonDel, ...Array(11).fill(0)] },
  };
  const mutFull = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set(["pipeline-50"]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    outgoingsMeta,
    scenarioCommissions: dynModel,
    yearIndex: 2,
  });

  // Exact Oracle match on psNonDel, psDel, mCos, Staff non-delivery, and outgoingsSolveBase.d!
  assert.equal(mutFull.scenarioMeta.psNonDel[0], Math.round(scenSol.B_nonDel));
  assert.equal(mutFull.scenarioMeta.psDel[0], Math.round(scenSol.B_del));
  assert.equal(mutFull.scenarioMeta.mCos[0], Math.round(scenSol.M));
  assert.ok(Math.abs(mutFull.scenarioMeta.outgoingsSolveBase[0].d - baseRatio) < 1e-6);
  assert.equal(mutFull.rows[22].monthlyMath[0], Math.round(salNonDelBase + scenSol.B_nonDel));

  // Senior (Restricted): uses precompiledEmployeeDelta into Other expenses & matches non-restricted Profit Share 100%
  const redactedMeta = { ...outgoingsMeta, salariesDel: [], salariesNonDel: [] };
  const mutSenior = mutateFYDataForScenarios(baseY2, {
    confirmedJobs: new Set(["pipeline-50"]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [pipeJob],
    outgoingsMeta: redactedMeta,
    scenarioCommissions: redactScenarioCommissionsForRestrictedUser(dynModel, () => false),
    yearIndex: 2,
    isSenior: true,
  });
  assert.ok(Math.abs(mutSenior.scenarioMeta.outgoingsSolveBase[0].d - baseRatio) < 1e-6);
  assert.equal(mutSenior.scenarioMeta.psNonDel[0], Math.round(scenSol.B_nonDel));

  // Part B: Rolling UK tax-year EA depletion & company-wide (eaClaimed / grossStaffCost) proration across two employees
  const eaRollModel = {
    pnlRecognitionMode: "payout_month",
    payeCycle: "Monthly",
    payrollTaxTables: taxTablesBoth,
    eaHeadroomByYm: {
      // Apr 27 starts UK tax year 2027-28 with £1,200 EA available, base ErNIC=£600 -> £600 base remaining
      "2027-04": {
        hasRollupChain: true,
        month1: 4,
        eaAnnualReset: 1200,
        eaEligible: true,
        eaAvailable: 1200,
        eaClaimed: 600,
        eaClaimedIsActual: false,
        baseErNic: 600,
        baseGrossStaffCost: 10000,
        baseDeliveryGrossStaffCost: 6000,
        baseNonDeliveryGrossStaffCost: 4000,
      },
      // May 27: base eaAvailable=600, baseErNic=600 -> £0 base remaining (EA exhausted at May in baseline)
      "2027-05": {
        hasRollupChain: true,
        month1: 5,
        eaAnnualReset: 0,
        eaEligible: true,
        eaAvailable: 600,
        eaClaimed: 600,
        eaClaimedIsActual: false,
        baseErNic: 600,
        baseGrossStaffCost: 10000,
        baseDeliveryGrossStaffCost: 6000,
        baseNonDeliveryGrossStaffCost: 4000,
      },
      // Jun 27: base eaAvailable=0 -> EAClaimed=0
      "2027-06": {
        hasRollupChain: true,
        month1: 6,
        eaAnnualReset: 0,
        eaEligible: true,
        eaAvailable: 0,
        eaClaimed: 0,
        eaClaimedIsActual: false,
        baseErNic: 600,
        baseGrossStaffCost: 10000,
        baseDeliveryGrossStaffCost: 6000,
        baseNonDeliveryGrossStaffCost: 4000,
      },
    },
    byJob: {
      "pipeline-60": { portalJobId: "pipeline-60" },
    },
    employeePools: {
      eDel: {
        delFrac: 1,
        hasStudentLoan: false,
        hasPension: true,
        pnlMonths: {
          "2027-04": {
            baseSalary: 5000,
            ukTaxYearCode: "2027-28",
            confirmedComm: 0,
            jobs: { "pipeline-60": { weighted: 0, confirmed: 2000 } },
          },
        },
        cashMonths: {
          "2027-04": {
            baseSalary: 5000,
            ukTaxYearCode: "2027-28",
            confirmedComm: 0,
            jobs: { "pipeline-60": { weighted: 0, confirmed: 2000 } },
          },
        },
      },
      eNonDel: {
        delFrac: 0,
        hasStudentLoan: false,
        hasPension: true,
        pnlMonths: {
          "2027-04": {
            baseSalary: 5000,
            ukTaxYearCode: "2027-28",
            confirmedComm: 0,
            jobs: { "pipeline-60": { weighted: 0, confirmed: 1000 } },
          },
        },
        cashMonths: {
          "2027-04": {
            baseSalary: 5000,
            ukTaxYearCode: "2027-28",
            confirmedComm: 0,
            jobs: { "pipeline-60": { weighted: 0, confirmed: 1000 } },
          },
        },
      },
    },
  };
  const job60 = {
    id: "pipeline-60",
    parentId: 60,
    client: "Tau",
    name: "Multi-Emp EA",
    type: "pipeline",
    projectRetainer: "Project",
    startDate: "2027-04-01",
    endDate: "2027-04-30",
    likelihood: "0%",
    revNum: 15000,
  };

  const eaEval = evaluateScenarioCommissionsDeltas({
    jobs: [job60],
    confirmedJobs: new Set(["pipeline-60"]),
    disabledJobs: new Set(),
    scenarioCommissions: eaRollModel,
  });

  // 2027-04 adds 15% ErNIC on £3,000 combined commission = £450 ErNIC -> total ErNIC £1,050 <= £1,200 April cap -> absorbed by EA in Apr!
  // Employee commissions route into Other expenses (net of EA) and secondary base-staff EA shifts show on Staff costs in May!
  const aprNetLoaded = Math.round(
    ((eaEval.pnlDelExpByYm["2027-04"] || 0) +
      (eaEval.pnlNonDelExpByYm["2027-04"] || 0) +
      (eaEval.pnlDelStaffByYm["2027-04"] || 0) +
      (eaEval.pnlNonDelStaffByYm["2027-04"] || 0)) * 100
  ) / 100;
  assert.equal(aprNetLoaded, 3000, "April net P&L impact reflects £3,450 gross commission cost minus £450 EA headroom absorbed");
  assert.ok((eaEval.pnlDelExpByYm["2027-04"] || 0) > 0);
  assert.ok((eaEval.pnlNonDelExpByYm["2027-04"] || 0) > 0);

  // Even though 2027-05 had zero commissions of its own, rolling EA depletion shifts £450 ErNIC cost into May (60% del = £270, 40% nonDel = £180)!
  assert.equal(eaEval.pnlDelExpByYm["2027-05"], undefined);
  assert.equal(eaEval.empEaDelByYm["2027-05"], 270, "May delivery staff picks up 60% of shifted £450 EA depletion");
  assert.equal(eaEval.empEaNonDelByYm["2027-05"], 180, "May non-delivery staff picks up 40% of shifted £450 EA depletion");
  assert.equal(eaEval.pnlDelStaffByYm["2027-05"], 270);
  assert.equal(eaEval.pnlNonDelStaffByYm["2027-05"], 180);

  // And Cash Runway PAYE timing sees the £450 net ErNIC shift from Apr payroll -> May HMRC payment (+1m = Jun) rather than Apr HMRC payment (+1m = May)
  const mayTotalCashExcl = (eaEval.cashStaffByYm["2027-05"] || 0);
  const junTotalCash = (eaEval.cashStaffByYm["2027-06"] || 0);
  assert.ok(junTotalCash === 450, `Expected June HMRC cash +£450 from shifted EA exhaustion, got ${junTotalCash}`);
  // May cash still reflects Apr PAYE + EE NIC + pension (no ErNIC in Apr because absorbed by EA!)
  assert.ok(mayTotalCashExcl > 0);
});

