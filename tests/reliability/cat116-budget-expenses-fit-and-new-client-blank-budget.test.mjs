import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const { seedNewClientTemplatesToSupabase } = await import("../../services/masterEngineAdminService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { getClientViewData } = await import("../../services/viewsService.js");
const { pullBudgetSetupData } = await import("../../services/budgetSetupService.js");
const {
  addBudgetSalaryEmployee,
  addBudgetContractor,
  addBudgetExpenseCategory,
} = await import("../../services/budgetPmaService.js");
const { projectRelationalTabForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const {
  computeThreeWayTabMerge,
  isCellInEditableBridgePosition,
  pushSupabaseClientToSheet,
} = await import("../../services/clientSheetBridgeService.js");
const { parseBudgetTabToItems } = await import("../../services/relationalInputsService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateTenantKeyInfoCache();
  invalidateClientYmLookupsCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
}

function extractExpBlockVars(cssText, blockRegex) {
  const m = cssText.match(blockRegex);
  assert.ok(m, `Expected CSS block matching ${blockRegex}`);
  const vars = {};
  for (const vm of m[0].matchAll(/--(exp-[a-z-]+)\s*:\s*([0-9.]+)px/g)) {
    vars[vm[1]] = Number(vm[2]);
  }
  return vars;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. PMA BUDGET "OTHER EXPENSES" TABLE DESKTOP WIDTH FIT
// ─────────────────────────────────────────────────────────────────────────────
test("Cat116-1: PMA BudgetView 'Other expenses' table fits within desktop screen widths without horizontal scroll", () => {
  const budgetViewSrc = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));

  assert.ok(budgetViewSrc.includes('className="budget-expenses-table"'), "Other expenses table must carry .budget-expenses-table class");
  assert.ok(budgetViewSrc.includes('tableLayout: "fixed"'), "Other expenses table must use fixed table layout");
  assert.ok(budgetViewSrc.includes('minWidth: "940px"'), "Other expenses table minWidth must allow compact desktop viewports");
  assert.ok(budgetViewSrc.includes("compactVarPrefix=\"exp\"") || budgetViewSrc.includes('compactVarPrefix="exp"'), "EditableGridCell must receive compactVarPrefix='exp'");
  assert.ok(budgetViewSrc.includes("truncateFullWidth={true}"), "Expense category cell must truncate using full column width");
  assert.ok(budgetViewSrc.includes("truncateFullWidth = false"), "EditableGridCell must keep Salaries default truncateFullWidth=false");
  assert.ok(budgetViewSrc.includes("--sal-name-max-w: 110px"), "Salaries table CSS variables must remain intact");
  assert.ok(budgetViewSrc.includes('data-testid={`budget-exp-grip-${sheetRow}`}'), "Expense drag grip test anchor preserved");
  assert.ok(budgetViewSrc.includes('testId: "budget-exp-total-delivery"'), "Expense delivery total test anchor preserved");
  assert.ok(budgetViewSrc.includes('testId: "budget-exp-total-nondelivery"'), "Expense non-delivery total test anchor preserved");
  assert.ok(budgetViewSrc.includes("equivVal > 0"), "salaryRows must ignore blank/0 salary strings without a name");

  const expCssSlice = budgetViewSrc.slice(budgetViewSrc.indexOf(".budget-expenses-table {"));
  const baseVars = extractExpBlockVars(expCssSlice, /\.budget-expenses-table\s*\{[\s\S]*?\}/);
  const bp1440 = extractExpBlockVars(expCssSlice, /@media\s*\(max-width:\s*1440px\)\s*\{[\s\S]*?\.budget-expenses-table\s*\{[\s\S]*?\}/);
  const bp1320 = extractExpBlockVars(expCssSlice, /@media\s*\(max-width:\s*1320px\)\s*\{[\s\S]*?\.budget-expenses-table\s*\{[\s\S]*?\}/);
  const bp1180 = extractExpBlockVars(expCssSlice, /@media\s*\(max-width:\s*1180px\)\s*\{[\s\S]*?\.budget-expenses-table\s*\{[\s\S]*?\}/);

  const fixedSum = (v) =>
    v["exp-grip-w"] + v["exp-del-w"] + 12 * v["exp-month-w"] + v["exp-total-w"] + v["exp-actions-w"];

  // .pma-page-container inner card width = min(viewport, 1440) - 64px padding - 2px card border
  const scenarios = [
    { label: "1920px", innerCardWidth: 1440 - 64 - 2, vars: baseVars, minCatWidth: 220 },
    { label: "1440px", innerCardWidth: 1440 - 64 - 2, vars: bp1440, minCatWidth: 220 },
    { label: "1366px", innerCardWidth: 1366 - 64 - 2, vars: bp1440, minCatWidth: 220 },
    { label: "1280px", innerCardWidth: 1280 - 64 - 2, vars: bp1320, minCatWidth: 220 },
    { label: "1024px", innerCardWidth: 1024 - 64 - 2, vars: bp1180, minCatWidth: 120 },
  ];

  for (const sc of scenarios) {
    const fixedW = fixedSum(sc.vars);
    const remainingCategoryW = sc.innerCardWidth - fixedW;
    assert.ok(
      remainingCategoryW >= sc.minCatWidth,
      `${sc.label}: fixed columns (${fixedW}px) leave ${remainingCategoryW}px for Expense category inside ${sc.innerCardWidth}px (expected >= ${sc.minCatWidth}px)`
    );
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. BRAND-NEW CLIENT INITIAL BUDGET IS EMPTY ACROSS ALL FYS (0 SALARIES/CONTRACTORS/EXPENSES)
// ─────────────────────────────────────────────────────────────────────────────
test("Cat116-2: Brand-new client initial budget has zero employees, contractors, or expenses across FY1, FY2, and FY3", async () => {
  clearAllCaches();
  const clientId = makeSyntheticUuid(116001);
  const clientName = "Cat116 Blank Budget Client";
  const normalizedKey = "cat116_blank_budget_client";
  const clientSheetId = `sb-client-${normalizedKey}`;
  const masterSheetId = `sb-master-${normalizedKey}`;

  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: clientName,
          normalized_key: normalizedKey,
          status: "live",
          client_sheet_id: clientSheetId,
          master_sheet_id: masterSheetId,
          metadata: {},
        },
      ],
      system_config: [],
    },
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({ method: "*", error: new Error("Google Sheets must not be called for pure relational onboarding") });

  const seedRes = await seedNewClientTemplatesToSupabase(null, {
    clientId,
    clientName,
    normalizedKey,
    fyStartDate: "1-Apr-2026",
    createClientGoogleSheet: false,
  });
  assert.equal(seedRes.success, true);

  await recalculateClientPureRelational({ clientId, clientName, persist: true });

  const seededBudgetItems = supabase.__getRows("pulse_budget_items").filter((r) => r.client_id === clientId);
  assert.equal(seededBudgetItems.length, 0, "Brand-new client must have 0 pulse_budget_items rows");

  const nbRow = supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === clientId);
  assert.equal(nbRow?.budget_rollups?.perFyListsEnabled, true, "New client must initialize perFyListsEnabled=true");

  const view = await getClientViewData({
    clientSheetId,
    masterSheetId,
    tab: "budget",
    bypassCache: true,
  });
  assert.equal(view.perFyListsEnabled, true, "Budget view must report perFyListsEnabled=true for new client");

  const m = view.matrix || [];
  const hasAnyCellInCols = (row, cols) =>
    cols.some((c) => {
      const v = row?.[c]?.v;
      return v !== undefined && v !== null && String(v).trim() !== "" && String(v).trim() !== "0" && String(v).trim() !== "£0";
    });

  // Check all 3 FYs in matrix (FY1: cols 0..17, FY2: cols 20..32 & 67..71, FY3: cols 35..47 & 72..76)
  const fyColChecks = [
    [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
    [20, 67, 68, 69, 70, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32],
    [35, 72, 73, 74, 75, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47],
  ];
  for (let fyIdx = 0; fyIdx < 3; fyIdx++) {
    const cols = fyColChecks[fyIdx];
    for (let r = 58; r <= 112; r++) {
      assert.equal(hasAnyCellInCols(m[r - 1], cols), false, `Salary row ${r} must be empty in FY${fyIdx + 1}`);
    }
    for (let r = 126; r <= 140; r++) {
      assert.equal(hasAnyCellInCols(m[r - 1], cols), false, `Contractor row ${r} must be empty in FY${fyIdx + 1}`);
    }
    for (let r = 149; r <= 251; r++) {
      assert.equal(hasAnyCellInCols(m[r - 1], cols), false, `Expense row ${r} must be empty in FY${fyIdx + 1}`);
    }
  }

  const setupSeed = await pullBudgetSetupData({ clientName, masterSheetId });
  assert.equal(setupSeed.salaryRows.length, 0);
  assert.equal(setupSeed.contractorRows.length, 0);
  assert.equal(setupSeed.expenseRows.length, 0);

  // Adding items to FY1 must keep FY2 and FY3 empty
  await addBudgetSalaryEmployee({
    clientName,
    clientSheetId,
    masterSheetId,
    fyIdx: 0,
    fyStartYm: "2026-04",
    name: "FY1 Only Staff",
    equivSalary: 45000,
    startDate: "1-Apr-26",
  });
  await addBudgetContractor({
    clientName,
    clientSheetId,
    masterSheetId,
    fyIdx: 0,
    fyStartYm: "2026-04",
    name: "FY1 Only Contractor",
  });
  await addBudgetExpenseCategory({
    clientName,
    clientSheetId,
    masterSheetId,
    fyIdx: 0,
    fyStartYm: "2026-04",
    category: "FY1 Only Software",
  });

  const allBudItems = supabase.__getRows("pulse_budget_items").filter((r) => r.client_id === clientId);
  assert.equal(allBudItems.length, 3);
  assert.ok(allBudItems.every((r) => r.fy_start_ym === "2026-04"), "All added FY1 items remain isolated to FY1 (2026-04)");
  assert.equal(rawSheets.__calls.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. PAIRED CLIENT SHEET BRIDGE CLEARS TEMPLATE PLACEHOLDERS & PARSER IGNORES R141 LABEL
// ─────────────────────────────────────────────────────────────────────────────
test("Cat116-3: Outbound Bridge clears template Budget placeholders, protects KeyInfo!B1, and parseBudgetTabToItems skips Des. CoS % row 141", async () => {
  clearAllCaches();
  const adminSrc = readRel("services/masterEngineAdminService.js");
  assert.ok(
    adminSrc.includes("await pushSupabaseClientToSheet(clientName);"),
    "seedNewClientTemplatesToSupabase must pass clientName string to pushSupabaseClientToSheet"
  );

  // KeyInfo!B1 (row0=0, col0=1) must be protected from outbound Bridge overwrite
  assert.equal(isCellInEditableBridgePosition("KeyInfo", 0, 1), false, "KeyInfo!B1 must be preserved");

  // pushSupabaseClientToSheet handles both string and object argument without '[object Object]' error
  const clientId = makeSyntheticUuid(116002);
  const clientName = "Cat116 Bridge Sync Client";
  const normalizedKey = "cat116_bridge_sync_client";
  const realSheetId = "1RealClientSheetCat116";
  const masterSheetId = `sb-master-${normalizedKey}`;

  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: clientName,
          normalized_key: normalizedKey,
          status: "live",
          client_sheet_id: realSheetId,
          master_sheet_id: masterSheetId,
          metadata: { sheet_bridge_mode: "live" },
        },
      ],
      system_config: [],
    },
    supabaseOptions: { strictSchema: true },
  });

  await seedNewClientTemplatesToSupabase(null, {
    clientId,
    clientName,
    normalizedKey,
    fyStartDate: "1-Apr-2026",
    createClientGoogleSheet: false,
  });
  await recalculateClientPureRelational({ clientId, clientName, persist: true });

  // Verify pushSupabaseClientToSheet resolves object-style caller cleanly past client lookup
  await assert.rejects(
    () => pushSupabaseClientToSheet({ clientName: "Missing Nonexistent Client" }),
    /Client "Missing Nonexistent Client" not found\./
  );

  const proj = await projectRelationalTabForBridge(
    { clientId, clientName, normalizedKey, clientSheetId: realSheetId, masterSheetId },
    "Budget",
    { includeNotes: true }
  );

  // Simulate a template sheet holding placeholder Employee 1, Contractor 1, Accountancy fees, plus R141 Des. CoS %
  const sheetValues = Array.from({ length: 253 }, () => Array(77).fill(""));
  const sheetFormulas = Array.from({ length: 253 }, () => Array(77).fill(""));
  sheetValues[58][0] = "Employee 1";
  sheetValues[58][1] = 35000;
  sheetValues[58][4] = 1;
  sheetFormulas[58][0] = "Employee 1";
  sheetFormulas[58][1] = 35000;
  sheetFormulas[58][4] = 1;
  sheetFormulas[58][6] = '=if($B59=0,"", if(AND($C59<=G$1,OR($D59>G$1,$D59="")),$F59,""))';
  sheetValues[126][0] = "Contractor 1";
  sheetValues[126][4] = 1;
  sheetValues[126][6] = 500;
  sheetFormulas[126][0] = "Contractor 1";
  sheetFormulas[126][4] = 1;
  sheetFormulas[126][6] = 500;
  sheetValues[140][1] = "Des. CoS %";
  sheetFormulas[140][1] = "Des. CoS %";
  sheetValues[149][0] = "Accountancy fees";
  sheetValues[149][4] = 0;
  sheetValues[149][6] = 250;
  sheetFormulas[149][0] = "Accountancy fees";
  sheetFormulas[149][4] = 0;
  sheetFormulas[149][6] = 250;

  const merge = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues: sheetValues,
    baselineNotes: {},
    sheetValues,
    sheetFormulas,
    sheetNotes: {},
    supaValues: proj.values_grid,
    supaFormulas: proj.formulas_grid,
    supaNotes: proj.notes_grid || {},
    applyOutboundToBaseline: true,
    directRelationalProjection: true,
  });

  const clearedByA1 = new Map(merge.outboundCellChanges.map((c) => [c.cellA1, c]));
  assert.equal(clearedByA1.get("A59")?.to, "", "Template placeholder Employee 1 must be cleared");
  assert.equal(clearedByA1.get("B59")?.to, "", "Template placeholder Employee 1 salary must be cleared");
  assert.equal(clearedByA1.get("A127")?.to, "", "Template placeholder Contractor 1 must be cleared");
  assert.equal(clearedByA1.get("G127")?.to, "", "Template placeholder Contractor 1 monthly must be cleared");
  assert.equal(clearedByA1.get("A150")?.to, "", "Template placeholder Accountancy fees must be cleared");
  assert.equal(clearedByA1.get("G150")?.to, "", "Template placeholder Accountancy fees monthly must be cleared");
  assert.equal(clearedByA1.has("G59"), false, "Blank salary template formula G59 must stay preserved");

  // parseBudgetTabToItems must NOT emit a ghost contractor row for row 141 when B141 is "Des. CoS %"
  const blankSheetValues = Array.from({ length: 253 }, () => Array(77).fill(""));
  const blankSheetFormulas = Array.from({ length: 253 }, () => Array(77).fill(""));
  blankSheetValues[140][1] = "Des. CoS %";
  blankSheetFormulas[140][1] = "Des. CoS %";
  const parsedBlank = parseBudgetTabToItems({
    clientId,
    clientName,
    valuesGrid: blankSheetValues,
    formulasGrid: blankSheetFormulas,
    notesGrid: {},
  });
  assert.equal(
    parsedBlank.some((it) => it.sheet_row_num === 141),
    false,
    "Row 141 with only 'Des. CoS %' label must not create a ghost contractor row"
  );

  // If row 141 actually has a contractor name or amount, it IS parsed
  blankSheetValues[140][0] = "Real Contractor 141";
  blankSheetValues[140][6] = 1200;
  const parsedReal = parseBudgetTabToItems({
    clientId,
    clientName,
    valuesGrid: blankSheetValues,
    formulasGrid: blankSheetFormulas,
    notesGrid: {},
  });
  const real141 = parsedReal.find((it) => it.sheet_row_num === 141);
  assert.ok(real141, "Row 141 with real contractor name/amount must still be parsed");
  assert.equal(real141.name, "Real Contractor 141");
});
