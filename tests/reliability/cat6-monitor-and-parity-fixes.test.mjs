import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
  makeClientRowRecord,
} from "./fixtures/format-v2-snapshots.mjs";

const { computeFyCalendar, invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { utcYmdToSerial } = await import("../../services/calcEngine/jobVectors.js");
const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
const { computeNbToFind, computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const {
  computePerformance,
  computeDashboard,
  computeVat,
  computeCash,
  computeYear0,
} = await import("../../services/calcEngine/statementsCalc.js");
const {
  projectCashAdjustmentsToGrid,
  reconcileClientOperatingInputsFromGrids,
} = await import("../../services/relationalInputsService.js");
const { projectRelationalTabsForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const { synthesizeMonthlyGrid } = await import("../../services/sheetBridge/sheetBridgeCalcsSynthesizer.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  isSafetyAbortExecLogSummary,
  isTransientBridgeNetworkError_,
  filterActiveCircuitBreakerTrips_,
  filterActiveSafetyAbortExecLogs_,
  filterActiveSyncFailures_,
} = await import("../../services/systemHealthWatchdog.js");
const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  isTestParityClient,
  normalizeRelationalDbDiff_,
  evaluateClientParityNotificationTransition_,
  filterActiveConsecutiveSyncFailures_,
  selectDateRolledMasterComparisonClients,
  collectZeroGridHealthAndMetrics_,
} = await import("../../services/dailyAlertsNotifier.js");
const {
  computeAndPersistRelationalDiscrepancies,
  loadRelationalDiscrepancies,
  invalidateClientRelationalDiscrepanciesCache,
  evaluateRelationalInvDomain,
  evaluateRelationalDirDomain,
  evaluateRelationalCrmDomain,
} = await import("../../services/relationalComparisonEngine.js");
const {
  invalidateMasterEngineCache,
  invalidateSheetContextCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
const {
  BRIDGE_BIDIRECTIONAL_TABS,
  checkAndSyncClientSheetBridge,
  computeSheetBridgePendingSync_,
  computeThreeWayTabMerge,
  normalizeBridgeDirtyTabs,
} = await import("../../services/clientSheetBridgeService.js");
const { buildMasterComparisonSeedGridsFromBundle } = await import("../../services/relationalMasterService.js");
const { loadPureAutomatorRepo, syncProjectChildRowExtraFields } = await import(
  "../../services/automators/relationalAutomatorRepo.js"
);
const { parseTabGridToRelationalModel } = await import("../../services/relationalJobsService.js");
const { auditInvoiceGapsOnRepo } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const {
  updateJobFieldDirect,
  updateJobFieldsDirect,
} = await import("../../services/relationalWorkspaceJobsCoreService.js");
const { syncJobBridgeLayoutAfterDirectWrite } = await import("../../services/phase8BridgeLayoutService.js");
const { sanitizeCashAdjustmentInput } = await import("../../services/cashflowReconService.js");
const { sanitizeFormulaInput: sanitizeHelpersFormulaInput } = await import("../../utils/helpers.js");
const { sanitizeFormulaInput: sanitizePermsFormulaInput } = await import("../../services/userPermissions.js");
const { normalizeCellForStorage } = await import("../../services/utils/sheetValueUtils.js");
const { parseYear0Number } = await import("../../services/year0SetupService.js");
const { toNumOrZero } = await import("../../services/calcEngine/outgoingsCalc.js");
const {
  RELATIONAL_DOMAIN_TABLES,
  mapClientTabsToMasterCompDomains,
} = await import("../../services/relationalDomainTables.js");

function makeTki(overrides = {}) {
  const taxBand25a = {
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicRateMain: 0.08,
    eeNicMaxMain: (4189 - 1048) * 0.08,
    eeNicRateAboveUel: 0.02,
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    studentLoanThreshold: 2172,
    studentLoanRate: 0.09,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionEeRate: 0.05,
    pensionErRate: 0.03,
    payePersonalAllowance: 1047.5,
    payeBasicLimit: 4189,
    payeBasicRate: 0.2,
    payeBasicTaxMax: (4189 - 1047.5) * 0.2,
    payeHigherLimit: 10428.33,
    payeHigherRate: 0.4,
    payeHigherTaxMax: (10428.33 - 4189) * 0.4,
    payeAdditionalRate: 0.45,
    payeTaperStart: 8333.33,
    payeTaperEnd: 10428.33,
    payeTaperMaxReduction: 1047.5,
    payeTaperRate: 0.5,
  };
  return {
    fy_start_date: utcYmdToSerial(2025, 4, 1),
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    vat_payment_scheme: "Accrual",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_rate: 0.2,
    tax_payment_method: "Standard",
    paye_cycle: "Monthly",
    employment_allowance_eligible: "Yes",
    employment_allowance_amount: 10500,
    cashflow_contractors_method: "Notes metadata",
    profit_share_accrual: "None",
    profit_share_pct: 0,
    making_up_cos_pct: 0,
    payroll_tax_tables: {
      "25a": taxBand25a,
      "26a": { ...taxBand25a },
      "27a": { ...taxBand25a },
      "28a": { ...taxBand25a },
    },
    ...overrides,
  };
}

function makeCalcs(fyCalendar, confRev = 10000) {
  return fyCalendar.months.map((m, idx) => ({
    month_idx: idx,
    period_ym: m.ym,
    confirmed_revenue: confRev,
    pipeline_revenue: 0,
    confirmed_income: confRev,
    confirmed_net_income: confRev,
    pipeline_income: 0,
    confirmed_direct_costs: 0,
    pipeline_direct_costs: 0,
    confirmed_direct_costs_out: 0,
    pipeline_direct_costs_out: 0,
    confirmed_cash_in: confRev * 1.2,
    pipeline_cash_in: 0,
  }));
}

test("1. projectCashAdjustmentsToGrid with preferComputedFormulaValues preserves fresh formula rollups over stale adjustment snapshots", () => {
  const baseValues = Array.from({ length: 76 }, () => new Array(37).fill(""));
  const baseFormulas = Array.from({ length: 76 }, () => new Array(37).fill(""));
  baseValues[0][1] = 45658; // 2025-01
  baseValues[0][2] = 45689; // 2025-02
  baseValues[0][3] = 45717; // 2025-03
  baseValues[12][0] = "Contractors adjustment";
  baseValues[13][0] = "Direct costs outgoing";
  baseValues[20][0] = "VAT";
  baseValues[21][0] = "VAT adjustment";

  // Freshly computed relational values in pulse_cashflow_lines
  baseValues[12][1] = 11.82;     // Eleven R13 custom formula `=-9780-B12`
  baseValues[13][1] = -1200;     // APPTEST R14 `=-Calcs!$AB$2`
  baseValues[13][2] = -1500;     // Fresh core cell with no adjustment row
  baseFormulas[13][2] = "=-Calcs!$AC$2";
  baseValues[20][2] = -4449.25;  // Incredibble R21 VAT canonical formula

  // Cleared core cell tombstone (e.g. ANRPR Cash!H21: raw_value: "", formula: "", blueprint had template formula)
  baseValues[0][4] = 45748; // 2025-04
  baseValues[20][4] = "";
  baseFormulas[20][4] = '=if(KeyInfo!$B$10="Transfers",-VAT!I$22,VAT!J$34)';

  const adjustments = [
    {
      sheet_row_num: 21,
      sheet_col_idx: 4,
      period_ym: "2025-04",
      line_key: "VAT",
      raw_value: "",
      formula: "",
      cell_note: "Actual bill, paid",
    },
    {
      sheet_row_num: 13,
      sheet_col_idx: 1,
      period_ym: "2025-01",
      line_key: "Contractors adjustment",
      raw_value: -9780, // stale
      formula: "=-9780-B12",
      cell_note: "Contr note",
    },
    {
      sheet_row_num: 14,
      sheet_col_idx: 1,
      period_ym: "2025-01",
      line_key: "Direct costs outgoing",
      raw_value: 0, // stale
      formula: "=-Calcs!$AB$2",
    },
    {
      sheet_row_num: 21,
      sheet_col_idx: 2,
      period_ym: "2025-02",
      line_key: "VAT",
      raw_value: -4045.056, // stale
      formula: '=if(KeyInfo!$B$10="Transfers",-VAT!G$22,VAT!H$34)',
      cell_note: "VAT note",
    },
    {
      sheet_row_num: 22,
      sheet_col_idx: 3,
      period_ym: "2025-03",
      line_key: "VAT adjustment",
      raw_value: 3022, // static non-formula override must still win
      formula: "",
    },
  ];

  const projected = projectCashAdjustmentsToGrid({
    adjustments,
    baseValuesGrid: baseValues,
    baseFormulasGrid: baseFormulas,
    baseNotesGrid: {},
    preferComputedFormulaValues: true,
  });

  assert.equal(projected.valuesGrid[12][1], 11.82, "Custom formula cell keeps freshly computed value over stale raw_value");
  assert.equal(projected.formulasGrid[12][1], "=-9780-B12");
  assert.equal(projected.notesGrid["12:1"], "Contr note");
  assert.equal(projected.valuesGrid[13][1], -1200, "Canonical R14 keeps freshly computed -1200 over stale 0");
  assert.equal(projected.valuesGrid[13][2], -1500, "Core cell without adjustment row stays intact");
  assert.equal(projected.formulasGrid[13][2], "=-Calcs!$AC$2");
  assert.equal(projected.valuesGrid[20][2], -4449.25, "Incredibble VAT R21 keeps freshly computed -4449.25 over stale -4045.056");
  assert.equal(projected.notesGrid["20:2"], "VAT note");
  assert.equal(projected.valuesGrid[20][4] ?? "", "", "Cleared core tombstone keeps value blank");
  assert.equal(projected.formulasGrid[20][4] ?? "", "", "Cleared core tombstone clears blueprint formula");
  assert.equal(projected.notesGrid["20:4"], "Actual bill, paid");
  assert.equal(projected.valuesGrid[21][2], "", "Cleared/unpresent adj cell stays blank");
  assert.equal(projected.valuesGrid[21][3], 3022, "Static override without formula still writes raw_value");

  // Default legacy behavior (preferComputedFormulaValues: false) stays unchanged
  const legacyProjected = projectCashAdjustmentsToGrid({
    adjustments,
    baseValuesGrid: baseValues,
    baseFormulasGrid: baseFormulas,
    baseNotesGrid: {},
  });
  assert.equal(legacyProjected.valuesGrid[20][2], -4045.056);
});

test("2. computeCash Row 23 and Row 65 emit 'VAT' markers per Wave 9 v9.1 (Transfers suppressed) and preserve legacy v9.0 parity", () => {
  for (const combo of [
    // v9.1 (default for unversioned / v9.1 tenants): Transfers suppresses 'VAT' marker (Wave 9 item 9.7 / B03-07)
    { tax_payment_method: "Standard", vat_payment_scheme: "Accrual", expectVat: true },
    { tax_payment_method: "Transfers", vat_payment_scheme: "Accrual", expectVat: false },
    { tax_payment_method: "Standard", vat_payment_scheme: "Cash", expectVat: true },
    { tax_payment_method: "Transfers", vat_payment_scheme: "Cash", expectVat: false },
    { tax_payment_method: "Accrual", vat_payment_scheme: "Accrual", expectVat: false },
    // Explicit legacy v9.0 parity preserved for unmigrated tenants
    { tax_payment_method: "Transfers", vat_payment_scheme: "Accrual", key_info_extra: { templateVersion: "v9.0" }, expectVat: true },
    { tax_payment_method: "Transfers", vat_payment_scheme: "Cash", key_info_extra: { templateVersion: "v9.0" }, expectVat: true },
  ]) {
    const tki = makeTki(combo);
    const fyCalendar = computeFyCalendar(tki.fy_start_date);
    const calcs = makeCalcs(fyCalendar, 10000);
    const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tki, fyCalendar });
    const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
    const outg = computeOutgoingsRollups({
      outgoingItems: [],
      salariesResult: sal,
      calcsRollups: calcs,
      nbToFindResult: nb,
      rechargedByMonth: Array(36).fill(0),
      tenantKeyInfo: tki,
      fyCalendar,
    });
    const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar });
    const vat = computeVat({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar });
    const cash = computeCash({ calcsRollups: calcs, outgoingsResult: outg, performanceResult: perf, vatResult: vat, tenantKeyInfo: tki, fyCalendar });

    // For fy_start=Apr & Jan-Mar quarters, vatQuarterIndex === 2 => m=1,4,7... get "VAT"
    assert.equal(cash.rows.R23[1], combo.expectVat ? "VAT" : "", `R23 mismatch for ${JSON.stringify(combo)}`);
    assert.equal(cash.rows.R65[1], combo.expectVat ? "VAT" : "", `R65 mismatch for ${JSON.stringify(combo)}`);
    assert.equal(cash.rows.R23[0], "");
  }

  // Cleared Row 23 cell is honored cleanly under Standard (where VAT marker would otherwise appear)
  const tkiCleared = makeTki({ tax_payment_method: "Standard", vat_payment_scheme: "Cash" });
  const fyCal = computeFyCalendar(tkiCleared.fy_start_date);
  const calcs = makeCalcs(fyCal, 10000);
  const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tkiCleared, fyCalendar: fyCal });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tkiCleared, fyCalendar: fyCal });
  const outg = computeOutgoingsRollups({
    outgoingItems: [],
    salariesResult: sal,
    calcsRollups: calcs,
    nbToFindResult: nb,
    rechargedByMonth: Array(36).fill(0),
    tenantKeyInfo: tkiCleared,
    fyCalendar: fyCal,
  });
  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tkiCleared, fyCalendar: fyCal });
  const vat = computeVat({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiCleared, fyCalendar: fyCal });
  const cashCleared = computeCash({
    calcsRollups: calcs,
    outgoingsResult: outg,
    performanceResult: perf,
    vatResult: vat,
    cashStaticMeta: { clearedCells: new Set(["23:1"]) },
    tenantKeyInfo: tkiCleared,
    fyCalendar: fyCal,
  });
  assert.equal(cashCleared.rows.R23[1], "");
  assert.equal(cashCleared.rows.R65[1], "");
});

