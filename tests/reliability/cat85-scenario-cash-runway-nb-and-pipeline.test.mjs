import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const {
  mutateFYDataForScenarios,
  formatMoney,
} = await import("../../services/deepDiveHelper.js");

const {
  computeScenarioCashRunway,
} = await import("../../services/scenarioCashRunwayHelper.js");

const {
  sanitizeScenarioConfigInput,
  redactScenarioRowForUser,
} = await import("../../services/portalScenariosService.js");

function makeMonths(startYear) {
  return ["Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb", "Mar"].map((m, idx) => {
    const yr = idx >= 9 ? startYear + 1 : startYear;
    return `${m} ${String(yr).slice(-2)}`;
  });
}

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

function buildForecastYear({
  yIdx = 1,
  startYear = 2026,
  mode = "Revenue",
  directCostsMode = "Pass-through",
  noGrossProfitMode = false,
  statuses = Array(12).fill("Forecast"),
  confRev = Array(12).fill(50000),
  pipeRev = Array(12).fill(0),
  nbRev = Array(12).fill(0),
  delStaff = Array(12).fill(15000),
  passThrough = Array(12).fill(0),
  delExp = Array(12).fill(2000),
  nonDelStaff = Array(12).fill(8000),
  nonDelExp = Array(12).fill(3000),
} = {}) {
  const isRev = String(mode).toLowerCase() !== "income";
  const isPassThrough = !isRev || directCostsMode === "Pass-through";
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
    id: `year${yIdx}`,
    yearIndex: yIdx,
    fyLabel: `FY${String(startYear + 1).slice(-2)}`,
    headerMonths: makeMonths(startYear),
    monthStatuses: statuses,
    rows,
  };
}

function buildCashData(y1, y2, startingCash = 100000) {
  const allMonths = [...y1.headerMonths, ...y2.headerMonths];
  const makeSection = () => [
    { label: "Opening bank balance", allRawValues: new Array(allMonths.length).fill(startingCash) },
    { label: "Net cash movement", allRawValues: new Array(allMonths.length).fill(0) },
    { label: "Closing bank balance", allRawValues: new Array(allMonths.length).fill(startingCash) },
  ];
  return {
    allMonths,
    excludingPipeline: makeSection(),
    includingPipeline: makeSection(),
  };
}

const TAX_KEY_DATA = {
  taxMeta: {
    vatRate: 0.2,
    vatLagMonths: 1,
    vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    corpTaxRate: 0.25,
    corpTaxPaymentMonthOffset: 9,
  },
};

