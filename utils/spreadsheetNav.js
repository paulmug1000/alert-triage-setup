/**
 * Shared spreadsheet-style keyboard navigation helpers for PMA data-entry grids.
 * Works identically in browser components and Node unit tests (no DOM globals required
 * inside the pure coordinate/decision functions).
 */

const NON_SELECTION_INPUT_TYPES = new Set([
  "number",
  "date",
  "datetime-local",
  "month",
  "week",
  "time",
  "range",
  "checkbox",
  "radio",
]);

/**
 * Determine whether a keyboard event on an active grid cell input should commit and navigate.
 * Returns null if the key should be left to normal browser input handling, or:
 * - { action: "cancel" } for Escape
 * - { action: "move", dir: "left" | "right" | "up" | "down", shouldCommit: true }
 */
export function resolveSpreadsheetKeyAction(
  event,
  { quickEntryMode = false, allowFullSelectionMove = true, allowVertical = true, allowTab = true } = {}
) {
  if (!event || event.isComposing) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;

  const key = event.key;
  if (key === "Escape") {
    return { action: "cancel" };
  }

  if (key === "Tab" && allowTab) {
    return { action: "move", dir: event.shiftKey ? "left" : "right", shouldCommit: true };
  }

  const target = event.target || null;
  const tagName = String(target?.tagName || "").toUpperCase();
  const inputType = String(target?.type || "").toLowerCase();

  if (key === "Enter") {
    // Preserve Shift+Enter newlines inside textareas when explicitly requested.
    if (tagName === "TEXTAREA" && event.shiftKey) return null;
    return { action: "move", dir: event.shiftKey ? "up" : "down", shouldCommit: true };
  }

  if ((key === "ArrowUp" || key === "ArrowDown") && allowVertical) {
    // Allow native dropdown option navigation inside an <select>.
    if (tagName === "SELECT") return null;
    return { action: "move", dir: key === "ArrowUp" ? "up" : "down", shouldCommit: true };
  }

  if (key === "ArrowLeft" || key === "ArrowRight") {
    if (tagName === "SELECT") {
      return { action: "move", dir: key === "ArrowLeft" ? "left" : "right", shouldCommit: true };
    }
    if (quickEntryMode) {
      return { action: "move", dir: key === "ArrowLeft" ? "left" : "right", shouldCommit: true };
    }

    const value = typeof target?.value === "string" ? target.value : "";
    let selStart = null;
    let selEnd = null;
    if (!NON_SELECTION_INPUT_TYPES.has(inputType)) {
      try {
        if (typeof target?.selectionStart === "number") selStart = target.selectionStart;
        if (typeof target?.selectionEnd === "number") selEnd = target.selectionEnd;
      } catch {
        selStart = null;
        selEnd = null;
      }
    }

    // Inputs that don't expose selectionStart (e.g. type="number") cannot distinguish mid-string caret cleanly.
    if (selStart === null || selEnd === null) {
      return value.length === 0
        ? { action: "move", dir: key === "ArrowLeft" ? "left" : "right", shouldCommit: true }
        : null;
    }

    const isAllSelected = allowFullSelectionMove && value.length > 0 && selStart === 0 && selEnd === value.length;
    if (isAllSelected) {
      return { action: "move", dir: key === "ArrowLeft" ? "left" : "right", shouldCommit: true };
    }
    if (key === "ArrowLeft" && selStart === 0 && selEnd === 0) {
      return { action: "move", dir: "left", shouldCommit: true };
    }
    if (key === "ArrowRight" && selStart === value.length && selEnd === value.length) {
      return { action: "move", dir: "right", shouldCommit: true };
    }
    return null;
  }

  return null;
}

/**
 * Convenience boolean wrapper for callers that only need to ask whether ArrowLeft/ArrowRight
 * should move out of an inline cell input.
 */
export function shouldNavigateOnArrowKey(event, options = {}) {
  const res = resolveSpreadsheetKeyAction(event, options);
  return Boolean(res && res.action === "move");
}

/**
 * Find the next editable { row, col } coordinate from (row, col) in a rectangular grid.
 * When `wrapHorizontal` is true (default), Tab / Right wraps to the next row's first editable
 * cell, and Shift+Tab / Left wraps to the previous row's last editable cell.
 */
