import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache, invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { memoryCache } = await import("../../services/cacheService.js");

const {
  updateJobFieldDirect,
  updateJobFieldsDirect,
} = await import("../../services/relationalWorkspaceService.js");
const {
  updateVariableRetainerMonthDirect,
} = await import("../../services/relationalRetainersService.js");
const {
  computeThreeWayTabMerge,
} = await import("../../services/clientSheetBridgeService.js");
const { formatVariableRetainerTag } = await import("../../utils/helpers.js");

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test("Cat6 Formula Override Guard: protects custom-tab and local formulas unless user confirms, redacts for non-admins, and syncs through Sheet Bridge", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const seriesId = makeSyntheticUuid(96010);
  const octJobId = makeSyntheticUuid(96011);
  const localFormulaJobId = makeSyntheticUuid(96012);
  const octTag = formatVariableRetainerTag({
    seriesName: "Editorial work",
    baseRev: 4170,
    baseDC: 2250,
    endDate: "31-Dec-2050",
    noEndDate: true,
    sendDay: 28,
  });

  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      series_type: "variable",
      customer_name: "Yondr | Editorial",
      series_name: "Editorial work",
      base_revenue: 4170,
      base_direct_costs: 2250,
      start_date: "1-Sep-26",
      end_date: "31-Dec-2050",
      no_end_date: true,
      send_day: 28,
      vat_applicable: "Yes",
    },
  ];

  // Row 52-style variable retainer month with custom-tab formulas on AG (=Yondr!F202) and AH (=Yondr!I202)
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: octJobId,
    tab_type: "confirmed",
    retainer_series_id: seriesId,
    retainer_period_ym: "2026-10",
    sort_order: 52,
    sheet_row_num: 52,
    sheet_child_row_count: 0,
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work - Oct 2026",
    uneven_split: octTag,
    revenue: 2539,
    direct_costs: 1085,
    vat_applicable: "Yes",
    job_type: "Retainer",
    start_date: "1-Oct-26",
    end_date: "31-Oct-26",
    no_end_date: false,
    is_job_costing: false,
    raw_scalars: {
      0: "Yondr | Editorial",
      1: "Editorial work - Oct 2026",
      30: octTag,
      32: 2539,
      33: 1085,
      34: "Yes",
      35: "Retainer",
      37: 46296,
      38: 46326,
    },
    custom_formulas: {
      "0:32": "=Yondr!F202",
      "0:33": "=Yondr!I202",
    },
    field_formulas: {
      revenue: "=Yondr!F202",
      direct_costs: "=Yondr!I202",
    },
    extra_fields: {},
    cell_notes: {},
    field_notes: {},
  });

  // Real £935 bill + £150 gap placeholder on Oct 2026 job
  f.tables.pulse_job_expenses.push(
    {
      id: makeSyntheticUuid(96021),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: octJobId,
      slot_order: 0,
      row_offset: 0,
      slot_index: 0,
      description: "Time For Copywriters (Bill)",
      amount: 935,
      vat_applicable: "No",
      received_date: "28-Oct-26",
      days_to_pay: 33,
      status: "Paid",
      external_app_id: "7455",
      is_placeholder: false,
      raw_cells: ["Time For Copywriters (Bill)", 935, "No", 46323, 33, "Paid", "7455"],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(96022),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: octJobId,
      slot_order: 1,
      row_offset: 0,
      slot_index: 1,
      description: "Placeholder Entry - Project Direct Cost",
      amount: 150,
      vat_applicable: "No",
      received_date: "5-Dec-26",
      days_to_pay: 30,
      status: "",
      external_app_id: "PLACE-EXP-Dec-26-9211",
      is_placeholder: true,
      raw_cells: ["Placeholder Entry - Project Direct Cost", 150, "No", 46361, 30, "", "PLACE-EXP-Dec-26-9211"],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    }
  );

  // Job with local arithmetic formula (=4100.37-600) on Direct costs
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: localFormulaJobId,
    tab_type: "confirmed",
    sort_order: 48,
    sheet_row_num: 48,
    sheet_child_row_count: 0,
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work - Jul 2026",
    revenue: 490,
    direct_costs: 3500.37,
    vat_applicable: "Yes",
    job_type: "Project",
    start_date: "1-Jul-26",
    end_date: "31-Jul-26",
    no_end_date: false,
    is_job_costing: false,
    raw_scalars: {
      0: "Yondr | Editorial",
      1: "Editorial work - Jul 2026",
      32: 490,
      33: 3500.37,
      34: "Yes",
      35: "Project",
      37: 46204,
      38: 46234,
    },
    custom_formulas: {
      "0:33": "=4100.37-600",
    },
    field_formulas: {
      direct_costs: "=4100.37-600",
    },
    extra_fields: {},
    cell_notes: {},
    field_notes: {},
  });

  const h = makeStrictHarness(f);

  // 1a. Unconfirmed updateJobFieldsDirect as Admin -> 409 with formula & cellRef, DB untouched
  const warnAdminRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 52,
    jobUuid: octJobId,
    normalizedUpdates: [{ _coord: { colLetters: "AH", rowNum: 52 }, value: "£935.00" }],
    isSysAdmin: true,
    confirmFormulaOverride: false,
  });
  assert.equal(warnAdminRes.handled, true);
  assert.equal(warnAdminRes.success, false);
  assert.equal(warnAdminRes.statusCode, 409);
  assert.equal(warnAdminRes.requiresFormulaOverride, true);
  assert.equal(warnAdminRes.formulaConflicts.length, 1);
  assert.equal(warnAdminRes.formulaConflicts[0].fieldName, "Total direct costs");
  assert.equal(warnAdminRes.formulaConflicts[0].formula, "=Yondr!I202");
  assert.equal(warnAdminRes.formulaConflicts[0].cellRef, "AH52");
  assert.equal(warnAdminRes.formulaConflicts[0].isExternalOrCustomTab, true);

  let octJobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === octJobId);
  assert.equal(octJobRow.direct_costs, 1085, "Unconfirmed edit leaves direct_costs unchanged");
  assert.equal(octJobRow.custom_formulas?.["0:33"], "=Yondr!I202", "Unconfirmed edit preserves formula");

  // 1b. Unconfirmed updateJobFieldsDirect as non-Admin -> 409 with zero spreadsheet terminology
  const warnNonAdminRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 52,
    jobUuid: octJobId,
    normalizedUpdates: [{ _coord: { colLetters: "AH", rowNum: 52 }, value: "£935.00" }],
    isSysAdmin: false,
    confirmFormulaOverride: false,
  });
  assert.equal(warnNonAdminRes.statusCode, 409);
  assert.equal(warnNonAdminRes.requiresFormulaOverride, true);
  assert.equal(warnNonAdminRes.formulaConflicts[0].formula, undefined, "Non-admin must not receive formula string");
  assert.equal(warnNonAdminRes.formulaConflicts[0].cellRef, undefined, "Non-admin must not receive cellRef");
  assert.equal(
    /\b(sheet|spreadsheet|tab|cell|formula)\b/i.test(warnNonAdminRes.error),
    false,
    `Non-admin message must omit spreadsheet terms (got: ${warnNonAdminRes.error})`
  );

  // 2. Editing an unrelated field (Col B Job name) on Row 52 succeeds immediately without prompting & keeps formulas intact
  const unrelatedRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 52,
    jobUuid: octJobId,
    normalizedUpdates: [{ _coord: { colLetters: "B", rowNum: 52 }, value: "Editorial work - Oct 2026 (v2)" }],
    isSysAdmin: true,
    confirmFormulaOverride: false,
  });
  assert.equal(unrelatedRes.success, true);
  octJobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === octJobId);
  assert.equal(octJobRow.job_name, "Editorial work - Oct 2026 (v2)");
  assert.equal(octJobRow.custom_formulas?.["0:33"], "=Yondr!I202");
  assert.equal(octJobRow.custom_formulas?.["0:32"], "=Yondr!F202");

  // 3. Variable Retainer Month edit: editing only directCosts (sending unchanged revenue=2539)
  // flags ONLY Direct costs (not Revenue), and once confirmed updates direct_costs=935 while keeping AG formula
  const vrWarnRes = await updateVariableRetainerMonthDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: octJobId,
    rowNum: 52,
    revenue: 2539,
    directCosts: 935,
    isSysAdmin: true,
    confirmFormulaOverride: false,
  });
  assert.equal(vrWarnRes.statusCode, 409);
  assert.equal(vrWarnRes.requiresFormulaOverride, true);
  assert.equal(vrWarnRes.formulaConflicts.length, 1, "Unchanged Revenue formula must NOT trigger a conflict");
  assert.equal(vrWarnRes.formulaConflicts[0].fieldName, "Direct costs");
  assert.equal(vrWarnRes.formulaConflicts[0].formula, "=Yondr!I202");

  const vrConfirmedRes = await updateVariableRetainerMonthDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: octJobId,
    rowNum: 52,
    revenue: 2539,
    directCosts: 935,
    isSysAdmin: true,
    confirmFormulaOverride: true,
  });
  assert.equal(vrConfirmedRes.success, true);
  assert.equal(vrConfirmedRes.directCosts, 935);
  octJobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === octJobId);
  assert.equal(octJobRow.direct_costs, 935);
  assert.equal(octJobRow.custom_formulas?.["0:33"], undefined, "AH formula cleared after override");
  assert.equal(octJobRow.field_formulas?.direct_costs, undefined, "field_formulas.direct_costs cleared after override");
  assert.equal(octJobRow.custom_formulas?.["0:32"], "=Yondr!F202", "Unchanged AG formula preserved");
  assert.equal(octJobRow.extra_fields?._formulaOverrides?.["0:33"]?.formula, "=Yondr!I202");

  // 1c. Restore formula on octJobRow and verify updateJobFieldsDirect with confirmFormulaOverride=true
  // ALSO removes the £150 gap placeholder
  octJobRow.direct_costs = 1085;
  octJobRow.raw_scalars["33"] = 1085;
  octJobRow.custom_formulas["0:33"] = "=Yondr!I202";
  octJobRow.field_formulas.direct_costs = "=Yondr!I202";
  delete octJobRow.extra_fields._formulaOverrides;

  const fieldsConfirmRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 52,
    jobUuid: octJobId,
    normalizedUpdates: [{ _coord: { colLetters: "AH", rowNum: 52 }, value: "£935.00" }],
    isSysAdmin: true,
    confirmFormulaOverride: true,
  });
  assert.equal(fieldsConfirmRes.success, true);
  octJobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === octJobId);
  assert.equal(octJobRow.direct_costs, 935);
  assert.equal(octJobRow.custom_formulas?.["0:33"], undefined);
  assert.equal(octJobRow.extra_fields?._formulaOverrides?.["0:33"]?.formula, "=Yondr!I202");
  const remainingOctExps = h.supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === octJobId);
  assert.equal(remainingOctExps.length, 1, "£150 gap placeholder removed once direct_costs=935 matches £935 bill");
  assert.equal(remainingOctExps[0].amount, 935);

  // 4. updateJobFieldDirect on local arithmetic formula (=4100.37-600)
  const localWarn = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "AH",
    targetRow: 48,
    jobUuid: localFormulaJobId,
    safeValue: "3200",
    isSysAdmin: true,
    confirmFormulaOverride: false,
  });
  assert.equal(localWarn.statusCode, 409);
  assert.equal(localWarn.requiresFormulaOverride, true);
  assert.equal(localWarn.formulaConflicts[0].formula, "=4100.37-600");
  assert.equal(localWarn.formulaConflicts[0].isExternalOrCustomTab, false);

  const localConfirm = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "AH",
    targetRow: 48,
    jobUuid: localFormulaJobId,
    safeValue: "3200",
    isSysAdmin: true,
    confirmFormulaOverride: true,
  });
  assert.equal(localConfirm.success, true);
  const localRowAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.id === localFormulaJobId);
  assert.equal(localRowAfter.direct_costs, 3200);
  assert.equal(localRowAfter.custom_formulas?.["0:33"], undefined);
  assert.equal(localRowAfter.extra_fields?._formulaOverrides?.["0:33"]?.formula, "=4100.37-600");

  // 5. computeThreeWayTabMerge behavior on Confirmed!AH52 (=Yondr!I202)
  const makeGrid = (valAt33) => {
    const r = new Array(40).fill("");
    r[0] = "Yondr | Editorial";
    r[1] = "Editorial work - Oct 2026";
    r[32] = 2539;
    r[33] = valAt33;
    return [new Array(40).fill(""), r];
  };
  const makeFormGrid = (formAt33) => {
    const r = new Array(40).fill("");
    r[32] = "=Yondr!F202";
    r[33] = formAt33;
    return [new Array(40).fill(""), r];
  };

  // 5a. Without formulaOverrideCells: outbound blocked, allowInbound pulls 1085 and logs from: 935 -> to: 1085
  const mergeProtected = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: makeGrid(1085),
    sheetValues: makeGrid(1085),
    sheetFormulas: makeFormGrid("=Yondr!I202"),
    supaValues: makeGrid(935),
    supaFormulas: makeFormGrid(935),
    allowInbound: true,
  });
  assert.equal(mergeProtected.outboundCellChanges.length, 0);
  assert.equal(mergeProtected.inboundCellChanges.length, 1);
  assert.equal(mergeProtected.inboundCellChanges[0].from, 935);
  assert.equal(mergeProtected.inboundCellChanges[0].to, 1085);

  // 5b. With matching formulaOverrideCells: even when allowInbound=true and sheetVal drifted (1090),
  // outbound pushes 935, inbound stays empty, and consumedFormulaOverrides marks reason="pushed"
  const overrideMap = new Map([
    ["1:33", { jobId: octJobId, key: "0:33", formula: "=Yondr!I202" }],
  ]);
  const mergeOverridden = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: makeGrid(1085),
    sheetValues: makeGrid(1090),
    sheetFormulas: makeFormGrid("=Yondr!I202"),
    supaValues: makeGrid(935),
    supaFormulas: makeFormGrid(935),
    allowInbound: true,
    formulaOverrideCells: overrideMap,
  });
  assert.equal(mergeOverridden.inboundCellChanges.length, 0);
  assert.equal(mergeOverridden.outboundCellChanges.length, 1);
  assert.equal(mergeOverridden.outboundCellChanges[0].col0, 33);
  assert.equal(mergeOverridden.outboundCellChanges[0].to, 935);
  assert.equal(mergeOverridden.consumedFormulaOverrides.length, 1);
  assert.equal(mergeOverridden.consumedFormulaOverrides[0].reason, "pushed");

  // 5c. Non-matching formula (human changed Sheet to =Yondr!I203): do not overwrite; pull inbound & mark stale
  const mergeStale = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: makeGrid(1085),
    sheetValues: makeGrid(1100),
    sheetFormulas: makeFormGrid("=Yondr!I203"),
    supaValues: makeGrid(935),
    supaFormulas: makeFormGrid(935),
    allowInbound: true,
    formulaOverrideCells: overrideMap,
  });
  assert.equal(mergeStale.outboundCellChanges.length, 0);
  assert.equal(mergeStale.inboundCellChanges.length, 1);
  assert.equal(mergeStale.inboundCellChanges[0].to, 1100);
  assert.equal(mergeStale.consumedFormulaOverrides.length, 1);
  assert.equal(mergeStale.consumedFormulaOverrides[0].reason, "stale");
});
