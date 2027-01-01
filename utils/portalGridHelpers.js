/**
 * Pure grid helpers for Pulse Portal editable tables (Expenses, Contractors, Dividends, Salaries).
 * Client & Node safe (zero React, DOM, or server imports).
 */

export const MAX_PORTAL_PASTE_CELLS = 500;

/**
 * Parse clipboard TSV text (from Excel, Google Sheets, or Pulse) into a 2D array of trimmed strings,
 * capping total entries at `maxCells`.
 *
 * @param {string} clipText
 * @param {number} [maxCells]
 * @returns {{ grid: string[][], truncated: boolean }}
 */
export function parseClipboardTsvGrid(clipText, maxCells = MAX_PORTAL_PASTE_CELLS) {
  if (clipText === null || clipText === undefined) {
    return { grid: [], truncated: false };
  }
  const raw = String(clipText);
  if (!raw.trim()) {
    return { grid: [], truncated: false };
  }

  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
  const rawRows = normalized.split("\n");
  const limit = Number.isFinite(maxCells) && maxCells > 0 ? Math.floor(maxCells) : MAX_PORTAL_PASTE_CELLS;

  const grid = [];
  let cellCount = 0;
  let truncated = false;

  for (let r = 0; r < rawRows.length; r += 1) {
    if (cellCount >= limit) {
      truncated = true;
      break;
    }
    const cols = rawRows[r].split("\t");
    const rowOut = [];
    for (let c = 0; c < cols.length; c += 1) {
      if (cellCount >= limit) {
        truncated = true;
        break;
      }
      rowOut.push(cols[c].trim());
      cellCount += 1;
    }
    if (rowOut.length > 0) {
      grid.push(rowOut);
    }
  }

  return { grid, truncated };
}

/**
 * Compute an axis-locked drag-to-fill range (horizontal row or vertical column) from start to hover.
 */
export function computeDragFillRange(
  startRow,
  startCol,
  hoverRow,
  hoverCol,
  { allowHorizontal = true, allowVertical = true, clampColMin = 0, clampColMax = Infinity } = {}
) {
  const clampCol = (c) => Math.max(clampColMin, Math.min(clampColMax, c));
  if (!allowHorizontal && !allowVertical) {
    return {
      startRow,
      startCol,
      endRow: startRow,
      endCol: clampCol(startCol),
      axis: "row",
    };
  }
  if (!allowHorizontal) {
    return {
      startRow,
      startCol,
      endRow: hoverRow,
      endCol: startCol,
      axis: "col",
    };
  }
  if (!allowVertical) {
    return {
      startRow,
      startCol,
      endRow: startRow,
      endCol: clampCol(hoverCol),
      axis: "row",
    };
  }

  const dRow = Math.abs(hoverRow - startRow);
  const dCol = Math.abs(hoverCol - startCol);
  if (dCol >= dRow) {
    return {
      startRow,
      startCol,
      endRow: startRow,
      endCol: clampCol(hoverCol),
      axis: "row",
    };
  }
  return {
    startRow,
    startCol,
    endRow: hoverRow,
    endCol: startCol,
    axis: "col",
  };
}

/**
 * Determine whether (row, col) lies inside the active drag-to-fill range.
 */
export function isCellInDragFillRange(dragRange, row, col) {
  if (!dragRange) {
    return { inRange: false, isSource: false, isTarget: false };
  }
  const { startRow, startCol, endRow, endCol, axis } = dragRange;
  const isSource = row === startRow && col === startCol;
  let inRange = false;
  if (axis === "row") {
    const minC = Math.min(startCol, endCol);
    const maxC = Math.max(startCol, endCol);
    inRange = row === startRow && col >= minC && col <= maxC;
  } else {
    const minR = Math.min(startRow, endRow);
    const maxR = Math.max(startRow, endRow);
    inRange = col === startCol && row >= minR && row <= maxR;
  }
  return {
    inRange,
    isSource,
    isTarget: inRange && !isSource,
  };
}

/**
 * Resolve all editable target coordinates covered by a drag-to-fill range (excluding the source box).
 */