test("Cat85 (1): NB to find default OFF (includeNbInCash=false) yields zero cash delta across Revenue PT, Revenue Contractors, and Income modes", () => {
  const nbRev = new Array(12).fill(30000);
  const nbDc = new Array(12).fill(10000);
  const nbCheckedUnchecked = new Array(12).fill(false);

  for (const cfg of [
    { mode: "Revenue", directCostsMode: "Pass-through", passThrough: nbDc, directCostsAsContractors: Array(12).fill(0) },
    { mode: "Revenue", directCostsMode: "Contractors", passThrough: Array(12).fill(0), directCostsAsContractors: nbDc },
    { mode: "Income", directCostsMode: "Pass-through", passThrough: Array(12).fill(0), directCostsAsContractors: Array(12).fill(0) },
  ]) {
    const y1 = buildForecastYear({
      yIdx: 1,
      startYear: 2026,
      mode: cfg.mode,
      directCostsMode: cfg.directCostsMode,
      nbRev,
      passThrough: cfg.passThrough,
    });
    const y2 = buildForecastYear({ yIdx: 2, startYear: 2027, mode: cfg.mode, directCostsMode: cfg.directCostsMode });
    const nbtofind = cfg.mode === "Revenue" ? { directCosts: { y1: nbDc, y2: Array(12).fill(0) } } : {};
    const outgoingsMeta = {
      makingUpCosPct: 0,
      profitShareSwitch: "None",
      profitSharePct: 0,
      directCostsAsContractors: [cfg.directCostsAsContractors, Array(12).fill(0)],
    };

    const mutY1 = mutateFYDataForScenarios(y1, {
      adjs: makeEmptyAdjs(nbCheckedUnchecked),
      outgoingsMeta,
      nbtofind,
      mode: cfg.mode,
      directCostsMode: cfg.directCostsMode,
      yearIndex: 1,
    });
    const mutY2 = mutateFYDataForScenarios(y2, {
      adjs: makeEmptyAdjs(),
      outgoingsMeta,
      nbtofind,
      mode: cfg.mode,
      directCostsMode: cfg.directCostsMode,
      yearIndex: 2,
    });

    const runway = computeScenarioCashRunway({
      years: [y1, y2],
      mutatedYearsByIdx: { 0: mutY1, 1: mutY2 },
      cashData: buildCashData(y1, y2, 100000),
      keyData: TAX_KEY_DATA,
      revCashLagMonths: 1,
      includePipeline: true,
      includeNbInCash: false,
    });

    for (const m of runway.months) {
      assert.equal(m.revCashInDelta, 0, `${cfg.mode}/${cfg.directCostsMode} ${m.label} revCashInDelta`);
      assert.equal(m.staffCashOutDelta, 0, `${cfg.mode}/${cfg.directCostsMode} ${m.label} staffCashOutDelta`);
      assert.equal(m.expCashOutDelta, 0, `${cfg.mode}/${cfg.directCostsMode} ${m.label} expCashOutDelta`);
      assert.equal(m.vatCashDelta, 0, `${cfg.mode}/${cfg.directCostsMode} ${m.label} vatCashDelta`);
      assert.equal(m.corpTaxCashDelta, 0, `${cfg.mode}/${cfg.directCostsMode} ${m.label} corpTaxCashDelta`);
      assert.equal(m.scenarioClosing, m.baselineClosing, `${cfg.mode}/${cfg.directCostsMode} ${m.label} closing`);
    }
  }
});

test("Cat85 (2): NB to find opt-in ON (includeNbInCash=true) adds checked NB rev/DC/VAT/CT, locks Actuals, and unticking all returns to baseline", () => {
  // Apr 26 is Actual (m=0); May 26 (m=1) & Jun 26 (m=2) are Forecast with NB rev=10,000, NB DC=4,000
  const nbRev = [10000, 10000, 10000, ...new Array(9).fill(0)];
  const nbDc = [4000, 4000, 4000, ...new Array(9).fill(0)];
  const statuses = ["Actual", ...new Array(11).fill("Forecast")];

  // Baseline OP = 50,000 + 10,000 - (15,000 + 4,000 + 2,000 + 8,000 + 3,000) = 28,000 in m=0..2, and 22,000 in m=3..11
  const y1 = buildForecastYear({
    yIdx: 1,
    startYear: 2026,
    statuses,
    nbRev,
    passThrough: nbDc,
  });
  const y2 = buildForecastYear({ yIdx: 2, startYear: 2027 });
  const nbtofind = { directCosts: { y1: nbDc, y2: Array(12).fill(0) } };
  const outgoingsMeta = { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 };

  const mutY1All = mutateFYDataForScenarios(y1, {
    adjs: makeEmptyAdjs(Array(12).fill(true)),
    outgoingsMeta,
    nbtofind,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 1,
  });
  const mutY2 = mutateFYDataForScenarios(y2, {
    adjs: makeEmptyAdjs(Array(12).fill(true)),
    outgoingsMeta,
    nbtofind,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 2,
  });

  const runwayAll = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1All, 1: mutY2 },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: true,
    includeNbInCash: true,
  });

  // Apr 26 (m=0) is Actual: cashDelta === 0
  assert.equal(runwayAll.months[0].isActual, true);
  assert.equal(runwayAll.months[0].cashDelta, 0);
  assert.equal(runwayAll.months[0].scenarioClosing, 100000);

  // May 26 (m=1): DC out = 4000 * 1.2 = 4800, rev lagged to Jun
  assert.equal(runwayAll.months[1].revCashInDelta, 0);
  assert.equal(runwayAll.months[1].expCashOutDelta, 4800);

  // Jun 26 (m=2): May's NB rev arrives (10000 * 1.2 = 12000), Jun's NB DC out = 4800
  assert.equal(runwayAll.months[2].revCashInDelta, 12000);
  assert.equal(runwayAll.months[2].expCashOutDelta, 4800);

  // Jul 26 (m=3): Jun's NB rev arrives (12000), Q1 VAT settlement for May+Jun = -((2000-800)*2) = -2400
  assert.equal(runwayAll.months[3].revCashInDelta, 12000);
  assert.equal(runwayAll.months[3].vatCashDelta, -2400);

  // Y1 Month-9 CT (Dec 27, index 20): incremental FY1 OP = (10000 - 4000) * 2 forecast months = 12000 => CT = -3000
  assert.equal(runwayAll.months[20].corpTaxCashDelta, -3000);

  // Unticking May (m=1) removes May's NB rev & DC, keeping only Jun (m=2)
  const nbCheckedNoMay = Array(12).fill(true);
  nbCheckedNoMay[1] = false;
  const mutY1NoMay = mutateFYDataForScenarios(y1, {
    adjs: makeEmptyAdjs(nbCheckedNoMay),
    outgoingsMeta,
    nbtofind,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 1,
  });
  const runwayNoMay = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1NoMay, 1: mutY2 },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: true,
    includeNbInCash: true,
  });
  assert.equal(runwayNoMay.months[1].expCashOutDelta, 0);
  assert.equal(runwayNoMay.months[2].revCashInDelta, 0);
  assert.equal(runwayNoMay.months[2].expCashOutDelta, 4800);
  assert.equal(runwayNoMay.months[3].revCashInDelta, 12000);
  assert.equal(runwayNoMay.months[3].vatCashDelta, -1200);
  assert.equal(runwayNoMay.months[20].corpTaxCashDelta, -1500);

  // Unticking all NB months returns every month to exact baseline closing (0 delta)
  const mutY1None = mutateFYDataForScenarios(y1, {
    adjs: makeEmptyAdjs(Array(12).fill(false)),
    outgoingsMeta,
    nbtofind,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 1,
  });
  const runwayNone = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1None, 1: mutY2 },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: true,
    includeNbInCash: true,
  });
  for (const m of runwayNone.months) {
    assert.equal(m.cashDelta, 0);
    assert.equal(m.scenarioClosing, m.baselineClosing);
  }
});