test("3. computeDashboard R172/R210 and computeYear0 R13 match verbatim sheet blanks when denominators or source rows are empty", () => {
  const tki = makeTki({ profit_share_accrual: "None", profit_share_pct: 0 });
  const fyCalendar = computeFyCalendar(tki.fy_start_date);
  const calcs = makeCalcs(fyCalendar, 0);
  const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tki, fyCalendar });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
  const outg = computeOutgoingsRollups({
    outgoingItems: [],
    salariesResult: sal,
    calcsRollups: calcs,
    nbToFindResult: nb,
    rechargedByMonth: Array(36).fill(0),
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar });
  const dash = computeDashboard({
    performanceResult: perf,
    calcsRollups: calcs,
    outgoingsResult: outg,
    tenantKeyInfo: tki,
    dashboardMeta: {
      scenarios: [
        { pipelToggleByFy: ["Pipel on", "Pipel on", "Pipel on"], nbToggleByFy: ["NB on", "NB on", "NB on"], legacyStaffRatioRow: false },
        { pipelToggleByFy: ["Pipel on", "Pipel on", "Pipel on"], nbToggleByFy: ["NB on", "NB on", "NB on"], legacyStaffRatioRow: true },
        { pipelToggleByFy: ["Pipel off", "Pipel off", "Pipel off"], nbToggleByFy: ["NB off", "NB off", "NB off"], legacyStaffRatioRow: true },
      ],
    },
  });

  // Zero salaries -> R172/R192/R212 are "" (iferror(x * (0/(0+0)))), not 0 (e.g. The Anteroom)
  assert.equal(dash.rows.R172[0], "");
  assert.equal(dash.rows.R192[0], "");
  assert.equal(dash.rows.R212[0], "");
  // legacyStaffRatioRow with rRev === 0 -> "" (iferror(.../0)), not 0
  assert.equal(dash.rows.R190[0], "");
  assert.equal(dash.rows.R210[0], "");

  // When profit_share_accrual = "None" AND salTot > 0 (e.g. Get Better, Incredibble, Rascal, Orinoco),
  // Google Sheets coerces blank R171 * (Outgoings!G6 / salTot) => 0 (not "").
  const salWithStaff = computeSalariesRollups({
    employees: [
      {
        employee_name: "Dev",
        fte_salary: 48000,
        fte: 1,
        delivery_pct: 1,
        start_date: "2024-01-01",
        end_date: "",
        sheet_row_num: 4,
      },
    ],
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const outgWithStaff = computeOutgoingsRollups({
    outgoingItems: [],
    salariesResult: salWithStaff,
    calcsRollups: calcs,
    nbToFindResult: nb,
    rechargedByMonth: Array(36).fill(0),
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const perfWithStaff = computePerformance({
    calcsRollups: calcs,
    nbToFindResult: nb,
    outgoingsResult: outgWithStaff,
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const dashWithStaff = computeDashboard({
    performanceResult: perfWithStaff,
    calcsRollups: calcs,
    outgoingsResult: outgWithStaff,
    tenantKeyInfo: tki,
  });
  assert.equal(dashWithStaff.rows.R172[0], 0, "R172 is 0 when profitShareNone && salTot > 0");
  assert.equal(dashWithStaff.rows.R192[0], 0, "R192 is 0 when profitShareNone && salTot > 0");
  assert.equal(dashWithStaff.rows.R212[0], 0, "R212 is 0 when profitShareNone && salTot > 0");

  // When Year0Data row 73 does not exist and BE73 sum is 0, R13 matches sheet "" (Rascal Ventures)
  const y0NoR73 = computeYear0({
    tenantKeyInfo: tki,
    year0Lines: [{ row_index: 4, fy0_months: [100, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }],
  });
  assert.equal(y0NoR73.rows.R13[0], "");

  // When Year0Data row 73 exists with zero values, R13 stays 0
  const y0WithR73 = computeYear0({
    tenantKeyInfo: tki,
    year0Lines: [
      { row_index: 4, fy0_months: [100, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 73, fy0_months: new Array(12).fill(0) },
    ],
  });
  assert.equal(y0WithR73.rows.R13[0], 0);
});

test("5. Watchdog isSafetyAbortExecLogSummary and parity isTestParityClient filter timeout false-positives and APPTEST", () => {
  assert.equal(
    isSafetyAbortExecLogSummary("CRM: Error: CRM Download - The operation was aborted due to timeout"),
    false
  );
  assert.equal(
    isSafetyAbortExecLogSummary("Network fetch aborted due to timeout after 30000ms"),
    false
  );
  assert.equal(isSafetyAbortExecLogSummary("Row-shift circuit breaker tripped on Pipeline"), true);
  assert.equal(isSafetyAbortExecLogSummary("Confirmed invoice formula collapsed to blank"), true);
  assert.equal(isSafetyAbortExecLogSummary("Write aborted safely (fail-closed guard)"), true);

  assert.equal(isTestParityClient("APPTEST"), true);
  assert.equal(isTestParityClient(" apptest "), true);
  assert.equal(isTestParityClient("Incredibble"), false);
  assert.equal(isTestParityClient("ANRPR"), false);
});

test("6. normalizeRelationalDbDiff_ preserves Phase 7A sheetValue/supabaseValue and labels instead of 'blank vs blank'", () => {
  const normalized = normalizeRelationalDbDiff_("Phase 7A discrepancies", {
    tab: "db_inv",
    rowLabel: "Persisted count",
    colLabel: "Rows",
    sheetValue: "516",
    supabaseValue: "249",
  });
  assert.equal(normalized.tab, "Phase 7A discrepancies (db_inv)");
  assert.equal(normalized.rowLabel, "Persisted count");
  assert.equal(normalized.colLabel, "Rows");
  assert.equal(normalized.sheetValue, "516");
  assert.equal(normalized.supabaseValue, "249");
});

test("7. pulse_discrepancies persists meta LAST with persistedFlaggedCount and self-heals truncated snapshots", async () => {
  const clientId = makeSyntheticUuid(6701);
  const clientName = "Client Cat6 SelfHeal";
  const clientSheetId = "sheet-cat6-sh-client";
  const masterSheetId = "sheet-cat6-sh-master";

  const invHeaders = new Array(85).fill("");
  invHeaders[0] = "Contact";
  invHeaders[1] = "Job";
  invHeaders[5] = "Inv No";
  invHeaders[6] = "Date";
  invHeaders[7] = "Due";
  invHeaders[10] = "Type";
  invHeaders[14] = "Paid Date";
  invHeaders[15] = "Status";
  invHeaders[17] = "Total";
  invHeaders[18] = "Net";
  invHeaders[19] = "VAT";

  const confCalcsVals = Array.from({ length: 6 }, () => new Array(190).fill(""));
  confCalcsVals[0][0] = "Client";
  confCalcsVals[0][1] = "Job";
  confCalcsVals[0][41] = "Net";
  confCalcsVals[0][42] = "Inv No";
  confCalcsVals[0][43] = "Sent";
  confCalcsVals[0][45] = "Status";
  confCalcsVals[0][173] = "Net";
  confCalcsVals[2][0] = "Acme";
  confCalcsVals[2][1] = "Project A";
  confCalcsVals[2][41] = 500;
  confCalcsVals[2][42] = "INV-MISSING-1";
  confCalcsVals[2][43] = 46023;
  confCalcsVals[2][45] = "Sent";
  confCalcsVals[2][173] = 500;

  const ki = Array.from({ length: 40 }, () => new Array(30).fill(""));
  ki[3][16] = "Xero";
  ki[16][1] = 45658;

  const dashRow1 = new Array(90).fill("");
  dashRow1[76] = "Client";
  dashRow1[77] = "Job name";
  dashRow1[78] = "Gross";
  dashRow1[79] = "Net";
  dashRow1[80] = "VAT";
  dashRow1[81] = "Inv No";
  dashRow1[82] = "Sent Date";
  dashRow1[83] = "Paid Date";
  dashRow1[84] = "Status";
  dashRow1[85] = "Seq";

  const invCompHeader4 = new Array(56).fill("");
  invCompHeader4[0] = "Client";
  invCompHeader4[1] = "Job name";
  invCompHeader4[2] = "Gross";
  invCompHeader4[5] = "Inv No";
  invCompHeader4[6] = "Sent Date";
  invCompHeader4[9] = "Status";
  invCompHeader4[45] = "Client";
  invCompHeader4[46] = "Job name";
  invCompHeader4[47] = "Gross";
  invCompHeader4[48] = "Net";
  invCompHeader4[49] = "VAT";
  invCompHeader4[50] = "Inv No";
  invCompHeader4[51] = "Sent Date";
  invCompHeader4[52] = "Paid Date";
  invCompHeader4[53] = "Status";
  invCompHeader4[54] = "Seq";

  const invAppHeader1 = ["Contact", "Job", "", "", "", "Inv No", "Date", "Due", "", "", "Type", "", "", "", "Paid Date", "Status", "Sent", "Total", "Net", "VAT"];
  const invAppHeader2 = new Array(85).fill("");
  invAppHeader2[72] = "Client";
  invAppHeader2[73] = "Job name";
  invAppHeader2[74] = "Gross";
  invAppHeader2[77] = "Inv No";
  invAppHeader2[78] = "Sent Date";
  invAppHeader2[81] = "Status";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: {
            comparison_exec_mode: "relational",
            master_read_mode: "relational",
            sheet_bridge_mode: "off",
          },
        }),
      ],
      pulse_jobs: [
        {
          id: makeSyntheticUuid(6702),
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 3,
          customer_name: "Acme",
          job_name: "Project A",
          job_type: "Project",
        },
      ],
      pulse_job_invoices: [
        {
          id: makeSyntheticUuid(6703),
          client_id: clientId,
          client_name: clientName,
          job_id: makeSyntheticUuid(6702),
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 500,
          of_which_recharged: 0,
          invoice_ref: "INV-MISSING-1",
          send_date: "01-Jan-26",
          days_to_pay: 30,
          status: "Sent",
          is_placeholder: false,
        },
      ],
      accounting_invoices: [],
      pulse_master_sync_configs: [
        {
          client_id: clientId,
          inv_headers: invHeaders,
          master_key_info_grid: ki,
          inv_app_list_meta: {
            headerRows: [["", "", "", "", "", "Full"], invAppHeader1, invAppHeader2],
            rowCount: 3,
            dashHeaderRows: [[], dashRow1],
            dashRowCount: 2,
          },
          inv_comp_controls: {
            headerRows: [[], ["All", "Sent date", "", "", true], [], [], invCompHeader4],
            rowCount: 5,
          },
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "ConfCalcs",
          row_count: confCalcsVals.length,
          col_count: 190,
          base_values_grid: confCalcsVals,
          formulas_blueprint: [],
          notes_meta: {},
        },
      ],
      pulse_discrepancies: [],
    },
    sheetsBooks: {
      [masterSheetId]: { tabs: { KeyInfo: { values: ki } } },
    },
  });
  invalidateMasterEngineCache();
  invalidateClientRelationalDiscrepanciesCache();

  // 1. computeAndPersistRelationalDiscrepancies writes meta LAST and records persistedFlaggedCount
  await computeAndPersistRelationalDiscrepancies(clientName, { domains: ["inv"], source: "db" });
  const persisted = supabase.__getRows("pulse_discrepancies");
  assert.ok(persisted.length >= 2, "Expected at least 1 flagged row + meta row");
  const lastRow = persisted[persisted.length - 1];
  assert.equal(lastRow.side, "meta", "meta row must be persisted LAST so partial chunk failure leaves meta missing");
  const flaggedCount = persisted.filter((r) => r.side !== "meta").length;
  assert.equal(lastRow.app_snapshot?.persistedFlaggedCount, flaggedCount);
  assert.equal(lastRow.app_snapshot?.systemVersion, SYSTEM_VERSION, "meta row stamps current SYSTEM_VERSION");

  // 2. Simulate truncated snapshot where meta says persistedFlaggedCount = flaggedCount + 10
  await supabase
    .from("pulse_discrepancies")
    .update({
      app_snapshot: { ...(lastRow.app_snapshot || {}), persistedFlaggedCount: flaggedCount + 10 },
    })
    .eq("id", lastRow.id);

  invalidateClientRelationalDiscrepanciesCache(clientName);
  const ctx = await resolveSupabaseSheetContext({ clientName });
  const healed = await loadRelationalDiscrepancies(ctx, { domain: "inv", crmMode: "", onlyFlagged: true, bypassCache: true });
  assert.equal(
    healed.meta?.app_snapshot?.persistedFlaggedCount,
    healed.rows.length,
    "Truncated pulse_discrepancies snapshot triggers automatic self-heal recompute"
  );

  // 3. Simulate legacy pre-fix truncated snapshot (no persistedFlaggedCount, invDiscrepancyCount > rows.length)
  const healedMetaRow = supabase.__getRows("pulse_discrepancies").find((r) => r.side === "meta");
  const { persistedFlaggedCount: _omit, ...legacySnap } = healedMetaRow.app_snapshot || {};
  await supabase
    .from("pulse_discrepancies")
    .update({
      app_snapshot: { ...legacySnap, invDiscrepancyCount: flaggedCount + 5, rightDiscrepancyCount: 0 },
    })
    .eq("id", healedMetaRow.id);

  invalidateClientRelationalDiscrepanciesCache(clientName);
  const healedLegacy = await loadRelationalDiscrepancies(ctx, { domain: "inv", crmMode: "", onlyFlagged: true, bypassCache: true });
  assert.equal(
    healedLegacy.meta?.app_snapshot?.persistedFlaggedCount,
    healedLegacy.rows.length,
    "Legacy pre-fix truncated pulse_discrepancies snapshot also triggers automatic self-heal"
  );
});

test("8. reconcileClientOperatingInputsFromGrids syncs Outgoings Row 13..111 notes into pulse_contractor_entries even without OutgNotes in tabSet", async () => {
  const clientId = makeSyntheticUuid(6801);
  const clientName = "Client Cat6 Inbound OutgNotes";
  const row111Note = "{App ID: PLACE-EXP-Jan-27-Makin-4270}{Amt: 2149.89}{Status: }{Rec date: 5-Jan-27}{Pay date: 28-Feb-27}{Description: Placeholder Entry - Making up CoS}";

  const headerRow = new Array(50).fill("");
  headerRow[0] = "Outgoings";
  headerRow[6] = 45748; // Apr-25
  headerRow[21] = 46113; // Apr-26
  headerRow[28] = 46327; // Nov-26
  headerRow[30] = 46388; // Jan-27

  const outgVals = Array.from({ length: 115 }, () => new Array(50).fill(""));
  outgVals[0] = headerRow;
  outgVals[110][0] = "Making up CoS to 50%";
  outgVals[110][1] = "Yes";
  outgVals[110][2] = "Curr";
  outgVals[110][3] = "Next";
  outgVals[110][4] = 1;
  outgVals[110][30] = 2149.89;

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sheet-cat6-8-client",
          masterSheetId: "sheet-cat6-8-master",
          modes: { client_compute_mode: "native", inputs_read_mode: "relational", sheet_bridge_mode: "live" },
        }),
      ],
      pulse_outgoing_items: [],
      pulse_contractor_entries: [],
      pulse_nb_to_find: [],
    },
  });

  const ctx = { clientId, clientName };
  await reconcileClientOperatingInputsFromGrids(ctx, ["Outgoings"], {
    deferClientMetadataUpdate: true,
    preloadedGrids: {
      Outgoings: {
        values: outgVals,
        formulas: outgVals,
        notes: { "110:30": row111Note },
      },
    },
  });

  const ceRows = supabase.__getRows("pulse_contractor_entries");
  assert.equal(ceRows.length, 1, "Row 111 placeholder note must sync to pulse_contractor_entries when only Outgoings is passed");
  assert.equal(ceRows[0].sheet_row_num, 111);
  assert.equal(ceRows[0].sheet_col_idx, 30);
  assert.equal(ceRows[0].external_app_id, "PLACE-EXP-Jan-27-Makin-4270");
  assert.equal(ceRows[0].amount, 2149.89);

  // Calling again with empty notes_grid and allowClearAllNotes:false must not wipe the existing row 111 entry
  await reconcileClientOperatingInputsFromGrids(ctx, ["Outgoings"], {
    deferClientMetadataUpdate: true,
    allowClearAllNotes: false,
    preloadedGrids: {
      Outgoings: {
        values: outgVals,
        formulas: outgVals,
        notes: {},
      },
    },
  });
  assert.equal(supabase.__getRows("pulse_contractor_entries").length, 1, "Empty Outgoings notes without allowClearAllNotes must preserve pulse_contractor_entries");
});

test("10. computeDashboard populates fyTotals.R98 and W77..W81 H1 summary rows when enabled in dashboardMeta and leaves them absent otherwise", () => {
  const tki = makeTki({ profit_share_accrual: "None", profit_share_pct: 0 });
  const fyCalendar = computeFyCalendar(tki.fy_start_date);
  const calcs = makeCalcs(fyCalendar, 0);
  // Put FY2 booked income values on Calcs (m=12..23) and Revenue (R9/R16/R18/R26/R30 via rev)
  for (let m = 12; m < 18; m++) {
    calcs[m].confirmed_revenue = 10000;
    calcs[m].confirmed_income = 10000;
    calcs[m].confirmed_income_booked = 5000 + m;
  }
  const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tki, fyCalendar });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
  const outg = computeOutgoingsRollups({
    outgoingItems: [],
    salariesResult: sal,
    calcsRollups: calcs,
    nbToFindResult: nb,
    rechargedByMonth: Array(36).fill(0),
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar });

  const dashDefault = computeDashboard({
    performanceResult: perf,
    calcsRollups: calcs,
    outgoingsResult: outg,
    tenantKeyInfo: tki,
    dashboardMeta: {},
  });
  assert.equal(dashDefault.fyTotals[1].R98, undefined, "R98 FY total stays omitted for clients without sheet R98 totals");
  assert.equal(dashDefault.rows.R77, undefined, "R77 stays omitted for clients without custom W77 summary");

  const dashEnabled = computeDashboard({
    performanceResult: perf,
    calcsRollups: calcs,
    outgoingsResult: outg,
    tenantKeyInfo: tki,
    dashboardMeta: { hasR98FyTotals: true, hasCustomH1SummaryW77: true },
  });
  const expectedR98Fy2 = [12, 13, 14, 15, 16, 17].reduce((s, m) => s + 5000 + m, 0);
  assert.equal(dashEnabled.fyTotals[1].R98, expectedR98Fy2, "R98 FY total is computed when hasR98FyTotals=true");
  assert.equal(dashEnabled.rows.R77[13], 60000, "R77 col W sums FY2 Q1+Q2 revenue");
  assert.equal(dashEnabled.rows.R78[13], 60000, "R78 col W sums FY2 Q1+Q2 gross profit");
  assert.equal(dashEnabled.rows.R79[13], 1, "R79 col W equals W78/W77");
  assert.equal(dashEnabled.rows.R80[13], 60000, "R80 col W sums FY2 Q1+Q2 operating profit");
  assert.equal(dashEnabled.rows.R81[13], 1, "R81 col W equals W80/W77");
});