export function buildDragFillTargets(dragRange, { rowCount = undefined, colCount = undefined, isEditable = /** @type {(r: number, c: number) => boolean} */ (() => true) } = {}) {
  if (!dragRange || !(rowCount > 0) || !(colCount > 0)) {
    return { targets: [], skippedLocked: 0 };
  }
  const { startRow, startCol, endRow, endCol, axis } = dragRange;
  const targets = [];
  let skippedLocked = 0;

  if (axis === "row") {
    if (startRow < 0 || startRow >= rowCount) return { targets: [], skippedLocked: 0 };
    const minC = Math.max(0, Math.min(startCol, endCol));
    const maxC = Math.min(colCount - 1, Math.max(startCol, endCol));
    for (let c = minC; c <= maxC; c += 1) {
      if (c === startCol) continue;
      if (!isEditable(startRow, c)) {
        skippedLocked += 1;
        continue;
      }
      targets.push({ row: startRow, col: c });
    }
  } else {
    if (startCol < 0 || startCol >= colCount) return { targets: [], skippedLocked: 0 };
    const minR = Math.max(0, Math.min(startRow, endRow));
    const maxR = Math.min(rowCount - 1, Math.max(startRow, endRow));
    for (let r = minR; r <= maxR; r += 1) {
      if (r === startRow) continue;
      if (!isEditable(r, startCol)) {
        skippedLocked += 1;
        continue;
      }
      targets.push({ row: r, col: startCol });
    }
  }

  return { targets, skippedLocked };
}

/**
 * Map a parsed 2D clipboard grid onto table coordinates starting at (startRow, startCol).
 */
export function buildTsvPasteTargets(grid, { startRow = undefined, startCol = undefined, rowCount = undefined, colCount = undefined, isEditable = /** @type {(r: number, c: number) => boolean} */ (() => true) } = {}) {
  if (!Array.isArray(grid) || grid.length === 0 || !(rowCount > 0) || !(colCount > 0)) {
    return { targets: [], skippedLocked: 0 };
  }
  const targets = [];
  let skippedLocked = 0;

  for (let rOff = 0; rOff < grid.length; rOff += 1) {
    const r = startRow + rOff;
    if (r < 0 || r >= rowCount) continue;
    const rowArr = grid[rOff] || [];
    for (let cOff = 0; cOff < rowArr.length; cOff += 1) {
      const c = startCol + cOff;
      if (c < 0 || c >= colCount) continue;
      if (!isEditable(r, c)) {
        skippedLocked += 1;
        continue;
      }
      targets.push({ row: r, col: c, rawValue: rowArr[cOff] });
    }
  }

  return { targets, skippedLocked };
}

/**
 * Validate and normalize an outgoing monetary entry (Expenses, Contractors, Dividends).
 */
export function normalizeOutgoingGridValue(
  rawText,
  { thousandsSeparator = ",", parseMoneyFn = undefined, allowNegative = true, allowFormula = false } = {}
) {
  const trimmed = String(rawText ?? "").trim();
  if (trimmed === "" || trimmed === "—" || trimmed === "-") {
    return { valid: true, numeric: 0, isFormula: false, raw: "0" };
  }
  if (allowFormula && trimmed.startsWith("=")) {
    return { valid: true, numeric: NaN, isFormula: true, raw: trimmed };
  }
  if (!allowFormula && trimmed.startsWith("=")) {
    return { valid: false };
  }
  if (!/[0-9]/.test(trimmed)) {
    return { valid: false };
  }

  const parsed = typeof parseMoneyFn === "function"
    ? parseMoneyFn(trimmed, thousandsSeparator)
    : Number(trimmed.replace(/[^0-9.-]/g, ""));
  const rounded = Math.round(parsed * 100) / 100;
  if (!Number.isFinite(rounded) || (!allowNegative && rounded < 0)) {
    return { valid: false };
  }
  return { valid: true, numeric: rounded, isFormula: false, raw: String(rounded) };
}

/**
 * Validate and normalize a Delivery % value (0 to 100).
 */
export function normalizeDeliveryPctValue(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) {
    return { valid: true, formatted: "0%", numeric: 0 };
  }
  const clean = trimmed.replace(/%/g, "").trim();
  if (!clean) {
    return { valid: true, formatted: "0%", numeric: 0 };
  }
  const num = Number(clean);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    return { valid: false };
  }
  return { valid: true, formatted: `${num}%`, numeric: num };
}