test("Cat85 (3 & 4): Pipeline toggle math aligns with includePipeline=false (excl. pipeline) and includePipeline=true (incl. pipeline)", () => {
  // Single 50% pipeline retainer in May 26 (m=1): £20,000 gross / £10,000 weighted rev, £6,000 gross / £3,000 weighted DC
  const jobs = [
    {
      id: "pipe-job-1",
      parentId: 1,
      type: "Pipeline",
      projectRetainer: "Retainer",
      startDate: "2026-05-01",
      endDate: "2026-05-31",
      likelihood: "50%",
      revenue: 20000,
      directCosts: 6000,
      childRetainers: [
        { startMonth: "2026-05-01", endMonth: "2026-05-31", revPm: 20000, dcPm: 6000, incPm: 14000 },
      ],
    },
  ];
  const pipeRev = [0, 10000, ...new Array(10).fill(0)];
  const passThrough = [0, 3000, ...new Array(10).fill(0)];
  const y1 = buildForecastYear({ yIdx: 1, startYear: 2026, pipeRev, passThrough });
  const y2 = buildForecastYear({ yIdx: 2, startYear: 2027 });
  const outgoingsMeta = { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 };

  // A) Disabling the pipeline job
  const mutY1Disabled = mutateFYDataForScenarios(y1, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(["pipe-job-1"]),
    adjs: makeEmptyAdjs(),
    jobs,
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 1,
  });
  const mutY2Clean = mutateFYDataForScenarios(y2, {
    adjs: makeEmptyAdjs(),
    jobs,
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 2,
  });

  // Under includePipeline=false (baseline has £0 pipeline): disabling produces £0 cash delta
  const exclDisabled = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1Disabled, 1: mutY2Clean },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: false,
  });
  for (const m of exclDisabled.months) {
    assert.equal(m.cashDelta, 0);
    assert.equal(m.scenarioClosing, m.baselineClosing);
  }

  // Under includePipeline=true (baseline has £10k rev / £3k DC): disabling subtracts weighted £10k*1.2 rev and £3k*1.2 DC
  const inclDisabled = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1Disabled, 1: mutY2Clean },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: true,
  });
  assert.equal(inclDisabled.months[1].expCashOutDelta, -3600);
  assert.equal(inclDisabled.months[2].revCashInDelta, -12000);

  // B) Confirming the pipeline job
  const mutY1Confirmed = mutateFYDataForScenarios(y1, {
    confirmedJobs: new Set(["pipe-job-1"]),
    disabledJobs: new Set(),
    adjs: makeEmptyAdjs(),
    jobs,
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 1,
  });

  // Under includePipeline=false: confirming adds 100% gross (£20k*1.2=24k rev lagged, £6k*1.2=7.2k DC same month, +VAT, +CT on £14k)
  const exclConfirmed = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1Confirmed, 1: mutY2Clean },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: false,
  });
  assert.equal(exclConfirmed.months[1].expCashOutDelta, 7200);
  assert.equal(exclConfirmed.months[2].revCashInDelta, 24000);
  assert.equal(exclConfirmed.months[3].vatCashDelta, -2800); // -((4000 - 1200))
  assert.equal(exclConfirmed.months[20].corpTaxCashDelta, -3500); // -(14000 * 0.25)

  // Under includePipeline=true: confirming adds only the uplift (gross - weighted = +£10k rev, +£3k DC)
  const inclConfirmed = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1Confirmed, 1: mutY2Clean },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: true,
  });
  assert.equal(inclConfirmed.months[1].expCashOutDelta, 3600);
  assert.equal(inclConfirmed.months[2].revCashInDelta, 12000);
  assert.equal(inclConfirmed.months[3].vatCashDelta, -1400);
  assert.equal(inclConfirmed.months[20].corpTaxCashDelta, -1750);
});

