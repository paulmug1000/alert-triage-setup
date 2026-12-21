import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

const {
  getBudgetFyMetaCols,
  mapBudgetColToCanonicalScalar,
  shiftBudgetDateByYears,
  filterSalaryIncreaseRulesForFy,
  resolveMakingUpCosPctForFy,
  computeBudgetSectionCopyPlan,
} = await import("../../utils/budgetCalcHelper.js");

const { computeBudgetModel } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { preloadClientRelationalInputsBundle } = await import("../../services/relationalInputsService.js");
const { reconstructBridgeInputsTabFromBundle } = await import(
  "../../services/sheetBridge/sheetBridgeTabReconstructor.js"
);
const { projectRelationalTabForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const {
  previewCopyBudgetSectionFromPrevFy,
  copyBudgetSectionFromPrevFy,
  applyPullLatestEmployees,
  importBudgetFySpreadsheet,
  saveBudgetBatch,
} = await import(
  "../../services/budgetPmaService.js"
);
const { formatCellForDisplay } = await import("../../services/utils/sheetValueUtils.js");
const { previewPullBudgetSalaryIncreaseRules } = await import("../../services/salariesService.js");
const { default: portalSalariesHandler } = await import("../../pages/api/portal/salaries.js");
const { default: pmaBudgetHandler } = await import("../../pages/api/pma/budget.js");
const { planOutboundTabProtectionRequests_ } = await import(
  "../../services/sheetBridge/sheetBridgeProtectionService.js"
);
const { isBudgetCellEditable, parseMonthHeader, normalizeBudgetSalaryDatesInMatrix_ } = await import(
  "../../services/viewsService.js"
);
const { buildBudgetItemMetaByFyAndRow_ } = await import("../../services/relationalViewsService.js");
const { computeThreeWayTabMerge } = await import("../../services/clientSheetBridgeService.js");
const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} = await import("../../services/masterEngineService.js");

const TEST_TAX_TABLE = {
  eeNicPrimaryThreshold: 1048,
  eeNicUel: 4189,
  eeNicRateMain: 0.08,
  eeNicRateAboveUel: 0.02,
  eeNicMaxMain: (4189 - 1048) * 0.08,
  erNicSecondaryThreshold: 417,
  erNicRate: 0.15,
  erPensionRate: 0.03,
  pensionUpperThreshold: 4189,
  pensionLowerThreshold: 520,
};

function sumFyBand(rowArr = [], fyIdx = 0) {
  const s = fyIdx * 12;
  let total = 0;
  for (let i = 0; i < 12; i++) total += Number(rowArr[s + i]) || 0;
  return total;
}

function buildBudgetHeaderRow0(startYear = 2025, startMonth = 4) {
  const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const row0 = {};
  const fyStarts = [6, 21, 36];
  for (let f = 0; f < 3; f++) {
    for (let m = 0; m < 12; m++) {
      const dt = new Date(Date.UTC(startYear + f, startMonth - 1 + m, 1));
      const label = `${shortMonths[dt.getUTCMonth()]}-${String(dt.getUTCFullYear()).slice(-2)}`;
      row0[String(fyStarts[f] + m)] = label;
    }
  }
  return row0;
}

