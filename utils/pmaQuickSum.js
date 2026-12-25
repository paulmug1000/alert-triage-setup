/**
 * Pure utilities for PMA-wide Quick-Sum selection, parsing, rectangular
 * table-grid hit-testing, and summary formatting.
 *
 * Client & Node safe (zero server or React imports).
 */

const CURRENCY_CHARS = new Set(["£", "$", "€"]);

/**
 * Parses a formatted currency or percentage string from an untagged <td>.
 * Strict by design: requires an explicit currency symbol (£, $, €) or %
 * so bare numbers (years, invoice IDs, counts, dates) are never summed.
 *
 * @param {string} rawText
 * @param {{ thousandsSeparator?: string }} [options]
 * @returns {{
 *   value: number,
 *   unit: "currency" | "percent",
 *   currencySymbol: string,
 *   thousandsSeparator: string,
 *   decimals: number,
 *   explicitDecimals: number | null
 * } | null}
 */
export function parseQuickSumCellText(rawText, options = {}) {
  if (rawText === null || rawText === undefined) return null;
  if (typeof rawText !== "string" && typeof rawText !== "number") return null;

  const str0 = String(rawText).replace(/\u00a0/g, " ").trim();
  if (!str0) return null;
  if (/[\r\n]/.test(str0)) return null;
  if (str0 === "-" || str0 === "—" || str0 === "–") return null;

  // Detect accounting parentheses wrapping the whole string, e.g. "(£1,234.56)" or "(5.0%)"
  let isNeg = false;
  let working = str0;
  if (working.startsWith("(") && working.endsWith(")")) {
    isNeg = true;
    working = working.slice(1, -1).trim();
  }

  // Detect leading minus/plus sign
  if (working.startsWith("-")) {
    isNeg = true;
    working = working.slice(1).trim();
  } else if (working.startsWith("+")) {
    working = working.slice(1).trim();
  }

  // Re-check inner parentheses after currency or sign, e.g. "£(1,234.56)"
  // Percentage check
  if (working.endsWith("%")) {
    const pctBody = working.slice(0, -1).trim();
    if (!pctBody || /[£$€]/.test(pctBody)) return null;
    // Allow optional inner parens or sign on pctBody? Already handled outer, reject weird tokens
    if (!/^[+-]?\d+(?:[.,]\d+)?$/.test(pctBody)) return null;

    let innerNeg = false;
    let numStr = pctBody;
    if (numStr.startsWith("-")) {
      innerNeg = true;
      numStr = numStr.slice(1);
    } else if (numStr.startsWith("+")) {
      numStr = numStr.slice(1);
    }
    const normalized = numStr.replace(",", ".");
    const num = parseFloat(normalized);
    if (!Number.isFinite(num)) return null;
    const signed = (isNeg !== innerNeg ? -1 : 1) * num;
    const hasDecimal = normalized.includes(".");
    const decimals = hasDecimal ? 1 : 0;
    return {
      value: Math.abs(signed) < 1e-12 ? 0 : signed,
      unit: "percent",
      currencySymbol: "",
      thousandsSeparator: options.thousandsSeparator || ",",
      decimals,
      explicitDecimals: decimals,
    };
  }

  // Currency check: must start or end with £, $, or €
  let currencySymbol = "";
  let body = working;

  if (body.length > 0 && CURRENCY_CHARS.has(body[0])) {
    currencySymbol = body[0];
    body = body.slice(1).trim();
  } else if (body.length > 0 && CURRENCY_CHARS.has(body[body.length - 1])) {
    currencySymbol = body[body.length - 1];
    body = body.slice(0, -1).trim();
  } else {
    return null;
  }

  // Reject any second currency symbol or % inside body
  if (!body || /[£$€%]/.test(body)) return null;

  // Handle sign or parentheses inside currency prefix, e.g. "£-1,234.56" or "£(1,234.56)" or "£-"
  if (body.startsWith("(") && body.endsWith(")")) {
    isNeg = true;
    body = body.slice(1, -1).trim();
  }
  if (body.startsWith("-")) {
    // Special case: "£-" or "$-" or "€-" (zero)
    if (body === "-") {
      return {
        value: 0,
        unit: "currency",
        currencySymbol,
        thousandsSeparator: options.thousandsSeparator || (currencySymbol === "€" ? "." : ","),
        decimals: 0,
        explicitDecimals: 0,
      };
    }
    isNeg = true;
    body = body.slice(1).trim();
  } else if (body.startsWith("+")) {
    body = body.slice(1).trim();
  }

  if (!body) return null;

  // Strict numeric body check: only digits, commas, and dots (no letters, slashes, spaces, or extra symbols)
  if (!/^\d[\d.,]*$/.test(body)) return null;
  if (/[.,]$/.test(body)) return null;

  const dotMatches = body.match(/\./g) || [];
  const commaMatches = body.match(/,/g) || [];
  const lastDot = body.lastIndexOf(".");
  const lastComma = body.lastIndexOf(",");

  let num = NaN;
  let detectedThousands = options.thousandsSeparator || ",";
  let hasFractionalDecimals = false;

  if (lastDot !== -1 && lastComma !== -1) {
    if (lastDot > lastComma) {
      // UK/US: 1,234.56 (thousands = ',', decimal = '.')
      const intPart = body.slice(0, lastDot);
      const fracPart = body.slice(lastDot + 1);
      if (intPart.includes(".")) return null;
      if (!/^\d{1,3}(?:,\d{3})*$/.test(intPart) && !/^\d+$/.test(intPart)) return null;
      if (!/^\d{1,4}$/.test(fracPart)) return null;
      num = parseFloat(`${intPart.replace(/,/g, "")}.${fracPart}`);
      detectedThousands = ",";
      hasFractionalDecimals = fracPart.length > 0;
    } else {
      // European: 1.234,56 (thousands = '.', decimal = ',')
      const intPart = body.slice(0, lastComma);
      const fracPart = body.slice(lastComma + 1);
      if (intPart.includes(",")) return null;
      if (!/^\d{1,3}(?:\.\d{3})*$/.test(intPart) && !/^\d+$/.test(intPart)) return null;
      if (!/^\d{1,4}$/.test(fracPart)) return null;
      num = parseFloat(`${intPart.replace(/\./g, "")}.${fracPart}`);
      detectedThousands = ".";
      hasFractionalDecimals = fracPart.length > 0;
    }
  } else if (lastComma !== -1) {
    if (commaMatches.length > 1) {
      // Multiple commas: e.g. 1,234,567
      if (!/^\d{1,3}(?:,\d{3})+$/.test(body)) return null;
      num = parseFloat(body.replace(/,/g, ""));
      detectedThousands = ",";
    } else {
      const [left, right] = body.split(",");
      if (right.length === 3 && options.thousandsSeparator !== "." && !(currencySymbol === "€" && left === "0")) {
        // UK/US thousands: 1,234 (or 12,345)
        if (!/^\d{1,3}$/.test(left)) return null;
        num = parseFloat(`${left}${right}`);
        detectedThousands = ",";
      } else if (right.length <= 2 || options.thousandsSeparator === "." || currencySymbol === "€") {
        // European decimal comma: 123,45 or 1234,5
        if (!/^\d+$/.test(left) || !/^\d{1,4}$/.test(right)) return null;
        num = parseFloat(`${left}.${right}`);
        detectedThousands = ".";
        hasFractionalDecimals = right.length > 0;
      } else {
        return null;
      }
    }
  } else if (lastDot !== -1) {
    if (dotMatches.length > 1) {
      // Multiple dots: e.g. 1.000.000 (European thousands)
      if (!/^\d{1,3}(?:\.\d{3})+$/.test(body)) return null;
      num = parseFloat(body.replace(/\./g, ""));
      detectedThousands = ".";
    } else {
      const [left, right] = body.split(".");
      if (right.length === 3 && (options.thousandsSeparator === "." || currencySymbol === "€")) {
        // European thousands with €: €1.234
        if (!/^\d{1,3}$/.test(left)) return null;
        num = parseFloat(`${left}${right}`);
        detectedThousands = ".";
      } else {
        // Standard decimal dot: £123.45 or £1234.5
        if (!/^\d+$/.test(left) || !/^\d{1,4}$/.test(right)) return null;
        num = parseFloat(`${left}.${right}`);
        detectedThousands = options.thousandsSeparator || ",";
        hasFractionalDecimals = right.length > 0;
      }
    }
  } else {
    // Pure integer digits
    if (!/^\d+$/.test(body)) return null;
    num = parseFloat(body);
    detectedThousands = options.thousandsSeparator || (currencySymbol === "€" ? "." : ",");
  }

  if (!Number.isFinite(num)) return null;
  const signed = isNeg ? -Math.abs(num) : num;
  const decimals = hasFractionalDecimals ? 2 : 0;

  return {
    value: Math.abs(signed) < 1e-12 ? 0 : signed,
    unit: "currency",
    currencySymbol,
    thousandsSeparator: detectedThousands,
    decimals,
    explicitDecimals: decimals,
  };
}

