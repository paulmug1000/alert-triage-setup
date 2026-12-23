import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  DEMO_CLIENT_ALLOWLIST,
  isAllowedDemoClientName,
  generateDemoClientDataset,
  formatDMonYy,
  parseYmFromDateStr,
} = await import("../../services/demoClients/demoClientDataGenerator.js");
const {
  expandTwoDigitYearDateForUserEntered_,
  areBridgeCellsEquivalent,
  coalesceRowChangesToBatchRanges,
} = await import("../../services/clientSheetBridgeService.js");
const {
  APPTEST_CRM_SHEET_ID,
  buildApptestCrmSheetRows,
  syncApptestDemoCrmSheet,
} = await import("../../services/demoClients/demoClientCrmSheetService.js");
const {
  DEFAULT_DEMO_CLIENTS_CONFIG,
  evaluateDemoRefreshDue,
  evaluateFyRolloverWarning,
} = await import("../../services/demoClients/demoClientRefreshService.js");
const { reconstructBridgeInputsTabFromBundle } = await import(
  "../../services/sheetBridge/sheetBridgeTabReconstructor.js"
);

test("Cat140.1: evaluateDemoRefreshDue enforces 1st closing balance & 4th roll-forward UK schedules with catch-up", () => {
  resetOfflineHarness();

  // Day 1 before 02:30 UK -> not due
  const d1Early = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: {},
    londonParts: { year: 2027, month: 1, day: 1, hour: 1, minute: 45 },
  });
  assert.equal(d1Early.closingBalanceDue, false);
  assert.equal(d1Early.rollforwardDue, false);

  // Day 1 at 02:30 UK -> closingBalanceDue true, rollforwardDue false
  const d1Due = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: {},
    londonParts: { year: 2027, month: 1, day: 1, hour: 2, minute: 30 },
  });
  assert.equal(d1Due.closingBalanceDue, true);
  assert.equal(d1Due.rollforwardDue, false);
  assert.equal(d1Due.currentYm, "2027-01");

  // Day 2 catch-up if 1st did not run yet -> closingBalanceDue true
  const d2CatchUp = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: { lastClosingBalanceYm: "2026-12", lastRollforwardYm: "2026-12" },
    londonParts: { year: 2027, month: 1, day: 2, hour: 10, minute: 0 },
  });
  assert.equal(d2CatchUp.closingBalanceDue, true);
  assert.equal(d2CatchUp.rollforwardDue, false);

  // Day 4 before 02:30 UK when closing balance already ran -> neither due yet
  const d4Early = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: { lastClosingBalanceYm: "2027-01", lastRollforwardYm: "2026-12" },
    londonParts: { year: 2027, month: 1, day: 4, hour: 2, minute: 15 },
  });
  assert.equal(d4Early.closingBalanceDue, false);
  assert.equal(d4Early.rollforwardDue, false);

  // Day 4 at 02:35 UK -> rollforwardDue true
  const d4Due = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: { lastClosingBalanceYm: "2027-01", lastRollforwardYm: "2026-12" },
    londonParts: { year: 2027, month: 1, day: 4, hour: 2, minute: 35 },
  });
  assert.equal(d4Due.rollforwardDue, true);
  assert.equal(d4Due.reason, "scheduled_4th_uk");

  // Day 6 catch-up if 4th missed
  const d6CatchUp = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: { lastClosingBalanceYm: "2027-01", lastRollforwardYm: "2026-12" },
    londonParts: { year: 2027, month: 1, day: 6, hour: 9, minute: 0 },
  });
  assert.equal(d6CatchUp.rollforwardDue, true);
  assert.equal(d6CatchUp.reason, "catchup_rollforward");

  // Already ran for current month -> nothing due
  const done = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: { lastClosingBalanceYm: "2027-01", lastRollforwardYm: "2027-01" },
    londonParts: { year: 2027, month: 1, day: 6, hour: 9, minute: 0 },
  });
  assert.equal(done.anyDue, false);

  // Disabled config (unless forced)
  const disabled = evaluateDemoRefreshDue({
    config: { ...DEFAULT_DEMO_CLIENTS_CONFIG, enabled: false },
    state: {},
    londonParts: { year: 2027, month: 1, day: 6, hour: 9, minute: 0 },
  });
  assert.equal(disabled.anyDue, false);
  const forced = evaluateDemoRefreshDue({
    config: { ...DEFAULT_DEMO_CLIENTS_CONFIG, enabled: false },
    state: {},
    londonParts: { year: 2027, month: 1, day: 6, hour: 9, minute: 0 },
    force: true,
  });
  assert.equal(forced.closingBalanceDue, true);
  assert.equal(forced.rollforwardDue, true);
});

