import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const {
  ONE_OFF_BONUS_NOTE_MARKER,
  stripManagedBonusNoteLines,
  composeBonusCellNote,
  matchBonusNameToEmployees,
  parsePastedBonusTable,
  computeBonusTaxImpactPreview,
} = await import("../../utils/salaryBonusImport.js");

const { computePayrollTaxesForMonthlySalary, computeSalariesRollups } = await import(
  "../../services/calcEngine/salariesCalc.js"
);
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  saveEmployeeDataDirect,
  saveSalaryForecastOverrideDirect,
  saveSalaryActualsBatchDirect,
  syncLiveSalaryIncreaseRulesToEmployees_,
} = await import("../../services/relationalWorkspaceInputsService.js");
const {
  syncEmployeeOneOffBonusesToEmployees_,
  markEmployeeBonusesSettledForMonth_,
  listClientEmployeeBonuses,
  saveEmployeeBonusesBatch,
  updateSingleEmployeeBonus,
  deleteEmployeeBonuses,
} = await import("../../services/employeeBonusesService.js");
const { checkEmployeeBonusesSchemaStatus, invalidateEmployeeBonusesSchemaStatusCache } = await import(
  "../../services/employeeBonusesSchemaStatus.js"
);
const { getSalariesData, invalidateSalariesCache } = await import("../../services/salariesService.js");
const { preloadClientRelationalInputsBundle } = await import("../../services/relationalInputsService.js");
const { reconstructRelationalTabFromBundle } = await import(
  "../../services/sheetBridge/sheetBridgeTabReconstructor.js"
);
const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, loadTenantKeyInfo, computeFyCalendar } = await import(
  "../../services/tenantKeyInfoService.js"
);
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");

const TEST_TAX_TABLE = {
  eeNicPrimaryThreshold: 1048,
  eeNicUel: 4189,
  eeNicRateMain: 0.08,
  eeNicRateAboveUel: 0.02,
  eeNicMaxMain: (4189 - 1048) * 0.08,
  erNicSecondaryThreshold: 417,
  erNicRateAboveSt: 0.15,
  studentLoanThreshold: 2172,
  studentLoanRate: 0.09,
  pensionMinThreshold: 520,
  pensionMaxThreshold: 4189,
  pensionEeRate: 0.05,
  pensionErRate: 0.03,
  payePersonalAllowance: 1047.5,
  payeBasicLimit: 4189.17,
  payeHigherLimit: 10428.33,
  payeBasicRate: 0.2,
  payeHigherRate: 0.4,
  payeAdditionalRate: 0.45,
  payeBasicTaxMax: (4189.17 - 1047.5) * 0.2,
  payeHigherTaxMax: (10428.33 - 4189.17) * 0.4,
  payeTaperStart: 8333.33,
  payeTaperEnd: 10428.33,
  payeTaperRate: 0.5,
  payeTaperMaxReduction: (10428.33 - 8333.33) * 0.5,
};

