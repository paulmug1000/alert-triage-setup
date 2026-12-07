import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { runPureRelationalCalculation, loadPureRelationalInputs } = await import(
  "../../services/calcEngine/pureRelationalCalcEngine.js"
);
const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const {
  buildHorizonStatementTab,
  buildHorizonBudgetTab,
  buildHorizonCashTab,
  buildHorizonKeyDataOverlay,
} = await import("../../services/portalHorizonAdapter.js");
const {
  computeRoleHireMonthlyCost,
  compileScenarioEffectiveAdjsByYear,
  computeScenarioCashRunway,
} = await import("../../services/scenarioCashRunwayHelper.js");
const {
  redactScenarioRowForUser,
  sanitizeScenarioConfigInput,
  listClientScenarios,
  saveClientScenario,
} = await import("../../services/portalScenariosService.js");
const { buildPortalPerformanceFromGrids, buildPortalPayloadFromGrids } = await import(
  "../../services/portalDataService.js"
);
const { sliceFinancialTabValues } = await import("../../services/relationalFinancialViewHelper.js");

test("Cat34 (1): portalHorizonAdapter extends Dashboard, Budget, Cash & keyData across 6 FYs cleanly", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  const baseInputs = await loadPureRelationalInputs(harness.supabase, fixture.clientId);
  const result = runPureRelationalCalculation(baseInputs, {
    rollingHorizon: true,
    fyCount: 6,
  });
  const rolling = {
    ok: true,
    fyCount: result.fyCalendar.fyCount,
    fyCalendar: result.fyCalendar,
    bridgeFyCalendar: result.bridgeFyCalendar,
    bridgeOffsetYears: 0,
    result,
    inputs: baseInputs,
  };

  assert.equal(rolling.fyCount, 6);
  const fy1Short = `FY${String(result.fyCalendar.months[11].ym).slice(2, 4)}`;
  const fy6Short = `FY${String(result.fyCalendar.months[71].ym).slice(2, 4)}`;

  const dashTab = buildHorizonStatementTab(rolling, "dashboard", { values: [["Dashboard"]], notes: {} });
  assert.equal(dashTab.values[0].length, 6 + 6 * 15);
  assert.equal(dashTab.values[0][19], `${fy1Short} total`);
  assert.equal(dashTab.values[0][6 + 5 * 15 + 13], `${fy6Short} total`);

  const dashDisp = sliceFinancialTabValues(dashTab, "Dashboard", {
    startRow0: 0,
    endRow0: 33,
    startCol0: 0,
    endCol0: 6 + 6 * 15 - 1,
    formatted: true,
  });
  const dashMath = sliceFinancialTabValues(dashTab, "Dashboard", {
    startRow0: 0,
    endRow0: 33,
    startCol0: 0,
    endCol0: 6 + 6 * 15 - 1,
    formatted: false,
  });

  const perf = buildPortalPerformanceFromGrids({
    keyInfoData: [[""], ["", "Horizon Test"]],
    dashDisp,
    dashMath,
    year0Disp: [],
    year0Math: [],
  });
  assert.equal(perf.years.length, 7); // Year 0 + 6 forecast FYs
  assert.equal(perf.years[1].fyLabel, fy1Short);
  assert.equal(perf.years[6].fyLabel, fy6Short);

  const home = buildPortalPayloadFromGrids({
    keyInfoData: [[""], ["", "Horizon Test"]],
    dashDisp,
    dashMath,
    year0Disp: [],
    year0Math: [],
    clientName: "Horizon Test",
  });
  assert.equal(home.fyCount, 6);
  assert.equal(home.glanceTimeline.length, 84); // 12 + 6*12

  const budTab = buildHorizonBudgetTab(rolling, { values: [["Budget"]], notes: {} });
  assert.equal(budTab.values[0].length, 6 + 6 * 15);
  assert.equal(budTab.values[0][6 + 5 * 15 + 13], `${fy6Short} total`);

  const cashTab = buildHorizonCashTab(rolling, { values: [["Cashflow"]], notes: {} });
  assert.equal(cashTab.values[0].length, 1 + 6 * 12);

  const baseKeyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoings: { headers: {}, fyLabels: {}, contractors: [], dividends: [], expenses: [] },
    outgoingsMeta: {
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
  };

  const seniorKeyData = buildHorizonKeyDataOverlay(rolling, baseKeyData, { isSenior: true });
  assert.equal(seniorKeyData.horizon.fyCount, 6);
  assert.deepEqual(seniorKeyData.outgoingsMeta.salariesDel, []);
  assert.deepEqual(seniorKeyData.outgoingsMeta.salariesNonDel, []);
  assert.equal(seniorKeyData.outgoingsMeta.salaryDelRatio.length, 6);
  assert.equal(seniorKeyData.taxMeta.vatRate, 0.2);
  assert.equal(seniorKeyData.taxMeta.corpTaxPaymentMonthOffset, 9);
});

