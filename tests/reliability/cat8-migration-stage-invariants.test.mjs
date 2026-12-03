import {
  resetOfflineHarness,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  getLiveClientTabGrid_,
  updatePerformanceInputCellDirect,
  updateInvoiceSlotDirect,
  addNewJobDirect,
  deleteJobDirect,
} = await import("../../services/relationalWorkspaceService.js");
const {
  saveCashflowReconCellsDirect,
  updateCellNoteDirect,
} = await import("../../services/relationalViewsService.js");
const { getCashflowReconData } = await import("../../services/cashflowReconService.js");
const { buildPortalKeyDataPayload } = await import("../../pages/api/portal/key-data.js");
const { computeCash } = await import("../../services/calcEngine/statementsCalc.js");
const { computeOutgoingsRollups, colIdxForMonth36 } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const {
  loadRelationalAutomatorWorkspace,
  refreshRelationalAutomatorCalcsInMemory,
} = await import("../../services/relationalAutomatorCore.js");
const { computeAndPersistRelationalDiscrepancies } = await import("../../services/relationalComparisonEngine.js");
const { computeNativeMgmtRepForClient } = await import("../../services/mgmtRepEngine.js");
const {
  loadPersistedOrEvaluateMasterComparisonTab,
  loadMasterContextTabFromConfig,
  invalidateClientNativeMasterCompCache,
} = await import("../../services/nativeMasterComparisonService.js");
const { preloadClientRelationalProactiveBundle } = await import("../../services/relationalProactiveService.js");
const { fetchOutgoingsReconciledColLetters } = await import("../../services/expensesService.js");
const { collectAndPersistSystemIntegrityTelemetry } = await import("../../services/systemHealthWatchdog.js");
const {
  parseReconPeriodTab,
  projectReconPeriodToGrid,
} = await import("../../services/relationalReconService.js");
const { formatCellForDisplay } = await import("../../services/gasRuntime/sheetValueUtils.js");
const {
  formatInvoiceRefForSheet,
  toSheetDateFormat,
  parseSheetDate,
} = await import("../../utils/helpers.js");
const {
  BRIDGE_BIDIRECTIONAL_TABS,
  getLatestBridgeSourceUpdatedAtMs_,
} = await import("../../services/clientSheetBridgeService.js");
const {
  loadNativeClientTabRecordsBatch,
  invalidateClientNativeCalcCache,
} = await import("../../services/nativeClientCalcService.js");
const {
  recalculateClientPureRelational,
  comparePureRelationalWithStored,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const { PHASE9_BURNIN_TELEMETRY_KEY } = await import("../../services/phase9BurnInWatchdogService.js");
const {
  getClientSettings,
  saveClientSettings,
} = await import("../../services/clientSettingsService.js");
const {
  DEFAULT_STANDARD_LEAD_SOURCES,
  getGlobalSettings,
  invalidateGlobalSettingsCache,
  recomputeDerivedPayrollTaxYear,
  saveGlobalSettings,
} = await import("../../services/globalSettingsService.js");
const {
  loadTenantKeyInfo,
  upsertTenantKeyInfo,
  extractTypedKeyInfoFromGrids,
  extractPayrollTaxTablesFromKeyInfoGrid,
  projectTenantKeyInfoToClientKeyInfoGrid,
  computeDerivedKeyInfoFields,
  computeRemainingPlCategories,
  kpiColourRulesTo18SlotArray,
} = await import("../../services/tenantKeyInfoService.js");
const { mergeKeyInfoUnroundedTaxCells_ } = await import("../../services/masterEngineAdminService.js");
const { loadRelationalKeyInfoContext } = await import("../../services/relationalFinancialViewHelper.js");
const { getMasterKeyInfoSettings } = await import("../../services/setupService.js");
const { computePushOutgoingsGridEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");
const { handleEomGetPlCompData, handleEomLoadBankAccounts } = await import("../../services/eomTools.js");
const {
  verifyZeroGridReadiness,
  verifyBlueprintRetirementReadiness,
  retireClientTabBlueprints,
} = await import("../../services/gridRetirementService.js");
const { setControlPlaneSource } = await import("../../services/supabaseClient.js");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      rpcHandlers: {
        pulse_allocate_sheet_rows: async ({ p_client_id, p_tab_type, p_count = 1 }, sb) => {
          const { data: rows } = await sb
            .from("pulse_jobs")
            .select("sheet_row_num, sheet_child_row_count")
            .eq("client_id", p_client_id)
            .eq("tab_type", String(p_tab_type || "confirmed").toLowerCase());
          let maxRow = 2;
          for (const r of rows || []) {
            const end = Number(r.sheet_row_num || 2) + Math.max(0, Number(r.sheet_child_row_count) || 0);
            if (end > maxRow) maxRow = end;
          }
          const out = Array.from({ length: Number(p_count) || 1 }, (_, i) => maxRow + 1 + i);
          return { data: out, error: null };
        },
      },
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsBooks: extraOpts.sheetsBooks || {},
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
}

test("Cat8.1: pure_relational zero-blueprint fail-closed execution across getLiveClientTabGrid_, writers & Recon readers (0 Sheets calls)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: false });
  const { rawSheets, supabase } = makeStrictHarness(fixture);
  // Arm wildcard Sheets failure so ANY Google Sheets API call crashes loudly
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Google Sheets called during pure_relational execution") });

  const sbCtx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  assert.equal(sbCtx.phase9CalcMode, "pure_relational");
  assert.equal(sbCtx.gridStorageRetired, true);

  // 1a. getLiveClientTabGrid_ with strictNoFallback: true across all 7 live tabs (incl. Confirmed without tabHeaders!)
  for (const tabName of ["KeyInfo", "Cash", "Outgoings", "Salaries", "Budget", "Confirmed", "Pipeline"]) {
    const res = await getLiveClientTabGrid_(sbCtx, tabName, { valuesOnly: true, strictNoFallback: true });
    assert.ok(Array.isArray(res?.data?.values_grid) && res.data.values_grid.length > 0, `Expected non-empty grid for ${tabName}`);
    if (tabName === "Confirmed" || tabName === "Pipeline") {
      assert.ok(res.data.values_grid[0].length >= 96, `Canonical fallback headers missing for ${tabName}`);
      assert.equal(res.data.values_grid[0][0], "Client");
      assert.equal(res.data.values_grid[0][37], "Start date");
      assert.equal(res.data.values_grid[0][38], "End date");
      assert.equal(res.data.values_grid[0][95], "Dir inv 3 app ID");
      assert.equal(res.data.values_grid[0][106], "Dir costs o/s");
      if (tabName === "Pipeline") {
        assert.equal(res.data.values_grid[0][39], "% likel.");
        assert.equal(res.data.values_grid[0][107], "Copied to confirmed tab?");
      }
    }
  }

  // 1b. updatePerformanceInputCellDirect upserts pulse_financial_statements directly on manual input row R8
  const perfRes = await updatePerformanceInputCellDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    rowNum: 8,
    colIdx: 6,
    value: 7250,
    deferBackgroundRecompute: true,
  });
  assert.equal(perfRes.handled, true);
  assert.equal(perfRes.success, true);
  const perfRow = supabase.__getRows("pulse_financial_statements").find((r) => r.statement_type === "performance" && r.row_index === 8);
  assert.equal(perfRow.fy1_months[0], 7250);

  // 1c. saveCashflowReconCellsDirect writes cleared non-adj tombstone "" & persists tab_meta.Cash.notes_grid
  const cashSave = await saveCashflowReconCellsDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    updates: [{ rowNum: 8, colIdx: 1, value: "" }],
    notes: [{ rowNum: 8, colIdx: 1, note: "Cleared direct costs test note" }],
    bgChanges: [{ rowNum: 8, colIdx: 1, backgroundColor: { red: 0.85, green: 0.92, blue: 0.82 } }],
    isAdmin: true,
  });
  assert.equal(cashSave.handled, true);
  assert.equal(cashSave.success, true);
  const r8Adj = supabase.__getRows("pulse_cash_adjustments").find((a) => a.sheet_row_num === 8 && a.sheet_col_idx === 1);
  assert.equal(r8Adj.raw_value, "");
  assert.equal(r8Adj.cell_note, "Cleared direct costs test note");
  const finCfg = supabase.__getRows("pulse_financial_configs")[0];
  assert.ok(finCfg.tab_meta?.Cash?.notes_grid?.__bg_colors?.["7:1"]);

  // 1d. updateCellNoteDirect on Outgoings and empty invoice slot clearing (handled: true, never handled: false)
  const outgNote = await updateCellNoteDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    targetTab: "Outgoings",
    rowNum: 126,
    colIdx: 26,
    note: "Office note persisted cleanly",
  });
  assert.equal(outgNote.handled, true);
  assert.equal(outgNote.success, true);

  const emptyInvSlotNoteClear = await updateCellNoteDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    targetTab: "Confirmed",
    rowNum: 3,
    colIdx: 55, // slot 3 empty on Alpha Ltd
    note: "",
  });
  assert.equal(emptyInvSlotNoteClear.handled, true);
  assert.equal(emptyInvSlotNoteClear.cleanNote, "");

  // 1e. getCashflowReconData & buildPortalKeyDataPayload under pure_relational with ZERO Google Sheets calls
  const reconPayload = await getCashflowReconData({
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    reconSheetId: fixture.reconSheetId,
    clientName: fixture.clientName,
    targetMonthKey: "2026-11",
    _forceMode: "relational",
  });
  assert.equal(reconPayload.success, true);
  assert.equal(reconPayload.taxPaymentMethod, "Actual"); // raw empty KeyInfo!B10 -> "Actual" (not "Standard")
  assert.equal(reconPayload.hasTargetTab, true);
  assert.equal(reconPayload.isReconciledComplete, true);
  assert.ok(reconPayload.bankTransactions.some((t) => t.payee === "Stationery Shop" && t.isNew === true));
  assert.ok(reconPayload.unreconciledItems.some((u) => u.payee === "Courier Ltd"));

  const kdPayload = await buildPortalKeyDataPayload({
    sheets: rawSheets,
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    initialReconSheetId: fixture.reconSheetId,
    _forceInputsReadMode: "relational",
    _forceFinancialsReadMode: "relational",
    _forceReconReadMode: "relational",
  });
  assert.equal(kdPayload.outgoings.reconMonths["2611"]?.isReconciled, true);
  assert.ok(kdPayload.outgoings.reconMonths["2611"]?.unreconciledItems?.length > 0);
  assert.equal(rawSheets.__calls.length, 0, "Zero Sheets calls permitted in pure_relational Recon path");
});

test("Cat8.2: 2nd-pass idempotency across statementsCalc, outgoingsCalc, salariesCalc, and Recon round-trip", () => {
  const fyCalendar = computeFyCalendar(45748);
  const tki = {
    fy_start_date: 45748,
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    vat_payment_scheme: "Accrual",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_rate: 0.2,
    tax_payment_method: "Standard",
    cashflow_contractors_method: "Notes metadata",
    making_up_cos_pct: 0.05,
    profit_share_pct: 0.1,
    profit_share_accrual: "Monthly",
    profit_share_payment: "Quarterly",
  };
  const calcs = Array.from({ length: 36 }, (_, m) => ({
    ym: fyCalendar.months[m].ym,
    confirmed_revenue: 10000,
    confirmed_net_income: 10000,
    confirmed_direct_costs: 2000,
    confirmed_cash_in: 10000,
    confirmed_direct_costs_out: 2000,
    pipeline_revenue: 0,
    pipeline_income: 0,
    pipeline_direct_costs: 0,
    pipeline_cash_in: 0,
    pipeline_direct_costs_out: 0,
  }));

  const outg1 = computeOutgoingsRollups({
    outgoingItems: [{ id: "o1", section: "expense", sheet_row_num: 126, vat_applicable: "Yes", invoice_timing: "Curr", payment_timing: "Curr", delivery_pct: 0, monthly_ym_amounts: { [calcs[0].ym]: 1000 } }],
    calcsRollups: calcs,
    salariesResult: { monthlyRollups: Array.from({ length: 36 }, () => ({ netPayCash: 2000, hmrcCash: 500, pensionCash: 0, salaryCost: 2500, cosSalaries: 1250 })) },
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const outg2 = computeOutgoingsRollups({
    outgoingItems: [{ id: "o1", section: "expense", sheet_row_num: 126, vat_applicable: "Yes", invoice_timing: "Curr", payment_timing: "Curr", delivery_pct: 0, monthly_ym_amounts: { [calcs[0].ym]: 1000 } }],
    calcsRollups: calcs,
    salariesResult: { monthlyRollups: Array.from({ length: 36 }, () => ({ netPayCash: 2000, hmrcCash: 500, pensionCash: 0, salaryCost: 2500, cosSalaries: 1250 })) },
    tenantKeyInfo: tki,
    fyCalendar,
  });
  assert.deepEqual(outg1.R8, outg2.R8);
  assert.deepEqual(outg1.R250, outg2.R250);

  const salArgs = {
    employees: [{ id: "e1", sheet_row_num: 4, employee_name: "Test Staff", fte_salary: 48000, fte: 1, start_date: "2025-04-01", end_date: "", delivery_pct: 0.5 }],
    tenantKeyInfo: { ...tki, paye_cycle: "Monthly", employment_allowance_eligible: "No", payroll_tax_tables: {} },
    fyCalendar,
    summaryOverrides: { "0:netPayCash": 1500 },
  };
  const sal1 = computeSalariesRollups(salArgs);
  const sal2 = computeSalariesRollups(salArgs);
  assert.deepEqual(sal1.monthlyRollups, sal2.monthlyRollups);

  const cashArgs = {
    calcsRollups: calcs,
    outgoingsResult: outg1,
    performanceResult: { rows: { R63: new Array(36).fill(0), R58: new Array(36).fill(0) }, fyTotals: [{}, {}, {}] },
    vatResult: { vatQuarterIndex: 1, rows: { R8: new Array(36).fill(0), R15: new Array(36).fill(0), R22: new Array(36).fill(0), R29: new Array(36).fill(0), R32: new Array(36).fill(0), R33: new Array(36).fill(0), R34: new Array(36).fill(0), R35: new Array(36).fill(0) } },
    cashAdjustments: [{ sheet_row_num: 21, sheet_col_idx: 3, raw_value: "", value: 0, formula: "" }],
    tenantKeyInfo: tki,
  };
  const c1 = computeCash(cashArgs);
  const c2 = computeCash(cashArgs);
  assert.deepEqual(c1.rows, c2.rows);

  // Recon parse -> project -> parse idempotency
  const reconGrid = Array.from({ length: 5 }, () => []);
  reconGrid[0][104] = "Xero";
  reconGrid[1][95] = true;
  reconGrid[2][1] = 46338;
  reconGrid[2][2] = "Main Bank";
  reconGrid[2][3] = "Vendor A";
  reconGrid[2][8] = 150;
  reconGrid[2][16] = "600 - Office";
  const p1 = parseReconPeriodTab({ clientId: "c1", clientName: "T", monthKey: "2611", grid: reconGrid, notesGrid: { __bg_colors: { "2:1": { red: 0.85, green: 0.92, blue: 0.82 } } } });
  const projGrid = projectReconPeriodToGrid(p1.periodRow, p1.items);
  const p2 = parseReconPeriodTab({ clientId: "c1", clientName: "T", monthKey: "2611", grid: projGrid, notesGrid: p1.periodRow.notes_grid });
  assert.equal(p2.items.length, p1.items.length);
  assert.equal(p2.items[0].out_amount, p1.items[0].out_amount);
  assert.equal(p2.items[0].is_new, p1.items[0].is_new);
});

test("Cat8.3: Orthogonal preservation — updating job invoice or Cash cell preserves _externalLinks, sibling notes & Cash 14/19/21", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const { supabase } = makeStrictHarness(fixture);

  await updateInvoiceSlotDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    tabName: "Confirmed",
    rowNum: 3,
    slotNum: 1,
    invoice: { amount: 6500, ref: "INV-9001", sendDate: "15-Nov-2026", daysToPay: 30, status: "Sent" },
  });

  const jobRow = supabase.__getRows("pulse_jobs").find((j) => j.id === fixture.jobConfId);
  assert.ok(jobRow.extra_fields?._externalLinks?.tabName === "Alpha", "_externalLinks must be preserved");
  assert.equal(jobRow.cell_notes?.["0:32"], "Preserved job note", "Sibling job cell note must be preserved");
  const invRow = supabase.__getRows("pulse_job_invoices").find((i) => i.job_id === fixture.jobConfId && i.slot_index === 0);
  assert.equal(invRow.cell_notes?.["0"], "Preserved inv note", "Invoice slot note must be preserved when amount updated");

  // Mutating Cash row 8 must never disturb preserved Cash row 14 note or row 21 tombstone
  await saveCashflowReconCellsDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    updates: [{ rowNum: 8, colIdx: 3, value: -1250 }],
  });
  const adjs = supabase.__getRows("pulse_cash_adjustments");
  const r14 = adjs.find((a) => a.sheet_row_num === 14 && a.sheet_col_idx === 2);
  const r21 = adjs.find((a) => a.sheet_row_num === 21 && a.sheet_col_idx === 20);
  assert.equal(r14?.cell_note, "Preserved core note");
  assert.equal(r21?.raw_value, "");
});

