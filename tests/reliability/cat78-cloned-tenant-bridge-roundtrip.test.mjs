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
    await supabase.from("pulse_budget_items").insert({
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
    });
    await saveBudgetBatch({
      clientName,
      clientSheetId,
      masterSheetId,
      updates: [{ budgetItemUuid: unpinnedBudExpId, monthKey: "2025-05", value: 350 }],
      cellNotes: [{ budgetItemUuid: unpinnedBudExpId, monthKey: "2025-05", note: "Pure UUID budget note" }],
      isSysAdmin: true,
      userEmail: "admin@gothrive.uk",
    });
    await reorderBudgetExpenseRows({
      clientName,
      clientSheetId,
      masterSheetId,
      orderedSheetRows: [addExp2.sheetRow, addExp1.sheetRow],
      userEmail: "admin@gothrive.uk",
    });
    await assertIncrementalEqualsCold(supabase, clientId, clientName, ["budget"]);
    await deleteBudgetExpenseCategory({
      clientName,
      clientSheetId,
      masterSheetId,
      sheetRow: null,
      budgetItemUuid: unpinnedBudExpId,
      userEmail: "admin@gothrive.uk",
    });
    const { data: deletedBudCheck } = await supabase.from("pulse_budget_items").select("id").eq("id", unpinnedBudExpId);
    assert.equal(deletedBudCheck.length, 0);
    await deleteBudgetSalaryEmployee({
      clientName,
      clientSheetId,
      masterSheetId,
      sheetRow: addSalBud.sheetRow,
      userEmail: "admin@gothrive.uk",
    });

    // 4. NBtoFind settings & monthly values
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

    // 2. Method switches: Income + JobCosting + Cash VAT + Transfers (Pot/Rebalance) + Making up CoS + windowOffsetMonths > 0
    for (const patch of [
      { revenue_or_income_mode: "Income", job_costing_style: "JobCosting", vat_payment_scheme: "Cash", tax_payment_method: "Transfers" },
      { revenue_or_income_mode: "Revenue", job_costing_style: "Standard", vat_payment_scheme: "Accrual", tax_payment_method: "Standard", fy_count: 4, sheet_fy_start_date: "2026-04-01" },
    ]) {
      await supabase.from("tenant_key_info").update(patch).eq("client_id", clientId);
      await assertIncrementalEqualsCold(supabase, clientId, clientName, null);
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

    // 1. Sheet-side edits across Confirmed (rev AG3), Salaries (role B4 & salary C4), Outgoings (expense G126); KeyInfo outbound from DB (outbound-only tab)
    await rawSheets.spreadsheets.values.batchUpdate({
      spreadsheetId: clientSheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: [
          { range: "Confirmed!AG3", values: [[12500]] },
          { range: "Salaries!B4:C4", values: [["Principal", 72000]] },
          { range: "Outgoings!G126", values: [[640]] },
        ],
      },
    });
    // DB-side edit on Budget & KeyInfo outbound (KeyInfo is outbound-only by design)
    await Promise.all([
      supabase.from("pulse_budget_items").update({ name: "DB Budget Updated", raw_scalars: { "0": "DB Budget Updated" }, updated_at: new Date().toISOString() }).eq("client_id", clientId),
      supabase.from("tenant_key_info").update({ crm_tool: "Pipedrive", updated_at: new Date().toISOString() }).eq("client_id", clientId),
    ]);

    const syncRes = await checkAndSyncClientSheetBridge(clientName, { direction: "both", force: true });
    assert.ok(!syncRes.skipped && !syncRes.error, `Bridge round-trip error: ${JSON.stringify(syncRes)}`);

    // Verify all 3 inbound edits persisted in DB + KeyInfo/Budget pushed outbound + incremental===cold to 1e-9
    const [{ data: dbJobs }, { data: dbEmps }, { data: dbOut }, kiSheetQ8] = await Promise.all([
      supabase.from("pulse_jobs").select("revenue").eq("client_id", clientId).eq("tab_type", "confirmed"),
      supabase.from("pulse_employees").select("role_title, fte_salary").eq("client_id", clientId),
      supabase.from("pulse_outgoing_items").select("monthly_ym_amounts").eq("client_id", clientId).eq("section", "expense"),
      rawSheets.spreadsheets.values.get({ spreadsheetId: clientSheetId, range: "KeyInfo!Q8", valueRenderOption: "FORMATTED_VALUE" }),
    ]);
    assert.equal(Number(dbJobs[0]?.revenue), 12500);
    assert.equal(dbEmps[0]?.role_title, "Principal");
    assert.equal(Number(dbEmps[0]?.fte_salary), 72000);
    assert.equal(Number(dbOut[0]?.monthly_ym_amounts?.["2025-04"]), 640);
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
});