/**
 * Extracts visible text inside a <td> while skipping ignored chrome
 * (note triangles, hover tooltips, inputs, buttons, etc.).
 *
 * @param {Element | null} tdEl
 * @returns {string}
 */
export function extractCleanCellText(tdEl) {
  if (!tdEl) return "";
  const parts = [];
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      // Text node
      if (node.nodeValue) parts.push(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") return;
    if (typeof node.hasAttribute === "function" && node.hasAttribute("data-pma-sum-ignore")) return;
    const children = node.childNodes;
    for (let i = 0; i < children.length; i++) {
      walk(children[i]);
    }
  };
  walk(tdEl);
  return parts.join("").replace(/\u00a0/g, " ").trim();
}

/**
 * Parses a DOM <td> element into a summable descriptor.
 * Uses exact `data-sum-value` metadata when tagged; otherwise falls back to
 * strict currency/percent text parsing.
 *
 * @param {HTMLTableCellElement | null} tdEl
 */
export function parseQuickSumElement(tdEl) {
  if (!tdEl || tdEl.tagName !== "TD") return null;
  if (typeof tdEl.hasAttribute === "function" && tdEl.hasAttribute("data-pma-sum-ignore")) return null;
  if (typeof tdEl.closest === "function" && tdEl.closest("[data-pma-sum-ignore]")) return null;

  const table = typeof tdEl.closest === "function" ? tdEl.closest("table") : null;
  const rawAttr = typeof tdEl.getAttribute === "function" ? tdEl.getAttribute("data-sum-value") : null;
  const key = typeof tdEl.getAttribute === "function" ? tdEl.getAttribute("data-sum-key") || null : null;

  if (rawAttr !== null && rawAttr !== "") {
    const num = Number(rawAttr);
    if (!Number.isFinite(num)) return null;

    const unitRaw =
      tdEl.getAttribute("data-sum-unit") ||
      table?.getAttribute("data-sum-unit") ||
      "currency";
    const unit = unitRaw === "percent" ? "percent" : unitRaw === "number" ? "number" : "currency";
    const currencySymbol =
      unit === "currency"
        ? tdEl.getAttribute("data-sum-currency") ||
          table?.getAttribute("data-sum-currency") ||
          "£"
        : "";
    const thousandsSeparator =
      tdEl.getAttribute("data-sum-thousands") ||
      table?.getAttribute("data-sum-thousands") ||
      (currencySymbol === "€" ? "." : ",");
    const decimalsAttr =
      tdEl.getAttribute("data-sum-decimals") ?? table?.getAttribute("data-sum-decimals");
    const explicitDecimals =
      decimalsAttr !== null && decimalsAttr !== "" && Number.isFinite(Number(decimalsAttr))
        ? Number(decimalsAttr)
        : null;

    return {
      value: Math.abs(num) < 1e-12 ? 0 : num,
      unit,
      currencySymbol,
      thousandsSeparator,
      decimals: explicitDecimals ?? (unit === "percent" ? 1 : 0),
      explicitDecimals,
      key,
      isExact: true,
    };
  }

  // Fallback mode: skip active form-input cells unless explicitly tagged with data-sum-value
  if (typeof tdEl.querySelector === "function" && tdEl.querySelector("input, textarea, select")) {
    return null;
  }

  const text = extractCleanCellText(tdEl);
  const tableThousands = table?.getAttribute?.("data-sum-thousands") || undefined;
  const parsed = parseQuickSumCellText(text, { thousandsSeparator: tableThousands });
  if (!parsed) return null;

  return {
    ...parsed,
    key,
    isExact: false,
  };
}

