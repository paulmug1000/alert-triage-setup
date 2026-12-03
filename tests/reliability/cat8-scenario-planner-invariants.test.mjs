import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const {
  mutateFYDataForScenarios,
  parseMoney,
  formatMoney,
} = await import("../../services/deepDiveHelper.js");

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

function buildBaselineYear({
  mode = "Revenue",
  directCostsMode = "Contractors",
  noGrossProfitMode = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  headerMonths = [
    "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
    "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
  ],
  confRev = Array(12).fill(50000),
  pipeRev = Array(12).fill(0),
  nbRev = Array(12).fill(0),
  delStaff = Array(12).fill(20000),
  passThrough = Array(12).fill(0),
  delExp = Array(12).fill(2000),
  nonDelStaff = Array(12).fill(8000),
  nonDelExp = Array(12).fill(4000),
} = {}) {
  const isRev = String(mode).toLowerCase() !== "income";
  const isPassThrough = !isRev || directCostsMode === "Pass-through";
  const fmt = (n) => formatMoney(Math.round(n), 0, currencySymbol, thousandsSeparator);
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
  setSeries(3, isRev ? "Confirmed revenue" : "Confirmed income", confRev);
  setSeries(4, isRev ? "Pipeline revenue" : "Pipeline income", pipeRev);
  setSeries(5, isRev ? "New business to find revenue" : "New business to find income", nbRev);
  setSeries(8, isRev ? "Total revenue" : "Total income", totalRev);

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
    setPctSeries(33, isRev ? "Staff costs to revenue ratio" : "Staff costs to income ratio", totalRev.map((r, i) => (r ? nonDelStaff[i] / r : 0)));
  } else {
    setSeries(11, "Staff costs - delivery", delStaff);
    if (isPassThrough) {
      setSeries(12, isRev ? "Pass-through costs" : "Other expenses - delivery", isRev ? passThrough : delExp);
      if (isRev) {
        setSeries(13, "Other expenses - delivery", delExp);
      } else {
        rows[13].label = "Hide";
      }
    } else {
      setSeries(12, "Other expenses - delivery", delExp);
      rows[13].label = "Hide";
    }
    const totalCos = delStaff.map((v, i) => v + delExp[i] + (isRev && isPassThrough ? passThrough[i] : 0));
    setSeries(15, "Total costs of sale", totalCos);
    const gp = totalRev.map((v, i) => v - totalCos[i]);
    setSeries(17, "Gross profit", gp);
    setPctSeries(19, "Gross profit margin %", totalRev.map((r, i) => (r ? gp[i] / r : 0)));

    setSeries(22, "Staff costs - non-delivery", nonDelStaff);
    setSeries(23, "Other expenses - non-delivery", nonDelExp);
    const totalOh = nonDelStaff.map((v, i) => v + nonDelExp[i]);
    setSeries(25, "Total overheads", totalOh);
    setPctSeries(27, isRev ? "Overheads as % of revenue" : "Overheads as % of income", totalRev.map((r, i) => (r ? totalOh[i] / r : 0)));

    const op = gp.map((v, i) => v - totalOh[i]);
    setSeries(29, "Operating profit", op);
    setPctSeries(31, "Operating profit %", totalRev.map((r, i) => (r ? op[i] / r : 0)));
    setPctSeries(33, isRev ? "Staff costs to revenue ratio" : "Staff costs to income ratio", totalRev.map((r, i) => (r ? (delStaff[i] + nonDelStaff[i]) / r : 0)));
  }

  return {
    id: "year2",
    yearIndex: 2,
    fyLabel: "FY27",
    headerMonths,
    statusValues: Array(12).fill("Forecast"),
    rows,
  };
}