test("Cat8.4: Unit, percentage, date-serial & Google Sheets USER_ENTERED coercion matrix", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const { rawSheets } = makeStrictHarness(fixture, {
    sheetsBooks: {
      "sheet-coercion-test": {
        tabs: {
          InvCheck: {
            values: [["Ref"]],
          },
        },
      },
    },
  });

  // Hyphenated & zero-padded invoice refs quoted via formatInvoiceRefForSheet survive USER_ENTERED coercion
  const refs = ["6577-1", "6583-1", "00412", "INV-2026-01"];
  await rawSheets.spreadsheets.values.update({
    spreadsheetId: "sheet-coercion-test",
    range: "InvCheck!A2:A5",
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: refs.map((r) => [formatInvoiceRefForSheet(r)]),
    },
  });
  const readBack = await rawSheets.spreadsheets.values.get({
    spreadsheetId: "sheet-coercion-test",
    range: "InvCheck!A2:A5",
    valueRenderOption: "FORMATTED_VALUE",
  });
  assert.deepEqual(
    readBack.data.values.map((r) => String(r[0])),
    refs
  );

  // Demonstrate that WITHOUT formatInvoiceRefForSheet, harness accurately exposes Google's 6577-1 -> 1708242 date coercion bug
  await rawSheets.spreadsheets.values.update({
    spreadsheetId: "sheet-coercion-test",
    range: "InvCheck!B2:B2",
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [["6577-1"]] },
  });
  const unquoted = await rawSheets.spreadsheets.values.get({
    spreadsheetId: "sheet-coercion-test",
    range: "InvCheck!B2:B2",
  });
  assert.equal(unquoted.data.values[0][0], 1708242);

  // Likelihood bounds & formatting: Confirmed blank vs Pipeline 0..1 fraction (never 10,000%)
  assert.equal(formatCellForDisplay("client", "Pipeline", 2, 39, 0.75, [["", "", ""], [], []]), "75%");
  // Serial 46326 -> valid 2026 date (never 1-Jan-70)
  const parsed = parseSheetDate(46326);
  assert.ok(parsed && parsed.getFullYear() === 2026);
  assert.doesNotMatch(toSheetDateFormat(46326), /1970|Jan-70/i);
});

test("Cat8.5: Cross-surface invariants & strictSchema SQL enforcement (unknown column & mixed-PK rejection)", async () => {
  // Every interactive user-editable Client Sheet tab must stay in BRIDGE_BIDIRECTIONAL_TABS
  for (const requiredTab of ["Confirmed", "Pipeline", "Outgoings", "Salaries", "Budget", "NBtoFind", "Cash", "Performance"]) {
    assert.ok(
      BRIDGE_BIDIRECTIONAL_TABS.includes(requiredTab),
      `Editable tab "${requiredTab}" missing from BRIDGE_BIDIRECTIONAL_TABS`
    );
  }

  const fixture = buildPureRelationalPhase9TenantFixture();
  const { supabase } = makeStrictHarness(fixture);

  // strictSchema rejects unknown column lookup (matching Postgres 42703)
  const badColRes = await supabase.from("bank_recon_periods").select("closing_balance").limit(1);
  assert.ok(badColRes.error && badColRes.error.code === "42703");

  // strictSchema rejects unknown table lookup (matching Postgres PGRST205)
  const badTblRes = await supabase.from("accounting_journal_entries").select("id").limit(1);
  assert.ok(badTblRes.error && badTblRes.error.code === "PGRST205");

  // strictSchema rejects mixed-PK batch upsert (some rows have id, some omit id -> 23502)
  const mixedRes = await supabase
    .from("pulse_retainer_series")
    .upsert([
      { id: "00000000-0000-4000-8000-000000009901", client_id: fixture.clientId, client_name: fixture.clientName, tab_type: "confirmed", series_type: "fixed", series_key: "k1", customer_name: "A", series_name: "B" },
      { client_id: fixture.clientId, client_name: fixture.clientName, tab_type: "confirmed", series_type: "fixed", series_key: "k2", customer_name: "C", series_name: "D" },
    ]);
  assert.ok(mixedRes.error && mixedRes.error.code === "23502");
});

test("Cat8.6: Read-after-write & non-resurrection under pure_relational", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const { supabase } = makeStrictHarness(fixture);
  const sbCtx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // Delete Alpha Ltd job directly and confirm it does not reappear in subsequent getLiveClientTabGrid_ read
  const delRes = await deleteJobDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    targetTab: "Confirmed",
    jobUuid: fixture.jobConfId,
    expectedEndClientName: "Alpha Ltd",
    expectedJobName: "Phase 9 Core Build",
  });
  assert.equal(delRes.handled, true);
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === fixture.jobConfId), false);

  const afterDelGrid = await getLiveClientTabGrid_(sbCtx, "Confirmed", { valuesOnly: true, strictNoFallback: true });
  assert.equal(
    afterDelGrid.data.values_grid.some((r) => String(r?.[0] || "").includes("Alpha Ltd")),
    false,
    "Deleted job must stay deleted on immediate read-after-write"
  );

  // Add a new job and verify it appears immediately on subsequent getLiveClientTabGrid_ read
  const addRes = await addNewJobDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    targetTab: "Confirmed",
    jobData: {
      client: "Gamma Digital",
      jobName: "Q4 Sprint",
      projectCode: "GAM-01",
      revenue: 4200,
      directCosts: 0,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    },
  });
  assert.equal(addRes.handled, true);
  assert.equal(addRes.success, true);

  const afterAddGrid = await getLiveClientTabGrid_(sbCtx, "Confirmed", { valuesOnly: true, strictNoFallback: true });
  assert.equal(
    afterAddGrid.data.values_grid.some((r) => r?.[0] === "Gamma Digital" && r?.[1] === "Q4 Sprint"),
    true,
    "Newly created job must appear immediately in subsequent relational reads"
  );
});

test("Cat8.7: Sheet Bridge idle check watches relational updated_at & Phase 5 Cash notes/bg give relational precedence", async () => {
  // Part A: Bridge Fix #1 - getLatestBridgeSourceUpdatedAtMs_ under pure_relational
  const fA = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const staleTime = "2026-12-01T10:00:00.000Z";
  const baseMs = Date.parse("2026-12-01T11:00:00.000Z");
  const freshRelTime = "2026-12-01T11:05:00.000Z";

  for (const tbl of Object.keys(fA.tables)) {
    if (tbl === "clients") continue;
    for (const row of fA.tables[tbl] || []) {
      row.updated_at = staleTime;
    }
  }
  fA.tables.pulse_client_tab_blueprints = [
    {
      client_id: fA.clientId,
      client_name: fA.clientName,
      tab_name: "Confirmed",
      row_count: 10,
      col_count: 107,
      base_values_grid: [["Client"]],
      formulas_blueprint: [],
      notes_meta: {},
      blueprint_format_version: 2,
      updated_at: staleTime,
    },
  ];
  fA.tables.pulse_employees[0].updated_at = freshRelTime;

  const { supabase: sbA } = makeStrictHarness(fA);
  const ctxA = await resolveSupabaseSheetContext({ clientName: fA.clientName });
  const latestWithFreshRel = await getLatestBridgeSourceUpdatedAtMs_(sbA, ctxA);
  assert.equal(
    latestWithFreshRel,
    Date.parse(freshRelTime),
    "Fresh relational row updated_at must override older blueprint timestamp"
  );
  assert.equal(latestWithFreshRel <= baseMs - 2000, false, "Idle skip must NOT trigger when relational table updated");

  // Part A2: Zero blueprints + all relational tables older than baseMs - 2000 -> allows idle skip
  const fIdle = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  for (const tbl of Object.keys(fIdle.tables)) {
    if (tbl === "clients") continue;
    for (const row of fIdle.tables[tbl] || []) {
      row.updated_at = staleTime;
    }
  }
  const { supabase: sbIdle } = makeStrictHarness(fIdle);
  const ctxIdle = await resolveSupabaseSheetContext({ clientName: fIdle.clientName });
  const latestAllIdle = await getLatestBridgeSourceUpdatedAtMs_(sbIdle, ctxIdle);
  assert.ok(Number.isFinite(latestAllIdle) && latestAllIdle <= baseMs - 2000);

  // Part A3: DB query error -> returns NaN (fail-open so idle skip never suppresses sync on error)
  const failingSupabase = {
    from() {
      const q = {
        select() { return q; },
        eq() { return q; },
        in() { return q; },
        order() { return q; },
        limit() { return Promise.resolve({ data: null, error: { message: "transient error" } }); },
      };
      return q;
    },
  };
  const latestOnErr = await getLatestBridgeSourceUpdatedAtMs_(failingSupabase, ctxIdle);
  assert.equal(Number.isNaN(latestOnErr), true);

  // Part B: Bridge Fix #2 - loadNativeClientTabRecordsBatch gives finRec.notes_grid & __bg_colors precedence
  const fNotes = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  fNotes.tables.pulse_client_tab_blueprints = [
    {
      client_id: fNotes.clientId,
      client_name: fNotes.clientName,
      tab_name: "Cash",
      row_count: 40,
      col_count: 37,
      base_values_grid: [["Cashflow"]],
      formulas_blueprint: [],
      notes_meta: {
        "0:0": "Legacy col-0 note",
        "7:1": "Stale blueprint note",
        __bg_colors: {
          "7:1": { red: 0.1, green: 0.1, blue: 0.1 },
          "9:1": { red: 0.85, green: 0.92, blue: 0.82 },
        },
      },
      blueprint_format_version: 2,
      updated_at: staleTime,
    },
    {
      client_id: fNotes.clientId,
      client_name: fNotes.clientName,
      tab_name: "Performance",
      row_count: 70,
      col_count: 50,
      base_values_grid: [["P&L"]],
      formulas_blueprint: [],
      notes_meta: {
        "0:1": "Legacy perf header",
        "5:2": "Stale perf note",
      },
      blueprint_format_version: 2,
      updated_at: staleTime,
    },
  ];
  fNotes.tables.pulse_financial_configs[0].tab_meta.Cash = {
    present: true,
    row_count: 77,
    col_count: 37,
    notes_grid: {
      "7:1": "Fresh relational note",
      __bg_colors: {
        "7:1": { red: 0.85, green: 0.92, blue: 0.82 },
      },
    },
  };
  fNotes.tables.pulse_financial_configs[0].tab_meta.Performance = {
    present: true,
    row_count: 70,
    col_count: 50,
    notes_grid: {
      "5:2": "Fresh rel perf note",
    },
  };
  invalidateClientNativeCalcCache();
  makeStrictHarness(fNotes);
  const ctxNotes = await resolveSupabaseSheetContext({ clientName: fNotes.clientName });
  const batch1 = await loadNativeClientTabRecordsBatch(ctxNotes, ["Cash", "Performance"], {
    source: "db",
    includeNotes: true,
  });
  const cashNotes1 = batch1.Cash?.notes_grid || {};
  assert.equal(cashNotes1["0:0"], "Legacy col-0 note");
  assert.deepEqual(cashNotes1.__bg_colors?.["7:1"], { red: 0.85, green: 0.92, blue: 0.82 });
  assert.equal(
    cashNotes1.__bg_colors?.["9:1"],
    undefined,
    "Un-resolved cell removed from finRec.notes_grid.__bg_colors must NOT be resurrected from stale blueprint"
  );
  assert.equal(batch1.Performance?.notes_grid?.["0:1"], "Legacy perf header");
  assert.equal(batch1.Performance?.notes_grid?.["5:2"], "Fresh rel perf note");

  // Part B2: Empty finRec.notes_grid.__bg_colors = {} (all cells un-resolved) overrides stale blueprint colors
  fNotes.tables.pulse_financial_configs[0].tab_meta.Cash.notes_grid.__bg_colors = {};
  invalidateClientNativeCalcCache();
  makeStrictHarness(fNotes);
  const ctxNotes2 = await resolveSupabaseSheetContext({ clientName: fNotes.clientName });
  const batch2 = await loadNativeClientTabRecordsBatch(ctxNotes2, ["Cash"], {
    source: "db",
    includeNotes: true,
  });
  assert.equal(batch2.Cash?.notes_grid?.__bg_colors, undefined);
});

