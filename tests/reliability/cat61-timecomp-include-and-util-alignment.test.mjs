import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  invalidateMasterEngineCache,
  getVirtualTabForInspector,
  updateVirtualTabCellsFromInspector,
} = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  invalidateClientNativeMasterCompCache,
  loadPersistedOrEvaluateMasterComparisonTab,
} = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { evaluateRelationalTimeCompDirect } = await import("../../services/relationalMasterPlTimeService.js");
const {
  computeNativeMgmtRepForClient,
  buildNativeStyledTables,
  invalidateMgmtRepCache,
  loadMgmtRepTemplateStyles,
  invalidateTemplateStylesCache,
} = await import("../../services/mgmtRepEngine.js");
const { TIME_COMP_SPEC, getTimeCompCellPresentation } = await import("../../utils/timeCompSheetSpec.js");

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  invalidateMgmtRepCache();
  invalidateTemplateStylesCache();
}

function buildTimeCompHeaders({ withInclHeader = true } = {}) {
  const rows = Array.from({ length: 11 }, () => []);
  rows[0][4] = "On/off";
  rows[1][4] = false;
  rows[5] = ["Utilisation"];
  rows[7] = ["", "FTE", "Util target %", "Days pattern ", withInclHeader ? "Incl?" : ""];
  for (let m = 0; m < 36; m++) {
    const baseC = 12 + m * 13;
    rows[7][baseC + 0] = "Billable hrs logged";
    rows[7][baseC + 1] = "Total hrs logged";
    rows[7][baseC + 2] = "Total working hours";
    rows[7][baseC + 3] = "Holiday etc hours";
    rows[7][baseC + 4] = "Actual working hours";
    rows[7][baseC + 5] = "Missing hrs";
    rows[7][baseC + 6] = "Missing %";
    rows[7][baseC + 7] = "Util %";
    rows[7][baseC + 8] = "Util target ach %";
  }
  rows[9][0] = "Total";
  return rows;
}

function buildIncludeFixture({ withInclHeader = true, legacyBlankColE = false } = {}) {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(61001),
    clientName: "TimeComp Include Co",
    clientSheetId: "sb-client-tc-incl-61",
    masterSheetId: "sb-master-tc-incl-61",
    reconSheetId: "sb-recon-tc-incl-61",
    includeTabHeaders: false,
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.tenant_key_info[0].fy_start_date = "2026-04-01";
  f.tables.tenant_key_info[0].hours_per_workday = 8;
  f.tables.tenant_key_info[0].updated_at = "2026-12-01T00:00:00.000Z";

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      time_comp_controls: {
        rowCount: 62,
        headerRows: buildTimeCompHeaders({ withInclHeader }),
        extraRowsAfter62: [],
      },
      updated_at: "2026-12-01T00:00:00.000Z",
    },
  ];

  f.tables.time_entries_raw = [
    {
      id: makeSyntheticUuid(61011),
      client_id: f.clientId,
      client_name: f.clientName,
      entry_kind: "staff_config",
      sheet_row_num: 12,
      sort_order: 12,
      month_date: "",
      staff_name: "Alice Included",
      client_label: "",
      job_label: "Staff config",
      fte: 1,
      util_target_pct: 0.75,
      days_pattern: "MTWTF",
      is_included: true,
      raw_row: legacyBlankColE
        ? ["Alice Included", 1, 0.75, "MTWTF", "", "", "", "", "", "", "", "", 100, 140, "", 0]
        : ["Alice Included", 1, 0.75, "MTWTF", true, "", "", "", "", "", "", "", 100, 140, "", 0],
      source_record_key: "|alice included||staff config",
      updated_at: "2026-12-01T00:00:00.000Z",
    },
    {
      id: makeSyntheticUuid(61012),
      client_id: f.clientId,
      client_name: f.clientName,
      entry_kind: "staff_config",
      sheet_row_num: 13,
      sort_order: 13,
      month_date: "",
      staff_name: "Emily Excluded",
      client_label: "",
      job_label: "Staff config",
      fte: 1,
      util_target_pct: 0.5,
      days_pattern: "MTWTF",
      is_included: legacyBlankColE ? true : false,
      raw_row: legacyBlankColE
        ? ["Emily Excluded", 1, 0.5, "MTWTF", "", "", "", "", "", "", "", "", 60, 80, "", 0]
        : ["Emily Excluded", 1, 0.5, "MTWTF", false, "", "", "", "", "", "", "", 60, 80, "", 0],
      source_record_key: "|emily excluded||staff config",
      updated_at: "2026-12-01T00:00:00.000Z",
    },
  ];

  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, () => []) } },
  ];

  return f;
}

