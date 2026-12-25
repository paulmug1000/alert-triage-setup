/**
 * ============================================================================
 * SHARED PURE SPREADSHEET PRIMITIVES (Date Serials, Math, 2D Grids, Categories)
 * ============================================================================
 * Extracted 100% verbatim from `masterFormulaEngine.js` and
 * `clientFormulaEngine.js` so pure-relational runtime modules have zero
 * dependencies on legacy GAS AST engines.
 *
 * NOTE: Master-convention and Client-convention date/serial helpers differ on
 * `serialToYMD` return shape (object `{ year, month1, day }` vs array tuple
 * `[y, m, d]`) and `eomonthSerial`/`edateSerial` null-vs-error semantics.
 * Both exact semantics are exported side-by-side here.
 * ============================================================================
 */

const MS_PER_DAY = 86400000;
const EPOCH_OFFSET_DAYS = 25569; // Days between 1899-12-30 and 1970-01-01

export const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const MONTHS_FULL = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// ============================================================================
// MASTER-CONVENTION PRIMITIVES (Verbatim from masterFormulaEngine.js)
// ============================================================================

export function todaySerial() {
  const now = new Date();
  // Use UK date components to match spreadsheet locale (Europe/London)
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const y = Number(parts.find((p) => p.type === "year")?.value || now.getUTCFullYear());
  const m = Number(parts.find((p) => p.type === "month")?.value || now.getUTCMonth() + 1);
  const d = Number(parts.find((p) => p.type === "day")?.value || now.getUTCDate());
  return ymdToSerial(y, m, d);
}

export function ymdToSerial(year, month1, day) {
  const utcMs = Date.UTC(year, month1 - 1, day);
  return Math.round(utcMs / MS_PER_DAY) + EPOCH_OFFSET_DAYS;
}

export function serialToYMD(serial) {
  const days = Math.floor(Number(serial));
  const utcMs = (days - EPOCH_OFFSET_DAYS) * MS_PER_DAY;
  const dt = new Date(utcMs);
  return {
    year: dt.getUTCFullYear(),
    month1: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

export function edateSerial(startVal, monthsOffset) {
  const s = toSerialOrNull(startVal);
  if (s === null) return "";
  const mOff = Math.trunc(Number(monthsOffset) || 0);
  const { year, month1, day } = serialToYMD(s);
  const totalMonths = (year * 12 + (month1 - 1)) + mOff;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth0 + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);
  return ymdToSerial(targetYear, targetMonth0 + 1, clampedDay);
}

export function eomonthSerial(startVal, monthsOffset) {
  const s = toSerialOrNull(startVal);
  if (s === null) return "";
  const mOff = Math.trunc(Number(monthsOffset) || 0);
  const { year, month1 } = serialToYMD(s);
  const totalMonths = (year * 12 + (month1 - 1)) + mOff;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth0 + 1, 0)).getUTCDate();
  return ymdToSerial(targetYear, targetMonth0 + 1, lastDay);
}

