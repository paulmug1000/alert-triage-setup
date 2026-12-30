import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const {
  DEFAULT_PAYROLL_TAX_TABLE,
  extractPayrollTaxTable,
  isBudgetSalaryTemplateFormula,
  parseBudgetDateToSerial,
  formatBudgetDateDMmmYy,
  computeEmployerMonthlyCost,
  resolveEffectiveSalaryForMonth,
  computeSalaryRowMonthValue,
  solveMakingUpCosMonth,
  roundToIncrement,
  normalizeBudgetCategoryName,
  computeBudgetDefaultFyIndex,
  formatCleanFyLabel,
} = await import("../../utils/budgetCalcHelper.js");

const { computeBudgetModel } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { reconstructBridgeInputsTabFromBundle } = await import(
  "../../services/sheetBridge/sheetBridgeTabReconstructor.js"
);
const { projectBudgetItemsToGrid, parseBudgetTabToItems } = await import(
  "../../services/relationalInputsService.js"
);
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import(
  "./fixtures/format-v2-snapshots.mjs"
);
const { invalidateMasterEngineCache, invalidateSheetContextCache } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  healPoisonedSalaryRuleCellsForRow_,
  planBudgetExpenseRowReorder_,
  saveBudgetBatch,
  reorderBudgetExpenseRows,
} = await import("../../services/budgetPmaService.js");
const { buildClientHeaderYmLookups } = await import("../../services/phase8BridgeLayoutService.js");
const {
  BRIDGE_BIDIRECTIONAL_TABS,
  BRIDGE_OUTBOUND_ONLY_TABS,
  computeThreeWayTabMerge,
} = await import("../../services/clientSheetBridgeService.js");
const {
  planOutboundTabProtectionRequests_,
  PULSE_OUTBOUND_PROTECTION_PREFIX,
  PULSE_SERVICE_ACCOUNT_EMAIL,
} = await import("../../services/sheetBridge/sheetBridgeProtectionService.js");

test("Cat45-1: budgetCalcHelper parses dates, formats d-Mmm-yy, rounds, and solves Making up CoS accurately", () => {
  assert.equal(formatBudgetDateDMmmYy("2026-04-01"), "1-Apr-26");
  assert.equal(formatBudgetDateDMmmYy("April 2025"), "1-Apr-25");
  assert.equal(formatBudgetDateDMmmYy("30/09/2026"), "30-Sep-26");
  const ser = parseBudgetDateToSerial("1-Apr-26");
  assert.ok(Number.isInteger(ser) && ser > 45000);
  assert.equal(formatBudgetDateDMmmYy(ser), "1-Apr-26");

  assert.equal(isBudgetSalaryTemplateFormula('=if($B59=0,"", if(AND($C59<=G$1,OR($D59>G$1,$D59="")),$F59,""))'), true);
  assert.equal(isBudgetSalaryTemplateFormula("=SUM(G59:G60)"), false);

  assert.equal(roundToIncrement(124.9, 10), 120);
  assert.equal(roundToIncrement(125.1, 10), 130);
  assert.equal(roundToIncrement(125.1, 50), 150);
  assert.equal(roundToIncrement(125.1, 100), 100);
  assert.equal(roundToIncrement(123.4, 5), 125);
  assert.equal(roundToIncrement(123.6, 1), 124);
  assert.equal(roundToIncrement(123.456, 0), 123.46);
  assert.equal(roundToIncrement(0.001, 10), 0);

  assert.equal(normalizeBudgetCategoryName("  Software   Licences "), "software licences");

  // Making up CoS solver: 0% target strictly returns 0
  const zeroTarget = solveMakingUpCosMonth({
    totalRev10: 50000,
    totalRev26: 50000,
    r113: 10000,
    b142: 0,
    del142: 1,
    isIncome: false,
    isContrDC: true,
    profitShareNone: true,
  });
  assert.equal(zeroTarget.r142, 0);

  // Making up CoS solver: 50% target of £50,000 = £25,000 minus £10,000 staff del = £15,000
  const halfTarget = solveMakingUpCosMonth({
    totalRev10: 50000,
    totalRev26: 50000,
    r113: 10000,
    b142: 0.5,
    del142: 1,
    isIncome: false,
    isContrDC: true,
    profitShareNone: true,
  });
  assert.equal(halfTarget.r142, 15000);
});