test("Cat8.8: FY-total persistence (Perf R66/R67, Dash scenarios/PL, GPbyPL, VAT) & Watchdog Check #13 parity telemetry", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const makeStaleStmt = (type, rowIdx, label, section = "") => {
    const raw = new Array(50).fill("");
    raw[0] = label;
    raw[19] = 999999;
    raw[34] = 999999;
    raw[49] = 999999;
    return {
      id: `00000000-0000-4000-8888-${String(rowIdx + (type === "dashboard" ? 1000 : type === "gp_by_pl" ? 2000 : 0)).padStart(12, "0")}`,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      statement_type: type,
      row_index: rowIdx,
      section,
      line_label: label,
      fy1_months: new Array(12).fill(0),
      fy1_total: 999999,
      fy2_months: new Array(12).fill(0),
      fy2_total: 999999,
      fy3_months: new Array(12).fill(0),
      fy3_total: 999999,
      raw_row: raw,
    };
  };

  const upsertMissingStmt = (type, rowIdx, label) => {
    const existing = fixture.tables.pulse_financial_statements.find(
      (r) => r.statement_type === type && Number(r.row_index) === rowIdx
    );
    if (!existing) {
      fixture.tables.pulse_financial_statements.push(makeStaleStmt(type, rowIdx, label));
    } else {
      existing.fy1_total = 999999;
      existing.fy2_total = 999999;
      existing.fy3_total = 999999;
      const rr = Array.isArray(existing.raw_row) ? [...existing.raw_row] : new Array(50).fill("");
      while (rr.length < 50) rr.push("");
      rr[19] = 999999;
      rr[34] = 999999;
      rr[49] = 999999;
      existing.raw_row = rr;
    }
  };

  // Seed Performance R66/R67 + Dashboard extended rows + GPbyPL rows with stale 999999 totals
  upsertMissingStmt("performance", 57, "Profit before tax");
  upsertMissingStmt("performance", 58, "Est. Corp Tax");
  upsertMissingStmt("performance", 66, "Actual corp tax due on FY amt:");
  upsertMissingStmt("performance", 67, "Difference:");
  for (const r of [88, 89, 90, 106, 107, 108, 109, 111, 112, 113, 114, 119, 123, 124, 155, 160, 162, 164, 166, 168, 180, 186, 200, 206]) {
    upsertMissingStmt("dashboard", r, `Dash R${r}`);
  }
  for (const r of [5, 10, 12, 17, 19, 24, 26, 31, 33, 38, 45, 47, 55, 57, 169]) {
    upsertMissingStmt("gp_by_pl", r, `GPbyPL R${r}`);
  }
  fixture.tables.pulse_vat_schedules = [4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 18, 19, 20, 21, 22, 25, 26, 27, 28, 29, 32, 33, 34, 35].map((rIdx) => {
    const raw = new Array(50).fill("");
    raw[0] = `VAT R${rIdx}`;
    raw[19] = 999999;
    raw[34] = 999999;
    raw[49] = 999999;
    return {
      id: `00000000-0000-4000-8888-000000003${String(rIdx).padStart(3, "0")}`,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      row_index: rIdx,
      scheme: "Accrual",
      line_label: `VAT R${rIdx}`,
      fy1_months: new Array(12).fill(0),
      fy2_months: new Array(12).fill(0),
      fy3_months: new Array(12).fill(0),
      raw_row: raw,
    };
  });

  const { supabase } = makeStrictHarness(fixture);

  // 1. Run persist=true pass and verify 2nd-pass idempotency with strict 0 diffs
  const rec1 = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
  });
  assert.equal(rec1.persisted, true);

  const rec2 = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: false,
  });
  const cmp = comparePureRelationalWithStored({ inputs: rec2.inputs, result: rec2.result, tolerance: 0.01 });
  assert.equal(cmp.ok, true, `Expected 0 diffs after persist; got ${JSON.stringify(cmp.diffs.slice(0, 3))}`);

  const { data: stmts } = await supabase
    .from("pulse_financial_statements")
    .select("statement_type, row_index, fy1_total, fy2_total, fy3_total, raw_row")
    .eq("client_id", fixture.clientId);
  const byKey = new Map((stmts || []).map((r) => [`${r.statement_type}:${r.row_index}`, r]));

  const perf57 = byKey.get("performance:57");
  const perf66 = byKey.get("performance:66");
  const perf67 = byKey.get("performance:67");
  assert.notEqual(perf66.fy1_total, 999999);
  assert.equal(perf66.raw_row[19], perf66.fy1_total);
  const t57 = Number(perf57.fy1_total);
  const expectedT66 = t57 >= 250000 ? t57 * 0.25 : t57 <= 50000 ? t57 * 0.19 : t57 * 0.25 - ((250000 - t57) * 3) / 200;
  assert.ok(Math.abs(perf66.fy1_total - expectedT66) < 0.01, "Performance R66 FY1 total must match UK marginal corp tax");
  assert.notEqual(perf67.fy1_total, 999999);

  const dash166 = byKey.get("dashboard:166");
  const dash88 = byKey.get("dashboard:88");
  assert.notEqual(dash166.fy2_total, 999999);
  assert.equal(dash166.raw_row[34], dash166.fy2_total);
  assert.notEqual(dash88.fy1_total, 999999);

  const gp5 = byKey.get("gp_by_pl:5");
  const gp26 = byKey.get("gp_by_pl:26");
  assert.notEqual(gp5.fy2_total, 999999);
  assert.equal(gp5.raw_row[34], gp5.fy2_total);
  assert.notEqual(gp26.fy1_total, 999999);

  const { data: vatRows } = await supabase
    .from("pulse_vat_schedules")
    .select("row_index, fy1_months, fy2_months, fy3_months, raw_row")
    .eq("client_id", fixture.clientId);
  const vat4 = (vatRows || []).find((r) => Number(r.row_index) === 4);
  assert.ok(vat4);
  assert.notEqual(vat4.raw_row[19], 999999);
  const sum12 = (arr) => arr.reduce((a, b) => a + (Number(b) || 0), 0);
  assert.ok(Math.abs(Number(vat4.raw_row[19]) - sum12(vat4.fy1_months)) < 0.01);
  assert.ok(Math.abs(Number(vat4.raw_row[34]) - sum12(vat4.fy2_months)) < 0.01);
  assert.ok(Math.abs(Number(vat4.raw_row[49]) - sum12(vat4.fy3_months)) < 0.01);

  // 2. Verify System Health Watchdog Check #13 (`phase9_burnin_parity_drift`)
  const nowIso = new Date().toISOString();
  fixture.tables.system_config = [
    { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: nowIso } },
    { key: "parity_monitor_telemetry", value: { lastCompletedAt: nowIso } },
    {
      key: PHASE9_BURNIN_TELEMETRY_KEY,
      value: {
        checkedAt: nowIso,
        productionDrifts: [
          { track: "live_sheets", clientName: "APPTEST", totalMismatchCount: 3, maxDiff: 120 },
        ],
      },
    },
  ];
  invalidateSystemHealthCache();
  makeStrictHarness(fixture);
  const hTestOnly = await getSystemHealthSummary({ bypassCache: true });
  assert.equal(
    hTestOnly.issues.some((i) => i.id === "phase9_burnin_parity_drift"),
    false,
    "APPTEST-only drift must not trigger production phase9_burnin_parity_drift watchdog issue"
  );

  fixture.tables.system_config = [
    { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: nowIso } },
    { key: "parity_monitor_telemetry", value: { lastCompletedAt: nowIso } },
    {
      key: PHASE9_BURNIN_TELEMETRY_KEY,
      value: {
        checkedAt: nowIso,
        productionDrifts: [
          { track: "ast_shadow", clientName: "Rascal Ventures", totalMismatchCount: 2, maxDiff: 42.5 },
        ],
      },
    },
  ];
  invalidateSystemHealthCache();
  makeStrictHarness(fixture);
  const hProdDrift = await getSystemHealthSummary({ bypassCache: true });
  const driftIssue = hProdDrift.issues.find((i) => i.id === "phase9_burnin_parity_drift");
  assert.ok(driftIssue, "Production burn-in drift must surface Check #13 phase9_burnin_parity_drift");
  assert.equal(driftIssue.severity, "critical");
  assert.equal(driftIssue.immediateEmail, true);
});