test("13. synthesizeMonthlyGrid with includeContractorFormulas emits Monthly!$FW formulas and 37th sentinel month header across all 36 months including Month 36", () => {
  const fyCalendar = computeFyCalendar(utcYmdToSerial(2025, 4, 1));
  const monthlyBreakdown = fyCalendar.months.map(() => ({ confirmedItems: [], pipelineItems: [] }));
  const synth = synthesizeMonthlyGrid({
    monthlyBreakdown,
    fyCalendar,
    includeContractorFormulas: true,
  });

  assert.equal(synth.colCount, 180);
  const nonEmptyColE = synth.valuesGrid.filter((r) => Array.isArray(r) && r[4] !== "" && r[4] !== undefined);
  assert.ok(nonEmptyColE.some((r) => Number(r[4]) > fyCalendar.months[35].startSerial), "Includes 37th sentinel month header in Col E");
  assert.ok(
    synth.formulasGrid.some((r) => typeof r?.[178] === "string" && r[178].includes("FILTER(OutgNotes!")),
    "Emits Monthly!$FW contractor FILTER formulas"
  );
});

test("14. checkAndSyncClientSheetBridge repairs blank/drifted OutgNotes!G13:AV111 cells from Outgoings notes even when Outgoings notes match baseline", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(6951),
    clientName: "Client Cat6 OutgNotes Mirror",
    clientSheetId: "real-sheet-cat6-mirror",
    masterSheetId: "sb-master-cat6-mirror",
    reconSheetId: "sb-recon-cat6-mirror",
  });
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
  };
  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });
  invalidateMasterEngineCache();
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const initialTabs = [...BRIDGE_BIDIRECTIONAL_TABS, "Budget", "KeyInfo", "OutgNotes"];
  const initialRecs = await projectRelationalTabsForBridge(ctx, initialTabs, {
    includeNotes: true,
  });

  // Inject a valid contractor note into Supabase Outgoings!AM23 (r0=22, c0=38) AND baseline,
  // while leaving Google Sheet OutgNotes!AM23 blank to simulate an unmirrored cell.
  const testNote = "{App ID: PLACE-EXP-Jun-27-Test-3441}{Amt: 4032.00}{Status: }{Rec date: 5-Jul-27}{Pay date: 28-Jul-27}{Description: Placeholder Entry}";
  const { error: itemErr } = await h.supabase.from("pulse_outgoing_items").insert({
    id: makeSyntheticUuid(6952),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 0,
    sheet_row_num: 23,
    name: "Contractor J1",
    vat_applicable: "No",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { "38": 4032 },
    monthly_ym_amounts: { "2027-06": 4032 },
    raw_scalars: { "0": "Contractor J1", "1": "No", "4": 1 },
    cell_notes: { "38": testNote },
    field_notes: { "ym:2027-06": testNote },
  });
  assert.equal(itemErr, null);

  const reloadedOutg = await projectRelationalTabsForBridge(ctx, ["Outgoings"], {
    includeNotes: true,
  });
  initialRecs.Outgoings = reloadedOutg.Outgoings;

  const baselineTabs = {};
  const sheetTabs = {};
  let nextGid = 1;
  for (const t of initialTabs) {
    const rec = initialRecs[t] || { values_grid: [], formulas_grid: [], notes_grid: {} };
    const vals = structuredClone(rec.values_grid || []);
    const forms = structuredClone(
      Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0 ? rec.formulas_grid : vals
    );
    const notes = {};
    for (const [k, v] of Object.entries(rec.notes_grid || {})) {
      if (!k.startsWith("__") && v) notes[k] = String(v);
    }
    baselineTabs[t] = {
      values: structuredClone(vals),
      notes: structuredClone(notes),
      noteBoundsVersion: 3,
    };
    sheetTabs[t] = {
      sheetId: nextGid++,
      values: structuredClone(vals),
      formulas: forms,
      notes: structuredClone(notes),
      rowCount: Math.max(vals.length, t === "Confirmed" || t === "Pipeline" ? 50 : 310),
      colCount: Math.max(60, vals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)),
    };
  }
  // Break ONLY Google Sheet OutgNotes!AM23 (r0=22, c0=38) -> "" while Outgoings!AM23 note matches baseline
  while (sheetTabs.OutgNotes.values.length <= 22) sheetTabs.OutgNotes.values.push([]);
  sheetTabs.OutgNotes.values[22][38] = "";

  h.supabase.__setRows("pulse_sheet_bridge_baselines", [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      drive_version: "0",
      note_bounds_version: 3,
      tabs: baselineTabs,
    },
  ]);
  h.rawSheets.__setBook(f.clientSheetId, { tabs: sheetTabs });

  const syncRes = await checkAndSyncClientSheetBridge(f.clientName, {
    direction: "both",
    force: true,
    trigger: "manual",
  });
  assert.equal(syncRes.success, true);

  const repairedOutgNotes = h.rawSheets
    .__getBook(f.clientSheetId)
    ?.sheets?.find((s) => s.properties.title === "OutgNotes");
  assert.equal(
    repairedOutgNotes?.values?.[22]?.[38],
    testNote,
    "OutgNotes!AM23 must self-heal from Outgoings note even when Outgoings notes match baseline"
  );
});

test("15. filterActiveCircuitBreakerTrips_ auto-recovers sheet_bridge trips after clean sync and filters non-live/test clients", () => {
  const now = Date.parse("2026-12-03T20:30:00.000Z");
  const liveClientNames = new Set(["rascal ventures", "eleven", "orinoco communications"]);

  const recentTrips = [
    // Recovered Rascal Ventures repeated 10-min trips (latest at 20:00:39Z; clean outbound sync at 20:09:28Z)
    { at: "2026-12-03T20:00:39.226Z", clientName: "Rascal Ventures", subsystem: "sheet_bridge", tabName: "Confirmed", reason: "Row-shift trip" },
    { at: "2026-12-03T19:50:40.367Z", clientName: "Rascal Ventures", subsystem: "sheet_bridge", tabName: "Confirmed", reason: "Row-shift trip" },
    // Clean no-op sync via lastSuccessAt on Eleven
    { at: "2026-12-03T18:00:00.000Z", clientName: "Eleven", subsystem: "sheet_bridge", tabName: "Outgoings", reason: "Trip" },
    // Active unrecovered trip on Orinoco Communications (lastError still set + older clean sync)
    { at: "2026-12-03T19:00:00.000Z", clientName: "Orinoco Communications", subsystem: "sheet_bridge", tabName: "Confirmed", reason: "Still broken latest" },
    { at: "2026-12-03T18:50:00.000Z", clientName: "Orinoco Communications", subsystem: "sheet_bridge", tabName: "Confirmed", reason: "Older duplicate trip" },
    // Ignored APPTEST & non-live/archived client
    { at: "2026-12-03T20:10:00.000Z", clientName: "APPTEST", subsystem: "sheet_bridge", tabName: "Confirmed", reason: "Test trip" },
    { at: "2026-12-03T20:10:00.000Z", clientName: "Archived Co", subsystem: "sheet_bridge", tabName: "Confirmed", reason: "Archived trip" },
    // Expired (>24h) trip
    { at: "2026-12-02T19:00:00.000Z", clientName: "Eleven", subsystem: "sheet_bridge", tabName: "Confirmed", reason: "Old trip" },
  ];

  const bridgeStateByClient = new Map([
    [
      "rascal ventures",
      {
        lastError: "",
        lastOutboundAt: "2026-12-03T20:09:28.462Z",
      },
    ],
    [
      "eleven",
      {
        lastError: "",
        lastSuccessAt: "2026-12-03T18:10:00.000Z",
      },
    ],
    [
      "orinoco communications",
      {
        lastError: "Bridge error: Row-shift trip",
        lastSuccessAt: "2026-12-03T19:05:00.000Z",
      },
    ],
  ]);

  const active = filterActiveCircuitBreakerTrips_({
    recentTrips,
    now,
    liveClientNames,
    bridgeStateByClient,
  });

  assert.equal(active.length, 1, "Only unresolved live client trip should remain active and deduplicated");
  assert.equal(active[0].clientName, "Orinoco Communications");
  assert.equal(active[0].reason, "Still broken latest");

  // Clean non-error recentLogs entry also marks recovery when lastError is cleared
  const viaRecentLog = filterActiveCircuitBreakerTrips_({
    recentTrips: [{ at: "2026-12-03T19:00:00.000Z", clientName: "Orinoco Communications", subsystem: "sheet_bridge", reason: "Trip" }],
    now,
    liveClientNames,
    bridgeStateByClient: new Map([
      [
        "orinoco communications",
        {
          lastError: "",
          recentLogs: [{ timestamp: "2026-12-03T19:15:00.000Z", summary: "In sync — no differences found" }],
        },
      ],
    ]),
  });
  assert.equal(viaRecentLog.length, 0, "Clean non-error recentLogs entry after trip recovers sheet_bridge");
});

test("16. filterActiveCircuitBreakerTrips_ auto-recovers non-bridge subsystems only after a clean matching post-trip run", () => {
  const now = Date.parse("2026-12-03T20:30:00.000Z");
  const liveClientNames = new Set(["ayefour design", "get better", "anrpr", "the anteroom", "beyond the blueprint"]);

  const recentTrips = [
    // Cleared by clean matching run
    { at: "2026-12-03T10:00:00.000Z", clientName: "Ayefour Design", subsystem: "accounting_invoices", reason: "Inv collapsed" },
    { at: "2026-12-03T10:00:00.000Z", clientName: "Get Better", subsystem: "crm_pull", reason: "CRM swing" },
    // Different subsystem ran cleanly after trip -> must NOT clear accounting_invoices
    { at: "2026-12-03T10:00:00.000Z", clientName: "ANRPR", subsystem: "accounting_invoices", reason: "Still unresolved inv" },
    // Latest matching run completed "with errors" or paused -> must NOT clear
    { at: "2026-12-03T10:00:00.000Z", clientName: "The Anteroom", subsystem: "accounting_direct_costs", reason: "Exp truncated" },
    // Clean run at 12:00 followed by a Failed run at 14:00 -> latest run failed so trip remains active
    { at: "2026-12-03T10:00:00.000Z", clientName: "Beyond the Blueprint", subsystem: "outgoings_push", reason: "Push aborted" },
  ];

  const execLogs = [
    {
      client_name: "Ayefour Design",
      function_name: "runAgencyAutomator (Invoice, CRM)",
      status: "Completed",
      summary: "INVOICES: No changes required. | CRM: CRM sync paused (job count changed by >25%)",
      executed_at: "2026-12-03T12:00:00.000Z",
    },
    {
      client_name: "Get Better",
      function_name: "PullCRMBasedOn",
      status: "Completed",
      summary: "Pull CRM completed in 2.4s",
      executed_at: "2026-12-03T11:30:00.000Z",
    },
    {
      client_name: "ANRPR",
      function_name: "runAgencyAutomator (Expense)",
      status: "Completed",
      summary: "EXPENSES: No changes required.",
      executed_at: "2026-12-03T15:00:00.000Z",
    },
    {
      client_name: "The Anteroom",
      function_name: "runAgencyAutomator (Expense)",
      status: "Completed",
      summary: "EXPENSES: Adjustments made with errors.",
      executed_at: "2026-12-03T15:00:00.000Z",
    },
    {
      client_name: "Beyond the Blueprint",
      function_name: "pushOutgoingsToClientSheet",
      status: "Completed",
      summary: "Pushed Outgoings to Client Sheet",
      executed_at: "2026-12-03T12:00:00.000Z",
    },
    {
      client_name: "Beyond the Blueprint",
      function_name: "pushOutgoingsToClientSheet",
      status: "Failed",
      summary: "Push Outgoings aborted safely",
      executed_at: "2026-12-03T14:00:00.000Z",
    },
  ];

  const active = filterActiveCircuitBreakerTrips_({
    recentTrips,
    now,
    liveClientNames,
    execLogs,
  });

  assert.deepEqual(
    active.map((t) => `${t.clientName}:${t.subsystem}`).sort(),
    [
      "ANRPR:accounting_invoices",
      "Beyond the Blueprint:outgoings_push",
      "The Anteroom:accounting_direct_costs",
    ],
    "Clean matching runs recover their own subsystem without false positives on unrelated or errored runs"
  );
});

test("17. filterActiveSafetyAbortExecLogs_ deduplicates to latest run per (client_name, function_name) and skips APPTEST", () => {
  const liveClientNames = new Set(["rascal ventures", "eleven"]);
  const active = filterActiveSafetyAbortExecLogs_({
    liveClientNames,
    execLogs: [
      // Rascal Ventures aborted at 18:00 then succeeded cleanly at 19:00 -> resolved
      {
        client_name: "Rascal Ventures",
        function_name: "runAgencyAutomator (Invoice)",
        status: "Completed",
        summary: "INVOICES: No changes required.",
        executed_at: "2026-12-03T19:00:00.000Z",
      },
      {
        client_name: "Rascal Ventures",
        function_name: "runAgencyAutomator (Invoice)",
        status: "Failed",
        summary: "Row-shift circuit breaker tripped",
        executed_at: "2026-12-03T18:00:00.000Z",
      },
      // Eleven aborted latest run on CRM -> still active
      {
        client_name: "Eleven",
        function_name: "runAgencyAutomator (CRM)",
        status: "Failed",
        summary: "CRM field-collapse circuit breaker tripped",
        executed_at: "2026-12-03T18:30:00.000Z",
      },
      // APPTEST ignored
      {
        client_name: "APPTEST",
        function_name: "runAgencyAutomator (Invoice)",
        status: "Failed",
        summary: "Write aborted safely",
        executed_at: "2026-12-03T19:10:00.000Z",
      },
    ],
  });

  assert.equal(active.length, 1);
  assert.equal(active[0].client_name, "Eleven");
});

test("18. isTransientBridgeNetworkError_ debounces transient DNS/network/5xx bridge errors while preserving immediate structural/auth errors", () => {
  assert.equal(
    isTransientBridgeNetworkError_(
      "request to https://www.googleapis.com/drive/v3/files/11qTHv61xNN1UzqfStQuyS9-buGptz3xbdvn6YbH6M0A?fields=version%2CmodifiedTime%2ClastModifyingUser%28emailAddress%2CdisplayName%29&supportsAllDrives=true failed, reason: getaddrinfo ENOTFOUND www.googleapis.com"
    ),
    true
  );
  assert.equal(isTransientBridgeNetworkError_("read ECONNRESET"), true);
  assert.equal(isTransientBridgeNetworkError_("connect ETIMEDOUT 142.250.187.202:443"), true);
  assert.equal(isTransientBridgeNetworkError_("Google Sheets API HTTP 503 service unavailable"), true);
  assert.equal(isTransientBridgeNetworkError_("429 rate limit exceeded"), true);
  assert.equal(
    isTransientBridgeNetworkError_("<title>supabase.co | 522: Connection timed out</title>"),
    true
  );
  assert.equal(
    isTransientBridgeNetworkError_(
      'pulse_retainer_periods read failed: <!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![end'
    ),
    true
  );
  assert.equal(isTransientBridgeNetworkError_("Cloudflare HTTP 520"), true);
  assert.equal(isTransientBridgeNetworkError_("524 A timeout occurred"), true);

  assert.equal(isTransientBridgeNetworkError_("Row-shift circuit breaker tripped on Confirmed"), false);
  assert.equal(isTransientBridgeNetworkError_("HTTP 403 Forbidden: permission denied"), false);
  assert.equal(isTransientBridgeNetworkError_("<!DOCTYPE html><title>403 Forbidden</title>"), false);
  assert.equal(isTransientBridgeNetworkError_("<!DOCTYPE html><title>401 Unauthorized</title>"), false);
  assert.equal(isTransientBridgeNetworkError_("Invalid range: Outgoings!A1:Z999"), false);
  assert.equal(isTransientBridgeNetworkError_(""), false);
});

test("19. computeYear0 totals.R13 and totals.R14 match verbatim =SUM(G:R) numeric 0 when monthly cells are blank in GP mode", () => {
  const year0Rows = [{ row_index: 4, fy0_months: new Array(12).fill(1000) }];
  const gpRes = computeYear0({
    year0Lines: year0Rows,
    tenantKeyInfo: { use_gross_profit_method: "Yes", direct_costs_mode: "Contractors", revenue_or_income_mode: "Revenue" },
  });
  assert.equal(gpRes.rows.R13[0], "");
  assert.equal(gpRes.rows.R14[0], "");
  assert.equal(gpRes.totals.R13, 0, "Col T R13 (=SUM(G13:R13)) evaluates to 0 over blank cells in GP mode");
  assert.equal(gpRes.totals.R14, 0, "Col T R14 (=SUM(G14:R14)) evaluates to 0 over blank cells in GP mode");

  const noGpRes = computeYear0({
    year0Lines: year0Rows,
    tenantKeyInfo: { use_gross_profit_method: "No", direct_costs_mode: "Contractors", revenue_or_income_mode: "Revenue" },
  });
  assert.equal(noGpRes.totals.R13, "");
  assert.equal(noGpRes.totals.R14, "");
});