test("Cat34 (2): scenarioCashRunwayHelper computes Role/Hire NIC+Pension, +1m lag, VAT, Month-9 CT, and locks Actual months", () => {
  const makeMonths = (startYear) =>
    ["Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb", "Mar"].map((m, idx) => {
      const yr = idx >= 9 ? startYear + 1 : startYear;
      return `${m} ${String(yr).slice(-2)}`;
    });

  const makeBlankYear = (yIdx, startYear, statuses) => {
    const rows = Array.from({ length: 34 }, (_, rIdx) => ({
      rowIndex: rIdx + 1,
      label: rIdx === 8 ? "Total revenue" : rIdx === 11 ? "Staff costs - delivery" : rIdx === 15 ? "Total costs of sale" : rIdx === 22 ? "Staff costs - non-delivery" : rIdx === 23 ? "Other expenses - non-delivery" : rIdx === 29 ? "Operating profit" : "",
      monthlyMath: new Array(12).fill(0),
      monthlyValues: new Array(12).fill("£0"),
    }));
    return {
      id: `year${yIdx}`,
      yearIndex: yIdx,
      fyLabel: `FY${String(startYear + 1).slice(-2)}`,
      headerMonths: makeMonths(startYear),
      monthStatuses: statuses,
      rows,
    };
  };

  const monthlyCost = computeRoleHireMonthlyCost({
    annualSalary: 60000,
    headcount: 1,
    employerNicPct: 13.8,
    employerPensionPct: 3,
  });
  // 60000 / 12 * 1.168 = 5840
  assert.equal(monthlyCost, 5840);

  const y1 = makeBlankYear(1, 2026, ["Actual", ...new Array(11).fill("Forecast")]);
  const y2 = makeBlankYear(2, 2027, new Array(12).fill("Forecast"));
  const years = [{ id: "hist", yearIndex: 0, headerMonths: makeMonths(2025), rows: [] }, y1, y2];

  const effAdjs = compileScenarioEffectiveAdjsByYear({
    years,
    roleHires: [
      {
        id: "r1",
        title: "Senior engineer",
        category: "delivery",
        annualSalary: 60000,
        headcount: 1,
        employerNicPct: 13.8,
        employerPensionPct: 3,
        startYm: "2026-05",
        endYm: "2026-05",
      },
    ],
    recurringAdjustments: [
      {
        id: "rec1",
        label: "Retainer expansion",
        category: "rev",
        monthlyAmount: 10000,
        startYm: "2026-04", // Touches Actual Apr 26 (must lock!) and Forecast May 26
        endYm: "2026-05",
      },
    ],
  });
  assert.equal(effAdjs[1].delStaff[1], 5840); // May 26
  assert.equal(effAdjs[1].rev[1], 10000); // May 26

  // Construct mutated years directly to isolate Cash Runway rules
  const mutY1 = structuredClone(y1);
  // Apr 26 is Actual: even if rev differs cleanly locked to baseline!
  mutY1.rows[8].monthlyMath[0] = 10000;
  // May 26 (m=1): +10,000 rev, +5,840 staff, +1,000 exp, Operating profit delta = +3,160
  mutY1.rows[8].monthlyMath[1] = 10000;
  mutY1.rows[11].monthlyMath[1] = 5840;
  mutY1.rows[15].monthlyMath[1] = 5840;
  mutY1.rows[23].monthlyMath[1] = 1000;
  mutY1.rows[29].monthlyMath[1] = 3160;

  const cashData = {
    allMonths: [...y1.headerMonths, ...y2.headerMonths],
    includingPipeline: [
      { label: "Opening bank balance", allRawValues: new Array(24).fill(100000) },
      { label: "Net cash movement", allRawValues: new Array(24).fill(0) },
      { label: "Closing bank balance", allRawValues: new Array(24).fill(100000) },
    ],
  };

  const runway = computeScenarioCashRunway({
    years,
    mutatedYearsByIdx: { 1: mutY1, 2: y2 },
    cashData,
    keyData: { taxMeta: { vatRate: 0.2, vatLagMonths: 1, vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec", corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 } },
    revCashLagMonths: 1,
  });

  // Apr 26 (index 0) is Actual -> locked to baseline 100,000
  assert.equal(runway.months[0].isActual, true);
  assert.equal(runway.months[0].scenarioClosing, 100000);

  // May 26 (index 1): staff (-5840, 0% VAT) + exp (-1000 * 1.2 = -1200) -> net cash delta = -7040; rev delayed to Jun 26 (+1m lag!)
  assert.equal(runway.months[1].revCashInDelta, 0);
  assert.equal(runway.months[1].staffCashOutDelta, 5840);
  assert.equal(runway.months[1].expCashOutDelta, 1200);
  assert.equal(runway.months[1].scenarioClosing, 92960);

  // Jun 26 (index 2): +10,000 rev * 1.2 VAT collected -> +12,000
  assert.equal(runway.months[2].revCashInDelta, 12000);
  assert.equal(runway.months[2].scenarioClosing, 104960);

  // Q1 ends Jun 26 (month 6, index 2); VAT settlement in Jul 26 (index 3) = -(2000 - 200) = -1800
  assert.equal(runway.months[3].vatCashDelta, -1800);

  // Y1 ends Mar 27 (index 11); Month-9 Corp Tax in Dec 27 (index 20) = -(3160 * 0.25) = -790
  assert.equal(runway.months[20].corpTaxCashDelta, -790);
});

test("Cat34 (3): portalScenariosService enforces shared-by-default, private RBAC, Senior redaction & formula/proto hygiene", async () => {
  const clientId = makeSyntheticUuid("horizon-client-scen");
  const rowsStore = [];

  const mockSupabase = {
    from(table) {
      assert.equal(table, "pulse_scenarios");
      const filters = [];
      let pendingUpdate = null;
      let pendingInsert = null;
      let doDelete = false;
      const chain = {
        select() { return chain; },
        eq(col, val) { filters.push([col, val]); return chain; },
        order() { return chain; },
        limit() { return Promise.resolve({ data: [...rowsStore], error: null }); },
        maybeSingle() {
          const hit = rowsStore.find((r) => filters.every(([c, v]) => r[c] === v)) || null;
          return Promise.resolve({ data: hit, error: null });
        },
        insert(obj) {
          pendingInsert = {
            id: makeSyntheticUuid(`sc-${rowsStore.length + 1}`),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...obj,
          };
          rowsStore.push(pendingInsert);
          return chain;
        },
        update(obj) {
          pendingUpdate = obj;
          return chain;
        },
        delete() {
          doDelete = true;
          return chain;
        },
        single() {
          if (pendingInsert) return Promise.resolve({ data: pendingInsert, error: null });
          const idx = rowsStore.findIndex((r) => filters.every(([c, v]) => r[c] === v));
          if (idx >= 0 && pendingUpdate) {
            rowsStore[idx] = { ...rowsStore[idx], ...pendingUpdate };
            return Promise.resolve({ data: rowsStore[idx], error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
        then(resolve) {
          if (doDelete) {
            const idx = rowsStore.findIndex((r) => filters.every(([c, v]) => r[c] === v));
            if (idx >= 0) rowsStore.splice(idx, 1);
            return Promise.resolve({ error: null }).then(resolve);
          }
          const filtered = rowsStore.filter((r) => filters.every(([c, v]) => r[c] === v));
          return Promise.resolve({ data: filtered, error: null }).then(resolve);
        },
      };
      return chain;
    },
  };

  // Non-manager Standard user tries to save private + formula-prefixed name -> forced shared & formula sanitized
  const sanitizedCfg = sanitizeScenarioConfigInput(
    JSON.parse('{"revCashLagMonths":1,"__proto__":{"polluted":true},"roleHires":[{"id":"h1","title":"=1+1","annualSalary":72000,"startYm":"2026-04","endYm":"2026-06"}]}')
  );
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(sanitizedCfg.roleHires[0].title.startsWith("'="), true);

  const sSaved = await saveClientScenario({
    clientId,
    clientName: "TestCo",
    sessionUser: { email: "standard@test.co", role: "Standard" },
    payload: {
      name: "=HYPERLINK(\"http://evil\")",
      isPrivate: true,
      config: sanitizedCfg,
    },
    supabase: mockSupabase,
  });
  assert.equal(sSaved.is_private, false); // Non-manager cannot make private
  assert.equal(sSaved.name.startsWith("'="), true);

  // ClientManager creates a truly private scenario with roleHires
  const mgrPrivate = await saveClientScenario({
    clientId,
    clientName: "TestCo",
    sessionUser: { email: "mgr@test.co", role: "ClientManager" },
    payload: {
      name: "Manager restructure",
      isPrivate: true,
      config: {
        roleHires: [{ id: "h2", title: "Director", annualSalary: 90000, headcount: 1, employerNicPct: 13.8, employerPensionPct: 3, startYm: "2026-04", endYm: "2026-04" }],
      },
    },
    supabase: mockSupabase,
  });
  assert.equal(mgrPrivate.is_private, true);

  // Senior (Restricted) sees shared scenario (with salary redacted & precompiled aggregate) but NOT mgrPrivate
  const visibleToSenior = await listClientScenarios({
    clientId,
    sessionUser: { email: "senior@test.co", role: "Senior (Restricted)", isSenior: true },
    supabase: mockSupabase,
  });
  assert.equal(visibleToSenior.length, 1);
  assert.equal(visibleToSenior[0].config._staffRedacted, true);
  assert.equal(visibleToSenior[0].config.roleHires[0].annualSalary, undefined);
  assert.ok(visibleToSenior[0].config.precompiledStaffDeltaByYm["2026-04"].delStaff > 0);

  // Admin sees both
  const visibleToAdmin = await listClientScenarios({
    clientId,
    sessionUser: { email: "admin@test.co", role: "Admin", isAdmin: true },
    supabase: mockSupabase,
  });
  assert.equal(visibleToAdmin.length, 2);

  // Check redaction leaves raw object unmutated
  const rawRow = rowsStore[0];
  const redactedCopy = redactScenarioRowForUser(rawRow, { email: "senior@test.co", role: "Senior (Restricted)" });
  assert.equal(rawRow.config.roleHires[0].annualSalary, 72000);
  assert.equal(redactedCopy.config.roleHires[0].annualSalary, undefined);
});

test("Cat34 (4): Static security & UI contracts on /api/portal/scenarios and AdminSheetWindowCard", () => {
  const apiSrc = fs.readFileSync(path.resolve(process.cwd(), "pages/api/portal/scenarios.js"), "utf8");
  assert.match(apiSrc, /resolveLiveSessionUser/);
  assert.match(apiSrc, /assertTrustedOrigin/);
  assert.match(apiSrc, /isReadOnlySession/);
  assert.match(apiSrc, /checkRateLimit/);
  assert.match(apiSrc, /verifyUserAuthorizedForSheet/);
  assert.match(apiSrc, /assertClientPortalLive/);
  assert.match(apiSrc, /sanitizeSpreadsheetTerms/);

  const cardSrc = fs.readFileSync(path.resolve(process.cwd(), "components/AdminSheetWindowCard.jsx"), "utf8");
  assert.match(cardSrc, /if \(!isSysAdmin \|\| !clientName\) return null;/);
  assert.match(cardSrc, /Horizon and Google Sheet 3-year window/);
});

test("Cat34 (5): buildHorizonKeyDataOverlay defaults Key Data currentYear to CURRENT FY (not NEXT FY)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  const baseInputs = await loadPureRelationalInputs(harness.supabase, fixture.clientId);
  const result = runPureRelationalCalculation(baseInputs, {
    rollingHorizon: true,
    fyCount: 6,
  });
  const rolling = {
    ok: true,
    fyCount: result.fyCalendar.fyCount,
    fyCalendar: result.fyCalendar,
    bridgeFyCalendar: result.bridgeFyCalendar,
    bridgeOffsetYears: 0,
    result,
    inputs: baseInputs,
  };
  const baseKeyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoings: { headers: {}, fyLabels: {}, contractors: [], dividends: [], expenses: [] },
    outgoingsMeta: {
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
  };

  const ymToUtcDate = (ym) => {
    const [y, m] = String(ym).split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, 15));
  };

  const mFy1 = result.fyCalendar.months[0].ym;
  const mFy2 = result.fyCalendar.months[12].ym;
  const mFy3 = result.fyCalendar.months[24].ym;

  const kdFy1 = buildHorizonKeyDataOverlay(rolling, baseKeyData, { now: ymToUtcDate(mFy1) });
  assert.equal(kdFy1._horizonV, 3);
  assert.equal(kdFy1.outgoings.currentYear, 1);
  assert.equal(kdFy1.nbtofind.currentYear, 1);
  assert.deepEqual(kdFy1.nbtofind.monthlyAllocations, kdFy1.nbtofind.allocations[1]);

  const kdFy2 = buildHorizonKeyDataOverlay(rolling, baseKeyData, { now: ymToUtcDate(mFy2) });
  assert.equal(kdFy2.outgoings.currentYear, 2);
  assert.equal(kdFy2.nbtofind.currentYear, 2);
  assert.deepEqual(kdFy2.nbtofind.monthlyAllocations, kdFy2.nbtofind.allocations[2]);

  const kdFy3 = buildHorizonKeyDataOverlay(rolling, baseKeyData, { now: ymToUtcDate(mFy3) });
  assert.equal(kdFy3.outgoings.currentYear, 3);
  assert.equal(kdFy3.nbtofind.currentYear, 3);
  assert.deepEqual(kdFy3.nbtofind.monthlyAllocations, kdFy3.nbtofind.allocations[3]);

  const kdBefore = buildHorizonKeyDataOverlay(rolling, baseKeyData, { now: new Date(Date.UTC(2015, 0, 15)) });
  assert.equal(kdBefore.outgoings.currentYear, 1);
  assert.equal(kdBefore.nbtofind.currentYear, 1);

  const kdAfter = buildHorizonKeyDataOverlay(rolling, baseKeyData, { now: new Date(Date.UTC(2045, 0, 15)) });
  assert.equal(kdAfter.outgoings.currentYear, 6);
  assert.equal(kdAfter.nbtofind.currentYear, 6);
});