test("Cat8.9: Stage 9B-2b clientSettings relational round-trip, Azure secret redaction, Outgoings!A112 sync & Bugs #1-#4 (0 Sheets calls)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const nowIso = new Date().toISOString();

  // Ensure Client KeyInfo grid has blank KPI rows 123..140 so Bug #2 proves object kpi_colour_rules drives thresholdsRaw
  while (fixture.tables.pulse_financial_configs[0].client_key_info_grid.length < 150) {
    fixture.tables.pulse_financial_configs[0].client_key_info_grid.push([]);
  }
  // Pre-seed Master sync config & Outgoings!A112 in fixture
  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      master_key_info_grid: [],
      data_chg_alert_grid: [],
      inv_app_list_meta: { headerRows: [["", "", "", "", "", "StripPre"]], extraCells: [] },
      jnl_app_list_meta: { headerRows: [[], ["", "", "", "", "", "Actual"]] },
      crm_list_config: { headerRows: [[], new Array(135).fill("")] },
      crm_comp_controls: { headerRows: [[], [], [], [], []] },
      accounting_coa_categories: ["200 - Sales", "400 - Advertising"],
      crm_raw_headers: ["Deal Name", "Amount", "Stage"],
      updated_at: nowIso,
    },
  ];
  fixture.tables.pulse_outgoing_items = [
    ...(fixture.tables.pulse_outgoing_items || []),
    {
      id: "00000000-0000-4000-8000-000000009912",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "making_up_cos",
      sort_order: 112,
      sheet_row_num: 112,
      name: "0%",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": 0 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  fixture.tables.sync_schedules = [
    {
      id: "00000000-0000-4000-8000-000000009991",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      module: "invoices",
      frequency: "4 hrs",
      is_enabled: true,
      metadata: {},
    },
  ];
  // Populate initial typed Master fields so Bug #3 can verify Master-only preservation
  Object.assign(fixture.tables.tenant_key_info[0], {
    fy_start_date: "1-Apr-2025",
    accounting_category_mappings: { revenue: ["Sales"], ignore: ["Total Income"] },
    chart_of_accounts: ["200 - Sales", "400 - Advertising"],
    pl_categories: ["Description", "Sales", "Advertising", "Total Income"],
    crm_connection_config: { googleSheetUrl: "", excel: { hasAzureClientSecret: false } },
    automation_config: { frequencies: { invoices: "4 hrs", crm: "1 hr", expenses: "4 hrs" } },
    crm_status_mappings: [{ status: "Proposal", likelihood: "50%", startDateRule: "Actual" }],
    product_line_mappings: [{ crmProductLine: "Retainer", mappedTo: "Strategy" }],
    lead_source_mappings: [{ crmSource: "Web", mappedTo: "Inbound" }],
    kpi_colour_rules: {
      grossProfit: { greenAbove: 0.55, orangeAbove: 0.45 },
      overheads: { redAbove: 0.3, greenAbove: 0 },
      operatingProfit: { greenAbove: 0.2, orangeAbove: 0.1 },
      staffCostsRatio: { redAbove: 0.72, orangeAbove: 0.65, greenAbove: 0.52 },
    },
  });

  const { rawSheets, supabase } = makeStrictHarness(fixture);
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during Stage 9B-2b relational settings execution"),
  });

  const sbCtx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // Bug #2: Object kpi_colour_rules resolves to 18-slot vector & relationalFinancialViewHelper thresholdsRaw
  const kpiVec = kpiColourRulesTo18SlotArray(fixture.tables.tenant_key_info[0].kpi_colour_rules);
  assert.equal(kpiVec.length, 18);
  assert.equal(kpiVec[0], 0.55);
  assert.equal(kpiVec[1], 0.45);
  assert.equal(kpiVec[5], 0.3);
  assert.equal(kpiVec[10], 0.2);
  assert.equal(kpiVec[15], 0.72);
  assert.equal(kpiVec[17], 0.52);

  const finKiCtx = await loadRelationalKeyInfoContext(sbCtx, { bypassCache: true });
  assert.ok(finKiCtx, "loadRelationalKeyInfoContext must resolve");
  assert.equal(finKiCtx.thresholdsRaw[0], "0.55");
  assert.equal(finKiCtx.thresholdsRaw[17], "0.52");

  // Bug #1: invalidateTenantKeyInfoCache clears BOTH name-keyed and id:<uuid> L1 cache entries
  const cachedFirst = await loadTenantKeyInfo(fixture.clientId);
  assert.equal(cachedFirst.vat_rate, 0.2);
  await upsertTenantKeyInfo(sbCtx, { ...cachedFirst, vat_rate: 0.25 }, { supabase });
  const reloadedById = await loadTenantKeyInfo(fixture.clientId);
  assert.equal(reloadedById.vat_rate, 0.25, "UUID cache key must be invalidated after upsertTenantKeyInfo");

  // Bug #3: extractTypedKeyInfoFromGrids with clientKeyInfoGrid & preserveMasterOnlyFields preserves Master columns
  const preservedTki = extractTypedKeyInfoFromGrids({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    normalizedKey: sbCtx.normalizedKey,
    clientKeyInfoGrid: fixture.tables.pulse_financial_configs[0].client_key_info_grid,
    existingTenantKeyInfo: fixture.tables.tenant_key_info[0],
    preserveMasterOnlyFields: true,
  });
  assert.deepEqual(preservedTki.accounting_category_mappings.revenue, ["Sales"]);
  assert.deepEqual(preservedTki.chart_of_accounts, ["200 - Sales", "400 - Advertising"]);
  assert.deepEqual(preservedTki.pl_categories, ["Description", "Sales", "Advertising", "Total Income"]);
  assert.equal(preservedTki.crm_status_mappings.length, 1);
  assert.equal(preservedTki.product_line_mappings.length, 1);
  assert.equal(preservedTki.lead_source_mappings.length, 1);

  // Bug #4: DataChgAlert-only sync updates automation_config without wiping KeyInfo columns
  const dcaGrid = [];
  dcaGrid[1] = [];
  dcaGrid[1][24] = "2 hrs";
  dcaGrid[2] = [];
  dcaGrid[2][24] = "30 mins";
  dcaGrid[3] = [];
  dcaGrid[3][24] = "1 hr";
  const dcaSyncedTki = extractTypedKeyInfoFromGrids({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    normalizedKey: sbCtx.normalizedKey,
    dataChgAlertGrid: dcaGrid,
    existingTenantKeyInfo: preservedTki,
  });
  assert.equal(dcaSyncedTki.automation_config.frequencies.invoices, "2 hrs");
  assert.equal(dcaSyncedTki.automation_config.frequencies.crm, "30 mins");
  assert.equal(dcaSyncedTki.automation_config.frequencies.expenses, "1 hr");
  assert.equal(dcaSyncedTki.primary_currency, "GBP");

  // Derived fields & remaining P&L categories
  const derived = computeDerivedKeyInfoFields({
    fy_start_date: "1-Apr-2025",
    vat_quarters: "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan",
    revenue_or_income_mode: "Income",
    direct_costs_mode: "Contractors",
  });
  assert.equal(derived.vat_payment_months, "Mar, Jun, Sep, Dec");
  assert.equal(derived.setupWarning, "NOT ALLOWED");
  assert.ok(Number(derived.corp_tax_deadline) > 45000);
  assert.deepEqual(
    computeRemainingPlCategories(
      ["Description", "Sales", "Advertising", "Total Income"],
      { revenue: ["Sales"], ignore: ["Total Income"] }
    ),
    ["Description", "Advertising"]
  );

  // Full 8-section saveClientSettings & getClientSettings round-trip (0 Sheets calls + no plaintext secret)
  const AZURE_SECRET = "super-secret-azure-9b2b";
  const saveRes = await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      main: {
        pulseStartDate: "1-Apr-2025",
        vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
        vatPaymentScheme: "Cash",
        vatRate: "20%",
        payeCycle: "Quarterly",
        employmentAllowanceEligible: "Yes",
        employmentAllowanceAmount: "5000",
        contractorsHandling: "Cell values",
        useGrossProfitMethod: "No",
        revenueSpreadMethod: "EvenByDayFlatMonths",
        unevenSplit: "No",
        qbTaxRegion: "US",
        hoursPerWorkday: "8",
        primaryCurrency: "GBP",
        externalSheetLinking: "No",
      },
      customisation: {
        revenueFocus: "Revenue",
        directCostsMode: "Contractors",
        taxPaymentMethod: "Equal",
        currencySymbol: "£",
        thousandsSeparator: ",",
        invoiceMethod: "Whole",
        profitSharePercent: "15%",
        profitShareAccrual: "Monthly",
        profitSharePayment: "YearlyM13",
        makingUpCostOfSalePercent: "12.5",
        kpiColouring: {
          grossProfit: { greenAbove: "52%", orangeAbove: "46%" },
          overheads: { redAbove: "31%", greenAbove: "0%" },
          operatingProfit: { greenAbove: "18%", orangeAbove: "8%" },
          staffCostsRatio: { redAbove: "70%", orangeAbove: "65%", greenAbove: "55%" },
        },
      },
      accounting: {
        toolInUse: "Xero",
        invoiceNumberFormatting: "Actual",
        expenseStatusMapping: "Estimated",
        bankAccounts: ["Operating", "Savings"],
        bankAccountIds: ["id-op", "id-sav"],
        bankAccountDetails: [
          { name: "Operating", id: "id-op" },
          { name: "Savings", id: "id-sav" },
        ],
        nonCashBankAccounts: ["Stripe"],
        nonCashBankAccountIds: ["id-stripe"],
        nonCashBankAccountDetails: [{ name: "Stripe", id: "id-stripe" }],
        contractorsManual: ["610 - Contractors"],
        passThroughManual: ["620 - PassThrough"],
        rechargedExpensesDeliveryPct: "0%",
        mappings: {
          revenue: ["Sales"],
          cosStaffCosts: [],
          nonCosStaffCosts: [],
          corporationTax: [],
          depreciation: [],
          otherCostOfSale: [],
          nonOperatingIncome: [],
          nonOperatingExpenses: [],
          ignore: ["Total Income"],
        },
      },
      crm: {
        toolInUse: "HubSpot",
        crmDrives: "Confirmed",
        googleSheetTab: "",
        googleSheetKeyHeaders: "",
        googleSheetHeaderRow: "1",
        clickUpListId: "cu-1",
        clickUpViewId: "view-2",
        mondayBoardId: "mon-3",
        excel: {
          azureTenantId: "ten-1",
          azureClientId: "cli-1",
          azureClientSecret: AZURE_SECRET,
          driveId: "drv-1",
          fileId: "fil-1",
          worksheetName: "Sheet1",
          range: "A1:Z100",
          columnRow: "1",
          keyHeaders: "Deal,Amount",
        },
        fieldMappings: [
          { key: "client", crmField: "Account Name", formatRule: "String" },
          { key: "job", crmField: "Deal Name", formatRule: "" },
          { key: "projectCode", crmField: "Code", formatRule: "" },
          { key: "revenue", crmField: "Value", formatRule: "Actual" },
          { key: "directCosts", crmField: "Costs", formatRule: "" },
          { key: "startDate", crmField: "Start", formatRule: "Actual" },
          { key: "endDate", crmField: "End", formatRule: "Actual" },
          { key: "likelihood", crmField: "Prob", formatRule: "Actual" },
          { key: "status", crmField: "Stage", formatRule: "" },
          { key: "projectRetainer", crmField: "Type", formatRule: "From CRM" },
          { key: "leadSource", crmField: "Source", formatRule: "Mapped" },
          { key: "dateAddedToPipeline", crmField: "Created", formatRule: "" },
          { key: "productLine", crmField: "Service", formatRule: "Mapped" },
        ],
        jobDefinitions: {
          confirmedLikelihood: "90%",
          confirmedStatus: "Won",
          confirmedOperator: "And",
          pipelineExcludedStatuses: "Lost,Archived",
        },
      },
      crmStatusMapping: [{ status: "Proposal", likelihood: "60%", startDateRule: "Actual" }],
      jobs: {
        jobCostingStyle: "JobCosting",
        standardChargeOutRate: "3000",
        contractorDayRate: "1500",
        dateAdjustment: {
          projectStartDate: "1st of month",
          projectEndDate: "Last of month",
          retainerDates: "Actual",
          retainerDur: "Exact",
          moveCrmDatesIfPast: "Yes",
          noEndDateRetainerMonths: "12",
        },
        productLines: ["Strategy", "Delivery"],
        productLineMappings: [{ crmProductLine: "Retainer", mappedTo: "Strategy" }],
        leadSources: ["Partner"],
        leadSourceMappings: [{ crmSource: "Web", mappedTo: "Inbound" }],
      },
      automation: {
        frequencies: { invoices: "1 hr", crm: "15 mins", expenses: "2 hrs" },
        invoices: {
          monthsToCompare: "12",
          discrepancies: { missingInvoice: "Ignore", selectDuplicateOverride: "No" },
        },
        expenses: { monthsToCompare: "9", discrepancies: { missingCost: "Ignore" } },
        crm: { monthsToCompare: "4", monthsForOthers: "12", pipelineAddJobsToConf: "No" },
      },
      pulse: {
        showStaffCostsRatio: "Yes",
        showCashMenu: "No",
        showBudget: "Yes",
        showCashflowChart: "Yes",
        showLast12MonthsChart: "No",
        showTrendlines: "Yes",
      },
    },
  });
  assert.equal(saveRes.success, true);

  // Rule 15: Plaintext Azure secret MUST NEVER appear in tenant_key_info
  const { data: savedTki } = await supabase
    .from("tenant_key_info")
    .select("*")
    .eq("client_id", fixture.clientId)
    .single();
  assert.equal(JSON.stringify(savedTki).includes(AZURE_SECRET), false, "Plaintext Azure secret leaked into tenant_key_info!");
  assert.equal(savedTki.crm_connection_config?.excel?.hasAzureClientSecret, true);
  assert.equal(savedTki.making_up_cos_pct, 0.125);
  assert.equal(savedTki.cashflow_contractors_method, "Cell values");
  assert.equal(savedTki.use_gross_profit_method, "No");
  assert.equal(savedTki.revenue_spread_method, "EvenByDayFlatMonths");
  assert.equal(savedTki.uneven_split, "No");
  assert.equal(savedTki.hours_per_workday, 8);
  assert.equal(savedTki.key_info_extra?.qbTaxRegion, "US");

  // Outgoings!A112 synchronized
  const { data: out112 } = await supabase
    .from("pulse_outgoing_items")
    .select("name, raw_scalars, sheet_row_num")
    .eq("client_id", fixture.clientId)
    .eq("sheet_row_num", 112)
    .single();
  assert.equal(out112.name, "12.5%");
  assert.equal(out112.raw_scalars["0"], 0.125);

  // JobCosting headers provisioned onto pulse_master_sync_configs.crm_comp_controls
  const { data: savedSyncCfg } = await supabase
    .from("pulse_master_sync_configs")
    .select("crm_comp_controls, master_key_info_grid")
    .eq("client_id", fixture.clientId)
    .single();
  assert.equal(savedSyncCfg.crm_comp_controls?.headerRows?.[4]?.[66], "Date job will start");
  assert.equal(savedSyncCfg.master_key_info_grid?.[34]?.[23], AZURE_SECRET);
  assert.equal(savedSyncCfg.master_key_info_grid?.[19]?.[1], "Cell values");
  assert.equal(savedSyncCfg.master_key_info_grid?.[4]?.[23], "US");
  assert.equal(savedSyncCfg.master_key_info_grid?.[21]?.[1], 8);

  // Read back via getClientSettings with 0 Google Sheets calls
  const readBack = await getClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    bypassCache: true,
  });
  assert.equal(readBack.main.vatPaymentScheme, "Cash");
  assert.equal(readBack.main.employmentAllowanceAmount, "5000");
  assert.equal(readBack.main.contractorsHandling, "Cell values");
  assert.equal(readBack.main.useGrossProfitMethod, "No");
  assert.equal(readBack.main.revenueSpreadMethod, "EvenByDayFlatMonths");
  assert.equal(readBack.main.unevenSplit, "No");
  assert.equal(readBack.main.qbTaxRegion, "US");
  assert.equal(readBack.main.hoursPerWorkday, "8");
  assert.equal(readBack.customisation.makingUpCostOfSalePercent, "12.5%");
  assert.equal(readBack.customisation.kpiColouring.grossProfit.greenAbove, "52.00%");
  assert.equal(readBack.accounting.invoiceNumberFormatting, "Actual");
  assert.equal(readBack.accounting.expenseStatusMapping, "Estimated");
  assert.equal(readBack.accounting.rechargedExpensesDeliveryPct, "0%");
  assert.deepEqual(readBack.accounting.sheetRemainingCategories, ["Description", "Advertising"]);
  assert.equal(readBack.crm.excel.azureClientSecret, "••••••••");
  assert.equal(readBack.crm.jobDefinitions.confirmedLikelihood, "90%");
  assert.equal(readBack.jobs.jobCostingStyle, "JobCosting");
  assert.equal(readBack.jobs.standardChargeOutRate, "3000");
  assert.equal(readBack.jobs.dateAdjustment.noEndDateRetainerMonths, "12");
  assert.equal(readBack.automation.frequencies.invoices, "1 hr");
  assert.equal(readBack.automation.invoices.discrepancies.selectDuplicateOverride, "No");
  assert.equal(readBack.automation.crm.monthsToCompare, "4");
  assert.equal(readBack.automation.crm.monthsForOthers, "4");
  assert.equal(readBack.pulse.showCashMenu, "No");

  // Master-owned fields must prefer masterKeyInfoGrid over stale clientKeyInfoGrid (The Anteroom CoA / Get Better #REF!)
  const staleClientKi = Array.from({ length: 40 }, () => []);
  staleClientKi[1][48] = "325 - Stale";
  staleClientKi[31][8] = "#REF! ()";
  const freshMasterKi = Array.from({ length: 40 }, () => []);
  freshMasterKi[1][48] = "325 - Fresh";
  freshMasterKi[31][8] = "";
  const masterPrefTki = extractTypedKeyInfoFromGrids({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    normalizedKey: sbCtx.normalizedKey,
    masterKeyInfoGrid: freshMasterKi,
    clientKeyInfoGrid: staleClientKi,
  });
  assert.deepEqual(masterPrefTki.chart_of_accounts, ["325 - Fresh"]);
  assert.deepEqual(masterPrefTki.lead_source_mappings, []);
});