test("20. filterActiveSyncFailures_ skips APPTEST, auto-recovers healStaleAutomatorLocks_ after clean run, and catches Completed automator error summaries", () => {
  const liveClientNames = new Set(["apptest", "get better", "incredibble", "beyond the blueprint", "anrpr"]);

  const active = filterActiveSyncFailures_({
    liveClientNames,
    execLogs: [
      // APPTEST must be excluded even if present in liveClientNames
      {
        client_name: "APPTEST",
        function_name: "healStaleAutomatorLocks_",
        status: "Failed",
        summary: "Error: CRM Sequence Timeout",
        executed_at: "2026-12-04T09:50:01.000Z",
      },
      // Get Better timed out on CRM at 09:00 then succeeded cleanly at 09:30 -> recovered
      {
        client_name: "Get Better",
        function_name: "runAgencyAutomator (CRM)",
        status: "Completed",
        summary: "CRM: No changes required",
        executed_at: "2026-12-04T09:30:00.000Z",
      },
      {
        client_name: "Get Better",
        function_name: "healStaleAutomatorLocks_",
        status: "Failed",
        summary: "Error: CRM Sequence Timeout",
        executed_at: "2026-12-04T09:00:00.000Z",
      },
      // Incredibble had Expense timeout at 09:10 with no subsequent clean Expense run (only Invoice ran) -> stays active
      {
        client_name: "Incredibble",
        function_name: "runAgencyAutomator (Invoice)",
        status: "Completed",
        summary: "INVOICES: No changes required.",
        executed_at: "2026-12-04T09:30:00.000Z",
      },
      {
        client_name: "Incredibble",
        function_name: "healStaleAutomatorLocks_",
        status: "Failed",
        summary: "Error: Expenses Sequence Timeout",
        executed_at: "2026-12-04T09:10:00.000Z",
      },
      // Beyond the Blueprint logged status Completed but summary has EXPENSES: Error -> must be flagged
      {
        client_name: "Beyond the Blueprint",
        function_name: "runAgencyAutomator (Expense)",
        status: "Completed",
        summary: "EXPENSES: Error: Expenses Sequence",
        executed_at: "2026-12-04T08:50:23.000Z",
      },
      // ANRPR had an intentional CRM sync guard pause -> must NOT be flagged as a sync failure
      {
        client_name: "ANRPR",
        function_name: "runAgencyAutomator (CRM)",
        status: "Completed",
        summary: "CRM: CRM sync paused (job count changed by >25%)",
        executed_at: "2026-12-04T09:40:00.000Z",
      },
    ],
  });

  assert.equal(active.length, 2);
  assert.ok(active.some((s) => s.startsWith("Incredibble (healStaleAutomatorLocks_:")));
  assert.ok(active.some((s) => s.startsWith("Beyond the Blueprint (runAgencyAutomator (Expense):")));
});

test("21. computeSheetBridgePendingSync_ detects active syncs & outbound bridge lag while ignoring errored or settled bridges", () => {
  const nowMs = Date.parse("2026-12-04T10:51:00.000Z");

  // 1. Active in_flight_since -> true
  assert.equal(
    computeSheetBridgePendingSync_({
      nowMs,
      bridgeState: { lastError: "", lastOutboundAt: "2026-12-04T10:40:00.000Z" },
      latestSourceMs: 0,
      scheduleRow: { flags: { in_flight_since: "2026-12-04T10:50:05.000Z" } },
    }),
    true
  );

  // 2. Sync finished 28s ago (< 3m), outbound bridge has not pushed since sync started -> true (Beyond the Blueprint 10:50Z race)
  assert.equal(
    computeSheetBridgePendingSync_({
      nowMs,
      bridgeState: { lastError: "", lastOutboundAt: "2026-12-04T08:51:19.000Z" },
      latestSourceMs: Date.parse("2026-12-04T10:50:32.000Z"),
      scheduleRow: { flags: {}, last_exp_run: "2026-12-04T10:50:32.000Z" },
    }),
    true
  );

  // 3. Bridge already pushed AFTER source update & sync -> false
  assert.equal(
    computeSheetBridgePendingSync_({
      nowMs: Date.parse("2026-12-04T10:55:00.000Z"),
      bridgeState: { lastError: "", lastOutboundAt: "2026-12-04T10:51:02.000Z" },
      latestSourceMs: Date.parse("2026-12-04T10:50:32.000Z"),
      scheduleRow: { flags: {}, last_exp_run: "2026-12-04T10:50:32.000Z" },
    }),
    false
  );

  // 4. Bridge has an active lastError -> false (must not mask genuine bridge failures)
  assert.equal(
    computeSheetBridgePendingSync_({
      nowMs,
      bridgeState: { lastError: "Permission denied", lastOutboundAt: "2026-12-04T08:51:19.000Z" },
      latestSourceMs: Date.parse("2026-12-04T10:50:32.000Z"),
      scheduleRow: { flags: { in_flight_since: "2026-12-04T10:50:05.000Z" } },
    }),
    false
  );

  // 5. Source lag older than 25m -> false (persistent drift must be surfaced)
  assert.equal(
    computeSheetBridgePendingSync_({
      nowMs,
      bridgeState: { lastError: "", lastOutboundAt: "2026-12-04T09:00:00.000Z" },
      latestSourceMs: Date.parse("2026-12-04T10:15:00.000Z"),
      scheduleRow: { flags: {} },
    }),
    false
  );
});

test("22. evaluateClientParityNotificationTransition_ enforces 2-run debounce, suppresses bridgePendingSync, and resets on brand-new category", () => {
  const cashRow = {
    clientName: "Beyond the Blueprint",
    dashboardMismatchCount: 0,
    cashMismatchCount: 54,
    relationalMismatchCount: 0,
    totalMismatchCount: 54,
    bridgePendingSync: false,
    sampleMismatches: [{ tab: "Cash", cell: "AA4", rowLabel: "Opening balance", sheetValue: -102956, supabaseValue: -108387 }],
  };

  // A. Sheet-only bridgePendingSync overlap is suppressed cleanly without emailing or disturbing state
  const suppressed = evaluateClientParityNotificationTransition_({
    name: "Beyond the Blueprint",
    enrichedRow: { ...cashRow, bridgePendingSync: true },
    fp: "0:54:0|Cash:AA4",
    nowIso: "2026-12-04T10:51:18.000Z",
    prevNotified: null,
    prevPending: null,
  });
  assert.equal(suppressed.shouldNotify, false);
  assert.equal(suppressed.suppressedByBridgePending, true);

  // B. Previous alert was ONLY Year0Data (already resolved), now a brand-new Cash diff arrives on Run 1 -> debounce (count=1), NO email
  const run1BrandNewCat = evaluateClientParityNotificationTransition_({
    name: "Beyond the Blueprint",
    enrichedRow: cashRow,
    fp: "0:54:0|Cash:AA4",
    nowIso: "2026-12-04T10:51:18.000Z",
    prevNotified: {
      fingerprint: "0:0:1|Year0:R14C20",
      tabs: ["Native client calc (Year0Data)"],
    },
    prevPending: null,
  });
  assert.equal(run1BrandNewCat.shouldNotify, false);
  assert.equal(run1BrandNewCat.nextNotified, null, "Resolved previous category should be cleared");
  assert.equal(run1BrandNewCat.nextPending?.count, 1);
  assert.deepEqual(run1BrandNewCat.nextPending?.tabs, ["Cash"]);

  // C. If Cash clears on next hourly run -> pending cleared cleanly, zero email sent
  const run2Cleared = evaluateClientParityNotificationTransition_({
    name: "Beyond the Blueprint",
    enrichedRow: { ...cashRow, cashMismatchCount: 0, totalMismatchCount: 0, sampleMismatches: [] },
    fp: "",
    nowIso: "2026-12-04T11:51:00.000Z",
    prevNotified: run1BrandNewCat.nextNotified,
    prevPending: run1BrandNewCat.nextPending,
  });
  assert.equal(run2Cleared.shouldNotify, false);
  assert.equal(run2Cleared.nextPending, null);

  // D. If Cash STILL fails on Run 2 -> emails cleanly!
  const run2Persistent = evaluateClientParityNotificationTransition_({
    name: "Beyond the Blueprint",
    enrichedRow: cashRow,
    fp: "0:54:0|Cash:AA4",
    nowIso: "2026-12-04T11:51:00.000Z",
    prevNotified: run1BrandNewCat.nextNotified,
    prevPending: run1BrandNewCat.nextPending,
  });
  assert.equal(run2Persistent.shouldNotify, true);
  assert.equal(run2Persistent.nextPending, null);
  assert.equal(run2Persistent.nextNotified?.fingerprint, "0:54:0|Cash:AA4");

  // E. High-severity anomaly drop still emails immediately on Run 1
  const anomalyRun1 = evaluateClientParityNotificationTransition_({
    name: "Get Better",
    enrichedRow: {
      clientName: "Get Better",
      dashboardMismatchCount: 0,
      cashMismatchCount: 0,
      relationalMismatchCount: 1,
      totalMismatchCount: 1,
      sampleMismatches: [{ tab: "Anomaly guard", cell: "confirmedJobsCount" }],
    },
    fp: "0:0:1|Anomaly",
    anomalyDiffsCount: 1,
    nowIso: "2026-12-04T11:51:00.000Z",
  });
  assert.equal(anomalyRun1.shouldNotify, true);
});

test("23. Job Costing legacy static and hybrid row edits preserve static values, avoid bogus JC formula stamping, and still warn on custom formulas", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(6990),
    clientName: "Beyond the Blueprint Static JC Test",
    clientSheetId: "real-sheet-cat6-jc-static",
    masterSheetId: "sb-master-cat6-jc-static",
    reconSheetId: "sb-recon-cat6-jc-static",
  });

  const legacyRowId = makeSyntheticUuid(6991);
  const hybridRowId = makeSyntheticUuid(6992);
  const customFormulaRowId = makeSyntheticUuid(6993);

  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: legacyRowId,
      tab_type: "confirmed",
      sort_order: 21,
      sheet_row_num: 21,
      sheet_child_row_count: 0,
      customer_name: "British Heart Foundation",
      job_name: "Purchase order 0000240884",
      project_code: "",
      revenue: 3437.5,
      direct_costs: 2750,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "PL2 - Business Advisory",
      start_date: "1-Jan-25",
      end_date: "31-Jan-25",
      is_job_costing: true,
      jc_start_date: "",
      jc_end_date: "",
      jc_job_revenue: null,
      jc_contractor_costs: null,
      jc_inv_no: "0030",
      custom_formulas: {},
      raw_scalars: {
        "0": "British Heart Foundation",
        "1": "Purchase order 0000240884",
        "27": "0030",
        "32": 3437.5,
        "33": 2750,
        "34": "Yes",
        "35": "Project",
        "36": "PL2 - Business Advisory",
        "37": 45658,
        "38": 45688,
      },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: hybridRowId,
      tab_type: "confirmed",
      sort_order: 25,
      sheet_row_num: 25,
      sheet_child_row_count: 0,
      customer_name: "Octopus Investments Limited",
      job_name: "Ventures Workshop",
      revenue: 20800,
      direct_costs: 8320,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Mar-25",
      end_date: "30-Apr-25",
      is_job_costing: true,
      jc_start_date: "",
      jc_end_date: "",
      jc_job_revenue: 20800,
      jc_contractor_costs: null,
      recharged_expenses: 400.06,
      custom_formulas: {
        "0:32": '=if(I25=0,"",I25)',
      },
      raw_scalars: {
        "8": 20800,
        "17": 400.06,
        "32": 20800,
        "33": 8320,
        "37": 45717,
        "38": 45777,
      },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: customFormulaRowId,
      tab_type: "confirmed",
      sort_order: 30,
      sheet_row_num: 30,
      sheet_child_row_count: 0,
      customer_name: "Custom Formula Co",
      job_name: "Custom Tab Link",
      revenue: 5000,
      direct_costs: 1000,
      start_date: "1-May-25",
      end_date: "31-May-25",
      is_job_costing: true,
      jc_start_date: "",
      jc_end_date: "",
      jc_job_revenue: null,
      jc_contractor_costs: null,
      custom_formulas: {
        "0:32": "=CustomTab!B5",
      },
      raw_scalars: {
        "32": 5000,
        "33": 1000,
        "37": 45778,
        "38": 45808,
      },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  h.rawSheets.__failNext({ method: "*", error: new Error("Should not call Google Sheets in Test 23") });

  // Case A1: Edit Direct Costs (AH21) to £0.00 on legacy static row -> updates direct_costs cleanly without stamping JC formulas or wiping revenue/dates
  const ahRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 21,
    jobUuid: legacyRowId,
    normalizedUpdates: [{ _coord: { colLetters: "AH", rowNum: 21 }, value: "£0.00" }],
  });
  assert.equal(ahRes.handled, true);
  assert.equal(ahRes.success, true);

  let row21 = h.supabase.__getRows("pulse_jobs").find((j) => j.id === legacyRowId);
  assert.equal(row21.direct_costs, 0, "Case A1: AH21 updated to 0 directly");
  assert.equal(row21.revenue, 3437.5, "Case A1: static revenue preserved");
  assert.equal(row21.start_date, "1-Jan-25", "Case A1: static start_date preserved");
  assert.equal(row21.end_date, "31-Jan-25", "Case A1: static end_date preserved");
  assert.equal(row21.jc_contractor_costs, null, "Case A1: Col K must stay null");
  for (const forbiddenKey of ["0:10", "0:12", "0:13", "0:14", "0:20", "0:32", "0:33", "0:37", "0:38"]) {
    assert.equal(row21.custom_formulas?.[forbiddenKey], undefined, `Case A1: must not stamp ${forbiddenKey}`);
  }

  // Case A2: Single-field edit of Revenue (AG21) on legacy static row keeps row static without stamping JC formulas
  const agRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "AG",
    targetRow: 21,
    jobUuid: legacyRowId,
    safeValue: "4000",
  });
  assert.equal(agRes.handled, true);
  assert.equal(agRes.success, true);

  row21 = h.supabase.__getRows("pulse_jobs").find((j) => j.id === legacyRowId);
  assert.equal(row21.revenue, 4000, "Case A2: AG21 updated to 4000 directly");
  assert.equal(row21.direct_costs, 0, "Case A2: direct_costs preserved at 0");
  assert.equal(row21.start_date, "1-Jan-25", "Case A2: start_date preserved");
  assert.equal(row21.end_date, "31-Jan-25", "Case A2: end_date preserved");
  assert.equal(row21.jc_job_revenue, null, "Case A2: Col I must stay null");
  for (const forbiddenKey of ["0:10", "0:12", "0:13", "0:14", "0:20", "0:32", "0:33", "0:37", "0:38"]) {
    assert.equal(row21.custom_formulas?.[forbiddenKey], undefined, `Case A2: must not stamp ${forbiddenKey}`);
  }

  // Case B1: Phase 1 unified AG edit writes directly to revenue without redirecting to retired Col I, keeping static AH/AL/AM intact
  const hybridAgRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 25,
    jobUuid: hybridRowId,
    normalizedUpdates: [{ _coord: { colLetters: "AG", rowNum: 25 }, value: "22000" }],
  });
  assert.equal(hybridAgRes.handled, true);
  assert.equal(hybridAgRes.success, true);

  let row25 = h.supabase.__getRows("pulse_jobs").find((j) => j.id === hybridRowId);
  assert.equal(row25.revenue, 22000, "Case B1: AG writes 22000 directly");
  assert.equal(row25.custom_formulas?.["0:32"], undefined, "Case B1: legacy AG=if(I...) mirror cleared on direct Phase 1 write");
  assert.equal(row25.direct_costs, 8320, "Case B1: static AH preserved");
  assert.equal(row25.start_date, "1-Mar-25", "Case B1: static AL preserved");
  assert.equal(row25.end_date, "30-Apr-25", "Case B1: static AM preserved");
  for (const forbiddenKey of ["0:12", "0:13", "0:14", "0:20", "0:33", "0:37", "0:38"]) {
    assert.equal(row25.custom_formulas?.[forbiddenKey], undefined, `Case B1: must not stamp ${forbiddenKey}`);
  }

  // Case B2: Hybrid row edit AH -> writes AH directly (does not redirect to K), preserves revenue & dates
  const hybridAhRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 25,
    jobUuid: hybridRowId,
    normalizedUpdates: [{ _coord: { colLetters: "AH", rowNum: 25 }, value: "9000" }],
  });
  assert.equal(hybridAhRes.handled, true);
  assert.equal(hybridAhRes.success, true);

  row25 = h.supabase.__getRows("pulse_jobs").find((j) => j.id === hybridRowId);
  assert.equal(row25.direct_costs, 9000, "Case B2: AH written directly");
  assert.equal(row25.jc_contractor_costs, null, "Case B2: K untouched");
  assert.equal(row25.revenue, 22000, "Case B2: revenue preserved");
  assert.equal(row25.custom_formulas?.["0:32"], undefined, "Case B2: no stale AG=if(I...) mirror formula");
  assert.equal(row25.start_date, "1-Mar-25", "Case B2: start_date preserved");
  assert.equal(row25.end_date, "30-Apr-25", "Case B2: end_date preserved");

  // Case C: Custom non-JC formula in AG (=CustomTab!B5) triggers 409 warning instead of silently redirecting to I
  const customRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 30,
    jobUuid: customFormulaRowId,
    isSysAdmin: true,
    normalizedUpdates: [{ _coord: { colLetters: "AG", rowNum: 30 }, value: "6000" }],
  });
  assert.equal(customRes.handled, true);
  assert.equal(customRes.statusCode, 409, "Case C: custom formula in AG warns with 409");
  assert.equal(customRes.requiresFormulaOverride, true);
  assert.equal(customRes.formulaConflicts?.[0]?.cellRef, "AG30", "Case C: conflict reported on AG30, not I30");
});

