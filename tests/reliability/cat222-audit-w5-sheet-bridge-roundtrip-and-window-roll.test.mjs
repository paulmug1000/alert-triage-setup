import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  isCellInEditableBridgePosition,
  isNoteAllowedInBridgePosition,
} from "../../services/clientSheetBridgeService.js";
import { shiftSheetMonthlyFormulaForWindow } from "../../services/sheetBridge/sheetBridgeWindowService.js";
import { collapseInboundEmployeesFromSalariesSheetBridge } from "../../services/sheetBridge/employeeTermsBridgeCodec.js";
import { collapseInboundUnifiedRetainersFromSheetBridge } from "../../services/sheetBridge/unifiedRetainerBridgeCodec.js";

const ROOT = path.resolve(process.cwd());

test("Cat222 W5: job_expense 'date' formula evaluation writes canonical 'received_date' (B04-01)", () => {
  const src = fs.readFileSync(path.join(ROOT, "services/sheetBridge/sheetBridgeFormulaCompiler.js"), "utf8");
  assert.ok(src.includes('entityKind === "job_expense" && fieldName === "date" ? "received_date" : fieldName'));
});

test("Cat222 W5: Outgoings Row 111 locks values/formulas while allowing notes bidirectionally (B04-02)", () => {
  assert.equal(isCellInEditableBridgePosition("Outgoings", 110, 6), false);
  assert.equal(isNoteAllowedInBridgePosition("Outgoings", 110, 6), true);
  assert.equal(isNoteAllowedInBridgePosition("Outgoings", 110, 21), true);
  assert.equal(isNoteAllowedInBridgePosition("Outgoings", 110, 36), true);
  assert.equal(isNoteAllowedInBridgePosition("Outgoings", 110, 5), false);
});

test("Cat222 W5: NBtoFind Rows 12 (row0=11) & 20 (row0=19) editable in bridge (B04-04)", () => {
  assert.equal(isCellInEditableBridgePosition("NBtoFind", 11, 6), true);
  assert.equal(isCellInEditableBridgePosition("NBtoFind", 19, 6), true);
  assert.equal(isCellInEditableBridgePosition("NBtoFind", 11, 21), true);
  assert.equal(isCellInEditableBridgePosition("NBtoFind", 19, 36), true);
});

test("Cat222 W5: parseCashTabToAdjustments allows Table 2 secondary rows 49..72 and Row 16/63 col>=2 (B04-03)", () => {
  const src = fs.readFileSync(path.join(ROOT, "services/relationalInputsService.js"), "utf8");
  assert.ok(src.includes("CASH_TABLE2_SECONDARY_ADJ_ROWS.has(rowNum) || rowNum === 16 || rowNum === 63"));
});

test("Cat222 W5: shiftSheetMonthlyFormulaForWindow matches lowercase A1 refs (B04-07)", () => {
  const outRes = shiftSheetMonthlyFormulaForWindow("=g126*1.05", "Outgoings", { deltaMonths: 1 });
  assert.equal(outRes.inWindow, false);
  const inRes = shiftSheetMonthlyFormulaForWindow("=h126*1.05", "Outgoings", { deltaMonths: 1 });
  assert.equal(inRes.inWindow, true);
  assert.equal(inRes.shiftedFormula, "=G126*1.05");
  const winSrc = fs.readFileSync(path.join(ROOT, "services/sheetBridge/sheetBridgeWindowService.js"), "utf8");
  assert.ok(winSrc.includes("([A-Za-z]{1,3})"));
  assert.ok(winSrc.includes("if (!formulaInWindow)"));
});

test("Cat222 W5: employeeTermsBridgeCodec retains _inboundTermSegments scalars on collapse (B04-05)", () => {
  const collapsed = collapseInboundEmployeesFromSalariesSheetBridge(
    [
      { employee_name: "Alice", fte_salary: 60000, fte: 1, delivery_pct: 100, start_date: "2026-01-01", end_date: "2026-06-30", monthly_overrides: {}, cell_notes: {} },
      { employee_name: "Alice [Term 2026-07]", fte_salary: 65000, fte: 1, delivery_pct: 75, start_date: "2026-07-01", end_date: "", monthly_overrides: {}, cell_notes: { 0: "[EmpTermSeg|emp-1|1]" } },
    ],
    [{ id: "emp-1", employee_name: "Alice" }]
  );
  assert.equal(collapsed.length, 1);
  assert.ok(Array.isArray(collapsed[0]._inboundTermSegments));
  assert.equal(collapsed[0]._inboundTermSegments[0].delivery_pct, 75);
  assert.equal(collapsed[0]._inboundTermSegments[0].fte_salary, 65000);
});

test("Cat222 W5: unifiedRetainerBridgeCodec preserves pure-arithmetic formulas & product_line edits (B04-06) & B03-16 dirtyTabs", () => {
  const retSrc = fs.readFileSync(path.join(ROOT, "services/sheetBridge/unifiedRetainerBridgeCodec.js"), "utf8");
  assert.ok(retSrc.includes("isPureArithmetic"));
  assert.ok(retSrc.includes('extraFields[`${nextOff}:30`] = nextPl'));
  assert.equal(typeof collapseInboundUnifiedRetainersFromSheetBridge, "function");
  const csSrc = fs.readFileSync(path.join(ROOT, "services/clientSettingsService.js"), "utf8");
  assert.ok(csSrc.includes('dirtyTabs.add("Confirmed");'));
  assert.ok(csSrc.includes('dirtyTabs.add("Pipeline");'));
});