test("Cat8.10: Stage 9C-1 zero-blueprint pure_relational ConfCalcs/PipeCalcs/Monthly synthesis, Row 111 automator refresh, inv/dir/crm discrepancies & MgmtRep (0 Sheets calls)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(9510),
    clientName: "Pure Rel Phase9C1 Tenant",
    clientSheetId: "sb-client-phase9c1",
    masterSheetId: "sb-master-phase9c1",
    reconSheetId: "sb-recon-phase9c1",
    includeTabHeaders: false,
  });

  // Ensure Making up CoS (50% on Outgoings!A112) + Master/MgmtRep/Discrepancy tables are seeded with ZERO blueprints
  fixture.tables.tenant_key_info[0].making_up_cos_pct = 0.5;
  fixture.tables.pulse_outgoing_items.push({
    id: makeSyntheticUuid(9821),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    section: "cos",
    sort_order: 112,
    sheet_row_num: 112,
    name: "50%",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: { "0": 0.5 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  fixture.tables.pulse_client_tab_blueprints = [];
  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      master_key_info_grid: [],
      data_chg_alert_grid: [],
      crm_comp_controls: {},
    },
  ];
  fixture.tables.pulse_accounting_invoices = [];
  fixture.tables.pulse_accounting_direct_costs = [];
  fixture.tables.pulse_crm_opportunities = [];
  fixture.tables.pulse_discrepancies = [];
  fixture.tables.system_config = [
    {
      key: "template_snapshot::master::MgmtRep",
      value: {
        values_grid: Array.from({ length: 1800 }, (_, i) => (i === 0 ? ["Management Report"] : [])),
      },
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(fixture);
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during Stage 9C-1 zero-blueprint test"),
  });

  invalidateClientNativeCalcCache();
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  assert.equal(ctx.phase9CalcMode, "pure_relational");

  // 1. loadNativeClientTabRecordsBatch synthesizes ConfCalcs, PipeCalcs, Monthly, KeyInfo cleanly
  const batch = await loadNativeClientTabRecordsBatch(
    ctx,
    ["ConfCalcs", "PipeCalcs", "Monthly", "KeyInfo"],
    { valuesOnly: true }
  );
  const ccGrid = batch.ConfCalcs?.values_grid || [];
  const pcGrid = batch.PipeCalcs?.values_grid || [];
  const monGrid = batch.Monthly?.values_grid || [];
  const kiGrid = batch.KeyInfo?.values_grid || [];

  assert.ok(ccGrid.length > 2, "Expected synthesized ConfCalcs rows");
  assert.equal(ccGrid[2][144], 5000, "ConfCalcs EO (144) revenue synthesized verbatim");
  assert.equal(ccGrid[2][145], 4000, "ConfCalcs EP (145) income synthesized verbatim");
  assert.ok(pcGrid.length > 2, "Expected synthesized PipeCalcs rows");
  assert.equal(pcGrid[2][162], 2250, "PipeCalcs weighted revenue (162) synthesized verbatim (3000 * 0.75)");
  assert.ok(monGrid.length > 5, "Expected synthesized Monthly breakdown grid");
  assert.equal(kiGrid[8]?.[1], "Accrual", "KeyInfo synthesized from tenant_key_info");

  // 2. Automator workspace + refreshRelationalAutomatorCalcsInMemory + Outgoings Row 111 overlay
  const ws = await loadRelationalAutomatorWorkspace(ctx, [
    "Confirmed",
    "ConfCalcs",
    "Pipeline",
    "PipeCalcs",
    "Outgoings",
  ]);
  assert.ok(ws.Confirmed?.valuesGrid?.length > 2, "Workspace Confirmed populated");
  assert.ok(ws.Outgoings?.valuesGrid?.length > 110, "Workspace Outgoings populated");

  // Month index 19 = Nov 2026 (where Confirmed job P9-001 sits: revenue 5000, direct_costs 1000)
  const colNov26 = colIdxForMonth36(19);
  await refreshRelationalAutomatorCalcsInMemory(ctx, ws, {
    includeConf: true,
    includePipe: true,
    includeOutgoingsRow111: true,
  });
  const initialR111 = Number(ws.Outgoings.valuesGrid[110]?.[colNov26]) || 0;

  // Mutate Confirmed job revenue in-memory before DB save (5000 -> 60000) and verify Row 111 reacts
  ws.Confirmed.valuesGrid[2][32] = 60000;
  await refreshRelationalAutomatorCalcsInMemory(ctx, ws, {
    includeConf: true,
    includePipe: true,
    includeOutgoingsRow111: true,
  });
  assert.equal(ws.ConfCalcs.valuesGrid[2][144], 60000, "refreshClientCalcTabsInMemory updated ConfCalcs EO in memory");
  const updatedR111 = Number(ws.Outgoings.valuesGrid[110]?.[colNov26]) || 0;
  assert.notEqual(
    updatedR111,
    initialR111,
    `Expected in-memory Confirmed overlay to update Outgoings Row 111 (${initialR111} -> ${updatedR111})`
  );

  // 3. computeAndPersistRelationalDiscrepancies runs inv/dir/crm with zero blueprints & zero Sheets calls
  const discRes = await computeAndPersistRelationalDiscrepancies(ctx, {
    source: "db",
    domains: ["inv", "dir", "crm"],
  });
  assert.equal(Boolean(discRes?.skipped), false, "Discrepancies evaluator should execute cleanly");
  const discRows = supabase.__getRows("pulse_discrepancies");
  assert.ok(discRows.length > 0, "Expected pulse_discrepancies rows persisted without blueprints");

  // 4. computeNativeMgmtRepForClient runs purely relationally with sheets=null and populates Sections A-J
  const mgRes = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: fixture.clientName,
    clientId: fixture.clientId,
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    persistToSupabase: false,
    forceMode: "relational",
  });
  assert.ok(Array.isArray(mgRes?.mgmtGrid) && mgRes.mgmtGrid.length > 1450, "Expected MgmtRep grid Sections A-J");
  assert.equal(rawSheets.__calls.length, 0, "Stage 9C-1 suite must make strictly zero Google Sheets calls");
});

test("Cat8.11: Stage 9C-2/9C-3 zero-blueprint PLComp/TimeComp staleness, KeyInfo overlay, Proactive bundle, Expenses & Watchdog (0 blueprints, 0 Sheets calls)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(9520),
    clientName: "Pure Rel Phase9C2 Tenant",
    clientSheetId: "sb-client-phase9c2",
    masterSheetId: "sb-master-phase9c2",
    reconSheetId: "sb-recon-phase9c2",
    includeTabHeaders: false,
  });

  fixture.tables.pulse_client_tab_blueprints = [];
  fixture.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: {} };
  fixture.tables.client_setup_state = [{ client_id: fixture.clientId, client_name: fixture.clientName, setup_status: "complete" }];
  fixture.tables.tenant_key_info[0].updated_at = "2026-12-02T10:00:00.000Z";
  fixture.tables.tenant_key_info[0].hours_per_workday = 7.5;
  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      master_key_info_grid: [],
      data_chg_alert_grid: [],
      master_pl_adds_grid: [],
      crm_comp_controls: {},
      pl_comp_meta: { headerRows: [["PLComp"], ["", "Category"]], rowCount: 200 },
      time_comp_controls: { headerRows: [] },
      pl_headers: ["Account", "Category", "", "", "", "", "", "Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25"],
      updated_at: "2026-11-30T00:00:00.000Z",
    },
  ];
  fixture.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(9901),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      month_date: "Apr 25",
      section: "overheads",
      account_name: "600 - Office",
      basis: "accrual",
      net_amount: 500,
      vat_amount: 0,
      raw_row: ["600 - Office", "Overheads", "", "", "", "", "", 500, 0, 0, 0, 0, 0],
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      sort_order: 2,
      updated_at: "2026-12-02T09:00:00.000Z",
    },
  ];
  fixture.tables.time_entries_raw = [
    {
      id: makeSyntheticUuid(9902),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      month_date: "Apr 25",
      staff_name: "Alice Director",
      entry_kind: "staff_config",
      sheet_row_num: 12,
      billable_hours: 100,
      total_hours: 120,
      raw_row: ["Alice Director", 1, 0.8, "", "", "", "", "", "", "", "", "", 100, 120],
      updated_at: "2026-12-02T10:00:00.000Z",
    },
  ];
  fixture.tables.pulse_master_comparisons = [
    {
      id: makeSyntheticUuid(9903),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      comparison_type: "pl_comp",
      mode_label: "native",
      discrepancy_count: 0,
      secondary_discrepancy_count: 0,
      scanned_count: 1,
      rows_grid: [["PLComp stale"]],
      summary_meta: {},
      computed_at: "2026-11-30T00:00:00.000Z",
    },
    {
      id: makeSyntheticUuid(9904),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      comparison_type: "time_comp",
      mode_label: "native",
      discrepancy_count: 0,
      secondary_discrepancy_count: 0,
      scanned_count: 1,
      rows_grid: [["TimeComp stale"]],
      summary_meta: {},
      computed_at: "2026-11-30T00:00:00.000Z",
    },
  ];
  fixture.tables.pulse_automation_logs = [];
  fixture.tables.accounting_invoices = [];
  fixture.tables.accounting_direct_costs = [];
  fixture.tables.crm_deals = [];
  fixture.tables.pulse_discrepancies = [];
  fixture.tables.pulse_sheet_bridge_baselines = [];

  // Inject a formula error on Performance row 8 to confirm relational Watchdog Check #3 scans live SQL tables
  const perfRow8 = fixture.tables.pulse_financial_statements.find(
    (r) => r.statement_type === "performance" && r.row_index === 8
  );
  if (perfRow8) {
    perfRow8.raw_row = ["Manual revenue adj", "#REF!"];
  }

  const { rawSheets, supabase } = makeStrictHarness(fixture);
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during Stage 9C-2/9C-3 zero-blueprint test"),
  });

  // Spy on supabase.from("pulse_client_tab_blueprints") to prove STRICTLY ZERO blueprint queries execute
  let blueprintQueryCount = 0;
  const origFrom = supabase.from.bind(supabase);
  supabase.from = (tableName) => {
    if (tableName === "pulse_client_tab_blueprints") {
      blueprintQueryCount++;
      throw new Error("FORBIDDEN: pulse_client_tab_blueprints queried on pure_relational Stage 9C-2/9C-3 path");
    }
    return origFrom(tableName);
  };

  invalidateClientNativeMasterCompCache();
  invalidateClientNativeCalcCache();
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  assert.equal(ctx.phase9CalcMode, "pure_relational");

  // 1. PLComp & TimeComp detect relational updated_at staleness > computed_at and recompute cleanly with live KeyInfo
  const [plCompGrid, timeCompGrid, kiMasterGrid] = await Promise.all([
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp"),
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "TimeComp"),
    loadMasterContextTabFromConfig(ctx, "KeyInfo"),
  ]);
  assert.ok(Array.isArray(plCompGrid) && plCompGrid.length > 5, "PLComp recomputed past stale snapshot");
  assert.equal(plCompGrid[0]?.[5], "Apr 25", "PLComp picked up PLFromApp header cleanly");
  assert.ok(Array.isArray(timeCompGrid) && timeCompGrid.length >= 12, "TimeComp recomputed past stale snapshot");
  assert.ok(Number(timeCompGrid[3]?.[12]) > 45000, "TimeComp Row 4 populated month start serial from tenant_key_info");
  assert.equal(kiMasterGrid[1]?.[1] > 45000, true, "loadMasterContextTabFromConfig KeyInfo projected from tenant_key_info");

  // 2. preloadClientRelationalProactiveBundle runs cleanly with 0 blueprint header queries
  const proactive = await preloadClientRelationalProactiveBundle(ctx, {
    includeMasterMeta: true,
    includeJobs: true,
    includeInputs: true,
    includeFinancials: true,
    includeInvoices: true,
    includePl: true,
  });
  assert.equal(proactive.confirmedData?.[0]?.[0], "Client", "Canonical Confirmed header synthesized");
  assert.equal(proactive.confirmedData?.[2]?.[0], "Alpha Ltd", "Confirmed job row present");
  assert.ok(proactive.outgoingsData?.length >= 126, "Outgoings rows populated");
  assert.equal(proactive.outgoingsData?.[125]?.values?.[0]?.formattedValue, "600 - Office", "Outgoings row 126 category present");
  assert.equal(proactive.salaryCheckData?.employeesRows?.length, 50, "Salaries 50 employee slots populated");
  assert.equal(proactive.salaryCheckData?.employeesRows?.[0]?.[0], "Alice Director", "Salaries employee row 4 present");
  assert.equal(proactive.masterMeta?.crmTool, "HubSpot", "Master KeyInfo metadata hydrated from tenant_key_info");

  // 3. fetchOutgoingsReconciledColLetters uses tenant_key_info FY calendar with 0 blueprints
  const reconCols = await fetchOutgoingsReconciledColLetters(fixture.clientName, fixture.clientSheetId);
  assert.equal(reconCols.has("AC"), true, "Nov 2026 (col index 28 -> AC) marked reconciled via tenant_key_info calendar");

  // 4. collectAndPersistSystemIntegrityTelemetry scans relational statements for errors with 0 blueprints
  const integrity = await collectAndPersistSystemIntegrityTelemetry({ sb: supabase });
  assert.equal(integrity.clientsEvaluated, 1, "Watchdog evaluated 1 active pure_relational client");
  assert.equal(integrity.criticalErrorClients.length, 1, "Watchdog detected relational #REF! on Performance row 8");
  assert.equal(integrity.criticalErrorClients[0].samples[0], "Performance!R8C2");

  assert.equal(blueprintQueryCount, 0, "Zero pulse_client_tab_blueprints queries permitted across Stage 9C-2/9C-3");
  assert.equal(rawSheets.__calls.length, 0, "Zero Google Sheets calls permitted across Stage 9C-2/9C-3");
});