test("24. Execution-log auto-recovery covers parity monitor consecutive failures and Watchdog cross-function sync/abort alerts", () => {
  const nowMs = Date.parse("2026-12-05T10:30:00.000Z");

  // 1) Eleven exact reproduction: 2 healStaleAutomatorLocks_ CRM timeouts -> clean runAgencyAutomator (CRM) recovers parity monitor
  const elevenRecoveredLogs = [
    { client_name: "Eleven", function_name: "runAgencyAutomator (CRM)", status: "Completed", summary: "CRM: CRM Updates Applied", executed_at: "2026-12-05T07:32:12.000Z" },
    { client_name: "Eleven", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: CRM Sequence Timeout", executed_at: "2026-12-05T07:30:03.000Z" },
    { client_name: "Eleven", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: CRM Sequence Timeout", executed_at: "2026-12-05T07:20:01.000Z" },
  ];
  assert.equal(
    filterActiveConsecutiveSyncFailures_({ execLogs: elevenRecoveredLogs, nowMs }).length,
    0,
    "Eleven recovered CRM timeouts should not raise parity monitor alert"
  );
  assert.equal(
    filterActiveSyncFailures_({ execLogs: elevenRecoveredLogs }).length,
    0,
    "Eleven recovered CRM timeouts should not raise Watchdog alert"
  );

  // 2) healStaleAutomatorLocks_ Invoice & Expense timeouts + partitioning + non-recovery when only unrelated sequence ran or newer matching run failed
  const healCaseLogs = [
    // ClientA: 2 Invoice timeouts recovered by clean Invoice run
    { client_name: "ClientA", function_name: "runAgencyAutomator (Invoice)", status: "Completed", summary: "INVOICES: No changes required.", executed_at: "2026-12-05T08:10:00.000Z" },
    { client_name: "ClientA", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: Invoice Sequence Timeout", executed_at: "2026-12-05T08:00:00.000Z" },
    { client_name: "ClientA", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: Invoice Sequence Timeout", executed_at: "2026-12-05T07:40:00.000Z" },
    // ClientB: 2 Expense timeouts with ONLY CRM completing afterward -> NOT recovered
    { client_name: "ClientB", function_name: "runAgencyAutomator (CRM)", status: "Completed", summary: "CRM: No changes required", executed_at: "2026-12-05T08:10:00.000Z" },
    { client_name: "ClientB", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: Expenses Sequence Timeout", executed_at: "2026-12-05T08:00:00.000Z" },
    { client_name: "ClientB", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: Expenses Sequence Timeout", executed_at: "2026-12-05T07:40:00.000Z" },
    // ClientC: 1 Invoice timeout + 1 CRM timeout -> partitioned separately (neither has 2 consecutive in same sequence for parity monitor)
    { client_name: "ClientC", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: Invoice Sequence Timeout", executed_at: "2026-12-05T08:00:00.000Z" },
    { client_name: "ClientC", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: CRM Sequence Timeout", executed_at: "2026-12-05T07:40:00.000Z" },
    // ClientD: Expense timeout followed by Completed-with-errors Expense run -> still unresolved
    { client_name: "ClientD", function_name: "runAgencyAutomator (Expense)", status: "Completed", summary: "EXPENSES: Adjustments made with errors.", executed_at: "2026-12-05T09:00:00.000Z" },
    { client_name: "ClientD", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: Expenses Sequence Timeout", executed_at: "2026-12-05T08:00:00.000Z" },
    { client_name: "ClientD", function_name: "healStaleAutomatorLocks_", status: "Failed", summary: "Error: Expenses Sequence Timeout", executed_at: "2026-12-05T07:40:00.000Z" },
  ];
  const healParity = filterActiveConsecutiveSyncFailures_({ execLogs: healCaseLogs, nowMs });
  assert.deepEqual(
    healParity.map((x) => x.clientName).sort(),
    ["ClientB", "ClientD"],
    "Only genuinely unrecovered same-sequence timeout clients should trigger parity alert"
  );

  // 3) Combined runAgencyAutomator (Invoice, CRM): full recovery vs partial recovery vs pipe-delimited single-section failure
  const partialComboLogs = [
    // Generic crash on (Invoice, CRM) -> only Invoice recovered cleanly -> STILL alerts!
    { client_name: "ComboPartial", function_name: "runAgencyAutomator (Invoice)", status: "Completed", summary: "INVOICES: No changes required.", executed_at: "2026-12-05T09:00:00.000Z" },
    { client_name: "ComboPartial", function_name: "runAgencyAutomator (Invoice, CRM)", status: "Failed", summary: "Row-shift circuit breaker tripped", executed_at: "2026-12-05T08:00:00.000Z" },
    { client_name: "ComboPartial", function_name: "runAgencyAutomator (Invoice, CRM)", status: "Failed", summary: "Row-shift circuit breaker tripped", executed_at: "2026-12-05T07:00:00.000Z" },
    // Generic crash on (Invoice, CRM) -> BOTH Invoice and CRM recovered cleanly -> clears across all 3 filters!
    { client_name: "ComboFull", function_name: "runAgencyAutomator (CRM)", status: "Completed", summary: "CRM: CRM Updates Applied", executed_at: "2026-12-05T09:15:00.000Z" },
    { client_name: "ComboFull", function_name: "runAgencyAutomator (Invoice)", status: "Completed", summary: "INVOICES: No changes required.", executed_at: "2026-12-05T09:00:00.000Z" },
    { client_name: "ComboFull", function_name: "runAgencyAutomator (Invoice, CRM)", status: "Failed", summary: "Row-shift circuit breaker tripped", executed_at: "2026-12-05T08:00:00.000Z" },
    { client_name: "ComboFull", function_name: "runAgencyAutomator (Invoice, CRM)", status: "Failed", summary: "Row-shift circuit breaker tripped", executed_at: "2026-12-05T07:00:00.000Z" },
    // Section-scoped abort inside (Invoice, CRM): only CRM section failed -> clean CRM alone recovers!
    { client_name: "ComboScoped", function_name: "runAgencyAutomator (CRM)", status: "Completed", summary: "CRM: No changes required", executed_at: "2026-12-05T09:10:00.000Z" },
    { client_name: "ComboScoped", function_name: "runAgencyAutomator (Invoice, CRM)", status: "Failed", summary: "INVOICES: No changes required. | CRM: CRM sync aborted safely (circuit breaker)", executed_at: "2026-12-05T08:00:00.000Z" },
    { client_name: "ComboScoped", function_name: "runAgencyAutomator (Invoice, CRM)", status: "Failed", summary: "INVOICES: No changes required. | CRM: CRM sync aborted safely (circuit breaker)", executed_at: "2026-12-05T07:00:00.000Z" },
  ];
  assert.deepEqual(
    filterActiveConsecutiveSyncFailures_({ execLogs: partialComboLogs, nowMs }).map((x) => x.clientName),
    ["ComboPartial"],
    "Parity monitor clears full/section-scoped combo recoveries while preserving partial failures"
  );
  assert.deepEqual(
    filterActiveSyncFailures_({ execLogs: partialComboLogs }).map((s) => s.split(" ")[0]),
    ["ComboPartial"],
    "Watchdog Check #3 clears full/section-scoped combo recoveries while preserving partial failures"
  );
  assert.deepEqual(
    filterActiveSafetyAbortExecLogs_({ execLogs: partialComboLogs }).map((l) => l.client_name),
    ["ComboPartial"],
    "Watchdog Check #11 safety aborts clear when affected subsystem(s) recover cleanly"
  );

  // 4) Standalone pull/breakdown/push functions cross-recover via runAgencyAutomator + unmapped functions stay flagged + APPTEST ignored
  const standaloneLogs = [
    { client_name: "StandaloneCRM", function_name: "runAgencyAutomator (CRM)", status: "Completed", summary: "CRM: No changes required", executed_at: "2026-12-05T09:30:00.000Z" },
    { client_name: "StandaloneCRM", function_name: "PullCRMBasedOn", status: "Failed", summary: "CRM pull aborted safely", executed_at: "2026-12-05T08:30:00.000Z" },
    { client_name: "StandaloneCRM", function_name: "PullCRMBasedOn", status: "Failed", summary: "CRM pull aborted safely", executed_at: "2026-12-05T07:30:00.000Z" },

    { client_name: "StandaloneExp", function_name: "runAgencyAutomator (Expense)", status: "Completed", summary: "EXPENSES: No changes required.", executed_at: "2026-12-05T09:30:00.000Z" },
    { client_name: "StandaloneExp", function_name: "syncAccountingDataToSheet", status: "Failed", summary: "Error: API 503", executed_at: "2026-12-05T08:30:00.000Z" },
    { client_name: "StandaloneExp", function_name: "syncExpenseTransactionBreakdownToClientSheet_", status: "Failed", summary: "Breakdown failed", executed_at: "2026-12-05T08:25:00.000Z" },

    { client_name: "UnknownTaskCo", function_name: "customLegacyTask_", status: "Failed", summary: "Unexpected failure", executed_at: "2026-12-05T08:30:00.000Z" },
    { client_name: "UnknownTaskCo", function_name: "customLegacyTask_", status: "Failed", summary: "Unexpected failure", executed_at: "2026-12-05T07:30:00.000Z" },

    { client_name: "APPTEST", function_name: "customLegacyTask_", status: "Failed", summary: "Ignored test failure", executed_at: "2026-12-05T08:30:00.000Z" },
    { client_name: "APPTEST", function_name: "customLegacyTask_", status: "Failed", summary: "Ignored test failure", executed_at: "2026-12-05T07:30:00.000Z" },
  ];
  assert.deepEqual(
    filterActiveConsecutiveSyncFailures_({ execLogs: standaloneLogs, nowMs }).map((x) => x.clientName),
    ["UnknownTaskCo"],
    "Standalone PullCRMBasedOn clears via runAgencyAutomator (CRM), unmapped function alerts, APPTEST ignored"
  );
  assert.deepEqual(
    filterActiveSyncFailures_({ execLogs: standaloneLogs }).map((s) => s.split(" ")[0]),
    ["UnknownTaskCo"],
    "Watchdog clears PullCRMBasedOn/syncAccountingDataToSheet/syncExpenseTransactionBreakdown via runAgencyAutomator"
  );
  assert.deepEqual(
    filterActiveSafetyAbortExecLogs_({ execLogs: standaloneLogs }),
    [],
    "Standalone CRM safety abort recovers cleanly after runAgencyAutomator (CRM)"
  );
});

test("25. Cash formula-to-formula bridge push succeeds when Drive is unchanged despite stale formula baseline, and Phase 7A entity comparison matches child cols, verbatim raw dates/currency, and rowOffset slot ordering", async () => {
  // Part A: Sheet Bridge Cash!X22 formula-to-formula push & pure formula baseline refresh
  const makeCashGrid = (val, form) => {
    const g = Array.from({ length: 24 }, () => []);
    g[0] = ["Month", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", 46327];
    g[21][0] = "VAT adjustment";
    g[21][23] = val;
    if (form !== undefined) return g;
    return g;
  };
  const baseVals = makeCashGrid(0);
  const sheetVals = makeCashGrid(929.7);
  const sheetForms = Array.from({ length: 24 }, () => []);
  sheetForms[0] = [...baseVals[0]];
  sheetForms[21][0] = "VAT adjustment";
  sheetForms[21][23] = "=-(sum(X19:X21))";

  const supaValsEdited = makeCashGrid(2452.54);
  const supaFormsEdited = Array.from({ length: 24 }, () => []);
  supaFormsEdited[0] = [...baseVals[0]];
  supaFormsEdited[21][0] = "VAT adjustment";
  supaFormsEdited[21][23] = "=1522.84-SUM(X19:X21)";

  const outMerge = computeThreeWayTabMerge({
    tabName: "Cash",
    baselineValues: baseVals,
    sheetValues: sheetVals,
    sheetFormulas: sheetForms,
    supaValues: supaValsEdited,
    supaFormulas: supaFormsEdited,
    allowInbound: false,
    sheetUnchanged: true,
    directRelationalProjection: true,
  });
  const x22Out = outMerge.outboundCellChanges.find((c) => c.cellA1 === "X22");
  assert.ok(x22Out, "Part A1: X22 formula change must emit outbound push when Drive is unchanged");
  assert.equal(x22Out.isFormula, true);
  assert.equal(x22Out.to, "=1522.84-SUM(X19:X21)");
  assert.equal(outMerge.nextBaselineValues[21][23], 2452.54);

  // Cash is outbound-only on Google Sheet Bridge: accidental direct Sheet edits never come inbound and Supabase heals outbound
  const conflictMerge = computeThreeWayTabMerge({
    tabName: "Cash",
    baselineValues: baseVals,
    sheetValues: sheetVals,
    sheetFormulas: sheetForms,
    supaValues: supaValsEdited,
    supaFormulas: supaFormsEdited,
    allowInbound: true,
    sheetUnchanged: false,
    directRelationalProjection: true,
  });
  const x22Heal = conflictMerge.outboundCellChanges.find((c) => c.cellA1 === "X22");
  assert.ok(x22Heal, "Part A2: outbound-only Cash must heal direct Sheet drift outbound to Supabase value/formula");
  assert.equal(x22Heal.to, "=1522.84-SUM(X19:X21)");
  assert.equal(conflictMerge.inboundCellChanges.length, 0, "Part A2: outbound-only Cash must never import Sheet edits inbound");
  assert.equal(conflictMerge.conflicts.length, 0, "Part A2: outbound-only Cash must not raise bidirectional conflicts");

  // Pure formula recalculation advances baseline without emitting inbound/outbound churn
  const supaValsRecalc = makeCashGrid(929.7);
  const recalcMerge = computeThreeWayTabMerge({
    tabName: "Cash",
    baselineValues: baseVals,
    sheetValues: sheetVals,
    sheetFormulas: sheetForms,
    supaValues: supaValsRecalc,
    supaFormulas: sheetForms,
    allowInbound: true,
    sheetUnchanged: true,
    directRelationalProjection: true,
  });
  assert.equal(recalcMerge.outboundCellChanges.length, 0, "Part A3: pure recalc has 0 outbound");
  assert.equal(recalcMerge.inboundCellChanges.length, 0, "Part A3: pure recalc has 0 inbound");
  assert.equal(recalcMerge.nextBaselineValues[21][23], 929.7, "Part A3: stale baseline advances to sheetVal");

  // Part A4: allowInbound: true (direction: "both", force: true) with sheetUnchanged: true must still push Supabase formula without flagging conflict/inbound
  const forceBothPushMerge = computeThreeWayTabMerge({
    tabName: "Cash",
    baselineValues: baseVals,
    sheetValues: sheetVals,
    sheetFormulas: sheetForms,
    supaValues: supaValsEdited,
    supaFormulas: supaFormsEdited,
    allowInbound: true,
    sheetUnchanged: true,
    directRelationalProjection: true,
  });
  const x22BothOut = forceBothPushMerge.outboundCellChanges.find((c) => c.cellA1 === "X22");
  assert.equal(forceBothPushMerge.outboundCellChanges.length, 1, "Part A4: direction both + force pushes 1 outbound change");
  assert.ok(x22BothOut, "Part A4: Cash!X22 formula pushed outbound when Drive unchanged & allowInbound: true");
  assert.equal(x22BothOut.isFormula, true);
  assert.equal(x22BothOut.to, "=1522.84-SUM(X19:X21)");
  assert.equal(forceBothPushMerge.inboundCellChanges.length, 0, "Part A4: no bogus inbound pull on unmodified Sheet formula");
  assert.equal(forceBothPushMerge.conflicts.length, 0, "Part A4: no false conflict on unmodified Sheet formula");

  // Part B: Phase 7A entity comparison parity (row_offset order, verbatim raw dates/£ strings, child extra_fields)
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(6995),
    clientName: "Phase7A Regress Client",
    clientSheetId: "real-sheet-cat6-p7a",
    masterSheetId: "sb-master-cat6-p7a",
    reconSheetId: "sb-recon-cat6-p7a",
  });
  const parentJob = f.tables.pulse_jobs[0];
  parentJob.sheet_row_num = 10;
  parentJob.sheet_child_row_count = 3;
  parentJob.project_code = "CODE-PARENT";
  parentJob.raw_scalars = {
    ...(parentJob.raw_scalars || {}),
    "2": "CODE-PARENT",
    "3": "28-Jan-25",
    "33": "£0.00",
    "37": "1-Jan-2027",
    "38": "31-Jan-2027",
  };
  parentJob.extra_fields = {
    ...(parentJob.extra_fields || {}),
    "1:0": parentJob.customer_name,
    "1:1": parentJob.job_name,
    "1:2": "CRM-417",
    "1:34": "Yes",
    "1:35": "Project",
    "1:37": "1-Feb-2027",
    "1:38": "28-Feb-2027",
  };
  f.tables.pulse_job_invoices[0].row_offset = 1;
  f.tables.pulse_job_invoices[0].slot_index = 0;
  f.tables.pulse_job_invoices[0].invoice_ref = "EARLY-1";
  f.tables.pulse_job_invoices[0].send_date = "28-Jan-2027";
  f.tables.pulse_job_invoices[0].days_to_pay = 30;
  f.tables.pulse_job_invoices[0].raw_cells = [1000, "EARLY-1", "28-Jan-2027", 30, "Paid", "", ""];

  // Push a higher rowOffset invoice BEFORE rowOffset 1 in the input table to test deterministic sorting
  f.tables.pulse_job_invoices.unshift({
    ...f.tables.pulse_job_invoices[0],
    id: makeSyntheticUuid(6996),
    row_offset: 3,
    slot_index: 0,
    slot_order: 0,
    invoice_ref: "9999",
    send_date: "1-Jul-25",
    days_to_pay: 30,
    raw_cells: [500, "9999", 45839, 30, "Paid", "", ""],
  });

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientRelationalDiscrepanciesCache(f.clientName);

  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: false,
    includeMasterTables: ["invoices", "directCosts", "crmDeals"],
  });
  const seeds = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const keyInfoGrid = repo.masterBundle.config.master_key_info_grid;
  const alertGrid = repo.masterBundle.config.data_chg_alert_grid || [];
  while (alertGrid.length <= 1) alertGrid.push([]);
  while (alertGrid[1].length <= 2) alertGrid[1].push("");
  alertGrid[1][2] = 45000;
  seeds.CRMComp = seeds.CRMComp || [];
  while (seeds.CRMComp.length <= 5) seeds.CRMComp.push([]);
  while (seeds.CRMComp[1].length <= 2) seeds.CRMComp[1].push("");
  seeds.CRMComp[1][2] = 45000;
  const dmTestHdrs = [
    "Client",
    "Job name",
    "Project code",
    "Revenue",
    "Direct costs",
    "Start date",
    "End date",
    "% likel.",
    "Copied to confirmed tab?",
    "Lead src",
    "Date conf",
    "Project / retainer",
    "VAT?",
  ];
  while (seeds.CRMComp[4].length <= 148) seeds.CRMComp[4].push("");
  dmTestHdrs.forEach((h, i) => {
    seeds.CRMComp[4][116 + i] = h;
    seeds.CRMComp[4][135 + i] = h;
  });
  const entityInputs = repo.buildComparisonEntityInputs();

  const invRes = evaluateRelationalInvDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    keyInfoGrid,
    invAppListSeed: seeds.InvAppList,
    invDashListSeed: seeds.InvDashList,
    invCompSeed: seeds.InvComp,
    entityInputs,
  });
  const slot1 = invRes.invDashSlot1;
  const earlyIdx = slot1.findIndex((cells) => cells[5] === "EARLY-1");
  const laterIdx = slot1.findIndex((cells) => cells[5] === "9999");
  assert.ok(earlyIdx >= 0 && laterIdx > earlyIdx, "Part B1: InvDashList slot1 orders row_offset 1 before row_offset 3");
  assert.equal(slot1[earlyIdx][6], "28-Jan-2027", "Part B2: verbatim string date preserved in InvDashList");
  assert.equal(slot1[earlyIdx][7], 46445, "Part B2: numeric paySerial still computed from string send_date");

  const crmRes = evaluateRelationalCrmDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    pipeCalcsGrid: [],
    dataChgAlertGrid: alertGrid,
    keyInfoGrid,
    crmListSeed: seeds.CRMList,
    crmCompSeed: seeds.CRMComp,
    crmMode: "Confirmed",
    entityInputs,
  });
  const parentDm = crmRes.dmRows.find((r) => r[2] === "CODE-PARENT");
  assert.ok(parentDm, "Part B3: parent row present in dmRows");
  assert.equal(parentDm[10], "28-Jan-25", "Part B3: verbatim raw_scalars date_confirmed preserved");
  assert.equal(parentDm[4], "£0.00", "Part B3: verbatim raw_scalars direct_costs currency string preserved");
  assert.equal(parentDm[5], "1-Jan-2027", "Part B3: verbatim raw_scalars start_date preserved");
  assert.equal(parentDm[6], "31-Jan-2027", "Part B3: verbatim raw_scalars end_date preserved");

  const childDm = crmRes.dmRows.find((r) => r[2] === "CRM-417");
  assert.ok(childDm, "Part B4: child row Col C project code (extra_fields 1:2) preserved in dmRows");
  assert.equal(childDm[11], "Project", "Part B4: child row Col AJ job_type (extra_fields 1:35) preserved");
  const childEf = crmRes.efRows.find((r) => r[2] === "CRM-417");
  assert.ok(childEf, "Part B4: child row with >= c2Start included in right-side efRows");
});

test("26. DirDashList preserves verbatim string dates, contractor reconciliation prevents duplicate UUIDs/upserts, and syncJobBridgeLayoutAfterDirectWrite emits uniform row-shift structural ops", async () => {
  // Part A: DirDashList verbatim string received_date preservation
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(6997),
    clientName: "Cat6 Dir Contractor Shift Client",
    clientSheetId: "real-sheet-cat6-26",
    masterSheetId: "sb-master-cat6-26",
    reconSheetId: "sb-recon-cat6-26",
  });
  const job1 = f.tables.pulse_jobs[0];
  job1.sheet_row_num = 10;
  job1.sheet_child_row_count = 0;

  const job2 = {
    ...structuredClone(job1),
    id: makeSyntheticUuid(6998),
    sort_order: 1,
    sheet_row_num: 11,
    sheet_child_row_count: 0,
    customer_name: "Beta Ltd",
    job_name: "Adjacent Next Job",
    project_code: "P9-002",
    raw_scalars: {
      ...(job1.raw_scalars || {}),
      "0": "Beta Ltd",
      "1": "Adjacent Next Job",
      "2": "P9-002",
    },
  };
  const job3 = {
    ...structuredClone(job1),
    id: makeSyntheticUuid(6999),
    sort_order: 2,
    sheet_row_num: 13,
    sheet_child_row_count: 0,
    customer_name: "Gamma Ltd",
    job_name: "Gap-Separated Job",
    project_code: "P9-003",
    raw_scalars: {
      ...(job1.raw_scalars || {}),
      "0": "Gamma Ltd",
      "1": "Gap-Separated Job",
      "2": "P9-003",
    },
  };
  f.tables.pulse_jobs.push(job2, job3);

  // Give Job 1 three row_offset=0 invoices so adding a 4th (row_offset=1) overflows to child_row_count=1 even after full-tab repack
  const baseInv = f.tables.pulse_job_invoices[0];
  f.tables.pulse_job_invoices.push(
    {
      ...structuredClone(baseInv),
      id: makeSyntheticUuid(7004),
      slot_order: 1,
      row_offset: 0,
      slot_index: 1,
      invoice_ref: "P9-INV-2",
    },
    {
      ...structuredClone(baseInv),
      id: makeSyntheticUuid(7005),
      slot_order: 2,
      row_offset: 0,
      slot_index: 2,
      invoice_ref: "P9-INV-3",
    }
  );

  f.tables.pulse_job_expenses.push({
    id: makeSyntheticUuid(7001),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: job1.id,
    accounting_direct_cost_id: null,
    slot_order: 0,
    row_offset: 0,
    slot_index: 0,
    amount: 250,
    description: "Vendor Cost",
    vat_applicable: "Yes",
    received_date: "31-Dec-26",
    days_to_pay: 30,
    status: "Received",
    external_app_id: "EXT-1",
    is_placeholder: false,
    raw_cells: ["Vendor Cost", 250, "Yes", "31-Dec-26", 30, "Received", "EXT-1"],
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  });

  // Part B seed: Outgoings row 13 contractor item + existing entry for split-dup-1
  const outItemId = makeSyntheticUuid(7002);
  const existingCeId = makeSyntheticUuid(7003);
  f.tables.pulse_outgoing_items.push({
    id: outItemId,
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 13,
    sheet_row_num: 13,
    name: "Contractor Alpha",
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { "28": 1500 },
    monthly_ym_amounts: { "2026-11": 1500 },
    fy_totals: {},
    raw_scalars: { "0": "Contractor Alpha", "1": "Yes" },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  f.tables.pulse_contractor_entries.push({
    id: existingCeId,
    client_id: f.clientId,
    client_name: f.clientName,
    outgoing_item_id: outItemId,
    accounting_direct_cost_id: null,
    entry_type: "bill",
    sheet_row_num: 13,
    sheet_col_idx: 28,
    fy_index: 2,
    month_index: 4,
    period_ym: "2026-11",
    block_order: 0,
    external_app_id: "split-dup-1",
    amount: 1000,
    status: "Paid",
    received_date: "1-Nov-26",
    payment_date: "1-Dec-26",
    description: "Part payment 1",
    is_placeholder: false,
    raw_block: "{App ID: split-dup-1}{Amt: 1000}{Status: Paid}{Rec date: 1-Nov-26}{Pay date: 1-Dec-26}{Description: Part payment 1}",
    custom_formula: "",
  });

  // Part C seed: live bridge mode, baseline, and layout map for jobs 1..3
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
  };
  f.tables.pulse_sheet_bridge_baselines = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      drive_version: "1",
      note_bounds_version: 3,
      tabs: {},
    },
  ];
  f.tables.pulse_sheet_bridge_layout_map = [job1, job2, job3].map((j, idx) => ({
    id: makeSyntheticUuid(7010 + idx),
    client_id: f.clientId,
    client_name: f.clientName,
    tab_name: "Confirmed",
    entity_type: "job",
    entity_id: j.id,
    parent_entity_id: null,
    sheet_row_num: j.sheet_row_num,
    child_row_count: 0,
    row_offset: 0,
    slot_index: null,
    sheet_cell_formulas: {},
    sheet_cell_notes: {},
    needs_repack: false,
    last_human_edit_at: null,
    layout_metadata: {},
  }));

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientRelationalDiscrepanciesCache(f.clientName);

  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: true,
    includeMasterTables: ["invoices", "directCosts", "crmDeals"],
  });

  // Assert Part A: DirDashList verbatim string date & computed paySerial
  const seeds = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const dirRes = evaluateRelationalDirDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    keyInfoGrid: repo.masterBundle.config.master_key_info_grid,
    jnlAppListSeed: seeds.JnlAppList,
    dirDashListSeed: seeds.DirDashList,
    dirCompSeed: seeds.DirComp,
    entityInputs: repo.buildComparisonEntityInputs(),
  });
  const extRow = dirRes.dirDashState.slot1.find((o) => o.cells[9] === "EXT-1");
  assert.ok(extRow, "Part A: EXT-1 row present in DirDashList slot1");
  assert.equal(extRow.cells[6], "31-Dec-26", "Part A: verbatim string received_date preserved in DirDashList");
  assert.equal(extRow.cells[7], 46417, "Part A: numeric paySerial still computed from string received_date");

  // Assert Part B: duplicate App ID note blocks produce distinct UUIDs & commit cleanly without duplicate conflict key error
  const outItem = repo.outgoingItems.find((it) => it.id === outItemId);
  assert.ok(outItem, "Part B: Outgoings row 13 item loaded in repo");
  const dupNote = [
    "{App ID: split-dup-1}{Amt: 1000}{Status: Paid}{Rec date: 1-Nov-26}{Pay date: 1-Dec-26}{Description: Part payment 1}",
    "{App ID: split-dup-1}{Amt: 500}{Status: Paid}{Rec date: 1-Nov-26}{Pay date: 15-Dec-26}{Description: Part payment 2}",
  ].join("\n\n");
  outItem.field_notes = { ...(outItem.field_notes || {}), "ym:2026-11": dupNote };
  repo.reconcileContractorEntriesFromItemNotes([outItem]);
  const cellCes = repo.contractorEntries.filter(
    (ce) => ce.outgoing_item_id === outItemId && ce.period_ym === "2026-11"
  );
  assert.equal(cellCes.length, 2, "Part B: 2 contractor entries created for split note blocks");
  assert.equal(
    new Set(cellCes.map((ce) => ce.id)).size,
    2,
    "Part B: duplicate App ID blocks must receive distinct UUIDs (never collide on upsert)"
  );
  const commitSummary = await repo.commit({ dryRun: false, skipRecompute: true });
  assert.equal(commitSummary.ceUpserts, 2, "Part B: repo.commit upserts both deduplicated contractor entries cleanly");

  // Assert Part C: expanding Job 1 into Job 2 uniformly shifts Job 2 (11->12) and Job 3 (13->14) and records insertDimension structural op
  const { error: childInvErr } = await supabase.from("pulse_job_invoices").insert({
    id: makeSyntheticUuid(7020),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: job1.id,
    accounting_invoice_id: null,
    slot_order: 3,
    row_offset: 1,
    slot_index: 0,
    amount: 500,
    invoice_ref: "OVERFLOW-1",
    send_date: "15-Dec-26",
    days_to_pay: 30,
    status: "",
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    is_placeholder: true,
    raw_cells: [500, "OVERFLOW-1", "15-Dec-26", 30, "", "", ""],
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  });
  assert.equal(childInvErr, null);

  const layoutRes = await syncJobBridgeLayoutAfterDirectWrite(supabase, ctx, {
    tabName: "Confirmed",
    jobId: job1.id,
    repackSlots: false,
  });
  assert.equal(layoutRes.synced, true);
  assert.equal(layoutRes.insertedRowCount, 1, "Part C: detected 1 inserted child row");

  const updatedJobs = supabase.__getRows("pulse_jobs");
  const uJob1 = updatedJobs.find((j) => j.id === job1.id);
  const uJob2 = updatedJobs.find((j) => j.id === job2.id);
  const uJob3 = updatedJobs.find((j) => j.id === job3.id);
  assert.equal(uJob1.sheet_row_num, 10, "Part C: Job 1 stays at Row 10");
  assert.equal(uJob1.sheet_child_row_count, 1, "Part C: Job 1 expanded to child_row_count 1");
  assert.equal(uJob2.sheet_row_num, 12, "Part C: Job 2 shifted uniformly from Row 11 to Row 12");
  assert.equal(uJob3.sheet_row_num, 14, "Part C: Job 3 shifted uniformly from Row 13 to Row 14 (blank gap preserved at Row 13)");

  const baselinesAfter = supabase.__getRows("pulse_sheet_bridge_baselines");
  const pendingOps = baselinesAfter[0]?.tabs?.__pending_structural_ops || [];
  assert.equal(
    pendingOps.some((op) => op.tabName === "Confirmed" && op.req?.insertDimension),
    false,
    "Part C: must never emit mid-sheet insertDimension on Confirmed"
  );
  assert.ok(
    pendingOps.some(
      (op) =>
        op.tabName === "Confirmed" &&
        op.req?.moveDimension?.source?.dimension === "ROWS" &&
        op.req.moveDimension.source.startIndex === 5000 &&
        op.req.moveDimension.source.endIndex === 5001 &&
        op.req.moveDimension.destinationIndex === 10
    ),
    "Part C: moveDimension blank-pool structural op recorded to 0-based destinationIndex 10 (1-indexed Row 11)"
  );
});

