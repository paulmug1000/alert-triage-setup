import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
/**
 * Category 173: Phase 12 Stage 4 — Pure-Entity Portal/PMA Views, Operating Inputs,
 * Product Decisions #2 (multi-row dividends) & #3 (GPbyPL Row 19 -> R113),
 * Uncapped N-FY PMA Budget, Watchdog Check #23 & Hourly Parity Suite.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SYSTEM_VERSION } from "../../config/version.js";
import { DAG_VECTORS_VERSION } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { computeOutgoingsRollups, computeBudgetModel } from "../../services/calcEngine/outgoingsCalc.js";
import { computeGpByPl, computeCash } from "../../services/calcEngine/statementsCalc.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { buildCashSalariesBreakdownNodes } from "../../services/performanceExpansionHelper.js";
import {
  NB_FIELD_KEY_TO_LEGACY_ROW,
  NB_LEGACY_ROW_TO_FIELD_KEY,
  resolveNbSemanticFieldKey,
  nbFieldKeyToLegacyRowNum,
} from "../../utils/nbToFindFillHelpers.js";
import { resolveBudgetFyContext_ } from "../../services/budgetPmaService.js";
import { auditPhase12Stage4InputsAndBudgetIntegrity } from "../../services/systemHealthWatchdog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readSrc(relPath) { return readModuleFamilySource(ROOT, relPath); }

test("Cat173.1: SYSTEM_VERSION >= 2.991, DAG_VECTORS_VERSION >= 4, deferred getSheetsClient & NB semantic fieldKey", () => {
  assert.ok(Number(SYSTEM_VERSION) >= 2.991, `Expected SYSTEM_VERSION >= 2.991, got ${SYSTEM_VERSION}`);
  assert.ok(DAG_VECTORS_VERSION >= 4, `Expected DAG_VECTORS_VERSION >= 4, got ${DAG_VECTORS_VERSION}`);

  // save-table-data.js defers getSheetsClient() past Supabase auth & entityWrites while preserving Cat6 F6.3 A1 guard
  const saveTableSrc = readSrc("pages/api/portal/save-table-data.js");
  assert.ok(saveTableSrc.includes("isSupabaseControlPlaneActive"), "save-table-data must check Supabase control plane before Sheets");
  assert.ok(saveTableSrc.includes("const ensureSheets = async () =>"), "save-table-data must lazy-load getSheetsClient()");
  assert.ok(
    !/try\s*\{\s*sheets\s*=\s*await\s+getSheetsClient\(\);/.test(saveTableSrc),
    "save-table-data must not eagerly call getSheetsClient() at top of try block"
  );
  assert.ok(saveTableSrc.includes("directRes?.handled"), "save-table-data must preserve updates/directRes guard");

  // PortalNBToFindView + nbToFindFillHelpers canonical semantic fieldKey mapping
  assert.equal(NB_FIELD_KEY_TO_LEGACY_ROW.manual_revenue_targets, 3);
  assert.equal(NB_FIELD_KEY_TO_LEGACY_ROW.manual_direct_costs, 5);
  assert.equal(NB_FIELD_KEY_TO_LEGACY_ROW.total_income_targets, 10);
  assert.equal(NB_FIELD_KEY_TO_LEGACY_ROW.use_nb_flags, 25);
  assert.equal(NB_LEGACY_ROW_TO_FIELD_KEY[3], "manual_revenue_targets");
  assert.equal(resolveNbSemanticFieldKey(5), "manual_direct_costs");
  assert.equal(resolveNbSemanticFieldKey("total_income_targets"), "total_income_targets");
  assert.equal(nbFieldKeyToLegacyRowNum("use_nb_flags"), 25);

  const nbViewSrc = readSrc("components/portal/PortalNBToFindView.jsx");
  assert.ok(nbViewSrc.includes('fieldKey: "total_income_targets"'), "setYearModal should use semantic fieldKey");
  assert.ok(nbViewSrc.includes("resolveNbSemanticFieldKey"), "PortalNBToFindView should resolve semantic fieldKey");
});

test("Cat173.2: Decision #2 multi-row dividends & Decision #3 GPbyPL Row 19 -> R113", () => {
  const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 3 });
  const m0Ym = fyCalendar.months[0].ym;
  const tenantKeyInfo = {
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    vat_rate: 0.2,
    profit_share_pct: 0.1,
    profit_share_switch: "Yes",
    profit_share_payment: "Monthly",
    fy_start_date: "2025-04-01",
    currency_symbol: "£",
    thousands_separator: ",",
  };

  // Two contractors: row 12 (£2,000, 100% delivery) and row 49 (£500, 100% delivery)
  // Three dividend rows: pinned row 118 (£1,000 @ 50%), unpinned div B (£2,000 @ 100%), unpinned div C (£500 @ 0%)
  // Total dividends R118 = 3,500; delivery = 500 + 2000 + 0 = 2,500; non-delivery = 1,000
  const outgoingItems = [
    {
      id: "c-12",
      section: "contractor",
      sheet_row_num: 12,
      name: "Contractor A",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      monthly_ym_amounts: { [m0Ym]: 2000 },
      monthly_amounts: { 6: 2000 },
      raw_scalars: { 5: 1 },
    },
    {
      id: "c-49",
      section: "contractor",
      sheet_row_num: 49,
      name: "Contractor 49",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      monthly_ym_amounts: { [m0Ym]: 500 },
      monthly_amounts: { 6: 500 },
      raw_scalars: { 5: 1 },
    },
    {
      id: "d-118",
      section: "dividend",
      sheet_row_num: 118,
      name: "Director A dividend",
      delivery_pct: 0.5,
      monthly_ym_amounts: { [m0Ym]: 1000 },
      monthly_amounts: { 6: 1000 },
    },
    {
      id: "d-u1",
      section: "dividend",
      sheet_row_num: null,
      name: "Director B dividend",
      delivery_pct: 1.0,
      monthly_ym_amounts: { [m0Ym]: 2000 },
      monthly_amounts: {},
    },
    {
      id: "d-u2",
      section: "dividend",
      sheet_row_num: null,
      name: "Director C dividend",
      delivery_pct: 0.0,
      monthly_ym_amounts: { [m0Ym]: 500 },
      monthly_amounts: {},
    },
  ];

  const calcsRollups = fyCalendar.months.map((m, idx) => ({
    ym: m.ym,
    confirmed_revenue: idx === 0 ? 15000 : 0,
    confirmed_direct_costs: 0,
    pipeline_revenue: 0,
    pipeline_direct_costs: 0,
    confirmed_cash_in: idx === 0 ? 15000 : 0,
    pipeline_cash_in: 0,
  }));
  const salariesResult = {
    monthlyRollups: fyCalendar.months.map(() => ({
      grossStaffCost: 1000,
      netDeliveryStaffCost: 1000,
      netNonDeliveryStaffCost: 0,
      statutoryRecoveryClaimed: 0,
    })),
  };

  const outRes = computeOutgoingsRollups({
    outgoingItems,
    contractorEntries: [],
    salariesResult,
    calcsRollups,
    nbToFindResult: { R18: new Array(36).fill(0), R23: new Array(36).fill(0) },
    rechargedByMonth: new Array(36).fill(0),
    tenantKeyInfo,
    fyCalendar,
  });

  assert.equal(outRes.dividendItemsCount, 3);
  assert.equal(outRes.R118[0], 3500, "R118 must sum all 3 dividend rows");
  assert.equal(outRes.divDelByMonth[0], 2500, "divDelByMonth must weight each dividend row by its own delivery_pct");
  assert.equal(outRes.divNonDelByMonth[0], 1000, "divNonDelByMonth must equal total - delivery");
  assert.equal(outRes.R120[0], 2500, "R120 must reflect multi-row delivery dividends");
  assert.equal(outRes.R121[0], 1000, "R121 must reflect multi-row non-delivery dividends");
  assert.equal(outRes.R113[0], 2500, "R113 must sum both delivery contractors (2000 + 500)");

  // Decision #3: GPbyPL Row 19 uses R113 (2500) by default, NOT row 49 (500); legacy opt-in restores row 49 (500)
  const gpNew = computeGpByPl({
    calcsRollups,
    outgoingsResult: outRes,
    dashboardResult: { rows: { R13: new Array(36).fill(0), R14: new Array(36).fill(0) } },
    tenantKeyInfo,
  });
  assert.equal(gpNew.rows.R19[0], 2500, "GPbyPL R19 must equal total delivery contractors (R113)");
  assert.equal(gpNew.rows.R201[0], 2500, "GPbyPL R201 must equal summed delivery dividends (divDelByMonth)");

  const gpLegacy = computeGpByPl({
    calcsRollups,
    outgoingsResult: outRes,
    dashboardResult: { rows: { R13: new Array(36).fill(0), R14: new Array(36).fill(0) } },
    tenantKeyInfo,
    useLegacyGpByPlRow49: true,
  });
  assert.equal(gpLegacy.rows.R19[0], 500, "Legacy GPbyPL flag must reproduce row 49 for pre-v4 parity sweeps");

  // Cashflow Dividends outgoing uses summed R118
  const cashRes = computeCash({
    calcsRollups,
    outgoingsResult: outRes,
    salariesResult,
    vatResult: { rows: { R44: new Array(36).fill(0) } },
    dashboardResult: { rows: {} },
    tenantKeyInfo,
    fyCalendar,
  });
  assert.equal(Math.abs(cashRes.rows.R10[0]), 3500, "Cashflow dividends outgoing must reflect summed R118 (3500)");

  // computeBudgetModel sums multiple section='dividend' rows
  const budRes = computeBudgetModel({
    budgetItems: [
      {
        id: "bd-119",
        section: "dividend",
        sheet_row_num: 119,
        name: "Director A",
        delivery_pct: 0.5,
        monthly_ym_values: { [m0Ym]: 1000 },
      },
      {
        id: "bd-u1",
        section: "dividend",
        sheet_row_num: null,
        name: "Director B",
        delivery_pct: 0.2,
        monthly_ym_values: { [m0Ym]: 500 },
      },
    ],
    tenantKeyInfo,
    fyCalendar,
  });
  assert.equal(budRes.rows.R119[0], 1500, "Budget R119 must sum all section='dividend' rows");
  assert.equal(budRes.rows.R121[0], 600, "Budget R121 must weight each dividend row (500 + 100)");
  assert.equal(budRes.rows.R122[0], 900, "Budget R122 must equal 1500 - 600");
  assert.equal(budRes.breakdown.dividendRows.length, 2, "Budget breakdown must expose individual dividendRows");
});

test("Cat173.3: metricSeriesService scopes/R9 fix, >50 employee Cash Salaries expansion & series-first portal routes", () => {
  const msSrc = readSrc("services/metricSeriesService.js");
  assert.ok(msSrc.includes('"outgoings", "salaries"'), "metricSeriesService must load outgoings & salaries SQL scopes");
  assert.ok(msSrc.includes("const r9ContrVec = outRes.R9 || [];"), "metricSeriesService must not hijack R9 via rowValuesBySheetNum.get(9)");

  const cashRouteSrc = readSrc("pages/api/portal/cash.js");
  assert.ok(cashRouteSrc.includes("const canTrySeries ="), "cash.js must attempt series before loadRelationalFinancialGrids");
  const budgetRouteSrc = readSrc("pages/api/portal/budget.js");
  assert.ok(budgetRouteSrc.includes("const canTrySeries ="), "budget.js must attempt series before Performance grid reconstruction");
  const portalDataSrc = readSrc("services/portalDataService.js");
  assert.ok(portalDataSrc.includes("const canTrySeries ="), "portalDataService.js must attempt series before Dashboard/Year0 grid load");

  const keyDataSrc = readSrc("pages/api/portal/key-data.js");
  assert.ok(keyDataSrc.includes('appendOverflowOutgoingsSection("dividend", dividendsList)'), "key-data must append overflow dividends");
  assert.ok(keyDataSrc.includes("usedDirectSqlContractorEntries"), "key-data must hydrate contractorEntries directly from SQL");
  assert.ok(keyDataSrc.includes("pickTypedOverRawValue"), "key-data direct recon reader must apply typed-column precedence");

  // >50 employees in buildCashSalariesBreakdownNodes
  const monthHeaders = new Array(20).fill("");
  monthHeaders[11] = "Apr 25";
  const deepDive = [];
  const staff = [];
  for (let i = 0; i < 60; i++) {
    const row = new Array(20).fill("");
    row[0] = `Employee ${i + 1}`;
    row[11] = 100; // net pay
    row[12] = 10; // eeNic
    row[13] = 15; // erNic
    row[14] = 0; // studLoan
    row[15] = 5; // eePen
    row[16] = 5; // erPen
    row[17] = 20; // paye
    deepDive.push(row);
    staff.push({ rowNumber: 4 + i, name: `Employee ${i + 1}` });
  }
  const nodes = buildCashSalariesBreakdownNodes({
    monthDates: [new Date(2025, 3, 1)],
    parentValues: [-9300],
    salariesData: { monthHeaders, deepDive, staff },
    keyData: {},
  });
  const netNode = nodes.find((n) => String(n?.label || "").toLowerCase().includes("net"));
  assert.ok(netNode, "Expected Net salaries node in breakdown");
  const empChildren = (netNode.children || []).filter((c) => String(c.label || "").startsWith("Employee "));
  assert.equal(empChildren.length, 60, "buildCashSalariesBreakdownNodes must include all 60 employees (no 50-row cap)");
});

test("Cat173.4: Uncapped operating inputs (>50 salaries, >55 budget sync, multi-dividends, FY4+ cash notes/breakdowns)", () => {
  const salSrc = readSrc("services/salariesService.js");
  assert.ok(salSrc.includes("entries.length > 500"), "saveSalaryActualsBatch cap must be lifted to 500");
  assert.ok(salSrc.includes("const empLimit = Math.max(50,"), "findForecastOnlyEmployeesInMonth_ must iterate beyond 50");

  const syncSrc = readSrc("services/budgetSalarySyncService.js");
  assert.ok(!syncSrc.includes("Budget supports up to 55 employees per FY"), "budgetSalarySyncService must not throw at >55 employees");
  assert.ok(syncSrc.includes("const rowNum = i < 55 ? 58 + i : null;"), "budgetSalarySyncService must assign null sheet_row_num for employee 56+");
  assert.ok(syncSrc.includes("for (let dIdx = 0; dIdx < liveDivList.length; dIdx++)"), "budgetSalarySyncService must sync ALL dividend rows");

  const cashSvcSrc = readSrc("services/relationalWorkspaceCashService.js");
  assert.ok(cashSvcSrc.includes("isOutOfWindowSemanticYm"), "saveCashCellNoteDirect must allow FY4+ semantic periodYm");
  assert.ok(cashSvcSrc.includes("if (!isOutOfWindowYm)"), "saveCashBankBreakdownDirect must skip sheet update for FY4+");
});

test("Cat173.5: Uncapped N-FY PMA Budget context & overflow item creation", () => {
  const ymLookups = {
    Budget: {
      colToYm: new Map([
        [6, "2025-04"],
        [21, "2026-04"],
        [36, "2027-04"],
      ]),
      ymToCol: new Map([
        ["2025-04", 6],
        ["2026-04", 21],
        ["2027-04", 36],
      ]),
    },
  };
  const fy4 = resolveBudgetFyContext_(ymLookups, { fyIdx: 3 });
  assert.equal(fy4.cleanFyIdx, 3);
  assert.equal(fy4.fyStartYm, "2028-04");
  assert.equal(fy4.isBeyondBridgeWindow, true);
  assert.equal(fy4.monthYms.length, 12);
  assert.equal(fy4.monthYms[11], "2029-03");
  assert.equal(fy4.startCol, null);

  const fy5ByYm = resolveBudgetFyContext_(ymLookups, { fyStartYm: "2029-04" });
  assert.equal(fy5ByYm.cleanFyIdx, 4);
  assert.equal(fy5ByYm.fyStartYm, "2029-04");
  assert.equal(fy5ByYm.isBeyondBridgeWindow, true);

  const budSrc = readSrc("services/budgetPmaService.js");
  assert.ok(budSrc.includes("SEMANTIC_SALARY_FIELD_MAP"), "saveBudgetBatch must support semantic field keys");
  assert.ok(budSrc.includes("typedBudget"), "rebuildBudgetViewPayload must attach typedBudget");
  assert.ok(!budSrc.includes('throw new Error("No free expense slots remaining in Budget.")'), "addBudgetExpenseCategory must overflow unpinned");
  assert.ok(!budSrc.includes('throw new Error("No free employee slots remaining in budget.")'), "addBudgetSalaryEmployee must overflow unpinned");
  assert.ok(!budSrc.includes('throw new Error("No free contractor slots remaining in budget.")'), "addBudgetContractor must overflow unpinned");
});

test("Cat173.6: Watchdog Check #23 & Hourly Parity suite detect orphan contractor FKs and bad dividend delivery_pct", async () => {
  const mkQuery = (rows) => {
    const q = {
      select() { return q; },
      order() { return q; },
      range() { return Promise.resolve({ data: rows, error: null }); },
      then(resolve, reject) { return Promise.resolve({ data: rows, error: null }).then(resolve, reject); },
    };
    return q;
  };
  const mockSupabaseHealthy = {
    from(table) {
      if (table === "clients") return mkQuery([{ id: "c1", client_name: "Alpha Co", status: "Active", metadata: {} }]);
      if (table === "tenant_key_info") return mkQuery([{ client_id: "c1", fy_start_date: "2025-04-01" }]);
      if (table === "pulse_outgoing_items") {
        return mkQuery([
          { id: "oi1", client_id: "c1", section: "dividend", sheet_row_num: 118, delivery_pct: 0.5 },
          { id: "oi2", client_id: "c1", section: "dividend", sheet_row_num: null, delivery_pct: 1 },
          { id: "oi3", client_id: "c1", section: "expense", sheet_row_num: null, delivery_pct: 0 },
        ]);
      }
      if (table === "pulse_contractor_entries") {
        return mkQuery([{ id: "ce1", client_id: "c1", outgoing_item_id: "oi1" }]);
      }
      if (table === "pulse_budget_items") {
        return mkQuery([
          { id: "bi1", client_id: "c1", section: "salary", sheet_row_num: null, fy_start_ym: "2028-04", delivery_pct: 1 },
        ]);
      }
      if (table === "pulse_employees") {
        return mkQuery([{ id: "e1", client_id: "c1", sheet_row_num: null }]);
      }
      return mkQuery([]);
    },
  };
  const healthy = await auditPhase12Stage4InputsAndBudgetIntegrity({ supabase: mockSupabaseHealthy });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.issues.length, 0);
  assert.equal(healthy.summary.multiDividendClientsCount, 1);
  assert.equal(healthy.summary.unpinnedEmployeesCount, 1);
  assert.equal(healthy.summary.unpinnedExpensesCount, 1);
  assert.equal(healthy.summary.unpinnedBudgetItemsCount, 1);
  assert.equal(healthy.summary.nFyBudgetItemsCount, 1);

  const mockSupabaseBad = {
    from(table) {
      if (table === "clients") return mkQuery([{ id: "c1", client_name: "Beta Co", status: "Active", metadata: {} }]);
      if (table === "tenant_key_info") return mkQuery([{ client_id: "c1", fy_start_date: "2025-04-01" }]);
      if (table === "pulse_outgoing_items") {
        return mkQuery([{ id: "oi1", client_id: "c1", section: "dividend", sheet_row_num: 118, delivery_pct: 1.5 }]);
      }
      if (table === "pulse_contractor_entries") {
        return mkQuery([{ id: "ce1", client_id: "c1", outgoing_item_id: "missing-uuid" }]);
      }
      return mkQuery([]);
    },
  };
  const bad = await auditPhase12Stage4InputsAndBudgetIntegrity({ supabase: mockSupabaseBad });
  assert.equal(bad.ok, false);
  assert.equal(bad.summary.orphanContractorOutgoingFkCount, 1);
  assert.equal(bad.summary.invalidDividendDeliveryPctCount, 1);
  assert.equal(bad.results[0].matched, false);

  const wdSrc = readSrc("services/systemHealthWatchdog.js");
  assert.ok(wdSrc.includes("phase12_stage4_inputs_budget_integrity"), "Watchdog Check #23 must be registered");
  const dnSrc = readSrc("services/dailyAlertsNotifier.js");
  assert.ok(dnSrc.includes("Inputs, multi-dividends & N-FY budget"), "Hourly parity suite must be registered");
});

test("Cat173.7: PortalNBToFindView prevents repeated select-all on keystroke and uses canonical spreadsheetNav signatures", () => {
  const nbViewSrc = readSrc("components/portal/PortalNBToFindView.jsx");

  // One-shot selection guard keyed by cell identity so typing multi-digit amounts never re-selects
  assert.ok(
    nbViewSrc.includes("appliedInitialSelectionKeyRef"),
    "PortalNBToFindView must guard initial el.select() with appliedInitialSelectionKeyRef"
  );
  assert.ok(
    nbViewSrc.includes("const inlineEditCellKey = inlineEditEntry"),
    "PortalNBToFindView must derive inlineEditCellKey for one-shot focus/selection"
  );
  assert.ok(
    nbViewSrc.includes("editValue: e.target.value, selectAllOnOpen: false, caretAtEnd: false"),
    "Inline input onChange must clear selectAllOnOpen and caretAtEnd"
  );
  assert.ok(
    nbViewSrc.includes("onMouseDown={() =>") &&
      nbViewSrc.includes("quickEntry: false, selectAllOnOpen: false, caretAtEnd: false"),
    "Inline input onMouseDown must clear quickEntry/selectAllOnOpen/caretAtEnd"
  );
  assert.ok(
    nbViewSrc.includes("onClick={(e) => e.stopPropagation()}") &&
      nbViewSrc.includes("onDoubleClick={(e) => e.stopPropagation()}"),
    "Inline input must stop click/double-click propagation"
  );

  // Canonical utils/spreadsheetNav.js signatures (no legacy { type } or positional findNextGridCoordinate calls)
  assert.ok(
    nbViewSrc.includes("resolveReadyCellKeyAction"),
    "PortalNBToFindView must use resolveReadyCellKeyAction for selected non-editing cells"
  );
  assert.ok(
    nbViewSrc.includes("if (!navAction) return;"),
    "PortalNBToFindView must guard against null return from resolveSpreadsheetKeyAction"
  );
  assert.ok(
    nbViewSrc.includes("if (!readyAction) return;"),
    "PortalNBToFindView must guard against null return from resolveReadyCellKeyAction"
  );
  assert.ok(
    nbViewSrc.includes("findNextGridCoordinate({") &&
      nbViewSrc.includes("row: curRowIdx,") &&
      nbViewSrc.includes("rowCount: visibleEditableRowNums.length,") &&
      nbViewSrc.includes("colCount: months.length || 12,"),
    "PortalNBToFindView must call findNextGridCoordinate with object options and 0-based indices"
  );
  assert.ok(
    !nbViewSrc.includes("action.type"),
    "PortalNBToFindView must not reference legacy action.type from resolveSpreadsheetKeyAction"
  );
  assert.ok(
    !nbViewSrc.includes("rowKey:"),
    "PortalNBToFindView must not pass legacy rowKey coordinates to findNextGridCoordinate"
  );

  // Keep Cat77 invariant: commitInlineNbEditAndMove must not auto-open the next cell editor
  const commitIdx = nbViewSrc.indexOf("const commitInlineNbEditAndMove =");
  const commitBlock = nbViewSrc.slice(commitIdx, commitIdx + 1800);
  assert.equal(commitBlock.includes("startInlineNbCellEdit("), false);
});