test("Cat45-2: Salary increase rules stack chronologically and recalculate Employer NIC + Pension", () => {
  const taxTbl = extractPayrollTaxTable(null);
  assert.deepEqual(taxTbl, DEFAULT_PAYROLL_TAX_TABLE);

  const apr26 = parseBudgetDateToSerial("1-Apr-26");
  const jul26 = parseBudgetDateToSerial("1-Jul-26");
  const oct26 = parseBudgetDateToSerial("1-Oct-26");
  const jan27 = parseBudgetDateToSerial("1-Jan-27");

  const rules = [
    {
      id: "all-1",
      scope: "all",
      excludedEmployeeIds: ["emp-excluded"],
      excludedSheetRows: [59],
      adjustmentType: "pct",
      value: 10,
      effectiveDate: "1-Jul-26",
      enabled: true,
    },
    {
      id: "emp-fixed",
      scope: "employee",
      employeeId: "emp-alice",
      sheetRow: 58,
      adjustmentType: "fixed",
      value: 6000,
      effectiveDate: "1-Oct-26",
      enabled: true,
    },
    {
      id: "emp-target",
      scope: "employee",
      employeeId: "emp-excluded",
      sheetRow: 59,
      adjustmentType: "target_salary",
      value: 72000,
      effectiveDate: "1-Jan-27",
      enabled: true,
    },
  ];

  // Alice base £60,000:
  // - Apr 26: £60,000
  const mApr = resolveEffectiveSalaryForMonth({
    baseEquivSalary: 60000,
    employeeId: "emp-alice",
    sheetRow: 58,
    monthStartSerial: apr26,
    rules,
  });
  assert.equal(mApr.effectiveSalary, 60000);
  assert.equal(mApr.hasIncrease, false);

  // - Jul 26: +10% => £66,000
  const mJul = resolveEffectiveSalaryForMonth({
    baseEquivSalary: 60000,
    employeeId: "emp-alice",
    sheetRow: 58,
    monthStartSerial: jul26,
    rules,
  });
  assert.equal(mJul.effectiveSalary, 66000);
  assert.equal(mJul.hasIncrease, true);

  // - Oct 26: +10% then +£6,000 => £72,000
  const mOct = resolveEffectiveSalaryForMonth({
    baseEquivSalary: 60000,
    employeeId: "emp-alice",
    sheetRow: 58,
    monthStartSerial: oct26,
    rules,
  });
  assert.equal(mOct.effectiveSalary, 72000);

  // Employer monthly cost reflects NIC (15% over £417) + Pension (3% capped at £4189 - £520)
  const expectedAprCost = computeEmployerMonthlyCost(60000, taxTbl);
  const expectedOctCost = computeEmployerMonthlyCost(72000, taxTbl);
  assert.ok(expectedOctCost > expectedAprCost);
  // Check exact formula: £72k/12 = £6,000pm; NIC = (6000-417)*0.15 = 837.45; Pension = (4189-520)*0.03 = 110.07; Total = 6947.52
  assert.equal(Math.round(expectedOctCost * 100) / 100, 6947.52);

  // Bob excluded from company-wide rule, gets target salary in Jan 27
  const bobJul = resolveEffectiveSalaryForMonth({
    baseEquivSalary: 50000,
    employeeId: "emp-excluded",
    sheetRow: 59,
    monthStartSerial: jul26,
    rules,
  });
  assert.equal(bobJul.effectiveSalary, 50000);
  assert.equal(bobJul.hasIncrease, false);

  const bobJan = resolveEffectiveSalaryForMonth({
    baseEquivSalary: 50000,
    employeeId: "emp-excluded",
    sheetRow: 59,
    monthStartSerial: jan27,
    rules,
  });
  assert.equal(bobJan.effectiveSalary, 72000);
  assert.equal(bobJan.hasIncrease, true);

  // Inactive month after end_date returns 0 unless static override
  const endedCalc = computeSalaryRowMonthValue({
    baseEquivSalary: 60000,
    startDate: "1-Apr-26",
    endDate: "30-Sep-26",
    monthStartSerial: oct26,
    taxTable: taxTbl,
    employeeId: "emp-alice",
    sheetRow: 58,
    rules,
  });
  assert.equal(endedCalc.value, 0);
  assert.equal(endedCalc.isActive, false);
});

test("Cat45-3: computeBudgetModel ignores stale cached monthly_values on template formulas and recalculates rules", () => {
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const staleMonthly = {};
  const templateFormulas = {};
  for (let c = 6; c <= 17; c++) {
    staleMonthly[String(c)] = 9999; // stale cached amount when employee previously had a start date in Apr
    templateFormulas[String(c)] = '=if($B58=0,"", if(AND($C58<=G$1,OR($D58>G$1,$D58="")),$F58,""))';
  }
  // Genuine static override in Col H (colIdx 7 = May 26)
  staleMonthly["7"] = 1234.56;
  delete templateFormulas["7"];
  templateFormulas["fg:7"] = "";

  const budgetItems = [
    {
      id: "emp-58",
      section: "salary",
      sheet_row_num: 58,
      name: "Alice",
      equiv_salary: 60000,
      start_date: "1-Jun-26", // Moved start date to Jun 26 (month index 2, col 8)!
      end_date: "",
      delivery_pct: 1,
      monthly_values: staleMonthly,
      custom_formulas: templateFormulas,
    },
  ];

  const salaryIncreaseRules = [
    {
      id: "inc-58",
      scope: "employee",
      employeeId: "emp-58",
      sheetRow: 58,
      adjustmentType: "pct",
      value: 10,
      effectiveDate: "1-Jul-26", // Month index 3 (col 9)
      enabled: true,
    },
  ];

  const res = computeBudgetModel({
    budgetItems,
    nbToFindRow: {},
    tenantKeyInfo: { fy_start_date: "2026-04-01" },
    fyCalendar,
    salaryIncreaseRules,
  });

  const aliceMonths = res.salaryItemMonthlyByRow.get(58);
  assert.ok(Array.isArray(aliceMonths));
  // Apr 26 (index 0): template formula with startDate 1-Jun-26 must be blank "", NOT stale 9999!
  assert.equal(aliceMonths[0], "");
  // May 26 (index 1): explicit static override preserved!
  assert.equal(aliceMonths[1], 1234.56);
  // Jun 26 (index 2): base £60,000 => computeEmployerMonthlyCost(60000)
  const expectedBaseCost = computeEmployerMonthlyCost(60000, DEFAULT_PAYROLL_TAX_TABLE);
  assert.ok(Math.abs(aliceMonths[2] - expectedBaseCost) < 0.01);
  // Jul 26 (index 3): +10% => £66,000 => computeEmployerMonthlyCost(66000)
  const expectedStepCost = computeEmployerMonthlyCost(66000, DEFAULT_PAYROLL_TAX_TABLE);
  assert.ok(Math.abs(aliceMonths[3] - expectedStepCost) < 0.01);

  // Cost/mth Col F tracked cleanly
  assert.ok(Math.abs(res.salaryItemCostPmByRow.get(58) - expectedBaseCost) < 0.01);
  // salaryRuleAppliedCells contains row 58 col 9 (Jul 26)
  assert.ok(
    res.salaryRuleAppliedCells.some((c) => c.rowNum === 58 && c.colIdx === 9 && Math.abs(c.value - Math.round(expectedStepCost * 100) / 100) < 0.01)
  );
});