test("Cat61.1: TimeComp Column E (Incl?) filters Row 10 totals & C10, and toggling E13 persists & recomputes immediately", async () => {
  clearAllCaches();
  const f = buildIncludeFixture();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: {
      failOnCall: new Error("FATAL: Google Sheets called during TimeComp Include test"),
    },
  });

  const tcRes = await evaluateRelationalTimeCompDirect(f.clientName);
  const workingHrs = Number(tcRes.grid[11][14]); // N$5 * 8 (22 weekdays in Apr 26 = 176)
  assert.ok(workingHrs > 0, "Working hours computed");

  // Only Alice (row 12, E12=true) is included; Emily (row 13, E13=false) is excluded from Row 10 sums and C10
  assert.equal(tcRes.c10Val, 0.75, "C10 averages only included staff target (0.75)");
  assert.equal(tcRes.grid[9][12], 100, "M10 billable total includes only Alice (100), not Emily (60)");
  assert.equal(tcRes.grid[9][13], 140, "N10 logged total includes only Alice (140), not Emily (80)");
  assert.equal(tcRes.grid[9][14], workingHrs, "O10 total working hours includes only 1 included staff member");
  assert.equal(tcRes.grid[9][16], workingHrs, "Q10 actual working hours includes only 1 included staff member");
  assert.equal(tcRes.grid[9][17], workingHrs - 140, "R10 missing hours includes only Alice");

  // Row 13 individual values still calculate on TimeComp (matching Google Sheet formula parity)
  assert.equal(tcRes.grid[12][12], 60);
  assert.equal(tcRes.grid[12][14], workingHrs);

  // MgmtRep Section K excludes Emily (E13=false) and shows only Alice + spacer + Total
  const mgmtBefore = await computeNativeMgmtRepForClient({
    sheets: rawSheets,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-04",
    persistToSupabase: true,
    forceMode: "relational",
  });
  assert.equal(mgmtBefore.mgmtGrid[1223][0], "Alice Included");
  assert.equal(mgmtBefore.mgmtGrid[1224][0], "");
  assert.equal(mgmtBefore.mgmtGrid[1225][0], "Total");
  assert.equal(mgmtBefore.mgmtGrid[1225][1], "100");

  // Toggle E13 (rowIndex0=12, colIndex0=4) to TRUE via TimeComp inspector
  const mutRes = await updateVirtualTabCellsFromInspector({
    sheets: rawSheets,
    clientName: f.clientName,
    sheetRole: "master",
    tabName: "TimeComp",
    updates: [{ rowIndex0: 12, colIndex0: 4, value: "TRUE" }],
  });
  assert.equal(mutRes.success, true);

  const { data: cfg13 } = await supabase
    .from("time_entries_raw")
    .select("is_included, raw_row")
    .eq("client_id", f.clientId)
    .eq("entry_kind", "staff_config")
    .eq("sheet_row_num", 13)
    .maybeSingle();
  assert.equal(cfg13?.is_included, true, "time_entries_raw.is_included updated to true");
  assert.equal(cfg13?.raw_row?.[4], true, "raw_row[4] persisted boolean true");

  const tcAfter = await loadPersistedOrEvaluateMasterComparisonTab(f.clientName, "TimeComp");
  assert.equal(tcAfter[9][12], 160, "M10 immediately includes both Alice (100) + Emily (60)");
  assert.equal(tcAfter[9][13], 220, "N10 immediately includes both Alice (140) + Emily (80)");
  assert.ok(Math.abs(Number(tcAfter[9][2]) - 0.625) < 1e-9, "C10 updates to (0.75 + 0.50) / 2 = 0.625");

  // MgmtRep Section K now includes Emily and updated Total (cache was invalidated on TimeComp edit)
  const mgmtAfter = await computeNativeMgmtRepForClient({
    sheets: rawSheets,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-04",
    persistToSupabase: true,
    forceMode: "relational",
  });
  assert.equal(mgmtAfter.mgmtGrid[1223][0], "Alice Included");
  assert.equal(mgmtAfter.mgmtGrid[1224][0], "Emily Excluded");
  assert.equal(mgmtAfter.mgmtGrid[1225][0], "");
  assert.equal(mgmtAfter.mgmtGrid[1226][0], "Total");
  assert.equal(mgmtAfter.mgmtGrid[1226][1], "160");

  // Toggle E13 back to FALSE via inspector
  await updateVirtualTabCellsFromInspector({
    sheets: rawSheets,
    clientName: f.clientName,
    sheetRole: "master",
    tabName: "TimeComp",
    updates: [{ rowIndex0: 12, colIndex0: 4, value: "FALSE" }],
  });
  const viewAfterFalse = await getVirtualTabForInspector({
    clientName: f.clientName,
    sheetRole: "master",
    tabName: "TimeComp",
    maxRows: 30,
    maxCols: 30,
    includeRawValues: true,
  });
  assert.equal(viewAfterFalse.rawValuesGrid[12][4], false);
  assert.equal(viewAfterFalse.rawValuesGrid[9][12], 100);
});

test("Cat61.2: Legacy tenants with blank E8 header and blank raw_row[4] backfill Incl? and include staff cleanly", async () => {
  clearAllCaches();
  const f = buildIncludeFixture({ withInclHeader: false, legacyBlankColE: true });
  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: {
      failOnCall: new Error("FATAL: Google Sheets called during legacy TimeComp Include test"),
    },
  });

  const tcRes = await evaluateRelationalTimeCompDirect(f.clientName);
  assert.equal(tcRes.grid[7][4], "Incl?", "Blank Row 8 Col E header backfilled to 'Incl?'");
  assert.equal(tcRes.grid[11][4], true, "Blank raw_row[4] backfilled from is_included");
  assert.equal(tcRes.grid[12][4], true, "Blank raw_row[4] backfilled from is_included");
  assert.equal(tcRes.grid[9][12], 160, "Both legacy staff remain included in Row 10 totals");
});