function assertPnLIdentities(yearData, { isNoGrossProfitMode = false, isPassThroughInRev = false, sep = "," } = {}) {
  const val = (rIdx, m) => {
    const row = yearData.rows[rIdx];
    if (!row || row.label === "Hide") return 0;
    return parseMoney(m === 12 ? row.totalVal : row.monthlyValues[m], sep);
  };

  for (let m = 0; m <= 12; m++) {
    const rev = val(3, m) + val(4, m) + val(5, m);
    assert.ok(Math.abs(val(8, m) - rev) <= 2, `Month ${m}: Total rev ${val(8, m)} != ${rev}`);
    if (isNoGrossProfitMode) {
      const out = val(22, m) + val(23, m);
      assert.ok(Math.abs(val(25, m) - out) <= 2, `Month ${m}: Total outgoings ${val(25, m)} != ${out}`);
      const op = val(8, m) - val(25, m);
      assert.ok(Math.abs(val(29, m) - op) <= 2, `Month ${m}: Operating profit ${val(29, m)} != ${op}`);
    } else {
      const cos = val(11, m) + val(12, m) + (isPassThroughInRev ? val(13, m) : 0);
      assert.ok(Math.abs(val(15, m) - cos) <= 2, `Month ${m}: Total CoS ${val(15, m)} != ${cos}`);
      const gp = val(8, m) - val(15, m);
      assert.ok(Math.abs(val(17, m) - gp) <= 2, `Month ${m}: GP ${val(17, m)} != ${gp}`);
      const oh = val(22, m) + val(23, m);
      assert.ok(Math.abs(val(25, m) - oh) <= 2, `Month ${m}: Overheads ${val(25, m)} != ${oh}`);
      const op = val(17, m) - val(25, m);
      assert.ok(Math.abs(val(29, m) - op) <= 2, `Month ${m}: OP ${val(29, m)} != ${op}`);
    }
  }
}

test("Cat8.S1: keyData absent (jobs=[], outgoingsMeta=undefined) preserves baseline Pipeline revenue", () => {
  const pipeRev = [0, 0, 0, 0, 0, 0, 0, 0, 0, 17800, 23175, 22670];
  const base = buildBaselineYear({ pipeRev });
  const mutated = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs: [],
    outgoingsMeta: undefined,
    mode: "Revenue",
    directCostsMode: "Contractors",
    yearIndex: 2,
  });

  for (let m = 0; m < 12; m++) {
    assert.equal(mutated.rows[4].monthlyValues[m], base.rows[4].monthlyValues[m]);
    assert.equal(mutated.rows[8].monthlyValues[m], base.rows[8].monthlyValues[m]);
    assert.equal(mutated.rows[29].monthlyValues[m], base.rows[29].monthlyValues[m]);
  }
  assert.equal(mutated.rows[4].totalVal, base.rows[4].totalVal);
  assert.equal(mutated.rows[8].totalVal, base.rows[8].totalVal);
});

test("Cat8.S2: keyData loaded with all pipeline jobs unchecked or confirmed snaps Pipeline revenue cleanly to £0", () => {
  const jobs = [
    {
      id: 101,
      parentId: 101,
      type: "Pipeline",
      projectRetainer: "Project",
      startDate: "2027-01-01",
      endDate: "2027-03-31",
      likelihood: "50%",
      revenue: 60000,
      directCosts: 6000,
      origBaseRev: 10000,
      origBaseIncome: 9000,
    },
  ];
  const pipeRev = [0, 0, 0, 0, 0, 0, 0, 0, 0, 10000.4, 10000.4, 10000.4];
  const base = buildBaselineYear({ pipeRev });

  const allDisabled = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set(),
    disabledJobs: new Set([101]),
    adjs: makeEmptyAdjs(),
    jobs,
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    mode: "Revenue",
    directCostsMode: "Contractors",
    yearIndex: 2,
  });
  for (const m of [9, 10, 11]) {
    assert.equal(allDisabled.rows[4].monthlyValues[m], "£0");
  }
  assert.equal(allDisabled.rows[4].totalVal, "£0");
  assertPnLIdentities(allDisabled);

  const allConfirmed = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set([101]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs,
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    mode: "Revenue",
    directCostsMode: "Contractors",
    yearIndex: 2,
  });
  for (const m of [9, 10, 11]) {
    assert.equal(allConfirmed.rows[4].monthlyValues[m], "£0");
    assert.equal(parseMoney(allConfirmed.rows[3].monthlyValues[m]), 70000);
  }
  assertPnLIdentities(allConfirmed);
});