test("Cat45-4: Sheet Bridge reconstructor & projector cover rows 80-81, 126-127, 138-143 and skip stale salary formula values", () => {
  const sampleItems = [80, 81, 126, 127, 138, 141, 143].map((rn) => ({
    id: `item-${rn}`,
    section: rn <= 112 ? "salary" : "contractor",
    sheet_row_num: rn,
    name: `Row ${rn}`,
    equiv_salary: rn <= 112 ? 48000 : 0,
    start_date: rn <= 112 ? "1-Apr-26" : "",
    end_date: "",
    delivery_pct: 1,
    raw_scalars: { 0: `Row ${rn}`, ...(rn <= 112 ? { 1: 48000, 2: "1-Apr-26" } : {}), 4: "100%" },
    monthly_values: rn <= 112
      ? { 6: 9999 }
      : { 6: 2500 },
    custom_formulas: rn <= 112
      ? { 6: `=if($B${rn}=0,"", if(AND($C${rn}<=G$1,OR($D${rn}>G$1,$D${rn}="")),$F${rn},""))` }
      : {},
  }));

  const recon = reconstructBridgeInputsTabFromBundle(
    {
      rollups: { _budgetRollups: { rowCount: 260, rows: {} } },
      budgetItems: sampleItems,
    },
    "Budget"
  );

  for (const rn of [80, 81, 126, 127, 138, 141, 143]) {
    assert.equal(recon.valuesGrid[rn - 1]?.[0], `Row ${rn}`, `Budget row ${rn} must be reconstructed`);
  }
  // Salary template-formula cell must NOT keep stale 9999 in valuesGrid
  assert.notEqual(recon.valuesGrid[79]?.[6], 9999);
  assert.equal(recon.valuesGrid[125]?.[6], 2500);

  // Also check projectBudgetItemsToGrid skips stale cached template-formula monthly_values
  const projected = projectBudgetItemsToGrid({
    items: sampleItems,
    baseValuesGrid: Array.from({ length: 260 }, () => []),
    baseFormulasGrid: Array.from({ length: 260 }, () => []),
    baseNotesGrid: {},
  });
  assert.notEqual(projected.valuesGrid[79]?.[6], 9999);
  assert.equal(projected.valuesGrid[125]?.[6], 2500);
});

test("Cat45-5: Security, test anchors, and UI invariants on pages/api/pma/budget.js and components/BudgetView.jsx", () => {
  const apiSrc = readRel("pages/api/pma/budget.js");
  assert.ok(apiSrc.includes("resolveLiveSessionUser"), "API must enforce live session");
  assert.ok(apiSrc.includes("canAccessPma"), "API must enforce PMA role access");
  assert.ok(apiSrc.includes("assertTrustedOrigin"), "API must enforce trusted origin");
  assert.ok(apiSrc.includes("isReadOnlySession"), "API must block read-only mutations");
  assert.ok(apiSrc.includes("checkRateLimit"), "API must rate limit");
  assert.ok(apiSrc.includes("assertSetupClientSheetBinding"), "API must enforce dual-sheet client binding");
  assert.ok(apiSrc.includes("canViewSalariesAndDividends"), "API must guard salary actions and rows 58..120");
  assert.ok(apiSrc.includes("sanitizeSpreadsheetTerms"), "API must sanitize non-admin errors");
  assert.ok(apiSrc.includes("add_salary_employee") && apiSrc.includes("delete_salary_employee") && apiSrc.includes("add_contractor"));

  const viewSrc = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  // Existing test anchors preserved
  assert.ok(viewSrc.includes('import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal"'));
  assert.ok(viewSrc.includes("requiresFormulaOverride"));
  assert.ok(viewSrc.includes("confirmFormulaOverride: true"));
  assert.ok(viewSrc.includes("isAdmin={isSysAdmin}"));
  assert.ok(viewSrc.includes("fetchReqSeqRef"));
  assert.ok(viewSrc.includes("if (!isAdmin) return null;"));
  assert.ok(viewSrc.includes("{isAdmin && r.isEditable &&"));
  assert.ok(viewSrc.includes("isAdmin && isEditingCosTarget"));
  assert.ok(viewSrc.includes('invalidateCachedClientData(targetKey, "budget")'));

  // Overhaul & requested refinement UI invariants
  assert.ok(viewSrc.includes("DateInput"), "BudgetView must render calendar DateInput for salary start/end dates");
  assert.ok(viewSrc.includes("formatMoney2"), "BudgetView must format Salaries & Dividends with 2 decimal places");
  assert.ok(viewSrc.includes("PullEmployeesModal") && viewSrc.includes("SalaryIncreasesModal"));
  assert.ok(viewSrc.includes("PullCurrentExpensesModal") && viewSrc.includes("PullPrevFyActualsModal"));
  assert.ok(viewSrc.includes("Copy from actual expenses"), "Expenses pull button must be relabelled");
  assert.ok(viewSrc.includes("No end date"), "Blank employee end date must show clean 'No end date' state");
  assert.ok(viewSrc.includes("Add employee"), "Salaries section must support adding employees");
  assert.ok(viewSrc.includes("delete_salary_employee"), "Salaries section must support deleting employees");
  assert.ok(viewSrc.includes('"#94a3b8"'), "Pipeline and NB revenue rows must be greyed out in main table");
  assert.equal(viewSrc.includes("BudgetCopyExpensesModal"), false, "Copy expenses modal must be removed");
  assert.equal(viewSrc.includes("showEmptySalaries"), false, "Show all empty rows must be removed");
  assert.equal(viewSrc.includes("showEmptyContractors"), false, "Show all empty rows must be removed");
  assert.equal(viewSrc.includes("showEmptyExpenses"), false, "Show all empty rows must be removed");
  assert.equal(viewSrc.includes("salariesOpen"), false, "Sections must not be collapsible");
  assert.equal(viewSrc.includes("contractorsOpen"), false, "Sections must not be collapsible");
  assert.equal(viewSrc.includes("expensesOpen"), false, "Sections must not be collapsible");
  assert.ok(viewSrc.includes("mutationSeqRef") && viewSrc.includes("queueBatchSave"), "BudgetView must use race-free batched saves");
  assert.equal(viewSrc.includes('"50%"'), false, "Making up CoS must not default to 50%");
  assert.equal(formatCleanFyLabel("FY27 total"), "FY27", "formatCleanFyLabel strips lowercase total");
  assert.equal(formatCleanFyLabel("FY26 Total"), "FY26", "formatCleanFyLabel strips Titlecase Total");
  const svcSrc = readRel("services/budgetPmaService.js");
  assert.ok(svcSrc.includes("unlistedWithBudget") && svcSrc.includes("zeroedCount"), "budgetPmaService must compute unlistedWithBudget and zeroedCount");
  assert.ok(apiSrc.includes("zeroUnlistedCategories") && apiSrc.includes("preserveUncheckedNames"), "budget API must forward zeroUnlistedCategories and preserveUncheckedNames");
  assert.ok(
    viewSrc.includes("formatCleanFyLabel") &&
      viewSrc.includes("Total salaries &amp; staff costs") &&
      viewSrc.includes("Total contractors") &&
      viewSrc.includes("Total other expenses - delivery") &&
      viewSrc.includes("Total other expenses - non-delivery") &&
      viewSrc.includes("budget-exp-total-delivery") &&
      viewSrc.includes("budget-exp-total-nondelivery") &&
      viewSrc.includes("bud_exp_del_gtot:") &&
      viewSrc.includes("bud_exp_nondel_gtot:") &&
      viewSrc.includes("1 - parsePct(row[activeMetaCols.delCol]?.v)"),
    "BudgetView must use formatCleanFyLabel and render total rows for salaries, contractors, and delivery/non-delivery expenses"
  );
  assert.ok(
    viewSrc.includes("formatDisplay={formatMoney}") &&
      viewSrc.includes("selectAllOnFocus") &&
      viewSrc.includes("e.currentTarget.value") &&
      viewSrc.includes("effectiveVal"),
    "BudgetView must format Contractors/Expenses with currency symbols, auto-select on focus, and coerce empty expense commits to 0"
  );
  assert.ok(
    svcSrc.includes('section === "expense"') && svcSrc.includes("parseLocaleNumberInput("),
    "budgetPmaService must coerce empty expense cells to 0 and numeric leading-zero strings cleanly"
  );
  const salModSrc = readRel("components/budget/BudgetSalaryModals.jsx");
  assert.ok(
    salModSrc.includes("hasUnsavedDraft") && salModSrc.includes("buildValidatedRuleFromForm"),
    "SalaryIncreasesModal must auto-include valid unsaved form draft rules on save"
  );
  const relInSrc = readRel("services/relationalInputsService.js");
  assert.ok(
    relInSrc.includes("prevBudRollups?.salaryIncreaseRules"),
    "relationalInputsService must preserve salaryIncreaseRules across extractBudgetRollups_ rebuilds"
  );
});