/**
 * Checks whether two summable cell entries share compatible units/currencies.
 */
export function isCompatibleSumEntry(baseEntry, candidateEntry) {
  if (!baseEntry || !candidateEntry) return false;
  if (baseEntry.unit !== candidateEntry.unit) return false;
  if (baseEntry.unit === "currency" && baseEntry.currencySymbol !== candidateEntry.currencySymbol) {
    return false;
  }
  return true;
}

/**
 * Builds a 2D logical occupancy grid for a table or array of rows, correctly
 * accounting for colSpan and rowSpan.
 *
 * @param {HTMLTableElement | Array<{ cells: Array<any> }>} tableOrRows
 */
export function computeTableCellGrid(tableOrRows) {
  let rows = [];
  if (Array.isArray(tableOrRows)) {
    rows = tableOrRows;
  } else if (tableOrRows && tableOrRows.rows) {
    rows = Array.from(tableOrRows.rows).filter(
      (r) => typeof window === "undefined" || r.offsetParent !== null
    );
  }

  const occupied = []; // occupied[r][c] = true
  const placements = []; // { cell, r1, r2, c1, c2 }
  const cellToPlacement = new Map();

  for (let r = 0; r < rows.length; r++) {
    if (!occupied[r]) occupied[r] = [];
    const rowCells = Array.from(rows[r].cells || []);
    let c = 0;
    for (let i = 0; i < rowCells.length; i++) {
      while (occupied[r][c]) c++;
      const cell = rowCells[i];
      const colSpan = Math.max(1, Number(cell.colSpan) || 1);
      const rowSpan = Math.max(1, Number(cell.rowSpan) || 1);
      const r1 = r;
      const r2 = r + rowSpan - 1;
      const c1 = c;
      const c2 = c + colSpan - 1;

      for (let rr = r1; rr <= r2; rr++) {
        if (!occupied[rr]) occupied[rr] = [];
        for (let cc = c1; cc <= c2; cc++) {
          occupied[rr][cc] = true;
        }
      }

      const placement = { cell, r1, r2, c1, c2 };
      placements.push(placement);
      cellToPlacement.set(cell, placement);
      c = c2 + 1;
    }
  }

  return { placements, cellToPlacement };
}

