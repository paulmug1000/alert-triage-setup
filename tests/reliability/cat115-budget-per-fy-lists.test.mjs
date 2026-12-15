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
} = await import("../../utils/budgetCalcHelper.js");

const { computeBudgetModel } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { preloadClientRelationalInputsBundle } = await import("../../services/relationalInputsService.js");
const { reconstructBridgeInputsTabFromBundle } = await import(
  "../../services/sheetBridge/sheetBridgeTabReconstructor.js"
);
const { projectRelationalTabForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const { copyBudgetSectionFromPrevFy, applyPullLatestEmployees } = await import(
  "../../services/budgetPmaService.js"
);
const { previewPullBudgetSalaryIncreaseRules } = await import("../../services/salariesService.js");
const { default: portalSalariesHandler } = await import("../../pages/api/portal/salaries.js");
const { planOutboundTabProtectionRequests_ } = await import(
  "../../services/sheetBridge/sheetBridgeProtectionService.js"
);
const { isBudgetCellEditable } = await import("../../services/viewsService.js");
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

  // 1. Reject copying from empty FY3 into FY2 before any mutation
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
    (err) => err?.statusCode === 400 && /No employees found in FY3/.test(err.message)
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
  const budgetViewSrc = readRel("components/BudgetView.jsx");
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

  assert.ok(expenseModalsSrc.includes("getBudgetFyMetaCols(targetFyIdx, perFyListsEnabled)"), "computeBudgetExpenseBulkCopyPlan uses per-FY meta cols");
  assert.ok(expenseModalsSrc.includes("crossFy"), "computeBudgetExpenseBulkCopyPlan matches categories across FYs by normalized name");

  assert.ok(apiBudgetSrc.includes('action === "copy_budget_section_from_prev_fy"'), "API route supports copy_budget_section_from_prev_fy");
  assert.ok(apiBudgetSrc.includes('section === "salary" && !canViewSalariesAndDividends(sessionUser)'), "API gates salary copy behind canViewSalariesAndDividends");
  assert.ok(apiBudgetSrc.includes("budgetItemMetaByFyAndRow"), "API redacts budgetItemMetaByFyAndRow for restricted users");

  assert.ok(backfillSrc.includes("--apply") && backfillSrc.includes("0051_budget_per_fy_lists.sql"), "Backfill defaults to dry-run and guards on 0051 schema");
});
