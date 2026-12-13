import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const {
  parseOutgoingsTabToItems,
  projectOutgoingItemsToGrid,
} = await import("../../services/relationalInputsService.js");
const {
  planOutgoingsContractorCategoryLayout_,
} = await import("../../services/contractorCategoriesService.js");
const {
  computeThreeWayTabMerge,
  buildOutboundOutgoingsCategoryFormattingRequests,
  AUTHORIZED_ROW_REORDER_TABS,
  CURRENT_NOTE_BOUNDS_VERSION,
} = await import("../../services/clientSheetBridgeService.js");
const {
  groupContractorsWithCategories,
  computeCategoryMonthlySubtotals,
  isContractorHeaderByLegacySignals,
} = await import("../../utils/contractorCategoriesHelpers.js");
const {
  computeMonthlyContractorsKpis,
} = await import("../../utils/portalDirectCostsHelpers.js");

function makeBlankOutgoingsGrid(rowCount = 120) {
  const values = [];
  const formulas = [];
  for (let r = 0; r < rowCount; r++) {
    const vRow = new Array(52).fill("");
    const fRow = new Array(52).fill("");
    if (r >= 12 && r <= 109) {
      vRow[4] = 1; // Col E default 100% Delivery %
      fRow[4] = 1;
    }
    values.push(vRow);
    formulas.push(fRow);
  }
  values[6] = [];
  values[6][6] = "Jan 25";
  values[6][7] = "Feb 25";
  values[6][8] = "Mar 25";
  return { values, formulas };
}