test("Cat8.S3: Partial pipeline toggles across projects, retainers with childRetainers, and uneven splits", () => {
  const jobs = [
    {
      id: 1,
      parentId: 1,
      type: "Pipeline",
      projectRetainer: "Project",
      startDate: "2027-01-01",
      endDate: "2027-02-28",
      likelihood: "50%",
      revenue: 20000,
      directCosts: 0,
      origBaseRev: 5000,
      origBaseIncome: 5000,
    },
    {
      id: 2,
      parentId: 2,
      type: "Pipeline",
      projectRetainer: "Retainer",
      startDate: "2027-01-01",
      endDate: "2027-03-31",
      likelihood: "50%",
      revenue: 4000,
      directCosts: 0,
      childRetainers: [
        { startMonth: "2027-01-01", endMonth: "2027-02-28", revPm: 6000, dcPm: 0, incPm: 6000 },
      ],
    },
    {
      id: 3,
      parentId: 3,
      type: "Pipeline",
      projectRetainer: "Project",
      startDate: "2027-01-01",
      endDate: "2027-03-31",
      likelihood: "50%",
      hasSplit: "true",
      splitStr: "jan-27: 8000, feb-27: 4000, mar-27: 2000",
      totalAmount: 14000,
      totalDC: 0,
    },
  ];

  // Expected weighted pipe: Jan = 5000 + 3000 + 4000 = 12000; Feb = 5000 + 3000 + 2000 = 10000; Mar = 0 + 2000 + 1000 = 3000
  const pipeRev = [0, 0, 0, 0, 0, 0, 0, 0, 0, 12000, 10000, 3000];
  const base = buildBaselineYear({ pipeRev });

  // Confirm job 2 (retainer), disable job 3 (split), leave job 1 in pipeline
  const res = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set([2]),
    disabledJobs: new Set([3]),
    adjs: makeEmptyAdjs(),
    jobs,
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    splitEnabled: true,
    mode: "Revenue",
    directCostsMode: "Contractors",
    yearIndex: 2,
  });

  // Confirmed added: job 2 gross (Jan 6000, Feb 6000, Mar 4000)
  assert.equal(parseMoney(res.rows[3].monthlyValues[9]), 56000);
  assert.equal(parseMoney(res.rows[3].monthlyValues[10]), 56000);
  assert.equal(parseMoney(res.rows[3].monthlyValues[11]), 54000);

  // Remaining pipeline: only job 1 (Jan 5000, Feb 5000, Mar 0)
  assert.equal(parseMoney(res.rows[4].monthlyValues[9]), 5000);
  assert.equal(parseMoney(res.rows[4].monthlyValues[10]), 5000);
  assert.equal(parseMoney(res.rows[4].monthlyValues[11]), 0);
  assertPnLIdentities(res);
});

test("Cat8.S4: Eleven-style 50% Making up CoS absorbs part of +£5,000 delivery staff cost", () => {
  // Jan 27: Total Rev = 72,631, Target CoS (50%) = 36,315.4, Base Del Staff (excl M=2149.9) = 31,497.1, Del Exp = 2,668.4 -> BaseM = 2,149.9
  // Feb 27: Total Rev = 65,852, Target CoS (50%) = 32,925.9, Base Del Staff (excl M=2121.0) = 30,297.1, Del Exp = 507.8 -> BaseM = 2,121.0
  // Mar 27: Total Rev = 53,159, Target CoS (50%) = 26,579.6, Base Del Staff = 27,080.4, Del Exp = 507.8 -> BaseM = 0
  const confRev = Array(12).fill(50000);
  confRev[9] = 54831;
  confRev[10] = 42677;
  confRev[11] = 30489;
  const pipeRev = Array(12).fill(0);
  pipeRev[9] = 17800;
  pipeRev[10] = 23175;
  pipeRev[11] = 22670;
  const delStaff = Array(12).fill(25000);
  delStaff[9] = 33647;
  delStaff[10] = 32418;
  delStaff[11] = 27080;
  const delExp = Array(12).fill(2000);
  delExp[9] = 2668;
  delExp[10] = 508;
  delExp[11] = 508;

  const base = buildBaselineYear({ confRev, pipeRev, delStaff, delExp });
  const adjs = makeEmptyAdjs();
  adjs.delStaff[9] = 5000;
  adjs.delStaff[10] = 5000;
  adjs.delStaff[11] = 5000;

  const outgoingsMeta = {
    makingUpCosPct: 0.5,
    profitShareSwitch: "None",
    profitSharePct: 0,
    salariesDel: [Array(12).fill(18000), Array(12).fill(18000), Array(12).fill(18000)],
    salariesNonDel: [Array(12).fill(1142), Array(12).fill(1142), Array(12).fill(1142)],
    makingUpCosBase: [Array(12).fill(0), [0, 0, 0, 0, 0, 0, 0, 0, 0, 2150, 2121, 0], Array(12).fill(0)],
    makingUpCosHardZero: [Array(12).fill(false), Array(12).fill(false), Array(12).fill(false)],
    profitShareBaseDel: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
    profitShareBaseNonDel: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
  };

  const res = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs,
    jobs: [],
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Contractors",
    profitShareSwitch: "None",
    profitSharePct: 0,
    yearIndex: 2,
  });

  // Net increases: Jan +2850 -> 36497, Feb +2879 -> 35297, Mar +5000 -> 32080
  assert.equal(parseMoney(res.rows[11].monthlyValues[9]), 36497);
  assert.equal(parseMoney(res.rows[11].monthlyValues[10]), 35297);
  assert.equal(parseMoney(res.rows[11].monthlyValues[11]), 32080);
  assert.equal(res.scenarioMeta.mCos[9], 0);
  assert.equal(res.scenarioMeta.mCos[10], 0);
  assert.equal(res.scenarioMeta.mCos[11], 0);
  assertPnLIdentities(res);
});