function makePerFyTenantSetup({
  clientIdNum = 11501,
  clientName = "Cat115 PerFY Co",
  budgetItems = [],
  rollups = {},
  employees = [],
} = {}) {
  const clientId = makeSyntheticUuid(clientIdNum);
  const masterSheetId = `sb-master-${clientIdNum}`;
  const clientSheetId = `sb-client-${clientIdNum}`;

  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      client_setup_state: [{ client_name: clientName, setup_status: "completed", portal_status: "live" }],
      tenant_key_info: [
        {
          client_id: clientId,
          fy_start_date: 45748, // 1-Apr-25 Excel serial
          currency_symbol: "£",
          vat_rate: 0.2,
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          use_gross_profit_method: "Yes",
          employers_ni_pct: 0.15,
          pension_pct: 0.03,
          payroll_tax_tables: { default: TEST_TAX_TABLE },
        },
      ],
      pulse_budget_items: budgetItems.map((it) => ({ client_id: clientId, ...it })),
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(clientIdNum + 1),
          client_id: clientId,
          client_name: clientName,
          use_targets: "No",
          use_budget_for_targets: "Yes",
          direct_costs_pct: "0%",
          budget_rollups: {
            rowCount: 260,
            rows: { "0": buildBudgetHeaderRow0(2025, 4) },
            ...rollups,
          },
          salaries_rollups: {},
        },
      ],
      pulse_employees: employees.map((e) => ({ client_id: clientId, ...e })),
      pulse_outgoing_items: [],
      pulse_financial_statements: [],
      pulse_cashflow_lines: [],
      pulse_vat_schedules: [],
      pulse_year0_lines: [],
    },
  });
  invalidateSheetContextCache();

  return { supabase, clientId, clientName, masterSheetId, clientSheetId };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. PURE HELPER INVARIANTS + EDITABILITY MAP
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-1: Helper functions map FY1/FY2/FY3 columns, shift dates across leap years, and check editability", () => {
  assert.deepEqual(getBudgetFyMetaCols(0, true), {
    fyIdx: 0,
    nameCol: 0,
    equivCol: 1,
    startCol: 2,
    endCol: 3,
    delCol: 4,
    costCol: 5,
    monthStartCol: 6,
    totalCol: 19,
  });
  assert.deepEqual(getBudgetFyMetaCols(1, true), {
    fyIdx: 1,
    nameCol: 20,
    equivCol: 67,
    startCol: 68,
    endCol: 69,
    delCol: 70,
    costCol: 71,
    monthStartCol: 21,
    totalCol: 34,
  });
  assert.deepEqual(getBudgetFyMetaCols(2, true), {
    fyIdx: 2,
    nameCol: 35,
    equivCol: 72,
    startCol: 73,
    endCol: 74,
    delCol: 75,
    costCol: 76,
    monthStartCol: 36,
    totalCol: 49,
  });
  // Legacy mode keeps canonical columns 0..5 even for FY2/FY3
  assert.equal(getBudgetFyMetaCols(1, false).nameCol, 0);

  assert.deepEqual(mapBudgetColToCanonicalScalar(20), { fyIdx: 1, scalarIdx: 0 });
  assert.deepEqual(mapBudgetColToCanonicalScalar(67), { fyIdx: 1, scalarIdx: 1 });
  assert.deepEqual(mapBudgetColToCanonicalScalar(70), { fyIdx: 1, scalarIdx: 4 });
  assert.deepEqual(mapBudgetColToCanonicalScalar(71), { fyIdx: 1, scalarIdx: 5 });
  assert.deepEqual(mapBudgetColToCanonicalScalar(35), { fyIdx: 2, scalarIdx: 0 });
  assert.deepEqual(mapBudgetColToCanonicalScalar(75), { fyIdx: 2, scalarIdx: 4 });
  assert.deepEqual(mapBudgetColToCanonicalScalar(76), { fyIdx: 2, scalarIdx: 5 });
  assert.equal(mapBudgetColToCanonicalScalar(10), null);

  assert.equal(shiftBudgetDateByYears("1-Apr-25", 1), "1-Apr-26");
  assert.equal(shiftBudgetDateByYears("29-Feb-24", 1), "28-Feb-25");

  // Editability: FY2/FY3 name/salary/date/del% columns open, Cost/mth (71, 76) closed
  assert.equal(isBudgetCellEditable(58, 20), true);
  assert.equal(isBudgetCellEditable(58, 67), true);
  assert.equal(isBudgetCellEditable(58, 70), true);
  assert.equal(isBudgetCellEditable(58, 71), false);
  assert.equal(isBudgetCellEditable(58, 35), true);
  assert.equal(isBudgetCellEditable(58, 75), true);
  assert.equal(isBudgetCellEditable(58, 76), false);
  assert.equal(isBudgetCellEditable(126, 20), true);
  assert.equal(isBudgetCellEditable(149, 75), true);
  assert.equal(isBudgetCellEditable(149, 67), false); // Expenses only have Name (20/35) & Del % (70/75)
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. COMPUTE BUDGET MODEL: PER-FY ISOLATION + LEGACY BACKWARD COMPATIBILITY
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-2: computeBudgetModel isolates employees/contractors/expenses & rules per FY while keeping legacy NULL compatibility", () => {
  const cal = computeFyCalendar("2025-04-01", { fyCount: 3 });
  const tki = {
    fy_start_date: "2025-04-01",
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    payroll_tax_tables: { default: TEST_TAX_TABLE },
  };

  // A) Per-FY enabled: distinct employees, expenses & rules in FY1 (2025-04) vs FY2 (2026-04) vs empty FY3 (2027-04)
  const perFyModel = computeBudgetModel({
    perFyListsEnabled: true,
    tenantKeyInfo: tki,
    fyCalendar: cal,
    budgetItems: [
      {
        id: "emp-fy1",
        section: "salary",
        sheet_row_num: 58,
        fy_start_ym: "2025-04",
        name: "Alice FY1",
        equiv_salary: 60000,
        start_date: "1-Apr-25",
        end_date: "",
        delivery_pct: 1,
        monthly_ym_values: {},
      },
      {
        id: "emp-fy2",
        section: "salary",
        sheet_row_num: 58, // same row slot 58 reused in FY2!
        fy_start_ym: "2026-04",
        name: "Bob FY2",
        equiv_salary: 48000,
        start_date: "1-Apr-26",
        end_date: "",
        delivery_pct: 0,
        monthly_ym_values: {},
      },
      {
        id: "con-fy1",
        section: "contractor",
        sheet_row_num: 126,
        fy_start_ym: "2025-04",
        name: "Contractor FY1",
        delivery_pct: 1,
        monthly_ym_values: { "2025-04": 1000 },
      },
      {
        id: "exp-fy2",
        section: "expense",
        sheet_row_num: 150,
        fy_start_ym: "2026-04",
        name: "Software FY2",
        delivery_pct: 0,
        monthly_ym_values: { "2026-04": 500 },
      },
    ],
    salaryIncreaseRules: [
      {
        id: "rule-fy1",
        fyStartYm: "2025-04",
        scope: "employee",
        employeeId: "emp-fy1",
        sheetRow: 58,
        adjustmentType: "pct",
        value: 10,
        effectiveDate: "1-Apr-25",
        enabled: true,
      },
    ],
  });

  // FY1 (months 0..11): Alice delivery salary + Contractor FY1 (R144=1000); non-delivery salaries = 0; FY1 expenses = 0
  assert.ok(sumFyBand(perFyModel.rows.R113, 0) > 0, "FY1 delivery salaries populated");
  assert.equal(sumFyBand(perFyModel.rows.R114, 0), 0, "FY1 non-delivery salaries must exclude FY2's Bob");
  assert.equal(sumFyBand(perFyModel.rows.R144, 0), 1000, "FY1 contractor included in R144");
  assert.equal(sumFyBand(perFyModel.rows.R41, 0), 0, "FY1 expenses exclude FY2 software");

  // FY2 (months 12..23): Bob non-delivery salary > 0, Alice excluded, Software FY2 = 500, Contractor = 0
  assert.equal(sumFyBand(perFyModel.rows.R113, 1), 0, "FY2 delivery salaries exclude FY1's Alice");
  assert.ok(sumFyBand(perFyModel.rows.R114, 1) > 0, "FY2 non-delivery salaries populated");
  assert.equal(sumFyBand(perFyModel.rows.R144, 1), 0, "FY2 contractors exclude FY1 contractor");
  assert.equal(sumFyBand(perFyModel.rows.R41, 1), 500, "FY2 expenses include Software FY2");

  // FY3 (months 24..35): completely blank
  assert.equal(sumFyBand(perFyModel.rows.R113, 2), 0, "FY3 delivery salaries empty");
  assert.equal(sumFyBand(perFyModel.rows.R114, 2), 0, "FY3 non-delivery salaries empty");
  assert.equal(sumFyBand(perFyModel.rows.R41, 2), 0, "FY3 expenses empty");

  // FY-scoped map stores distinct cost/mth per FY even on the same row 58
  const fy1Cpm = perFyModel.salaryItemCostPmByFyAndRow.get("2025-04:58");
  const fy2Cpm = perFyModel.salaryItemCostPmByFyAndRow.get("2026-04:58");
  assert.ok(fy1Cpm > fy2Cpm && fy2Cpm > 0, "FY1 and FY2 Cost/mth on row 58 are independent");

  // B) Legacy backward compatibility (fy_start_ym: null, perFyListsEnabled: false)
  const legacyModel = computeBudgetModel({
    perFyListsEnabled: false,
    tenantKeyInfo: tki,
    fyCalendar: cal,
    budgetItems: [
      {
        id: "emp-legacy",
        section: "salary",
        sheet_row_num: 58,
        fy_start_ym: null,
        name: "Legacy Staff",
        equiv_salary: 40000,
        start_date: "1-Apr-25",
        end_date: "",
        delivery_pct: 1,
        monthly_ym_values: {},
      },
    ],
  });
  assert.ok(sumFyBand(legacyModel.rows.R113, 0) > 0);
  assert.equal(
    Math.round(sumFyBand(legacyModel.rows.R113, 1)),
    Math.round(sumFyBand(legacyModel.rows.R113, 0)),
    "Legacy NULL items continue spanning all 3 FYs identically"
  );
  assert.equal(
    Math.round(sumFyBand(legacyModel.rows.R113, 2)),
    Math.round(sumFyBand(legacyModel.rows.R113, 0))
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. GRID PROJECTION & BRIDGE PROJECTOR (COLS U, AJ, BP:BY)
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-3: reconstructBridgeInputsTabFromBundle & projectRelationalTabForBridge place FY2/FY3 metadata in U/AJ & BP:BY", async () => {
  const emp1 = makeSyntheticUuid(11510);
  const emp2 = makeSyntheticUuid(11511);
  const con2 = makeSyntheticUuid(11512);
  const exp3 = makeSyntheticUuid(11513);

  const { clientId, clientName, masterSheetId, clientSheetId } = makePerFyTenantSetup({
    clientIdNum: 11505,
    clientName: "Cat115 Sheet Grid",
    rollups: {
      perFyListsEnabled: true,
      salaryIncreaseRules: [
        {
          id: "inc-fy2-1",
          fyStartYm: "2026-04",
          scope: "employee",
          employeeId: emp2,
          sheetRow: 58,
          employeeName: "FY2 Only Hire",
          adjustmentType: "pct",
          value: 5,
          effectiveDate: "1-Apr-26",
          enabled: true,
        },
      ],
    },
    budgetItems: [
      {
        id: makeSyntheticUuid(11514),
        client_name: "Cat115 Sheet Grid",
        section: "revenue",
        sort_order: 5,
        sheet_row_num: 5,
        fy_start_ym: null,
        name: "Confirmed revenue",
        monthly_ym_values: { "2025-04": 25000, "2026-04": 30000, "2027-04": 35000 },
        raw_scalars: { "0": "Confirmed revenue" },
      },
      {
        id: makeSyntheticUuid(11515),
        client_name: "Cat115 Sheet Grid",
        section: "making_up_cos",
        sort_order: 142,
        sheet_row_num: 142,
        fy_start_ym: null,
        name: "Making up CoS",
        delivery_pct: 1,
        making_up_cos_pct: 0.4,
        raw_scalars: { "0": "Making up CoS", "1": "40%", "4": "100%" },
      },
      {
        id: emp1,
        client_name: "Cat115 Sheet Grid",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2025-04",
        name: "FY1 Lead",
        equiv_salary: 60000,
        start_date: "1-Apr-25",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: { "0": "FY1 Lead", "1": 60000, "2": "1-Apr-25", "3": "", "4": "100%" },
      },
      {
        id: emp2,
        client_name: "Cat115 Sheet Grid",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2026-04",
        name: "FY2 Only Hire",
        equiv_salary: 50000,
        start_date: "1-Apr-26",
        end_date: "",
        delivery_pct: 0.5,
        raw_scalars: { "0": "FY2 Only Hire", "1": 50000, "2": "1-Apr-26", "3": "", "4": "50%" },
      },
      {
        id: con2,
        client_name: "Cat115 Sheet Grid",
        section: "contractor",
        sort_order: 126,
        sheet_row_num: 126,
        fy_start_ym: "2026-04",
        name: "FY2 Freelancer",
        delivery_pct: 1,
        monthly_ym_values: { "2026-04": 2200 },
        raw_scalars: { "0": "FY2 Freelancer", "4": "100%" },
      },
      {
        id: exp3,
        client_name: "Cat115 Sheet Grid",
        section: "expense",
        sort_order: 150,
        sheet_row_num: 150,
        fy_start_ym: "2027-04",
        name: "FY3 Marketing",
        delivery_pct: 0.25,
        monthly_ym_values: { "2027-04": 900 },
        raw_scalars: { "0": "FY3 Marketing", "4": "25%" },
      },
    ],
  });

  const sbCtx = await resolveSupabaseSheetContext({ clientName, clientSheetId, masterSheetId });
  const bundle = await preloadClientRelationalInputsBundle(sbCtx, { includeBudget: true });
  const tabData = reconstructBridgeInputsTabFromBundle(bundle, "Budget");

  // Header row 57 (0-indexed 56) spans through BY (col 76 -> length 77)
  assert.equal(tabData.valuesGrid[56].length, 77, "Budget header row 57 spans 77 columns (A:BY)");
  assert.equal(tabData.valuesGrid[56][20], "Name (FY2)");
  assert.equal(tabData.valuesGrid[56][35], "Name (FY3)");
  assert.equal(tabData.valuesGrid[56][76], "Cost/mth (FY3)");
  assert.equal(tabData.valuesGrid[124][20], "Contractor (FY2)");
  assert.equal(tabData.valuesGrid[147][35], "Category (FY3)");

  // Row 58: FY1 in A..E, FY2 in U + BP:BT
  assert.equal(tabData.valuesGrid[57][0], "FY1 Lead");
  assert.equal(tabData.valuesGrid[57][20], "FY2 Only Hire");
  assert.equal(tabData.valuesGrid[57][67], 50000);
  assert.equal(tabData.valuesGrid[57][70], "50%");

  // Row 126: FY1 contractor empty, FY2 freelancer in U/BS
  assert.equal(tabData.valuesGrid[125][0], "");
  assert.equal(tabData.valuesGrid[125][20], "FY2 Freelancer");
  assert.equal(tabData.valuesGrid[125][70], "100%");

  // Row 150: FY3 expense in AJ/BX
  assert.equal(tabData.valuesGrid[149][0], "");
  assert.equal(tabData.valuesGrid[149][35], "FY3 Marketing");
  assert.equal(tabData.valuesGrid[149][75], "25%");

  // Bridge outbound projector formulas
  const projected = await projectRelationalTabForBridge(sbCtx, "Budget");
  assert.ok(projected.col_count >= 77, `Expected >=77 cols, got ${projected.col_count}`);
  const formulas = projected.formulas_grid;
  // Row 58 FY2 month col 21 (V58) has salary increase rule numeric formula
  const v58 = formulas[57][21];
  assert.ok(String(v58).startsWith("="), `V58 projected formula: ${v58}`);
  // Making up CoS delivery % mirrored into BS142 (col 70)
  assert.equal(formulas[141][70], "=E142", "Making up CoS delivery % mirrored into BS142");
  // Summary CoS contractor formula on FY2 col 21 does not reference $E$142
  const fy2SummaryCell = formulas[143]?.[21] ?? formulas[34]?.[21] ?? "";
  assert.ok(!String(fy2SummaryCell).includes("$E$142"), "FY2 formula must not reference shared $E$142");
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. COPY SECTION FROM PREVIOUS FY (SALARIES + RULES + LEAVERS, CONTRACTORS, EXPENSES)
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-4: copyBudgetSectionFromPrevFy clones employees/rules (leaver filter + date shift), contractors & expenses", async () => {
  const activeEmpId = makeSyntheticUuid(11520);
  const leaverEmpId = makeSyntheticUuid(11521);
  const conId = makeSyntheticUuid(11522);
  const expId = makeSyntheticUuid(11523);

  const { supabase, clientName, masterSheetId, clientSheetId } = makePerFyTenantSetup({
    clientIdNum: 11520,
    clientName: "Cat115 Copy Co",
    // Start legacy/untagged so test also verifies lazy-migration on first copy!
    budgetItems: [
      {
        id: activeEmpId,
        client_name: "Cat115 Copy Co",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: null,
        name: "Stay Alice",
        equiv_salary: 50000,
        start_date: "1-Apr-24",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: { "0": "Stay Alice", "1": 50000, "2": "1-Apr-24", "3": "", "4": "100%" },
      },
      {
        id: leaverEmpId,
        client_name: "Cat115 Copy Co",
        section: "salary",
        sort_order: 59,
        sheet_row_num: 59,
        fy_start_ym: null,
        name: "Left Bob",
        equiv_salary: 40000,
        start_date: "1-Apr-24",
        end_date: "15-Dec-25", // left before FY2 (1-Apr-26)!
        delivery_pct: 0,
        raw_scalars: { "0": "Left Bob", "1": 40000, "2": "1-Apr-24", "3": "15-Dec-25", "4": "0%" },
      },
      {
        id: conId,
        client_name: "Cat115 Copy Co",
        section: "contractor",
        sort_order: 126,
        sheet_row_num: 126,
        fy_start_ym: null,
        name: "Subco A",
        delivery_pct: 1,
        monthly_values: { "6": 1500, "7": 1600 },
        monthly_ym_values: { "2025-04": 1500, "2025-05": 1600 },
        raw_scalars: { "0": "Subco A", "4": "100%" },
      },
      {
        id: expId,
        client_name: "Cat115 Copy Co",
        section: "expense",
        sort_order: 150,
        sheet_row_num: 150,
        fy_start_ym: null,
        name: "Rent",
        delivery_pct: 0,
        monthly_values: { "6": 2000 },
        monthly_ym_values: { "2025-04": 2000 },
        raw_scalars: { "0": "Rent", "4": "0%" },
      },
    ],
    rollups: {
      salaryIncreaseRules: [
        {
          id: "rule-all-fy1",
          scope: "all",
          excludedEmployeeIds: [activeEmpId],
          excludedSheetRows: [58],
          excludedEmployeeNames: ["Stay Alice"],
          adjustmentType: "pct",
          value: 4,
          effectiveDate: "1-Jul-25",
          enabled: true,
        },
        {
          id: "rule-stay-fy1",
          scope: "employee",
          employeeId: activeEmpId,
          sheetRow: 58,
          employeeName: "Stay Alice",
          adjustmentType: "fixed",
          value: 2500,
          effectiveDate: "1-Oct-25",
          enabled: true,
        },
        {
          id: "rule-leaver-fy1",
          scope: "employee",
          employeeId: leaverEmpId,
          sheetRow: 59,
          employeeName: "Left Bob",
          adjustmentType: "pct",
          value: 5,
          effectiveDate: "1-Oct-25",
          enabled: true,
        },
      ],
    },
  });

  // 1. Reject copying from empty FY3 (FY28) or empty FY2 (FY27) into another FY using calendar FY labels before any mutation
  await assert.rejects(
    () =>
      copyBudgetSectionFromPrevFy({
        clientName,
        clientSheetId,
        masterSheetId,
        section: "salary",
        targetFyIdx: 1,
        sourceFyIdx: 2,
      }),
    (err) => err?.statusCode === 400 && /No employees found in FY28 to copy\./.test(err.message)
  );
  await assert.rejects(
    () =>
      copyBudgetSectionFromPrevFy({
        clientName,
        clientSheetId,
        masterSheetId,
        section: "salary",
        targetFyIdx: 2,
        sourceFyIdx: 1,
      }),
    (err) => err?.statusCode === 400 && /No employees found in FY27 to copy\./.test(err.message)
  );

  // 2. Copy employees FY1 -> FY2 (excluding Left Bob, copying & shifting rules +1 yr)
  const salCopy = await copyBudgetSectionFromPrevFy({
    clientName,
    clientSheetId,
    masterSheetId,
    section: "salary",
    targetFyIdx: 1,
    sourceFyIdx: 0,
    copySalaryIncreaseRules: true,
    excludeHistoricalLeavers: true,
    replaceExisting: true,
    userEmail: "admin@gothrive.uk",
  });
  assert.equal(salCopy.success, true);
  assert.equal(salCopy.copiedCount, 1);
  assert.equal(salCopy.copiedRulesCount, 2); // Stay Alice individual + All rule (Left Bob rule dropped!)
  assert.equal(salCopy.perFyListsEnabled, true);

  const itemsAfterSal = supabase.__getRows("pulse_budget_items");
  const fy2Sal = itemsAfterSal.filter((r) => r.section === "salary" && r.fy_start_ym === "2026-04");
  const fy1Sal = itemsAfterSal.filter((r) => r.section === "salary" && r.fy_start_ym === "2025-04");
  assert.equal(fy1Sal.length, 2, "FY1 lazy-migrated both Stay Alice & Left Bob");
  assert.equal(fy2Sal.length, 1, "FY2 only copied Stay Alice");
  assert.equal(fy2Sal[0].name, "Stay Alice");
  assert.notEqual(fy2Sal[0].id, activeEmpId, "Cloned employee gets fresh UUID");

  const nbAfterSal = supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbAfterSal.budget_rollups.perFyListsEnabled, true);
  const fy2Rules = filterSalaryIncreaseRulesForFy(nbAfterSal.budget_rollups.salaryIncreaseRules, "2026-04", true);
  assert.equal(fy2Rules.length, 2);
  const clonedAllRule = fy2Rules.find((r) => r.scope === "all");
  const clonedIndivRule = fy2Rules.find((r) => r.scope === "employee");
  assert.equal(clonedAllRule.effectiveDate, "1-Jul-26");
  assert.deepEqual(clonedAllRule.excludedEmployeeIds, [fy2Sal[0].id]);
  assert.equal(clonedIndivRule.effectiveDate, "1-Oct-26");
  assert.equal(clonedIndivRule.employeeId, fy2Sal[0].id);

  // 3. Copy contractors FY1 -> FY2 with monthly amounts mapped (col 6..7 -> col 21..22)
  const conCopy = await copyBudgetSectionFromPrevFy({
    clientName,
    clientSheetId,
    masterSheetId,
    section: "contractor",
    targetFyIdx: 1,
    sourceFyIdx: 0,
    includeMonthlyAmounts: true,
    userEmail: "admin@gothrive.uk",
  });
  assert.equal(conCopy.copiedCount, 1);
  const fy2Con = supabase
    .__getRows("pulse_budget_items")
    .filter((r) => r.section === "contractor" && r.fy_start_ym === "2026-04");
  assert.equal(fy2Con.length, 1);
  assert.equal(fy2Con[0].monthly_values["21"], 1500);
  assert.equal(fy2Con[0].monthly_values["22"], 1600);
  assert.equal(fy2Con[0].monthly_ym_values["2026-04"], 1500);

  // 4. Copy expenses FY1 -> FY2 categories only (includeMonthlyAmounts: false)
  const expCopy = await copyBudgetSectionFromPrevFy({
    clientName,
    clientSheetId,
    masterSheetId,
    section: "expense",
    targetFyIdx: 1,
    sourceFyIdx: 0,
    includeMonthlyAmounts: false,
    userEmail: "admin@gothrive.uk",
  });
  assert.equal(expCopy.copiedCount, 1);
  const fy2Exp = supabase
    .__getRows("pulse_budget_items")
    .filter((r) => r.section === "expense" && r.fy_start_ym === "2026-04");
  assert.equal(fy2Exp.length, 1);
  assert.equal(fy2Exp[0].name, "Rent");
  assert.equal(Object.keys(fy2Exp[0].monthly_ym_values || {}).length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. FY-SCOPED APPLY PULL LATEST EMPLOYEES OVERWRITE-ALL
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-5: applyPullLatestEmployees overwriteAll on FY2 replaces FY2 employees & rules while keeping FY1 intact", async () => {
  const fy1Emp = makeSyntheticUuid(11530);
  const fy2Emp = makeSyntheticUuid(11531);

  const { supabase, clientName, masterSheetId, clientSheetId } = makePerFyTenantSetup({
    clientIdNum: 11530,
    clientName: "Cat115 Overwrite FY2",
    rollups: {
      perFyListsEnabled: true,
      salaryIncreaseRules: [
        {
          id: "rule-fy1-keep",
          fyStartYm: "2025-04",
          scope: "employee",
          employeeId: fy1Emp,
          sheetRow: 58,
          employeeName: "FY1 Keep",
          adjustmentType: "pct",
          value: 4,
          effectiveDate: "1-Apr-25",
          enabled: true,
        },
        {
          id: "rule-fy2-remap",
          fyStartYm: "2026-04",
          scope: "employee",
          employeeId: fy2Emp,
          sheetRow: 58,
          employeeName: "Live Match",
          adjustmentType: "pct",
          value: 6,
          effectiveDate: "1-Apr-26",
          enabled: true,
        },
      ],
    },
    budgetItems: [
      {
        id: fy1Emp,
        client_name: "Cat115 Overwrite FY2",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2025-04",
        name: "FY1 Keep",
        equiv_salary: 62000,
        start_date: "1-Apr-25",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: { "0": "FY1 Keep", "1": 62000 },
      },
      {
        id: fy2Emp,
        client_name: "Cat115 Overwrite FY2",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2026-04",
        name: "Live Match",
        equiv_salary: 45000,
        start_date: "1-Apr-26",
        end_date: "",
        delivery_pct: 0.5,
        raw_scalars: { "0": "Live Match", "1": 45000 },
      },
    ],
  });

  const res = await applyPullLatestEmployees({
    clientName,
    clientSheetId,
    masterSheetId,
    selectedFyIdx: 1,
    fyStartYm: "2026-04",
    overwriteAll: true,
    additions: [
      {
        name: "Live Match",
        equivSalary: 50000,
        startDate: "1-Apr-26",
        endDate: "",
        deliveryPct: 50,
      },
    ],
  });

  assert.equal(res.success, true);
  assert.equal(res.removedCount, 1);
  assert.equal(res.addedCount, 1);

  const items = supabase.__getRows("pulse_budget_items");
  const fy1Rows = items.filter((r) => r.fy_start_ym === "2025-04");
  const fy2Rows = items.filter((r) => r.fy_start_ym === "2026-04");
  assert.equal(fy1Rows.length, 1);
  assert.equal(fy1Rows[0].id, fy1Emp);
  assert.equal(fy1Rows[0].name, "FY1 Keep");
  assert.equal(fy2Rows.length, 1);
  assert.equal(fy2Rows[0].name, "Live Match");
  assert.equal(fy2Rows[0].equiv_salary, 50000);

  const nbAfter = supabase.__getRows("pulse_nb_to_find")[0];
  const rulesAfter = nbAfter.budget_rollups.salaryIncreaseRules;
  assert.equal(rulesAfter.length, 2);
  assert.equal(rulesAfter.find((r) => r.id === "rule-fy1-keep")?.employeeId, fy1Emp);
  assert.equal(rulesAfter.find((r) => r.id === "rule-fy2-remap")?.employeeId, fy2Rows[0].id);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. PREVIEW PULL BUDGET SALARY INCREASE RULES (FY SELECTOR + PORTAL STRIPPING)
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-6: previewPullBudgetSalaryIncreaseRules supports FY selector & strips sheetRow on Portal", async () => {
  const budEmp1 = makeSyntheticUuid(11540);
  const budEmp2 = makeSyntheticUuid(11541);
  const liveEmp = makeSyntheticUuid(11542);

  const { clientId, clientName, masterSheetId, clientSheetId } = makePerFyTenantSetup({
    clientIdNum: 11540,
    clientName: "Cat115 Live Pull Co",
    rollups: {
      perFyListsEnabled: true,
      salaryIncreaseRules: [
        {
          id: "b-rule-fy1",
          fyStartYm: "2025-04",
          scope: "employee",
          employeeId: budEmp1,
          sheetRow: 58,
          employeeName: "Shared Staff",
          adjustmentType: "pct",
          value: 3,
          effectiveDate: "1-Jul-25",
          enabled: true,
        },
        {
          id: "b-rule-fy2",
          fyStartYm: "2026-04",
          scope: "employee",
          employeeId: budEmp2,
          sheetRow: 59,
          employeeName: "Shared Staff",
          adjustmentType: "pct",
          value: 7,
          effectiveDate: "1-Jul-26",
          enabled: true,
        },
      ],
    },
    budgetItems: [
      {
        id: budEmp1,
        client_name: "Cat115 Live Pull Co",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2025-04",
        name: "Shared Staff",
        equiv_salary: 40000,
      },
      {
        id: budEmp2,
        client_name: "Cat115 Live Pull Co",
        section: "salary",
        sort_order: 59,
        sheet_row_num: 59,
        fy_start_ym: "2026-04",
        name: "Shared Staff",
        equiv_salary: 42000,
      },
    ],
    employees: [
      {
        id: liveEmp,
        client_name: "Cat115 Live Pull Co",
        sheet_row_num: 4,
        sort_order: 4,
        employee_name: "Shared Staff",
        fte_salary: 40000,
        fte: 1,
        raw_scalars: {},
      },
    ],
  });

  // 1) Request FY2 explicitly on PMA
  const fy2Res = await previewPullBudgetSalaryIncreaseRules({
    clientName,
    clientSheetId,
    masterSheetId,
    fyStartYm: "2026-04",
    isPortalSurface: false,
  });
  assert.equal(fy2Res.perFyListsEnabled, true);
  assert.equal(fy2Res.selectedFyStartYm, "2026-04");
  assert.equal(fy2Res.availableFys.length, 3);
  assert.equal(fy2Res.availableFys[0].ruleCount, 1);
  assert.equal(fy2Res.availableFys[1].ruleCount, 1);
  assert.equal(fy2Res.availableFys[2].ruleCount, 0);
  assert.equal(fy2Res.sourceRules.length, 1);
  assert.equal(fy2Res.sourceRules[0].value, 7);
  assert.equal(fy2Res.sourceRules[0].employeeId, liveEmp);
  assert.equal(fy2Res.sourceRules[0].sheetRow, 4);

  // 2) Portal API route (/api/portal/salaries) strips sheetRow & excludedSheetRows for non-admin portal users
  const { req, res } = createMockReqRes({
    method: "POST",
    body: {
      action: "preview_pull_budget_salary_increase_rules",
      clientId,
      clientName,
      fyStartYm: "2025-04",
    },
    sessionUser: {
      email: "user@cat115.co.uk",
      role: "Standard",
      isAdmin: false,
      clientName,
      assignedClients: [clientName],
    },
  });
  await portalSalariesHandler(req, res);
  assert.equal(res.statusCode, 200, `Unexpected status ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.success, true);
  assert.equal(res.body.perFyListsEnabled, true);
  assert.equal(res.body.selectedFyStartYm, "2025-04");
  assert.equal(res.body.sourceRules.length, 1);
  assert.equal(res.body.sourceRules[0].value, 3);
  assert.equal("sheetRow" in res.body.sourceRules[0], false, "Portal API must strip sheetRow");
  assert.equal("excludedSheetRows" in res.body.sourceRules[0], false, "Portal API must strip excludedSheetRows");
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. HIDE BUDGET TAB IDEMPOTENCE IN OUTBOUND PROTECTION SERVICE
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-7: planOutboundTabProtectionRequests_ hides Budget idempotently without hiding KeyInfo/Delivered", () => {
  const unhiddenSheets = [
    {
      properties: { sheetId: 101, title: "Budget", hidden: false, gridProperties: { rowCount: 300, columnCount: 77 } },
      protectedRanges: [],
    },
    {
      properties: { sheetId: 102, title: "KeyInfo", hidden: false, gridProperties: { rowCount: 200, columnCount: 55 } },
      protectedRanges: [],
    },
    {
      properties: { sheetId: 103, title: "Delivered", hidden: false, gridProperties: { rowCount: 150, columnCount: 20 } },
      protectedRanges: [],
    },
  ];

  const firstPlan = planOutboundTabProtectionRequests_(unhiddenSheets, { targetTabs: ["Budget", "KeyInfo", "Delivered"] });
  const hideReqs = firstPlan.requests.filter((r) => r.updateSheetProperties);
  assert.equal(hideReqs.length, 1, "Only Budget should receive updateSheetProperties hidden=true");
  assert.deepEqual(hideReqs[0].updateSheetProperties, {
    properties: { sheetId: 101, hidden: true },
    fields: "hidden",
  });
  const budWarn = firstPlan.requests.find((r) => r.addProtectedRange?.protectedRange?.warningOnly && r.addProtectedRange.protectedRange.range.sheetId === 101);
  assert.equal(budWarn.addProtectedRange.protectedRange.range.endColumnIndex, 76);

  // Re-run when already hidden + protected -> 0 hide requests (idempotent)
  const alreadyProtectedHidden = [
    {
      properties: { sheetId: 101, title: "Budget", hidden: true, gridProperties: { rowCount: 300, columnCount: 77 } },
      protectedRanges: [
        {
          warningOnly: false,
          range: { sheetId: 101 },
          editors: { users: ["alert-triage-backend@automation-commander.iam.gserviceaccount.com"] },
          unprotectedRanges: [],
        },
        {
          warningOnly: true,
          description: "[Pulse] Outbound-only tab (Budget) — managed in Pulse PMA; edits here are not synced back",
        },
      ],
    },
  ];
  const secondPlan = planOutboundTabProtectionRequests_(alreadyProtectedHidden, { targetTabs: ["Budget"] });
  assert.equal(secondPlan.requests.length, 0, "Already-hidden & protected Budget tab produces 0 requests");
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. EXPENSE BULK COPY CROSS-FY + UI/API CONTRACT CHECKS
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-8: BudgetView, Modals, ExpensesModals, API routes & backfill CLI carry required per-FY contracts", () => {
  const budgetViewSrc = (fs.readFileSync(path.join(process.cwd(), "components/BudgetView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  const salaryModalsSrc = readRel("components/budget/BudgetSalaryModals.jsx");
  const expenseModalsSrc = readRel("components/budget/BudgetExpensesModals.jsx");
  const apiBudgetSrc = readRel("pages/api/pma/budget.js");
  const backfillSrc = readRel("scripts/backfill-per-fy-budget-items.mjs");

  assert.ok(budgetViewSrc.includes("perFyListsEnabled"), "BudgetView tracks perFyListsEnabled");
  assert.ok(budgetViewSrc.includes("activeMetaCols.delCol") && budgetViewSrc.includes("activeMetaCols.equivCol"), "BudgetView uses exact getBudgetFyMetaCols keys");
  assert.ok(!/activeMetaCols\.(equivSalaryCol|deliveryPctCol|costPmCol|startDateCol|endDateCol)/.test(budgetViewSrc), "BudgetView must not reference wrong getBudgetFyMetaCols key names");
  assert.ok(!/MetaCols\.(equivSalaryCol|deliveryPctCol|costPmCol|startDateCol|endDateCol)/.test(expenseModalsSrc), "BudgetExpensesModals must not reference wrong getBudgetFyMetaCols key names");
  assert.ok(budgetViewSrc.includes("budgetItemMetaByFyAndRow"), "BudgetView resolves FY-scoped row metadata");
  assert.ok(budgetViewSrc.includes("CopyBudgetSectionModal"), "BudgetView wires CopyBudgetSectionModal");

  assert.ok(salaryModalsSrc.includes("export function CopyBudgetSectionModal"), "BudgetSalaryModals exports CopyBudgetSectionModal");
  assert.ok(salaryModalsSrc.includes("pullAvailableFys"), "SalaryIncreasesModal has FY selector state for Live Pull from budget");
  assert.ok(salaryModalsSrc.includes("Also copy planned salary increase rules"), "CopyBudgetSectionModal includes salary rule copy checkbox");
  assert.ok(salaryModalsSrc.includes("preview_copy_budget_section_from_prev_fy"), "CopyBudgetSectionModal fetches preview_copy_budget_section_from_prev_fy");
  assert.ok(salaryModalsSrc.includes("computeBudgetSectionCopyPlan"), "CopyBudgetSectionModal computes reactive copy plan");

  assert.ok(expenseModalsSrc.includes("getBudgetFyMetaCols(targetFyIdx, perFyListsEnabled)"), "computeBudgetExpenseBulkCopyPlan uses per-FY meta cols");
  assert.ok(expenseModalsSrc.includes("crossFy"), "computeBudgetExpenseBulkCopyPlan matches categories across FYs by normalized name");

  assert.ok(apiBudgetSrc.includes('action === "preview_copy_budget_section_from_prev_fy"'), "API route supports preview_copy_budget_section_from_prev_fy");
  assert.ok(apiBudgetSrc.includes('action === "copy_budget_section_from_prev_fy"'), "API route supports copy_budget_section_from_prev_fy");
  assert.ok(apiBudgetSrc.includes('section === "salary" && !canViewSalariesAndDividends(sessionUser)'), "API gates salary copy behind canViewSalariesAndDividends");
  assert.ok(apiBudgetSrc.includes("budgetItemMetaByFyAndRow"), "API redacts budgetItemMetaByFyAndRow for restricted users");

  assert.ok(backfillSrc.includes("--apply") && backfillSrc.includes("0051_budget_per_fy_lists.sql"), "Backfill defaults to dry-run and guards on 0051 schema");
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. REGRESSION TESTS FOR LIVE AUDIT FIXES (v2.790)
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-9: parseMonthHeader, normalizeBudgetSalaryDatesInMatrix_, and buildBudgetItemMetaByFyAndRow_ per-FY keys", () => {
  const hdr = parseMonthHeader("Jan 25");
  assert.deepEqual(hdr, { month: 0, year: 2025, label: "Jan 25", isoMonth: "2025-01" });

  const matrix = Array.from({ length: 60 }, () => []);
  matrix[57][2] = { v: 45748 }; // 1-Apr-25 (C58)
  matrix[57][3] = { v: "46113" }; // 1-Apr-26 (D58)
  matrix[57][68] = { v: 45962 }; // 1-Nov-25 (BQ58)
  matrix[57][69] = { v: "46508" }; // 1-May-27 (BR58)
  matrix[57][73] = { v: 46113 }; // 1-Apr-26 (BV58)
  matrix[57][74] = { v: "46478" }; // 1-Apr-27 (BW58)
  normalizeBudgetSalaryDatesInMatrix_(matrix);
  assert.equal(matrix[57][2].v, "1-Apr-25");
  assert.equal(matrix[57][3].v, "1-Apr-26");
  assert.equal(matrix[57][68].v, "1-Nov-25");
  assert.equal(matrix[57][69].v, "1-May-27");
  assert.equal(matrix[57][73].v, "1-Apr-26");
  assert.equal(matrix[57][74].v, "1-Apr-27");

  const ymLookup = {
    colToYm: new Map([
      [6, "2025-01"],
      [21, "2026-01"],
      [36, "2027-01"],
    ]),
  };
  const empFy1 = makeSyntheticUuid(11591);
  const empFy2 = makeSyntheticUuid(11592);
  const empFy3 = makeSyntheticUuid(11593);
  const byFy = buildBudgetItemMetaByFyAndRow_(
    [
      { id: empFy1, section: "salary", sheet_row_num: 58, fy_start_ym: "2025-01", name: "Alice FY1" },
      { id: empFy2, section: "salary", sheet_row_num: 58, fy_start_ym: "2026-01", name: "Alice FY2" },
      { id: empFy3, section: "salary", sheet_row_num: 58, fy_start_ym: "2027-01", name: "Alice FY3" },
    ],
    ymLookup,
    { perFyEnabled: true }
  );
  assert.deepEqual(Object.keys(byFy), ["2025-01", "2026-01", "2027-01"]);
  assert.equal(byFy["2025-01"][58]?.id, empFy1);
  assert.equal(byFy["2026-01"][58]?.id, empFy2);
  assert.equal(byFy["2027-01"][58]?.id, empFy3);
});

test("Cat115-10: computeThreeWayTabMerge self-heals legacy FY2/FY3 salary template formulas on Budget Bridge", () => {
  const mkGrid = () => Array.from({ length: 60 }, () => new Array(77).fill(""));
  const baselineValues = mkGrid();
  const sheetValues = mkGrid();
  const sheetFormulas = mkGrid();
  const supaValues = mkGrid();
  const supaFormulas = mkGrid();

  // Trigger isBudgetPerFyGrid via header U57 / BP57
  supaValues[56][20] = "Name (FY2)";
  supaValues[56][67] = "Equiv salary (FY2)";

  // Legacy sheet formulas in V58 (col 21, FY2) and AK58 (col 36, FY3) referencing $B/$C/$D/$F
  const legacyFy2 = '=if($B58=0,"", if(AND($C58<=V$1,OR($D58>V$1,$D58="")),$F58,""))';
  const legacyFy3 = '=if($B58=0,"", if(AND($C58<=AK$1,OR($D58>AK$1,$D58="")),$F58,""))';
  sheetFormulas[57][21] = legacyFy2;
  sheetFormulas[57][36] = legacyFy3;
  // Also test AF$1 (month header) + sheetVal === supaVal (e.g. both "" when FY2/FY3 slot blank)
  sheetFormulas[57][31] = '=if($B58=0,"", if(AND($C58<=AF$1,OR($D58>AF$1,$D58="")),$F58,""))';

  supaFormulas[57][21] = '=if($BP58=0,"", if(AND($BQ58<=V$1,OR($BR58>V$1,$BR58="")),$BT58,""))';
  supaFormulas[57][36] = '=if($BU58=0,"", if(AND($BV58<=AK$1,OR($BW58>AK$1,$BW58="")),$BY58,""))';

  const res = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues,
    sheetValues,
    sheetFormulas,
    supaValues,
    supaFormulas,
    allowInbound: false,
    directRelationalProjection: true,
  });

  const byA1 = new Map(res.outboundCellChanges.map((ch) => [ch.cellA1, ch]));
  assert.equal(
    byA1.get("V58")?.to,
    '=if($BP58=0,"", if(AND($BQ58<=V$1,OR($BR58>V$1,$BR58="")),$BT58,""))',
    "FY2 salary cell V58 must rewrite $B/$C/$D/$F to $BP/$BQ/$BR/$BT"
  );
  assert.equal(
    byA1.get("AK58")?.to,
    '=if($BU58=0,"", if(AND($BV58<=AK$1,OR($BW58>AK$1,$BW58="")),$BY58,""))',
    "FY3 salary cell AK58 must rewrite $B/$C/$D/$F to $BU/$BV/$BW/$BY"
  );
  assert.equal(
    byA1.get("AF58")?.to,
    '=if($BP58=0,"", if(AND($BQ58<=AF$1,OR($BR58>AF$1,$BR58="")),$BT58,""))',
    "Header reference AF$1 must stay untouched while row 58 refs rewrite"
  );
});

test("Cat115-11: FY2/FY3 Del % formats as 100%/0% and importBudgetFySpreadsheet mode=replace starts from scratch cleanly", async () => {
  assert.equal(formatCellForDisplay("client", "Budget", 57, 70, 1), "100%");
  assert.equal(formatCellForDisplay("client", "Budget", 57, 70, 0), "0%");
  assert.equal(formatCellForDisplay("client", "Budget", 148, 75, 1), "100%");
  assert.equal(formatCellForDisplay("client", "Budget", 148, 75, 0), "0%");

  // A) Per-FY mode: mode='replace' deletes existing FY2 expenses and inserts fresh rows from 150,
  // leaving FY1 expenses, FY2 contractors, and FY2 salaries completely untouched.
  const { supabase, clientId, clientName, masterSheetId, clientSheetId } = makePerFyTenantSetup({
    clientIdNum: 11520,
    clientName: "Cat115 Replace PerFy",
    rollups: { perFyListsEnabled: true },
    budgetItems: [
      {
        id: makeSyntheticUuid(11521),
        client_name: "Cat115 Replace PerFy",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2026-04",
        name: "Keep Employee",
        equiv_salary: 50000,
        start_date: "1-Apr-26",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: { "0": "Keep Employee", "1": 50000, "2": "1-Apr-26", "3": "", "4": "100%" },
      },
      {
        id: makeSyntheticUuid(11522),
        client_name: "Cat115 Replace PerFy",
        section: "contractor",
        sort_order: 126,
        sheet_row_num: 126,
        fy_start_ym: "2026-04",
        name: "Keep Contractor",
        delivery_pct: 1,
        monthly_ym_values: { "2026-04": 1500 },
        raw_scalars: { "0": "Keep Contractor", "4": "100%" },
      },
      {
        id: makeSyntheticUuid(11523),
        client_name: "Cat115 Replace PerFy",
        section: "expense",
        sort_order: 150,
        sheet_row_num: 150,
        fy_start_ym: "2025-04",
        name: "FY1 Rent",
        delivery_pct: 0,
        monthly_ym_values: { "2025-04": 1000 },
        raw_scalars: { "0": "FY1 Rent", "4": "0%" },
      },
      {
        id: makeSyntheticUuid(11524),
        client_name: "Cat115 Replace PerFy",
        section: "expense",
        sort_order: 150,
        sheet_row_num: 150,
        fy_start_ym: "2026-04",
        name: "Old FY2 Software",
        delivery_pct: 0,
        monthly_ym_values: { "2026-04": 400 },
        raw_scalars: { "0": "Old FY2 Software", "4": "0%" },
      },
      {
        id: makeSyntheticUuid(11525),
        client_name: "Cat115 Replace PerFy",
        section: "expense",
        sort_order: 151,
        sheet_row_num: 151,
        fy_start_ym: "2026-04",
        name: "Old FY2 Travel",
        delivery_pct: 0,
        monthly_ym_values: { "2026-04": 250 },
        raw_scalars: { "0": "Old FY2 Travel", "4": "0%" },
      },
    ],
  });

  const resPerFy = await importBudgetFySpreadsheet({
    clientName,
    clientSheetId,
    masterSheetId,
    fyIdx: 1,
    fyStartYm: "2026-04",
    mode: "replace",
    canViewSalaries: true,
    payload: {
      contractors: [],
      expenses: [
        {
          name: "New FY2 Marketing",
          deliveryPct: 25,
          months: [900, 900, 900, 900, 900, 900, 900, 900, 900, 900, 900, 900],
        },
      ],
    },
  });
  assert.equal(resPerFy.success, true);
  assert.equal(resPerFy.importSummary.removedExisting, 2);
  assert.equal(resPerFy.importSummary.expensesUpdated, 1);

  const { data: rowsAfterPerFy } = await supabase
    .from("pulse_budget_items")
    .select("*")
    .eq("client_id", clientId);
  const fy2ExpAfter = rowsAfterPerFy.filter((r) => r.section === "expense" && r.fy_start_ym === "2026-04");
  const fy1ExpAfter = rowsAfterPerFy.filter((r) => r.section === "expense" && r.fy_start_ym === "2025-04");
  const fy2ConAfter = rowsAfterPerFy.filter((r) => r.section === "contractor" && r.fy_start_ym === "2026-04");
  const fy2SalAfter = rowsAfterPerFy.filter((r) => r.section === "salary" && r.fy_start_ym === "2026-04");
  assert.equal(fy2ExpAfter.length, 1);
  assert.equal(fy2ExpAfter[0].name, "New FY2 Marketing");
  assert.equal(fy2ExpAfter[0].sheet_row_num, 150);
  assert.equal(fy2ExpAfter[0].delivery_pct, 0.25);
  assert.equal(fy2ExpAfter[0].monthly_ym_values["2026-04"], 900);
  assert.equal(fy1ExpAfter.length, 1);
  assert.equal(fy1ExpAfter[0].name, "FY1 Rent");
  assert.equal(fy2ConAfter.length, 1);
  assert.equal(fy2ConAfter[0].name, "Keep Contractor");
  assert.equal(fy2SalAfter.length, 1);
  assert.equal(fy2SalAfter[0].name, "Keep Employee");

  // B) Legacy shared-list mode (perFyEnabled=false): wipes FY2-only expense row cleanly while keeping cross-FY row's FY1 value
  const legacySetup = makePerFyTenantSetup({
    clientIdNum: 11530,
    clientName: "Cat115 Replace Legacy",
    rollups: { perFyListsEnabled: false },
    budgetItems: [
      {
        id: makeSyntheticUuid(11531),
        client_name: "Cat115 Replace Legacy",
        section: "expense",
        sort_order: 150,
        sheet_row_num: 150,
        fy_start_ym: null,
        name: "Cross-FY Rent",
        delivery_pct: 0,
        monthly_ym_values: { "2025-04": 1200, "2026-04": 1300 },
        raw_scalars: { "0": "Cross-FY Rent", "4": "0%" },
      },
      {
        id: makeSyntheticUuid(11532),
        client_name: "Cat115 Replace Legacy",
        section: "expense",
        sort_order: 151,
        sheet_row_num: 151,
        fy_start_ym: null,
        name: "FY2-Only Legacy",
        delivery_pct: 0,
        monthly_ym_values: { "2026-04": 300 },
        raw_scalars: { "0": "FY2-Only Legacy", "4": "0%" },
      },
    ],
  });

  const resLegacy = await importBudgetFySpreadsheet({
    clientName: legacySetup.clientName,
    clientSheetId: legacySetup.clientSheetId,
    masterSheetId: legacySetup.masterSheetId,
    fyIdx: 1,
    mode: "replace",
    canViewSalaries: true,
    payload: {
      contractors: [],
      expenses: [
        {
          name: "Fresh FY2 Expense",
          deliveryPct: 0,
          months: [500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500],
        },
      ],
    },
  });
  assert.equal(resLegacy.success, true);

  const { data: legacyRowsAfter } = await legacySetup.supabase
    .from("pulse_budget_items")
    .select("*")
    .eq("client_id", legacySetup.clientId);
  const crossFyRow = legacyRowsAfter.find((r) => r.sheet_row_num === 150);
  const replacedRow = legacyRowsAfter.find((r) => r.sheet_row_num === 151);
  assert.equal(crossFyRow.name, "Cross-FY Rent");
  assert.equal(crossFyRow.monthly_ym_values["2025-04"], 1200, "FY1 value preserved on cross-FY row");
  assert.equal(crossFyRow.monthly_ym_values["2026-04"], 0, "Unlisted cross-FY row zeroed in target FY2");
  assert.equal(replacedRow.name, "Fresh FY2 Expense");
  assert.equal(replacedRow.monthly_ym_values["2026-04"], 500);
});

test("Cat115-12: Per-FY Making up CoS target % isolates B142/BP142/BU142, computes independent R142, and rewrites V142/AK142 Bridge formulas", async () => {
  assert.equal(
    resolveMakingUpCosPctForFy({ making_up_cos_pct: 0.45, raw_scalars: { "1": 0.45 } }, "2026-04", true),
    0.45,
    "Falls back to making_up_cos_pct when _pctByFy absent"
  );
  const sampleItem = {
    making_up_cos_pct: 0.3,
    raw_scalars: { "1": "30%", _pctByFy: { "2025-04": 0.3, "2026-04": 0.6, "2027-04": 0 } },
  };
  assert.equal(resolveMakingUpCosPctForFy(sampleItem, "2025-04", true), 0.3);
  assert.equal(resolveMakingUpCosPctForFy(sampleItem, "2026-04", true), 0.6);
  assert.equal(resolveMakingUpCosPctForFy(sampleItem, "2027-04", true), 0);

  const cal = computeFyCalendar("1-Apr-25", { fyCount: 3 });
  const revMonthly = {};
  for (let m = 0; m < 36; m++) revMonthly[cal.months[m].ym] = 10000;
  const budModel = computeBudgetModel({
    budgetItems: [
      { id: makeSyntheticUuid(11541), section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: revMonthly },
      { id: makeSyntheticUuid(11542), section: "making_up_cos", sheet_row_num: 142, name: "Making up CoS", delivery_pct: 1, making_up_cos_pct: 0.3, raw_scalars: sampleItem.raw_scalars },
    ],
    tenantKeyInfo: { revenue_or_income_mode: "Revenue", direct_costs_mode: "Contractors", use_gross_profit_method: "Yes", profit_share_pct: 0, profit_share_accrual: "None" },
    fyCalendar: cal,
    perFyListsEnabled: true,
  });
  assert.equal(Math.round(budModel.rows.R142[0]), 3000, "FY1 Making up CoS uses 30%");
  assert.equal(Math.round(budModel.rows.R142[12]), 6000, "FY2 Making up CoS uses 60%");
  assert.equal(Math.round(budModel.rows.R142[24]), 0, "FY3 Making up CoS uses 0%");

  const { supabase, clientId, clientName, masterSheetId, clientSheetId } = makePerFyTenantSetup({
    clientIdNum: 11540,
    clientName: "Cat115 MakingUpCoS",
    rollups: { perFyListsEnabled: true },
    budgetItems: [
      {
        id: makeSyntheticUuid(11543),
        client_name: "Cat115 MakingUpCoS",
        section: "making_up_cos",
        sort_order: 142,
        sheet_row_num: 142,
        fy_start_ym: null,
        name: "Making up CoS",
        delivery_pct: 1,
        making_up_cos_pct: 0.45,
        raw_scalars: { "0": "Making up CoS", "1": 0.45, "4": 1 },
      },
    ],
  });

  // Edit FY2 BP142 (col 67) -> 60%
  await saveBudgetBatch({
    clientName,
    clientSheetId,
    masterSheetId,
    fyIdx: 1,
    fyStartYm: "2026-04",
    updates: [{ sheetRow: 142, colIdx: 67, value: "60%" }],
    isSysAdmin: true,
  });
  let { data: r142Row } = await supabase
    .from("pulse_budget_items")
    .select("making_up_cos_pct, raw_scalars")
    .eq("client_id", clientId)
    .eq("sheet_row_num", 142)
    .single();
  assert.deepEqual(r142Row.raw_scalars._pctByFy, { "2025-04": 0.45, "2026-04": 0.6, "2027-04": 0.45 });
  assert.equal(r142Row.making_up_cos_pct, 0.45, "FY1 scalar remains unchanged when editing FY2 BP142");

  // Edit FY1 B142 (col 1) -> 30%
  await saveBudgetBatch({
    clientName,
    clientSheetId,
    masterSheetId,
    fyIdx: 0,
    fyStartYm: "2025-04",
    updates: [{ sheetRow: 142, colIdx: 1, value: "30%" }],
    isSysAdmin: true,
  });
  ({ data: r142Row } = await supabase
    .from("pulse_budget_items")
    .select("making_up_cos_pct, raw_scalars")
    .eq("client_id", clientId)
    .eq("sheet_row_num", 142)
    .single());
  assert.deepEqual(r142Row.raw_scalars._pctByFy, { "2025-04": 0.3, "2026-04": 0.6, "2027-04": 0.45 });
  assert.equal(r142Row.making_up_cos_pct, 0.3);

  // Bridge formula rewrite for V142 & AK142 preserving KeyInfo!$B$15
  const mkGrid = () => Array.from({ length: 145 }, () => new Array(77).fill(""));
  const baselineValues = mkGrid();
  const sheetValues = mkGrid();
  const sheetFormulas = mkGrid();
  const supaValues = mkGrid();
  const supaFormulas = mkGrid();
  supaValues[56][20] = "Name (FY2)";
  supaValues[56][67] = "Equiv salary (FY2)";
  sheetFormulas[141][21] = '=if(KeyInfo!$B$15="Income",(V$26*$B$142)-sumproduct(V126:V141*$E$126:$E$141),(V$10*$B$142)-sumproduct(V126:V141*$E$126:$E$141))';
  sheetFormulas[141][36] = '=if(KeyInfo!$B$15="Income",(AK$26*$B$142)-sumproduct(AK126:AK141*$E$126:$E$141),(AK$10*$B$142)-sumproduct(AK126:AK141*$E$126:$E$141))';

  const diffRes = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues,
    sheetValues,
    sheetFormulas,
    supaValues,
    supaFormulas,
    allowInbound: false,
    directRelationalProjection: true,
  });
  const byA1 = new Map(diffRes.outboundCellChanges.map((ch) => [ch.cellA1, ch]));
  assert.equal(
    byA1.get("V142")?.to,
    '=if(KeyInfo!$B$15="Income",(V$26*$BP$142)-sumproduct(V126:V141*$BS$126:$BS$141),(V$10*$BP$142)-sumproduct(V126:V141*$BS$126:$BS$141))'
  );
  assert.equal(
    byA1.get("AK142")?.to,
    '=if(KeyInfo!$B$15="Income",(AK$26*$BU$142)-sumproduct(AK126:AK141*$BX$126:$BX$141),(AK$10*$BU$142)-sumproduct(AK126:AK141*$BX$126:$BX$141))'
  );
});

test("Cat115-13: Bug A (no V142/AK142 ping-pong) & Bug B (empty FY1 slots stay blank when FY2 uses row)", async () => {
  // 1) Even when stale supaFormulas still has legacy $B$142 / $E$126:$E$141 and supaVal differs from baseline,
  //    computeThreeWayTabMerge must NOT revert already-healed V142/AK142 sheet formulas back to $B$142.
  const mkGrid = () => Array.from({ length: 145 }, () => new Array(77).fill(""));
  const baselineValues = mkGrid();
  const sheetValues = mkGrid();
  const sheetFormulas = mkGrid();
  const supaValues = mkGrid();
  const supaFormulas = mkGrid();

  sheetValues[56][20] = "Name";
  sheetValues[56][67] = "Equiv salary";
  supaValues[56][20] = "Name";
  supaValues[56][67] = "Equiv salary";

  baselineValues[141][21] = 100;
  sheetValues[141][21] = 100;
  supaValues[141][21] = 200; // simulated Making up CoS recalculation in Supabase
  sheetFormulas[141][21] =
    '=if(KeyInfo!$B$15="Income",(V$26*$BP$142)-sumproduct(V126:V141*$BS$126:$BS$141),(V$10*$BP$142)-sumproduct(V126:V141*$BS$126:$BS$141))';
  sheetFormulas[141][36] =
    '=if(KeyInfo!$B$15="Income",(AK$26*$BU$142)-sumproduct(AK126:AK141*$BX$126:$BX$141),(AK$10*$BU$142)-sumproduct(AK126:AK141*$BX$126:$BX$141))';
  supaFormulas[141][21] =
    '=if(KeyInfo!$B$15="Income",(V$26*$B$142)-sumproduct(V126:V141*$E$126:$E$141),(V$10*$B$142)-sumproduct(V126:V141*$E$126:$E$141))';
  supaFormulas[141][36] =
    '=if(KeyInfo!$B$15="Income",(AK$26*$B$142)-sumproduct(AK126:AK141*$E$126:$E$141),(AK$10*$B$142)-sumproduct(AK126:AK141*$E$126:$E$141))';

  const noPingPong = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues,
    sheetValues,
    sheetFormulas,
    supaValues,
    supaFormulas,
    allowInbound: false,
    directRelationalProjection: true,
  });
  const byA1 = new Map(noPingPong.outboundCellChanges.map((c) => [c.cellA1, c]));
  assert.equal(byA1.get("V142"), undefined, "V142 must not ping-pong back to $B$142");
  assert.equal(byA1.get("AK142"), undefined, "AK142 must not ping-pong back to $B$142");
  assert.equal(noPingPong.mergedFormulas[141][21], sheetFormulas[141][21]);
  assert.equal(noPingPong.mergedFormulas[141][36], sheetFormulas[141][36]);

  // 2) projectRelationalTabForBridge:
  //    - Leaves unoccupied FY1 cells blank ("") instead of 0/1 when FY2 occupies rows 59 & 126
  //    - Emits rewritten per-FY formulas in formulas_grid for V142, AK142, and salary template V59
  const { clientName, masterSheetId } = makePerFyTenantSetup({
    clientIdNum: 11550,
    clientName: "Cat115 Bridge Projector Fix",
    rollups: { perFyListsEnabled: true },
    budgetItems: [
      {
        id: makeSyntheticUuid(11551),
        client_name: "Cat115 Bridge Projector Fix",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2025-04",
        name: "FY1 Emp Row58",
        equiv_salary: 50000,
        start_date: "1-Apr-25",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: { "0": "FY1 Emp Row58", "1": 50000, "2": "1-Apr-25", "3": "", "4": "100%" },
      },
      {
        id: makeSyntheticUuid(11552),
        client_name: "Cat115 Bridge Projector Fix",
        section: "salary",
        sort_order: 59,
        sheet_row_num: 59,
        fy_start_ym: "2026-04",
        name: "FY2 Emp Row59",
        equiv_salary: 60000,
        start_date: "1-Apr-26",
        end_date: "",
        delivery_pct: 1,
        custom_formulas: {
          "21": '=if($B59=0,"",if(AND($C59<=V$1,OR($D59>V$1,$D59="")),$F59,""))',
        },
        raw_scalars: { "0": "FY2 Emp Row59", "1": 60000, "2": "1-Apr-26", "3": "", "4": "100%" },
      },
      {
        id: makeSyntheticUuid(11553),
        client_name: "Cat115 Bridge Projector Fix",
        section: "contractor",
        sort_order: 126,
        sheet_row_num: 126,
        fy_start_ym: "2026-04",
        name: "FY2 Con Row126",
        delivery_pct: 1,
        monthly_ym_values: { "2026-04": 1000 },
        raw_scalars: { "0": "FY2 Con Row126", "4": "100%" },
      },
      {
        id: makeSyntheticUuid(11554),
        client_name: "Cat115 Bridge Projector Fix",
        section: "making_up_cos",
        sort_order: 142,
        sheet_row_num: 142,
        fy_start_ym: null,
        name: "Making up CoS",
        making_up_cos_pct: 0.3,
        delivery_pct: 1,
        custom_formulas: {
          "21": '=if(KeyInfo!$B$15="Income",(V$26*$B$142)-sumproduct(V126:V141*$E$126:$E$141),(V$10*$B$142)-sumproduct(V126:V141*$E$126:$E$141))',
          "36": '=if(KeyInfo!$B$15="Income",(AK$26*$B$142)-sumproduct(AK126:AK141*$E$126:$E$141),(AK$10*$B$142)-sumproduct(AK126:AK141*$E$126:$E$141))',
        },
        raw_scalars: {
          "0": "Making up CoS",
          "1": 0.3,
          "4": "100%",
          _pctByFy: { "2025-04": 0.3, "2026-04": 0.6, "2027-04": 0 },
        },
      },
    ],
  });

  const sbCtx = await resolveSupabaseSheetContext({ clientName, masterSheetId });
  const projected = await projectRelationalTabForBridge(sbCtx, "Budget");
  assert.equal(projected.values_grid[58]?.[1] ?? "", "", "Empty FY1 salary cell B59 must stay blank");
  assert.equal(projected.values_grid[58]?.[4] ?? "", "", "Empty FY1 del% cell E59 must stay blank");
  assert.equal(projected.values_grid[125]?.[4] ?? "", "", "Empty FY1 contractor del% E126 must stay blank");
  assert.equal(projected.values_grid[58]?.[67], 60000, "FY2 BP59 populated");
  assert.equal(projected.values_grid[125]?.[70], "100%", "FY2 BS126 populated");

  assert.equal(
    projected.formulas_grid[58]?.[21],
    '=if($BP59=0,"", if(AND($BQ59<=V$1,OR($BR59>V$1,$BR59="")),$BT59,""))',
    "Projected V59 formula uses $BP59..$BT59"
  );
  assert.equal(
    projected.formulas_grid[141]?.[21],
    '=if(KeyInfo!$B$15="Income",(V$26*$BP$142)-sumproduct(V126:V141*$BS$126:$BS$141),(V$10*$BP$142)-sumproduct(V126:V141*$BS$126:$BS$141))',
    "Projected V142 formula uses $BP$142 and $BS$126:$BS$141"
  );
  assert.equal(
    projected.formulas_grid[141]?.[36],
    '=if(KeyInfo!$B$15="Income",(AK$26*$BU$142)-sumproduct(AK126:AK141*$BX$126:$BX$141),(AK$10*$BU$142)-sumproduct(AK126:AK141*$BX$126:$BX$141))',
    "Projected AK142 formula uses $BU$142 and $BX$126:$BX$141"
  );
});

test("Cat115-14: Bug C (_salaryRuleCells atomic cleanup) & Bug D (cleared employee preserves Google Sheet template formula)", async () => {
  // 1) Clearing a Budget salary row must preserve $F/$BT/$BY template formulas on Google Sheet,
  //    while still allowing numeric rule override formulas (AB58) to be restored back to $BT58.
  const mkGrid = () => Array.from({ length: 65 }, () => new Array(77).fill(""));
  const baselineValues = mkGrid();
  const sheetValues = mkGrid();
  const sheetFormulas = mkGrid();
  const supaValues = mkGrid();
  const supaFormulas = mkGrid();

  sheetValues[56][20] = "Name";
  sheetValues[56][67] = "Equiv salary";
  supaValues[56][20] = "Name";
  supaValues[56][67] = "Equiv salary";

  // Cleared FY2 employee at row 59 (V59, col0=21): Sheet keeps template formula, Supabase employee deleted
  const v59Template = '=if($BP59=0,"", if(AND($BQ59<=V$1,OR($BR59>V$1,$BR59="")),$BT59,""))';
  sheetFormulas[58][21] = v59Template;
  sheetValues[58][21] = 4838.52;
  baselineValues[58][21] = 4838.52;
  supaValues[58][20] = "";
  supaValues[58][21] = "";
  supaFormulas[58][21] = "";

  // Overwritten FY2 employee at row 58 (AB58, col0=27): Sheet holds stale numeric rule formula, Supabase restores $BT58
  sheetFormulas[57][27] = '=if($BP58=0,"", if(AND($BQ58<=AB$1,OR($BR58>AB$1,$BR58="")),7637.52,""))';
  sheetValues[57][27] = 7637.52;
  baselineValues[57][27] = 7637.52;
  supaValues[57][20] = "Angie Passmore";
  supaValues[57][27] = 3511.02;
  supaFormulas[57][27] = '=if($BP58=0,"", if(AND($BQ58<=AB$1,OR($BR58>AB$1,$BR58="")),$BT58,""))';

  const resMerge = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues,
    sheetValues,
    sheetFormulas,
    supaValues,
    supaFormulas,
    allowInbound: false,
    directRelationalProjection: true,
    authorizedRowReorder: { minRow0: 57, maxRow0: 111, expiresAt: new Date(Date.now() + 60000).toISOString() },
  });
  const byA1 = new Map(resMerge.outboundCellChanges.map((c) => [c.cellA1, c]));
  assert.equal(byA1.get("V59"), undefined, "Cleared FY2 employee slot V59 must preserve Sheet template formula (zero outbound wipe)");
  assert.equal(resMerge.mergedFormulas[58][21], v59Template, "mergedFormulas keeps V59 template formula intact");
  assert.equal(resMerge.nextBaselineValues[58]?.[21] ?? "", "", "Baseline V59 resets cleanly to blank");
  assert.equal(byA1.get("AB58")?.to, supaFormulas[57][27], "AB58 stale numeric rule formula is replaced with $BT58");
  assert.equal(byA1.get("AB58")?.isFormula, true);

  // 2) applyPullLatestEmployees overwriteAll on FY2 atomically prunes FY2 _salaryRuleCells into _prevSalaryRuleCells while preserving FY3
  const bobFy2Id = makeSyntheticUuid(11561);
  const bobFy3Id = makeSyntheticUuid(11562);
  const { supabase, clientId, clientName, masterSheetId, clientSheetId } = makePerFyTenantSetup({
    clientIdNum: 11560,
    clientName: "Cat115 RuleCells Prune",
    employees: [
      {
        id: makeSyntheticUuid(11563),
        client_name: "Cat115 RuleCells Prune",
        employee_name: "Actual Angie",
        sort_order: 55,
        equiv_salary: 36500,
        start_date: "1-Jan-21",
        end_date: "",
        delivery_pct: 1,
      },
    ],
    budgetItems: [
      {
        id: bobFy2Id,
        client_name: "Cat115 RuleCells Prune",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2026-04",
        name: "Bob FY2",
        equiv_salary: 72000,
        start_date: "1-Apr-26",
        end_date: "",
        delivery_pct: 0.5,
        raw_scalars: { "0": "Bob FY2", "1": 72000, "2": "1-Apr-26", "3": "", "4": "50%" },
      },
      {
        id: bobFy3Id,
        client_name: "Cat115 RuleCells Prune",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2027-04",
        name: "Bob FY3",
        equiv_salary: 72000,
        start_date: "1-Apr-27",
        end_date: "",
        delivery_pct: 0.5,
        raw_scalars: { "0": "Bob FY3", "1": 72000, "2": "1-Apr-27", "3": "", "4": "50%" },
      },
    ],
    rollups: {
      perFyListsEnabled: true,
      _salaryRuleCells: {
        "58:27": 7637.52,
        "58:42": 7637.52,
      },
      salaryIncreaseRules: [
        {
          id: makeSyntheticUuid(11564),
          fyStartYm: "2027-04",
          scope: "employee",
          employeeId: bobFy3Id,
          sheetRow: 58,
          employeeName: "Bob FY3",
          adjustmentType: "pct",
          value: 10,
          effectiveDate: "1-Oct-27",
          enabled: true,
        },
      ],
    },
  });

  await applyPullLatestEmployees({
    clientName,
    clientSheetId,
    masterSheetId,
    selectedFyIdx: 1,
    fyStartYm: "2026-04",
    overwriteAll: true,
    updates: [],
    additions: [
      {
        name: "Actual Angie",
        equivSalary: 36500,
        startDate: "1-Jan-21",
        endDate: "",
        deliveryPct: 100,
      },
    ],
    removeSheetRows: [],
    removeBudgetItemUuids: [],
    userEmail: "test@pulse.local",
  });

  const { data: nbAfter } = await supabase
    .from("pulse_nb_to_find")
    .select("budget_rollups")
    .eq("client_id", clientId)
    .maybeSingle();
  assert.equal(nbAfter?.budget_rollups?._salaryRuleCells?.["58:27"], undefined, "FY2 rule cell 58:27 pruned");
  assert.equal(nbAfter?.budget_rollups?._prevSalaryRuleCells?.["58:27"], true, "FY2 rule cell 58:27 recorded in _prevSalaryRuleCells");
  assert.notEqual(nbAfter?.budget_rollups?._salaryRuleCells?.["58:42"], undefined, "FY3 rule cell 58:42 preserved");
});

// ─────────────────────────────────────────────────────────────────────────────
// 15. READ-ONLY COPY SECTION PREVIEW, COPY PLAN PARITY & API PERMISSIONS
// ─────────────────────────────────────────────────────────────────────────────
test("Cat115-15: previewCopyBudgetSectionFromPrevFy, computeBudgetSectionCopyPlan, and /api/pma/budget preview contracts", async () => {
  const stayId = makeSyntheticUuid(11570);
  const leaverId = makeSyntheticUuid(11571);
  const targetExistId = makeSyntheticUuid(11572);
  const conId = makeSyntheticUuid(11573);
  const expId = makeSyntheticUuid(11574);

  const { clientId, clientName, masterSheetId, clientSheetId } = makePerFyTenantSetup({
    clientIdNum: 11570,
    clientName: "Cat115 Preview Copy Co",
    budgetItems: [
      {
        id: stayId,
        client_name: "Cat115 Preview Copy Co",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2025-04",
        name: "Stay Alice",
        equiv_salary: 50000,
        start_date: "1-Apr-24",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: { "0": "Stay Alice", "1": 50000, "2": "1-Apr-24", "3": "", "4": "100%" },
      },
      {
        id: leaverId,
        client_name: "Cat115 Preview Copy Co",
        section: "salary",
        sort_order: 59,
        sheet_row_num: 59,
        fy_start_ym: "2025-04",
        name: "Left Bob",
        equiv_salary: 40000,
        start_date: "1-Apr-24",
        end_date: "15-Dec-25",
        delivery_pct: 0,
        raw_scalars: { "0": "Left Bob", "1": 40000, "2": "1-Apr-24", "3": "15-Dec-25", "4": "0%" },
      },
      {
        id: targetExistId,
        client_name: "Cat115 Preview Copy Co",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: "2026-04",
        name: "Stay Alice",
        equiv_salary: 52000,
        start_date: "1-Apr-26",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: { "0": "Stay Alice", "1": 52000, "2": "1-Apr-26", "3": "", "4": "100%" },
      },
      {
        id: conId,
        client_name: "Cat115 Preview Copy Co",
        section: "contractor",
        sort_order: 126,
        sheet_row_num: 126,
        fy_start_ym: "2025-04",
        name: "Subco A",
        delivery_pct: 1,
        monthly_values: { "6": 1500, "7": 1600 },
        monthly_ym_values: { "2025-04": 1500, "2025-05": 1600 },
        raw_scalars: { "0": "Subco A", "4": "100%" },
      },
      {
        id: expId,
        client_name: "Cat115 Preview Copy Co",
        section: "expense",
        sort_order: 150,
        sheet_row_num: 150,
        fy_start_ym: "2025-04",
        name: "Rent",
        delivery_pct: 0,
        monthly_values: { "6": 2000, "7": 2000 },
        monthly_ym_values: { "2025-04": 2000, "2025-05": 2000 },
        raw_scalars: { "0": "Rent", "4": "0%" },
      },
    ],
    rollups: {
      perFyListsEnabled: true,
      salaryIncreaseRules: [
        {
          id: "rule-all",
          fyStartYm: "2025-04",
          scope: "all",
          excludedEmployeeIds: [stayId],
          excludedSheetRows: [58],
          excludedEmployeeNames: ["Stay Alice"],
          adjustmentType: "pct",
          value: 4,
          effectiveDate: "1-Jul-25",
          label: "Annual inflation",
          enabled: true,
        },
        {
          id: "rule-leaver",
          fyStartYm: "2025-04",
          scope: "employee",
          employeeId: leaverId,
          sheetRow: 59,
          employeeName: "Left Bob",
          adjustmentType: "fixed",
          value: 2000,
          effectiveDate: "1-Oct-25",
          enabled: true,
        },
      ],
    },
  });

  // 1) Salary preview resolves FY26/FY27/FY28 labels and strips sheet coordinates
  const salPreview = await previewCopyBudgetSectionFromPrevFy({
    clientName,
    clientSheetId,
    masterSheetId,
    section: "salary",
    targetFyIdx: 1,
    sourceFyIdx: 0,
  });
  assert.equal(salPreview.success, true);
  assert.equal(salPreview.sourceFyLabel, "FY26");
  assert.equal(salPreview.targetFyLabel, "FY27");
  assert.equal(salPreview.targetExistingCount, 1);
  assert.equal(salPreview.sourceItems.length, 2);
  assert.equal(salPreview.sourceItems[0].isHistoricalLeaver, false);
  assert.equal(salPreview.sourceItems[0].existsInTarget, true);
  assert.equal(salPreview.sourceItems[1].isHistoricalLeaver, true);
  assert.equal(salPreview.sourceRules.length, 2);
  assert.equal(salPreview.sourceRules[0].shiftedEffectiveDate, "1-Jul-26");
  assert.equal(salPreview.availableSourceFys.length, 2);
  assert.deepEqual(
    salPreview.availableSourceFys.map((f) => ({ label: f.label, itemCount: f.itemCount, ruleCount: f.ruleCount })),
    [
      { label: "FY26", itemCount: 2, ruleCount: 2 },
      { label: "FY28", itemCount: 0, ruleCount: 0 },
    ]
  );

  // Assert zero sheet coordinates exposed in preview items or rules
  for (const it of salPreview.sourceItems) {
    assert.equal("sheetRow" in it, false);
    assert.equal("sheet_row_num" in it, false);
  }
  for (const r of salPreview.sourceRules) {
    assert.equal("sheetRow" in r, false);
    assert.equal("excludedSheetRows" in r, false);
  }

  // 2) computeBudgetSectionCopyPlan matches every option combination
  const planReplaceExclude = computeBudgetSectionCopyPlan({
    ...salPreview,
    excludeHistoricalLeavers: true,
    copySalaryIncreaseRules: true,
    replaceExisting: true,
  });
  assert.deepEqual(planReplaceExclude.itemsToCopy.map((i) => i.name), ["Stay Alice"]);
  assert.deepEqual(planReplaceExclude.excludedLeavers.map((i) => i.name), ["Left Bob"]);
  assert.equal(planReplaceExclude.rulesToCopy.length, 1);
  assert.deepEqual(planReplaceExclude.rulesToCopy[0].remappedExcludedNames, ["Stay Alice"]);
  assert.equal(planReplaceExclude.skippedRules.length, 1);
  assert.equal(planReplaceExclude.skippedRules[0].skipReason, "employee_left");
  assert.equal(planReplaceExclude.replacingExistingCount, 1);
  assert.equal(planReplaceExclude.canCopy, true);

  const planAddMissingExclude = computeBudgetSectionCopyPlan({
    ...salPreview,
    excludeHistoricalLeavers: true,
    copySalaryIncreaseRules: true,
    replaceExisting: false,
  });
  assert.equal(planAddMissingExclude.itemsToCopy.length, 0);
  assert.equal(planAddMissingExclude.skippedExisting.length, 1);
  assert.equal(planAddMissingExclude.skippedExisting[0].skipReason, "already_in_target");
  assert.equal(planAddMissingExclude.canCopy, true, "All-employee rule still copies when checkbox checked");

  const planAddMissingNoRules = computeBudgetSectionCopyPlan({
    ...salPreview,
    excludeHistoricalLeavers: true,
    copySalaryIncreaseRules: false,
    replaceExisting: false,
  });
  assert.equal(planAddMissingNoRules.canCopy, false);

  const planIncludeLeavers = computeBudgetSectionCopyPlan({
    ...salPreview,
    excludeHistoricalLeavers: false,
    copySalaryIncreaseRules: true,
    replaceExisting: true,
  });
  assert.deepEqual(planIncludeLeavers.itemsToCopy.map((i) => i.name), ["Stay Alice", "Left Bob"]);
  assert.equal(planIncludeLeavers.rulesToCopy.length, 2);
  assert.equal(planIncludeLeavers.skippedRules.length, 0);

  const planOverflow = computeBudgetSectionCopyPlan({
    section: "contractor",
    sourceItems: Array.from({ length: 5 }, (_, i) => ({ sourceKey: `c${i}`, name: `C${i}`, normName: `c${i}` })),
    targetExistingNorms: [],
    targetExistingCount: 12,
    slotCapacity: 15,
    usedTargetSlotCount: 12,
    replaceExisting: false,
  });
  assert.equal(planOverflow.freeSlotCount, 3);
  assert.equal(planOverflow.exceedsSlotCap, true);
  assert.equal(planOverflow.canCopy, false);

  // 3) Contractor & expense previews carry annualTotal & nonZeroMonthCount
  const conPreview = await previewCopyBudgetSectionFromPrevFy({
    clientName,
    clientSheetId,
    masterSheetId,
    section: "contractor",
    targetFyIdx: 1,
    sourceFyIdx: 0,
  });
  assert.equal(conPreview.sourceItems.length, 1);
  assert.equal(conPreview.sourceItems[0].annualTotal, 3100);
  assert.equal(conPreview.sourceItems[0].nonZeroMonthCount, 2);

  const expPreview = await previewCopyBudgetSectionFromPrevFy({
    clientName,
    clientSheetId,
    masterSheetId,
    section: "expense",
    targetFyIdx: 2,
    sourceFyIdx: 1,
  });
  assert.equal(expPreview.sourceFyLabel, "FY27");
  assert.equal(expPreview.targetFyLabel, "FY28");
  assert.equal(expPreview.sourceItems.length, 0);

  // 4) /api/pma/budget handler enforces salary permission and read-only preview vs write gate
  const { req: restrReq, res: restrRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "preview_copy_budget_section_from_prev_fy",
      clientId,
      clientName,
      section: "salary",
      targetFyIdx: 1,
      sourceFyIdx: 0,
    },
    sessionUser: {
      email: "senior@gothrive.uk",
      role: "Senior (Restricted)",
      isAdmin: false,
      assignedClients: [clientName],
    },
  });
  await pmaBudgetHandler(restrReq, restrRes);
  assert.equal(restrRes.statusCode, 403);

  const { req: roPreviewReq, res: roPreviewRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "preview_copy_budget_section_from_prev_fy",
      clientId,
      clientName,
      section: "salary",
      targetFyIdx: 1,
      sourceFyIdx: 0,
    },
    sessionUser: {
      email: "readonly@gothrive.uk",
      role: "Admin",
      isAdmin: true,
      isReadOnly: true,
    },
  });
  await pmaBudgetHandler(roPreviewReq, roPreviewRes);
  assert.equal(roPreviewRes.statusCode, 403, "Read-only session cannot access PMA budget endpoint");

  const { req: adminPreviewReq, res: adminPreviewRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "preview_copy_budget_section_from_prev_fy",
      clientId,
      clientName,
      section: "salary",
      targetFyIdx: 1,
      sourceFyIdx: 0,
    },
    sessionUser: {
      email: "admin@gothrive.uk",
      role: "Admin",
      isAdmin: true,
    },
  });
  await pmaBudgetHandler(adminPreviewReq, adminPreviewRes);
  assert.equal(adminPreviewRes.statusCode, 200);
  assert.equal(adminPreviewRes.body.success, true);
  assert.equal(adminPreviewRes.body.sourceFyLabel, "FY26");

  const { req: unauthMgrReq, res: unauthMgrRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "preview_copy_budget_section_from_prev_fy",
      clientId,
      clientName,
      section: "salary",
      targetFyIdx: 1,
      sourceFyIdx: 0,
    },
    sessionUser: {
      email: "other-cm@gothrive.uk",
      role: "ClientManager",
      isAdmin: false,
      assignedClients: ["Other Client"],
    },
  });
  await pmaBudgetHandler(unauthMgrReq, unauthMgrRes);
  assert.equal(unauthMgrRes.statusCode, 403);

  const { req: mgrReq, res: mgrRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "preview_copy_budget_section_from_prev_fy",
      clientId,
      clientName,
      section: "salary",
      targetFyIdx: 1,
      sourceFyIdx: 0,
    },
    sessionUser: {
      email: "cm@gothrive.uk",
      role: "ClientManager",
      isAdmin: false,
      assignedClients: [clientName],
    },
  });
  await pmaBudgetHandler(mgrReq, mgrRes);
  assert.equal(mgrRes.statusCode, 200);
  assert.equal(mgrRes.body.success, true);
  assert.equal(mgrRes.body.sourceItems.length, 2);

  // 5) Legacy (perFyListsEnabled: false, fy_start_ym: null) preview performs virtual lazy-migration with zero DB writes
  const legacyEmpId = makeSyntheticUuid(11580);
  const legSetup = makePerFyTenantSetup({
    clientIdNum: 11580,
    clientName: "Cat115 Legacy Preview Co",
    budgetItems: [
      {
        id: legacyEmpId,
        client_name: "Cat115 Legacy Preview Co",
        section: "salary",
        sort_order: 58,
        sheet_row_num: 58,
        fy_start_ym: null,
        name: "Legacy Sam",
        equiv_salary: 48000,
        start_date: "1-Apr-24",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: { "0": "Legacy Sam", "1": 48000, "2": "1-Apr-24", "3": "", "4": "100%" },
      },
    ],
    rollups: {
      salaryIncreaseRules: [
        {
          id: "leg-rule-1",
          scope: "employee",
          employeeId: legacyEmpId,
          sheetRow: 58,
          employeeName: "Legacy Sam",
          adjustmentType: "pct",
          value: 5,
          effectiveDate: "1-Jul-25",
          enabled: true,
        },
      ],
    },
  });
  const legPreview = await previewCopyBudgetSectionFromPrevFy({
    clientName: legSetup.clientName,
    clientSheetId: legSetup.clientSheetId,
    masterSheetId: legSetup.masterSheetId,
    section: "salary",
    targetFyIdx: 1,
    sourceFyIdx: 0,
  });
  assert.equal(legPreview.sourceItems.length, 1);
  assert.equal(legPreview.sourceItems[0].name, "Legacy Sam");
  assert.equal(legPreview.sourceRules.length, 1);
  assert.equal(legPreview.sourceRules[0].shiftedEffectiveDate, "1-Jul-26");
  const legItemsAfter = legSetup.supabase.__getRows("pulse_budget_items");
  assert.equal(legItemsAfter[0].fy_start_ym, null, "Legacy preview must not mutate fy_start_ym");
  const legNbAfter = legSetup.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(legNbAfter.budget_rollups.perFyListsEnabled, undefined, "Legacy preview must not mutate perFyListsEnabled");
});