function makeStrictBonusFixture() {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_cash_adjustments = (f.tables.pulse_cash_adjustments || []).map((row) => ({
    ...row,
    section_key: Number(row.sheet_row_num) >= 43 ? "secondary" : "primary",
  }));
  f.tables.pulse_jobs = (f.tables.pulse_jobs || []).map((job) => ({
    ...job,
    raw_scalars: {},
  }));
  // Add a second employee so we can verify multi-employee delivery/non-delivery splits
  const emp1Id = f.tables.pulse_employees[0].id;
  const emp2Id = makeSyntheticUuid(9902);
  f.tables.pulse_employees.push({
    id: emp2Id,
    client_id: f.clientId,
    client_name: f.clientName,
    sort_order: 5,
    sheet_row_num: 5,
    employee_name: "Bailey Jones",
    role_title: "Designer",
    fte_salary: 36000,
    fte: 1,
    start_date: "1-Apr-2025",
    end_date: "",
    delivery_pct: 1,
    student_loan_plan: "Yes",
    pension_pct: "5%",
    monthly_overrides: {},
    monthly_ym_overrides: {},
    monthly_forecasts: {},
    monthly_ym_forecasts: {},
    monthly_effective: {},
    monthly_ym_effective: {},
    raw_scalars: { "0": "Bailey Jones", "1": "Designer", "2": 36000, "3": 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  // Ensure tax tables are populated on tenant_key_info
  for (const tki of f.tables.tenant_key_info || []) {
    tki.payroll_tax_tables = { "25": TEST_TAX_TABLE, "26": TEST_TAX_TABLE, "27": TEST_TAX_TABLE };
    tki.employment_allowance_eligible = "Yes";
    tki.employment_allowance_amount = 10500;
    tki.paye_cycle = "Monthly";
  }
  f.tables.pulse_employee_bonuses = [];
  f.emp1Id = emp1Id;
  f.emp2Id = emp2Id;
  return f;
}

function setupHarness(fixture, { omitBonusesTable = false } = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateEmployeeBonusesSchemaStatusCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  const seed = { ...fixture.tables };
  if (omitBonusesTable) {
    delete seed.pulse_employee_bonuses;
  }

  return resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: {
      strictSchema: true,
    },
  });
}

test("Cat114-1: parsePastedBonusTable handles Get Better hours+paid table and picks paid over hours", () => {
  const getBetterTsv = [
    "\thours\tpaid",
    "Bailey\t11.4\t171",
    "Matt\t\t0",
    "Charlie\t13\t195",
    "Zoe\t2.5\t37.5",
    "Hannah\t5\t75",
    "Poppy\t7\t105",
    "Alice\t2\t30",
    "Niambh\t1\t15",
    "Kevin\t9.2\t138",
    "Sam\t7.55\t113.25",
    "Justine\t5.35\t80.25",
    "Jagoda\t5.05\t75.75",
    "Karl\t5.05\t75.75",
    "Thomas\t6.7\t100.5",
    "Izzie\t12.9\t193.5",
  ].join("\n");

  const parsed = parsePastedBonusTable(getBetterTsv);
  assert.equal(parsed.isTabular, true);
  assert.equal(parsed.nameColIdx, 0);
  assert.equal(parsed.selectedAmountColIdx, 2, "Should select `paid` (col 2) over `hours` (col 1)");
  assert.equal(parsed.rawRows.length, 15);
  assert.equal(parsed.rawRows[0].rawName, "Bailey");
  assert.equal(parsed.rawRows[0].amount, 171);
  assert.equal(parsed.rawRows[0].note, "11.4 hours");
  assert.equal(parsed.rawRows[1].rawName, "Matt");
  assert.equal(parsed.rawRows[1].amount, 0);

  const totalPaid = parsed.rawRows.reduce((s, r) => s + r.amount, 0);
  assert.equal(Math.round(totalPaid * 100) / 100, 1405.5);
});

test("Cat114-2: matchBonusNameToEmployees resolves full, alias, unique first, ambiguous, and typo names", () => {
  const employees = [
    { id: "e1", employee_name: "Bailey Jones" },
    { id: "e2", employee_name: "Niamh Kelly" },
    { id: "e3", employee_name: "Isabel Smith" },
    { id: "e4", employee_name: "Sam Patel" },
    { id: "e5", employee_name: "Sam Walker" },
  ];
  const aliases = { izzie: "e3" };

  assert.equal(matchBonusNameToEmployees("Bailey Jones", employees, aliases).matchedEmployeeId, "e1");
  assert.equal(matchBonusNameToEmployees("Bailey", employees, aliases).matchedEmployeeId, "e1");
  assert.equal(matchBonusNameToEmployees("Izzie", employees, aliases).matchedEmployeeId, "e3");
  assert.equal(matchBonusNameToEmployees("Niambh", employees, aliases).matchedEmployeeId, "e2");

  const amb = matchBonusNameToEmployees("Sam", employees, aliases);
  assert.equal(amb.matchedEmployeeId, null);
  assert.equal(amb.status, "ambiguous");
  assert.equal(amb.candidates.length, 2);

  const unm = matchBonusNameToEmployees("Jagoda", employees, aliases);
  assert.equal(unm.matchedEmployeeId, null);
  assert.equal(unm.status, "unmatched");
});

test("Cat114-3: computeBonusTaxImpactPreview matches computePayrollTaxesForMonthlySalary 100% verbatim (pensionable)", () => {
  const cases = [
    { base: 3000, existing: 0, bonus: 171, sl: false, pen: true },
    { base: 3000, existing: 100, bonus: 250, sl: true, pen: true },
    { base: 3000, existing: 0, bonus: 500, sl: false, pen: false },
    { base: 8500, existing: 0, bonus: 1000, sl: false, pen: true }, // £100k PA taper zone
  ];

  for (const c of cases) {
    const preview = computeBonusTaxImpactPreview({
      baseSalary: c.base,
      existingBonus: c.existing,
      newBonus: c.bonus,
      hasStudentLoan: c.sl,
      hasPension: c.pen,
      taxTable: TEST_TAX_TABLE,
    });
    const beforeDirect = computePayrollTaxesForMonthlySalary(
      c.base + c.existing,
      { hasStudentLoan: c.sl, hasPension: c.pen },
      TEST_TAX_TABLE
    );
    const afterDirect = computePayrollTaxesForMonthlySalary(
      c.base + c.existing + c.bonus,
      { hasStudentLoan: c.sl, hasPension: c.pen },
      TEST_TAX_TABLE
    );

    assert.equal(preview.deltaErNic, Math.round((afterDirect.er_nic - beforeDirect.er_nic) * 100) / 100);
    assert.equal(preview.deltaErPension, Math.round((afterDirect.er_pension - beforeDirect.er_pension) * 100) / 100);
    assert.equal(preview.deltaPaye, Math.round((afterDirect.paye - beforeDirect.paye) * 100) / 100);
    if (c.pen && c.base + c.existing < TEST_TAX_TABLE.pensionMaxThreshold) {
      assert.ok(preview.deltaErPension > 0, "Bonus must be treated as pensionable when employee has pension");
    } else {
      assert.equal(preview.deltaErPension, 0);
    }
  }
});

test("Cat114-4: End-to-end save, calcEngine rollups, Bridge projection, stacking, and removal", async () => {
  const fixture = makeStrictBonusFixture();
  const { supabase } = setupHarness(fixture);
  const sbCtx = await resolveSupabaseSheetContext({ clientId: fixture.clientId });
  const targetYm = "2025-12";
  const adminUser = { email: "admin@pulsedashboard.co.uk", isAdmin: true };

  // Save initial bonus batch (Alice £1,000 + Bailey £171)
  const saveRes = await saveEmployeeBonusesBatch({
    sbCtx,
    periodYm: targetYm,
    label: "December overtime",
    source: "paste",
    entries: [
      { employeeId: fixture.emp1Id, amount: 1000, note: "Year-end bonus" },
      { employeeId: fixture.emp2Id, amount: 171, note: "11.4 hours" },
    ],
    aliasesToSave: [{ rawName: "Al", employeeId: fixture.emp1Id }],
    sessionUser: adminUser,
  });

  assert.equal(saveRes.success, true);
  assert.equal(saveRes.savedCount, 2);
  assert.equal(saveRes.totalAmount, 1171);

  // Verify alias saved into tenant_key_info
  const tki = await loadTenantKeyInfo(fixture.clientId, { supabase });
  assert.equal(tki.key_info_extra.employeeNameAliases.al, fixture.emp1Id);

  // Verify Salaries read model exposes bonus metadata & does NOT mark default+bonus as manual override
  await invalidateSalariesCache(sbCtx.masterSheetId, sbCtx.clientSheetId);
  const salData = await getSalariesData({
    clientName: fixture.clientName,
    clientSheetId: sbCtx.clientSheetId,
    _forceInputsReadMode: "relational",
  });
  const decMonth = salData.months.find((m) => m.isoMonth === targetYm);
  assert.ok(decMonth, "December 2025 month should exist");
  assert.equal(decMonth.oneOffBonusSummary.totalAmount, 1171);
  assert.equal(decMonth.oneOffBonusSummary.employeeCount, 2);

  const baileyRow = decMonth.employeeAmounts.find((e) => e.employeeUuid === fixture.emp2Id);
  assert.equal(baileyRow.hasOneOffBonus, true);
  assert.equal(baileyRow.bonusAmount, 171);
  assert.equal(baileyRow.bonusBaseSalary, 3000);
  assert.equal(baileyRow.numeric.salary, 3171);
  assert.equal(baileyRow.isManualForecastOverride, false);
  assert.ok(baileyRow.numeric.erPension > 0);

  // Verify pureRelationalCalcEngine + Bridge reconstruction reflect 3171 in Dec 2025 + cell note
  await recalculateClientPureRelational({ clientId: fixture.clientId, persist: true });
  const bundle = await preloadClientRelationalInputsBundle(sbCtx, { includeSalaries: true });
  const salGrid = reconstructRelationalTabFromBundle(bundle, "Salaries");
  // Dec 2025 is month index 8 (Apr..Dec -> 0..8) -> col 11 + 8*7 = 67
  const decCol = 11 + 8 * 7;
  assert.equal(salGrid.valuesGrid[4][decCol], 3171, "Bridge Salaries grid row 5 should show 3171");
  assert.ok(
    String(salGrid.notesGrid[`4:${decCol}`] || "").includes(ONE_OFF_BONUS_NOTE_MARKER),
    "Bridge cell note should contain [One-off bonus]"
  );

  // Verify computeSalariesRollups reflects extra salary & next-month HMRC/pension cashflow
  const fyCal = computeFyCalendar(tki.fy_start_date);
  const { data: empRows } = await supabase.from("pulse_employees").select("*").eq("client_id", fixture.clientId);
  const rollups = computeSalariesRollups({ employees: empRows, tenantKeyInfo: tki, fyCalendar: fyCal });
  assert.equal(rollups.monthlyRollups[8].totals.salary, 6000 + 3171); // Alice (5000+1000) + Bailey (3000+171)
  assert.equal(rollups.monthlyRollups[9].pensionCash, rollups.monthlyRollups[8].totals.ee_pension + rollups.monthlyRollups[8].totals.er_pension);

  // Stack a second bonus for Bailey in the same month
  await saveEmployeeBonusesBatch({
    sbCtx,
    periodYm: targetYm,
    label: "Christmas gift",
    source: "manual",
    entries: [{ employeeId: fixture.emp2Id, amount: 50, note: "Spot" }],
    sessionUser: adminUser,
  });

  const listAfterStack = await listClientEmployeeBonuses({ sbCtx, periodYm: targetYm });
  const baileyBonuses = listAfterStack.bonuses.filter((b) => b.employeeId === fixture.emp2Id);
  assert.equal(baileyBonuses.length, 2);

  // Edit single bonus (50 -> 100)
  const spotBonus = baileyBonuses.find((b) => b.label === "Christmas gift");
  await updateSingleEmployeeBonus({ sbCtx, bonusId: spotBonus.id, amount: 100, sessionUser: adminUser });

  const { data: baileyEmpAfterEdit } = await supabase
    .from("pulse_employees")
    .select("*")
    .eq("id", fixture.emp2Id)
    .single();
  assert.equal(baileyEmpAfterEdit.raw_scalars._forecastOverrideMonths[targetYm].bonusAmount, 271);
  assert.equal(baileyEmpAfterEdit.raw_scalars._forecastOverrideMonths[targetYm].salary, 3271);

  // Delete the initial batch -> Bailey's £100 bonus stays, Alice reverts to pure default forecast
  await deleteEmployeeBonuses({ sbCtx, batchId: saveRes.batchId, sessionUser: adminUser });

  const { data: aliceAfterDel } = await supabase
    .from("pulse_employees")
    .select("*")
    .eq("id", fixture.emp1Id)
    .single();
  assert.equal(aliceAfterDel.raw_scalars._forecastOverrideMonths?.[targetYm], undefined);
  assert.equal(aliceAfterDel.cell_notes?.[String(decCol)], undefined);

  const { data: baileyAfterDel } = await supabase
    .from("pulse_employees")
    .select("*")
    .eq("id", fixture.emp2Id)
    .single();
  assert.equal(baileyAfterDel.raw_scalars._forecastOverrideMonths[targetYm].bonusAmount, 100);
  assert.equal(baileyAfterDel.raw_scalars._forecastOverrideMonths[targetYm].salary, 3100);
});

test("Cat114-5: Composition with planned salary increase rules, manual base overrides, and employee edits", async () => {
  const fixture = makeStrictBonusFixture();
  const { supabase } = setupHarness(fixture);
  const sbCtx = await resolveSupabaseSheetContext({ clientId: fixture.clientId });
  const targetYm = "2025-12";
  const adminUser = { email: "admin@pulsedashboard.co.uk", isAdmin: true };

  // Add a £200 bonus for Bailey (base £3,000 -> £3,200)
  await saveEmployeeBonusesBatch({
    sbCtx,
    periodYm: targetYm,
    label: "Bonus",
    source: "manual",
    entries: [{ employeeId: fixture.emp2Id, amount: 200 }],
    sessionUser: adminUser,
  });

  // Apply a planned salary increase rule (+10% from Dec 2025 -> base becomes £3,300, total £3,500)
  await supabase
    .from("pulse_nb_to_find")
    .update({
      salaries_rollups: {
        salaryIncreaseRules: [
          {
            id: "rule-1",
            scope: "employee",
            employeeId: fixture.emp2Id,
            sheetRow: 5,
            effectiveMonthYm: "2025-12",
            effectiveDate: "1-Dec-25",
            type: "pct",
            value: 10,
            newSalary: 39600,
          },
        ],
      },
    })
    .eq("client_id", fixture.clientId);

  await syncLiveSalaryIncreaseRulesToEmployees_({
    supabase,
    sbCtx,
    rules: [
      {
        id: "rule-1",
        scope: "employee",
        employeeId: fixture.emp2Id,
        sheetRow: 5,
        effectiveMonthYm: "2025-12",
        effectiveDate: "1-Dec-25",
        type: "pct",
        value: 10,
        newSalary: 39600,
      },
    ],
  });

  let { data: baileyEmp } = await supabase.from("pulse_employees").select("*").eq("id", fixture.emp2Id).single();
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].baseSalary, 3300);
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].salary, 3500);

  // Edit employee FTE from 1 -> 0.5 via saveEmployeeDataDirect -> base £1,650 + £200 = £1,850
  await saveEmployeeDataDirect({
    clientSheetId: sbCtx.clientSheetId,
    clientName: fixture.clientName,
    sheetRow: 5,
    employeeUuid: fixture.emp2Id,
    employeeData: {
      name: "Bailey Jones",
      role: "Designer",
      fteSalary: "36000",
      fte: "0.5",
      startDate: "1-Apr-2025",
      endDate: "",
      deliveryPct: "100%",
      studentLoan: "Yes",
      pension: "Yes",
    },
  });

  ({ data: baileyEmp } = await supabase.from("pulse_employees").select("*").eq("id", fixture.emp2Id).single());
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].baseSalary, 1650);
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].salary, 1850);

  // Manual base override to £2,000 -> total becomes £2,200 while preserving bonus
  await saveSalaryForecastOverrideDirect({
    clientSheetId: sbCtx.clientSheetId,
    clientName: fixture.clientName,
    sheetRow: 5,
    employeeUuid: fixture.emp2Id,
    monthKeys: [targetYm],
    salaryAmount: 2000,
    sessionUserEmail: adminUser.email,
  });

  ({ data: baileyEmp } = await supabase.from("pulse_employees").select("*").eq("id", fixture.emp2Id).single());
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].manualBaseSalary, 2000);
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].bonusAmount, 200);
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].salary, 2200);

  // Resetting manual base override must NOT drop the £200 bonus — reverts to rule base £1,650 + £200 = £1,850
  await saveSalaryForecastOverrideDirect({
    clientSheetId: sbCtx.clientSheetId,
    clientName: fixture.clientName,
    sheetRow: 5,
    employeeUuid: fixture.emp2Id,
    monthKeys: [targetYm],
    clear: true,
    sessionUserEmail: adminUser.email,
  });

  ({ data: baileyEmp } = await supabase.from("pulse_employees").select("*").eq("id", fixture.emp2Id).single());
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].manualBaseSalary, undefined);
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].bonusAmount, 200);
  assert.equal(baileyEmp.raw_scalars._forecastOverrideMonths[targetYm].salary, 1850);
});