test("Cat8.12: Phase 9D zero-blueprint EoM, Setup, Bridge, Grid/Blueprint Retirement & unrounded payroll tax precision", async () => {
  // 1a. Unrounded Master payroll tax tables take precedence over stale rounded Client grids & sync cleanly on Master-only syncs
  const makeTaxKeyInfoGrid = ({ eeNicMaxMain, payePersonalAllowance, payeBasicLimit, payeBasicTaxMax }) => {
    const grid = Array.from({ length: 106 }, () => []);
    grid[1] = ["", "1-Apr-25"];
    grid[76] = ["", "26a", "26b", "26c", "27a", "27b", "27c", "29a", "29b", "29c"];
    grid[78] = ["", 1048, 0, 0, 1048, 0, 0];
    grid[79] = ["", 4189, 0.08, eeNicMaxMain, 4189, 0.08, eeNicMaxMain];
    grid[80] = ["", "", 0.02, "", "", 0.02, ""];
    grid[82] = ["", 417, 0, 0, 417, 0, 0];
    grid[83] = ["", "", 0.15, "", "", 0.15, ""];
    grid[86] = ["", 2728, 0.09, "", 2728, 0.09, ""];
    grid[89] = ["", 520, "", "", 520, "", ""];
    grid[90] = ["", 4189, "", "", 4189, "", ""];
    grid[91] = ["", "", 0.05, "", "", 0.05, ""];
    grid[92] = ["", "", 0.03, "", "", 0.03, ""];
    grid[95] = ["", payePersonalAllowance, 0, 0, payePersonalAllowance, 0, 0];
    grid[96] = ["", payeBasicLimit, 0.2, payeBasicTaxMax, payeBasicLimit, 0.2, payeBasicTaxMax];
    grid[97] = ["", 10428.333333333334, 0.4, 2495.666666666667, 10428.333333333334, 0.4, 2495.666666666667];
    grid[98] = ["", "", 0.45, "", "", 0.45, ""];
    grid[99] = ["", 8333.333333333334, "", "", 8333.333333333334, "", ""];
    grid[100] = ["", 10428.333333333334, "", payePersonalAllowance, 10428.333333333334, "", payePersonalAllowance];
    grid[101] = ["", 0.5, "", "", 0.5, "", ""];
    return grid;
  };
  const staleRoundedClientTaxGrid = makeTaxKeyInfoGrid({
    eeNicMaxMain: 251,
    payePersonalAllowance: 1048,
    payeBasicLimit: 4189,
    payeBasicTaxMax: 628,
  });
  const canonicalMasterTaxGrid = makeTaxKeyInfoGrid({
    eeNicMaxMain: 251.28,
    payePersonalAllowance: 1047.5,
    payeBasicLimit: 4189.166666666667,
    payeBasicTaxMax: 628.3333333333335,
  });

  const cidReg = makeSyntheticUuid(9601);
  const fromBoth = extractTypedKeyInfoFromGrids({
    clientId: cidReg,
    clientName: "Unrounded Tax Tenant",
    normalizedKey: "unrounded_tax_tenant",
    clientKeyInfoGrid: staleRoundedClientTaxGrid,
    masterKeyInfoGrid: canonicalMasterTaxGrid,
  });
  assert.equal(fromBoth.payroll_tax_tables?.["27"]?.eeNicMaxMain, 251.28);
  assert.equal(fromBoth.payroll_tax_tables?.["27"]?.payePersonalAllowance, 1047.5);
  assert.equal(fromBoth.payroll_tax_tables?.["27"]?.payeBasicLimit, 4189.166666666667);
  assert.equal(fromBoth.payroll_tax_tables?.["27"]?.payeBasicTaxMax, 628.3333333333335);

  const afterMasterSync = extractTypedKeyInfoFromGrids({
    clientId: cidReg,
    clientName: "Unrounded Tax Tenant",
    normalizedKey: "unrounded_tax_tenant",
    masterKeyInfoGrid: canonicalMasterTaxGrid,
    clientKeyInfoGrid: null,
    existingTenantKeyInfo: fromBoth,
  });
  assert.equal(afterMasterSync.payroll_tax_tables?.["27"]?.eeNicMaxMain, 251.28);
  assert.equal(afterMasterSync.payroll_tax_tables?.["27"]?.payePersonalAllowance, 1047.5);
  assert.equal(afterMasterSync.payroll_tax_tables?.["27"]?.payeBasicTaxMax, 628.3333333333335);

  // When a non-tax KeyInfo grid or DataChgAlert-only grid is synced without tables, existing tables remain intact
  const afterDcaOnly = extractTypedKeyInfoFromGrids({
    clientId: cidReg,
    clientName: "Unrounded Tax Tenant",
    normalizedKey: "unrounded_tax_tenant",
    clientKeyInfoGrid: null,
    masterKeyInfoGrid: [["1.0"], ["1-Apr-25"]],
    existingTenantKeyInfo: afterMasterSync,
  });
  assert.equal(afterDcaOnly.payroll_tax_tables?.["27"]?.eeNicMaxMain, 251.28);

  // 1b. projectTenantKeyInfoToClientKeyInfoGrid projects unrounded tables onto existing & empty grids without filling blank years
  const projectedOnStale = projectTenantKeyInfoToClientKeyInfoGrid(fromBoth, staleRoundedClientTaxGrid);
  assert.equal(projectedOnStale[79][3], 251.28);
  assert.equal(projectedOnStale[95][1], 1047.5);
  assert.equal(projectedOnStale[96][1], 4189.166666666667);
  assert.equal(projectedOnStale[96][3], 628.3333333333335);
  assert.equal(projectedOnStale[79][7], undefined, "Unpopulated future year 29a must stay blank");

  const projectedOnEmpty = projectTenantKeyInfoToClientKeyInfoGrid(fromBoth, []);
  const roundTripped = extractPayrollTaxTablesFromKeyInfoGrid(projectedOnEmpty);
  assert.equal(roundTripped?.["26"]?.eeNicMaxMain, 251.28);
  assert.equal(roundTripped?.["27"]?.payePersonalAllowance, 1047.5);
  assert.equal(roundTripped?.["27"]?.payeBasicTaxMax, 628.3333333333335);

  // 1c. mergeKeyInfoUnroundedTaxCells_ restores exact floats inside KeyInfo!A77:S105 without touching outside cells
  const matMerged = Array.from({ length: 125 }, () => []);
  matMerged[0] = ["HeaderFormatted", "£1,000"];
  matMerged[78] = ["Employee NICs upper earnings limit pm", "£4,189", "8%", "£251"];
  matMerged[94] = ["Personal allowance pm", "£1,048", "0%", "£0"];
  matMerged[95] = ["Basic rate pm", "£4,189", "20%", "£628"];
  matMerged[120] = ["Outside tax block", "£999"];
  const matUnformatted = Array.from({ length: 125 }, () => []);
  matUnformatted[0] = ["HeaderUnformatted", 1000.45];
  matUnformatted[78] = ["Employee NICs upper earnings limit pm", 4189, 0.08, 251.28];
  matUnformatted[94] = ["Personal allowance pm", 1047.5, 0, 0];
  matUnformatted[95] = ["Basic rate pm", 4189.166666666667, 0.2, 628.3333333333335];
  matUnformatted[120] = ["Outside tax block", 999.12];
  mergeKeyInfoUnroundedTaxCells_(matMerged, matUnformatted);
  assert.equal(matMerged[0][1], "£1,000", "Cells outside A77:S105 must remain untouched");
  assert.equal(matMerged[120][1], "£999", "Cells below row 105 must remain untouched");
  assert.equal(matMerged[78][3], 251.28);
  assert.equal(matMerged[94][1], 1047.5);
  assert.equal(matMerged[95][1], 4189.166666666667);
  assert.equal(matMerged[95][3], 628.3333333333335);

  // 2. Zero-blueprint / zero-Sheets Phase 9D runtime checks
  const fixture = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(9610),
    clientName: "Pure Rel Phase9D Tenant",
    clientSheetId: "sb-client-phase9d",
    masterSheetId: "sb-master-phase9d",
    reconSheetId: "sb-recon-phase9d",
    includeTabHeaders: false,
  });
  fixture.tables.clients[0].connector_pull_mode = "native";
  fixture.tables.clients[0].sync_orchestrator_mode = "native";
  fixture.tables.clients[0].automator_exec_mode = "native";
  fixture.tables.clients[0].metadata.sheet_bridge_mode = "live";
  fixture.tables.pulse_client_tab_blueprints = [];
  fixture.tables.client_setup_state = [
    { client_id: fixture.clientId, client_name: fixture.clientName, setup_status: "complete" },
  ];
  fixture.tables.tenant_key_info[0].fy_start_date = "1-Apr-25";
  fixture.tables.tenant_key_info[0].tracked_bank_accounts = ["Current Account", "Tax Saver"];
  fixture.tables.tenant_key_info[0].bank_account_details = [
    { name: "Current Account", id: "bank-1" },
    { name: "Tax Saver", id: "bank-2" },
  ];
  fixture.tables.tenant_key_info[0].payroll_tax_tables = fromBoth.payroll_tax_tables;
  fixture.tables.tenant_key_info[0].updated_at = "2026-12-02T10:00:00.000Z";
  fixture.tables.sync_schedules = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      inv_freq: "Daily",
      crm_freq: "Daily",
      exp_freq: "Weekly",
      updated_at: "2026-12-02T10:00:00.000Z",
    },
  ];
  fixture.tables.pulse_financial_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      client_key_info_grid: [],
      updated_at: "2026-12-02T10:00:00.000Z",
    },
  ];
  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      master_key_info_grid: [],
      data_chg_alert_grid: [],
      master_pl_adds_grid: [],
      crm_comp_controls: {},
      inv_app_list_meta: { headerRows: [["", "", "", "", "", "StripPre"]], extraCells: [] },
      pl_comp_meta: { headerRows: [["PLComp"], ["", "Category"]], rowCount: 200 },
      pl_headers: ["Account", "Category", "", "", "", "", "", "Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25"],
      sync_orchestrator_backfilled_at: "2026-12-02T09:00:00.000Z",
      updated_at: "2026-11-30T00:00:00.000Z",
    },
  ];
  fixture.tables.pulse_sheet_bridge_baselines = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      drive_version: "100",
      note_bounds_version: 2,
      tabs: {},
      updated_at: "2026-12-02T09:00:00.000Z",
    },
  ];
  fixture.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(9611),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      month_date: "Apr 25",
      section: "overheads",
      account_name: "600 - Office",
      basis: "accrual",
      net_amount: 500,
      vat_amount: 0,
      raw_row: ["600 - Office", "Overheads", "", "", "", "", "", 500, 0, 0, 0, 0, 0],
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      sort_order: 2,
      updated_at: "2026-12-02T09:00:00.000Z",
    },
  ];
  fixture.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: {} };
  fixture.tables.system_config = [{ key: "control_plane_source", value: { mode: "supabase" } }];
  fixture.tables.eom_cycles_and_tasks = [
    {
      id: makeSyntheticUuid(9612),
      work_month_key: "__global__",
      client_name: "__system__",
      record_type: "template",
      tasks_payload: {
        schemaVersion: 2,
        seededAt: "2026-12-01T00:00:00.000Z",
        templates: [],
        excludedClients: [],
        defaultTasks: [],
        bankAccountsByClient: {},
      },
      updated_at: "2026-12-01T00:00:00.000Z",
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(fixture);
  await setControlPlaneSource("supabase").catch(() => {});
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during Phase 9D zero-blueprint test"),
  });

  let blueprintQueryCount = 0;
  let forbidBlueprints = true;
  const origFrom = supabase.from.bind(supabase);
  supabase.from = (tableName) => {
    if (tableName === "pulse_client_tab_blueprints") {
      blueprintQueryCount++;
      if (forbidBlueprints) {
        throw new Error("FORBIDDEN: pulse_client_tab_blueprints queried on Phase 9D pure_relational runtime path");
      }
    }
    return origFrom(tableName);
  };

  const makeMockRes = () => {
    const out = { statusCode: 200, body: null };
    out.status = (code) => {
      out.statusCode = code;
      return out;
    };
    out.json = (payload) => {
      out.body = payload;
      return out;
    };
    return out;
  };

  try {
    invalidateClientNativeMasterCompCache();
    invalidateClientNativeCalcCache();
    const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
    assert.equal(ctx.phase9CalcMode, "pure_relational");

    // 2a. Sheet Bridge source staleness probe skips pulse_client_tab_blueprints
    const bridgeUpdatedMs = await getLatestBridgeSourceUpdatedAtMs_(supabase, ctx);
    assert.ok(Number.isFinite(bridgeUpdatedMs) && bridgeUpdatedMs > 0, "Bridge source updated_at resolved from relational tables");

    // 2b. Setup KeyInfo settings read cleanly without Google Sheets
    const kiSettings = await getMasterKeyInfoSettings(rawSheets, ctx.masterSheetId);
    assert.equal(kiSettings.startDate, "1-Apr-25");
    assert.equal(kiSettings.invoicesFrequency, "Daily");
    assert.equal(kiSettings.invoiceNumberFormatting, "StripPre");

    // 2c. computePushOutgoingsGridEdits_ honors explicit selectedCheckboxes override without reading PLComp!F87:K87
    const plCompMock = Array.from({ length: 95 }, () => new Array(25).fill(""));
    plCompMock[0][5] = "Apr 25";
    plCompMock[86][5] = false; // deliberately unchecked in grid
    plCompMock[89][4] = "600 - Office";
    plCompMock[89][5] = 500;
    const outMock = Array.from({ length: 140 }, () => new Array(20).fill(""));
    outMock[0][9] = "Apr 25";
    outMock[120] = ["Other expenses"];
    outMock[123] = ["600 - Office"];
    outMock[126] = ["Total other expenses"];
    const pushEval = computePushOutgoingsGridEdits_({
      plCompGrid: plCompMock,
      outgoingsValues: outMock,
      outgoingsFormulas: outMock,
      selectedCheckboxes: [true, false, false, false, false, false],
    });
    assert.equal(pushEval.success, true);
    assert.equal(pushEval.nextValues[123][9], 500, "Explicit selectedCheckboxes[0]=true pushed Apr 25 into Outgoings");

    // 2d. EoM bank accounts reads tenant_key_info with 0 Sheets calls & 0 blueprints
    const bankRes = makeMockRes();
    await handleEomLoadBankAccounts({ body: {}, isSystemAuthorized: true }, bankRes, rawSheets);
    assert.equal(bankRes.statusCode, 200);
    assert.equal(bankRes.body?.success, true);
    assert.equal(bankRes.body?.accountsLoaded, 2);

    // 2e. EoM get_plcomp_data reads relational PLComp + Outgoings with 0 Sheets calls & 0 blueprints
    const plRes = makeMockRes();
    await handleEomGetPlCompData({ body: { clientName: fixture.clientName }, isSystemAuthorized: true }, plRes, rawSheets);
    assert.equal(plRes.statusCode, 200);
    assert.equal(plRes.body?.success, true);
    assert.equal(plRes.body?.notIncludingUnreconciled?.months?.length, 6);
    assert.equal(plRes.body?.months?.length, 6);

    assert.equal(blueprintQueryCount, 0, "Zero pulse_client_tab_blueprints queries across Phase 9D runtime");
    assert.equal(rawSheets.__calls.length, 0, "Zero Google Sheets calls across Phase 9D runtime");

    // 2f. Grid & Blueprint Retirement readiness under empty pulse_client_tab_blueprints
    forbidBlueprints = false;
    const zeroGrid = await verifyZeroGridReadiness({ clientName: fixture.clientName });
    assert.equal(zeroGrid.results[0]?.ready, true, `Zero-grid blockers: ${zeroGrid.results[0]?.blockers?.join(", ")}`);
    assert.equal(zeroGrid.results[0]?.blueprintTabsCount, 0);
    assert.equal(zeroGrid.results[0]?.blueprintRetired, true);

    const bpReady = await verifyBlueprintRetirementReadiness({ clientName: fixture.clientName });
    assert.equal(bpReady.results[0]?.ready, true, `Blueprint blockers: ${bpReady.results[0]?.blockers?.join(", ")}`);
    assert.equal(bpReady.results[0]?.alreadyRetired, true);
    assert.equal(bpReady.results[0]?.burnInBridgeActive, true);

    const retireDry = await retireClientTabBlueprints(fixture.clientName);
    assert.equal(retireDry.dryRun, true);
    assert.equal(retireDry.wouldPurgeBlueprintRows, 0);
    assert.equal(retireDry.ready, true);
  } finally {
    await setControlPlaneSource("sheets").catch(() => {});
  }
});