test("Cat85 (5): Profit Share & Making up CoS isolate from unticked NB when includeNbInCash=false and solve strictly on cash-included edits", () => {
  const nbRev = new Array(12).fill(20000);
  const y1 = buildForecastYear({
    yIdx: 1,
    startYear: 2026,
    confRev: Array(12).fill(40000),
    nbRev,
    delStaff: Array(12).fill(20000),
    delExp: Array(12).fill(2000),
    nonDelStaff: Array(12).fill(10000),
    nonDelExp: Array(12).fill(3000),
  });
  const y2 = buildForecastYear({ yIdx: 2, startYear: 2027 });

  // Baseline total rev = 60,000; CoS = 22,000; M_tgt = 0.5 (target CoS 30,000); PS = 10%
  // Solve baseline M & PS identically so baseM/basePS match Outgoings
  const outgoingsMeta = {
    makingUpCosPct: 0.5,
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    salariesDel: [Array(12).fill(12000), Array(12).fill(12000)],
    salariesNonDel: [Array(12).fill(8000), Array(12).fill(8000)],
    makingUpCosBase: [Array(12).fill(7000), Array(12).fill(0)],
    profitShareBaseDel: [Array(12).fill(1500), Array(12).fill(0)],
    profitShareBaseNonDel: [Array(12).fill(1000), Array(12).fill(0)],
  };

  // A) Unticking NB alone while includeNbInCash=false => zero M/PS cash delta
  const mutY1NbOff = mutateFYDataForScenarios(y1, {
    adjs: makeEmptyAdjs(Array(12).fill(false)),
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    yearIndex: 1,
  });
  const mutY2Clean = mutateFYDataForScenarios(y2, {
    adjs: makeEmptyAdjs(),
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 2,
  });

  const runwayNbOff = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1NbOff, 1: mutY2Clean },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    includeNbInCash: false,
  });
  for (const m of runwayNbOff.months) {
    assert.equal(m.staffCashOutDelta, 0);
    assert.equal(m.expCashOutDelta, 0);
    assert.equal(m.cashDelta, 0);
  }

  // B) Combining +£10,000 manual rev in May (m=1) + unticking NB while includeNbInCash=false
  // produces exact same cash deltas as +£10,000 manual rev with NB checked!
  const adjsRevWithNbOff = makeEmptyAdjs(Array(12).fill(false));
  adjsRevWithNbOff.rev[1] = 10000;
  const adjsRevWithNbOn = makeEmptyAdjs(Array(12).fill(true));
  adjsRevWithNbOn.rev[1] = 10000;

  const mutA = mutateFYDataForScenarios(y1, {
    adjs: adjsRevWithNbOff,
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    yearIndex: 1,
  });
  const mutB = mutateFYDataForScenarios(y1, {
    adjs: adjsRevWithNbOn,
    outgoingsMeta,
    mode: "Revenue",
    directCostsMode: "Pass-through",
    profitShareSwitch: "Monthly",
    profitSharePct: 0.1,
    yearIndex: 1,
  });

  const runwayA = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutA, 1: mutY2Clean },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    includeNbInCash: false,
  });
  const runwayB = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutB, 1: mutY2Clean },
    cashData: buildCashData(y1, y2, 100000),
    keyData: TAX_KEY_DATA,
    includeNbInCash: false,
  });

  for (let i = 0; i < runwayA.months.length; i++) {
    assert.equal(runwayA.months[i].staffCashOutDelta, runwayB.months[i].staffCashOutDelta);
    assert.equal(runwayA.months[i].expCashOutDelta, runwayB.months[i].expCashOutDelta);
    assert.equal(runwayA.months[i].revCashInDelta, runwayB.months[i].revCashInDelta);
    assert.equal(runwayA.months[i].scenarioClosing, runwayB.months[i].scenarioClosing);
  }
  assert.ok(runwayA.months[1].expCashOutDelta > 0, "Making up CoS delta from +10k rev should apply");
});