test("Cat8.S5: Ayefour-style Income + Pass-through + 50% Making up CoS + 10% Monthly Profit Share + NB toggle", () => {
  const confRev = Array(12).fill(40000);
  const pipeRev = Array(12).fill(5000);
  const nbRev = Array(12).fill(10000);
  // Base with 50% M and 10% PS in month 9:
  // trueBaseCos = 18000 (delStaff excl M,PS) + 2000 (delExp) = 20000
  // nonDel = 8000 + 4000 = 12000
  // totalRev = 55000, targetCos = 27500, d = 0.75, p = 0.1
  // pBase = 55000 - 20000 - 12000 = 23000
  // B = 0.1 * (23000 - 27500 + 20000) / (1 - 0.075) = 1550 / 0.925 = 1675.6757
  // M = 27500 - 20000 - 1675.6757 * 0.75 = 6243.2432
  const d = 0.75;
  const B0 = 1550 / 0.925;
  const M0 = 7500 - B0 * d;
  const delStaff = Array(12).fill(18000 + M0 + B0 * d);
  const nonDelStaff = Array(12).fill(8000 + B0 * (1 - d));

  const base = buildBaselineYear({
    mode: "Income",
    directCostsMode: "Pass-through",
    confRev,
    pipeRev,
    nbRev,
    delStaff,
    delExp: Array(12).fill(2000),
    nonDelStaff,
    nonDelExp: Array(12).fill(4000),
  });

  const adjs = makeEmptyAdjs();
  adjs.nbChecked[9] = false; // Uncheck NB to find in Jan 27 (-10,000 income)
  adjs.delStaff[10] = 3000;

  const outgoingsMeta = {
    makingUpCosPct: 0.5,
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    salariesDel: [Array(12).fill(15000), Array(12).fill(15000), Array(12).fill(15000)],
    salariesNonDel: [Array(12).fill(5000), Array(12).fill(5000), Array(12).fill(5000)],
    makingUpCosBase: [Array(12).fill(M0), Array(12).fill(M0), Array(12).fill(M0)],
    makingUpCosHardZero: [Array(12).fill(false), Array(12).fill(false), Array(12).fill(false)],
    profitShareBaseDel: [Array(12).fill(B0 * d), Array(12).fill(B0 * d), Array(12).fill(B0 * d)],
    profitShareBaseNonDel: [Array(12).fill(B0 * (1 - d)), Array(12).fill(B0 * (1 - d)), Array(12).fill(B0 * (1 - d))],
  };

  const res = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs,
    jobs: [{ id: 1, parentId: 1, type: "Pipeline", startDate: "2026-04-01", endDate: "2027-03-31", likelihood: "50%", revenue: 120000, directCosts: 0 }],
    outgoingsMeta,
    mode: "Income",
    directCostsMode: "Pass-through",
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    splitEnabled: true,
    yearIndex: 2,
  });

  assert.equal(parseMoney(res.rows[5].monthlyValues[9]), 0);
  assert.equal(parseMoney(res.rows[8].monthlyValues[9]), 45000);
  // Month 9 (NB unchecked -> totalRev drops by 10,000): Target CoS drops from 27,500 to 22,500 -> both M and B shrink
  assert.ok(res.scenarioMeta.mCos[9] < Math.round(M0));
  assert.ok(res.scenarioMeta.psDel[9] < Math.round(B0 * d));
  // Month 10 (+3,000 delStaff while M > 0): M absorbs the 3,000, leaving Target CoS and Profit Share B invariant
  assert.equal(res.scenarioMeta.mCos[10], Math.round(M0) - 3000);
  assert.equal(res.scenarioMeta.psDel[10], Math.round(B0 * d));
  assertPnLIdentities(res, { isPassThroughInRev: false });
});