test("Cat8.13: Unified relational freshness registry covers PLComp domain tables & detects pulse_job_expenses / pulse_budget_items staleness", async () => {
  const {
    RELATIONAL_DOMAIN_TABLES,
    BRIDGE_RELATIONAL_SYNC_TABLES,
    getFreshnessTablesForDomains,
    fetchLatestRelationalUpdatedAtMs,
  } = await import("../../services/relationalDomainTables.js");

  for (const tbl of [
    "pulse_budget_items",
    "pulse_employees",
    "pulse_outgoing_items",
    "pulse_financial_statements",
    "bank_recon_items",
  ]) {
    assert.ok(
      RELATIONAL_DOMAIN_TABLES.pl.includes(tbl),
      `RELATIONAL_DOMAIN_TABLES.pl must include ${tbl}`
    );
  }
  const allDomainTables = getFreshnessTablesForDomains();
  for (const tbl of [
    "pulse_job_invoices",
    "pulse_job_expenses",
    "pulse_budget_items",
    "pulse_employees",
    "pulse_outgoing_items",
    "pulse_retainer_periods",
  ]) {
    assert.ok(allDomainTables.includes(tbl), `getFreshnessTablesForDomains() must include ${tbl}`);
  }
  assert.ok(RELATIONAL_DOMAIN_TABLES.pl.includes("bank_recon_items"), "PL domain list includes bank_recon_items");
  assert.ok(BRIDGE_RELATIONAL_SYNC_TABLES.includes("pulse_retainer_periods"), "Bridge sync list includes pulse_retainer_periods");
  assert.ok(BRIDGE_RELATIONAL_SYNC_TABLES.includes("pulse_nb_to_find"), "Bridge sync list includes pulse_nb_to_find");

  const t0 = "2026-12-01T10:00:00.000Z";
  const t1 = "2026-12-02T12:00:00.000Z";
  const t2 = "2026-12-02T14:30:00.000Z";

  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  for (const tbl of Object.keys(fixture.tables)) {
    if (tbl === "clients") continue;
    for (const row of fixture.tables[tbl] || []) {
      row.updated_at = t0;
    }
  }
  fixture.tables.pulse_job_expenses = [
    {
      id: makeSyntheticUuid(8131),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: fixture.tables.pulse_jobs[0].id,
      tab_name: "Confirmed",
      slot_index: 0,
      row_offset: 0,
      description: "Fresh expense",
      amount: 300,
      vat_applicable: "Yes",
      received_date: "15-May-26",
      days_to_pay: 30,
      status: "Received",
      raw_cells: ["Fresh expense", 300, "Yes", "15-May-26", 30, "Received", ""],
      updated_at: t1,
    },
  ];
  const { supabase: sb1 } = makeStrictHarness(fixture);
  const dirMs1 = await fetchLatestRelationalUpdatedAtMs(sb1, fixture.clientId, RELATIONAL_DOMAIN_TABLES.dir);
  assert.equal(dirMs1, Date.parse(t1), "Dir freshness probe detects newer pulse_job_expenses.updated_at");

  fixture.tables.pulse_budget_items = [
    {
      id: makeSyntheticUuid(8132),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "revenue",
      category_name: "Retainers",
      sort_order: 0,
      sheet_row_num: 10,
      monthly_amounts: { "6": 25000 },
      updated_at: t2,
    },
  ];
  const { supabase: sb2 } = makeStrictHarness(fixture);
  const plMs2 = await fetchLatestRelationalUpdatedAtMs(sb2, fixture.clientId, RELATIONAL_DOMAIN_TABLES.pl);
  assert.equal(plMs2, Date.parse(t2), "PL freshness probe detects newer pulse_budget_items.updated_at");
});

test("Cat8.14: Blueprint-free custom formulas (Confirmed/Pipeline, Salaries, NBtoFind) & NBtoFind A8/A11 labels", async () => {
  const { syncRelationalJobCustomFormulasDirect_, hasActiveEqualsFormula_ } = await import(
    "../../services/relationalJobFormulaSyncService.js"
  );
  const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
  const { computeNbToFind } = await import("../../services/calcEngine/outgoingsCalc.js");
  const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
  const { preloadClientRelationalInputsBundle, reconstructRelationalTabFromBundle } = await import(
    "../../services/relationalInputsService.js"
  );

  // 1. fg: keys must not count as active formulas
  assert.equal(hasActiveEqualsFormula_({ "fg:0:1": "#ff0000" }, {}), false);
  assert.equal(hasActiveEqualsFormula_({ "0:33": "=BY2+CF2" }, {}), true);

  // 2. Blueprint-free syncRelationalJobCustomFormulasDirect_
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const job1 = {
    ...f.tables.pulse_jobs[0],
    id: makeSyntheticUuid(8141),
    sheet_row_num: 2,
    sort_order: 0,
    customer_name: "Acme",
    job_name: "Formula Job",
    revenue: 10000,
    direct_costs: 999,
    start_date: "15-May-26",
    end_date: "31-May-26",
    likelihood_pct: 1,
    custom_formulas: { "0:33": "=BY2+CF2", "fg:0:1": "#ff0000" },
    field_formulas: {},
    raw_scalars: {
      "0": "Acme",
      "1": "Formula Job",
      "32": 10000,
      "33": 999,
      "34": "Yes",
      "35": "Project",
      "37": "15-May-26",
      "38": "31-May-26",
      "39": 1,
    },
  };
  const job2 = {
    ...f.tables.pulse_jobs[0],
    id: makeSyntheticUuid(8142),
    sheet_row_num: 3,
    sort_order: 1,
    customer_name: "External Co",
    job_name: "Ext & Err Guard",
    revenue: 4200,
    direct_costs: 0,
    start_date: "1-May-26",
    end_date: "31-May-26",
    likelihood_pct: 0.75,
    custom_formulas: { "0:32": "=Yondr!I202", "0:39": "=1/0" },
    field_formulas: {},
    raw_scalars: {
      "0": "External Co",
      "1": "Ext & Err Guard",
      "32": 4200,
      "33": 0,
      "34": "Yes",
      "35": "Project",
      "37": "1-May-26",
      "38": "31-May-26",
      "39": 0.75,
    },
  };
  const inv1 = {
    id: makeSyntheticUuid(8143),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: job1.id,
    tab_name: "Confirmed",
    row_offset: 0,
    slot_index: 0,
    amount: 1,
    invoice_ref: "INV-814",
    send_date: "1-Jan-26",
    days_to_pay: 30,
    status: "Not sent",
    of_which_recharged: 0,
    cost_month: "",
    custom_formulas: { "0": "=AG2/2", "2": "=eomonth(AL2,0)" },
    field_formulas: {},
    raw_cells: [1, "INV-814", "1-Jan-26", 30, "Not sent", 0, ""],
  };
  const exp1 = {
    id: makeSyntheticUuid(8144),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: job1.id,
    tab_name: "Confirmed",
    row_offset: 0,
    slot_index: 0,
    description: "Exp 1",
    amount: 1200,
    vat_applicable: "Yes",
    received_date: "15-May-26",
    days_to_pay: 30,
    status: "Received",
    external_app_id: "",
    raw_cells: ["Exp 1", 1200, "Yes", "15-May-26", 30, "Received", ""],
  };
  const exp2 = {
    id: makeSyntheticUuid(8145),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: job1.id,
    tab_name: "Confirmed",
    row_offset: 0,
    slot_index: 1,
    description: "Exp 2",
    amount: 800,
    vat_applicable: "Yes",
    received_date: "15-May-26",
    days_to_pay: 30,
    status: "Received",
    external_app_id: "",
    raw_cells: ["Exp 2", 800, "Yes", "15-May-26", 30, "Received", ""],
  };
  f.tables.pulse_jobs = [job1, job2];
  f.tables.pulse_job_invoices = [inv1];
  f.tables.pulse_job_expenses = [exp1, exp2];
  f.tables.pulse_nb_to_find = [
    {
      id: makeSyntheticUuid(8146),
      client_id: f.clientId,
      client_name: f.clientName,
      reconciled_rollups: {},
      raw_cells: {},
      outgoings_rollups: {},
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during Cat8.14"),
  });
  let bpQueries = 0;
  const origFrom = supabase.from.bind(supabase);
  supabase.from = (tbl) => {
    if (tbl === "pulse_client_tab_blueprints") {
      bpQueries++;
      throw new Error("FORBIDDEN: pulse_client_tab_blueprints queried in Cat8.14");
    }
    return origFrom(tbl);
  };

  invalidateClientNativeCalcCache();
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const syncRes = await syncRelationalJobCustomFormulasDirect_(supabase, ctx, ["Confirmed"]);
  assert.equal(bpQueries, 0, "Zero blueprint queries in syncRelationalJobCustomFormulasDirect_");
  assert.equal(rawSheets.__calls.length, 0, "Zero Sheets calls in syncRelationalJobCustomFormulasDirect_");
  assert.equal(syncRes.updatedJobs, 1);
  assert.equal(syncRes.updatedInvoices, 1);

  const { data: updatedJob1 } = await supabase.from("pulse_jobs").select("*").eq("id", job1.id).single();
  const { data: updatedJob2 } = await supabase.from("pulse_jobs").select("*").eq("id", job2.id).single();
  const { data: updatedInv1 } = await supabase.from("pulse_job_invoices").select("*").eq("id", inv1.id).single();
  assert.equal(updatedJob1.direct_costs, 2000, "AH2 (=BY2+CF2) updated to 1200+800=2000");
  assert.equal(updatedJob1.raw_scalars["33"], 2000);
  assert.equal(updatedInv1.amount, 5000, "AP2 (=AG2/2) updated to 5000");
  assert.equal(updatedInv1.raw_cells[0], 5000);
  assert.equal(updatedInv1.send_date, "31-May-26", "AR2 (=eomonth(AL2,0)) updated to 31-May-26");
  assert.equal(updatedJob2.revenue, 4200, "External formula =Yondr!I202 preserves cached value 4200");
  assert.equal(updatedJob2.likelihood_pct, 0.75, "Fail-closed error guard preserves 0.75 when =1/0 hits #DIV/0!");

  // 3. Pure-relational Salaries self-row formula evaluation overrides stale monthly_overrides
  const fyCal = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date);
  const salEmp = {
    id: makeSyntheticUuid(8147),
    sheet_row_num: 5,
    employee_name: "Adam Formula",
    fte_salary: 62400,
    fte: 1,
    delivery_pct: 1,
    start_date: "1-Apr-24",
    end_date: "",
    student_loan_plan: "No",
    pension_pct: "No",
    monthly_overrides: { "165": 1750 }, // stale cached value; col 165 => m=22 salary
    custom_formulas: { "165": "=(C5/52/5/8)*56" },
  };
  const salRes = computeSalariesRollups({
    employees: [salEmp],
    tenantKeyInfo: f.tables.tenant_key_info[0],
    fyCalendar: fyCal,
  });
  assert.equal(
    salRes.employeeBreakdowns[0].months[22].effective.salary,
    1680,
    "Salaries formula =(C5/52/5/8)*56 dynamically recomputes (62400/52/5/8)*56 = 1680 over stale 1750"
  );

  // 4. Pure-relational NBtoFind cross-tab formula evaluation (=if(AB11-Dashboard!AB4-Dashboard!AB5<0,0,...))
  const nbFormulaRow = {
    use_targets: "Yes",
    use_budget_for_targets: "No",
    direct_cost_pct: 0,
    custom_formulas: {
      "2:27": "=if(AB11-Dashboard!AB4-Dashboard!AB5<0,0,AB11-Dashboard!AB4-Dashboard!AB5)",
    },
    raw_cells: { "10:27": 10000 }, // AB11 (row0=10, colIdx=27)
  };
  const calcsUnder = Array.from({ length: 36 }, (_, m) =>
    m === 18 ? { confirmed_revenue: 3000, pipeline_revenue: 1000 } : { confirmed_revenue: 0, pipeline_revenue: 0 }
  );
  const nbResPositive = computeNbToFind({
    nbToFindRow: nbFormulaRow,
    tenantKeyInfo: { ...f.tables.tenant_key_info[0], revenue_or_income_mode: "Revenue" },
    fyCalendar: fyCal,
    calcsRollups: calcsUnder,
    budgetResult: { rows: { R26: new Array(36).fill(0) } },
  });
  assert.equal(nbResPositive.R3[18], 6000, "NBtoFind formula computes AB11 - AB4 - AB5 = 6000");

  const calcsOver = Array.from({ length: 36 }, (_, m) =>
    m === 18 ? { confirmed_revenue: 9000, pipeline_revenue: 2000 } : { confirmed_revenue: 0, pipeline_revenue: 0 }
  );
  const nbResClamped = computeNbToFind({
    nbToFindRow: nbFormulaRow,
    tenantKeyInfo: { ...f.tables.tenant_key_info[0], revenue_or_income_mode: "Revenue" },
    fyCalendar: fyCal,
    calcsRollups: calcsOver,
    budgetResult: { rows: { R26: new Array(36).fill(0) } },
  });
  assert.equal(nbResClamped.R3[18], 0, "NBtoFind formula clamps negative remainder to 0");

  // 5. NBtoFind reconstructRelationalTabFromBundle defaults A8 & A11 labels
  const inputsBundle = await preloadClientRelationalInputsBundle(ctx, { includeNbToFind: true });
  const reconNb = reconstructRelationalTabFromBundle(inputsBundle, "NBtoFind");
  assert.equal(reconNb.valuesGrid[7]?.[0], "Use targets?", "NBtoFind A8 defaulted");
  assert.equal(reconNb.valuesGrid[10]?.[0], "Use budget for revenue targets?", "NBtoFind A11 defaulted");
});