test("Cat85 (6): sanitizeScenarioConfigInput and redactScenarioRowForUser handle includeNbInCash cleanly", () => {
  const defCfg = sanitizeScenarioConfigInput({});
  assert.equal(defCfg.includeNbInCash, false);
  assert.equal(defCfg.includePipelineInCash, true);

  const onCfg = sanitizeScenarioConfigInput({ includeNbInCash: true, includePipelineInCash: false });
  assert.equal(onCfg.includeNbInCash, true);
  assert.equal(onCfg.includePipelineInCash, false);

  const redacted = redactScenarioRowForUser(
    {
      id: "00000000-0000-4000-8000-000000000001",
      name: "NB Cash Test",
      config: {
        ...onCfg,
        roleHires: [
          { id: "r1", title: "Engineer", category: "delivery", annualSalary: 80000, startYm: "2026-04" },
        ],
      },
    },
    { email: "senior@example.com", role: "Senior (Restricted)", isAdmin: false },
    { knownYms: ["2026-04"] }
  );

  assert.equal(redacted.config.includeNbInCash, true);
  assert.equal(redacted.config.includePipelineInCash, false);
  assert.equal(redacted.config.roleHires[0].annualSalary, undefined);
  assert.equal(redacted.config._staffRedacted, true);
});

test("Cat85 (7): computeScenarioCashRunway startYm starts at current month, preserves prior lags/VAT/CT, and recomputes summary", () => {
  // FY1 (Apr 26 - Mar 27) + FY2 (Apr 27 - Mar 28): Apr 26 Actual, May 26+ Forecast
  const statuses = ["Actual", ...new Array(11).fill("Forecast")];
  const confRev = Array(12).fill(50000);
  const y1 = buildForecastYear({ yIdx: 1, startYear: 2026, statuses, confRev });
  const y2 = buildForecastYear({ yIdx: 2, startYear: 2027 });

  // Build baseline cash with negative forecast dip (-5000) in May 26 (m=1) and recovery to 100000 in Jun 26 (m=2)
  // so unwindowed summary would report May 26 as negative, while startYm="2026-07" starts cleanly at 100000
  const cashData = buildCashData(y1, y2, 100000);
  cashData.includingPipeline[0].allRawValues[0] = -5000;
  cashData.includingPipeline[2].allRawValues[0] = -5000;
  cashData.includingPipeline[0].allRawValues[1] = -5000;
  cashData.includingPipeline[2].allRawValues[1] = -5000;
  cashData.includingPipeline[0].allRawValues[2] = -5000;
  cashData.includingPipeline[1].allRawValues[2] = 105000;
  cashData.includingPipeline[2].allRawValues[2] = 100000;

  // Scenario: add +£10,000 rev in Jun 26 (m=2, before startYm=2026-07) and -£20,000 exp in Aug 26 (m=4)
  // With 1m rev lag, Jun 26 rev delta lands in Jul 26 (m=3)! Q1 VAT (Apr-Jun) settles in Jul 26 (m=3).
  const adjs1 = makeEmptyAdjs();
  adjs1.rev[2] = 10000;
  adjs1.nonDelExp[4] = 20000;

  const mutY1 = mutateFYDataForScenarios(y1, {
    adjs: adjs1,
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 1,
  });
  const mutY2 = mutateFYDataForScenarios(y2, {
    adjs: makeEmptyAdjs(),
    outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
    mode: "Revenue",
    directCostsMode: "Pass-through",
    yearIndex: 2,
  });

  // Start at Jul 26 ("2026-07")
  const windowed = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1, 1: mutY2 },
    cashData,
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: true,
    startYm: "2026-07",
  });

  // 24 - 3 (Apr, May, Jun) = 21 visible months, starting Jul 26
  assert.equal(windowed.months.length, 21);
  assert.equal(windowed.months[0].ym, "2026-07");
  assert.equal(windowed.summary.horizonMonths, 21);
  assert.equal(windowed.summary.startingCash, 100000);
  // Jun 26 rev (+10k * 1.2 = +12k) and Q1 VAT (-2k) still land in Jul 26!
  assert.equal(windowed.months[0].revCashInDelta, 12000);
  assert.equal(windowed.months[0].vatCashDelta, -2000);
  // Prior May 26 (20k) or Apr 26 (-5k) must NOT pollute minScenarioCash / zeroCashMonth
  assert.equal(windowed.summary.zeroCashMonth, null);
  assert.equal(windowed.summary.runwayMonths, 21);
  assert.ok(windowed.summary.minScenarioCash >= 86000);

  // startYm before horizon start preserves all 24 months
  const beforeStart = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1, 1: mutY2 },
    cashData,
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: true,
    startYm: "2025-01",
  });
  assert.equal(beforeStart.months.length, 24);
  assert.equal(beforeStart.summary.horizonMonths, 24);

  // startYm after horizon end yields empty months and finite zeroed summary
  const afterEnd = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1, 1: mutY2 },
    cashData,
    keyData: TAX_KEY_DATA,
    revCashLagMonths: 1,
    includePipeline: true,
    startYm: "2030-01",
  });
  assert.equal(afterEnd.months.length, 0);
  assert.equal(afterEnd.summary.horizonMonths, 0);
  assert.equal(afterEnd.summary.startingCash, 0);
  assert.equal(afterEnd.summary.minScenarioCash, 0);
  assert.equal(afterEnd.summary.minCashMonth, null);
  assert.equal(afterEnd.summary.zeroCashMonth, null);
  assert.equal(afterEnd.summary.runwayMonths, 0);
});

