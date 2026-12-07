import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  invalidateMasterEngineCache,
  getVirtualTabForInspector,
  updateVirtualTabCellsFromInspector,
} = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const {
  reconcileClientMasterIngestionFromGrids,
  invalidateClientRelationalMasterCache,
} = await import("../../services/relationalMasterService.js");

function buildTimeCompHeaderRows() {
  const rows = Array.from({ length: 11 }, () => []);
  rows[0][4] = "On/off";
  rows[1][4] = false;
  rows[5] = ["Employee", "FTE", "Util target", "Days", "Included"];
  rows[7] = ["", "FTE", "Util target %", "Days", "Included"];
  for (let m = 0; m < 36; m++) {
    const baseC = 12 + m * 13;
    rows[7][baseC + 0] = "Billable hrs logged";
    rows[7][baseC + 1] = "Total hrs logged";
    rows[7][baseC + 2] = "Total working hrs";
    rows[7][baseC + 3] = "Holiday hrs";
    rows[7][baseC + 4] = "Actual working hrs";
    rows[7][baseC + 5] = "Missing hrs";
    rows[7][baseC + 6] = "Missing %";
    rows[7][baseC + 7] = "Utilisation %";
    rows[7][baseC + 8] = "Target achieved %";
  }
  rows[9][0] = "Totals";
  return rows;
}

function makeTimeCompFixture() {
  const fixture = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(9701),
    clientName: "TimeComp Pure Rel Tenant",
    clientSheetId: "sb-client-timecomp-37",
    masterSheetId: "sb-master-timecomp-37",
    reconSheetId: "sb-recon-timecomp-37",
    includeTabHeaders: false,
  });

  fixture.tables.pulse_client_tab_blueprints = [];
  fixture.tables.tenant_key_info[0].hours_per_workday = 8;
  fixture.tables.tenant_key_info[0].updated_at = "2026-12-01T00:00:00.000Z";

  const sentinelInvControls = { sentinel: "inv_keep", rowCount: 5, headerRows: [["InvComp"]] };
  const sentinelDirControls = { sentinel: "dir_keep", rowCount: 5, headerRows: [["DirComp"]] };
  const sentinelCrmControls = { sentinel: "crm_keep", rowCount: 5, headerRows: [["CRMComp"]] };
  const sentinelPlMeta = { sentinel: "pl_keep", rowCount: 200, headerRows: [["PLComp"]] };
  const sentinelInvHeaders = ["InvoiceID", "ContactName", "InvoiceNumber"];

  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      inv_headers: sentinelInvHeaders,
      inv_comp_controls: sentinelInvControls,
      dir_comp_controls: sentinelDirControls,
      crm_comp_controls: sentinelCrmControls,
      pl_comp_meta: sentinelPlMeta,
      time_comp_controls: {
        rowCount: 62,
        headerRows: buildTimeCompHeaderRows(),
        extraRowsAfter62: [],
      },
      master_key_info_grid: [],
      data_chg_alert_grid: [],
      master_pl_adds_grid: [],
      updated_at: "2026-12-01T00:00:00.000Z",
    },
  ];

  fixture.tables.time_entries_raw = [
    {
      id: makeSyntheticUuid(9711),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      entry_kind: "staff_month",
      sheet_row_num: 2,
      sort_order: 2,
      month_date: "Apr 25",
      staff_name: "Alice Director",
      client_label: "",
      job_label: "Staff month",
      total_hours: 120,
      hours_logged: 100,
      is_included: true,
      raw_row: ["Apr 25", "Alice Director", 120, 100, 0, 0],
      source_record_key: "Apr 25|alice director||staff month",
      updated_at: "2026-12-01T00:00:00.000Z",
    },
    {
      id: makeSyntheticUuid(9712),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      entry_kind: "project_month",
      sheet_row_num: 2,
      sort_order: 2,
      month_date: "Apr 25",
      staff_name: "",
      client_label: "Acme Ltd",
      job_label: "Retainer",
      total_hours: 50,
      hours_logged: 50,
      is_included: true,
      raw_row: ["Apr 25", "Retainer", "Acme Ltd", "Active", 50, 60],
      source_record_key: "Apr 25||acme ltd|retainer",
      updated_at: "2026-12-01T00:00:00.000Z",
    },
    {
      id: makeSyntheticUuid(9713),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      entry_kind: "staff_config",
      sheet_row_num: 12,
      sort_order: 12,
      month_date: "",
      staff_name: "Alice Director",
      client_label: "",
      job_label: "Staff config",
      fte: 1,
      util_target_pct: 0.8,
      days_pattern: "MTWTF",
      is_included: true,
      raw_row: ["Alice Director", 1, 0.8, "MTWTF", true, "", "", "", "", "", "", "", 100, 120, "", 16],
      source_record_key: "|alice director||staff config",
      updated_at: "2026-12-01T00:00:00.000Z",
    },
    {
      id: makeSyntheticUuid(9714),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      entry_kind: "staff_config",
      sheet_row_num: 13,
      sort_order: 13,
      month_date: "",
      staff_name: "Bob Manager",
      client_label: "",
      job_label: "Staff config",
      fte: 1,
      util_target_pct: 0.75,
      days_pattern: "MTWTF",
      is_included: true,
      raw_row: ["Bob Manager", 1, 0.75, "MTWTF", true, "", "", "", "", "", "", "", 80, 100, "", 0],
      source_record_key: "|bob manager||staff config",
      updated_at: "2026-12-01T00:00:00.000Z",
    },
  ];

  fixture.tables.pulse_master_comparisons = [
    {
      id: makeSyntheticUuid(9721),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      comparison_type: "pl_comp",
      mode_label: "native",
      discrepancy_count: 0,
      secondary_discrepancy_count: 0,
      scanned_count: 0,
      rows_grid: [["PLComp"]],
      summary_meta: {},
      computed_at: "2026-12-01T00:00:00.000Z",
    },
    {
      id: makeSyntheticUuid(9722),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      comparison_type: "time_comp",
      mode_label: "native",
      discrepancy_count: 0,
      secondary_discrepancy_count: 0,
      scanned_count: 2,
      rows_grid: [["TimeComp stale"]],
      summary_meta: {},
      computed_at: "2026-11-30T00:00:00.000Z",
    },
    {
      id: makeSyntheticUuid(9723),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      comparison_type: "master_outgoings",
      mode_label: "native",
      discrepancy_count: 0,
      secondary_discrepancy_count: 0,
      scanned_count: 0,
      rows_grid: [["Outgoings"]],
      summary_meta: {},
      computed_at: "2026-12-01T00:00:00.000Z",
    },
  ];

  fixture.tables.accounting_invoices = [];
  fixture.tables.accounting_direct_costs = [];
  fixture.tables.accounting_pl_lines = [];
  fixture.tables.crm_deals_raw = [];
  fixture.tables.pulse_discrepancies = [];
  fixture.tables.pulse_sheet_bridge_baselines = [];

  return {
    fixture,
    sentinelInvControls,
    sentinelDirControls,
    sentinelCrmControls,
    sentinelPlMeta,
    sentinelInvHeaders,
  };
}