test("Cat61.3: TimeCompSheetModal spec renders Column E header and staff Include? checkboxes", () => {
  assert.equal(TIME_COMP_SPEC.frozenCols, 5, "Columns A..E remain frozen");

  const hdrE = getTimeCompCellPresentation({ r: 7, c: 4, rawValue: "Incl?", displayValue: "Incl?" });
  assert.equal(hdrE.bold, true);
  assert.equal(hdrE.align, "center");

  const row12ColE = getTimeCompCellPresentation({ r: 11, c: 4, rawValue: true, displayValue: true });
  assert.equal(row12ColE.checkbox, true);
  assert.equal(row12ColE.align, "center");

  const row62ColE = getTimeCompCellPresentation({ r: 61, c: 4, rawValue: false, displayValue: false });
  assert.equal(row62ColE.checkbox, true);
  assert.equal(row62ColE.align, "center");
});

test("Cat61.4: Utilisation tables ([Util10], [Util15], [Util20], etc.) centre-justify columns 2+ for every row", async () => {
  clearAllCaches();
  const f = buildIncludeFixture();
  // Seed a stale pre-v3 system_config override (blank align on row 1233 & rows 1235..1244)
  const bundled = JSON.parse(
    fs.readFileSync(path.join(ROOT, "services/mgmtRepTemplateStyles.json"), "utf8")
  );
  const staleOverride = structuredClone(bundled);
  delete staleOverride.styleDefaultsVersion;
  const staleUtilBlk = staleOverride.blocks.find((b) => b.range === "A1223:J1244");
  assert.ok(staleUtilBlk, "Bundled template contains A1223:J1244 block");
  for (let r = 10; r < staleUtilBlk.rows.length; r++) {
    for (let c = 1; c < staleUtilBlk.rows[r].length; c++) {
      staleUtilBlk.rows[r][c].align = "";
    }
  }
  f.tables.system_config = [
    { key: "mgmt_rep_template_styles", value: staleOverride, updated_at: "2026-12-01T00:00:00.000Z" },
  ];
  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const patchedStyles = await loadMgmtRepTemplateStyles();
  const patchedUtilBlk = patchedStyles.blocks.find((b) => b.range === "A1223:J1244");
  for (let r = 0; r < patchedUtilBlk.rows.length; r++) {
    for (let c = 1; c < patchedUtilBlk.rows[r].length; c++) {
      assert.equal(patchedUtilBlk.rows[r][c].align, "CENTER", `Patched template r${r}c${c} is CENTER`);
    }
  }

  // Build synthetic MgmtRep grid with 14 staff + blank + Total (spans rows 1223..1239, past row 1233 & 1235)
  const mgmtGrid = Array.from({ length: 1260 }, () => Array(12).fill(""));
  mgmtGrid[1222] = ["Employee", "Billable hours", "Total hours", "Actual working hrs", "Hours not tracked", "", "Utilisation %", "Target util. %", "", "Actual v target %"];
  for (let i = 0; i < 14; i++) {
    mgmtGrid[1223 + i] = [`Staff ${i + 1}`, "100", "140", "160", "20", "", "63%", "75%", "", "84%"];
  }
  mgmtGrid[1238] = ["Total", "1400", "1960", "2240", "280", "", "63%", "75%", "", "84%"];

  const utilRefs = [
    { code: "[Util10]", range: "A1223:J1234", label: "Utilisation 10" },
    { code: "[Util15]", range: "A1223:J1239", label: "Utilisation 15" },
    { code: "[Util20]", range: "A1223:J1244", label: "Utilisation 20" },
    { code: "[Util25]", range: "A1223:J1249", label: "Utilisation 25" },
  ];

  const styledTables = buildNativeStyledTables(mgmtGrid, utilRefs, staleOverride);
  assert.equal(styledTables.length, 4);
  for (const tbl of styledTables) {
    for (let r = 0; r < tbl.rows.length; r++) {
      assert.equal(tbl.rows[r][0].align, "LEFT", `${tbl.code} r${r} col 0 stays LEFT`);
      for (let c = 1; c < tbl.rows[r].length; c++) {
        assert.equal(tbl.rows[r][c].align, "CENTER", `${tbl.code} r${r} col ${c} is CENTER`);
        assert.equal(tbl.rows[r][c].a, "center", `${tbl.code} r${r} col ${c} lowercase a is center`);
      }
    }
  }

  // Verify Google Slides updater forces CENTER on cols >= 1 for [Util*]
  const engSrc = readModuleFamilySource(ROOT, "services/mgmtRepEngine.js");
  assert.ok(engSrc.includes("const isUtilSlideTable = /^\\[util\\d*\\]$/.test(matchedCodeLower);"));
  assert.ok(engSrc.includes("isUtilSlideTable && c >= 1"));
});