test("Cat114-6: Actuals protection, settlement on actuals write, and pre-cutover schema safety", async () => {
  const fixture = makeStrictBonusFixture();
  const { supabase } = setupHarness(fixture);
  const sbCtx = await resolveSupabaseSheetContext({ clientId: fixture.clientId });
  const targetYm = "2025-12";
  const adminUser = { email: "admin@pulsedashboard.co.uk", isAdmin: true };

  // Save bonus for Dec 2025
  const saveRes = await saveEmployeeBonusesBatch({
    sbCtx,
    periodYm: targetYm,
    label: "Dec bonus",
    source: "manual",
    entries: [{ employeeId: fixture.emp2Id, amount: 250 }],
    sessionUser: adminUser,
  });

  // Record actual payroll in Dec 2025 -> settles bonus and strips [One-off bonus] note
  await saveSalaryActualsBatchDirect({
    clientSheetId: sbCtx.clientSheetId,
    clientName: fixture.clientName,
    monthKey: targetYm,
    entries: [
      {
        employeeUuid: fixture.emp2Id,
        sheetRow: 5,
        amounts: [3250, 176.16, 424.95, 97.02, 136.5, 81.9, 440.5],
      },
    ],
  });

  const { data: bonusRows } = await supabase
    .from("pulse_employee_bonuses")
    .select("id, status, settled_at")
    .eq("id", saveRes.bonuses[0].id);
  assert.equal(bonusRows[0].status, "settled");
  assert.ok(bonusRows[0].settled_at);

  const { data: baileyAfterActual } = await supabase
    .from("pulse_employees")
    .select("raw_scalars, cell_notes")
    .eq("id", fixture.emp2Id)
    .single();
  assert.equal(baileyAfterActual.raw_scalars._forecastOverrideMonths?.[targetYm], undefined);
  const decCol = 11 + 8 * 7;
  assert.equal(
    String(baileyAfterActual.cell_notes?.[String(decCol)] || "").includes(ONE_OFF_BONUS_NOTE_MARKER),
    false
  );

  // Attempting to add a new bonus into an actuals-locked month must reject cleanly
  await assert.rejects(
    () =>
      saveEmployeeBonusesBatch({
        sbCtx,
        periodYm: targetYm,
        label: "Too late",
        source: "manual",
        entries: [{ employeeId: fixture.emp2Id, amount: 100 }],
        sessionUser: adminUser,
      }),
    /actual payroll has already been entered/i
  );

  // Pre-cutover safety when `pulse_employee_bonuses` does not exist yet
  const { supabase: basePreSb } = setupHarness(fixture, { omitBonusesTable: true });
  const preCutoverSb = {
    ...basePreSb,
    from(table) {
      if (table === "pulse_employee_bonuses") {
        const err = { code: "42P01", message: 'relation "public.pulse_employee_bonuses" does not exist' };
        const q = {
          select: () => q,
          update: () => q,
          eq: () => q,
          in: () => q,
          order: () => q,
          limit: async () => ({ data: null, error: err }),
          range: async () => ({ data: null, error: err }),
          then: (resolve) => resolve({ data: null, error: err }),
        };
        return q;
      }
      return basePreSb.from(table);
    },
  };
  const preStatus = await checkEmployeeBonusesSchemaStatus(preCutoverSb, { forceRefresh: true });
  assert.equal(preStatus.schemaReady, false);
  const preSync = await syncEmployeeOneOffBonusesToEmployees_({ supabase: preCutoverSb, sbCtx });
  assert.equal(preSync.schemaReady, false);
  assert.equal(preSync.updatedCount, 0);
  const preSettle = await markEmployeeBonusesSettledForMonth_({
    supabase: preCutoverSb,
    clientId: fixture.clientId,
    periodYm: targetYm,
  });
  assert.equal(preSettle.schemaReady, false);
  assert.equal(preSettle.settledCount, 0);
});