function makeStrictTimeCompHarness(fixture) {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateClientNativeCalcCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  harness.rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during pure_relational TimeComp inspector test"),
  });

  const origFrom = harness.supabase.from.bind(harness.supabase);
  harness.supabase.from = (tableName) => {
    if (tableName === "pulse_client_tab_blueprints") {
      throw new Error("FORBIDDEN: pulse_client_tab_blueprints queried on pure_relational TimeComp path");
    }
    return origFrom(tableName);
  };

  return harness;
}

test("Cat37.1: TimeComp staff row edit persists to time_entries_raw, recomputes immediately, and preserves non-staff_config rows & unrelated master configs", async () => {
  const {
    fixture,
    sentinelInvControls,
    sentinelDirControls,
    sentinelCrmControls,
    sentinelPlMeta,
    sentinelInvHeaders,
  } = makeTimeCompFixture();
  const { rawSheets, supabase } = makeStrictTimeCompHarness(fixture);

  const initialView = await getVirtualTabForInspector({
    clientName: fixture.clientName,
    sheetRole: "master",
    tabName: "TimeComp",
    maxRows: 220,
    maxCols: 471,
    includeFormulas: true,
    includeRawValues: true,
    includeNotes: true,
    trimTrailingEmptyRows: true,
  });

  assert.equal(initialView.rawValuesGrid[11][12], 100);
  const actualWorkingHrsRow12 = Number(initialView.rawValuesGrid[11][16]);
  assert.ok(actualWorkingHrsRow12 > 0, "Actual working hours computed for row 12");

  // Edit M12 (rowIndex0=11, colIndex0=12) from 100 -> 140 billable hours
  const mutRes = await updateVirtualTabCellsFromInspector({
    sheets: rawSheets,
    clientName: fixture.clientName,
    sheetRole: "master",
    tabName: "TimeComp",
    updates: [{ rowIndex0: 11, colIndex0: 12, value: "140" }],
  });
  assert.equal(mutRes.success, true);
  assert.equal(mutRes.cellCoord, "M12");

  // Immediate read-after-write with NO cache clear and NO wait
  const afterView = await getVirtualTabForInspector({
    clientName: fixture.clientName,
    sheetRole: "master",
    tabName: "TimeComp",
    maxRows: 220,
    maxCols: 471,
    includeFormulas: true,
    includeRawValues: true,
    includeNotes: true,
    trimTrailingEmptyRows: true,
  });

  assert.equal(afterView.rawValuesGrid[11][12], 140, "Immediate reload reflects new M12 billable hours");
  assert.equal(afterView.rawValuesGrid[9][12], 140 + 80, "Row 10 total billable hours recalculated immediately");
  assert.ok(
    Math.abs(Number(afterView.rawValuesGrid[11][19]) - 140 / actualWorkingHrsRow12) < 1e-9,
    "Row 12 Utilisation % (col T / col0=19) recalculated immediately"
  );

  // Verify DB tables directly
  const { data: timeRows } = await supabase
    .from("time_entries_raw")
    .select("entry_kind, sheet_row_num, staff_name, raw_row")
    .eq("client_id", fixture.clientId);

  const staffMonthRows = timeRows.filter((r) => r.entry_kind === "staff_month");
  const projMonthRows = timeRows.filter((r) => r.entry_kind === "project_month");
  const staffCfg12 = timeRows.find((r) => r.entry_kind === "staff_config" && r.sheet_row_num === 12);

  assert.equal(staffMonthRows.length, 1, "staff_month row preserved");
  assert.equal(projMonthRows.length, 1, "project_month row preserved");
  assert.equal(staffCfg12?.raw_row?.[12], 140, "time_entries_raw staff_config row 12 persisted 140");

  const { data: compRow } = await supabase
    .from("pulse_master_comparisons")
    .select("rows_grid")
    .eq("client_id", fixture.clientId)
    .eq("comparison_type", "time_comp")
    .maybeSingle();
  assert.equal(compRow?.rows_grid?.[11]?.[12], 140, "pulse_master_comparisons time_comp persisted 140");
  assert.equal(compRow?.rows_grid?.[9]?.[12], 220, "pulse_master_comparisons time_comp persisted new total 220");

  // Verify unrelated pulse_master_sync_configs columns remained 100% untouched
  const { data: cfgRow } = await supabase
    .from("pulse_master_sync_configs")
    .select("inv_headers, inv_comp_controls, dir_comp_controls, crm_comp_controls, pl_comp_meta")
    .eq("client_id", fixture.clientId)
    .maybeSingle();
  assert.deepEqual(cfgRow.inv_headers, sentinelInvHeaders);
  assert.deepEqual(cfgRow.inv_comp_controls, sentinelInvControls);
  assert.deepEqual(cfgRow.dir_comp_controls, sentinelDirControls);
  assert.deepEqual(cfgRow.crm_comp_controls, sentinelCrmControls);
  assert.deepEqual(cfgRow.pl_comp_meta, sentinelPlMeta);
});