test("Cat45-6: computeBudgetDefaultFyIndex defaults to NEXT FY from month 6 onwards", () => {
  const mkFy = (startYear) => ({
    label: `FY${startYear}`,
    months: Array.from({ length: 12 }, (_, i) => {
      const m0 = (3 + i) % 12; // Apr (3) .. Mar (2)
      const yr = startYear + (3 + i >= 12 ? 1 : 0);
      return { label: `M${i + 1}`, parsed: { year: yr, month: m0 } };
    }),
  });
  const fyConfigs = [mkFy(2026), mkFy(2027), mkFy(2028)];

  // Month 1 (Apr 2026, idx 0, mIdx 0) -> FY1 (0)
  assert.equal(computeBudgetDefaultFyIndex(fyConfigs, new Date(2026, 3, 15)), 0);
  // Month 5 (Aug 2026, idx 0, mIdx 4) -> FY1 (0)
  assert.equal(computeBudgetDefaultFyIndex(fyConfigs, new Date(2026, 7, 15)), 0);
  // Month 6 (Sep 2026, idx 0, mIdx 5) -> NEXT FY = FY2 (1)
  assert.equal(computeBudgetDefaultFyIndex(fyConfigs, new Date(2026, 8, 15)), 1);
  // Month 9 (Dec 2026, idx 0, mIdx 8) -> NEXT FY = FY2 (1)
  assert.equal(computeBudgetDefaultFyIndex(fyConfigs, new Date(2026, 11, 8)), 1);
  // Month 12 (Mar 2027, idx 0, mIdx 11) -> NEXT FY = FY2 (1)
  assert.equal(computeBudgetDefaultFyIndex(fyConfigs, new Date(2027, 2, 10)), 1);
  // Month 5 of FY2 (Aug 2027, idx 1, mIdx 4) -> FY2 (1)
  assert.equal(computeBudgetDefaultFyIndex(fyConfigs, new Date(2027, 7, 10)), 1);
  // Month 6 of FY2 (Sep 2027, idx 1, mIdx 5) -> FY3 (2)
  assert.equal(computeBudgetDefaultFyIndex(fyConfigs, new Date(2027, 8, 10)), 2);
  // Month 8 of final FY3 (Nov 2028, idx 2, mIdx 7) -> clamped at final FY3 (2)
  assert.equal(computeBudgetDefaultFyIndex(fyConfigs, new Date(2028, 10, 10)), 2);
});