test("Cat140.2: evaluateFyRolloverWarning highlights manual FY rollover without mutating tenantKeyInfo", () => {
  const keyInfo = { fy_start_date: "1-Apr-2025", fy_count: 3 };
  const before = JSON.stringify(keyInfo);

  // Dec 2026 inside Apr 2025..Mar 2028 (FY27 & FY28 both covered) -> ok
  const midRes = evaluateFyRolloverWarning({ tenantKeyInfo: keyInfo, nowDate: new Date("2026-12-18T12:00:00Z") });
  assert.equal(midRes.status, "ok");
  assert.equal(midRes.requiresManualRollover, false);
  assert.equal(midRes.currentFyLabel, "FY27");
  assert.equal(midRes.nextFyLabel, "FY28");

  // Jan 2028 in final FY (Apr 2027..Mar 2028) -> Next FY outside 3-FY window -> action_required
  const edgeRes = evaluateFyRolloverWarning({ tenantKeyInfo: keyInfo, nowDate: new Date("2028-01-15T12:00:00Z") });
  assert.equal(edgeRes.status, "action_required");
  assert.equal(edgeRes.requiresManualRollover, true);
  assert.match(edgeRes.message, /Manual financial year rollover required/i);

  // Input never mutated
  assert.equal(JSON.stringify(keyInfo), before);
});

test("Cat140.3: Full simulation passes all 12 checks for both APPTEST and Ayefour Design", () => {
  assert.deepEqual([...DEMO_CLIENT_ALLOWLIST], ["APPTEST", "Ayefour Design"]);
  assert.equal(isAllowedDemoClientName("apptest"), true);
  assert.equal(isAllowedDemoClientName("Ayefour Design"), true);
  assert.equal(isAllowedDemoClientName("Production Client Ltd"), false);

  const sharedLeadSources = ["Referral", "Website / Inbound", "LinkedIn", "Existing Client Expansion", "Partner Network"];
  const sharedProductLines = ["PL1 - Strategy", "PL2 - Execution", "PL3 - AI Delivery"];

  const apptest = generateDemoClientDataset({
    clientId: "8d727f9d-7158-478e-a71e-d32a393fb456",
    clientName: "APPTEST",
    tenantKeyInfo: {
      fy_start_date: "1-Apr-2025",
      fy_count: 3,
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      cashflow_contractors_method: "Notes metadata",
      making_up_cos_pct: 0.5,
      profit_share_pct: 0,
      vat_rate: 0.2,
      vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
      vat_payment_scheme: "Accrual",
      tax_payment_method: "Standard",
      corporation_tax_rate: 0.25,
      lead_sources: sharedLeadSources,
      product_lines: sharedProductLines,
    },
    nowDate: new Date("2026-12-18T12:00:00Z"),
    mode: "full_rebuild",
  });

  assert.equal(apptest.validation.allPassed, true, `APPTEST failed: ${JSON.stringify(apptest.validation.checks)}`);
  assert.equal(apptest.pipelineSnapshots.length, 20);
  // Check FY26 backfill transactions exist alongside current FY past months
  const hasFy26Tx = apptest.periodTransactions.some((t) => String(t.period_ym).startsWith("2025-") || String(t.period_ym) <= "2026-03");
  assert.equal(hasFy26Tx, true, "APPTEST should backfill FY26 expense transactions");
  // Check Making up CoS is ZERO on APPTEST
  const apptestR112 = apptest.outgoingItems.find((o) => Number(o.sheet_row_num) === 112);
  assert.equal(apptestR112?.monthly_ym_amounts?.["2027-06"], "ZERO");
  // Late-stage pipeline in current month exists & past pipeline zero
  const apptestCurMonthPipe = apptest.jobs.filter((j) => j.tab_type === "pipeline" && String(j.start_date).includes("Dec-26"));
  assert.ok(apptestCurMonthPipe.length >= 1, "APPTEST should include small late-stage pipeline in current month");

  const ayefour = generateDemoClientDataset({
    clientId: "28f2da61-4040-467c-a380-90538078f8ef",
    clientName: "Ayefour Design",
    tenantKeyInfo: {
      fy_start_date: "1-Apr-2025",
      fy_count: 3,
      revenue_or_income_mode: "Income",
      direct_costs_mode: "Pass-through",
      cashflow_contractors_method: "Cell values",
      making_up_cos_pct: 0.5,
      profit_share_pct: 0.1,
      vat_rate: 0.2,
      vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
      vat_payment_scheme: "Accrual",
      tax_payment_method: "Standard",
      corporation_tax_rate: 0.25,
      lead_sources: sharedLeadSources,
      product_lines: sharedProductLines,
    },
    nowDate: new Date("2026-12-18T12:00:00Z"),
    mode: "full_rebuild",
  });

  assert.equal(ayefour.validation.allPassed, true, `Ayefour failed: ${JSON.stringify(ayefour.validation.checks)}`);
  assert.ok(ayefour.validation.metrics.makingUpCosFutureMonthsActive > 0, "Ayefour Design must activate Making up CoS in future months");
  const ayefourR112 = ayefour.outgoingItems.find((o) => Number(o.sheet_row_num) === 112);
  assert.equal(ayefourR112?.monthly_ym_amounts?.["2026-11"], "ZERO", "Ayefour past Actual months must disable Making up CoS with ZERO");
  assert.equal(ayefourR112?.monthly_ym_amounts?.["2027-06"], undefined, "Ayefour future forecast months should leave R112 blank so Making up CoS computes");
  assert.equal(ayefour.pipelineSnapshots.length, 20);
  const ayefourHasFy26Tx = ayefour.periodTransactions.some((t) => String(t.period_ym) <= "2026-03");
  assert.equal(ayefourHasFy26Tx, true, "Ayefour Design should backfill FY26 expense transactions");
});