export function toSerialOrNull(val) {
  if (val === "" || val === null || val === undefined || typeof val === "boolean") return null;
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const str = String(val).trim();
  if (!str) return null;
  const cleanedNum = str.replace(/,/g, "");
  if (/^-?\d+(\.\d+)?$/.test(cleanedNum)) {
    return Number(cleanedNum);
  }
  // Check D-MMM-YY or DD-MMM-YYYY (e.g. "5-Aug-25", "11-Sep-25", "09-Nov-26 07:15", "09-Nov-26, 07:15")
  const dmyMatch = str.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,9})[-/\s](\d{2,4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const mToken = dmyMatch[2].toLowerCase();
    let mIdx = MONTHS_SHORT.findIndex((m) => m.toLowerCase() === mToken);
    if (mIdx < 0) {
      mIdx = MONTHS_FULL.findIndex((m) => m.toLowerCase() === mToken);
    }
    let y = Number(dmyMatch[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mIdx >= 0) {
      const baseSerial = ymdToSerial(y, mIdx + 1, d);
      if (dmyMatch[4] !== undefined) {
        const hh = Number(dmyMatch[4]) || 0;
        const mm = Number(dmyMatch[5]) || 0;
        const ss = Number(dmyMatch[6]) || 0;
        return baseSerial + (hh * 3600 + mm * 60 + ss) / 86400;
      }
      return baseSerial;
    }
  }
  // Check Month-Year strings (e.g. "November 2025", "Nov 2025", "Nov-25", "Nov-2025")
  const myMatch = str.match(/^([A-Za-z]{3,9})[-/\s]+(\d{2,4})$/);
  if (myMatch) {
    const mToken = myMatch[1].toLowerCase();
    let mIdx = MONTHS_SHORT.findIndex((m) => m.toLowerCase() === mToken);
    if (mIdx < 0) {
      mIdx = MONTHS_FULL.findIndex((m) => m.toLowerCase() === mToken);
    }
    if (mIdx >= 0) {
      let y = Number(myMatch[2]);
      if (y < 100) y += y >= 70 ? 1900 : 2000;
      return ymdToSerial(y, mIdx + 1, 1);
    }
  }
  // Check DD/MM/YYYY (UK format, with optional comma before time e.g. "23/03/2022, 00:15")
  const ukSlash = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (ukSlash) {
    const d = Number(ukSlash[1]);
    const m = Number(ukSlash[2]);
    let y = Number(ukSlash[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    const baseSerial = ymdToSerial(y, m, d);
    if (ukSlash[4] !== undefined) {
      const hh = Number(ukSlash[4]) || 0;
      const mm = Number(ukSlash[5]) || 0;
      const ss = Number(ukSlash[6]) || 0;
      return baseSerial + (hh * 3600 + mm * 60 + ss) / 86400;
    }
    return baseSerial;
  }
  // Check YYYY-MM-DD (with optional time)
  const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (isoMatch) {
    const baseSerial = ymdToSerial(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    if (isoMatch[4] !== undefined) {
      const hh = Number(isoMatch[4]) || 0;
      const mm = Number(isoMatch[5]) || 0;
      const ss = Number(isoMatch[6]) || 0;
      return baseSerial + (hh * 3600 + mm * 60 + ss) / 86400;
    }
    return baseSerial;
  }
  const parsed = Date.parse(str);
  if (!Number.isNaN(parsed)) {
    const dt = new Date(parsed);
    if (str.endsWith("Z")) {
      return ymdToSerial(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    }
    return ymdToSerial(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
  }
  return null;
}

export function formatSerialDMMMYY(serialVal) {
  const s = toSerialOrNull(serialVal);
  if (s === null) return String(serialVal ?? "");
  const { year, month1, day } = serialToYMD(s);
  const yy = String(year).slice(-2);
  return `${day}-${MONTHS_SHORT[month1 - 1]}-${yy}`;
}

export function isBlankCell(v) {
  return v === "" || v === null || v === undefined;
}

export function gsN(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  return 0;
}

export function toNumOrNull(v) {
  if (isBlankCell(v) || typeof v === "boolean") return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v).trim().replace(/,/g, "");
  if (!s) return null;
  if (s.endsWith("%")) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function toNumOrZero(v) {
  const n = toNumOrNull(v);
  return n === null ? 0 : n;
}

export function gsRound(val, decimals = 2) {
  const n = toNumOrNull(val);
  if (n === null) return "";
  const factor = Math.pow(10, decimals);
  // Google Sheets ROUND uses half-away-from-zero
  const sign = n < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(n) * factor)) / factor;
}

/**
 * Google Sheets `=` comparison:
 * - Case-insensitive for strings
 * - Empty string `""` equals `null`/`undefined`/`""`
 * - Numeric comparison if both are numbers
 */
export function gsEq(a, b) {
  const aBlank = isBlankCell(a);
  const bBlank = isBlankCell(b);
  if (aBlank && bBlank) return true;
  if (aBlank || bBlank) return false;
  if (typeof a === "boolean" || typeof b === "boolean") {
    if (typeof a === "boolean" && typeof b === "boolean") return a === b;
    return String(a).toUpperCase() === String(b).toUpperCase();
  }
  if (typeof a === "number" && typeof b === "number") {
    return a === b;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a.toLowerCase() === b.toLowerCase();
  }
  // In Google Sheets, number = string is FALSE unless coerced, EXCEPT in our JSON grid
  // sometimes numbers/booleans were serialized as strings during sheet dumps.
  return false;
}

/**
 * Loose equality for values that might have been serialized as strings in JSON grids
 */
export function gsValEq(a, b) {
  if (gsEq(a, b)) return true;
  const na = toNumOrNull(a);
  const nb = toNumOrNull(b);
  if (na !== null && nb !== null && na === nb) return true;
  return String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
}

export function gsProper(val) {
  const s = String(val ?? "").toLowerCase();
  return s.replace(/(?:^|[^a-zA-Z])([a-zA-Z])/g, (m, ch) => m.slice(0, -1) + ch.toUpperCase());
}

export function getCell(grid, r0, c0) {
  if (!Array.isArray(grid) || !Array.isArray(grid[r0])) return "";
  const v = grid[r0][c0];
  return v === null || v === undefined ? "" : v;
}

export function setCell(grid, r0, c0, val) {
  if (!Number.isInteger(r0) || r0 < 0 || r0 >= 50000 || !Number.isInteger(c0) || c0 < 0 || c0 >= 600) {
    throw new Error(`sheetPrimitives.setCell index out of bounds (${r0}, ${c0})`);
  }
  while (grid.length <= r0) grid.push([]);
  while (grid[r0].length <= c0) grid[r0].push("");
  grid[r0][c0] = val === null || val === undefined ? "" : val;
}

export function buildSafeCommaOrRegex_(rawStr) {
  const parts = String(rawStr || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return parts.length > 0 ? new RegExp(parts.join("|"), "i") : null;
}

export function clearRect(grid, startR0, endR0, startC0, endC0) {
  const maxR = Math.min(grid.length - 1, endR0);
  for (let r = startR0; r <= maxR; r++) {
    if (!Array.isArray(grid[r])) continue;
    const maxC = Math.min(grid[r].length - 1, endC0);
    for (let c = startC0; c <= maxC; c++) {
      grid[r][c] = "";
    }
  }
}

export function writeRect(grid, startR0, startC0, rows2D, numCols) {
  for (let i = 0; i < rows2D.length; i++) {
    const r0 = startR0 + i;
    while (grid.length <= r0) grid.push([]);
    const row = rows2D[i] || [];
    const width = numCols != null ? numCols : row.length;
    while (grid[r0].length < startC0 + width) grid[r0].push("");
    for (let j = 0; j < width; j++) {
      const v = row[j];
      grid[r0][startC0 + j] = v === null || v === undefined ? "" : v;
    }
  }
}

export function compactGrid2D(grid) {
  if (!Array.isArray(grid)) return [];
  const rows = [];
  for (let r = 0; r < grid.length; r++) {
    const srcRow = grid[r];
    if (!Array.isArray(srcRow)) {
      rows.push([]);
      continue;
    }
    let lastNonEmpty = -1;
    for (let c = srcRow.length - 1; c >= 0; c--) {
      const v = srcRow[c];
      if (v !== "" && v !== null && v !== undefined) {
        lastNonEmpty = c;
        break;
      }
    }
    if (lastNonEmpty < 0) {
      rows.push([]);
    } else {
      const trimmed = new Array(lastNonEmpty + 1);
      for (let c = 0; c <= lastNonEmpty; c++) {
        const v = srcRow[c];
        trimmed[c] = v === null || v === undefined ? "" : v;
      }
      rows.push(trimmed);
    }
  }
  while (rows.length > 0 && rows[rows.length - 1].length === 0) {
    rows.pop();
  }
  return rows;
}

export function compactGridInPlace(grid) {
  if (!Array.isArray(grid)) return;
  const compacted = compactGrid2D(grid);
  grid.splice(0, grid.length, ...compacted);
}

export function matchInRow0(needle, rowArr, startCol0 = 0, endCol0 = null) {
  if (isBlankCell(needle) || !Array.isArray(rowArr)) return -1;
  const target = String(needle).trim().toLowerCase();
  const maxC = endCol0 != null ? Math.min(rowArr.length - 1, endCol0) : rowArr.length - 1;
  for (let c = startCol0; c <= maxC; c++) {
    const cell = rowArr[c];
    if (!isBlankCell(cell) && String(cell).trim().toLowerCase() === target) {
      return c - startCol0; // 0-based offset within slice
    }
  }
  return -1;
}

/**
 * Google Sheets comparator for SORT(range, sortCol, isAscending)
 * In Google Sheets:
 * - Numbers < Strings < Booleans < Blank ("")
 * - Blank cells ("") ALWAYS sort last in both ascending and descending!
 */
export function gsSortCompare(a, b, isAsc = true) {
  const aBlank = isBlankCell(a);
  const bBlank = isBlankCell(b);
  if (aBlank && bBlank) return 0;
  if (aBlank) return 1; // Blanks always at the bottom in Google Sheets SORT
  if (bBlank) return -1;

  const dir = isAsc ? 1 : -1;
  const na = typeof a === "number" ? a : toSerialOrNull(a);
  const nb = typeof b === "number" ? b : toSerialOrNull(b);
  const aIsNum = typeof a === "number" || (na !== null && /^-?\d+(\.\d+)?$/.test(String(a).trim()));
  const bIsNum = typeof b === "number" || (nb !== null && /^-?\d+(\.\d+)?$/.test(String(b).trim()));

  if (aIsNum && bIsNum) {
    const va = typeof a === "number" ? a : Number(a);
    const vb = typeof b === "number" ? b : Number(b);
    if (va !== vb) return (va < vb ? -1 : 1) * dir;
    return 0;
  }
  if (aIsNum !== bIsNum) {
    return (aIsNum ? -1 : 1) * dir;
  }
  const sa = String(a).toLowerCase();
  const sb = String(b).toLowerCase();
  if (sa !== sb) return (sa < sb ? -1 : 1) * dir;
  return 0;
}

export function evaluateOutgoingsMasterTab(grids) {
  const keyInfo = grids.KeyInfo;
  const outgoings = grids.Outgoings;
  if (!Array.isArray(outgoings) || !Array.isArray(keyInfo)) return;

  const fyStart = toSerialOrNull(getCell(keyInfo, 1, 1)); // KeyInfo!B2
  if (fyStart !== null) {
    // G1:R1 (cols 6..17), V1:AG1 (cols 21..32), AK1:AV1 (cols 36..47)
    let curr = fyStart;
    const monthCols = [
      6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
      21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
      36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
    ];
    for (let i = 0; i < monthCols.length; i++) {
      const col = monthCols[i];
      if (i > 0) {
        const prevEom = eomonthSerial(curr, 1);
        const { year, month1 } = serialToYMD(prevEom);
        curr = ymdToSerial(year, month1, 1);
      }
      setCell(outgoings, 0, col, curr);
    }
  }
}

export function getTrackerStartSerial_(keyInfo) {
  const raw = getCell(keyInfo, 1, 1); // KeyInfo!B2
  return toSerialOrNull(raw);
}

export function matchesExpenseCategoryEntry_(rawAcct, categoryEntry) {
  const acct = String(rawAcct || "").trim().toLowerCase();
  const entry = String(categoryEntry || "").trim().toLowerCase();
  if (!acct || !entry) return false;
  if (acct === entry) return true;
  const acctParts = acct.split(" - ");
  const entryParts = entry.split(" - ");
  const acctCode = acctParts.length > 1 ? acctParts[0].trim() : "";
  const acctName = acctParts.length > 1 ? acctParts.slice(1).join(" - ").trim() : acct;
  const entryCode = entryParts.length > 1 ? entryParts[0].trim() : "";
  const entryName = entryParts.length > 1 ? entryParts.slice(1).join(" - ").trim() : entry;
  if (acctCode && entryCode && acctCode === entryCode) return true;
  if (acctName && entryName && acctName === entryName) return true;
  return false;
}

export function getExpenseCategoryConfig_(keyInfo) {
  const revFocus = String(getCell(keyInfo, 14, 1) || "Revenue").trim(); // KeyInfo!B15
  const rawDcMode = String(getCell(keyInfo, 7, 3) || "Contractors").trim(); // KeyInfo!D8
  const directCostsMode =
    revFocus.toLowerCase() === "income"
      ? "Pass-through"
      : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");

  const readColList = (startR0, endR0) => {
    const out = [];
    for (let r = startR0; r <= endR0; r++) {
      const val = String(getCell(keyInfo, r, 45) ?? "").trim(); // Col AT = 45
      if (val) out.push(val);
    }
    return out;
  };

  return {
    directCostsMode,
    contractorsList: readColList(3, 21), // KeyInfo!AT4:AT22
    passThroughList: readColList(23, 39), // KeyInfo!AT24:AT40
  };
}

export function classifyExpenseCategory_(accountName, cfg) {
  if (!cfg || cfg.directCostsMode !== "Pass-through") return "contractor";
  if (cfg.passThroughList.some((entry) => matchesExpenseCategoryEntry_(accountName, entry))) {
    return "passthrough";
  }
  if (cfg.contractorsList.some((entry) => matchesExpenseCategoryEntry_(accountName, entry))) {
    return "contractor";
  }
  if (cfg.contractorsList.length === 0 && cfg.passThroughList.length > 0) {
    return "passthrough";
  }
  return "contractor";
}

export function isUnpaidPulseInvoiceStatus_(statusVal) {
  const s = String(statusVal ?? "").trim().toLowerCase();
  if (!s) return false;
  if (s === "paid" || s === "paid (part)") return false;
  if (s.includes("void") || s.includes("deleted") || s.includes("cancel")) return false;
  return true;
}

export function isUnpaidPulseBillStatus_(statusVal) {
  const s = String(statusVal ?? "").trim().toLowerCase();
  if (!s) return false;
  if (s === "paid" || s === "paid (part)" || s === "auto") return false;
  if (s.includes("void") || s.includes("deleted") || s.includes("cancel")) return false;
  return true;
}

export function isRealNonPlaceholderRef_(refVal) {
  const s = String(refVal ?? "").trim();
  if (!s) return false;
  return !/^(?:PLACE-|MANUAL-ENTRY|UNRECON-GAP)/i.test(s);
}

export function firstOfNextMonthSerial_(prevSerial) {
  if (prevSerial === null || prevSerial === "") return null;
  const eo = eomonthSerial(prevSerial, 1);
  if (eo === null || eo === "") return null;
  const ymd = serialToYMD(eo);
  if (!ymd || !ymd.month1) return null;
  return ymdToSerial(ymd.year, ymd.month1, 1);
}

export function iferrorDiv_(num, den) {
  const n = toNumOrNull(num);
  const d = toNumOrNull(den);
  if (n === null || d === null || d === 0) return "";
  return n / d;
}

export function sumRangeCol_(grid, rStart, rEnd, c0) {
  let total = 0;
  const maxR = Math.min(rEnd, grid.length - 1);
  for (let r0 = rStart; r0 <= maxR; r0++) {
    total += toNumOrZero(getCell(grid, r0, c0));
  }
  return total;
}

// ============================================================================
// CLIENT-CONVENTION STRICT PRIMITIVES (Verbatim from clientFormulaEngine.js)
// ============================================================================

const ERROR_PREFIXES = ["#REF!", "#N/A", "#VALUE!", "#DIV/0!", "#NUM!", "#NAME?", "#ERROR!"];

class SheetError {
  constructor(code, message = "") {
    this.code = code || "#ERROR!";
    this.message = message;
  }
  toString() {
    return this.message ? `${this.code} (${this.message})` : this.code;
  }
}

function isSheetError(val) {
  if (val instanceof SheetError) return true;
  if (typeof val === "string") {
    for (let i = 0; i < ERROR_PREFIXES.length; i++) {
      if (val.startsWith(ERROR_PREFIXES[i])) return true;
    }
  }
  return false;
}

function toErrorObject(val) {
  if (val instanceof SheetError) return val;
  if (typeof val === "string") {
    for (const p of ERROR_PREFIXES) {
      if (val.startsWith(p)) return new SheetError(p, val.slice(p.length).trim().replace(/^\(|\)$/g, ""));
    }
  }
  return new SheetError("#ERROR!", String(val || ""));
}

function serialToUTCDate(serial) {
  const days = Math.floor(Number(serial));
  return new Date(Math.round((days - EPOCH_OFFSET_DAYS) * MS_PER_DAY));
}

function parseFormulaNumericText_(s) {
  if (!s || s.startsWith("'")) return null;
  const parenMatch = /^\(\s*(?:[£$€]\s*)?([\d,]+(?:\.\d+)?%?)\s*\)$/.exec(s);
  if (parenMatch) {
    const inner = parenMatch[1].replace(/,/g, "");
    if (/^\d+(\.\d+)?%$/.test(inner)) {
      const p = parseFloat(inner);
      return Number.isFinite(p) ? -Math.abs(p) / 100 : null;
    }
    const n = Number(inner);
    return Number.isFinite(n) ? (n === 0 ? 0 : -Math.abs(n)) : null;
  }
  // Signed currency or unsigned currency + comma-grouped numbers (e.g. "-£974", "- £974", "+£500", "£1,200")
  const signedCur = /^([+-])\s*[£$€]\s*(?:0(?:\.\d+)?|[1-9]\d{0,2}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)$/.test(s);
  const cleaned = signedCur
    ? `${s[0]}${s.replace(/^[+-]\s*[£$€]\s*/, "").replace(/,/g, "")}`
    : s.replace(/^[£$€\s]+/, "").replace(/,/g, "");
  if (!cleaned) return null;
  if (/^[+-]?\d+(\.\d+)?%$/.test(cleaned)) {
    const p = parseFloat(cleaned);
    return Number.isFinite(p) ? p / 100 : null;
  }
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function toNumberStrict(v) {
  if (isSheetError(v)) throw toErrorObject(v);
  if (v === null || v === undefined || v === "") return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new SheetError("#NUM!", "Numeric value is not finite");
    return v;
  }
  const rawS = String(v).trim();
  if (!rawS) throw new SheetError("#VALUE!", "Empty string in numeric conversion");
  const parsed = parseFormulaNumericText_(rawS);
  if (parsed !== null) return parsed;
  if (/^\d{1,2}[-\/\s][A-Za-z]{3}/.test(rawS) || /^[A-Za-z]{3}[-\/\s]\d{1,2}$/.test(rawS)) {
    return parseDateValueString(rawS);
  }
  throw new SheetError("#VALUE!", `Cannot convert '${rawS}' to number`);
}

export function utcDateToSerial(year, month1, day) {
  const ms = Date.UTC(year, month1 - 1, day);
  return Math.round(ms / MS_PER_DAY) + EPOCH_OFFSET_DAYS;
}

export function serialToYmdTuple(serial) {
  const d = serialToUTCDate(serial);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
}

export function strictEomonthSerial(startSerial, monthsOffset) {
  const s = toNumberStrict(startSerial);
  const mOff = Math.trunc(toNumberStrict(monthsOffset));
  const [y, m] = serialToYmdTuple(s);
  // Day 0 of (m + mOff + 1) is last day of target month
  const d = new Date(Date.UTC(y, m - 1 + mOff + 1, 0));
  return Math.round(d.getTime() / MS_PER_DAY) + EPOCH_OFFSET_DAYS;
}

export function strictEdateSerial(startSerial, monthsOffset) {
  const s = toNumberStrict(startSerial);
  const mOff = Math.trunc(toNumberStrict(monthsOffset));
  const [y, m, day] = serialToYmdTuple(s);
  const targetLastDay = new Date(Date.UTC(y, m - 1 + mOff + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, targetLastDay);
  return utcDateToSerial(y, m + mOff, clampedDay);
}

export function datedifSerial(sRaw, eRaw, unitRaw) {
  const s = Math.floor(toNumberStrict(sRaw));
  const e = Math.floor(toNumberStrict(eRaw));
  if (s > e) throw new SheetError("#NUM!", "DATEDIF start > end");
  const [y1, m1, d1] = serialToYmdTuple(s);
  const [y2, m2, d2] = serialToYmdTuple(e);
  const u = String(unitRaw ?? "").toLowerCase().trim();
  if (u === "d") return e - s;
  if (u === "m") {
    let m = (y2 - y1) * 12 + (m2 - m1);
    if (d2 < d1) m--;
    return m;
  }
  if (u === "y") {
    let y = y2 - y1;
    if (m2 < m1 || (m2 === m1 && d2 < d1)) y--;
    return y;
  }
  if (u === "md") {
    if (d2 >= d1) return d2 - d1;
    const prevMonthDays = new Date(Date.UTC(y2, m2 - 1, 0)).getUTCDate();
    const clampedD1 = Math.min(d1, prevMonthDays);
    const prevMonthStartWithD1 = new Date(Date.UTC(y2, m2 - 2, clampedD1));
    const endDate = new Date(Date.UTC(y2, m2 - 1, d2));
    return Math.round((endDate.getTime() - prevMonthStartWithD1.getTime()) / MS_PER_DAY);
  }
  if (u === "ym") {
    let m = m2 - m1;
    if (d2 < d1) m--;
    if (m < 0) m += 12;
    return m;
  }
  throw new SheetError("#NUM!", `Unknown DATEDIF unit ${u}`);
}

export function parseDateValueString(str) {
  if (typeof str === "number" && Number.isFinite(str)) return Math.floor(str);
  const s = String(str ?? "").trim();
  if (!s) throw new SheetError("#VALUE!", "Empty DATEVALUE");
  // Match D-MMM-YY or DD-MMM-YYYY or D MMM YY
  const m1 = s.match(/^(\d{1,2})[-\/\s]([A-Za-z]{3,9})[-\/\s](\d{2,4})$/);
  if (m1) {
    const day = parseInt(m1[1], 10);
    const monStr = m1[2].slice(0, 3).toLowerCase();
    const monIdx = MONTHS_SHORT.findIndex((x) => x.toLowerCase() === monStr);
    if (monIdx >= 0) {
      let yr = parseInt(m1[3], 10);
      if (yr < 100) yr += yr >= 70 ? 1900 : 2000;
      return utcDateToSerial(yr, monIdx + 1, day);
    }
  }
  // Match exact hyphenated MMM-YY (e.g. "Feb-27" -> 1st of Feb 2027)
  const mMonYr = s.match(/^([A-Za-z]{3})-(\d{2})$/);
  if (mMonYr) {
    const monStr = mMonYr[1].slice(0, 3).toLowerCase();
    const monIdx = MONTHS_SHORT.findIndex((x) => x.toLowerCase() === monStr);
    if (monIdx >= 0) {
      const yr2 = parseInt(mMonYr[2], 10);
      return utcDateToSerial(2000 + yr2, monIdx + 1, 1);
    }
  }
  const mMonDay = s.match(/^([A-Za-z]{3})[\/\s](\d{1,2})$/);
  if (mMonDay) {
    const monStr = mMonDay[1].slice(0, 3).toLowerCase();
    const monIdx = MONTHS_SHORT.findIndex((x) => x.toLowerCase() === monStr);
    if (monIdx >= 0) {
      const day = parseInt(mMonDay[2], 10);
      return utcDateToSerial(2026, monIdx + 1, day);
    }
  }
  // Match YYYY-MM-DD
  const m2 = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m2) {
    return utcDateToSerial(parseInt(m2[1], 10), parseInt(m2[2], 10), parseInt(m2[3], 10));
  }
  // Match DD/MM/YYYY
  const m3 = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m3) {
    let yr = parseInt(m3[3], 10);
    if (yr < 100) yr += yr >= 70 ? 1900 : 2000;
    return utcDateToSerial(yr, parseInt(m3[2], 10), parseInt(m3[1], 10));
  }
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) {
    const d = new Date(parsed);
    return utcDateToSerial(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  throw new SheetError("#VALUE!", `Cannot parse date: ${s}`);
}

export function roundHalfAwayFromZero(num, decimals = 0) {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  const factor = Math.pow(10, decimals);
  // Add tiny epsilon to avoid IEEE 754 float boundary issues like 1.005 * 100 = 100.49999999999999
  const scaled = Math.abs(n) * factor + 1e-12;
  const rounded = Math.floor(scaled + 0.5) / factor;
  return n < 0 ? -rounded : rounded;
}

/**
 * Resolves typed SQL column value ahead of legacy `raw_scalars` / `raw_cells` mirror.
 * Preserves numeric Excel date serials when `rawVal` represents the exact same calendar
 * day as `typedVal` so Sheet Bridge `UNFORMATTED_VALUE` parity stays lossless.
 */
export function pickTypedOverRawValue({
  typedVal = undefined,
  rawVal = undefined,
  hasRaw = false,
  isDateCol = false,
  suppressZeroWithoutRaw = false,
} = {}) {
  const hasTyped = typedVal !== undefined && typedVal !== null && typedVal !== "";
  const rawPresent = hasRaw || (rawVal !== undefined && rawVal !== null && rawVal !== "");
  if (hasTyped) {
    if (suppressZeroWithoutRaw && Number(typedVal) === 0 && !rawPresent) {
      return "";
    }
    if (isDateCol && typeof rawVal === "number" && Number.isFinite(rawVal)) {
      const typedSerial = toSerialOrNull(typedVal);
      if (typedSerial !== null && Math.floor(typedSerial) === Math.floor(rawVal)) {
        return rawVal;
      }
    }
    if (typeof rawVal === "string" && /^\s*-?\d+(?:\.\d+)?%\s*$/.test(rawVal)) {
      const rawPctFrac = parseFloat(rawVal) / 100;
      const typedNum = typeof typedVal === "number" ? typedVal : (typeof typedVal === "string" && /^\s*-?\d+(?:\.\d+)?\s*$/.test(typedVal) ? Number(typedVal) : NaN);
      if (Number.isFinite(rawPctFrac) && Number.isFinite(typedNum) && Math.abs(typedNum - rawPctFrac) < 1e-9) {
        return rawVal;
      }
    }
    return typedVal;
  }
  return rawPresent ? rawVal : "";
}
