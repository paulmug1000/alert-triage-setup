import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const {
  aggregateSelectedMonths,
  computeDividendsSelectedTotals,
  detectTaxYearSpan,
  formatPeriodLabel,
  groupMonthsByFy,
} = await import("../../utils/salariesPeriodUtils.js");

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { wrapSheetId } = await import("../../services/sheetTokenService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const salariesApiHandler = (await import("../../pages/api/pma/salaries.js")).default;

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function makeSyntheticMonths({ startYear = 2025, startMonth1 = 4, count = 36 } = {}) {
  const months = [];
  for (let i = 0; i < count; i += 1) {
    const totalM = startMonth1 - 1 + i;
    const yr = startYear + Math.floor(totalM / 12);
    const m0 = totalM % 12;
    const label = `${MONTH_ABBR[m0]} ${String(yr).slice(-2)}`;
    const isoMonth = `${yr}-${String(m0 + 1).padStart(2, "0")}`;
    const fyIndex = Math.floor(i / 12);
    const fyStartYr = startYear + fyIndex;
    const fyLabel = `FY${String(fyStartYr).slice(-2)}/${String(fyStartYr + 1).slice(-2)}`;
    const isActualMonth = i < 4;
    const sal = 50000 / 12; // 4166.666666...
    const eeNic = 200.125;
    const erNic = 450.255;
    const stud = 0;
    const eePen = 120.005;
    const erPen = 80.005;
    const paye = 650.115;
    const net = sal - eeNic - stud - eePen - paye;

    months.push({
      monthIndex: i,
      fyIndex,
      fyLabel,
      label,
      isoMonth,
      isActualMonth,
      hasForecastOverrides: i === 5,
      colTotals: {
        all: ["£4,166.67", "£200.13", "£450.26", "£0.00", "£120.01", "£80.01", "£650.12"],
        delivery: ["£4,166.67", "£200.13", "£450.26", "£0.00", "£120.01", "£80.01", "£650.12"],
        nonDelivery: ["£0.00", "£0.00", "£0.00", "£0.00", "£0.00", "£0.00", "£0.00"],
      },
      colTotalsNum: {
        all: [sal, eeNic, erNic, stud, eePen, erPen, paye],
        delivery: [sal, eeNic, erNic, stud, eePen, erPen, paye],
        nonDelivery: [0, 0, 0, 0, 0, 0, 0],
      },
      netPaymentTotals: {
        all: "£3,196.42",
        delivery: "£3,196.42",
        nonDelivery: "£0.00",
      },
      netPaymentTotalsNum: {
        all: net,
        delivery: net,
        nonDelivery: 0,
      },
      summary: {
        totalCostBeforeEA: "£4,696.93",
        employmentAllowanceBf: `£${(10500 - i * 450).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        employmentAllowanceUsage: "£450.26",
        adjustedErNic: "£0.00",
        totalDeliveryStaffCostPostEA: "£4,246.67",
        totalNonDeliveryStaffCostPostEA: "£0.00",
        totalDueHmrc: "£850.24",
        totalLeavingBankPayroll: "£3,196.42",
        totalLeavingBankHmrc: "£800.00",
        totalLeavingBankPension: "£200.01",
        totalLeavingBankMonth: "£4,196.43",
      },
      summaryNum: {
        totalCostBeforeEA: sal + erNic + erPen,
        employmentAllowanceBf: 10500 - i * 450,
        employmentAllowanceUsage: erNic,
        adjustedErNic: 0,
        totalDeliveryStaffCostPostEA: sal + erPen,
        totalNonDeliveryStaffCostPostEA: 0,
        totalDueHmrc: eeNic + paye,
        totalLeavingBankPayroll: net,
        totalLeavingBankHmrc: 800,
        totalLeavingBankPension: eePen + erPen,
        totalLeavingBankMonth: net + 800 + eePen + erPen,
      },
      employeeAmounts: [
        {
          employeeIndex: 0,
          employeeUuid: "emp-alice",
          name: "Alice Director",
          isActual: isActualMonth,
          isForecastOverride: i === 5,
          type: isActualMonth ? "actual" : i === 5 ? "forecast_override" : "forecast",
          salary: "£4,166.67",
          eeNic: "£200.13",
          erNic: "£450.26",
          studentLoan: "£0.00",
          eePension: "£120.01",
          erPension: "£80.01",
          paye: "£650.12",
          netPayment: "£3,196.42",
          numeric: {
            salary: sal,
            eeNic,
            erNic,
            studentLoan: stud,
            eePension: eePen,
            erPension: erPen,
            paye,
            netPayment: net,
          },
        },
        // Starter who joins in month 2 (Jun 25) and has zero in months 0..1
        {
          employeeIndex: 1,
          employeeUuid: "emp-bob",
          name: "Bob Starter",
          isActual: i >= 2 && isActualMonth,
          isForecastOverride: false,
          type: i >= 2 && isActualMonth ? "actual" : "forecast",
          salary: i >= 2 ? "£1,000.00" : "£0.00",
          eeNic: i >= 2 ? "£50.00" : "£0.00",
          erNic: i >= 2 ? "£100.00" : "£0.00",
          studentLoan: "£0.00",
          eePension: "£0.00",
          erPension: "£0.00",
          paye: i >= 2 ? "£150.00" : "£0.00",
          netPayment: i >= 2 ? "£800.00" : "£0.00",
          numeric:
            i >= 2
              ? { salary: 1000, eeNic: 50, erNic: 100, studentLoan: 0, eePension: 0, erPension: 0, paye: 150, netPayment: 800 }
              : { salary: 0, eeNic: 0, erNic: 0, studentLoan: 0, eePension: 0, erPension: 0, paye: 0, netPayment: 0 },
        },
      ],
    });
  }
  return months;
}

test("Cat6-MultiMonth.1: groupMonthsByFy splits April-start and non-April-start FYs with Q1-Q4 and actual/forecast presets", () => {
  resetOfflineHarness();
  const aprilMonths = makeSyntheticMonths({ startYear: 2025, startMonth1: 4, count: 36 });
  const aprilFys = groupMonthsByFy(aprilMonths);
  assert.equal(aprilFys.length, 3);
  assert.equal(aprilFys[0].label, "FY25/26");
  assert.deepEqual(aprilFys[0].monthIndices, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(aprilFys[0].quarters.length, 4);
  assert.deepEqual(aprilFys[0].quarters[0], { label: "Q1", monthIndices: [0, 1, 2] });
  assert.deepEqual(aprilFys[0].actualMonthIndices, [0, 1, 2, 3]);
  assert.deepEqual(aprilFys[0].forecastMonthIndices, [4, 5, 6, 7, 8, 9, 10, 11]);

  // Non-April start (Jan-Dec financial year)
  const janMonths = makeSyntheticMonths({ startYear: 2026, startMonth1: 1, count: 36 });
  const janFys = groupMonthsByFy(janMonths);
  assert.equal(janFys.length, 3);
  assert.equal(janFys[0].months[0].label, "Jan 26");
  assert.equal(janFys[0].months[11].label, "Dec 26");
  assert.equal(janFys[1].months[0].label, "Jan 27");
});

test("Cat6-MultiMonth.2: formatPeriodLabel formats single, full FY, contiguous range, and non-contiguous combos", () => {
  resetOfflineHarness();
  const months = makeSyntheticMonths({ startYear: 2026, startMonth1: 4, count: 36 });
  const fys = groupMonthsByFy(months);

  assert.equal(formatPeriodLabel(months, [0], fys).shortLabel, "Apr 26");
  assert.equal(formatPeriodLabel(months, fys[0].monthIndices, fys).shortLabel, "Full FY26/27");
  assert.equal(formatPeriodLabel(months, [0, 1, 2, 3], fys).shortLabel, "Apr 26 – Jul 26 (4 months)");
  assert.equal(formatPeriodLabel(months, [5, 7], fys).shortLabel, "Sep 26 + Nov 26");
  assert.equal(
    formatPeriodLabel(months, [0, 2, 4, 6], fys).shortLabel,
    "Apr 26 + Jun 26 + 2 more (4 months)"
  );
});

test("Cat6-MultiMonth.3: aggregateSelectedMonths avoids sub-penny drift, handles non-contiguous combos, starters, EA b/f, and fallback payloads", () => {
  resetOfflineHarness();
  const months = makeSyntheticMonths({ startYear: 2026, startMonth1: 4, count: 36 });

  // Full 12-month FY: 12 * (50000 / 12) must equal £50,000.00 (NOT £50,000.04)
  const fullFy = aggregateSelectedMonths(
    months,
    Array.from({ length: 12 }, (_, i) => i),
    { currencySym: "£" }
  );
  assert.equal(fullFy.isMultiMonth, true);
  assert.equal(fullFy.periodStatus, "mixed");
  assert.equal(fullFy.actualMonthCount, 4);
  assert.equal(fullFy.forecastMonthCount, 8);
  assert.equal(fullFy.colTotals.all[0], "£50,000.00");
  assert.equal(fullFy.employeeAmounts[0].salary, "£50,000.00");

  // EA b/f is NEVER summed: must be earliest selected month's opening balance (Apr 26 = £10,500.00)
  assert.equal(fullFy.summary.employmentAllowanceBf, "£10,500.00");
  assert.equal(fullFy.eaBfMeta.spansTaxYears, false);
  assert.equal(fullFy.eaBfMeta.openingMonthLabel, "Apr 26");

  // Selection crossing April tax-year reset (Jan 27 + May 27 -> indices 9 and 13)
  const crossTaxYr = aggregateSelectedMonths(months, [9, 13], { currencySym: "£" });
  assert.equal(crossTaxYr.eaBfMeta.spansTaxYears, true);
  assert.equal(crossTaxYr.eaBfMeta.openingMonthLabel, "Jan 27");
  assert.equal(detectTaxYearSpan([months[5], months[7]]).spansTaxYears, false);

  // Non-contiguous combo: Sep 26 (idx 5, edited forecast) + Nov 26 (idx 7, forecast)
  const sepNov = aggregateSelectedMonths(months, [5, 7], { currencySym: "£" });
  assert.equal(sepNov.periodStatus, "forecast");
  assert.equal(sepNov.employeeAmounts[0].type, "mixed");
  assert.equal(sepNov.employeeAmounts[0].typeSummary, "1 edited · 1 forecast");
  assert.equal(sepNov.employeeAmounts[0].monthlyBreakdown.length, 2);
  assert.equal(sepNov.employeeAmounts[0].monthlyBreakdown[0].label, "Sep 26");
  assert.equal(sepNov.employeeAmounts[0].monthlyBreakdown[1].label, "Nov 26");

  // Starter Bob active in months >= 2: select [0, 2] (Apr 26 inactive + Jun 26 active)
  const starterRange = aggregateSelectedMonths(months, [0, 2], { currencySym: "£" });
  const bob = starterRange.employeeAmounts.find((e) => e.name === "Bob Starter");
  assert.equal(bob.activeMonthCount, 1);
  assert.equal(bob.hasAnyAmounts, true);
  assert.equal(bob.salary, "£1,000.00");
  assert.equal(bob.monthlyBreakdown[0].hasAmounts, false);
  assert.equal(bob.monthlyBreakdown[1].hasAmounts, true);

  // Fallback when raw numeric fields are omitted (older cached payload)
  const legacyMonths = months.slice(0, 2).map(({ colTotalsNum: _ctn, netPaymentTotalsNum: _npn, summaryNum: _sn, employeeAmounts, ...rest }) => ({
    ...rest,
    employeeAmounts: employeeAmounts.map(({ numeric: _n, ...eaRest }) => eaRest),
  }));
  const legacyAgg = aggregateSelectedMonths(legacyMonths, [0, 1], { currencySym: "£" });
  assert.equal(legacyAgg.colTotals.all[0], "£8,333.34");
  assert.equal(legacyAgg.summary.totalLeavingBankHmrc, "£1,600.00");
});

test("Cat6-MultiMonth.4: computeDividendsSelectedTotals sums across selected months including cross-FY selections", () => {
  resetOfflineHarness();
  const months = makeSyntheticMonths({ startYear: 2026, startMonth1: 4, count: 36 });
  const buildFyConfig = (fyIndex, label, offset) => ({
    fyIndex,
    label,
    monthCols: months.slice(offset, offset + 12).map((m) => ({ label: m.label, isoMonth: m.isoMonth })),
    row118: {
      months: months.slice(offset, offset + 12).map((m, idx) => ({
        label: m.label,
        isoMonth: m.isoMonth,
        value: `£${(idx + 1) * 1000}`,
      })),
    },
    row119: {
      hasData: fyIndex === 1,
      months: months.slice(offset, offset + 12).map((m) => ({
        label: m.label,
        isoMonth: m.isoMonth,
        value: fyIndex === 1 ? "£500" : "£0",
      })),
    },
    totalsDelivery: {
      months: months.slice(offset, offset + 12).map((m, idx) => ({
        label: m.label,
        isoMonth: m.isoMonth,
        value: `£${(idx + 1) * 600}`,
      })),
    },
    totalsNonDelivery: {
      months: months.slice(offset, offset + 12).map((m, idx) => ({
        label: m.label,
        isoMonth: m.isoMonth,
        value: `£${(idx + 1) * 400}`,
      })),
    },
  });

  const dividends = {
    fyConfigs: [
      buildFyConfig(0, "FY26/27", 0),
      buildFyConfig(1, "FY27/28", 12),
    ],
  };

  // Select Sep 26 (idx 5 -> 6000) + Nov 26 (idx 7 -> 8000) inside FY26/27
  const inFy = computeDividendsSelectedTotals(dividends, [months[5], months[7]], dividends.fyConfigs[0], "£");
  assert.equal(inFy.matchedCount, 2);
  assert.equal(inFy.inCurrentFyCount, 2);
  assert.equal(inFy.outsideCurrentFyCount, 0);
  assert.equal(inFy.row118Total, "£14,000");
  assert.equal(inFy.deliveryTotal, "£8,400");
  assert.equal(inFy.nonDeliveryTotal, "£5,600");
  assert.equal(inFy.selectedCurrentFyIdxSet.has(5), true);
  assert.equal(inFy.selectedCurrentFyIdxSet.has(7), true);

  // Select Mar 27 (idx 11 -> 12000) + Apr 27 (idx 12 in FY27/28 -> 1000 + row119 500)
  const crossFy = computeDividendsSelectedTotals(dividends, [months[11], months[12]], dividends.fyConfigs[0], "£");
  assert.equal(crossFy.matchedCount, 2);
  assert.equal(crossFy.inCurrentFyCount, 1);
  assert.equal(crossFy.outsideCurrentFyCount, 1);
  assert.equal(crossFy.row118Total, "£13,000");
  assert.equal(crossFy.row119Total, "£500");
});

test("Cat6-MultiMonth.5: GET /api/pma/salaries returns full-precision numeric fields & FY metadata while preserving Rule 13 stripping", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_cash_adjustments = (f.tables.pulse_cash_adjustments || []).map((row) => ({
    ...row,
    section_key: Number(row.sheet_row_num) >= 43 ? "secondary" : "primary",
  }));
  f.tables.pulse_jobs = (f.tables.pulse_jobs || []).map((job) => ({ ...job, raw_scalars: {} }));
  f.tables.users = [
    {
      email: "sal-mm-mgr@pulsedashboard.co.uk",
      name: "Salaries Manager",
      role: "ClientManager",
      assigned_clients: [f.clientName],
      status: "Active",
      daily_alerts_email: "Yes",
    },
  ];
  f.tables.system_config = [...(f.tables.system_config || []), { key: "control_plane_source", value: { mode: "supabase" } }];

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  const { req, res } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId), bypassCache: "true" },
    sessionUser: {
      email: "sal-mm-mgr@pulsedashboard.co.uk",
      name: "Salaries Manager",
      role: "ClientManager",
      isAdmin: false,
      isSenior: false,
      isClientUser: false,
      isReadOnly: false,
      assignedClients: [f.clientName],
      authProvider: "Google",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
  });
  await salariesApiHandler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.ok(res.body.months.length >= 12);

  const m0 = res.body.months[0];
  assert.equal(Number.isInteger(m0.fyIndex), true);
  assert.equal(typeof m0.fyLabel, "string");
  assert.equal(Array.isArray(m0.colTotalsNum?.all), true);
  assert.equal(typeof m0.netPaymentTotalsNum?.all, "number");
  assert.equal(typeof m0.summaryNum?.totalCostBeforeEA, "number");
  assert.equal(typeof m0.employeeAmounts?.[0]?.numeric?.salary, "number");

  // Option 2: structural coordinates stay unified across Admin & ClientManager while sheet IDs remain absent
  assert.equal(res.body.masterSheetId, undefined);
  assert.equal(res.body.clientSheetId, undefined);
  assert.equal(typeof m0.colStartIdx, "number");
  assert.equal(typeof m0.employeeAmounts?.[0]?.sheetRow, "number");
});

test("Cat6-MultiMonth.6: Unified Salaries UI preserves Cat6 contracts, sentence case, and zero spreadsheet terms in new UI", () => {
  resetOfflineHarness();
  const matrixSrc = fs.readFileSync(path.resolve(process.cwd(), "components", "salaries", "SalariesMonthlyMatrix.jsx"), "utf8");
  const popoverSrc = fs.readFileSync(path.resolve(process.cwd(), "components", "salaries", "SalaryCellBreakdownPopover.jsx"), "utf8");
  const modalsSrc = fs.readFileSync(path.resolve(process.cwd(), "components", "salaries", "SalariesPayrollModals.jsx"), "utf8");
  const portalSalSrc = fs.readFileSync(path.resolve(process.cwd(), "components", "portal", "PortalSalariesView.jsx"), "utf8");

  // Preserve Cat6 contracts
  assert.ok(modalsSrc.includes('"PAYE"') && modalsSrc.includes("ACTUAL_FIELD_LABELS"));
  assert.ok(modalsSrc.includes(">Net payment</th>"));
  assert.ok(modalsSrc.includes("Total (all)"));

  // Unified Salaries sentence-case labels across matrix, popover, and modals
  for (const label of [
    "Monthly costs",
    "Team roster",
  ]) {
    assert.ok(portalSalSrc.includes(label), `Expected PortalSalariesView to include "${label}"`);
  }
  for (const label of [
    "Total cost",
    "Gross pay",
  ]) {
    assert.ok(matrixSrc.includes(label), `Expected SalariesMonthlyMatrix to include "${label}"`);
  }
  for (const label of [
    "Employer cost breakdown",
    "Payroll &amp; HMRC breakdown",
  ]) {
    assert.ok(popoverSrc.includes(label), `Expected SalaryCellBreakdownPopover to include "${label}"`);
  }
  for (const label of [
    "Total due to HMRC",
    "Total leaving bank account this month",
  ]) {
    assert.ok(modalsSrc.includes(label), `Expected SalariesPayrollModals to include "${label}"`);
  }

  // Zero spreadsheet terms inside Month Payroll Summary Popover
  const pickerStart = modalsSrc.indexOf("MODAL: MONTH PAYROLL SUMMARY POPOVER");
  const pickerEnd = modalsSrc.indexOf("<FormulaOverrideConfirmModal");
  assert.ok(pickerStart > 0 && pickerEnd > pickerStart);
  const pickerBlock = modalsSrc.slice(pickerStart, pickerEnd);
  assert.equal(/\b(sheet|spreadsheet|tab|cell|workbook|row\s*\d|col\s*[a-z])\b/i.test(pickerBlock), false);
});