/**
 * Validate and normalize a Salaries table entry across all 9 columns (0..8).
 */
export function normalizeSalaryGridValue(
  colIdx,
  rawText,
  {
    currencySymbol = "£",
    thousandsSeparator = ",",
    formatMoneyFn = undefined,
    parseMoneyFn = undefined,
    toInputDateYmdFn = undefined,
    formatToDMmmYyFn = undefined,
    allowFormula = false,
  } = {}
) {
  const trimmed = String(rawText ?? "").trim();

  if (colIdx === 0) {
    if (!trimmed) {
      return { valid: false, reason: "empty_name" };
    }
    return { valid: true, value: trimmed };
  }

  if (colIdx === 1) {
    return { valid: true, value: trimmed };
  }

  if (colIdx === 2) {
    if (allowFormula && trimmed.startsWith("=")) {
      return { valid: true, value: trimmed };
    }
    if (trimmed === "" || trimmed === "—" || trimmed === "-") {
      const zeroStr = typeof formatMoneyFn === "function"
        ? formatMoneyFn(0, 0, currencySymbol, thousandsSeparator)
        : `${currencySymbol}0`;
      return { valid: true, value: zeroStr };
    }
    if (!/[0-9]/.test(trimmed)) {
      return { valid: false };
    }
    const parsed = typeof parseMoneyFn === "function"
      ? parseMoneyFn(trimmed, thousandsSeparator)
      : Number(trimmed.replace(/[^0-9.-]/g, ""));
    const rounded = Math.round(parsed * 100) / 100;
    if (!Number.isFinite(rounded) || rounded < 0) {
      return { valid: false };
    }
    const formatted = typeof formatMoneyFn === "function"
      ? formatMoneyFn(rounded, 0, currencySymbol, thousandsSeparator)
      : `${currencySymbol}${rounded}`;
    return { valid: true, value: formatted };
  }

  if (colIdx === 3) {
    if (!trimmed || trimmed === "—" || trimmed === "-") {
      return { valid: true, value: "1.00" };
    }
    const cleaned = trimmed.replace(/\s+/g, "").replace(",", ".");
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num < 0 || num > 10) {
      return { valid: false };
    }
    return { valid: true, value: trimmed };
  }

  if (colIdx === 4 || colIdx === 5) {
    if (!trimmed || trimmed === "-" || trimmed === "—" || trimmed.toLowerCase() === "n/a") {
      return { valid: true, value: "" };
    }
    const ymd = typeof toInputDateYmdFn === "function" ? toInputDateYmdFn(trimmed) : "";
    if (!ymd) {
      return { valid: false };
    }
    const formatted = typeof formatToDMmmYyFn === "function" ? formatToDMmmYyFn(trimmed) : ymd;
    return { valid: true, value: formatted };
  }

  if (colIdx === 6) {
    const pct = normalizeDeliveryPctValue(trimmed);
    if (!pct.valid) return { valid: false };
    return { valid: true, value: pct.formatted };
  }

  if (colIdx === 7 || colIdx === 8) {
    const lower = trimmed.toLowerCase();
    if (lower === "yes" || lower === "y" || lower === "true" || lower === "1") {
      return { valid: true, value: "Yes" };
    }
    if (lower === "no" || lower === "n" || lower === "false" || lower === "0" || lower === "") {
      return { valid: true, value: "No" };
    }
    return { valid: false };
  }

  return { valid: false };
}

/**
 * Determine valid drag-to-fill directions and column bounds for each Salaries column.
 */
export function resolveSalaryDragConstraints(colIdx) {
  if (colIdx === 0) {
    return { allowed: false };
  }
  if (colIdx === 4 || colIdx === 5) {
    return { allowed: true, allowVertical: true, allowHorizontal: true, clampColMin: 4, clampColMax: 5 };
  }
  if (colIdx === 7 || colIdx === 8) {
    return { allowed: true, allowVertical: true, allowHorizontal: true, clampColMin: 7, clampColMax: 8 };
  }
  if (colIdx === 1 || colIdx === 2 || colIdx === 3 || colIdx === 6) {
    return { allowed: true, allowVertical: true, allowHorizontal: false, clampColMin: colIdx, clampColMax: colIdx };
  }
  return { allowed: false };
}