test("Cat45-7: salary rule Sheet Bridge formula projection, inbound guard, stacked increases, and self-healing", () => {
  // 1) Stacked salary rules: base £50k, +£12k on 1-Feb-27, +£36k on 1-May-27, 25% delivery / 75% non-delivery
  const fyCalendar = computeFyCalendar("2025-01-01", { fyCount: 3 }); // FY1=2025 (cols 6..17), FY2=2026 (21..32), FY3=2027 (36..47)
  const peterCustomFormulas = {};
  for (let c = 6; c <= 17; c++) peterCustomFormulas[String(c)] = '=if($B59=0,"", if(AND($C59<=G$1,OR($D59>G$1,$D59="")),$F59,""))';
  for (let c = 21; c <= 32; c++) peterCustomFormulas[String(c)] = '=if($B59=0,"", if(AND($C59<=V$1,OR($D59>V$1,$D59="")),$F59,""))';
  for (let c = 36; c <= 47; c++) {
    // Wrap Feb-Apr (cols 37..39) as template-compatible rule formula as Sheet Bridge projector now emits
    const valOrRef = c >= 37 ? 5989.19 : "$F59";
    peterCustomFormulas[String(c)] = `=if($B59=0,"", if(AND($C59<=AL$1,OR($D59>AL$1,$D59="")),${valOrRef},""))`;
  }
  assert.ok(isBudgetSalaryTemplateFormula(peterCustomFormulas["39"]));

  const budgetItems = [
    {
      id: "emp-peter",
      section: "salary",
      sheet_row_num: 59,
      name: "Peter Barker",
      equiv_salary: 50000,
      start_date: "1-Jan-25",
      end_date: "",
      delivery_pct: 0.25,
      monthly_values: { 39: 5989.19, 40: 5989.19 }, // stale rule values beside template formula must be ignored
      custom_formulas: peterCustomFormulas,
    },
  ];

  const rules = [
    {
      id: "rule-feb",
      scope: "employee",
      employeeId: "emp-peter",
      sheetRow: 59,
      adjustmentType: "fixed",
      value: 12000,
      effectiveDate: "1-Feb-27",
      enabled: true,
      sortOrder: 0,
    },
    {
      id: "rule-may",
      scope: "employee",
      employeeId: "emp-peter",
      sheetRow: 59,
      adjustmentType: "fixed",
      value: 36000,
      effectiveDate: "1-May-27",
      enabled: true,
      sortOrder: 1,
    },
  ];

  const calc = computeBudgetModel({
    budgetItems,
    nbToFindRow: {},
    tenantKeyInfo: { fy_start_date: "2025-01-01" },
    fyCalendar,
    salaryIncreaseRules: rules,
  });

  const peterMonths = calc.salaryItemMonthlyByRow.get(59);
  const febCost = computeEmployerMonthlyCost(62000, DEFAULT_PAYROLL_TAX_TABLE);
  const mayCost = computeEmployerMonthlyCost(98000, DEFAULT_PAYROLL_TAX_TABLE);
  assert.ok(Math.abs(peterMonths[25] - febCost) < 0.01, "Feb 2027 reflects £62k effective salary");
  assert.ok(Math.abs(peterMonths[28] - mayCost) < 0.01, "May 2027 reflects stacked £98k effective salary");
  // Non-delivery total row (75% of Peter) steps from Feb to May
  const nonDelFeb = calc.rows.R114[25];
  const nonDelMay = calc.rows.R114[28];
  assert.ok(Math.abs(nonDelFeb - febCost * 0.75) < 0.02);
  assert.ok(Math.abs(nonDelMay - mayCost * 0.75) < 0.02);

  // 2) Inbound Bridge parser does not poison unformula'd _salaryRuleCells into fg:<c>="",
  //    while preserving genuine manual static overrides (7777) and existing fg:<c>="".
  const valuesGrid = Array.from({ length: 120 }, () => []);
  const formulasGrid = Array.from({ length: 120 }, () => []);
  valuesGrid[58][0] = "Peter Barker";
  valuesGrid[58][1] = 50000;
  valuesGrid[58][2] = "1-Jan-25";
  valuesGrid[58][4] = 0.25;
  valuesGrid[58][37] = 5989.19; // Col 37 (AL) unformula'd Bridge value matching _salaryRuleCells
  formulasGrid[58][37] = "";
  valuesGrid[58][38] = 7777; // Col 38 (AM) genuine manual override
  formulasGrid[58][38] = "";
  valuesGrid[58][39] = 5989.19; // Col 39 (AN) already flagged fg:39="" in existingSalaryByRow
  formulasGrid[58][39] = "";

  const existingSalaryByRow = new Map([
    [59, { sheet_row_num: 59, custom_formulas: { "fg:39": "" } }],
  ]);

  const parsed = parseBudgetTabToItems({
    clientId: "cid-1",
    clientName: "Orinoco",
    valuesGrid,
    formulasGrid,
    notesGrid: {},
    salaryRuleCells: { "59:37": 5989.19, "59:39": 5989.19 },
    existingSalaryByRow,
  });
  const peterParsed = parsed.find((it) => it.sheet_row_num === 59);
  assert.ok(peterParsed);
  assert.equal(peterParsed.custom_formulas["fg:37"], undefined, "Rule-matched Bridge cell must NOT get fg:37=''");
  assert.ok(
    isBudgetSalaryTemplateFormula(peterParsed.custom_formulas["37"]),
    "Rule-matched Bridge cell retains template-compatible formula"
  );
  assert.equal(peterParsed.custom_formulas["fg:38"], "", "Genuine manual override 7777 must stay fg:38=''");
  assert.equal(peterParsed.custom_formulas["fg:39"], "", "Pre-existing manual override stays intact on inbound parse");

  // 3) Live runtime test of healPoisonedSalaryRuleCellsForRow_ with real Map-based ymLookup
  const headerRow0 = {};
  for (let m = 0; m < 12; m++) {
    headerRow0[String(6 + m)] = `2025-${String(m + 1).padStart(2, "0")}-01`;
    headerRow0[String(21 + m)] = `2026-${String(m + 1).padStart(2, "0")}-01`;
    headerRow0[String(36 + m)] = `2027-${String(m + 1).padStart(2, "0")}-01`;
  }
  const ymLookup = buildClientHeaderYmLookups({
    rollups: { _budgetRollups: { rows: { 0: headerRow0 } } },
  }).Budget;
  assert.ok(ymLookup.colToYm instanceof Map && ymLookup.ymToCol instanceof Map);

  const poisonedPeterRow = {
    id: "emp-peter",
    section: "salary",
    sheet_row_num: 59,
    name: "Peter Barker",
    equiv_salary: 50000,
    start_date: "1-Jan-25",
    end_date: "",
    delivery_pct: 0.25,
    monthly_values: { 39: 5989.19, 40: 5989.19, 41: 7777 },
    monthly_ym_values: { "2027-04": 5989.19, "2027-05": 5989.19, "2027-06": 7777 },
    custom_formulas: { "fg:39": "", "fg:40": "", "fg:41": "" },
    field_formulas: {},
    field_notes: {},
  };

  const healed = healPoisonedSalaryRuleCellsForRow_({
    row: poisonedPeterRow,
    prevRules: [rules[0]],
    cleanedRules: rules,
    prevRuleCells: { "59:37": 5989.19, "59:38": 5989.19 }, // deliberate omission of 59:39 & 59:40 matching real Orinoco state
    taxTable: DEFAULT_PAYROLL_TAX_TABLE,
    ymLookup,
  });

  assert.ok(healed && healed.patch, "Poisoned Apr/May cells must trigger self-heal patch");
  assert.equal(healed.patch.custom_formulas["fg:39"], undefined, "Poisoned Apr fg:39 cleared");
  assert.equal(healed.patch.custom_formulas["fg:40"], undefined, "Poisoned May fg:40 cleared");
  assert.ok(
    isBudgetSalaryTemplateFormula(healed.patch.custom_formulas["39"]) &&
      /\$F59/.test(healed.patch.custom_formulas["39"]),
    "Apr formula restored to $F59 template"
  );
  assert.ok(
    isBudgetSalaryTemplateFormula(healed.patch.custom_formulas["40"]) &&
      /\$F59/.test(healed.patch.custom_formulas["40"]),
    "May formula restored to $F59 template"
  );
  assert.equal(healed.patch.monthly_values["39"], undefined, "Stale Apr rule value cleared");
  assert.equal(healed.patch.monthly_values["40"], undefined, "Stale May rule value cleared");
  assert.equal(healed.patch.custom_formulas["fg:41"], "", "Genuine manual Jun override kept");
  assert.equal(healed.patch.monthly_values["41"], 7777, "Genuine manual Jun numeric override preserved");
  assert.equal(healed.patch.monthly_ym_values["2027-06"], 7777, "Genuine manual Jun YM override preserved");

  // 4) Projector, bridge service & budgetPmaService source guards
  const projectorSrc = readRel("services/sheetBridge/sheetBridgeProjector.js");
  assert.ok(
    projectorSrc.includes("isBudgetSalaryTemplateFormula") &&
      projectorSrc.includes('if(AND($${startL}${rn}<=${colL}$1,OR($${endL}${rn}>${colL}$1,$${endL}${rn}="")),${numRc},"")'),
    "sheetBridgeProjector must emit template-compatible formulas for _salaryRuleCells"
  );
  const bridgeSrc = readRel("services/clientSheetBridgeService.js");
  assert.ok(
    bridgeSrc.includes("isBudgetSalaryRuleFormulaHeal"),
    "clientSheetBridgeService must heal same-value unformula'd Bridge cells outbound"
  );
  const pmaSrc = readRel("services/budgetPmaService.js");
  assert.ok(
    pmaSrc.includes("healPoisonedSalaryRuleCellsForRow_") && pmaSrc.includes("healedUpdates"),
    "budgetPmaService must self-heal previously poisoned rule overrides before recalculation"
  );
});