/**
 * Returns all cells whose logical (row, col) span intersects the bounding
 * rectangle formed by startCell and endCell, in visual row-major order.
 *
 * @param {HTMLTableElement | Array<any> | { placements: Array<any>, cellToPlacement: Map<any, any> }} tableOrGrid
 * @param {any} startCell
 * @param {any} endCell
 */
export function getCellsInTableRect(tableOrGrid, startCell, endCell) {
  if (!tableOrGrid || !startCell || !endCell) return [];
  const grid =
    tableOrGrid && "cellToPlacement" in tableOrGrid && tableOrGrid.cellToPlacement instanceof Map
      ? tableOrGrid
      : computeTableCellGrid(/** @type {any} */ (tableOrGrid));

  const a = grid.cellToPlacement.get(startCell);
  const b = grid.cellToPlacement.get(endCell);
  if (!a || !b) return [];

  const minR = Math.min(a.r1, b.r1);
  const maxR = Math.max(a.r2, b.r2);
  const minC = Math.min(a.c1, b.c1);
  const maxC = Math.max(a.c2, b.c2);

  const out = [];
  for (let i = 0; i < grid.placements.length; i++) {
    const p = grid.placements[i];
    if (p.r2 >= minR && p.r1 <= maxR && p.c2 >= minC && p.c1 <= maxC) {
      out.push(p.cell);
    }
  }
  return out;
}

/**
 * Formats a number according to unit, currency symbol, thousands separator,
 * and decimal count. Avoids "-£0" / "-0.0%" artifacts.
 */