test("Cat8.S6: Revenue + Pass-through mode routes pipeline & NB direct costs to Row 12 and delExp to Row 13", () => {
  const jobs = [
    {
      id: 77,
      parentId: 77,
      type: "Pipeline",
      projectRetainer: "Project",
      startDate: "2027-01-01",
      endDate: "2027-01-31",
      likelihood: "50%",
      revenue: 10000,
      directCosts: 4000,
      origBaseRev: 5000,
      origBaseIncome: 3000,
    },
  ];
  const pipeRev = [0, 0, 0, 0, 0, 0, 0, 0, 0, 5000, 0, 0];
  const nbRev = [0, 0, 0, 0, 0, 0, 0, 0, 0, 4000, 0, 0];
  const passThrough = [0, 0, 0, 0, 0, 0, 0, 0, 0, 3500, 0, 0]; // 2000 pipeline DC + 1500 NB DC
  const base = buildBaselineYear({
    mode: "Revenue",
    directCostsMode: "Pass-through",
    pipeRev,
    nbRev,
    passThrough,
  });

  const adjs = makeEmptyAdjs();
  adjs.nbChecked[9] = false; // Removes NB 4000 rev and 1500 NB DC
  adjs.delExp[9] = 800; // Should go to Row 13

  const res = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set(),
    disabledJobs: new Set([77]), // Removes 5000 pipe rev and 2000 pipe DC
    adjs,
    jobs,
    nbtofind: { directCosts: { y2: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1500, 0, 0] } },
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 2,
  });

  assert.equal(parseMoney(res.rows[4].monthlyValues[9]), 0);
  assert.equal(parseMoney(res.rows[5].monthlyValues[9]), 0);
  assert.equal(parseMoney(res.rows[12].monthlyValues[9]), 0); // Pass-through reduced by 2000 + 1500 = 0
  assert.equal(parseMoney(res.rows[13].monthlyValues[9]), 2800); // Other expenses - delivery = 2000 + 800
  assertPnLIdentities(res, { isPassThroughInRev: true });
});

test("Cat8.S7: Profit Share without Making up CoS splits profit share proportionally by salaries ratio", () => {
  // Thrive Recruitment Marketing style: makingUpCosPct = 0, profitSharePct = 0.1, Monthly
  // d = 12000 / (12000 + 8000) = 0.6
  // Base pBase = 50000 - (20000 + 2000 + 8000 + 4000) = 16000 -> B0 = 1600, B0_del = 960, B0_nonDel = 640
  const base = buildBaselineYear({
    confRev: Array(12).fill(50000),
    delStaff: Array(12).fill(20960),
    delExp: Array(12).fill(2000),
    nonDelStaff: Array(12).fill(8640),
    nonDelExp: Array(12).fill(4000),
  });
  const adjs = makeEmptyAdjs();
  adjs.rev[0] = 10000; // Increases pBase by 10,000 -> B rises by 1,000 (+600 del, +400 non-del)

  const outgoingsMeta = {
    makingUpCosPct: 0,
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    salariesDel: [Array(12).fill(12000), Array(12).fill(12000), Array(12).fill(12000)],
    salariesNonDel: [Array(12).fill(8000), Array(12).fill(8000), Array(12).fill(8000)],
    makingUpCosBase: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
    makingUpCosHardZero: [Array(12).fill(false), Array(12).fill(false), Array(12).fill(false)],
    profitShareBaseDel: [Array(12).fill(960), Array(12).fill(960), Array(12).fill(960)],
    profitShareBaseNonDel: [Array(12).fill(640), Array(12).fill(640), Array(12).fill(640)],
  };

  const res = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs,
    jobs: [],
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Contractors",
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    yearIndex: 2,
  });

  assert.equal(res.scenarioMeta.psDel[0], 1560);
  assert.equal(res.scenarioMeta.psNonDel[0], 1040);
  assert.equal(parseMoney(res.rows[11].monthlyValues[0]), 21560);
  assert.equal(parseMoney(res.rows[22].monthlyValues[0]), 9040);
  assertPnLIdentities(res);
});