test("Cat37.2: TimeComp batch-adding staff row 22 and toggling E2 On/off persist and reflect immediately", async () => {
  const { fixture } = makeTimeCompFixture();
  const { rawSheets, supabase } = makeStrictTimeCompHarness(fixture);

  // Batch add new staff member on Row 22 (rowIndex0=21) and toggle E2 (rowIndex0=1, colIndex0=4) -> true
  await updateVirtualTabCellsFromInspector({
    sheets: rawSheets,
    clientName: fixture.clientName,
    sheetRole: "master",
    tabName: "TimeComp",
    updates: [
      { rowIndex0: 1, colIndex0: 4, value: true },
      { rowIndex0: 21, colIndex0: 0, value: "Charlie Dev" },
      { rowIndex0: 21, colIndex0: 1, value: "1" },
      { rowIndex0: 21, colIndex0: 2, value: "80%" },
      { rowIndex0: 21, colIndex0: 3, value: "MTWTF" },
      { rowIndex0: 21, colIndex0: 4, value: true },
      { rowIndex0: 21, colIndex0: 12, value: "60" },
      { rowIndex0: 21, colIndex0: 13, value: "80" },
      { rowIndex0: 21, colIndex0: 15, value: "8" },
    ],
  });

  const afterView = await getVirtualTabForInspector({
    clientName: fixture.clientName,
    sheetRole: "master",
    tabName: "TimeComp",
    maxRows: 220,
    maxCols: 471,
    includeFormulas: true,
    includeRawValues: true,
    includeNotes: true,
    trimTrailingEmptyRows: true,
  });

  assert.equal(afterView.rawValuesGrid[1][4], true, "E2 On/off toggled to true immediately");
  assert.equal(afterView.rawValuesGrid[21][0], "Charlie Dev", "Row 22 staff name reflected immediately");
  assert.equal(afterView.rawValuesGrid[21][1], 1, "Row 22 FTE reflected immediately");
  assert.equal(afterView.rawValuesGrid[21][2], 0.8, "Row 22 util target '80%' normalized to 0.8");
  assert.equal(afterView.rawValuesGrid[21][12], 60, "Row 22 billable hrs reflected immediately");
  assert.equal(afterView.rawValuesGrid[21][13], 80, "Row 22 total hrs reflected immediately");
  assert.equal(afterView.rawValuesGrid[21][15], 8, "Row 22 holiday hrs reflected immediately");
  assert.equal(afterView.rawValuesGrid[9][12], 100 + 80 + 60, "Row 10 billable total includes new staff row 22");

  const expectedActualWorking22 = Number(afterView.rawValuesGrid[21][14]) - 8;
  assert.equal(afterView.rawValuesGrid[21][16], expectedActualWorking22, "Row 22 actual working hrs computed");
  assert.ok(
    Math.abs(Number(afterView.rawValuesGrid[21][19]) - 60 / expectedActualWorking22) < 1e-9,
    "Row 22 utilisation % computed"
  );

  const { data: cfg22 } = await supabase
    .from("time_entries_raw")
    .select("staff_name, fte, util_target_pct, days_pattern, is_included, raw_row")
    .eq("client_id", fixture.clientId)
    .eq("entry_kind", "staff_config")
    .eq("sheet_row_num", 22)
    .maybeSingle();
  assert.equal(cfg22?.staff_name, "Charlie Dev");
  assert.equal(cfg22?.util_target_pct, 0.8);
  assert.equal(cfg22?.is_included, true);
  assert.equal(cfg22?.raw_row?.[12], 60);
});