export function formatQuickSumNumber(
  val,
  { unit = "currency", currencySymbol = "£", thousandsSeparator = ",", decimals = 0 } = {}
) {
  const num = Number(val);
  if (!Number.isFinite(num)) return "";

  const factor = Math.pow(10, Math.max(0, decimals));
  const rounded = Math.round((num + Number.EPSILON) * factor) / factor;
  const normalized = Math.abs(rounded) < 1e-9 ? 0 : rounded;
  const sign = normalized < 0 ? "-" : "";
  const absVal = Math.abs(normalized);

  if (unit === "percent") {
    return `${sign}${absVal.toFixed(decimals)}%`;
  }

  const sep = thousandsSeparator === "." ? "." : ",";
  const decimalSep = sep === "." ? "," : ".";
  const fixedStr = decimals > 0 ? absVal.toFixed(decimals) : Math.round(absVal).toString();
  const [intPart, fracPart] = fixedStr.split(".");
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  const formattedNum = fracPart !== undefined ? `${groupedInt}${decimalSep}${fracPart}` : groupedInt;

  if (unit === "number") {
    return `${sign}${formattedNum}`;
  }
  return `${sign}${currencySymbol || "£"}${formattedNum}`;
}

/**
 * Summarizes an array of parsed Quick-Sum entries into count, sum, average,
 * formatted strings, and a clean paste-ready copyValue.
 *
 * @param {Array<{
 *   value: number,
 *   unit: "currency" | "percent" | "number",
 *   currencySymbol?: string,
 *   thousandsSeparator?: string,
 *   decimals?: number,
 *   explicitDecimals?: number | null
 * }>} entries
 */
export function summarizeQuickSumEntries(entries = []) {
  const count = entries.length;
  if (count === 0) {
    return {
      count: 0,
      sum: 0,
      average: 0,
      unit: "currency",
      currencySymbol: "£",
      thousandsSeparator: ",",
      formattedSum: "£0",
      formattedAverage: "£0",
      copyValue: "0",
    };
  }

  const first = entries[0];
  const unit = first.unit || "currency";
  const currencySymbol = unit === "currency" ? first.currencySymbol || "£" : "";
  const thousandsSeparator = first.thousandsSeparator || (currencySymbol === "€" ? "." : ",");

  // Avoid floating-point drift when summing 2dp numbers in cents if possible
  const rawSum = entries.reduce((acc, item) => acc + (Number(item.value) || 0), 0);
  const sum = Math.abs(rawSum) < 1e-9 ? 0 : rawSum;
  const rawAvg = sum / count;
  const average = Math.abs(rawAvg) < 1e-9 ? 0 : rawAvg;

  const hasFractional = (v) => Math.abs(v - Math.round(v)) > 0.0005;

  if (unit === "percent") {
    const formattedSum = formatQuickSumNumber(sum, { unit: "percent", decimals: 1 });
    const formattedAverage = formatQuickSumNumber(average, { unit: "percent", decimals: 1 });
    const roundedPct = Math.round(sum * 10) / 10;
    const normPct = Math.abs(roundedPct) < 1e-9 ? 0 : roundedPct;
    return {
      count,
      sum,
      average,
      unit,
      currencySymbol: "",
      thousandsSeparator,
      formattedSum,
      formattedAverage,
      copyValue: `${normPct.toFixed(1)}%`,
    };
  }

  const anyExplicit2 = entries.some(
    (e) => (e.explicitDecimals !== null && e.explicitDecimals !== undefined && e.explicitDecimals >= 2) || (e.decimals || 0) >= 2
  );
  const sumDecimals =
    anyExplicit2 || entries.some((e) => hasFractional(e.value)) || hasFractional(sum) ? 2 : 0;
  const avgDecimals = sumDecimals === 2 || hasFractional(average) ? 2 : 0;

  const formattedSum = formatQuickSumNumber(sum, {
    unit,
    currencySymbol,
    thousandsSeparator,
    decimals: sumDecimals,
  });
  const formattedAverage = formatQuickSumNumber(average, {
    unit,
    currencySymbol,
    thousandsSeparator,
    decimals: avgDecimals,
  });

  const roundedCopy = Math.round((sum + Number.EPSILON) * 100) / 100;
  const normCopy = Math.abs(roundedCopy) < 1e-9 ? 0 : roundedCopy;
  const copyValue = Number.isInteger(normCopy) ? String(normCopy) : normCopy.toFixed(2);

  return {
    count,
    sum,
    average,
    unit,
    currencySymbol,
    thousandsSeparator,
    formattedSum,
    formattedAverage,
    copyValue,
  };
}