test("Cat85 (7b): computeScenarioCashRunway maxFutureFys=2 caps chart and table at the end of the second future FY relative to startYm", () => {
  const makeMutClean = (yr, idx) =>
    mutateFYDataForScenarios(yr, {
      adjs: makeEmptyAdjs(),
      outgoingsMeta: { makingUpCosPct: 0, profitShareSwitch: "None", profitSharePct: 0 },
      mode: "Revenue",
      directCostsMode: "Pass-through",
      yearIndex: idx,
    });

  // 5 FYs: FY27 (2026-27), FY28 (2027-28), FY29 (2028-29), FY30 (2029-30), FY31 (2030-31)
  const fyYears = [2026, 2027, 2028, 2029, 2030].map((sy, i) =>
    buildForecastYear({ yIdx: i + 1, startYear: sy, statuses: new Array(12).fill("Forecast") })
  );
  const mutByIdx = {};
  fyYears.forEach((yr, i) => {
    mutByIdx[i] = makeMutClean(yr, i);
  });

  const allMonths = fyYears.flatMap((y) => y.headerMonths);
  const totalLen = allMonths.length; // 60 months
  const closingArr = new Array(totalLen).fill(100000);
  const netArr = new Array(totalLen).fill(0);
  const openArr = new Array(totalLen).fill(100000);
  // End of 2nd future FY (Mar 29, index 35) has 125000; 3rd future FY (FY30, index 40) goes negative (-25000); FY31 ends at 50000
  netArr[35] = 25000;
  closingArr[35] = 125000;
  for (let i = 36; i < totalLen; i++) {
    openArr[i] = closingArr[i - 1];
    closingArr[i] = openArr[i];
  }
  netArr[40] = -150000;
  closingArr[40] = -25000;
  for (let i = 41; i < totalLen; i++) {
    openArr[i] = closingArr[i - 1];
    closingArr[i] = openArr[i];
  }
  netArr[59] = 75000;
  closingArr[59] = 50000;

  const cashData5 = {
    allMonths,
    includingPipeline: [
      { label: "Opening bank balance", allRawValues: openArr },
      { label: "Net cash movement", allRawValues: netArr },
      { label: "Closing bank balance", allRawValues: closingArr },
    ],
  };

  // Case A: startYm in current FY (Jul 26, fySeq=0) -> ends at Mar 29 (end of 2nd future FY, fySeq=2) = 9 + 12 + 12 = 33 months
  const cappedFromFy0 = computeScenarioCashRunway({
    years: fyYears,
    mutatedYearsByIdx: mutByIdx,
    cashData: cashData5,
    keyData: TAX_KEY_DATA,
    includePipeline: true,
    startYm: "2026-07",
    maxFutureFys: 2,
  });
  assert.equal(cappedFromFy0.months.length, 33);
  assert.equal(cappedFromFy0.months[0].ym, "2026-07");
  assert.equal(cappedFromFy0.months[cappedFromFy0.months.length - 1].ym, "2029-03");
  assert.equal(cappedFromFy0.summary.horizonMonths, 33);
  assert.equal(cappedFromFy0.summary.endScenarioCash, 125000);
  assert.equal(cappedFromFy0.summary.zeroCashMonth, null);
  assert.equal(cappedFromFy0.summary.runwayMonths, 33);

  // Case B: startYm in FY28 (Jun 27, fySeq=1) when FY27 is a prior FY -> ends at Mar 30 (end of 2nd future FY, fySeq=3) = 10 + 12 + 12 = 34 months
  const cappedFromFy1 = computeScenarioCashRunway({
    years: fyYears,
    mutatedYearsByIdx: mutByIdx,
    cashData: cashData5,
    keyData: TAX_KEY_DATA,
    includePipeline: true,
    startYm: "2027-06",
    maxFutureFys: 2,
  });
  assert.equal(cappedFromFy1.months.length, 34);
  assert.equal(cappedFromFy1.months[0].ym, "2027-06");
  assert.equal(cappedFromFy1.months[cappedFromFy1.months.length - 1].ym, "2030-03");
  assert.equal(cappedFromFy1.summary.horizonMonths, 34);
});