describe("Cat98 — Contractor Categories, Option A Sheet Sync & Layout Reflow", () => {
  it("parseOutgoingsTabToItems enforces Option A bold-gated header detection and category propagation", () => {
    const { values, formulas } = makeBlankOutgoingsGrid();

    // Row 13 (r0=12): Bold Col A header, blank B-D & blank months -> header
    values[12][0] = "Developers";
    formulas[12][0] = "Developers";

    // Row 14 (r0=13): Unbolded name-only contractor typed mid-entry -> stays item inheriting Developers!
    values[13][0] = "Half Entered Dev";
    formulas[13][0] = "Half Entered Dev";

    // Row 15 (r0=14): Bold Col A WITH VAT/amount -> promoted to item inheriting Developers!
    values[14][0] = "Bold Active Contractor";
    values[14][1] = "Yes";
    values[14][6] = 2500;
    formulas[14][0] = "Bold Active Contractor";
    formulas[14][1] = "Yes";
    formulas[14][6] = 2500;

    // Row 16 (r0=15): Bold Col A, empty B-D & zero amounts, BUT existing DB item was already an 'item' -> not demoted!
    values[15][0] = "Existing Named Item Made Bold";
    formulas[15][0] = "Existing Named Item Made Bold";

    // Row 17 (r0=16): Bold empty header "Designers" -> header
    values[16][0] = "Designers";
    formulas[16][0] = "Designers";

    // Row 18 (r0=17): Duplicate contractor name "Other freelance support" under Designers
    values[17][0] = "Other freelance support";
    values[17][1] = "No";
    formulas[17][0] = "Other freelance support";
    formulas[17][1] = "No";

    const items = parseOutgoingsTabToItems({
      clientId: "00000000-0000-4000-8000-000000000098",
      clientName: "Test Co",
      valuesGrid: values,
      formulasGrid: formulas,
      notesGrid: {},
      colABoldRows: new Set([13, 15, 16, 17]),
      existingItems: [
        {
          id: "existing-16",
          section: "contractor",
          sheet_row_num: 16,
          name: "Existing Named Item Made Bold",
          row_type: "item",
          category_name: "Developers",
        },
      ],
    });

    const byRow = new Map(items.map((it) => [it.sheet_row_num, it]));
    assert.equal(byRow.get(13)?.row_type, "header");
    assert.equal(byRow.get(13)?.category_name, "");

    assert.equal(byRow.get(14)?.row_type, "item");
    assert.equal(byRow.get(14)?.category_name, "Developers");

    assert.equal(byRow.get(15)?.row_type, "item");
    assert.equal(byRow.get(15)?.category_name, "Developers");

    assert.equal(byRow.get(16)?.row_type, "item");
    assert.equal(byRow.get(16)?.category_name, "Developers");

    assert.equal(byRow.get(17)?.row_type, "header");
    assert.equal(byRow.get(18)?.row_type, "item");
    assert.equal(byRow.get(18)?.category_name, "Designers");
  });

  it("planOutgoingsContractorCategoryLayout_ supports blank-slot reuse, full-section reflow, CRUD, and >98 overflow", () => {
    const baseRows = [
      { id: "h1", section: "contractor", sheet_row_num: 13, sort_order: 0, name: "PM/AM", row_type: "header", category_name: "", vat: "", inv: "", pay: "" },
      { id: "c1", section: "contractor", sheet_row_num: 14, sort_order: 1, name: "Alice", row_type: "item", category_name: "PM/AM", vat: "Yes" },
      // Row 15 is blank!
      { id: "h2", section: "contractor", sheet_row_num: 16, sort_order: 3, name: "Developers", row_type: "header", category_name: "", vat: "", inv: "", pay: "" },
      { id: "c2", section: "contractor", sheet_row_num: 17, sort_order: 4, name: "Bob", row_type: "item", category_name: "Developers", vat: "Yes" },
    ];

    // 1. Blank slot reuse inside PM/AM (Row 15 is free between 14 and 16)
    const addReuse = planOutgoingsContractorCategoryLayout_({
      existingRows: baseRows,
      operation: { type: "add_contractor", categoryName: "PM/AM" },
    });
    assert.equal(addReuse.targetRow, 15);
    assert.equal(addReuse.reordered, false);
    assert.equal(addReuse.resolvedCategoryName, "PM/AM");

    // 2. Full section -> canonical in-band reflow pushes Developers down
    const noGapRows = baseRows.filter((r) => r.id !== "h2" && r.id !== "c2").concat([
      { id: "h2", section: "contractor", sheet_row_num: 15, sort_order: 2, name: "Developers", row_type: "header", category_name: "" },
      { id: "c2", section: "contractor", sheet_row_num: 16, sort_order: 3, name: "Bob", row_type: "item", category_name: "Developers" },
    ]);
    const addReflow = planOutgoingsContractorCategoryLayout_({
      existingRows: noGapRows,
      operation: { type: "add_contractor", categoryName: "PM/AM" },
    });
    assert.equal(addReflow.targetRow, 15);
    assert.equal(addReflow.reordered, true);
    assert.ok(addReflow.rowMoves.some((m) => m.id === "h2" && m.toRow === 16));
    assert.ok(addReflow.rowMoves.some((m) => m.id === "c2" && m.toRow === 17));

    // 3. Move contractor category
    const movePlan = planOutgoingsContractorCategoryLayout_({
      existingRows: noGapRows,
      operation: { type: "move_contractor_category", itemId: "c1", targetCategoryName: "Developers" },
    });
    assert.equal(movePlan.resolvedCategoryName, "Developers");
    assert.ok(movePlan.itemUpdates.some((u) => u.id === "c1" && u.patch.sheet_row_num >= 13 && u.patch.sheet_row_num <= 110));

    // 4. Create, rename, reorder, delete categories
    const createPlan = planOutgoingsContractorCategoryLayout_({
      existingRows: noGapRows,
      operation: { type: "create_category", name: "Designers" },
    });
    assert.equal(createPlan.cleanName, "Designers");
    assert.equal(createPlan.targetRow, 17);

    const renamePlan = planOutgoingsContractorCategoryLayout_({
      existingRows: noGapRows,
      operation: { type: "rename_category", categoryId: "h1", newName: "Project Management" },
    });
    assert.equal(renamePlan.cleanNewName, "Project Management");
    assert.ok(renamePlan.itemUpdates.some((u) => u.id === "c1" && u.patch.category_name === "Project Management"));

    const reorderPlan = planOutgoingsContractorCategoryLayout_({
      existingRows: noGapRows,
      operation: { type: "reorder_categories", orderedCategoryIds: ["h2", "h1"] },
    });
    assert.equal(reorderPlan.reordered, true);
    assert.ok(reorderPlan.rowMoves.some((m) => m.id === "h2" && m.toRow === 13));

    const deleteReassignPlan = planOutgoingsContractorCategoryLayout_({
      existingRows: noGapRows,
      operation: { type: "delete_category", categoryId: "h1", reassignToCategoryName: "Developers" },
    });
    assert.equal(deleteReassignPlan.targetCatName, "Developers");
    assert.ok(deleteReassignPlan.itemUpdates.some((u) => u.id === "c1" && u.patch.category_name === "Developers"));

    const deleteUncatPlan = planOutgoingsContractorCategoryLayout_({
      existingRows: noGapRows,
      operation: { type: "delete_category", categoryId: "h2", reassignToCategoryName: "" },
    });
    assert.equal(deleteUncatPlan.targetCatName, "");
    assert.ok(deleteUncatPlan.itemUpdates.some((u) => u.id === "c2" && u.patch.category_name === ""));

    // 5. >98 capacity overflow returns targetRow: null safely
    const full98 = [];
    for (let i = 0; i < 98; i++) {
      full98.push({
        id: `full-${i}`,
        section: "contractor",
        sheet_row_num: 13 + i,
        sort_order: i,
        name: `Vendor ${i}`,
        row_type: "item",
        category_name: "",
      });
    }
    const overflowPlan = planOutgoingsContractorCategoryLayout_({
      existingRows: full98,
      operation: { type: "add_contractor", categoryName: "" },
    });
    assert.equal(overflowPlan.targetRow, null);
  });

  it("Sheet Bridge authorizes Outgoings row reorders across arithmetic formulas, formats Col A bold, migrates Col A notes, and blanks B-D for headers", () => {
    assert.equal(AUTHORIZED_ROW_REORDER_TABS.has("Outgoings"), true);
    assert.equal(CURRENT_NOTE_BOUNDS_VERSION, 6);

    const baseVals = makeBlankOutgoingsGrid(20).values;
    const sheetVals = makeBlankOutgoingsGrid(20).values;
    const sheetForms = makeBlankOutgoingsGrid(20).formulas;
    const supaVals = makeBlankOutgoingsGrid(20).values;
    const supaForms = makeBlankOutgoingsGrid(20).formulas;

    // Row 14 (r0=13) has an arithmetic formula =50*40 in Col G (c0=6) on sheet & baseline; Supabase reorder shifts a different contractor value into Row 14
    baseVals[13][0] = "Devignify";
    baseVals[13][6] = 2000;
    sheetVals[13][0] = "Devignify";
    sheetVals[13][6] = 2000;
    sheetForms[13][6] = "=50*40";
    supaVals[13][0] = "Moved Contractor";
    supaVals[13][6] = 750;
    supaForms[13][6] = 750;

    const mergeRes = computeThreeWayTabMerge({
      tabName: "Outgoings",
      baselineValues: baseVals,
      baselineNotes: {},
      sheetValues: sheetVals,
      sheetFormulas: sheetForms,
      sheetNotes: { "12:0": "Pre-v6 Col A Note" },
      supaValues: supaVals,
      supaFormulas: supaForms,
      supaNotes: {},
      baselineNoteBoundsVersion: 5,
      fetchedNoteBounds: { minRow0: 12, maxRow0: 109, minCol0: 0, maxCol0: 47 },
      authorizedRowReorder: { minRow0: 12, maxRow0: 109, reason: "contractor_category_reorder" },
    });

    assert.equal(mergeRes.formulaCellsProtectedCount, 0);
    assert.equal(mergeRes.mergedValues[13][6], 750);
    // v5 -> v6 migration pulls existing sheet Col A note into mergedNotes cleanly
    assert.equal(mergeRes.mergedNotes["12:0"], "Pre-v6 Col A Note");

    // Outbound Col A formatting requests: bold true for header row 13 (r0=12), false for item row 14 (r0=13)
    const fmtReqs = buildOutboundOutgoingsCategoryFormattingRequests({
      sheetId: 12345,
      outboundCellChanges: [
        { row0: 12, col0: 0, to: "Developers" },
        { row0: 13, col0: 0, to: "Alice" },
      ],
      headerRowNums: new Set([13]),
      maxRowCount: 120,
    });
    assert.equal(fmtReqs.length, 2);
    assert.equal(fmtReqs[0].repeatCell.cell.userEnteredFormat.textFormat.bold, true);
    assert.equal(fmtReqs[1].repeatCell.cell.userEnteredFormat.textFormat.bold, false);

    // Relational grid projection leaves Cols B-D blank on category header rows
    const templateGrid = makeBlankOutgoingsGrid(20);
    const projected = projectOutgoingItemsToGrid({
      baseValuesGrid: templateGrid.values,
      baseFormulasGrid: templateGrid.formulas,
      items: [
        {
          id: "h1",
          section: "contractor",
          sheet_row_num: 13,
          name: "Developers",
          row_type: "header",
          category_name: "",
          vat_flag: "",
          inv_timing: "",
          pay_timing: "",
          monthly_ym_amounts: {},
        },
      ],
    });
    assert.equal(projected.valuesGrid[12][0], "Developers");
    assert.equal(String(projected.valuesGrid[12][1] ?? ""), "");
    assert.equal(String(projected.valuesGrid[12][2] ?? ""), "");
    assert.equal(String(projected.valuesGrid[12][3] ?? ""), "");
  });

  it("UI helpers preserve empty categories, compute live subtotals, and exclude header rows from KPIs", () => {
    const rawList = [
      { id: "h1", name: "PM/AM", rowType: "header", isCategoryHeader: true, sheetRow: 13 },
      { id: "c1", name: "Alice", rowType: "item", categoryName: "PM/AM", deliveryPct: "100%", allocations: { 1: ["£1,000", "£500"] } },
      { id: "h2", name: "Pipeline Resource", rowType: "header", isCategoryHeader: true, sheetRow: 19 },
      { id: "c2", name: "Rogue Contractor", rowType: "item", categoryName: "", deliveryPct: "100%", allocations: { 1: ["£250", "£0"] } },
    ];

    const grouped = groupContractorsWithCategories(rawList);
    assert.equal(grouped.hasCategories, true);
    assert.equal(grouped.groups.length, 3);
    assert.equal(grouped.groups[0].name, "PM/AM");
    assert.equal(grouped.groups[0].items.length, 1);
    assert.equal(grouped.groups[1].name, "Pipeline Resource");
    assert.equal(grouped.groups[1].items.length, 0);
    assert.equal(grouped.groups[2].name, "Uncategorised");
    assert.equal(grouped.groups[2].isUncategorised, true);
    assert.equal(grouped.realContractors.length, 2);

    const subs = computeCategoryMonthlySubtotals(grouped.groups[0].items, {
      selectedYear: 1,
      monthCount: 2,
      isEditing: true,
      editValues: { c1: ["£1,200", "£600"] },
    });
    assert.deepEqual(subs.monthlyTotals, [1200, 600]);
    assert.equal(subs.fyTotal, 1800);

    // Pre-migration legacy signal detection
    assert.equal(
      isContractorHeaderByLegacySignals({
        name: "Freelancers",
        vat: "",
        invoiceTiming: "",
        paymentTiming: "",
        allocations: { 1: ["£0", "£0"] },
      }),
      true
    );

    const kpis = computeMonthlyContractorsKpis({
      contractors: rawList,
      monthYms: { 1: ["2025-01", "2025-02"] },
      headers: { 1: ["Jan 25", "Feb 25"] },
      selectedYear: 1,
      fyLabel: "FY25",
      todayYmd: "2025-01-15",
    });
    assert.equal(kpis.deliverySplit.deliveryCount, 2);
    assert.equal(kpis.deliverySplit.nonDeliveryCount, 0);
    assert.equal(kpis.selectedFy.netAmount, 1750);
  });
});
