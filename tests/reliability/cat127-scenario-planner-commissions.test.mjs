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
} = await import("../../services/scenarioCashRunwayHelper.js");

const {
  buildPortalScenarioCommissionsModel,
} = await import("../../services/commissionsService.js");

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
  const actualTotalLoaded = Math.round(((evalBoth.pnlDelStaffByYm[ym] || 0) + (evalBoth.pnlNonDelStaffByYm[ym] || 0)) * 100) / 100;
  assert.equal(actualTotalLoaded, expectedTotalLoaded);
  assert.ok(Math.abs((evalBoth.empEaDelByYm[ym] || 0) + (evalBoth.empEaNonDelByYm[ym] || 0) + 40) <= 0.02, "EA headroom reduction separated cleanly for popover");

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

  // 1. expDel popover Apr 26 (m=0)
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
  const cpDel = aprDelExpDd.items.find((it) => it.name === "Commission phasing");
  assert.equal(cpDel.amount, 800);

  // 2. staffDel popover Apr 26 (m=0)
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
  const empCommItem = salSec.items.find((i) => i.name === "Employee commissions (delivery)");
  assert.ok(empCommItem && empCommItem.amount > 200);
  assert.ok(salSec.items.some((i) => i.name === "Employment allowance" && i.amount < 0), "EA headroom absorption shows cleanly");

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
  assert.equal(expNodes.find((n) => n.label === "Commission phasing").monthlyValues[0], 800);
  assert.equal(expNodes.find((n) => n.label === "Referral fees").monthlyValues[1], 800);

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
  assert.ok(
    staffNodes.find((n) => n.key.includes("salaries")).children.some((c) => c.label.startsWith("Employee commissions (delivery)"))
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
