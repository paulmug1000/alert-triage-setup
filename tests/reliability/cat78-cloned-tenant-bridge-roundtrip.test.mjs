import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import(
  "./fixtures/format-v2-snapshots.mjs"
);
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache, projectTenantKeyInfoToClientKeyInfoGrid } = await import(
  "../../services/tenantKeyInfoService.js"
);
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const {
  recalculateClientPureRelational,
  runPureRelationalCalculation,
  loadPureRelationalInputs,
  comparePureRelationalWithStored,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { projectRelationalTabsForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const {
  checkAndSyncClientSheetBridge,
  seedSheetBridgeBaselineFromSheetSeed,
  isCellInEditableBridgePosition,
  isCellAllowedForOutboundBridgeWrite,
} = await import("../../services/clientSheetBridgeService.js");
const { sanitizeSpreadsheetTerms } = await import("../../utils/helpers.js");
const { saveEmployeeData, saveSalaryAmountOverride } = await import("../../services/salariesService.js");
const { addExpenseCategory, saveExpenseAmount, toggleExpenseDelivery } = await import("../../services/expensesService.js");
const {
  addBudgetSalaryEmployee,
  deleteBudgetSalaryEmployee,
  addBudgetExpenseCategory,
  deleteBudgetExpenseCategory,
  saveBudgetBatch,
  reorderBudgetExpenseRows,
} = await import("../../services/budgetPmaService.js");
const { saveNBToFindSettings, saveNBToFindMonthlyValues } = await import("../../services/nbToFindService.js");
const { saveCashBatch, saveCashCellNote } = await import("../../services/cashEditService.js");
const { createClientSnapshot, restoreClientSnapshot } = await import("../../services/supabaseBackupService.js");
const { renameTenantClient } = await import("../../services/tenantRenameService.js");
const { savePortalJobDirect, confirmPortalJobDirect } = await import("../../services/relationalPortalJobsService.js");
const {
  createFixedRetainerJobDirect,
  changeRetainerMonthlyAmountDirect,
  createVariableRetainerSeriesDirect,
  updateVariableRetainerBaseDirect,
  updateVariableRetainerMonthDirect,
  provisionRetainerChildRowsDirect,
} = await import("../../services/relationalRetainersService.js");
const { deleteJobDirect } = await import("../../services/relationalWorkspaceCatalogService.js");
const {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
} = await import("../../services/relationalInputsService.js");
const { buildBudgetItemMetaByRow_ } = await import("../../services/relationalViewsService.js");
const { setMakingUpCosTargetDirect } = await import("../../services/relationalWorkspaceInputsService.js");
const { handleUpdateOutgoingsVendor, handleUpdateOutgoingNote } = await import("../../services/workspacesOutgoingsService.js");
const { memoryCache } = await import("../../services/cacheService.js");

async function assertIncrementalEqualsCold(supabase, clientId, clientName, dirtyDomains = null) {
  const incRes = await recalculateClientPureRelational({
    clientId,
    clientName,
    persist: true,
    dirtyDomains,
  });
  assert.equal(incRes.ok, true);
  const fresh = await loadPureRelationalInputs(supabase, clientId);
  const cold = runPureRelationalCalculation(fresh);
  const cmp = comparePureRelationalWithStored({ inputs: fresh, result: cold, tolerance: 1e-9 });
  assert.equal(cmp.diffCount, 0, `Incremental vs cold (tol=1e-9) mismatch for ${clientName} (${dirtyDomains}): ${JSON.stringify(cmp.diffs.slice(0, 8))}`);
  return { fresh, cold };
}

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientYmLookupsCache();
}

describe("Cat78 — Track 2 Cloned-Tenant Multi-Profile Mutation & Bridge Round-Trip + Track 3/5 Regression", () => {
  it("Fix1: projectTenantKeyInfoToClientKeyInfoGrid preserves accounting_tool (Q4), crm_tool (Q8), crm_drives (Q9), time_tool (Q14)", () => {
    const grid = projectTenantKeyInfoToClientKeyInfoGrid({
      fy_start_date: "1-Apr-25",
      accounting_tool: "Xero",
      crm_tool: "ClickUp",
      crm_drives: "PipeAndConf",
      time_tool: "Harvest",
    });
    assert.equal(grid[3]?.[16], "Xero");
    assert.equal(grid[7]?.[16], "ClickUp");
    assert.equal(grid[8]?.[16], "PipeAndConf");
    assert.equal(grid[13]?.[16], "Harvest");

    const fallbackGrid = projectTenantKeyInfoToClientKeyInfoGrid({ fy_start_date: "1-Apr-25" });
    assert.equal(fallbackGrid[3]?.[16], "None");
    assert.equal(fallbackGrid[7]?.[16], "None");
    assert.equal(fallbackGrid[8]?.[16], "NA");
  });

  it("Fix2 & Fix3: Cash!A23/A65 & Cash!43 ('Including pipeline') stay blank, and Budget!F58 restores Cost pm formula", async () => {
    clearAllCaches();
    const clientId = makeSyntheticUuid(780001);
    const clientName = "Cloned Budget & Cash Tenant";
    const clientSheetId = "sheet-clone-780001";
    const fix = buildPureRelationalPhase9TenantFixture({
      clientId,
      clientName,
      clientSheetId,
    });
    const seed = fix.tables;
    seed.tenant_key_info[0].tax_payment_method = "Transfers";
    seed.tenant_key_info[0].accounting_tool = "QuickBooks";
    seed.tenant_key_info[0].crm_tool = "HubSpot";
    seed.tenant_key_info[0].crm_drives = "Pipeline";
    // Seed existing Cash rows 23, 43 ("Including pipeline"), 65 (matching migrated tenant baseline)
    for (const [rIdx, lbl, sec] of [
      [23, "VAT", "excluding_pipeline"],
      [43, "Including pipeline", "section_header"],
      [65, "VAT", "including_pipeline"],
    ]) {
      if (!seed.pulse_cashflow_lines.some((r) => r.row_index === rIdx)) {
        seed.pulse_cashflow_lines.push({
          id: makeSyntheticUuid(780100 + rIdx),
          client_id: clientId,
          client_name: clientName,
          row_index: rIdx,
          section: sec,
          line_label: lbl,
          monthly_values: new Array(36).fill(rIdx === 43 ? 0 : ""),
          raw_row: [lbl, ...new Array(36).fill(rIdx === 43 ? 0 : "")],
        });
      }
    }
    // Add Budget R58 salary item WITHOUT custom_formulas["5"] (simulating missing template F58)
    seed.pulse_budget_items.push({
      id: makeSyntheticUuid(780058),
      client_id: clientId,
      client_name: clientName,
      section: "salary",
      sheet_row_num: 58,
      name: "Alex Taylor",
      equiv_salary: 39690,
      start_date: "2025-04-01",
      end_date: "",
      delivery_pct: 1,
      monthly_values: {},
      monthly_ym_values: {},
      custom_formulas: {},
      field_formulas: {},
      raw_scalars: { 0: "Alex Taylor", 1: 39690, 2: 45748, 3: "", 4: 1 },
      cell_notes: {},
    });

    const { supabase } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });

    const calcRes = await recalculateClientPureRelational({
      clientId,
      clientName,
      persist: true,
    });
    assert.equal(calcRes.ok, true);

    const { data: cashRows } = await supabase
      .from("pulse_cashflow_lines")
      .select("row_index, line_label, raw_row, monthly_values")
      .eq("client_id", clientId)
      .in("row_index", [23, 43, 65]);
    const cashByRow = new Map((cashRows || []).map((r) => [r.row_index, r]));
    assert.equal(cashByRow.get(23)?.line_label, "");
    assert.equal(cashByRow.get(23)?.raw_row?.[0], "");
    assert.equal(cashByRow.get(65)?.line_label, "");
    assert.equal(cashByRow.get(65)?.raw_row?.[0], "");
    if (cashByRow.has(43)) {
      const mVals = cashByRow.get(43)?.monthly_values || [];
      assert.ok(mVals.every((v) => v === "" || v === null || v === undefined));
    }

    const projected = await projectRelationalTabsForBridge(
      { clientId, clientName, clientSheetId },
      ["Budget", "KeyInfo", "Cash", "NBtoFind"],
      { includeNotes: false, valuesOnly: false, bypassCache: true }
    );
    assert.equal(projected.KeyInfo.values_grid[3]?.[16], "QuickBooks");
    assert.equal(projected.KeyInfo.values_grid[7]?.[16], "HubSpot");
    assert.equal(projected.KeyInfo.values_grid[8]?.[16], "Pipeline");
    assert.equal(projected.Cash.values_grid[22]?.[0], "");
    assert.equal(projected.Cash.values_grid[64]?.[0], "");
    assert.match(String(projected.Budget.formulas_grid[57]?.[5] || ""), /^=\(B58\/12\)\+/);

    // Fix4: NBtoFind FY total columns (19, 34, 49 = T, AI, AX) on Rows 3 (r0=2) and 12 (r0=11) survive projection
    await supabase
      .from("pulse_nb_to_find")
      .update({
        reconciled_rollups: {
          "2": { "19": 0, "34": 120000, "49": 0 },
          "11": { "19": 800000, "34": 1458920, "49": 1633258.67 },
        },
      })
      .eq("client_id", clientId);
    const nbProj = await projectRelationalTabsForBridge(
      { clientId, clientName, clientSheetId },
      ["NBtoFind"],
      { includeNotes: false, valuesOnly: true, bypassCache: true }
    );
    assert.equal(nbProj.NBtoFind.values_grid[2]?.[34], 120000);
    assert.equal(nbProj.NBtoFind.values_grid[11]?.[19], 800000);
    assert.equal(nbProj.NBtoFind.values_grid[11]?.[34], 1458920);
    assert.equal(nbProj.NBtoFind.values_grid[11]?.[49], 1633258.67);

    // Fix5: Outbound Bridge actually heals empty Budget!F58 formula while keeping F58 non-editable inbound and protecting existing formulas
    assert.equal(isCellInEditableBridgePosition("Budget", 57, 5), false);
    assert.equal(isCellAllowedForOutboundBridgeWrite("Budget", 57, 5, "", "=(B58/12)+1"), true);
    assert.equal(isCellAllowedForOutboundBridgeWrite("Budget", 57, 5, "=CUSTOM()", "=(B58/12)+1"), false);
    seed.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: {} };
    seed.clients[0].metadata = {
      ...(seed.clients[0].metadata || {}),
      sheet_bridge_mode: "live",
      sheet_bridge_codec_mode: "relational",
      phase9_calc_mode: "pure_relational",
      client_mode: "supabase",
    };
    const { rawSheets: rSheetsBud } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    const budTabs = ["Confirmed", "Pipeline", "Outgoings", "OutgNotes", "Salaries", "Budget", "NBtoFind", "KeyInfo", "Performance", "Dashboard", "GPbyPL", "VAT", "Cash"];
    const fullProjBud = await projectRelationalTabsForBridge({ clientId, clientName, clientSheetId }, budTabs, { includeNotes: true, valuesOnly: false, bypassCache: true });
    const budSheetSeed = {};
    const budBookSheets = budTabs.map((t, idx) => {
      const vals = (fullProjBud[t]?.values_grid || []).map((r) => [...r]);
      const forms = (fullProjBud[t]?.formulas_grid || fullProjBud[t]?.values_grid || []).map((r) => [...r]);
      if (t === "Budget") {
        while (vals.length <= 57) vals.push([]);
        while (forms.length <= 57) forms.push([]);
        vals[57][5] = "";
        forms[57][5] = "";
      }
      budSheetSeed[t] = { values: vals, formulas: forms, notes: fullProjBud[t]?.notes_grid || {} };
      return { properties: { sheetId: 200 + idx, title: t, gridProperties: { rowCount: 600, columnCount: 120 } }, values: vals, formulas: forms, notes: fullProjBud[t]?.notes_grid || {} };
    });
    rSheetsBud.__setBook(clientSheetId, { properties: { title: clientName }, sheets: budBookSheets });
    await seedSheetBridgeBaselineFromSheetSeed({ clientId, clientName, clientSheetId }, budSheetSeed);
    const budSyncRes = await checkAndSyncClientSheetBridge(clientName, { direction: "outbound" });
    assert.ok(!budSyncRes.skipped && !budSyncRes.error);
    const healedSheetF58 = await rSheetsBud.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: "Budget!F58",
      valueRenderOption: "FORMULA",
    });
    assert.match(String(healedSheetF58?.data?.values?.[0]?.[0] || ""), /^=\(B58\/12\)\+/);

    // Fix6: sanitizeSpreadsheetTerms strips "static sheet" for non-admins
    assert.equal(sanitizeSpreadsheetTerms("Create backup of dashboard in static sheet").toLowerCase().includes("sheet"), false);
  });

  it("Track 2: Cloned Standard + EUR + Multi-FY (>3yr) tenants: incremental DAG === cold recompute + Bridge round-trip", async () => {
    clearAllCaches();
    // Scenario 1: Standard GBP + Bridge round-trip
    const clientId = makeSyntheticUuid(780101);
    const clientName = "Clone Roundtrip Agency";
    const clientSheetId = "sheet-clone-780101";
    const fix = buildPureRelationalPhase9TenantFixture({
      clientId,
      clientName,
      clientSheetId,
    });
    const seed = fix.tables;
    seed.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: {} };
    seed.clients[0].metadata = {
      ...(seed.clients[0].metadata || {}),
      sheet_bridge_mode: "live",
      sheet_bridge_codec_mode: "relational",
      phase9_calc_mode: "pure_relational",
      client_mode: "supabase",
    };

    const { supabase, rawSheets } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });

    await recalculateClientPureRelational({ clientId, clientName, persist: true });

    // Project full client book into in-memory Sheets and seed Bridge baseline
    const bridgedTabs = [
      "Confirmed",
      "Pipeline",
      "Outgoings",
      "OutgNotes",
      "Salaries",
      "Budget",
      "NBtoFind",
      "KeyInfo",
      "Performance",
      "Dashboard",
      "GPbyPL",
      "VAT",
      "Cash",
    ];
    const initialProj = await projectRelationalTabsForBridge(
      { clientId, clientName, clientSheetId },
      bridgedTabs,
      { includeNotes: true, valuesOnly: false, bypassCache: true }
    );
    const bookSheets = [];
    const seedGrids = {};
    for (let i = 0; i < bridgedTabs.length; i++) {
      const t = bridgedTabs[i];
      seedGrids[t] = {
        values: initialProj[t]?.values_grid || [],
        formulas: initialProj[t]?.formulas_grid || initialProj[t]?.values_grid || [],
        notes: initialProj[t]?.notes_grid || {},
      };
      bookSheets.push({
        properties: { sheetId: 100 + i, title: t, gridProperties: { rowCount: 600, columnCount: 120 } },
        values: initialProj[t]?.values_grid || [],
        formulas: initialProj[t]?.formulas_grid || initialProj[t]?.values_grid || [],
        notes: initialProj[t]?.notes_grid || {},
      });
    }
    rawSheets.__setBook(clientSheetId, {
      properties: { title: clientName },
      sheets: bookSheets,
    });
    await seedSheetBridgeBaselineFromSheetSeed({ clientId, clientName, clientSheetId }, seedGrids);

    // Mutate DB inputs cleanly across multiple domains + incremental DAG recompute
    await supabase
      .from("pulse_jobs")
      .update({ revenue: 15000, updated_at: new Date().toISOString() })
      .eq("client_id", clientId)
      .eq("tab_type", "confirmed");
    await supabase
      .from("pulse_employees")
      .update({ fte_salary: 65000, updated_at: new Date().toISOString() })
      .eq("client_id", clientId);

    const incRes = await recalculateClientPureRelational({
      clientId,
      clientName,
      persist: true,
      dirtyDomains: ["confirmed", "salaries"],
    });
    assert.equal(incRes.ok, true);

    const freshAfterDbMut = await loadPureRelationalInputs(supabase, clientId);
    const coldRes1 = runPureRelationalCalculation(freshAfterDbMut);
    const parityAfterDbMut = comparePureRelationalWithStored({ inputs: freshAfterDbMut, result: coldRes1 });
    assert.equal(parityAfterDbMut.diffCount, 0, `Incremental vs cold mismatch: ${JSON.stringify(parityAfterDbMut.diffs)}`);

    // Outbound Bridge push to simulated Sheet
    const bridgeSyncOut = await checkAndSyncClientSheetBridge(clientName, {
      direction: "outbound",
    });
    assert.ok(!bridgeSyncOut.skipped && !bridgeSyncOut.error, `Unexpected bridge out result: ${JSON.stringify(bridgeSyncOut)}`);

    // Simulate Sheet-side USER_ENTERED edit on KeyInfo!Q8 ("ClickUp") -> inbound Bridge commit -> read-after-write
    await rawSheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: "KeyInfo!Q8:Q9",
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [["ClickUp"], ["PipeAndConf"]] },
    });
    const bridgeSyncIn = await checkAndSyncClientSheetBridge(clientName, {
      direction: "both",
    });
    assert.ok(!bridgeSyncIn.skipped && !bridgeSyncIn.error, `Unexpected bridge in result: ${JSON.stringify(bridgeSyncIn)}`);

    const freshAfterBridge = await loadPureRelationalInputs(supabase, clientId);
    const coldRes2 = runPureRelationalCalculation(freshAfterBridge);
    const parityAfterBridge = comparePureRelationalWithStored({ inputs: freshAfterBridge, result: coldRes2 });
    assert.equal(parityAfterBridge.diffCount, 0);

    // Scenario 2: EUR dot-thousands + Non-GP + Multi-FY horizon (>3yr)
    clearAllCaches();
    const eurId = makeSyntheticUuid(780202);
    const eurName = "Cloned EUR Horizon Tenant";
    const eurFix = buildPureRelationalPhase9TenantFixture({
      clientId: eurId,
      clientName: eurName,
      clientSheetId: "sheet-clone-780202",
    });
    const eurSeed = eurFix.tables;
    eurSeed.tenant_key_info[0].primary_currency = "EUR";
    eurSeed.tenant_key_info[0].currency_symbol = "€";
    eurSeed.tenant_key_info[0].thousands_separator = ".";
    eurSeed.tenant_key_info[0].use_gross_profit_method = "No";
    eurSeed.tenant_key_info[0].fy_count = 4;
    eurSeed.tenant_key_info[0].sheet_fy_start_date = "2026-04-01";
    eurSeed.tenant_key_info[0].extended_fy_meta = { rollovers: 1 };

    const { supabase: eurSb } = resetOfflineHarness({
      supabaseSeed: eurSeed,
      supabaseOptions: { strictSchema: true },
    });
    await recalculateClientPureRelational({ clientId: eurId, clientName: eurName, persist: true });
    const eurInc = await recalculateClientPureRelational({
      clientId: eurId,
      clientName: eurName,
      persist: true,
      dirtyDomains: ["pipeline"],
    });
    assert.equal(eurInc.ok, true);
    const eurFresh = await loadPureRelationalInputs(eurSb, eurId);
    const eurCold = runPureRelationalCalculation(eurFresh);
    const eurParity = comparePureRelationalWithStored({ inputs: eurFresh, result: eurCold });
    assert.equal(eurParity.diffCount, 0);
  });

  it("Track 5 Gate: UI-to-API routes, HTTP methods, retired backup fields, and Portal jargon scan cleanly", () => {
    if (process.env.PULSE_OFFLINE_GATE_DEDUPE === "1") return;
    const stdout = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/audit-track5-ui-api-contracts.mjs")], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.match(stdout, /Missing API routes: 0/);
    assert.match(stdout, /HTTP method mismatches: 0/);
    assert.match(stdout, /Action mismatches: 0/);
    assert.match(stdout, /Payload key mismatches: 0/);
    assert.match(stdout, /Retired backupSheetUrl\/Id hits: 0/);
    assert.match(stdout, /Portal spreadsheet-jargon literal hits: 0/);
  });

  it("Track 2A: Unpinned pure-UUID rows (sheet_row_num IS NULL) add/edit/move/delete across Salaries, Expenses, Budget, Outgoings & NBtoFind", async () => {
    clearAllCaches();
    memoryCache.clear();
    const clientId = makeSyntheticUuid(780301);
    const clientName = "Unpinned Matrix Tenant";
    const clientSheetId = "sheet-clone-780301";
    const masterSheetId = "master-clone-780301";
    const fix = buildPureRelationalPhase9TenantFixture({ clientId, clientName, clientSheetId, masterSheetId });
    const seed = fix.tables;
    // Start with NO pinned employees/expenses/budget rows so additions can exercise pure-UUID & pinned slots cleanly
    seed.pulse_employees = [];
    seed.pulse_outgoing_items = [];
    seed.pulse_contractor_entries = [];
    seed.pulse_budget_items = [];

    const { supabase } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    await recalculateClientPureRelational({ clientId, clientName, persist: true });

    // 1. Salaries: insert unpinned pure-UUID employee (sheet_row_num: null), edit via saveEmployeeData & saveSalaryAmountOverride, then delete
    const unpinnedEmpId = makeSyntheticUuid(783011);
    await supabase.from("pulse_employees").insert({
      id: unpinnedEmpId,
      client_id: clientId,
      client_name: clientName,
      sheet_row_num: null,
      employee_name: "Unpinned Staffer",
      role_title: "Analyst",
      fte_salary: 48000,
      fte: 1,
      start_date: "2025-04-01",
      end_date: "",
      delivery_pct: 1,
      monthly_overrides: {},
      monthly_ym_overrides: {},
      monthly_forecasts: {},
      monthly_effective: {},
      custom_formulas: {},
      field_formulas: {},
    });
    await saveEmployeeData({
      masterSheetId,
      clientSheetId,
      clientName,
      sheetRow: null,
      employeeUuid: unpinnedEmpId,
      employeeData: { name: "Unpinned Staffer Updated", role: "Lead Analyst", fteSalary: 54000, fte: 1, startDate: "2025-04-01", endDate: "", deliveryPct: "80%" },
      sessionUser: { email: "admin@gothrive.uk", isAdmin: true, role: "Admin" },
    });
    await saveSalaryAmountOverride({
      masterSheetId,
      clientSheetId,
      clientName,
      sheetRow: null,
      employeeUuid: unpinnedEmpId,
      employeeName: "Unpinned Staffer Updated",
      monthKey: "2025-05",
      amounts: [4600, 450, 0, 138, 0, 0, 0],
      sessionUser: { email: "admin@gothrive.uk", isAdmin: true, role: "Admin" },
      isSysAdmin: true,
    });
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["salaries"]);
    const { data: empAfterEdit } = await supabase.from("pulse_employees").select("*").eq("id", unpinnedEmpId).single();
    assert.equal(empAfterEdit.sheet_row_num, null);
    assert.equal(empAfterEdit.employee_name, "Unpinned Staffer Updated");
    assert.equal(empAfterEdit.fte_salary, 54000);
    await supabase.from("pulse_employees").delete().eq("id", unpinnedEmpId);
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["salaries"]);

    // 2. Expenses: add unpinned pure-UUID expense, edit amounts & notes, toggle delivery, then delete
    const unpinnedExpId = makeSyntheticUuid(783021);
    await supabase.from("pulse_outgoing_items").insert({
      id: unpinnedExpId,
      client_id: clientId,
      client_name: clientName,
      section: "expense",
      sheet_row_num: null,
      name: "Unpinned SaaS",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      monthly_amounts: {},
      monthly_ym_amounts: { "2025-04": 300 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    });
    await saveExpenseAmount({
      clientName,
      clientSheetId,
      sheetRow: null,
      outgoingItemUuid: unpinnedExpId,
      monthlyAmounts: { "2025-04": 450, "2025-05": "=900/2" },
      cellNotes: { "2025-04": "Updated pure-UUID expense note" },
      userEmail: "admin@gothrive.uk",
      isSysAdmin: true,
    });
    await toggleExpenseDelivery({
      clientName,
      clientSheetId,
      sheetRow: null,
      outgoingItemUuid: unpinnedExpId,
      targetDelivery: true,
      userEmail: "admin@gothrive.uk",
    });
    const { cold: coldAfterExp } = await assertIncrementalEqualsCold(supabase, clientId, clientName, ["outgoings"]);
    const { data: expAfter } = await supabase.from("pulse_outgoing_items").select("*").eq("id", unpinnedExpId).single();
    assert.equal(expAfter.sheet_row_num, null);
    assert.equal(expAfter.delivery_pct, 1);
    assert.equal(expAfter.field_formulas?.["ym:2025-05"], "=900/2");
    const evalExpVals = coldAfterExp.outgoingsResult.rowValuesByItemId.get(unpinnedExpId) || [];
    assert.equal(Number(evalExpVals[0]), 450);
    assert.equal(Number(evalExpVals[1]), 450);
    await supabase.from("pulse_outgoing_items").delete().eq("id", unpinnedExpId);
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["outgoings"]);

    // 3. Outgoings contractor unpinned + contractor_entries + Budget unpinned + reorder + delete
    const unpinnedContrId = makeSyntheticUuid(783031);
    await supabase.from("pulse_outgoing_items").insert({
      id: unpinnedContrId,
      client_id: clientId,
      client_name: clientName,
      section: "contractor",
      sheet_row_num: null,
      name: "Unpinned Contractor",
      vat_applicable: "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      monthly_amounts: {},
      monthly_ym_amounts: { "2025-04": 1250 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    });
    await supabase.from("pulse_contractor_entries").insert({
      id: makeSyntheticUuid(783032),
      client_id: clientId,
      client_name: clientName,
      outgoing_item_id: unpinnedContrId,
      sheet_row_num: null,
      period_ym: "2025-04",
      external_app_id: "BILL-UNP-1",
      amount: 1250,
      received_date: "2025-04-30",
      payment_date: "2025-05-28",
      status: "Paid",
      block_order: 0,
    });
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["outgoings"]);

    // Budget: add salary employee, add 2 expenses (plus an unpinned expense), saveBatch by UUID, reorder pinned rows, delete unpinned expense by budgetItemUuid
    const addSalBud = await addBudgetSalaryEmployee({
      clientName,
      clientSheetId,
      masterSheetId,
      name: "Budget Staff",
      equivSalary: 42000,
      startDate: "2025-04-01",
      deliveryPct: "100%",
      userEmail: "admin@gothrive.uk",
    });
    assert.equal(addSalBud.success, true);
    const addExp1 = await addBudgetExpenseCategory({
      clientName,
      clientSheetId,
      masterSheetId,
      category: "Budget Software",
      deliveryPct: "0%",
      userEmail: "admin@gothrive.uk",
    });
    const addExp2 = await addBudgetExpenseCategory({
      clientName,
      clientSheetId,
      masterSheetId,
      category: "Budget Travel",
      deliveryPct: "50%",
      userEmail: "admin@gothrive.uk",
    });
    assert.ok(addExp1.sheetRow && addExp2.sheetRow);
    const unpinnedBudExpId = makeSyntheticUuid(783041);
    const unpinnedBudExpId2 = makeSyntheticUuid(783042);
    await supabase.from("pulse_budget_items").insert([
      {
        id: unpinnedBudExpId,
        client_id: clientId,
        client_name: clientName,
        section: "expense",
        sheet_row_num: null,
        sort_order: 999,
        name: "Unpinned Budget Item",
        delivery_pct: 0,
        monthly_values: {},
        monthly_ym_values: { "2025-04": 200 },
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        raw_scalars: {},
      },
      {
        id: unpinnedBudExpId2,
        client_id: clientId,
        client_name: clientName,
        section: "expense",
        sheet_row_num: null,
        sort_order: 1000,
        name: "Unpinned Budget Item B",
        delivery_pct: 1,
        monthly_values: {},
        monthly_ym_values: { "2025-04": 325 },
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        raw_scalars: {},
      },
    ]);
    await saveBudgetBatch({
      clientName,
      clientSheetId,
      masterSheetId,
      updates: [{ budgetItemUuid: unpinnedBudExpId, monthKey: "2025-05", value: 350 }],
      cellNotes: [{ budgetItemUuid: unpinnedBudExpId, monthKey: "2025-05", note: "Pure UUID budget note" }],
      isSysAdmin: true,
      userEmail: "admin@gothrive.uk",
    });
    // Move pinned rows AND move unpinned pure-UUID rows (`sheet_row_num IS NULL`) via `orderedBudgetItemUuids`
    await reorderBudgetExpenseRows({
      clientName,
      clientSheetId,
      masterSheetId,
      orderedSheetRows: [addExp2.sheetRow, addExp1.sheetRow],
      userEmail: "admin@gothrive.uk",
    });
    await reorderBudgetExpenseRows({
      clientName,
      clientSheetId,
      masterSheetId,
      orderedBudgetItemUuids: [unpinnedBudExpId2, unpinnedBudExpId],
      userEmail: "admin@gothrive.uk",
    });
    const { data: reorderedUnpinned } = await supabase
      .from("pulse_budget_items")
      .select("id, sheet_row_num, sort_order")
      .in("id", [unpinnedBudExpId, unpinnedBudExpId2]);
    const unpMap = new Map((reorderedUnpinned || []).map((r) => [r.id, r]));
    assert.equal(unpMap.get(unpinnedBudExpId2)?.sheet_row_num, null);
    assert.equal(unpMap.get(unpinnedBudExpId)?.sheet_row_num, null);
    assert.ok(unpMap.get(unpinnedBudExpId2).sort_order < unpMap.get(unpinnedBudExpId).sort_order);

    const budBundleAfterMove = await preloadClientRelationalInputsBundle(
      { clientId, clientName, clientSheetId },
      { includeBudget: true }
    );
    const metaAfterMove = buildBudgetItemMetaByRow_(budBundleAfterMove.budgetItems || []);
    const budGridAfterMove = reconstructRelationalTabFromBundle(budBundleAfterMove, "Budget")?.valuesGrid || [];
    const idxUnp2 = budGridAfterMove.findIndex((r) => r?.[0] === "Unpinned Budget Item B");
    const idxUnp1 = budGridAfterMove.findIndex((r) => r?.[0] === "Unpinned Budget Item");
    assert.ok(idxUnp2 >= 148 && idxUnp1 > idxUnp2, `Expected Unpinned Budget Item B before A, got ${idxUnp2} vs ${idxUnp1}`);
    assert.equal(metaAfterMove[idxUnp2 + 1]?.id, unpinnedBudExpId2);
    assert.equal(metaAfterMove[idxUnp1 + 1]?.id, unpinnedBudExpId);

    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["budget"]);
    await deleteBudgetExpenseCategory({
      clientName,
      clientSheetId,
      masterSheetId,
      sheetRow: null,
      budgetItemUuid: unpinnedBudExpId,
      userEmail: "admin@gothrive.uk",
    });
    await deleteBudgetExpenseCategory({
      clientName,
      clientSheetId,
      masterSheetId,
      sheetRow: null,
      budgetItemUuid: unpinnedBudExpId2,
      userEmail: "admin@gothrive.uk",
    });
    const { data: deletedBudCheck } = await supabase
      .from("pulse_budget_items")
      .select("id")
      .in("id", [unpinnedBudExpId, unpinnedBudExpId2]);
    assert.equal(deletedBudCheck.length, 0);
    await deleteBudgetSalaryEmployee({
      clientName,
      clientSheetId,
      masterSheetId,
      sheetRow: addSalBud.sheetRow,
      userEmail: "admin@gothrive.uk",
    });

    // Outgoings unpinned contractor edit via handleUpdateOutgoingsVendor / handleUpdateOutgoingNote + delete
    const mockReqOutVendor = {
      method: "POST",
      headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
      body: {
        clientName,
        clientSheetId,
        sheetRow: null,
        outgoingItemUuid: unpinnedContrId,
        vendorName: "Unpinned Contractor Updated",
        vat: "No",
        invoiceTiming: "Next",
        paymentTiming: "Next",
        deliveryPct: "100%",
      },
      sessionUser: { email: "admin@gothrive.uk", isAdmin: true, role: "Admin" },
    };
    const mockResOutVendor = {
      statusCode: 200,
      payload: null,
      status(c) { this.statusCode = c; return this; },
      json(p) { this.payload = p; return this; },
    };
    await handleUpdateOutgoingsVendor(mockReqOutVendor, mockResOutVendor, null);
    assert.equal(mockResOutVendor.statusCode, 200, JSON.stringify(mockResOutVendor.payload));
    const mockReqOutNote = {
      method: "POST",
      headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
      body: {
        clientName,
        clientSheetId,
        rowNum: 13,
        colIdx: 7,
        monthKey: "2025-05",
        outgoingItemUuid: unpinnedContrId,
        noteText: "Unpinned contractor note edit",
      },
      sessionUser: { email: "admin@gothrive.uk", isAdmin: true, role: "Admin" },
    };
    const mockResOutNote = {
      statusCode: 200,
      payload: null,
      status(c) { this.statusCode = c; return this; },
      json(p) { this.payload = p; return this; },
    };
    await handleUpdateOutgoingNote(mockReqOutNote, mockResOutNote, null);
    assert.equal(mockResOutNote.statusCode, 200, JSON.stringify(mockResOutNote.payload));
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["outgoings"]);
    await supabase.from("pulse_contractor_entries").delete().eq("outgoing_item_id", unpinnedContrId);
    await supabase.from("pulse_outgoing_items").delete().eq("id", unpinnedContrId);
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["outgoings"]);

    // 4. NBtoFind settings & monthly values (both pinned sheetRow and sheetRow: null)
    await saveNBToFindSettings({
      clientName,
      clientSheetId,
      useTargets: "Yes",
      useBudgetForIncomeTargets: "No",
      directCostsPercentage: "15%",
      userEmail: "admin@gothrive.uk",
    });
    await saveNBToFindMonthlyValues({
      clientName,
      clientSheetId,
      sheetRow: 3,
      fieldKey: "manual_target",
      monthlyValues: { "2025-06": 25000, "2025-07": 30000 },
      userEmail: "admin@gothrive.uk",
      isSysAdmin: true,
    });
    await saveNBToFindMonthlyValues({
      clientName,
      clientSheetId,
      sheetRow: null,
      fieldKey: "manual_revenue_targets",
      monthlyValues: { "2025-08": 36000 },
      userEmail: "admin@gothrive.uk",
      isSysAdmin: true,
    });
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["nb_to_find"]);
  });

  it("Track 2B: Jobs, Pipeline->Confirmed copy, Project child rows, Fixed & Variable Retainers, JobCosting semantic formulas & delete", async () => {
    clearAllCaches();
    memoryCache.clear();
    const clientId = makeSyntheticUuid(780401);
    const clientName = "Jobs & Retainers Tenant";
    const clientSheetId = "sheet-clone-780401";
    const masterSheetId = "master-clone-780401";
    const fix = buildPureRelationalPhase9TenantFixture({ clientId, clientName, clientSheetId, masterSheetId });
    const seed = fix.tables;
    seed.tenant_key_info[0].job_costing_style = "JobCosting";
    seed.tenant_key_info[0].standard_charge_out_rate = 100;

    const { supabase } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    await recalculateClientPureRelational({ clientId, clientName, persist: true });

    // 1. Add Pipeline job with custom semantic formula + confirmPipeline -> Confirmed copy
    const pipeAdd = await savePortalJobDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      isAdmin: true,
      canEnterFormulas: true,
      job: {
        tabName: "Pipeline",
        client: "New Pipe Client",
        jobName: "JC Campaign",
        projectCode: "PIPE-JC-1",
        startDate: "1-May-25",
        endDate: "31-Jul-25",
        likelihood: "75%",
        vat: "Yes",
        revenue: "=12000+3000",
        directCosts: 2000,
        hoursBudgeted: 120,
      },
    });
    assert.equal(pipeAdd.handled, true);
    assert.ok(pipeAdd.jobUuid);
    const { data: jcPipeRow } = await supabase
      .from("pulse_jobs")
      .select("revenue, jc_job_revenue, semantic_formulas, field_formulas, custom_formulas")
      .eq("id", pipeAdd.jobUuid)
      .single();
    assert.equal(Number(jcPipeRow?.revenue || jcPipeRow?.jc_job_revenue), 15000);
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["pipeline"]);

    // 1B. Multi-row Project parent + child rows (>3 invoices) on Confirmed + edit Confirmed job + delete Pipeline job
    const projMultiRes = await savePortalJobDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      isAdmin: true,
      canEnterFormulas: true,
      job: {
        tabName: "Confirmed",
        client: "Multi Child Client",
        jobName: "4-Tranche Project",
        projectCode: "CONF-MULTI-1",
        projectType: "Project",
        startDate: "1-Apr-25",
        endDate: "31-Jul-25",
        vat: "Yes",
        revenue: 20000,
        directCosts: 4000,
        invoices: [
          { amount: 5000, ref: "INV-M1", sendDate: "1-Apr-25", daysToPay: 30, status: "Sent" },
          { amount: 5000, ref: "INV-M2", sendDate: "1-May-25", daysToPay: 30, status: "Sent" },
          { amount: 5000, ref: "INV-M3", sendDate: "1-Jun-25", daysToPay: 30, status: "Unsent" },
          { amount: 5000, ref: "INV-M4", sendDate: "1-Jul-25", daysToPay: 30, status: "Unsent" },
        ],
      },
    });
    assert.equal(projMultiRes.handled, true);
    assert.ok(projMultiRes.jobUuid);
    const { data: childProjCheck } = await supabase
      .from("pulse_jobs")
      .select("sheet_child_row_count")
      .eq("id", projMultiRes.jobUuid)
      .single();
    assert.ok(Number(childProjCheck?.sheet_child_row_count || 0) >= 1, "Expected Project child row for 4th invoice");
    await savePortalJobDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      isAdmin: true,
      job: {
        tabName: "Confirmed",
        jobUuid: projMultiRes.jobUuid,
        client: "Multi Child Client",
        jobName: "4-Tranche Project Updated",
        projectCode: "CONF-MULTI-1",
        projectType: "Project",
        startDate: "1-Apr-25",
        endDate: "31-Jul-25",
        vat: "Yes",
        revenue: 22000,
        directCosts: 4500,
      },
    });
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["confirmed"]);

    const pipeDelTarget = await savePortalJobDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      isAdmin: true,
      job: {
        tabName: "Pipeline",
        client: "Temp Pipe Client",
        jobName: "Deletable Pipeline",
        projectCode: "PIPE-DEL-1",
        startDate: "1-Jun-25",
        endDate: "30-Jun-25",
        likelihood: "50%",
        vat: "Yes",
        revenue: 3000,
      },
    });
    assert.ok(pipeDelTarget.jobUuid);
    await deleteJobDirect({
      clientSheetId,
      clientName,
      targetTab: "Pipeline",
      jobUuid: pipeDelTarget.jobUuid,
    });
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["pipeline"]);

    const confRes = await confirmPortalJobDirect({
      clientSheetId,
      clientName,
      jobUuid: pipeAdd.jobUuid,
      isAdmin: true,
      userEmail: "admin@gothrive.uk",
    });
    assert.equal(confRes.handled, true);
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["confirmed", "pipeline"]);

    // 2. Fixed Retainer + child rows + monthly amount change
    const fixedRes = await createFixedRetainerJobDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      client: "Retainer Co",
      jobName: "Monthly Support",
      projectCode: "RET-FIX-1",
      monthlyRevenue: 4000,
      monthlyDirectCosts: 500,
      vat: "Yes",
      startDate: "1-Apr-25",
      endDate: "31-Mar-26",
      invoiceFrequency: "monthly",
      invoiceSendDay: 1,
      daysToPay: 30,
      isAdmin: true,
      userEmail: "admin@gothrive.uk",
    });
    assert.equal(fixedRes.handled, true);
    assert.ok(fixedRes.jobUuid);
    await provisionRetainerChildRowsDirect({
      clientSheetId,
      clientName,
      parentJobUuid: fixedRes.jobUuid,
      childCount: 1,
    });
    await changeRetainerMonthlyAmountDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      jobUuid: fixedRes.jobUuid,
      changeMonth: 6,
      changeYear: 2025,
      newMonthlyAmount: 4800,
      isAdmin: true,
      userEmail: "admin@gothrive.uk",
    });
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["confirmed"]);

    // 3. Variable Retainer series + base update + month override
    const varRes = await createVariableRetainerSeriesDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      client: "Var Retainer Co",
      jobName: "Var SEO",
      projectCode: "RET-VAR-1",
      baseRevenue: 2500,
      baseDirectCosts: 400,
      vat: "Yes",
      startDate: "1-Apr-25",
      endDate: "30-Sep-25",
      invoiceSendDay: 5,
      isAdmin: true,
      userEmail: "admin@gothrive.uk",
    });
    assert.equal(varRes.handled, true);
    assert.ok(varRes.seriesId || varRes.targetActualJobId);
    await updateVariableRetainerBaseDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      seriesName: "Var SEO",
      retainerSeriesId: varRes.seriesId || null,
      jobUuid: varRes.targetActualJobId || null,
      effectiveMonth: 6,
      effectiveYear: 2025,
      baseRevenue: 3000,
      baseDirectCosts: 500,
      isAdmin: true,
    });
    const { data: varPeriodJobs } = await supabase
      .from("pulse_jobs")
      .select("id")
      .eq("client_id", clientId)
      .eq("retainer_series_id", varRes.seriesId)
      .limit(1);
    if (varPeriodJobs?.[0]?.id) {
      await updateVariableRetainerMonthDirect({
        clientSheetId,
        masterSheetId,
        clientName,
        jobUuid: varPeriodJobs[0].id,
        revenue: 3333,
        isSysAdmin: true,
      });
    }
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["confirmed"]);

    // 4. Delete Confirmed job -> zero orphan FKs & incremental === cold
    await deleteJobDirect({
      clientSheetId,
      clientName,
      targetTab: "Confirmed",
      jobUuid: confRes.confirmedJobUuid || pipeAdd.jobUuid,
    });
    const { data: orphanInvs } = await supabase
      .from("pulse_job_invoices")
      .select("id")
      .eq("job_id", confRes.confirmedJobUuid || pipeAdd.jobUuid);
    assert.equal((orphanInvs || []).length, 0);
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["confirmed"]);
  });

  it("Track 2C: Cash edits, Tax/VAT/Method switches, Multi-FY rollover, Snapshot Backup->Restore (same & cross-tenant) & Tenant Rename", async () => {
    clearAllCaches();
    memoryCache.clear();
    const clientId = makeSyntheticUuid(780501);
    const clientName = "Method & Backup Tenant";
    const clientSheetId = "sheet-clone-780501";
    const masterSheetId = "master-clone-780501";
    const fix = buildPureRelationalPhase9TenantFixture({ clientId, clientName, clientSheetId, masterSheetId });
    const seed = fix.tables;

    const { supabase } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    await recalculateClientPureRelational({ clientId, clientName, persist: true });

    // 1. Cash edit + cell note
    await saveCashBatch({
      clientName,
      clientSheetId,
      updates: [{ rowKey: "t1_item_7", monthKey: "2025-05", value: 7500 }],
      cellNotes: [{ rowKey: "t1_item_7", monthKey: "2025-05", note: "Cash edit round-trip note" }],
      userEmail: "admin@gothrive.uk",
      isAdmin: true,
      isSysAdmin: true,
    });
    await saveCashCellNote({
      clientName,
      clientSheetId,
      rowKey: "t1_item_7",
      monthKey: "2025-06",
      note: "Second cash note",
      userEmail: "admin@gothrive.uk",
    });
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["cash"]);

    // 2. Method switches: Income + JobCosting + Cash VAT + Transfers (Pot) vs Standard (Rebalance) + Making up CoS + windowOffsetMonths > 0
    await setMakingUpCosTargetDirect({
      clientSheetId,
      clientName,
      targetPct: "50%",
    });
    for (const [idx, patch] of [
      { revenue_or_income_mode: "Income", job_costing_style: "JobCosting", vat_payment_scheme: "Cash", tax_payment_method: "Transfers", making_up_cos_pct: 0.5 },
      { revenue_or_income_mode: "Revenue", job_costing_style: "Standard", vat_payment_scheme: "Accrual", tax_payment_method: "Standard", making_up_cos_pct: 0.35, fy_count: 4, sheet_fy_start_date: "2026-04-01" },
    ].entries()) {
      await supabase.from("tenant_key_info").update(patch).eq("client_id", clientId);
      const { cold } = await assertIncrementalEqualsCold(supabase, clientId, clientName, null);
      if (idx === 1) {
        assert.ok(Number(cold.bridgeOffsetYears) > 0, `Expected bridgeOffsetYears > 0 (windowOffsetMonths >= 12) after rollover, got ${cold.bridgeOffsetYears}`);
      }
    }

    // 3. Snapshot Backup -> Mutate -> Restore (same-tenant) -> Cross-tenant Restore -> Tenant Rename
    const snapRes = await createClientSnapshot({ clientName, label: "Pre-Mutate Snap", createdBy: "Test" });
    assert.ok(snapRes?.id);

    await supabase.from("pulse_jobs").update({ revenue: 99999 }).eq("client_id", clientId).eq("tab_type", "confirmed");
    const restoreSame = await restoreClientSnapshot({
      snapshotId: snapRes.id,
      createPreRestoreBackup: false,
      restoredBy: "Test",
      skipSheetBridgeSync: true,
    });
    assert.ok(restoreSame?.restoredTablesCount > 0);
    const { data: restoredJobs } = await supabase.from("pulse_jobs").select("revenue").eq("client_id", clientId).eq("tab_type", "confirmed");
    assert.ok(restoredJobs.every((j) => Number(j.revenue) !== 99999));
    await assertIncrementalEqualsCold(supabase, clientId, clientName, null);

    // Cross-tenant restore into cloned target client
    const cloneId = makeSyntheticUuid(780502);
    const cloneName = "Cross-Tenant Clone";
    await supabase.from("clients").insert({
      id: cloneId,
      client_name: cloneName,
      normalized_key: "cross_tenant_clone",
      status: "live",
      client_sheet_id: "sheet-clone-780502",
      master_sheet_id: "master-clone-780502",
      metadata: { setupMode: false, pulseLive: true, sheet_bridge_mode: "off" },
    });
    const restoreCross = await restoreClientSnapshot({
      snapshotId: snapRes.id,
      clientNameOverride: cloneName,
      createPreRestoreBackup: false,
      restoredBy: "Test",
      skipSheetBridgeSync: true,
    });
    assert.ok(restoreCross?.restoredTablesCount > 0);
    await assertIncrementalEqualsCold(supabase, cloneId, cloneName, null);

    // Tenant Rename
    const newName = "Renamed Clone Agency";
    const renameRes = await renameTenantClient({
      clientId: cloneId,
      oldClientName: cloneName,
      newClientName: newName,
    });
    assert.equal(renameRes?.newClientName, newName);
    const { data: renamedJobs } = await supabase.from("pulse_jobs").select("client_name").eq("client_id", cloneId);
    assert.ok(renamedJobs.length > 0 && renamedJobs.every((j) => j.client_name === newName));
  });

  it("Track 2D: Multi-tab bidirectional Sheet Bridge round-trip (Confirmed, Salaries, Outgoings, Budget, KeyInfo) preserves formulas/notes/FKs & 1e-9 parity", async () => {
    clearAllCaches();
    memoryCache.clear();
    const clientId = makeSyntheticUuid(780601);
    const clientName = "Multi-Tab Bridge Tenant";
    const clientSheetId = "sheet-clone-780601";
    const fix = buildPureRelationalPhase9TenantFixture({ clientId, clientName, clientSheetId });
    const seed = fix.tables;
    seed.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: {} };
    seed.clients[0].metadata = {
      ...(seed.clients[0].metadata || {}),
      sheet_bridge_mode: "live",
      sheet_bridge_codec_mode: "relational",
      phase9_calc_mode: "pure_relational",
      client_mode: "supabase",
    };

    const { supabase, rawSheets } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    await recalculateClientPureRelational({ clientId, clientName, persist: true });

    // Seed custom formula, cell note, and accounting FK before round-trip to assert zero drops
    const confJobId = seed.pulse_jobs.find((j) => j.tab_type === "confirmed")?.id;
    const invRowId = seed.pulse_job_invoices.find((iv) => iv.job_id === confJobId)?.id;
    const expItemRow = seed.pulse_outgoing_items.find((o) => o.section === "expense");
    const budItemRow = seed.pulse_budget_items.find((b) => b.section === "expense" && b.sheet_row_num === 150) || seed.pulse_budget_items.find((b) => b.section === "expense");
    const acctInvId = makeSyntheticUuid(780699);
    if (invRowId) {
      await supabase.from("accounting_invoices").insert({
        id: acctInvId,
        client_id: clientId,
        client_name: clientName,
        external_app_id: "XERO-INV-PRESERVE-1",
        invoice_number: "INV-P9-1",
        contact_name: "Alpha Ltd",
        status: "AUTHORISED",
        total: 5000,
        sub_total: 5000,
      });
      await supabase.from("pulse_job_invoices").update({
        accounting_invoice_id: acctInvId,
        invoice_ref: "INV-P9-1",
        field_notes: { send_date: "Preserved invoice note" },
        cell_notes: { "2": "Preserved invoice note" },
      }).eq("id", invRowId);
    }
    if (expItemRow?.id) {
      await supabase.from("pulse_outgoing_items").update({
        field_formulas: { "ym:2025-05": "=300+150" },
        custom_formulas: { "7": "=300+150" },
        monthly_ym_amounts: { ...(expItemRow.monthly_ym_amounts || {}), "2025-05": 450 },
        monthly_amounts: { ...(expItemRow.monthly_amounts || {}), "7": 450 },
        field_notes: { "ym:2025-05": "Preserved expense note" },
        cell_notes: { "7": "Preserved expense note" },
      }).eq("id", expItemRow.id);
    }
    if (budItemRow?.id) {
      await supabase.from("pulse_budget_items").update({
        sheet_row_num: 150,
        sort_order: 150,
        field_formulas: { "ym:2025-05": "=100+200" },
        custom_formulas: { "7": "=100+200" },
        monthly_ym_values: { ...(budItemRow.monthly_ym_values || {}), "2025-05": 300 },
        monthly_values: { ...(budItemRow.monthly_values || {}), "7": 300 },
        field_notes: { "ym:2025-05": "Preserved budget note" },
        cell_notes: { "7": "Preserved budget note" },
      }).eq("id", budItemRow.id);
    }

    const bridgedTabs = [
      "Confirmed", "Pipeline", "Outgoings", "OutgNotes", "Salaries",
      "Budget", "NBtoFind", "KeyInfo", "Performance", "Dashboard", "GPbyPL", "VAT", "Cash",
    ];
    const initProj = await projectRelationalTabsForBridge(
      { clientId, clientName, clientSheetId },
      bridgedTabs,
      { includeNotes: true, valuesOnly: false, bypassCache: true }
    );
    const seedGrids = {};
    const bookSheets = bridgedTabs.map((t, idx) => {
      const vals = (initProj[t]?.values_grid || []).map((r) => [...r]);
      const forms = (initProj[t]?.formulas_grid || initProj[t]?.values_grid || []).map((r) => [...r]);
      const notes = { ...(initProj[t]?.notes_grid || {}) };
      seedGrids[t] = { values: vals, formulas: forms, notes };
      return {
        properties: { sheetId: 300 + idx, title: t, gridProperties: { rowCount: 600, columnCount: 120 } },
        values: vals,
        formulas: forms,
        notes,
      };
    });
    rawSheets.__setBook(clientSheetId, { properties: { title: clientName }, sheets: bookSheets });
    await seedSheetBridgeBaselineFromSheetSeed({ clientId, clientName, clientSheetId }, seedGrids);

    // 1. Sheet-side edits across Confirmed (rev AG3), Salaries (role B4 & salary C4), Outgoings/Expenses (expense G126), Budget (G150); KeyInfo outbound from DB
    const contrItemRow = seed.pulse_outgoing_items.find((o) => o.section === "contractor" && Number(o.sheet_row_num) === 13);
    await rawSheets.spreadsheets.values.batchUpdate({
      spreadsheetId: clientSheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: [
          { range: "Confirmed!AG3", values: [[12500]] },
          { range: "Salaries!B4:C4", values: [["Principal", 72000]] },
          { range: "Outgoings!G126", values: [[640]] },
          ...(contrItemRow ? [{ range: "Outgoings!B13", values: [["No"]] }] : []),
        ],
      },
    });
    // DB-side edit on Budget & KeyInfo outbound (KeyInfo is outbound-only by design)
    await Promise.all([
      supabase.from("pulse_budget_items").update({
        name: "DB Budget Updated",
        raw_scalars: { "0": "DB Budget Updated" },
        monthly_ym_values: { "2025-04": 910, "2025-05": 300 },
        monthly_values: { "6": 910, "7": 300 },
        updated_at: new Date().toISOString(),
      }).eq("id", budItemRow.id),
      supabase.from("tenant_key_info").update({ crm_tool: "Pipedrive", updated_at: new Date().toISOString() }).eq("client_id", clientId),
    ]);

    const syncRes = await checkAndSyncClientSheetBridge(clientName, { direction: "both", force: true });
    assert.ok(!syncRes.skipped && !syncRes.error, `Bridge round-trip error: ${JSON.stringify(syncRes)}`);

    // Verify all 4 inbound edits persisted in DB + KeyInfo/Budget pushed outbound + zero dropped notes/formulas/FKs + incremental===cold to 1e-9
    const [{ data: dbJobs }, { data: dbEmps }, { data: dbOut }, { data: dbContr }, { data: dbBud }, { data: dbInvs }, kiSheetQ8, budSheetG150] = await Promise.all([
      supabase.from("pulse_jobs").select("revenue").eq("client_id", clientId).eq("tab_type", "confirmed"),
      supabase.from("pulse_employees").select("role_title, fte_salary").eq("client_id", clientId),
      supabase.from("pulse_outgoing_items").select("monthly_ym_amounts, field_formulas, field_notes").eq("client_id", clientId).eq("section", "expense"),
      supabase.from("pulse_outgoing_items").select("vat_applicable").eq("client_id", clientId).eq("section", "contractor"),
      supabase.from("pulse_budget_items").select("monthly_ym_values, field_formulas, field_notes").eq("id", budItemRow.id),
      supabase.from("pulse_job_invoices").select("accounting_invoice_id, invoice_ref, field_notes").eq("id", invRowId),
      rawSheets.spreadsheets.values.get({ spreadsheetId: clientSheetId, range: "KeyInfo!Q8", valueRenderOption: "FORMATTED_VALUE" }),
      rawSheets.spreadsheets.values.get({ spreadsheetId: clientSheetId, range: "Budget!G150", valueRenderOption: "UNFORMATTED_VALUE" }),
    ]);
    assert.equal(Number(dbJobs[0]?.revenue), 12500);
    assert.equal(dbEmps[0]?.role_title, "Principal");
    assert.equal(Number(dbEmps[0]?.fte_salary), 72000);
    assert.equal(Number(dbOut[0]?.monthly_ym_amounts?.["2025-04"]), 640);
    assert.equal(dbOut[0]?.field_formulas?.["ym:2025-05"], "=300+150");
    assert.equal(dbOut[0]?.field_notes?.["ym:2025-05"], "Preserved expense note");
    if (contrItemRow) {
      assert.equal(dbContr[0]?.vat_applicable, "No");
    }
    assert.equal(Number(dbBud[0]?.monthly_ym_values?.["2025-04"]), 910);
    assert.equal(Number(budSheetG150?.data?.values?.[0]?.[0]), 910);
    assert.equal(dbBud[0]?.field_formulas?.["ym:2025-05"], "=100+200");
    assert.equal(dbBud[0]?.field_notes?.["ym:2025-05"], "Preserved budget note");
    assert.equal(dbInvs[0]?.accounting_invoice_id, acctInvId);
    assert.equal(dbInvs[0]?.invoice_ref, "INV-P9-1");
    assert.equal(dbInvs[0]?.field_notes?.send_date, "Preserved invoice note");
    assert.equal(kiSheetQ8?.data?.values?.[0]?.[0], "Pipedrive");

    const budSheetA = await rawSheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: "Budget!A149:A160",
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const flatBud = (budSheetA?.data?.values || []).flat().map(String);
    assert.ok(flatBud.some((v) => v.includes("DB Budget Updated")));

    await assertIncrementalEqualsCold(supabase, clientId, clientName, null);
  });

  it("Fix7: Budget Row 142 (making_up_cos) projects fresh budget_rollups.rows['141'] values instead of stale monthly_values while preserving formula", async () => {
    clearAllCaches();
    const clientId = makeSyntheticUuid(780303);
    const clientName = "Cloned MakingUpCos Tenant";
    const clientSheetId = "sheet-clone-780303";
    const fix = buildPureRelationalPhase9TenantFixture({
      clientId,
      clientName,
      clientSheetId,
    });
    const seed = fix.tables;
    const mukFormulaG = '=if(KeyInfo!$B$15="Income", if((G$26*$B$142)-G$30-G$113<0,0,(G$26*$B$142)-G$30-G$113), if((G$10*$B$142)-G$18<0,0,(G$10*$B$142)-G$18))';
    seed.pulse_budget_items.push({
      id: makeSyntheticUuid(780342),
      client_id: clientId,
      client_name: clientName,
      section: "making_up_cos",
      sheet_row_num: 142,
      sort_order: 142,
      name: "Making up CoS",
      making_up_cos_pct: 0.5,
      monthly_values: { "6": 9999, "7": 8888 },
      monthly_ym_values: {},
      custom_formulas: { "6": mukFormulaG },
      field_formulas: {},
      raw_scalars: { 0: "Making up CoS", 1: 0.5, 4: 1 },
      cell_notes: {},
    });
    seed.pulse_nb_to_find[0].budget_rollups = {
      rowCount: 260,
      rows: {
        "141": { "0": "Making up CoS", "1": 0.5, "4": 1, "6": 1234.56, "7": 2345.67, "19": 3580.23 },
      },
    };

    resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });

    const projBoth = await projectRelationalTabsForBridge(
      { clientId, clientName, clientSheetId },
      ["Budget"],
      { includeNotes: false, valuesOnly: false, bypassCache: true }
    );
    assert.equal(projBoth.Budget.values_grid[141]?.[6], 1234.56);
    assert.equal(projBoth.Budget.values_grid[141]?.[7], 2345.67);
    assert.equal(projBoth.Budget.formulas_grid[141]?.[6], mukFormulaG);

    const projValuesOnly = await projectRelationalTabsForBridge(
      { clientId, clientName, clientSheetId },
      ["Budget"],
      { includeNotes: false, valuesOnly: true, bypassCache: true }
    );
    assert.equal(projValuesOnly.Budget.values_grid[141]?.[6], 1234.56);
    assert.equal(projValuesOnly.Budget.values_grid[141]?.[7], 2345.67);
  });
});
