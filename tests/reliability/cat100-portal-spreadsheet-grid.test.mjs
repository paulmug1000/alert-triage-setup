import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) { return readModuleFamilySource(REPO_ROOT, relPath); }

const {
  MAX_PORTAL_PASTE_CELLS,
  parseClipboardTsvGrid,
  computeDragFillRange,
  isCellInDragFillRange,
  buildDragFillTargets,
  buildTsvPasteTargets,
  normalizeOutgoingGridValue,
  normalizeDeliveryPctValue,
  normalizeSalaryGridValue,
  resolveSalaryDragConstraints,
} = await import("../../utils/portalGridHelpers.js");

const { parseMoney, formatMoney } = await import("../../services/deepDiveHelper.js");

describe("Cat100: Portal spreadsheet grid helpers & UI contracts", () => {
  it("parseClipboardTsvGrid normalizes CRLF/LF/CR, trims values, strips trailing newline, and enforces 500-cell cap", () => {
    assert.deepEqual(parseClipboardTsvGrid(""), { grid: [], truncated: false });
    assert.deepEqual(parseClipboardTsvGrid("   \n  "), { grid: [], truncated: false });

    const single = parseClipboardTsvGrid("  £1,250.00 \r\n");
    assert.deepEqual(single, { grid: [["£1,250.00"]], truncated: false });

    const block = parseClipboardTsvGrid("100\t200\t300\r\n400\t500\t600\n");
    assert.deepEqual(block, {
      grid: [
        ["100", "200", "300"],
        ["400", "500", "600"],
      ],
      truncated: false,
    });

    const bigRows = Array.from({ length: 60 }, (_, r) =>
      Array.from({ length: 10 }, (_, c) => String(r * 10 + c)).join("\t")
    ).join("\n");
    const capped = parseClipboardTsvGrid(bigRows, MAX_PORTAL_PASTE_CELLS);
    assert.equal(capped.truncated, true);
    const totalCells = capped.grid.reduce((s, row) => s + row.length, 0);
    assert.equal(totalCells, MAX_PORTAL_PASTE_CELLS);
  });

  it("computeDragFillRange, isCellInDragFillRange, and buildDragFillTargets enforce axis lock, Dividends constraints, and locked cell skips", () => {
    // Horizontal row drag
    const rowDrag = computeDragFillRange(2, 1, 2, 4, {
      allowHorizontal: true,
      allowVertical: true,
      clampColMin: 0,
      clampColMax: 11,
    });
    assert.deepEqual(rowDrag, { startRow: 2, startCol: 1, endRow: 2, endCol: 4, axis: "row" });
    assert.deepEqual(isCellInDragFillRange(rowDrag, 2, 1), { inRange: true, isSource: true, isTarget: false });
    assert.deepEqual(isCellInDragFillRange(rowDrag, 2, 3), { inRange: true, isSource: false, isTarget: true });
    assert.deepEqual(isCellInDragFillRange(rowDrag, 3, 3), { inRange: false, isSource: false, isTarget: false });

    const targetsRow = buildDragFillTargets(rowDrag, {
      rowCount: 5,
      colCount: 12,
      isEditable: (_, c) => c !== 2,
    });
    assert.deepEqual(targetsRow, {
      targets: [
        { row: 2, col: 3 },
        { row: 2, col: 4 },
      ],
      skippedLocked: 1,
    });

    // Dividends col 0 (Delivery %): vertical only
    const divPctDrag = computeDragFillRange(0, 0, 2, 5, {
      allowHorizontal: false,
      allowVertical: true,
      clampColMin: 0,
      clampColMax: 0,
    });
    assert.deepEqual(divPctDrag, { startRow: 0, startCol: 0, endRow: 2, endCol: 0, axis: "col" });

    // Dividends month col: clamped away from col 0 (Delivery %)
    const divMonthDrag = computeDragFillRange(1, 2, 1, 0, {
      allowHorizontal: true,
      allowVertical: true,
      clampColMin: 1,
      clampColMax: 12,
    });
    assert.deepEqual(divMonthDrag, { startRow: 1, startCol: 2, endRow: 1, endCol: 1, axis: "row" });
  });

  it("buildTsvPasteTargets clamps to grid bounds and counts locked cells skipped", () => {
    const { grid } = parseClipboardTsvGrid("10\t20\t30\n40\t50\t60\n70\t80\t90");
    const res = buildTsvPasteTargets(grid, {
      startRow: 1,
      startCol: 10,
      rowCount: 3,
      colCount: 12,
      isEditable: (r, c) => !(r === 1 && c === 11),
    });
    assert.deepEqual(res, {
      targets: [
        { row: 1, col: 10, rawValue: "10" },
        { row: 2, col: 10, rawValue: "40" },
        { row: 2, col: 11, rawValue: "50" },
      ],
      skippedLocked: 1,
    });
  });

  it("normalizeOutgoingGridValue handles GBP, EUR, negatives, blanks, admin formulas, and rejects invalid strings", () => {
    assert.deepEqual(
      normalizeOutgoingGridValue("£1,250.50", { thousandsSeparator: ",", parseMoneyFn: parseMoney }),
      { valid: true, numeric: 1250.5, isFormula: false, raw: "1250.5" }
    );
    assert.deepEqual(
      normalizeOutgoingGridValue("€1.250,50", { thousandsSeparator: ".", parseMoneyFn: parseMoney }),
      { valid: true, numeric: 1250.5, isFormula: false, raw: "1250.5" }
    );
    assert.deepEqual(
      normalizeOutgoingGridValue("-500", { thousandsSeparator: ",", parseMoneyFn: parseMoney, allowNegative: true }),
      { valid: true, numeric: -500, isFormula: false, raw: "-500" }
    );
    assert.deepEqual(
      normalizeOutgoingGridValue("-500", { thousandsSeparator: ",", parseMoneyFn: parseMoney, allowNegative: false }),
      { valid: false }
    );
    assert.deepEqual(
      normalizeOutgoingGridValue("", { thousandsSeparator: ",", parseMoneyFn: parseMoney }),
      { valid: true, numeric: 0, isFormula: false, raw: "0" }
    );
    assert.deepEqual(
      normalizeOutgoingGridValue("=100+200", { thousandsSeparator: ",", parseMoneyFn: parseMoney, allowFormula: true }),
      { valid: true, numeric: NaN, isFormula: true, raw: "=100+200" }
    );
    assert.deepEqual(
      normalizeOutgoingGridValue("=100+200", { thousandsSeparator: ",", parseMoneyFn: parseMoney, allowFormula: false }),
      { valid: true, numeric: 100200, isFormula: false, raw: "100200" }
    );
    assert.deepEqual(
      normalizeOutgoingGridValue("abc", { thousandsSeparator: ",", parseMoneyFn: parseMoney }),
      { valid: false }
    );
  });

  it("normalizeDeliveryPctValue validates 0..100 percentages", () => {
    assert.deepEqual(normalizeDeliveryPctValue(""), { valid: true, formatted: "0%", numeric: 0 });
    assert.deepEqual(normalizeDeliveryPctValue("50"), { valid: true, formatted: "50%", numeric: 50 });
    assert.deepEqual(normalizeDeliveryPctValue("85%"), { valid: true, formatted: "85%", numeric: 85 });
    assert.deepEqual(normalizeDeliveryPctValue("101"), { valid: false });
    assert.deepEqual(normalizeDeliveryPctValue("-5%"), { valid: false });
    assert.deepEqual(normalizeDeliveryPctValue("abc"), { valid: false });
  });

  it("normalizeSalaryGridValue and resolveSalaryDragConstraints protect Name and validate all 9 columns", () => {
    const opts = {
      currencySymbol: "£",
      thousandsSeparator: ",",
      formatMoneyFn: formatMoney,
      parseMoneyFn: parseMoney,
      toInputDateYmdFn: (val) => {
        const s = String(val || "").trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
        if (/^1-Jan-24$/i.test(s)) return "2024-01-01";
        return "";
      },
      formatToDMmmYyFn: (val) => {
        if (String(val).trim() === "2024-01-01" || /^1-Jan-24$/i.test(String(val).trim())) return "1-Jan-24";
        return String(val).trim();
      },
      allowFormula: false,
    };

    // Col 0: Name cannot be blanked
    assert.deepEqual(normalizeSalaryGridValue(0, "   ", opts), { valid: false, reason: "empty_name" });
    assert.deepEqual(normalizeSalaryGridValue(0, "Jane Doe", opts), { valid: true, value: "Jane Doe" });

    // Col 2: FTE Salary
    assert.deepEqual(normalizeSalaryGridValue(2, "55000", opts), { valid: true, value: "£55,000" });
    assert.deepEqual(normalizeSalaryGridValue(2, "-100", opts), { valid: false });

    // Col 3: FTE
    assert.deepEqual(normalizeSalaryGridValue(3, "0.8", opts), { valid: true, value: "0.8" });
    assert.deepEqual(normalizeSalaryGridValue(3, "15", opts), { valid: false });

    // Col 4 & 5: Dates
    assert.deepEqual(normalizeSalaryGridValue(4, "2024-01-01", opts), { valid: true, value: "1-Jan-24" });
    assert.deepEqual(normalizeSalaryGridValue(5, "", opts), { valid: true, value: "" });
    assert.deepEqual(normalizeSalaryGridValue(4, "not-a-date", opts), { valid: false });

    // Col 6: Del %
    assert.deepEqual(normalizeSalaryGridValue(6, "75", opts), { valid: true, value: "75%" });
    assert.deepEqual(normalizeSalaryGridValue(6, "120%", opts), { valid: false });

    // Col 7 & 8: Yes/No
    assert.deepEqual(normalizeSalaryGridValue(7, "y", opts), { valid: true, value: "Yes" });
    assert.deepEqual(normalizeSalaryGridValue(8, "0", opts), { valid: true, value: "No" });
    assert.deepEqual(normalizeSalaryGridValue(7, "maybe", opts), { valid: false });

    // Drag constraints
    assert.deepEqual(resolveSalaryDragConstraints(0), { allowed: false });
    assert.deepEqual(resolveSalaryDragConstraints(2), {
      allowed: true,
      allowVertical: true,
      allowHorizontal: false,
      clampColMin: 2,
      clampColMax: 2,
    });
    assert.deepEqual(resolveSalaryDragConstraints(4), {
      allowed: true,
      allowVertical: true,
      allowHorizontal: true,
      clampColMin: 4,
      clampColMax: 5,
    });
    assert.deepEqual(resolveSalaryDragConstraints(7), {
      allowed: true,
      allowVertical: true,
      allowHorizontal: true,
      clampColMin: 7,
      clampColMax: 8,
    });
  });

  it("PortalOutgoingsView, PortalSalariesView, and pages/portal/index.jsx preserve invariants and wire spreadsheet grid controls", () => {
    const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
    const salSrc = readRel("components/portal/PortalSalariesView.jsx");
    const portalIdxSrc = readRel("pages/portal/index.jsx");

    for (const [label, src] of [
      ["PortalOutgoingsView", outSrc],
      ["PortalSalariesView", salSrc],
    ]) {
      for (const sym of [
        "resolveSpreadsheetKeyAction",
        "findNextGridCoordinate",
        "handleAlwaysRenderedGridKeyDown",
        "parseClipboardTsvGrid",
        "computeDragFillRange",
        "buildDragFillTargets",
        "buildTsvPasteTargets",
        "PmaQuickSumBar",
        'querySelector(\'[role="dialog"]\')',
      ]) {
        assert.ok(src.includes(sym), `${label} must include ${sym}`);
      }
      assert.ok(src.includes("if (isReadOnly"), `${label} must guard mutations with isReadOnly`);
    }

    // Preserve critical test invariants from cat31, cat68, cat72, cat98
    assert.ok(outSrc.includes("if (!inlineContractorEditRef.current && !isEditing)"));
    assert.ok(outSrc.includes("dividendSlot: (itemIdx >= 0 ? itemIdx : 0) + 1"));
    assert.ok(outSrc.includes("dividendSlot: itemIdx + 1"));
    assert.ok(!/onClick=\{handleSaveData\}/.test(outSrc));
    assert.ok(outSrc.includes("zIndex: 6") && outSrc.includes("zIndex: 5"));

    // PortalOutgoingsView cells stay clean (no inline "Saving..." text override) while saving in background
    assert.ok(!outSrc.includes("savingCellKeys"), "PortalOutgoingsView must not replace cell values using savingCellKeys");
    assert.ok(!outSrc.includes("isSavingThisCell"), "PortalOutgoingsView must not hide amount cells behind isSavingThisCell");
    assert.ok(!outSrc.includes("isDelSaving"), "PortalOutgoingsView must not hide delivery % cells behind isDelSaving");
    assert.ok(outSrc.includes("pendingDirectSavesCount > 0"), "PortalOutgoingsView must keep header background save indicator");
    assert.ok(outSrc.includes("cellEditGenRef"), "PortalOutgoingsView must guard stale error rollbacks with cellEditGenRef");
    assert.ok(outSrc.includes("cellSaveQueueRef"), "PortalOutgoingsView must serialize per-cell contractor saves");
    assert.ok(outSrc.includes("batchSaveQueueRef"), "PortalOutgoingsView must serialize expense/dividend batch saves");

    assert.ok(salSrc.includes("<PortalErrorCard"));
    assert.ok(salSrc.includes("requiresFormulaOverride"));
    assert.ok(salSrc.includes("zIndex: isFirstCol ? 6 : 1"));
    assert.ok(salSrc.includes("zIndex: isFirstCol ? 5 : 0"));

    // Portal index passes isAdmin to PortalSalariesView
    assert.match(portalIdxSrc, /<PortalSalariesView[\s\S]*?isAdmin=/);
  });
});