test("Cat85 (8): Source contracts enforce Adjusted cashflow forecast UI & removal of Multi-year summary and planners on runway tab", () => {
  const panelsSrc = fs.readFileSync(
    path.resolve(process.cwd(), "components/portal/ScenariosHorizonPanels.jsx"),
    "utf8"
  );
  const viewSrc = fs.readFileSync(
    path.resolve(process.cwd(), "components/portal/ScenariosView.jsx"),
    "utf8"
  );

  // ScenariosHorizonPanels.jsx checks
  assert.match(panelsSrc, /Adjusted cashflow forecast/);
  assert.doesNotMatch(panelsSrc, /Monthly cash bridge/);
  assert.doesNotMatch(panelsSrc, /Multi-year summary/);
  assert.doesNotMatch(panelsSrc, /ScenariosMultiYearSummaryPanel/);
  assert.doesNotMatch(panelsSrc, />\s*Status\s*<\/th>/);
  assert.doesNotMatch(panelsSrc, /Locked actual/);

  // ScenariosView.jsx checks
  assert.doesNotMatch(viewSrc, /ScenariosMultiYearSummaryPanel/);
  assert.match(viewSrc, /matchCaseInsensitiveOption\(sp\.get\("mode"\),\s*\["pnl",\s*"runway"\]\)/);
  assert.match(viewSrc, /startYm:\s*currentCalendarYm/);
  assert.match(viewSrc, /maxFutureFys:\s*2/);
  assert.match(viewSrc, /\{viewMode === "pnl" && \(\s*<ScenariosMultiYearPlanners/);
});