test("Cat45-8: Budget tab is outbound-only on Bridge, heals sheet drift outbound, and plans idempotent sheet protections", () => {
  assert.ok(!BRIDGE_BIDIRECTIONAL_TABS.includes("Budget"), "Budget must not be bidirectional");
  assert.deepEqual(
    [...BRIDGE_OUTBOUND_ONLY_TABS].sort(),
    ["Budget", "Cash", "Delivered", "KeyInfo"],
    "Outbound-only Bridge tabs must cover KeyInfo, Delivered, Budget, and Cash"
  );

  // 1) Accidental Sheet edit + note edit on Budget must NEVER sync inbound and must heal outbound to Supabase value
  const baseGrid = Array.from({ length: 160 }, () => []);
  const sheetGrid = Array.from({ length: 160 }, () => []);
  const sheetForm = Array.from({ length: 160 }, () => []);
  const supaGrid = Array.from({ length: 160 }, () => []);
  const supaForm = Array.from({ length: 160 }, () => []);

  baseGrid[150][6] = 500;
  sheetGrid[150][6] = 99999; // accidental direct Sheet edit
  supaGrid[150][6] = 500;

  const mergeRes = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues: baseGrid,
    sheetValues: sheetGrid,
    sheetFormulas: sheetForm,
    supaValues: supaGrid,
    supaFormulas: supaForm,
    baselineNotes: {},
    sheetNotes: { "150:6": "Accidental sheet note" },
    supaNotes: {},
    allowInbound: true,
    directRelationalProjection: true,
  });

  assert.equal(mergeRes.inboundCellChanges.length, 0, "Outbound-only Budget ignores inbound cell edits");
  assert.equal(mergeRes.inboundNoteChanges.length, 0, "Outbound-only Budget ignores inbound note edits");
  assert.ok(
    mergeRes.outboundCellChanges.some((c) => c.row0 === 150 && c.col0 === 6 && c.to === 500),
    "Accidental Sheet value drift on Budget heals outbound back to Supabase value"
  );
  assert.ok(
    mergeRes.outboundNoteChanges.some((n) => n.row0 === 150 && n.col0 === 6 && n.to === ""),
    "Accidental Sheet note drift on Budget heals outbound back to Supabase"
  );

  // 2) Protection planner: existing hard protections on Budget & KeyInfo -> plans ONLY warningOnly overlays (idempotent)
  const sheetsExistingHard = [
    {
      properties: { sheetId: 101, title: "Budget", gridProperties: { rowCount: 1139, columnCount: 67 } },
      protectedRanges: [
        {
          protectedRangeId: 1,
          warningOnly: false,
          range: { sheetId: 101 },
          editors: { users: [PULSE_SERVICE_ACCOUNT_EMAIL, "paul@gothrive.uk"] },
        },
      ],
    },
    {
      properties: { sheetId: 102, title: "KeyInfo", gridProperties: { rowCount: 1012, columnCount: 52 } },
      protectedRanges: [
        {
          protectedRangeId: 2,
          warningOnly: false,
          range: { sheetId: 102 },
          editors: { users: [PULSE_SERVICE_ACCOUNT_EMAIL, "paul@gothrive.uk"] },
        },
      ],
    },
  ];

  const planExisting = planOutboundTabProtectionRequests_(sheetsExistingHard);
  assert.equal(planExisting.requests.length, 3, "Hides unhidden Budget tab + adds missing warningOnly overlays for Budget and KeyInfo");
  const warnReqsExisting = planExisting.requests.filter((r) => r.addProtectedRange);
  const hideReqsExisting = planExisting.requests.filter((r) => r.updateSheetProperties);
  assert.equal(hideReqsExisting.length, 1);
  assert.equal(warnReqsExisting.length, 2);
  assert.ok(
    warnReqsExisting.every(
      (r) =>
        r.addProtectedRange.protectedRange.warningOnly === true &&
        r.addProtectedRange.protectedRange.description.startsWith(PULSE_OUTBOUND_PROTECTION_PREFIX)
    )
  );

  // Re-running after hiding Budget and applying those warnings plans 0 requests
  sheetsExistingHard[0].properties.hidden = true;
  sheetsExistingHard[0].protectedRanges.push(warnReqsExisting[0].addProtectedRange.protectedRange);
  sheetsExistingHard[1].protectedRanges.push(warnReqsExisting[1].addProtectedRange.protectedRange);
  const planExistingAgain = planOutboundTabProtectionRequests_(sheetsExistingHard);
  assert.equal(planExistingAgain.requests.length, 0, "Protection planner is 100% idempotent");

  // 3) Delivered tab (BtB): plans hard sheet lock keeping A5 editable + warningOnly on D81, and is idempotent
  const sheetsDelivered = [
    {
      properties: { sheetId: 201, title: "Delivered", gridProperties: { rowCount: 95, columnCount: 20 } },
      protectedRanges: [],
    },
  ];
  const planDel = planOutboundTabProtectionRequests_(sheetsDelivered);
  assert.equal(planDel.requests.length, 2, "Delivered gets hard sheet lock (except A5) + warning on D81");
  const hardDel = planDel.requests[0].addProtectedRange.protectedRange;
  const warnDel = planDel.requests[1].addProtectedRange.protectedRange;
  assert.equal(hardDel.warningOnly, false);
  assert.deepEqual(hardDel.unprotectedRanges, [
    { sheetId: 201, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 0, endColumnIndex: 1 },
  ]);
  assert.equal(warnDel.warningOnly, true);
  assert.deepEqual(warnDel.range, {
    sheetId: 201,
    startRowIndex: 80,
    endRowIndex: 81,
    startColumnIndex: 3,
    endColumnIndex: 4,
  });

  sheetsDelivered[0].protectedRanges.push(hardDel, warnDel);
  assert.equal(planOutboundTabProtectionRequests_(sheetsDelivered).requests.length, 0);

  // 4) Completely unprotected Budget/KeyInfo adds hide (for Budget) + hard + warning protections
  const planFresh = planOutboundTabProtectionRequests_([
    { properties: { sheetId: 301, title: "Budget", gridProperties: { rowCount: 300, columnCount: 55 } }, protectedRanges: [] },
    { properties: { sheetId: 302, title: "KeyInfo", gridProperties: { rowCount: 300, columnCount: 52 } }, protectedRanges: [] },
  ]);
  assert.equal(planFresh.requests.length, 5, "Unprotected Budget and KeyInfo receive hide (Budget) + hard + warning protections");
  assert.equal(planFresh.requests.filter((r) => r.addProtectedRange).length, 4);
  assert.equal(planFresh.requests.filter((r) => r.updateSheetProperties).length, 1);
});