test("Cat37.3: reconcileClientMasterIngestionFromGrids with skipConfigUpsert: true skips pulse_master_sync_configs upsert", async () => {
  const { fixture } = makeTimeCompFixture();
  const { supabase } = makeStrictTimeCompHarness(fixture);

  let configUpserts = 0;
  const origFrom = supabase.from.bind(supabase);
  supabase.from = (tableName) => {
    const q = origFrom(tableName);
    if (tableName === "pulse_master_sync_configs") {
      const origUpsert = q.upsert.bind(q);
      q.upsert = (...args) => {
        configUpserts++;
        return origUpsert(...args);
      };
    }
    return q;
  };

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const tcGrid = buildTimeCompHeaderRows();
  tcGrid[11] = ["Alice Director", 1, 0.8, "MTWTF", true, "", "", "", "", "", "", "", 155, 160, "", 0];

  const summary = await reconcileClientMasterIngestionFromGrids(ctx, ["TimeComp"], {
    gridsOverride: { TimeComp: tcGrid },
    skipConfigUpsert: true,
  });

  assert.equal(configUpserts, 0, "pulse_master_sync_configs must NOT be upserted when skipConfigUpsert: true");
  assert.equal(summary.timeEntriesCount, 1, "Only staff_config partition synced");
  assert.equal(summary.linkedJobInvoices, 0);
  assert.equal(summary.linkedCrmDeals, 0);

  const { data: timeRows } = await supabase
    .from("time_entries_raw")
    .select("entry_kind, sheet_row_num, raw_row")
    .eq("client_id", fixture.clientId);
  assert.equal(timeRows.filter((r) => r.entry_kind === "staff_month").length, 1, "staff_month preserved");
  assert.equal(timeRows.filter((r) => r.entry_kind === "project_month").length, 1, "project_month preserved");
  const cfg12 = timeRows.find((r) => r.entry_kind === "staff_config" && r.sheet_row_num === 12);
  assert.equal(cfg12?.raw_row?.[12], 155, "staff_config row 12 updated to 155");
});