test("Cat140.4: External Google Sheet CRM builder sanitizes formula inputs and restricts to APPTEST", async () => {
  const rows = buildApptestCrmSheetRows([
    {
      tab_type: "pipeline",
      copied_to_confirmed: "",
      customer_name: "=CMD|'/C calc'!A0",
      job_name: "+1+1",
      job_type: "Project",
      revenue: 18500,
      direct_costs: 0,
      start_date: "01-Feb-27",
      end_date: "28-Feb-27",
      likelihood_pct: 0.75,
      lead_source: "@SUM(1,2)",
      date_confirmed: "-12-Dec-26",
      product_line: "PL1 - Strategy",
    },
    {
      tab_type: "confirmed",
      customer_name: "Should Ignore",
      job_name: "Confirmed Job",
      revenue: 5000,
    },
  ]);

  assert.equal(rows.length, 1);
  assert.ok(String(rows[0][0]).startsWith("'="));
  assert.ok(String(rows[0][1]).startsWith("'+"));
  assert.ok(String(rows[0][9]).startsWith("'@"));
  assert.ok(String(rows[0][10]).startsWith("'-"));
  assert.equal(rows[0][4], "");
  assert.equal(rows[0][7], "75%");
  assert.equal(rows[0][8], "Negotiation");

  const dryRes = await syncApptestDemoCrmSheet({
    ctx: { clientName: "APPTEST" },
    pipelineJobs: [
      {
        tab_type: "pipeline",
        customer_name: "Northbridge Health",
        job_name: "Advisory Sprint",
        revenue: 12000,
        likelihood_pct: 0.5,
      },
    ],
    dryRun: true,
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.spreadsheetId, APPTEST_CRM_SHEET_ID);
  assert.equal(dryRes.rowCount, 1);

  await assert.rejects(
    () => syncApptestDemoCrmSheet({ ctx: { clientName: "Ayefour Design" }, pipelineJobs: [], dryRun: true }),
    /restricted to APPTEST/i
  );
});

test("Cat140.5: API, Cron, Navigation, Security, Stage 7C, Test Tagging, and Version contracts", () => {
  const apiSrc = fs.readFileSync(path.join(rootDir, "pages/api/pma/demo-clients.js"), "utf8");
  assert.match(apiSrc, /resolveLiveSessionUser/);
  assert.match(apiSrc, /canAccessPma/);
  assert.match(apiSrc, /isReadOnlySession/);
  assert.match(apiSrc, /installSheetIdBoundary/);
  assert.match(apiSrc, /checkRateLimit/);
  assert.match(apiSrc, /assertTrustedOrigin/);
  assert.match(apiSrc, /isAllowedDemoClientName/);

  const cronSrc = fs.readFileSync(path.join(rootDir, "pages/api/cron.js"), "utf8");
  assert.match(cronSrc, /onlyDemoRefresh/);
  assert.match(cronSrc, /runScheduledDemoClientsCronSweep/);
  assert.match(cronSrc, /DEMO_REFRESH_INFLIGHT_KEY/);

  const viewSrc = fs.readFileSync(path.join(rootDir, "components/DemoClientsView.jsx"), "utf8");
  for (const forbidden of ["clientSheetId", "masterSheetId", "reconSheetId", "automationCommanderSheetId", "cleanSheetId", "ws_"]) {
    assert.equal(viewSrc.includes(forbidden), false, `DemoClientsView.jsx must satisfy Stage 7C (no ${forbidden})`);
  }

  const navSrc = fs.readFileSync(path.join(rootDir, "components/NavShell.jsx"), "utf8");
  assert.match(navSrc, /key:\s*"demoClients"/);
  assert.match(navSrc, /label:\s*"Demo clients"/);
  assert.match(navSrc, /onDemoClients/);

  const triageSrc = fs.readFileSync(path.join(rootDir, "pages/triage.jsx"), "utf8");
  assert.match(triageSrc, /DemoClientsView/);
  assert.match(triageSrc, /activeNav === "demoClients" && isAdmin/);
  assert.match(triageSrc, /handleNavDemoClients/);

  const titleSrc = fs.readFileSync(path.join(rootDir, "utils/pmaPageTitle.js"), "utf8");
  assert.match(titleSrc, /case "demoClients":\s*return isAdmin \? "PMA - Demo clients" : "PMA - Home"/);

  const notifierSrc = fs.readFileSync(path.join(rootDir, "services/dailyAlertsNotifier.js"), "utf8");
  const watchdogSrc = fs.readFileSync(path.join(rootDir, "services/systemHealthWatchdog.js"), "utf8");
  const burnInSrc = fs.readFileSync(path.join(rootDir, "services/phase9BurnInWatchdogService.js"), "utf8");
  const homeSrc = fs.readFileSync(path.join(rootDir, "components/HomeView.jsx"), "utf8");
  assert.match(notifierSrc, /ayefour/);
  assert.match(watchdogSrc, /ayefour/);
  assert.match(burnInSrc, /ayefour/);
  assert.match(homeSrc, /ayefour/i);
  assert.match(homeSrc, /Test client health warning \(APPTEST\)/);

  const refreshSvcSrc = fs.readFileSync(
    path.join(rootDir, "services/demoClients/demoClientRefreshService.js"),
    "utf8"
  );
  assert.match(refreshSvcSrc, /snapshotsRes\?\.snapshots/);
  assert.match(refreshSvcSrc, /profileOverride:\s*profile/);
  assert.match(refreshSvcSrc, /clearParityMonitorBaselineForClient/);
  assert.match(refreshSvcSrc, /pulse_sheet_bridge_layout_map[\s\S]*\.in\("tab_name",\s*\["Confirmed",\s*"Pipeline"\]\)/);
  assert.match(refreshSvcSrc, /insertInChunks\(sb,\s*"pulse_retainer_periods",\s*dataset\.retainerPeriods\s*\|\|\s*\[\]\)/);
  assert.match(refreshSvcSrc, /restoreClientSnapshot\(\{[\s\S]*snapshotId:\s*preBackup\.id/);

  assert.match(viewSrc, /Failed:/);

  const bridgeSvcSrc = readModuleFamilySource(rootDir, "services/clientSheetBridgeService.js");
  assert.match(bridgeSvcSrc, /CASH_IMPACTING_RECALC_TABS[\s\S]*"NBtoFind"/);
  assert.match(bridgeSvcSrc, /touchedNbToFind/);

  const crmSvcSrc = fs.readFileSync(
    path.join(rootDir, "services/demoClients/demoClientCrmSheetService.js"),
    "utf8"
  );
  assert.match(crmSvcSrc, /tokenInfo\?\.status\s*===\s*200/);
  assert.match(crmSvcSrc, /tokenInfo\?\.body\?\.accessToken/);
  assert.match(crmSvcSrc, /raw_payload[\s\S]*System ID \(Do Not Edit\)/);
  assert.match(crmSvcSrc, /pullResult\?\.rowsCount/);

  assert.ok(Number.parseFloat(SYSTEM_VERSION) >= 2.917, `Expected bumped SYSTEM_VERSION >= 2.917, got ${SYSTEM_VERSION}`);
});

test("Cat140.6: NBtoFind raw_cells, Outgoings row 111, bridge fallback, tx reconciliation, and per-client cooldown", () => {
  const sharedLeadSources = ["Referral", "Website / Inbound", "LinkedIn", "Existing Client Expansion", "Partner Network"];
  const sharedProductLines = ["PL1 - Strategy", "PL2 - Execution", "PL3 - AI Delivery"];

  const baseKeyInfo = {
    fy_start_date: "1-Apr-2025",
    fy_count: 3,
    revenue_or_income_mode: "Income",
    direct_costs_mode: "Pass-through",
    cashflow_contractors_method: "Cell values",
    making_up_cos_pct: 0.5,
    profit_share_pct: 0.1,
    vat_rate: 0.2,
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_payment_scheme: "Accrual",
    tax_payment_method: "Standard",
    corporation_tax_rate: 0.25,
    lead_sources: sharedLeadSources,
    product_lines: sharedProductLines,
  };

  // 1. Ayefour Design: raw_cells + Outgoings row 111 Yes/Curr/Next
  const ayefour = generateDemoClientDataset({
    clientId: "28f2da61-4040-467c-a380-90538078f8ef",
    clientName: "Ayefour Design",
    tenantKeyInfo: baseKeyInfo,
    nowDate: new Date("2026-12-18T12:00:00Z"),
    mode: "full_rebuild",
  });
  assert.equal(ayefour.validation.allPassed, true, `Ayefour full_rebuild failed: ${JSON.stringify(ayefour.validation.checks)}`);
  assert.deepEqual(ayefour.nbToFindRecord.raw_cells, { "8:0": "Yes", "11:0": "Yes", "20:0": 0.04 });
  const ayefourR111 = ayefour.outgoingItems.find((o) => Number(o.sheet_row_num) === 111);
  assert.equal(ayefourR111?.name, "Making up CoS to 50%");
  assert.equal(ayefourR111?.vat_applicable, "Yes");
  assert.equal(ayefourR111?.invoice_timing, "Curr");
  assert.equal(ayefourR111?.payment_timing, "Next");
  assert.equal(ayefourR111?.delivery_pct, 1);
  assert.deepEqual(ayefourR111?.raw_scalars, { 0: "Making up CoS to 50%", 1: "Yes", 2: "Curr", 3: "Next", 4: 1 });

  // 2. APPTEST: raw_cells + Outgoings row 111 blank/No/Curr/Curr
  const apptest = generateDemoClientDataset({
    clientId: "8d727f9d-7158-478e-a71e-d32a393fb456",
    clientName: "APPTEST",
    tenantKeyInfo: { ...baseKeyInfo, revenue_or_income_mode: "Revenue", direct_costs_mode: "Contractors" },
    nowDate: new Date("2026-12-18T12:00:00Z"),
    mode: "full_rebuild",
  });
  assert.equal(apptest.validation.allPassed, true, `APPTEST full_rebuild failed: ${JSON.stringify(apptest.validation.checks)}`);
  assert.deepEqual(apptest.nbToFindRecord.raw_cells, { "8:0": "Yes", "11:0": "Yes", "20:0": 0 });
  const apptestR111 = apptest.outgoingItems.find((o) => Number(o.sheet_row_num) === 111);
  assert.equal(apptestR111?.name, "");
  assert.equal(apptestR111?.vat_applicable, "No");
  assert.equal(apptestR111?.invoice_timing, "Curr");
  assert.equal(apptestR111?.payment_timing, "Curr");
  assert.equal(apptestR111?.delivery_pct, 0);
  assert.deepEqual(apptestR111?.raw_scalars, { 0: "", 1: "", 2: "", 3: "", 4: "" });

  // 3. sheetBridgeTabReconstructor falls back to structured NBtoFind columns when raw_cells is empty
  const { valuesGrid } = reconstructBridgeInputsTabFromBundle(
    {
      rollups: { _nbMeta: { rowCount: 25 } },
      nbRecord: {
        use_targets: "Yes",
        use_budget_for_targets: "Yes",
        direct_costs_pct: "0.04",
        raw_cells: {},
        reconciled_rollups: {},
      },
      employees: [],
      outgoingItems: [],
      budgetItems: [],
      contractorEntries: [],
      cashAdjustments: [],
    },
    "NBtoFind",
    {
      ymLookupsOverride: {
        NBtoFind: { ymToCol: new Map(), colToYm: new Map() },
      },
    }
  );
  assert.equal(valuesGrid[8]?.[0], "Yes");
  assert.equal(valuesGrid[11]?.[0], "Yes");
  assert.equal(valuesGrid[20]?.[0], 0.04);

  // 4. monthly_rollforward regenerates mismatched prevYm AND mismatched prior closed months (< prevYm)
  const tamperedPrevYmTxs = ayefour.periodTransactions.map((t) =>
    t.period_ym === "2026-11" ? { ...t, net_amount: Number(t.net_amount) + 17.5 } : t
  );
  const tamperedClosedTxs = tamperedPrevYmTxs.map((t) =>
    t.period_ym === "2026-09" ? { ...t, net_amount: Number(t.net_amount) + 42.25 } : t
  );
  const ayefourRoll = generateDemoClientDataset({
    clientId: "28f2da61-4040-467c-a380-90538078f8ef",
    clientName: "Ayefour Design",
    tenantKeyInfo: baseKeyInfo,
    existingJobs: ayefour.jobs,
    existingInvoices: ayefour.invoices,
    existingExpenses: ayefour.jobExpenses,
    existingEmployees: ayefour.employees,
    existingOutgoingItems: ayefour.outgoingItems,
    existingTransactions: tamperedClosedTxs,
    existingVatActuals: ayefour.vatActuals,
    existingCashAdjustments: ayefour.cashAdjustments,
    nowDate: new Date("2026-12-18T12:00:00Z"),
    mode: "monthly_rollforward",
  });
  assert.equal(ayefourRoll.validation.checks.transactionsReconciled, true);
  assert.equal(ayefourRoll.validation.metrics.txMismatchMonths, 0);
  assert.equal(ayefourRoll.validation.metrics.missingTxMonths, 0);

  // 5. evaluateDemoRefreshDue tracks per-client completion and same-day failure cooldown
  const partialState = {
    clients: {
      "Ayefour Design": { lastRollforwardYm: "2026-12", lastAttemptOk: true },
      APPTEST: {
        lastRollforwardYm: "",
        lastAttemptAction: "monthly_rollforward",
        lastAttemptPeriodYm: "2026-12",
        lastAttemptDateUk: "2026-12-18",
        lastAttemptOk: false,
      },
    },
  };
  const sameDayDue = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: partialState,
    londonParts: { year: 2026, month: 12, day: 18, hour: 11, minute: 0 },
  });
  assert.equal(sameDayDue.anyDue, false, "Failed APPTEST should stay in same-day cooldown");

  const nextDayDue = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: partialState,
    londonParts: { year: 2026, month: 12, day: 19, hour: 2, minute: 35 },
  });
  assert.equal(nextDayDue.rollforwardDue, true);
  assert.deepEqual(nextDayDue.dueRollforwardClients, ["APPTEST"]);

  const forcedSameDay = evaluateDemoRefreshDue({
    config: DEFAULT_DEMO_CLIENTS_CONFIG,
    state: partialState,
    londonParts: { year: 2026, month: 12, day: 18, hour: 11, minute: 0 },
    force: true,
  });
  assert.equal(forcedSameDay.rollforwardDue, true);
  assert.deepEqual(forcedSameDay.dueRollforwardClients, ["APPTEST", "Ayefour Design"]);

  // 6. Generated datasets strip created_at/updated_at even when preserved historical/system rows include timestamps
  const tsJobId = "00000000-0000-4000-8000-000000000777";
  const matchedRpId = "00000000-0000-4000-8000-000000000710";
  const orphanedRpId = "00000000-0000-4000-8000-000000000711";
  const dsWithTsInputs = generateDemoClientDataset({
    clientId: "8d727f9d-7158-478e-a71e-d32a393fb456",
    clientName: "APPTEST",
    tenantKeyInfo: { ...baseKeyInfo, revenue_or_income_mode: "Revenue", direct_costs_mode: "Contractors" },
    existingEmployees: [
      {
        id: "00000000-0000-4000-8000-000000000701",
        client_id: "8d727f9d-7158-478e-a71e-d32a393fb456",
        client_name: "APPTEST",
        sheet_row_num: 8,
        employee_name: "Martin Baker",
        role_title: "Designer",
        fte_salary: 45000,
        fte: 1,
        start_date: "1-Dec-24",
        end_date: "31-Jul-25",
        delivery_pct: 1,
        student_loan_plan: "No",
        pension_pct: "Yes",
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
      },
    ],
    existingOutgoingItems: [
      {
        id: "00000000-0000-4000-8000-000000000702",
        client_id: "8d727f9d-7158-478e-a71e-d32a393fb456",
        client_name: "APPTEST",
        section: "system",
        sheet_row_num: 225,
        name: "Recharged expenses (forecast)",
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
      },
    ],
    existingJobs: [
      {
        id: tsJobId,
        client_id: "8d727f9d-7158-478e-a71e-d32a393fb456",
        client_name: "APPTEST",
        tab_type: "confirmed",
        customer_name: "Legacy Co",
        job_name: "FY26 Project",
        start_date: "1-Jun-25",
        end_date: "30-Jun-25",
        revenue: 5000,
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
      },
    ],
    existingRetainerPeriods: [
      {
        id: matchedRpId,
        client_id: "8d727f9d-7158-478e-a71e-d32a393fb456",
        job_id: tsJobId,
        period_index: 0,
        period_ym: "2025-06",
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
      },
      {
        id: orphanedRpId,
        client_id: "8d727f9d-7158-478e-a71e-d32a393fb456",
        job_id: "00000000-0000-4000-8000-000000000999",
        period_index: 0,
        period_ym: "2026-10",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ],
    existingInvoices: [
      {
        id: "00000000-0000-4000-8000-000000000703",
        job_id: tsJobId,
        amount: 2500,
        retainer_period_id: matchedRpId,
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
      },
      {
        id: "00000000-0000-4000-8000-000000000705",
        job_id: tsJobId,
        amount: 2500,
        retainer_period_id: orphanedRpId,
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
      },
    ],
    existingExpenses: [
      {
        id: "00000000-0000-4000-8000-000000000704",
        job_id: tsJobId,
        amount: 500,
        retainer_period_id: orphanedRpId,
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
      },
    ],
    nowDate: new Date("2026-12-18T12:00:00Z"),
    mode: "full_rebuild",
  });
  assert.equal(dsWithTsInputs.retainerPeriods.length, 44);
  assert.ok(dsWithTsInputs.retainerPeriods.some((rp) => rp.id === matchedRpId));
  assert.equal(
    dsWithTsInputs.invoices.find((i) => i.id === "00000000-0000-4000-8000-000000000703")?.retainer_period_id,
    matchedRpId
  );
  assert.equal(
    dsWithTsInputs.invoices.find((i) => i.id === "00000000-0000-4000-8000-000000000705")?.retainer_period_id,
    null
  );
  assert.equal(
    dsWithTsInputs.jobExpenses.find((e) => e.id === "00000000-0000-4000-8000-000000000704")?.retainer_period_id,
    null
  );
  for (const field of [
    "employees",
    "outgoingItems",
    "contractorEntries",
    "periodTransactions",
    "vatActuals",
    "budgetItems",
    "cashAdjustments",
    "jobs",
    "retainerPeriods",
    "invoices",
    "jobExpenses",
  ]) {
    for (const row of dsWithTsInputs[field] || []) {
      assert.equal("created_at" in row, false, `${field} must omit created_at`);
      assert.equal("updated_at" in row, false, `${field} must omit updated_at`);
    }
  }
});