test("Cat45-9: saveBudgetBatch preserves numeric drag-fill values on expense rows and reorderBudgetExpenseRows repositions safely", async () => {
  // 1) Pure planner checks
  const sampleRows = [150, 151, 152, 154, 155].map((rn) => ({
    id: `exp-${rn}`,
    section: "expense",
    sheet_row_num: rn,
    name: `Cat ${rn}`,
  }));

  // Gap at row 153 preserved, row 150 fixed, 155 moved right after 150 -> [150, 155, 151, 152, 154]
  const planGap = planBudgetExpenseRowReorder_({
    existingRows: sampleRows,
    orderedSheetRows: [150, 155, 151, 152, 154],
  });
  assert.deepEqual(planGap.targetSlots, [150, 151, 152, 154, 155]);
  assert.deepEqual(
    planGap.updates.map((u) => `${u.fromRow}->${u.toRow}`),
    ["155->151", "151->152", "152->154", "154->155"]
  );

  // Filtered subset reorder only swaps those visible slots without disturbing row 151
  const planFiltered = planBudgetExpenseRowReorder_({
    existingRows: sampleRows,
    orderedSheetRows: [152, 150],
  });
  assert.deepEqual(
    planFiltered.updates.map((u) => `${u.fromRow}->${u.toRow}`),
    ["152->150", "150->152"]
  );

  // No-op returns 0 updates
  const planNoop = planBudgetExpenseRowReorder_({
    existingRows: sampleRows,
    orderedSheetRows: [150, 151, 152],
  });
  assert.equal(planNoop.updates.length, 0);

  // Validation guards: out-of-range & duplicates throw
  assert.throws(() => planBudgetExpenseRowReorder_({ existingRows: sampleRows, orderedSheetRows: [59, 150] }));
  assert.throws(() => planBudgetExpenseRowReorder_({ existingRows: sampleRows, orderedSheetRows: [148, 150] }));
  assert.throws(() => planBudgetExpenseRowReorder_({ existingRows: sampleRows, orderedSheetRows: [150, 252] }));
  assert.throws(() => planBudgetExpenseRowReorder_({ existingRows: sampleRows, orderedSheetRows: [150, 150] }));

  // 2) Full saveBudgetBatch numeric drag-fill persistence + live reorderBudgetExpenseRows via offline harness
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(45901),
    clientName: "Client Cat45 Expense Drag & Reorder",
    clientSheetId: "sb-client-cat45-9",
    masterSheetId: "sb-master-cat45-9",
    reconSheetId: "sb-recon-cat45-9",
  });
  const baseBud149 = f.tables.pulse_budget_items.find((r) => Number(r.sheet_row_num) === 149) || {};
  f.tables.pulse_budget_items.push(
    {
      ...baseBud149,
      id: makeSyntheticUuid(45910),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      sort_order: 150,
      sheet_row_num: 150,
      name: "COS - Trustindex.io",
      monthly_values: { 21: 50 },
      monthly_ym_values: { "2026-07": 50 },
      raw_scalars: { 0: "COS - Trustindex.io", 4: "100%" },
      custom_formulas: {},
      field_formulas: {},
    },
    {
      ...baseBud149,
      id: makeSyntheticUuid(45911),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      sort_order: 151,
      sheet_row_num: 151,
      name: "COS - MAKE.COM",
      monthly_values: { 21: 135, 22: 0, 23: 0, 24: 0 },
      monthly_ym_values: { "2026-07": 135, "2026-08": 0, "2026-09": 0, "2026-10": 0 },
      raw_scalars: { 0: "COS - MAKE.COM", 4: "100%" },
      custom_formulas: {},
      field_formulas: {},
    }
  );

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateMasterEngineCache();
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();

  try {
    // 2a) Drag-fill sends numeric JS value `135` across months 22..32 + blank "" -> 0 + explicit 0 -> 0 + currency string "£245.50"
    const updates = [];
    for (let c = 22; c <= 32; c++) {
      updates.push({ sheetRow: 151, colIdx: c, value: 135 });
    }
    updates.push({ sheetRow: 150, colIdx: 22, value: "" });
    updates.push({ sheetRow: 150, colIdx: 23, value: 0 });
    updates.push({ sheetRow: 150, colIdx: 24, value: "£245.50" });

    // 2b) Column header "Paste here" simulation: multi-row numeric paste in a single batch (e.g. col 25)
    updates.push({ sheetRow: 150, colIdx: 25, value: 87.5 });
    updates.push({ sheetRow: 151, colIdx: 25, value: 135 });

    const batchRes = await saveBudgetBatch({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      updates,
    });
    assert.equal(batchRes.success, true);

    const makeRow = h.supabase.__getRows("pulse_budget_items").find((r) => r.id === makeSyntheticUuid(45911));
    for (let c = 21; c <= 32; c++) {
      assert.equal(makeRow?.monthly_values?.[String(c)], 135, `Drag-filled / pasted col ${c} must remain 135 (not coerced to 0)`);
    }
    const trustRow = h.supabase.__getRows("pulse_budget_items").find((r) => r.id === makeSyntheticUuid(45910));
    assert.equal(trustRow?.monthly_values?.["22"], 0, "Blank expense cell still coerces to 0");
    assert.equal(trustRow?.monthly_values?.["23"], 0, "Explicit numeric 0 expense cell stays 0");
    assert.equal(trustRow?.monthly_values?.["24"], 245.5, "Formatted currency string parses cleanly");
    assert.equal(trustRow?.monthly_values?.["25"], 87.5, "Column-header Paste here numeric amount preserved");

    // 2c) Reorder row 151 ("COS - MAKE.COM") above row 150 ("COS - Trustindex.io") and verify amounts remain intact
    const reordered = await reorderBudgetExpenseRows({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      orderedSheetRows: [151, 150],
    });
    assert.equal(reordered.success, true);
    assert.equal(reordered.movedCount, 2);
    const makeAfter = h.supabase.__getRows("pulse_budget_items").find((r) => r.id === makeSyntheticUuid(45911));
    const trustAfter = h.supabase.__getRows("pulse_budget_items").find((r) => r.id === makeSyntheticUuid(45910));
    assert.equal(makeAfter?.sheet_row_num, 150);
    assert.equal(makeAfter?.monthly_values?.["25"], 135);
    assert.equal(trustAfter?.sheet_row_num, 151);
    assert.equal(trustAfter?.monthly_values?.["25"], 87.5);
  } finally {
    resetOfflineHarness();
    invalidateMasterEngineCache();
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();
  }

  // 3) API & UI contract assertions
  const apiSrc = readRel("pages/api/pma/budget.js");
  assert.ok(
    apiSrc.includes('action === "reorder_expense_rows"') && apiSrc.includes("orderedSheetRows.length > 103"),
    "budget.js API must support bounded reorder_expense_rows action"
  );
  const uiSrc = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  assert.ok(
    uiSrc.includes("budget-exp-grip-") &&
      uiSrc.includes('action: "reorder_expense_rows"') &&
      uiSrc.includes("inFlightSavesRef.current > 0"),
    "BudgetView.jsx must render expense drag grips, call reorder_expense_rows, and serialize batch saves"
  );
});