export function findNextGridCoordinate({
  row,
  col,
  rowCount,
  colCount,
  dir,
  wrapHorizontal = true,
  wrapVertical = false,
  isEditable = /** @type {(r: number, c: number) => boolean} */ (() => true),
}) {
  if (!(rowCount > 0) || !(colCount > 0)) return null;
  const maxSteps = rowCount * colCount;
  let r = row;
  let c = col;

  if (dir === "right" || dir === "left") {
    const step = dir === "right" ? 1 : -1;
    for (let i = 0; i < maxSteps; i++) {
      c += step;
      if (c >= colCount) {
        if (!wrapHorizontal || r + 1 >= rowCount) return null;
        r += 1;
        c = 0;
      } else if (c < 0) {
        if (!wrapHorizontal || r - 1 < 0) return null;
        r -= 1;
        c = colCount - 1;
      }
      if (isEditable(r, c)) return { row: r, col: c };
    }
    return null;
  }

  if (dir === "down" || dir === "up") {
    const step = dir === "down" ? 1 : -1;
    for (let i = 0; i < rowCount; i++) {
      r += step;
      if (r >= rowCount) {
        if (!wrapVertical) return null;
        r = 0;
      } else if (r < 0) {
        if (!wrapVertical) return null;
        r = rowCount - 1;
      }
      if (isEditable(r, c)) return { row: r, col: c };
    }
    return null;
  }

  return null;
}

/**
 * Check if a keydown event is a direct-type printable character that should enter quick-entry
 * overwrite mode on a focused/selected non-editing cell (similar to typing straight into Excel).
 */
export function isPrintableQuickEntryKey(event) {
  if (!event || event.isComposing) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (typeof event.key !== "string" || event.key.length !== 1) return false;
  // Ignore plain spacebar when navigating so Space can remain harmless or toggle checkboxes if needed
  return event.key !== " ";
}

/**
 * Focus and optionally select an always-rendered input/select cell marked with
 * `data-grid-row` and `data-grid-col` attributes inside `rootEl`.
 */
export function focusAlwaysRenderedGridCell(rootEl, row, col, { selectText = true, gridId = null } = {}) {
  const scope = rootEl || (typeof document !== "undefined" ? document : null);
  if (!scope || typeof scope.querySelector !== "function") return null;
  const gridClause = gridId ? `[data-grid-id="${gridId}"]` : "";
  const el = scope.querySelector(`${gridClause}[data-grid-row="${row}"][data-grid-col="${col}"]`);
  if (!el || el.disabled) return null;
  el.focus();
  if (selectText && typeof el.select === "function" && String(el.tagName || "").toUpperCase() === "INPUT") {
    const t = String(el.type || "text").toLowerCase();
    if (!NON_SELECTION_INPUT_TYPES.has(t)) {
      try {
        el.select();
      } catch {
        // Ignore selection errors on unsupported input types
      }
    }
  }
  return el;
}

/**
 * Keyboard handler for always-rendered input grids (Year0, StarterPL, CreateBudget, Salaries modal, Jobs table).
 * Expects inputs to carry `data-grid-row` and `data-grid-col` (and optionally `data-grid-id`).
 */
export function handleAlwaysRenderedGridKeyDown(
  event,
  { row = undefined, col = undefined, rowCount = undefined, colCount = undefined, rootEl = null, gridId = null, allowVertical = true, wrapHorizontal = true, onHandled = null } = {}
) {
  const action = resolveSpreadsheetKeyAction(event, {
    quickEntryMode: false,
    allowVertical,
    allowTab: true,
  });
  if (!action || action.action !== "move") return false;

  const scope = rootEl || (typeof event.currentTarget?.closest === "function"
    ? (gridId
      ? event.currentTarget.closest(`[data-grid-container="${gridId}"]`) || event.currentTarget.closest("table")
      : event.currentTarget.closest("table"))
    : null);
  if (!scope) return false;

  const isCellEditable = (r, c) => {
    const gridClause = gridId ? `[data-grid-id="${gridId}"]` : "";
    const candidate = scope.querySelector(`${gridClause}[data-grid-row="${r}"][data-grid-col="${c}"]`);
    return Boolean(candidate && !candidate.disabled && !candidate.readOnly);
  };

  const next = findNextGridCoordinate({
    row,
    col,
    rowCount,
    colCount,
    dir: action.dir,
    wrapHorizontal,
    isEditable: isCellEditable,
  });
  if (!next) return false;

  event.preventDefault();
  focusAlwaysRenderedGridCell(scope, next.row, next.col, { selectText: true, gridId });
  if (typeof onHandled === "function") onHandled(next, action.dir);
  return true;
}