test("27. Blank-client multi-row jobs parse into one child-bearing parent and stay grouped across Invoice Automator client fill and gap audits", async () => {
  // Part A: parseTabGridToRelationalModel handles blank-client multi-row jobs & named-parent + blank-client overflow rows without false merges
  const headerRow = [];
  headerRow[0] = "Client";
  headerRow[1] = "Job name";
  headerRow[2] = "Project code";
  headerRow[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  headerRow[33] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  headerRow[34] = "VAT?";
  headerRow[35] = "Project / retainer";
  headerRow[37] = "Start date";
  headerRow[38] = "End date";
  headerRow[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  headerRow[42] = "Inv 1 ref";
  headerRow[43] = "Inv 1 SEND date";
  headerRow[44] = "Inv 1 days to pay";
  headerRow[48] = "Project invoice 2 (excl VAT)";
  headerRow[49] = "Inv 2 ref";
  headerRow[50] = "Inv 2 SEND date";
  headerRow[51] = "Inv 2 days to pay";
  headerRow[55] = "Project invoice 3 (excl VAT)";
  headerRow[56] = "Inv 3 ref";
  headerRow[57] = "Inv 3 SEND date";
  headerRow[58] = "Inv 3 days to pay";

  const makeBlankRow = () => new Array(65).fill("");
  // Group 1 (Rows 2-3): Blank Client, 2-row retainer/project ("GC: General account management - 2027")
  const r2 = makeBlankRow();
  r2[0] = "";
  r2[1] = "GC: General account management - 2027";
  r2[2] = "RSC-4584";
  r2[32] = 34800;
  r2[34] = "Yes";
  r2[35] = "Project";
  r2[37] = "1-Jan-27";
  r2[38] = "31-Dec-27";
  r2[41] = 2900; r2[42] = "PLACE-INV-1"; r2[43] = "28-Jan-27"; r2[44] = 30;
  r2[48] = 2900; r2[49] = "PLACE-INV-2"; r2[50] = "28-Feb-27"; r2[51] = 30;
  r2[55] = 2900; r2[56] = "PLACE-INV-3"; r2[57] = "28-Mar-27"; r2[58] = 30;

  const r3 = makeBlankRow();
  r3[0] = "";
  r3[1] = "GC: General account management - 2027";
  r3[34] = "Yes";
  r3[41] = 2900; r3[42] = "PLACE-INV-4"; r3[43] = "28-Apr-27"; r3[44] = 30;

  // Group 2 (Rows 4-5): Named parent + blank-client overflow row with same job name
  const r4 = makeBlankRow();
  r4[0] = "GC Holdings";
  r4[1] = "Named Parent Overflow";
  r4[2] = "RSC-5000";
  r4[32] = 10000;
  r4[34] = "Yes";
  r4[35] = "Project";
  r4[37] = "1-Jan-27";
  r4[38] = "30-Jun-27";
  r4[41] = 2500; r4[42] = "INV-100"; r4[43] = "28-Jan-27"; r4[44] = 30;

  const r5 = makeBlankRow();
  r5[0] = "";
  r5[1] = "Named Parent Overflow";
  r5[34] = "Yes";
  r5[41] = 2500; r5[42] = "PLACE-INV-101"; r5[43] = "28-Feb-27"; r5[44] = 30;

  // Group 3 (Rows 6-7): Two genuinely separate blank-client jobs with identical job name (row 7 has revenue & project code)
  const r6 = makeBlankRow();
  r6[0] = "";
  r6[1] = "Separate Standalone Job";
  r6[2] = "RSC-6001";
  r6[32] = 5000;
  r6[34] = "Yes";
  r6[35] = "Project";
  r6[37] = "1-Jan-27";
  r6[38] = "31-Jan-27";
  r6[41] = 5000; r6[42] = "PLACE-INV-6001"; r6[43] = "28-Jan-27"; r6[44] = 30;

  const r7 = makeBlankRow();
  r7[0] = "";
  r7[1] = "Separate Standalone Job";
  r7[2] = "RSC-6002";
  r7[32] = 7500;
  r7[34] = "Yes";
  r7[35] = "Project";
  r7[37] = "1-Feb-27";
  r7[38] = "28-Feb-27";
  r7[41] = 7500; r7[42] = "PLACE-INV-6002"; r7[43] = "28-Feb-27"; r7[44] = 30;

  const grid = [headerRow, r2, r3, r4, r5, r6, r7];
  const parsed = parseTabGridToRelationalModel({
    clientId: makeSyntheticUuid(7100),
    clientName: "BlankClient Parse Co",
    tabName: "Confirmed",
    valuesGrid: grid,
    formulasGrid: grid,
    notesGrid: {},
  });
  assert.equal(parsed.jobs.length, 4, "Part A: 2 merged multi-row jobs + 2 separate standalone jobs = 4 pulse_jobs");
  assert.equal(parsed.jobs[0].customer_name, "", "Part A1: blank-client job preserves blank customer_name");
  assert.equal(parsed.jobs[0].sheet_child_row_count, 1, "Part A1: blank-client 2-row job merged (child_row_count=1)");
  assert.equal(parsed.jobs[0].invoices.length, 4, "Part A1: all 4 invoices captured under blank-client parent");
  assert.equal(parsed.jobs[0].invoices[3].row_offset, 1, "Part A1: Row 3 invoice assigned row_offset=1");
  assert.equal(parsed.jobs[1].sheet_child_row_count, 1, "Part A2: named parent absorbs blank-client overflow row");
  assert.equal(parsed.jobs[1].invoices.length, 2, "Part A2: both invoices under named parent");
  assert.equal(parsed.jobs[2].project_code, "RSC-6001", "Part A3: first standalone job kept separate");
  assert.equal(parsed.jobs[3].project_code, "RSC-6002", "Part A3: second standalone job with code/revenue not falsely merged");

  // Part B: syncProjectChildRowExtraFields client propagation + auditInvoiceGapsOnRepo keeps blank-client unmerged sibling grouped
  const childSyncJob = {
    customer_name: "Omnis Intelligence Limited",
    job_name: "Omnis : Advisory retainer",
    vat_applicable: "Yes",
    sheet_child_row_count: 2,
    extra_fields: { "1:0": "", "1:1": "Omnis : Advisory retainer", "2:0": "", "2:1": "Omnis : Advisory retainer" },
  };
  syncProjectChildRowExtraFields(childSyncJob, 2, { syncClientFromPrev: "" });
  assert.equal(childSyncJob.extra_fields["1:0"], "Omnis Intelligence Limited", "Part B1: child 1 client filled");
  assert.equal(childSyncJob.extra_fields["2:0"], "Omnis Intelligence Limited", "Part B1: child 2 client filled");
  childSyncJob.customer_name = "Omnis Renamed Ltd";
  syncProjectChildRowExtraFields(childSyncJob, 2, { syncClientFromPrev: "Omnis Intelligence Limited" });
  assert.equal(childSyncJob.extra_fields["1:0"], "Omnis Renamed Ltd", "Part B1: child 1 client renamed from previous");

  // Part B2: Parent with populated customer_name ("GC Holdings") + unmerged blank-client sibling below with placeholders
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(7101),
    clientName: "Blank Sibling Automator Co",
    clientSheetId: "real-sheet-cat6-27",
    masterSheetId: "sb-master-cat6-27",
    reconSheetId: "sb-recon-cat6-27",
  });
  const parentJob = f.tables.pulse_jobs[0];
  parentJob.sheet_row_num = 10;
  parentJob.sheet_child_row_count = 0;
  parentJob.customer_name = "GC Holdings";
  parentJob.job_name = "GC Advisory";
  parentJob.project_code = "RSC-4581";
  parentJob.job_type = "Project";
  parentJob.revenue = 4000;
  parentJob.start_date = "1-Jan-2027";
  parentJob.end_date = "30-Apr-2027";
  parentJob.raw_scalars = {
    "0": "GC Holdings",
    "1": "GC Advisory",
    "2": "RSC-4581",
    "32": 4000,
    "34": "Yes",
    "35": "Project",
    "37": "1-Jan-2027",
    "38": "30-Apr-2027",
  };

  // Unmerged legacy sibling at row 11 with BLANK client, matching job_name, revenue 0, blank dates & project code
  const sibJob = {
    ...structuredClone(parentJob),
    id: makeSyntheticUuid(7102),
    sort_order: 1,
    sheet_row_num: 11,
    sheet_child_row_count: 0,
    customer_name: "",
    project_code: "",
    revenue: 0,
    direct_costs: 0,
    start_date: "",
    end_date: "",
    raw_scalars: { "0": "", "1": "GC Advisory", "34": "Yes" },
  };
  f.tables.pulse_jobs.push(sibJob);

  const baseInv = f.tables.pulse_job_invoices[0];
  f.tables.pulse_job_invoices = [
    {
      ...structuredClone(baseInv),
      id: makeSyntheticUuid(7110),
      job_id: parentJob.id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      invoice_ref: "1228",
      send_date: "2-Jan-27",
      status: "Sent",
      is_placeholder: false,
      raw_cells: [1000, "1228", "2-Jan-27", 30, "Sent", "", ""],
    },
    {
      ...structuredClone(baseInv),
      id: makeSyntheticUuid(7111),
      job_id: parentJob.id,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      amount: 1000,
      invoice_ref: "PLACE-INV-Feb-27-1111",
      send_date: "28-Feb-27",
      status: "",
      is_placeholder: true,
      raw_cells: [1000, "PLACE-INV-Feb-27-1111", "28-Feb-27", 30, "", "", ""],
    },
    {
      ...structuredClone(baseInv),
      id: makeSyntheticUuid(7112),
      job_id: parentJob.id,
      row_offset: 0,
      slot_index: 2,
      slot_order: 2,
      amount: 1000,
      invoice_ref: "PLACE-INV-Mar-27-1112",
      send_date: "28-Mar-27",
      status: "",
      is_placeholder: true,
      raw_cells: [1000, "PLACE-INV-Mar-27-1112", "28-Mar-27", 30, "", "", ""],
    },
    {
      ...structuredClone(baseInv),
      id: makeSyntheticUuid(7113),
      job_id: sibJob.id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      invoice_ref: "PLACE-INV-Apr-27-1113",
      send_date: "28-Apr-27",
      status: "",
      is_placeholder: true,
      raw_cells: [1000, "PLACE-INV-Apr-27-1113", "28-Apr-27", 30, "", "", ""],
    },
  ];

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: false,
    includeMasterTables: ["invoices"],
  });
  const alertGrid = (repo.masterBundle.config.data_chg_alert_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
  while (alertGrid.length <= 49) alertGrid.push([]);
  while (alertGrid[49].length <= 1) alertGrid[49].push("");
  alertGrid[49][1] = "Even-split"; // B50: Monthly even-split across 4 months (1 sent + 3 placeholders)
  const gapRes = auditInvoiceGapsOnRepo(repo, {
    alertGrid,
    keyInfoGrid: repo.masterBundle.config.master_key_info_grid,
    nowDate: new Date(Date.UTC(2026, 11, 7)),
  });
  assert.ok(gapRes.confirmedOverflowRowsCreated === 0, "Part B2: sibling row absorbed placeholder allocation without adding overflow child rows on parent");
  assert.equal(repo.getJobs("Confirmed").length, 2, "Part B2: sibling job still retained with its April placeholder (not cleared as empty orphan)");
  assert.equal(repo.getInvoicesForJob(parentJob.id).length, 3, "Part B2: parent keeps 3 slots on Row 10");
  assert.equal(repo.getInvoicesForJob(sibJob.id).length, 1, "Part B2: blank-client sibling keeps 4th slot on Row 11");
});