test("Cat140.9: Next-FY horizon cap, 4-digit >=2030 years, 1930s cleanup, Confirmed Retainer periods, and bridge date expansion", () => {
  // 1. formatDMonYy keeps 2025-2029 short and emits 4-digit years for >=2030 / <2000
  assert.equal(formatDMonYy("2026-12", 18), "18-Dec-26");
  assert.equal(formatDMonYy("2029-12", 31), "31-Dec-29");
  assert.equal(formatDMonYy("2030-01", 1), "1-Jan-2030");
  assert.equal(formatDMonYy("1999-06", 5), "5-Jun-1999");

  // 2. Generator caps jobs at end of Next FY (2028-03), drops corrupted 1930s serial dates, and creates proper retainer periods
  const sharedLeadSources = ["Referral", "Website / Inbound", "LinkedIn"];
  const sharedProductLines = ["PL1 - Strategy", "PL2 - Execution", "PL3 - AI Delivery"];
  const corruptedJob = {
    id: "00000000-0000-4000-8000-000000001930",
    client_id: "8d727f9d-7158-478e-a71e-d32a393fb456",
    client_name: "APPTEST",
    tab_type: "confirmed",
    customer_name: "Legacy Ghost",
    job_name: "Corrupted 1930 Job",
    revenue: 15000,
    direct_costs: 0,
    job_type: "Project",
    start_date: "10959",
    end_date: "10989",
    date_confirmed: "10-Dec-29",
    lead_source: "Referral",
    product_line: "PL1 - Strategy",
  };

  for (const [name, ki] of [
    ["APPTEST", {
      fy_start_date: "1-Apr-2025",
      fy_count: 3,
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      cashflow_contractors_method: "Notes metadata",
      making_up_cos_pct: 0.5,
      profit_share_pct: 0,
      vat_rate: 0.2,
      vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
      vat_payment_scheme: "Accrual",
      tax_payment_method: "Standard",
      corporation_tax_rate: 0.25,
      lead_sources: sharedLeadSources,
      product_lines: sharedProductLines,
    }],
    ["Ayefour Design", {
      fy_start_date: "1-Apr-2025",
      fy_count: 3,
      revenue_or_income_mode: "Income",
      direct_costs_mode: "Pass-through",
      cashflow_contractors_method: "Cell values",
      making_up_cos_pct: 0.5,
      profit_share_pct: 0.1,
      vat_rate: 0.2,
      vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
      vat_payment_scheme: "Accrual",
      tax_payment_method: "Standard",
      corporation_tax_rate: 0.25,
      lead_sources: sharedLeadSources,
      product_lines: sharedProductLines,
    }],
  ]) {
    const ds = generateDemoClientDataset({
      clientId: name === "APPTEST" ? "8d727f9d-7158-478e-a71e-d32a393fb456" : "28f2da61-4040-467c-a380-90538078f8ef",
      clientName: name,
      tenantKeyInfo: ki,
      existingJobs: name === "APPTEST" ? [corruptedJob] : [],
      nowDate: new Date("2026-12-18T12:00:00Z"),
      mode: "full_rebuild",
    });

    assert.equal(ds.validation.allPassed, true, `${name} validation failed`);
    assert.equal(
      ds.jobs.some((j) => j.id === corruptedJob.id),
      false,
      `${name} must drop corrupted pre-window 1930s serial-date jobs`
    );
    for (const j of ds.jobs) {
      const sYm = parseYmFromDateStr(j.start_date);
      const eYm = parseYmFromDateStr(j.end_date);
      assert.ok(!sYm || sYm <= "2028-03", `${name} job ${j.job_name} starts after Next FY: ${sYm}`);
      assert.ok(!eYm || eYm <= "2028-03", `${name} job ${j.job_name} ends after Next FY: ${eYm}`);
    }

    const confRets = ds.jobs.filter((j) => j.tab_type === "confirmed" && j.job_type === "Retainer");
    assert.equal(confRets.length, 4, `${name} should generate 4 confirmed retainers`);
    for (const ret of confRets) {
      const rps = ds.retainerPeriods.filter((rp) => rp.job_id === ret.id);
      const parentInvs = ds.invoices.filter((inv) => inv.job_id === ret.id && inv.row_offset === 0);
      const childInvs = ds.invoices.filter(
        (inv) => inv.job_id === ret.id && inv.row_offset > 0 && inv.retainer_period_id
      );
      assert.ok(rps.length > 0, `${name} retainer ${ret.job_name} must have retainerPeriods`);
      assert.equal(ret.sheet_child_row_count, rps.length);
      assert.equal(parentInvs.length, 0, `${name} retainer ${ret.job_name} must have 0 parent-row invoices`);
      assert.equal(childInvs.length, rps.length, `${name} retainer ${ret.job_name} child invoices must match periods`);
    }
  }

  // 3. Google Sheet Bridge USER_ENTERED 2-digit year expansion & century-aware date compare
  assert.equal(expandTwoDigitYearDateForUserEntered_("1-Jan-30"), "1-Jan-2030");
  assert.equal(expandTwoDigitYearDateForUserEntered_("1-Jan-26"), "1-Jan-2026");
  assert.equal(expandTwoDigitYearDateForUserEntered_("1-Jan-99"), "1-Jan-1999");
  assert.equal(expandTwoDigitYearDateForUserEntered_("31-Feb-30"), "31-Feb-30");
  assert.equal(expandTwoDigitYearDateForUserEntered_("not-a-date"), "not-a-date");

  assert.equal(areBridgeCellsEquivalent("1-Jan-30", "1-Jan-2030"), true);
  assert.equal(areBridgeCellsEquivalent("1-Jan-1930", "1-Jan-2030"), false);

  const ranges = coalesceRowChangesToBatchRanges("Confirmed", [
    { row0: 5, col0: 37, to: "1-Jan-30" }, // Date column -> expanded
    { row0: 5, col0: 42, to: "1-Jan-30" }, // Text-only invoice ref column -> literal apostrophe preserved
  ]);
  assert.equal(ranges.find((r) => r.range === "Confirmed!AL6")?.values?.[0]?.[0], "1-Jan-2030");
  assert.equal(ranges.find((r) => r.range === "Confirmed!AQ6")?.values?.[0]?.[0], "'1-Jan-30");
});