/**
 * Resolve a keyboard event on a selected/ready (non-editing) grid cell.
 * Returns null if the key should be ignored, or an action object:
 * - { action: "clearSelection" }
 * - { action: "move", dir: "left" | "right" | "up" | "down", wrapHorizontal: boolean }
 * - { action: "edit", quickEntry: boolean, selectAllOnOpen: boolean, caretAtEnd: boolean }
 * - { action: "clearValue" }
 * - { action: "toggleYesNo", value: "Yes" | "No" }
 * - { action: "type", initialValue: string }
 */
export function resolveReadyCellKeyAction(
  event,
  {
    mode = "numeric",
    allowNegative = false,
    allowFormula = false,
    currencySymbol = "£",
    allowVertical = true,
    allowTab = true,
    wrapHorizontalOnArrows = false,
  } = {}
) {
  if (!event || event.isComposing) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;

  const key = event.key;
  if (key === "Escape") {
    return { action: "clearSelection" };
  }

  if (key === "Tab" && allowTab) {
    return { action: "move", dir: event.shiftKey ? "left" : "right", wrapHorizontal: true };
  }

  if (key === "ArrowRight" || key === "ArrowLeft") {
    return {
      action: "move",
      dir: key === "ArrowRight" ? "right" : "left",
      wrapHorizontal: Boolean(wrapHorizontalOnArrows),
    };
  }

  if ((key === "ArrowUp" || key === "ArrowDown") && allowVertical) {
    return {
      action: "move",
      dir: key === "ArrowDown" ? "down" : "up",
      wrapHorizontal: false,
    };
  }

  if (key === "Enter") {
    return { action: "edit", quickEntry: true, selectAllOnOpen: true, caretAtEnd: false };
  }

  if (key === "F2") {
    return { action: "edit", quickEntry: false, selectAllOnOpen: false, caretAtEnd: true };
  }

  if (key === "Delete" || key === "Backspace") {
    return { action: "clearValue" };
  }

  if (typeof key !== "string" || key.length !== 1) return null;

  if (mode === "text") {
    return isPrintableQuickEntryKey(event) ? { action: "type", initialValue: key } : null;
  }

  if (mode === "yesno") {
    const lower = key.toLowerCase();
    if (lower === "y") return { action: "toggleYesNo", value: "Yes" };
    if (lower === "n") return { action: "toggleYesNo", value: "No" };
    return null;
  }

  if (mode === "percent") {
    if (/^[0-9.%]$/.test(key)) {
      return { action: "type", initialValue: key === "%" ? "" : key };
    }
    return null;
  }

  if (mode === "numeric") {
    if (key === "=" && allowFormula) {
      return { action: "type", initialValue: "=" };
    }
    if (currencySymbol && key === currencySymbol) {
      return { action: "type", initialValue: "" };
    }
    if (/^[0-9.]$/.test(key) || (allowNegative && key === "-")) {
      return { action: "type", initialValue: key };
    }
    return null;
  }

  return null;
}

/**
 * Scroll a newly selected grid cell into view smoothly using block/inline "nearest".
 * Runs inside requestAnimationFrame when available in the browser, or synchronously in mock/test scopes.
 */
export function scrollGridCellIntoView(selectorOrMatcher, rootEl = null) {
  const run = () => {
    const scope = rootEl || (typeof document !== "undefined" ? document : null);
    if (!scope) return null;
    try {
      const el =
        typeof selectorOrMatcher === "function"
          ? selectorOrMatcher(scope)
          : typeof selectorOrMatcher === "string" && typeof scope.querySelector === "function"
            ? scope.querySelector(selectorOrMatcher)
            : null;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      return el || null;
    } catch {
      return null;
    }
  };

  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(run);
    return null;
  }
  return run();
}