test("Cat8.S8: Zero salaries with Monthly Profit Share produces zero profit share and zero NaN", () => {
  // The Anteroom style: 0 salaries
  const base = buildBaselineYear({
    confRev: Array(12).fill(30000),
    delStaff: Array(12).fill(0),
    delExp: Array(12).fill(1000),
    nonDelStaff: Array(12).fill(0),
    nonDelExp: Array(12).fill(2000),
  });
  const adjs = makeEmptyAdjs();
  adjs.rev[0] = 5000;

  const outgoingsMeta = {
    makingUpCosPct: 0,
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    salariesDel: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
    salariesNonDel: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
    makingUpCosBase: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
    makingUpCosHardZero: [Array(12).fill(false), Array(12).fill(false), Array(12).fill(false)],
    profitShareBaseDel: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
    profitShareBaseNonDel: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
  };

  const res = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs,
    jobs: [],
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Contractors",
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    yearIndex: 2,
  });

  assert.equal(res.scenarioMeta.psDel[0], 0);
  assert.equal(res.scenarioMeta.psNonDel[0], 0);
  assert.equal(parseMoney(res.rows[8].monthlyValues[0]), 35000);
  assert.equal(parseMoney(res.rows[29].monthlyValues[0]), 32000);
  assert.ok(!JSON.stringify(res.rows).includes("NaN"));
  assertPnLIdentities(res);
});

test("Cat8.S9: No Gross Profit mode rolls staff and expense adjustments into Outgoings (Rows 22, 23, 25, 29)", () => {
  const base = buildBaselineYear({
    noGrossProfitMode: true,
    confRev: Array(12).fill(40000),
    nonDelStaff: Array(12).fill(15000),
    nonDelExp: Array(12).fill(5000),
  });
  const adjs = makeEmptyAdjs();
  adjs.delStaff[0] = 2000;
  adjs.nonDelStaff[0] = 1000;
  adjs.delExp[0] = 500;
  adjs.nonDelExp[0] = 300;

  const res = mutateFYDataForScenarios(base, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs,
    jobs: [],
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    mode: "Revenue",
    directCostsMode: "Contractors",
    yearIndex: 2,
  });

  assert.equal(parseMoney(res.rows[22].monthlyValues[0]), 18000); // 15000 + 2000 + 1000
  assert.equal(parseMoney(res.rows[23].monthlyValues[0]), 5800);  // 5000 + 500 + 300
  assert.equal(parseMoney(res.rows[25].monthlyValues[0]), 23800);
  assert.equal(parseMoney(res.rows[29].monthlyValues[0]), 16200);
  assertPnLIdentities(res, { isNoGrossProfitMode: true });
});