test("Test 28 (Audit Remediation): Currency/accounting normalization, complete Master Comp domain maps, Recon->Cash live IMPORTRANGE eval, and Automator/Bridge ordering", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");

  // Part A: Currency, comma & accounting-parenthesis normalization + formula-injection security
  const samplePairs = [
    ["-£974", "-974", -974],
    ["-£181", "-181", -181],
    ["- £974.50", "-974.5", -974.5],
    ["+£500", "500", 500],
    ["-1,500", "-1500", -1500],
    ["(£500)", "-500", -500],
    ["(1,200)", "-1200", -1200],
    ["-£.50", "-0.5", -0.5],
  ];
  for (const [raw, expStr, expNum] of samplePairs) {
    assert.equal(sanitizeCashAdjustmentInput(raw), expStr, `sanitizeCashAdjustmentInput(${raw})`);
    assert.equal(normalizeCellForStorage("client", "Cash", 19, 24, raw, "USER_ENTERED"), expNum, `normalizeCellForStorage(${raw})`);
    assert.equal(parseYear0Number(raw), expNum, `parseYear0Number(${raw})`);
    assert.equal(toNumOrZero(raw), expNum, `toNumOrZero(${raw})`);
    if (/^[+-]/.test(raw)) {
      assert.equal(sanitizeHelpersFormulaInput(raw), expStr, `utils.sanitizeFormulaInput(${raw})`);
      assert.equal(sanitizePermsFormulaInput(raw), expStr, `perms.sanitizeFormulaInput(${raw})`);
    }
  }
  assert.equal(sanitizeCashAdjustmentInput("-.50"), "-.50", "sanitizeCashAdjustmentInput preserves valid JS number -.50");
  assert.equal(normalizeCellForStorage("client", "Cash", 19, 24, "-.50", "USER_ENTERED"), -0.5, "normalizeCellForStorage coerces -.50 to -0.5");

  // Preserved security & edge cases
  for (const [fnName, fn] of [
    ["sanitizeCashAdjustmentInput", sanitizeCashAdjustmentInput],
    ["utils.sanitizeFormulaInput", sanitizeHelpersFormulaInput],
    ["perms.sanitizeFormulaInput", sanitizePermsFormulaInput],
  ]) {
    assert.equal(fn("-500"), "-500", `${fnName} preserves -500`);
    assert.equal(fn("+25.5"), "+25.5", `${fnName} preserves +25.5`);
    assert.equal(fn('=HYPERLINK("https://evil.test")'), '\'=HYPERLINK("https://evil.test")', `${fnName} escapes HYPERLINK`);
    if (fnName !== "sanitizeCashAdjustmentInput") {
      assert.equal(fn("  @SUM(A1)"), "'@SUM(A1)", `${fnName} escapes leading @`);
    }
    assert.equal(fn("-foo"), "'-foo", `${fnName} escapes -foo`);
  }
  assert.equal(normalizeCellForStorage("client", "Cash", 19, 24, "0012", "USER_ENTERED"), "0012", "Leading-zero code preserved as text");

  const cashEditSrc = fs.readFileSync(path.join(process.cwd(), "components/CashEditView.jsx"), "utf8");
  assert.match(cashEditSrc, /queuedValues\.push\(\{[\s\S]*?value:\s*rawNum,/, "CashEditView must queue numeric rawNum, not formatted string updatedVal");

  // Part B: Master comparison domain maps & freshness registries
  assert.deepEqual(mapClientTabsToMasterCompDomains(["Salaries"]), ["dir"]);
  assert.deepEqual(mapClientTabsToMasterCompDomains(["Budget"]), ["dir"]);
  assert.deepEqual(mapClientTabsToMasterCompDomains(["NBtoFind"]), ["dir"]);
  assert.deepEqual(mapClientTabsToMasterCompDomains(["Dashboard"]), ["dir"]);
  assert.deepEqual(mapClientTabsToMasterCompDomains(["Performance"]).sort(), ["crm", "dir"]);
  assert.deepEqual(mapClientTabsToMasterCompDomains(["Pipeline"]).sort(), ["crm", "dir"]);
  assert.deepEqual(mapClientTabsToMasterCompDomains(["Confirmed"]).sort(), ["crm", "dir", "inv"]);
  assert.equal(mapClientTabsToMasterCompDomains(["KeyInfo"]), null);

  for (const tbl of [
    "pulse_employees",
    "pulse_nb_to_find",
    "pulse_budget_items",
    "pulse_financial_statements",
    "pulse_sheet_bridge_layout_map",
  ]) {
    assert.ok(RELATIONAL_DOMAIN_TABLES.dir.includes(tbl), `RELATIONAL_DOMAIN_TABLES.dir must include ${tbl}`);
  }
  assert.ok(RELATIONAL_DOMAIN_TABLES.crm.includes("pulse_financial_statements"));
  assert.ok(RELATIONAL_DOMAIN_TABLES.crm.includes("pulse_sheet_bridge_layout_map"));
  assert.ok(RELATIONAL_DOMAIN_TABLES.inv.includes("pulse_sheet_bridge_layout_map"));

  // Part C: Live Recon IMPORTRANGE Cash evaluation + OutgNotes bridge normalization + Automator ordering
  const fyCal = computeFyCalendar("2026-01-01");
  const octIdx = fyCal.months.findIndex((m) => m.ym === "2026-10");
  assert.equal(octIdx, 9, "2026-10 is m=9 (Col K) when FY starts 2026-01-01");
  const makeRecon2610 = (x4Val) => {
    const g = Array.from({ length: 5 }, () => Array(26).fill(""));
    g[3][23] = x4Val; // X4
    return g;
  };
  const baseOutg = {
    R8: Array(36).fill(0),
    R118: Array(36).fill(0),
    R246: Array(36).fill(0),
    R247: Array(36).fill(0),
    R250: Array(36).fill(0).map((_, idx) => (idx === octIdx ? 12386.124 : 0)),
    R273: Array(36).fill(0),
    R293: Array(36).fill(0),
  };
  baseOutg.R250[octIdx] = 12386.124;
  const calcsRollups = Array.from({ length: 36 }, () => ({ confirmed_cash_in: 0, confirmed_direct_costs_out: 0 }));
  const cashAdjs = [
    {
      sheet_row_num: 17,
      sheet_col_idx: 10,
      period_ym: "2026-10",
      formula: `=IMPORTRANGE(KeyInfo!$G$1, "'2610'!X4")-K16`,
      raw_value: 2157.694,
      numeric_value: 2157.69,
    },
    {
      sheet_row_num: 17,
      sheet_col_idx: 1,
      period_ym: "2026-01",
      formula: '=IMPORTRANGE("https://example.com","A1")',
      raw_value: -16769.54,
      numeric_value: -16769.54,
    },
  ];
  const cashLive = computeCash({
    calcsRollups,
    outgoingsResult: baseOutg,
    performanceResult: { rows: {}, fyTotals: [{}, {}, {}] },
    vatResult: { rows: {} },
    cashAdjustments: cashAdjs,
    cashStaticMeta: {},
    tenantKeyInfo: { fy_start_date: "2025-12-01" },
    fyCalendar: fyCal,
    reconGrids: { "2610": makeRecon2610(-11262.07) },
  });
  assert.ok(
    Math.abs(cashLive.rows.R17[octIdx] - (-11262.07 - -12386.124)) < 0.001,
    `Expected live Recon 2610 X4 eval ~1124.054, got ${cashLive.rows.R17[octIdx]}`
  );
  assert.equal(cashLive.rows.R17[0], -16769.54, "External IMPORTRANGE without reconGrids tab keeps raw_value fallback");

  const { computeThreeWayTabMerge } = await import("../../services/clientSheetBridgeService.js");
  const padCashRows = (row7) => [...Array.from({ length: 6 }, () => ["", ""]), row7];
  const curArtMerge = computeThreeWayTabMerge({
    tabName: "Cash",
    baselineValues: padCashRows(["", "-£974"]),
    sheetValues: padCashRows(["", "-£974"]),
    sheetFormulas: padCashRows(["", "-£974"]),
    supaValues: padCashRows(["", -974]),
    supaFormulas: padCashRows(["", -974]),
    allowInbound: true,
    directRelationalProjection: true,
  });
  assert.equal(curArtMerge.outboundCellChanges.length, 1, "Bridge emits outbound fix when Sheet holds text '-£974' vs Supabase number -974");
  assert.equal(curArtMerge.outboundCellChanges[0].cellA1, "B7");
  assert.equal(curArtMerge.outboundCellChanges[0].to, -974);

  assert.deepEqual(normalizeBridgeDirtyTabs(["OutgNotes"]), ["Outgoings"], "OutgNotes dirtiness normalizes to Outgoings for bridge sync");
  const repoSrc = fs.readFileSync(path.join(process.cwd(), "services/automators/relationalAutomatorRepo.js"), "utf8");
  const recalcPos = repoSrc.indexOf("await recalculateClientPureRelational({");
  const bridgePos = repoSrc.indexOf("scheduleOutboundSheetBridgeSync(clientName, [...bridgeTabsSet]);");
  assert.ok(recalcPos > 0 && bridgePos > recalcPos, "relationalAutomatorRepo.commit must schedule bridge sync AFTER recalculateClientPureRelational");
  const expAutoSrc = fs.readFileSync(path.join(process.cwd(), "services/automators/pureExpenseAutomatorService.js"), "utf8");
  assert.match(expAutoSrc, /forceRecompute:\s*hadPreReloadEntityMutations/, "pureExpenseAutomatorService must pass forceRecompute: hadPreReloadEntityMutations");
});

test("selectDateRolledMasterComparisonClients flags stale or missing systemVersion alongside UTC date rollover", () => {
  const cFresh = { id: makeSyntheticUuid(6901), client_name: "FreshClient" };
  const cMissingVer = { id: makeSyntheticUuid(6902), client_name: "MissingVerClient" };
  const cMixedVer = { id: makeSyntheticUuid(6903), client_name: "MixedVerClient" };
  const cOldDate = { id: makeSyntheticUuid(6904), client_name: "OldDateClient" };
  const cNoMeta = { id: makeSyntheticUuid(6905), client_name: "NoMetaClient" };
  const activeClients = [cFresh, cMissingVer, cMixedVer, cOldDate, cNoMeta];
  const todayUtcPrefix = "2026-12-16";
  const todayTs = "2026-12-16T07:00:00.000Z";
  const yesterdayTs = "2026-12-15T23:55:00.000Z";
  const oldVersion = "2.809";

  const discMetaRows = [
    // Same UTC date + matching systemVersion across all domain meta rows -> NOT selected
    { client_id: cFresh.id, computed_at: todayTs, app_snapshot: { systemVersion: SYSTEM_VERSION } },
    { client_id: cFresh.id, computed_at: todayTs, app_snapshot: { systemVersion: SYSTEM_VERSION } },
    { client_id: cFresh.id, computed_at: todayTs, app_snapshot: { systemVersion: SYSTEM_VERSION } },
    { client_id: cFresh.id, computed_at: todayTs, app_snapshot: { systemVersion: SYSTEM_VERSION } },
    // Same UTC date + missing systemVersion -> SELECTED when currentSystemVersion is supplied
    { client_id: cMissingVer.id, computed_at: todayTs, app_snapshot: { persistedFlaggedCount: 2 } },
    // Same UTC date + 3 matching + 1 older systemVersion -> SELECTED
    { client_id: cMixedVer.id, computed_at: todayTs, app_snapshot: { systemVersion: SYSTEM_VERSION } },
    { client_id: cMixedVer.id, computed_at: todayTs, app_snapshot: { systemVersion: SYSTEM_VERSION } },
    { client_id: cMixedVer.id, computed_at: todayTs, app_snapshot: { systemVersion: oldVersion } },
    { client_id: cMixedVer.id, computed_at: todayTs, app_snapshot: { systemVersion: SYSTEM_VERSION } },
    // Older UTC date even with matching systemVersion -> SELECTED
    { client_id: cOldDate.id, computed_at: yesterdayTs, app_snapshot: { systemVersion: SYSTEM_VERSION } },
  ];

  const selected = selectDateRolledMasterComparisonClients({
    activeClients,
    compRows: [],
    discMetaRows,
    todayUtcPrefix,
    phase7aReady: true,
    currentSystemVersion: SYSTEM_VERSION,
  });
  assert.deepEqual(
    selected.map((c) => c.client_name),
    ["MissingVerClient", "MixedVerClient", "OldDateClient", "NoMetaClient"]
  );

  // Backward compatibility: omitting currentSystemVersion does not select same-day rows without systemVersion
  const compatSelected = selectDateRolledMasterComparisonClients({
    activeClients: [cMissingVer],
    compRows: [],
    discMetaRows: [{ client_id: cMissingVer.id, computed_at: todayTs, app_snapshot: { persistedFlaggedCount: 2 } }],
    todayUtcPrefix,
    phase7aReady: true,
  });
  assert.deepEqual(compatSelected, []);
});

test("computeThreeWayTabMerge preserves cleared JobCosting Col K default formula without queuing inbound verification diff", () => {
  const mkHdr = () => {
    const h = new Array(45).fill("");
    h[0] = "Client";
    h[1] = "Job name";
    h[2] = "Project code";
    h[10] = "Contractor costs";
    h[12] = "Equiv no of days in project";
    h[13] = "Equiv contr costs";
    h[14] = "Cont. costs check";
    h[16] = "External costs";
    h[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
    h[33] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
    return h;
  };
  const mkFormulaRow = (r1) => {
    const f = new Array(45).fill("");
    f[10] = `=M${r1}*KeyInfo!$D$13`;
    f[12] = `=AG${r1}/KeyInfo!$D$12`;
    f[13] = `=M${r1}*KeyInfo!$D$13`;
    f[14] = `=N${r1}-K${r1}`;
    f[33] = `=if(K${r1}+Q${r1}=0,"",K${r1}+Q${r1})`;
    return f;
  };
  const mkJobValRow = (rev = 55000, cost = 40000) => {
    const v = new Array(45).fill("");
    v[0] = "Channel 4";
    v[1] = "IT Transformation";
    v[2] = "job-uuid-1";
    v[10] = cost;
    v[12] = 20;
    v[13] = cost;
    v[14] = 0;
    v[32] = rev;
    v[33] = cost;
    return v;
  };
  const mkClearedSheetValRow = () => {
    const v = new Array(45).fill("");
    v[10] = 0;
    v[12] = 0;
    v[13] = 0;
    v[14] = 0;
    return v;
  };
  const hdr = mkHdr();

  // Case A: Baseline had old job on Row 2, Sheet cleared leaving K2=0 with =M2*KeyInfo!$D$13, Supabase already empty
  const resA = computeThreeWayTabMerge({
    tabName: "Pipeline",
    baselineValues: [hdr, mkJobValRow()],
    sheetValues: [hdr, mkClearedSheetValRow()],
    sheetFormulas: [hdr, mkFormulaRow(2)],
    supaValues: [hdr, new Array(45).fill("")],
    supaFormulas: [hdr, new Array(45).fill("")],
    allowInbound: true,
    directRelationalProjection: true,
  });
  assert.equal(resA.inboundCellChanges.some((c) => c.cellA1 === "K2"), false, "Must NOT queue K2 inbound edit on cleared JobCosting row");
  assert.equal(resA.outboundCellChanges.some((c) => c.cellA1 === "K2"), false, "Must NOT queue K2 outbound wipe");
  assert.equal(resA.mergedValues[1][10], "");
  assert.equal(resA.mergedFormulas[1][10], "=M2*KeyInfo!$D$13");
  assert.equal(resA.nextBaselineValues[1][10], 0);

  // Case B: First-run human clear (Baseline and Supabase still hold old job, Sheet cleared leaving K2=0 with default formula)
  const oldJob = mkJobValRow();
  const resB = computeThreeWayTabMerge({
    tabName: "Pipeline",
    baselineValues: [hdr, oldJob],
    sheetValues: [hdr, mkClearedSheetValRow()],
    sheetFormulas: [hdr, mkFormulaRow(2)],
    supaValues: [hdr, [...oldJob]],
    supaFormulas: [hdr, new Array(45).fill("")],
    allowInbound: true,
    directRelationalProjection: true,
  });
  const inCellsB = new Set(resB.inboundCellChanges.map((c) => c.cellA1));
  assert.equal(inCellsB.has("A2") && inCellsB.has("B2") && inCellsB.has("AG2"), true, "Cleared A2/B2/AG2 still pull inbound");
  assert.equal(inCellsB.has("K2"), false, "Cleared row Col K template formula must NOT enter inboundCellChanges");
  assert.equal(resB.outboundCellChanges.some((c) => c.cellA1 === "K2"), false);
  assert.equal(resB.mergedFormulas[1][10], "=M2*KeyInfo!$D$13");

  // Case C: New Pulse job created on previously blank Row 2 while Sheet has K2=0 template formula -> pushes out normally
  const resC = computeThreeWayTabMerge({
    tabName: "Pipeline",
    baselineValues: [hdr, mkClearedSheetValRow()],
    sheetValues: [hdr, mkClearedSheetValRow()],
    sheetFormulas: [hdr, mkFormulaRow(2)],
    supaValues: [hdr, mkJobValRow()],
    supaFormulas: [hdr, new Array(45).fill("")],
    allowInbound: true,
    directRelationalProjection: true,
  });
  const outCellsC = new Set(resC.outboundCellChanges.map((c) => c.cellA1));
  assert.equal(outCellsC.has("A2") && outCellsC.has("B2") && outCellsC.has("AG2"), true, "New Pulse job pushes out normally");
});

test("Cloudflare 52x telemetry failures clear perClientMetrics (no zeroed Anomaly guard drops) and debounce transient platform alerts", async () => {
  const cf522Html =
    '<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<title>supabase.co | 522: Connection timed out</title>';
  const activeClients = [
    { id: makeSyntheticUuid(6981), client_name: "APPTEST" },
    { id: makeSyntheticUuid(6982), client_name: "Rascal Ventures" },
  ];

  // 1a. Paginated table query failure (e.g. pulse_outgoing_items returns CF 522) clears perClientMetrics and perClientIssues
  const makeMockSb = ({ failTable, errorMessage }) => ({
    from(tableName) {
      const chain = {
        select() { return chain; },
        eq() { return chain; },
        in() { return chain; },
        order() { return chain; },
        limit() {
          if (tableName === failTable) return Promise.resolve({ data: null, error: { message: errorMessage } });
          return Promise.resolve({ data: [], error: null });
        },
        range() { return chain; },
        then(resolve, reject) {
          const payload = tableName === failTable
            ? { data: null, error: { message: errorMessage } }
            : { data: [], error: null };
          return Promise.resolve(payload).then(resolve, reject);
        },
      };
      return chain;
    },
  });

  const pagedFailRes = await collectZeroGridHealthAndMetrics_(
    makeMockSb({ failTable: "pulse_outgoing_items", errorMessage: cf522Html }),
    activeClients,
    []
  );
  assert.equal(pagedFailRes.perClientMetrics.size, 0, "Failed paginated query must clear perClientMetrics instead of returning 0 counts");
  assert.equal(pagedFailRes.perClientIssues.size, 0, "Failed paginated query must clear perClientIssues");
  assert.equal(pagedFailRes.platformIssues.length, 1);
  assert.equal(pagedFailRes.platformIssues[0].tab, "Health telemetry");
  assert.ok(isTransientBridgeNetworkError_(pagedFailRes.platformIssues[0].supabaseValue));

  // 1b. Direct PostgREST system_config (cronCfgRes) failure throws into catch instead of reporting false "Cron clock: missing"
  const cronFailRes = await collectZeroGridHealthAndMetrics_(
    makeMockSb({ failTable: "system_config", errorMessage: cf522Html }),
    activeClients,
    []
  );
  assert.equal(cronFailRes.perClientMetrics.size, 0, "Failed system_config query must clear perClientMetrics");
  assert.equal(cronFailRes.platformIssues.length, 1);
  assert.equal(cronFailRes.platformIssues[0].tab, "Health telemetry");
  assert.ok(!cronFailRes.platformIssues.some((i) => i.tab === "Cron clock"), "Must not emit false Cron clock missing on CF 522");

  // 2. evaluateClientParityNotificationTransition_ debounces transient CF 522 System (platform health) alerts
  const transientPlatformRow = {
    clientName: "System (platform health)",
    dashboardMismatchCount: 0,
    cashMismatchCount: 0,
    relationalMismatchCount: 2,
    totalMismatchCount: 2,
    sampleMismatches: [
      { tab: "Health telemetry", cell: "collector", supabaseValue: `pulse_outgoing_items health query failed: ${cf522Html}` },
      { tab: "Verifier suite error", cell: "Relational alerts", supabaseValue: "524 A timeout occurred" },
    ],
  };
  const run1 = evaluateClientParityNotificationTransition_({
    name: "System (platform health)",
    enrichedRow: transientPlatformRow,
    fp: "0:0:2|cf522",
    nowIso: "2026-12-23T02:41:00.000Z",
    prevNotified: null,
    prevPending: null,
  });
  assert.equal(run1.shouldNotify, false, "Single transient CF 522 platform telemetry blip must debounce on Run 1");
  assert.equal(run1.nextPending?.count, 1);

  const run2 = evaluateClientParityNotificationTransition_({
    name: "System (platform health)",
    enrichedRow: transientPlatformRow,
    fp: "0:0:2|cf522",
    nowIso: "2026-12-23T03:41:00.000Z",
    prevNotified: run1.nextNotified,
    prevPending: run1.nextPending,
  });
  assert.equal(run2.shouldNotify, true, "Persistent platform telemetry failure must notify on Run 2");

  // Non-transient platform health issues (e.g. Cron clock missing, Backup health) still notify immediately on Run 1
  for (const tab of ["Cron clock", "Backup health", "Alerts parity"]) {
    const imm = evaluateClientParityNotificationTransition_({
      name: "System (platform health)",
      enrichedRow: {
        clientName: "System (platform health)",
        dashboardMismatchCount: 0,
        cashMismatchCount: 0,
        relationalMismatchCount: 1,
        totalMismatchCount: 1,
        sampleMismatches: [{ tab, cell: "check", supabaseValue: "missing" }],
      },
      fp: `0:0:1|${tab}`,
      nowIso: "2026-12-23T02:41:00.000Z",
    });
    assert.equal(imm.shouldNotify, true, `Non-transient platform issue "${tab}" must still notify immediately on Run 1`);
  }
});