test("Cat8.15: relinkAccountingForeignKeysForClient_ supports dryRun preview, repairs stale expense FKs, links unlinked invoice FKs, preserves placeholders, and is idempotent", async () => {
  const { relinkAccountingForeignKeysForClient_ } = await import("../../services/relationalMasterService.js");
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });

  const dc1Id = makeSyntheticUuid(8151);
  const dc2Id = makeSyntheticUuid(8152);
  const ai1Id = makeSyntheticUuid(8153);
  const expStaleId = makeSyntheticUuid(8154);
  const expDanglingId = makeSyntheticUuid(8155);
  const expPlaceholderId = makeSyntheticUuid(8156);
  const invUnlinkedId = makeSyntheticUuid(8157);
  const jobId = f.tables.pulse_jobs[0].id;

  f.tables.accounting_direct_costs = [
    {
      id: dc1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "7466",
      sheet_row_num: 8,
      net_amount: 2200,
      vat_amount: 0,
    },
    {
      id: dc2Id,
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "7459",
      sheet_row_num: 9,
      net_amount: 1012,
      vat_amount: 0,
    },
  ];
  f.tables.pulse_job_expenses = [
    {
      id: expStaleId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobId,
      accounting_direct_cost_id: dc1Id, // stale: points to 7466 instead of 7459
      external_app_id: "7459",
      is_placeholder: false,
      amount: 1012,
      description: "Lucidity 7459",
      raw_cells: ["Lucidity 7459", 1012, "No", "28-Oct-26", 30, "Paid", "7459"],
    },
    {
      id: expDanglingId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobId,
      accounting_direct_cost_id: dc1Id, // dangling/mismatched: external_app_id 9999 not in accounting_direct_costs
      external_app_id: "9999",
      is_placeholder: false,
      amount: 500,
      description: "Missing 9999",
      raw_cells: ["Missing 9999", 500, "No", "28-Oct-26", 30, "Received", "9999"],
    },
    {
      id: expPlaceholderId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobId,
      accounting_direct_cost_id: null,
      external_app_id: "7466",
      is_placeholder: true,
      amount: 0,
      description: "PLACE-EXP-1",
      raw_cells: ["PLACE-EXP-1", 0, "No", "", 30, "Planned", "7466"],
    },
  ];
  f.tables.accounting_invoices = [
    {
      id: ai1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      invoice_number: "6577-1",
      record_kind: "invoice",
      sheet_row_num: 2,
      sub_total: 2500,
      tax_total: 500,
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: invUnlinkedId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobId,
      accounting_invoice_id: null,
      invoice_ref: "6577-1",
      is_placeholder: false,
      amount: 2500,
      status: "Sent",
      raw_cells: [2500, "6577-1", "1-May-26", 30, "Sent", 0, ""],
    },
  ];

  const { supabase } = makeStrictHarness(f);

  // 1. dryRun: true previews exact counts without mutating DB
  const dryRes = await relinkAccountingForeignKeysForClient_(supabase, f.clientId, {
    domains: ["inv", "dir"],
    dryRun: true,
  });
  assert.equal(dryRes.repairedJobExpenses, 1);
  assert.equal(dryRes.clearedJobExpenses, 1);
  assert.equal(dryRes.linkedJobInvoices, 1);
  assert.equal(dryRes.plannedChanges.length, 3);

  const { data: afterDryExp } = await supabase
    .from("pulse_job_expenses")
    .select("id, accounting_direct_cost_id")
    .eq("client_id", f.clientId);
  assert.equal(afterDryExp.find((r) => r.id === expStaleId).accounting_direct_cost_id, dc1Id, "dryRun must not mutate DB");

  // 2. dryRun: false applies repairs cleanly
  const applyRes = await relinkAccountingForeignKeysForClient_(supabase, f.clientId, {
    domains: ["inv", "dir"],
    dryRun: false,
  });
  assert.equal(applyRes.repairedJobExpenses, 1);
  assert.equal(applyRes.clearedJobExpenses, 1);
  assert.equal(applyRes.linkedJobInvoices, 1);

  const { data: afterExp } = await supabase
    .from("pulse_job_expenses")
    .select("id, accounting_direct_cost_id")
    .eq("client_id", f.clientId);
  const { data: afterInv } = await supabase
    .from("pulse_job_invoices")
    .select("id, accounting_invoice_id")
    .eq("client_id", f.clientId);

  assert.equal(afterExp.find((r) => r.id === expStaleId).accounting_direct_cost_id, dc2Id, "Stale FK repaired from dc1 -> dc2");
  assert.equal(afterExp.find((r) => r.id === expDanglingId).accounting_direct_cost_id, null, "Dangling mismatched FK cleared to null");
  assert.equal(afterExp.find((r) => r.id === expPlaceholderId).accounting_direct_cost_id, null, "Placeholder FK remains null");
  assert.equal(afterInv.find((r) => r.id === invUnlinkedId).accounting_invoice_id, ai1Id, "Unlinked invoice linked to ai1");

  // 3. Second pass is 100% idempotent
  const pass2 = await relinkAccountingForeignKeysForClient_(supabase, f.clientId, {
    domains: ["inv", "dir"],
    dryRun: false,
  });
  assert.equal(pass2.plannedChanges.length, 0, "Second pass performs 0 updates");
});

test("Cat8.16: Global settings service computes unrounded tax formulas, propagates defaults cleanly, and feeds resetKpiToParent", async () => {
  invalidateGlobalSettingsCache();

  // 1. Exact formula recomputation & unrounded annual/12 precision
  const calcYear = recomputeDerivedPayrollTaxYear({
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicRateMain: 0.08,
    eeNicRateAboveUel: 0.02,
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    studentLoanThreshold: 2728,
    studentLoanRate: 0.09,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionEeRate: 0.05,
    pensionErRate: 0.03,
    payePersonalAllowance: "12570/12",
    payeBasicLimit: "50270/12",
    payeBasicRate: 0.2,
    payeHigherLimit: "125140/12",
    payeHigherRate: 0.4,
    payeAdditionalRate: 0.45,
    payeTaperStart: "100000/12",
    payeTaperEnd: "125140/12",
    payeTaperRate: 0.5,
  });
  assert.ok(Math.abs(calcYear.eeNicMaxMain - 251.28) < 1e-9);
  assert.ok(Math.abs(calcYear.payeBasicLimit - 50270 / 12) < 1e-12);
  assert.ok(Math.abs(calcYear.payeBasicTaxMax - (50270 / 12 - 12570 / 12) * 0.2) < 1e-12);
  assert.ok(Math.abs(calcYear.payeHigherTaxMax - (125140 / 12 - 50270 / 12) * 0.4) < 1e-12);
  assert.ok(Math.abs(calcYear.payeTaperMaxReduction - 1047.5) < 1e-12);

  // 2. Two-client fleet: one matching global KPI defaults, one with custom KPI override
  const fDefault = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(9601),
    clientName: "Global Default Tenant",
  });
  const fCustom = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(9602),
    clientName: "Global Custom KPI Tenant",
  });
  fDefault.tables.clients[0].phase9_calc_mode = "blueprint_ast";
  fCustom.tables.clients[0].phase9_calc_mode = "blueprint_ast";
  fDefault.tables.tenant_key_info[0].key_info_extra = {
    ...(fDefault.tables.tenant_key_info[0].key_info_extra || {}),
    clientLeadSources: ["Custom Partner A"],
  };
  fDefault.tables.tenant_key_info[0].lead_sources = [...DEFAULT_STANDARD_LEAD_SOURCES, "Custom Partner A"];
  fCustom.tables.tenant_key_info[0].kpi_colour_rules = {
    grossProfit: { greenAbove: 0.62, orangeAbove: 0.55 },
    overheads: { redAbove: 0.25, greenAbove: 0 },
    operatingProfit: { greenAbove: 0.22, orangeAbove: 0.12 },
    staffCostsRatio: { redAbove: 0.65, orangeAbove: 0.6, greenAbove: 0.5 },
  };
  fCustom.tables.tenant_key_info[0].key_info_extra = {
    ...(fCustom.tables.tenant_key_info[0].key_info_extra || {}),
    kpiParentFormula: false,
  };

  for (const tblName of Object.keys(fCustom.tables)) {
    if (Array.isArray(fDefault.tables[tblName])) {
      fDefault.tables[tblName].push(...fCustom.tables[tblName]);
    } else {
      fDefault.tables[tblName] = [...fCustom.tables[tblName]];
    }
  }

  const { rawSheets, supabase } = makeStrictHarness(fDefault);
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during Global settings propagation"),
  });

  const initialGlobal = await getGlobalSettings({ supabase });
  assert.equal(initialGlobal.fleetStats.totalActiveClients, 2);
  assert.equal(initialGlobal.fleetStats.kpiMatchingDefaultCount, 1);
  assert.equal(initialGlobal.fleetStats.kpiCustomOverrideCount, 1);

  const nextLeadSources = ["STN - Stretch (updated)", ...DEFAULT_STANDARD_LEAD_SOURCES.slice(1), "AIQ - Inbound Quiz"];
  const nextKpiDefaults = {
    grossProfit: { greenAbove: "51%", orangeAbove: "46%" },
    overheads: { redAbove: "30%", greenAbove: "0%" },
    operatingProfit: { greenAbove: "16%", orangeAbove: "6%" },
    staffCostsRatio: { redAbove: "69%", orangeAbove: "64%", greenAbove: "53%" },
  };

  const saveGlobalRes = await saveGlobalSettings({
    payrollTaxTables: {
      ...initialGlobal.settings.payrollTaxTables,
      "26": { ...calcYear, eeNicPrimaryThreshold: 1100 },
    },
    standardLeadSources: nextLeadSources,
    defaultKpiColourRules: nextKpiDefaults,
    propagateToClients: true,
    applyKpiToMatchingDefaults: true,
    overwriteCustomKpiOverrides: false,
    updatedBy: "admin@thrive.test",
    supabase,
  });
  assert.equal(saveGlobalRes.success, true);
  assert.equal(saveGlobalRes.propagation.updatedClients, 2);
  assert.equal(saveGlobalRes.propagation.kpiUpdatedClients, 1);
  assert.equal(saveGlobalRes.settings.payrollTaxTables["26"].eeNicMaxMain, (4189 - 1100) * 0.08);

  const { data: sysCfgRow } = await supabase
    .from("system_config")
    .select("key, value")
    .eq("key", "pulse_global_settings")
    .single();
  assert.equal(sysCfgRow.key, "pulse_global_settings");
  assert.equal(sysCfgRow.value.standardLeadSources[0], "STN - Stretch (updated)");

  const { data: updatedTkis } = await supabase
    .from("tenant_key_info")
    .select("client_id, payroll_tax_tables, standard_lead_sources, lead_sources, kpi_colour_rules, key_info_extra");

  const defTki = updatedTkis.find((r) => r.client_id === fDefault.clientId);
  const custTki = updatedTkis.find((r) => r.client_id === fCustom.clientId);
  assert.equal(defTki.payroll_tax_tables["26"].eeNicPrimaryThreshold, 1100);
  assert.equal(custTki.payroll_tax_tables["26"].eeNicPrimaryThreshold, 1100);
  assert.equal(defTki.standard_lead_sources[0], "STN - Stretch (updated)");
  assert.equal(defTki.lead_sources[defTki.lead_sources.length - 1], "Custom Partner A", "Client-specific lead sources preserved");
  assert.equal(defTki.kpi_colour_rules.grossProfit.greenAbove, 0.51);
  assert.equal(custTki.kpi_colour_rules.grossProfit.greenAbove, 0.62, "Custom KPI override preserved when overwriteCustomKpiOverrides=false");

  // 3. resetKpiToParent adopts updated Global KPI defaults
  await saveClientSettings({
    clientName: fCustom.clientName,
    masterSheetId: fCustom.masterSheetId,
    clientSheetId: fCustom.clientSheetId,
    resetKpiToParent: true,
    deferMasterRecompute: true,
    settings: { customisation: {} },
  });
  const resetReadBack = await getClientSettings({
    clientName: fCustom.clientName,
    masterSheetId: fCustom.masterSheetId,
    clientSheetId: fCustom.clientSheetId,
    bypassCache: true,
  });
  assert.equal(resetReadBack.customisation.kpiColouring.isParentFormula, true);
  assert.equal(resetReadBack.customisation.kpiColouring.grossProfit.greenAbove, "51.00%");
});