test("Cat114-7: Security & UI copy hygiene assertions (Rule 11, Rule 13, Rule 15)", () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/pma/salary-bonuses.js"), "utf8");
  assert.ok(apiSrc.includes("resolveLiveSessionUser(req, res)"));
  assert.ok(apiSrc.includes("canAccessPma(sessionUser)"));
  assert.ok(apiSrc.includes("assertTrustedOrigin(req, res)"));
  assert.ok(apiSrc.includes("isReadOnlySession(sessionUser)"));
  assert.ok(apiSrc.includes("assertSetupClientSheetBinding"));
  assert.ok(apiSrc.includes("checkRateLimit"));
  assert.ok(apiSrc.includes("sanitizeSpreadsheetTerms"));

  const modalSrc = fs.readFileSync(path.join(ROOT, "components/salaries/OneOffBonusesModal.jsx"), "utf8");
  assert.equal(/Google Sheets|IMPORTRANGE|Master sheet|Client sheet/i.test(modalSrc), false);

  const note = composeBonusCellNote("Manual user note", {
    baseSalary: 3000,
    bonusItems: [{ amount: 171, label: "December overtime", note: "11.4 hours" }],
  });
  assert.ok(note.includes("Manual user note"));
  assert.ok(note.includes(ONE_OFF_BONUS_NOTE_MARKER));
  assert.equal(stripManagedBonusNoteLines(note), "Manual user note");
});