test("Cat8.S10: Senior (Restricted) redaction uses precomputed salaryDelRatio for identical profit share split", () => {
  const base = buildBaselineYear({
    confRev: Array(12).fill(50000),
    delStaff: Array(12).fill(20960),
    delExp: Array(12).fill(2000),
    nonDelStaff: Array(12).fill(8640),
    nonDelExp: Array(12).fill(4000),
  });
  const adjs = makeEmptyAdjs();
  adjs.rev[0] = 10000;

  const commonMeta = {
    makingUpCosPct: 0,
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    makingUpCosBase: [Array(12).fill(0), Array(12).fill(0), Array(12).fill(0)],
    makingUpCosHardZero: [Array(12).fill(false), Array(12).fill(false), Array(12).fill(false)],
    profitShareBaseDel: [Array(12).fill(960), Array(12).fill(960), Array(12).fill(960)],
    profitShareBaseNonDel: [Array(12).fill(640), Array(12).fill(640), Array(12).fill(640)],
    salaryDelRatio: [Array(12).fill(0.6), Array(12).fill(0.6), Array(12).fill(0.6)],
  };

  const unrestricted = mutateFYDataForScenarios(base, {
    adjs,
    outgoingsMeta: {
      ...commonMeta,
      salariesDel: [Array(12).fill(12000), Array(12).fill(12000), Array(12).fill(12000)],
      salariesNonDel: [Array(12).fill(8000), Array(12).fill(8000), Array(12).fill(8000)],
    },
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    yearIndex: 2,
  });

  const restricted = mutateFYDataForScenarios(base, {
    adjs,
    outgoingsMeta: {
      ...commonMeta,
      salariesDel: [],
      salariesNonDel: [],
    },
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    yearIndex: 2,
  });

  assert.equal(restricted.scenarioMeta.psDel[0], unrestricted.scenarioMeta.psDel[0]);
  assert.equal(restricted.scenarioMeta.psNonDel[0], unrestricted.scenarioMeta.psNonDel[0]);
  assert.equal(restricted.rows[11].monthlyValues[0], unrestricted.rows[11].monthlyValues[0]);
  assert.equal(restricted.rows[22].monthlyValues[0], unrestricted.rows[22].monthlyValues[0]);
});

test("Cat8.S11: European currency formatting (€ + '.' separator) parses and formats accurately", () => {
  const base = buildBaselineYear({
    currencySymbol: "€",
    thousandsSeparator: ".",
    confRev: Array(12).fill(45000),
    delStaff: Array(12).fill(15000),
    delExp: Array(12).fill(2000),
    nonDelStaff: Array(12).fill(5000),
    nonDelExp: Array(12).fill(3000),
  });
  const adjs = makeEmptyAdjs();
  adjs.rev[0] = parseMoney("5.000", ".");
  adjs.delStaff[0] = parseMoney("2.500", ".");

  const res = mutateFYDataForScenarios(base, {
    adjs,
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    currencySymbol: "€",
    thousandsSeparator: ".",
    yearIndex: 2,
  });

  assert.equal(res.rows[3].monthlyValues[0], "€50.000");
  assert.equal(res.rows[11].monthlyValues[0], "€17.500");
  assert.equal(res.rows[17].monthlyValues[0], "€30.500");
  assertPnLIdentities(res, { sep: "." });
});

test("Cat8.S12: Historical Year 0 stays untouched read-only with zeroed scenarioMeta", () => {
  const base = buildBaselineYear({ confRev: Array(12).fill(35000) });
  base.id = "hist";
  base.yearIndex = 0;
  const adjs = makeEmptyAdjs();
  adjs.delStaff[0] = 9999;

  const res = mutateFYDataForScenarios(base, {
    adjs,
    outgoingsMeta: { makingUpCosPct: 0.5 },
    yearIndex: 0,
  });

  assert.deepEqual(res.rows, base.rows);
  assert.deepEqual(res.scenarioMeta.adjDelStaff, Array(12).fill(0));
  assert.deepEqual(res.scenarioMeta.mCos, Array(12).fill(0));
});

test("Cat8.S13: Source contracts enforce ScenariosView readiness gate and portal/index.jsx loading promotion", () => {
  const scenariosSrc = fs.readFileSync(
    path.resolve(process.cwd(), "components/portal/ScenariosView.jsx"),
    "utf8"
  );
  assert.match(scenariosSrc, /const isScenarioDataReady = Boolean\(keyData\);/);
  assert.match(scenariosSrc, /if \(isYear0 \|\| !isScenarioDataReady\) return activeYear;/);
  assert.match(scenariosSrc, /disabled=\{!isScenarioDataReady\}/);
  assert.match(scenariosSrc, /Loading scenario data\.\.\./);

  const portalSrc = fs.readFileSync(
    path.resolve(process.cwd(), "pages/portal/index.jsx"),
    "utf8"
  );
  assert.match(portalSrc, /const keyDataLoadingVisibleRef = useRef\(false\);/);
  assert.match(portalSrc, /if \(!isSilent\) \{\s*keyDataLoadingVisibleRef\.current = true;\s*setLoadingKeyData\(true\);\s*setKeyDataError\(null\);\s*\}/);
  assert.match(portalSrc, /!keyData && !loadingKeyData && !keyDataError/);
});
