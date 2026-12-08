/**
 * ============================================================================
 * PULSE PHASE 7E-2: NATIVE GRID WORKSPACE
 * ============================================================================
 * Lightweight, VM-free tabular workspace modeling Google Sheets semantics
 * (`USER_ENTERED` normalization, display formatting, formula preservation,
 * row moves, row insertions, row-group tracking, notes, and phased API
 * flushing) without importing `gasEnvironment.js` or `compiledMasterGas.js`.
 * ============================================================================
 */

import {
  MONTHS_SHORT,
  formatCellForDisplay,
  normalizeCellForStorage,
  formatGasDate,
  isDateCellCoord,
  isFormattedDateString,
  serialToDate,
  toSerialOrNull,
} from "../../../services/utils/sheetValueUtils.js";
import { colIdx0ToLetter } from "../../../services/masterEngineService.js";
import { sanitizeSheetCell_ } from "../../../services/nativeConnectorUtils.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: tests/reliability/helpers/nativeGridWorkspace.mjs must never run in browser code.");
}

export const GAS_FORMULA_TOKEN_SHIFT_RE_ =
  /"(?:""|[^"])*"|(?:'(?:''|[^'])*'!|[A-Za-z0-9_]+!)\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|'(?:''|[^'])*'!|[A-Za-z0-9_]+!|(?<![A-Za-z0-9_!])(\$?[A-Za-z]{1,3})(\$?)(\d+)(?![0-9(])/g;

export function shiftFormulaRowsAbove_(formula, minRow1Inclusive, delta) {
  if (!formula || typeof formula !== "string" || !formula.startsWith("=") || delta === 0) return formula;
  return formula.replace(GAS_FORMULA_TOKEN_SHIFT_RE_, (match, colPart, dollarRow, rowStr) => {
    if (!colPart || dollarRow === "$" || /^PL$/i.test(colPart)) return match;
    const rNum = parseInt(rowStr, 10);
    if (rNum < minRow1Inclusive) return match;
    return `${colPart}${Math.max(1, rNum + delta)}`;
  });
}

export function shiftFormulasGrid_(formulasGrid, minRow1Inclusive, delta) {
  if (!Array.isArray(formulasGrid) || delta === 0) return;
  for (let r = 0; r < formulasGrid.length; r++) {
    const row = formulasGrid[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      const f = row[c];
      if (typeof f === "string" && f.startsWith("=")) {
        row[c] = shiftFormulaRowsAbove_(f, minRow1Inclusive, delta);
      }
    }
  }
}

export function formatDateForUserEntered_(val) {
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return "";
    const y = val.getFullYear();
    const m = MONTHS_SHORT[val.getMonth()] || "Jan";
    const d = val.getDate();
    const hh = val.getHours();
    const mm = val.getMinutes();
    const ss = val.getSeconds();
    if (hh !== 0 || mm !== 0 || ss !== 0) {
      return `${d}-${m}-${y} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
    }
    return `${d}-${m}-${y}`;
  }
  return val === null || val === undefined ? "" : val;
}

function cloneGrid2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function getGridLastRow_(grid) {
  if (!Array.isArray(grid)) return 0;
  for (let r = grid.length - 1; r >= 0; r--) {
    const row = grid[r];
    if (Array.isArray(row) && row.some((c) => c !== "" && c !== null && c !== undefined)) {
      return r + 1;
    }
  }
  return 0;
}

function getGridLastCol_(grid) {
  if (!Array.isArray(grid)) return 0;
  let maxC = 0;
  for (let r = 0; r < grid.length; r++) {
    const row = grid[r];
    if (!Array.isArray(row)) continue;
    for (let c = row.length - 1; c >= maxC; c--) {
      if (row[c] !== "" && row[c] !== null && row[c] !== undefined) {
        maxC = c + 1;
        break;
      }
    }
  }
  return maxC;
}

export function parseA1RangeLocal_(a1Str, defaultTab = "Confirmed") {
  let s = String(a1Str || "").trim();
  let tabName = defaultTab;
  const bangIdx = s.indexOf("!");
  if (bangIdx !== -1) {
    tabName = s.slice(0, bangIdx).replace(/^'(.*)'$/, "$1").trim();
    s = s.slice(bangIdx + 1).trim();
  }
  const parts = s.split(":");
  const parseRef = (refStr) => {
    const m = String(refStr || "").trim().match(/^\$?([A-Za-z]+)\$?(\d+)?$/);
    if (!m) return { col1: 1, row1: null };
    const letters = m[1].toUpperCase();
    let col1 = 0;
    for (let i = 0; i < letters.length; i++) {
      col1 = col1 * 26 + (letters.charCodeAt(i) - 64);
    }
    return { col1, row1: m[2] ? parseInt(m[2], 10) : null };
  };
  const p1 = parseRef(parts[0]);
  const p2 = parts[1] ? parseRef(parts[1]) : p1;
  const startRow1 = p1.row1 || 1;
  const endRow1 = p2.row1 || startRow1;
  const startCol1 = p1.col1 || 1;
  const endCol1 = p2.col1 || startCol1;
  return {
    tabName,
    startRow1: Math.min(startRow1, endRow1),
    startCol1: Math.min(startCol1, endCol1),
    numRows: Math.abs(endRow1 - startRow1) + 1,
    numCols: Math.abs(endCol1 - startCol1) + 1,
  };
}

export async function withSheetsRetry_(fn, label = "Sheets API", maxRetries = 4) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = Number(err?.code || err?.status || err?.response?.status || 0);
      const msg = String(err?.message || "").toLowerCase();
      const isTransient =
        status === 429 ||
        status === 500 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        msg.includes("quota") ||
        msg.includes("rate limit") ||
        msg.includes("429") ||
        msg.includes("etimedout") ||
        msg.includes("econnreset") ||
        msg.includes("socket hang up");
      if (!isTransient || attempt === maxRetries) {
        throw err;
      }
      const waitMs = Math.min(20000, 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
      console.warn(`[nativeGridWorkspace] ${label} transient error (${status || err.message}), retrying in ${waitMs}ms...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

export class NativeGridTab {
  constructor({
    sheetRole = "client",
    name = "Confirmed",
    valuesGrid = [],
    formulasGrid = [],
    notesGrid = {},
    sheetId = 0,
    maxRows = 1000,
    maxCols = 100,
    rowGroups = [],
    isRemote = true,
  } = {}) {
    this.sheetRole = sheetRole;
    this.name = name;
    this.valuesGrid = cloneGrid2D_(valuesGrid);
    this.formulasGrid =
      Array.isArray(formulasGrid) && formulasGrid.length > 0
        ? cloneGrid2D_(formulasGrid)
        : cloneGrid2D_(valuesGrid);
    const notesInit = Object.create(null);
    for (const [nk, nv] of Object.entries(notesGrid || {})) {
      if (nk === "__proto__" || nk === "constructor" || nk === "prototype") continue;
      notesInit[nk] = nv;
    }
    this.notesGrid = notesInit;
    this.sheetId = Number(sheetId || 0);
    this.maxRows = Math.max(Number(maxRows) || 1000, this.valuesGrid.length, 500);
    this.maxCols = Math.max(Number(maxCols) || 50, getGridLastCol_(this.valuesGrid), 30);
    this.rowGroups = Array.isArray(rowGroups) ? JSON.parse(JSON.stringify(rowGroups)) : [];
    this.isRemote = isRemote;
    this.textCols = new Set();
    if (sheetRole === "master" && (name === "InvFromApp" || name === "InvAppList")) {
      this.textCols = new Set([0, 1, 2, 3, 18]);
    } else if (sheetRole === "master" && name === "JnlsFromApp") {
      this.textCols = new Set([5, 8]);
    } else if (sheetRole === "master" && (name === "DataFromCRM" || name === "CRMList")) {
      this.textCols = new Set([0]);
    } else if (sheetRole === "client" && (name === "Confirmed" || name === "Pipeline")) {
      this.textCols = new Set([
        0, 1, 2, 4, 7, 27, 30, 34, 35, 36,
        42, 45, 49, 52, 56, 59,
        75, 77, 80, 81, 82, 84, 87, 88, 89, 91, 94, 95,
      ]);
    } else if (sheetRole === "client" && name === "Outgoings") {
      this.textCols = new Set([0, 1, 2, 3]);
    } else if (sheetRole === "client" && name === "OutgNotes") {
      this.textCols = new Set(Array.from({ length: 48 }, (_, idx) => idx));
    }
    this.dirty = false;
    this.mutationPhases = [];
  }

  _recordMutation(mutation) {
    this.dirty = true;
    if (!this.isRemote || !mutation) return;
    const lastPhase = this.mutationPhases[this.mutationPhases.length - 1];
    if (mutation.type === "values") {
      if (lastPhase && lastPhase.type === "values") {
        lastPhase.data.push({ range: mutation.range, values: mutation.values });
      } else {
        this.mutationPhases.push({
          type: "values",
          data: [{ range: mutation.range, values: mutation.values }],
        });
      }
    } else if (mutation.type === "clear") {
      if (lastPhase && lastPhase.type === "clear") {
        lastPhase.ranges.push(mutation.range);
      } else {
        this.mutationPhases.push({
          type: "clear",
          ranges: [mutation.range],
        });
      }
    } else if (mutation.type === "structural") {
      if (lastPhase && lastPhase.type === "structural") {
        lastPhase.requests.push(mutation.request);
      } else {
        this.mutationPhases.push({
          type: "structural",
          requests: [mutation.request],
        });
      }
    }
  }

  getLastRow() {
    return getGridLastRow_(this.valuesGrid);
  }

  getLastColumn() {
    return getGridLastCol_(this.valuesGrid);
  }

  getMaxRows() {
    return Math.max(this.maxRows, this.valuesGrid.length, 1);
  }

  getMaxColumns() {
    return Math.max(this.maxCols, getGridLastCol_(this.valuesGrid), 1);
  }

  getValue(row1, col1) {
    return this.getValues(row1, col1, 1, 1)[0]?.[0] ?? "";
  }

  getValues(startRow1 = 1, startCol1 = 1, numRows = null, numCols = null) {
    const lr = numRows !== null ? Number(numRows) : Math.max(1, this.getLastRow() - startRow1 + 1);
    const lc = numCols !== null ? Number(numCols) : Math.max(1, this.getLastColumn() - startCol1 + 1);
    const out = [];
    for (let r = 0; r < lr; r++) {
      const r0 = startRow1 - 1 + r;
      const srcRow = this.valuesGrid[r0] || [];
      const rowArr = [];
      for (let c = 0; c < lc; c++) {
        const c0 = startCol1 - 1 + c;
        let val = srcRow[c0];
        if (val === null || val === undefined) {
          val = "";
        } else if (
          typeof val === "number" &&
          isDateCellCoord(this.sheetRole, this.name, r0, c0, val, this.valuesGrid, this.notesGrid)
        ) {
          val = serialToDate(val);
        } else if (typeof val === "string" && isFormattedDateString(val)) {
          const ser = toSerialOrNull(val);
          if (ser !== null && isDateCellCoord(this.sheetRole, this.name, r0, c0, ser, this.valuesGrid, this.notesGrid)) {
            val = serialToDate(ser);
          }
        }
        rowArr.push(val);
      }
      out.push(rowArr);
    }
    return out;
  }

  getDisplayValue(r0, c0) {
    const val = this.valuesGrid[r0]?.[c0];
    return formatCellForDisplay(this.sheetRole, this.name, r0, c0, val, this.valuesGrid, this.notesGrid);
  }

  getDisplayValues(startRow1 = 1, startCol1 = 1, numRows = null, numCols = null) {
    const lr = numRows !== null ? Number(numRows) : Math.max(1, this.getLastRow() - startRow1 + 1);
    const lc = numCols !== null ? Number(numCols) : Math.max(1, this.getLastColumn() - startCol1 + 1);
    const out = [];
    for (let r = 0; r < lr; r++) {
      const r0 = startRow1 - 1 + r;
      const srcRow = this.valuesGrid[r0] || [];
      const rowArr = [];
      for (let c = 0; c < lc; c++) {
        const c0 = startCol1 - 1 + c;
        rowArr.push(
          formatCellForDisplay(this.sheetRole, this.name, r0, c0, srcRow[c0], this.valuesGrid, this.notesGrid)
        );
      }
      out.push(rowArr);
    }
    return out;
  }

  getFormula(row1, col1) {
    const f = this.formulasGrid[row1 - 1]?.[col1 - 1];
    return typeof f === "string" && f.startsWith("=") ? f : "";
  }

  getFormulas(startRow1 = 1, startCol1 = 1, numRows = null, numCols = null) {
    const lr = numRows !== null ? Number(numRows) : Math.max(1, this.getLastRow() - startRow1 + 1);
    const lc = numCols !== null ? Number(numCols) : Math.max(1, this.getLastColumn() - startCol1 + 1);
    const out = [];
    for (let r = 0; r < lr; r++) {
      const r0 = startRow1 - 1 + r;
      const row = this.formulasGrid[r0] || [];
      const rowOut = [];
      for (let c = 0; c < lc; c++) {
        const f = row[startCol1 - 1 + c];
        rowOut.push(typeof f === "string" && f.startsWith("=") ? f : "");
      }
      out.push(rowOut);
    }
    return out;
  }

  getNote(row1, col1) {
    return String(this.notesGrid[`${row1 - 1}:${col1 - 1}`] || "");
  }

  getNotes(startRow1 = 1, startCol1 = 1, numRows = null, numCols = null) {
    const lr = numRows !== null ? Number(numRows) : Math.max(1, this.getLastRow() - startRow1 + 1);
    const lc = numCols !== null ? Number(numCols) : Math.max(1, this.getLastColumn() - startCol1 + 1);
    const out = [];
    for (let r = 0; r < lr; r++) {
      const r0 = startRow1 - 1 + r;
      const rowOut = [];
      for (let c = 0; c < lc; c++) {
        rowOut.push(String(this.notesGrid[`${r0}:${startCol1 - 1 + c}`] || ""));
      }
      out.push(rowOut);
    }
    return out;
  }

  setCell(row1, col1, rawVal, { isRef = false, isFormula = false, valueInputOption = "USER_ENTERED", recordRemote = true } = {}) {
    return this.setRangeValues(row1, col1, [[rawVal]], { isRef, isFormula, valueInputOption, recordRemote });
  }

  setRangeValues(startRow1, startCol1, values, { isRef = false, isFormula = false, valueInputOption = "USER_ENTERED", recordRemote = true } = {}) {
    if (!Array.isArray(values) || values.length === 0) return this;
    const remoteRows = [];
    for (let r = 0; r < values.length; r++) {
      const r0 = startRow1 - 1 + r;
      if (r0 < 0 || r0 >= 50000) {
        throw new Error(`NativeGridTab.setRangeValues row out of bounds (${r0 + 1} for ${this.name})`);
      }
      while (this.valuesGrid.length <= r0) this.valuesGrid.push([]);
      while (this.formulasGrid.length <= r0) this.formulasGrid.push([]);
      const rowVals = Array.isArray(values[r]) ? values[r] : [values[r]];
      const remoteRow = [];
      for (let c = 0; c < rowVals.length; c++) {
        const c0 = startCol1 - 1 + c;
        if (c0 < 0 || c0 >= 600) {
          throw new Error(`NativeGridTab.setRangeValues col out of bounds (${c0 + 1} for ${this.name})`);
        }
        while (this.valuesGrid[r0].length <= c0) this.valuesGrid[r0].push("");
        while (this.formulasGrid[r0].length <= c0) this.formulasGrid[r0].push("");
        const rawVal = rowVals[c];
        const isTextCol = this.textCols.has(c0) || isRef;
        // Local storage matches VirtualRange.setValues behavior
        const effectiveOpt = valueInputOption;
        const normVal = normalizeCellForStorage(
          this.sheetRole,
          this.name,
          r0,
          c0,
          isRef && typeof rawVal === "string" && rawVal.startsWith("'") ? rawVal.slice(1) : rawVal,
          effectiveOpt,
          this.valuesGrid,
          this.notesGrid,
          isTextCol
        );
        this.valuesGrid[r0][c0] = normVal;
        if (typeof rawVal === "string" && rawVal.trim().startsWith("=")) {
          this.formulasGrid[r0][c0] = rawVal.trim();
        } else {
          this.formulasGrid[r0][c0] = normVal;
        }
        let remoteVal = rawVal;
        if (isFormula && typeof rawVal === "string" && rawVal.trim().startsWith("=")) {
          remoteVal = rawVal.trim();
        } else if (isTextCol && rawVal !== "" && rawVal !== null && rawVal !== undefined) {
          const s = String(rawVal);
          remoteVal = s.startsWith("'") ? s : `'${s}`;
        } else if (typeof rawVal === "string" && !isTextCol) {
          remoteVal = sanitizeSheetCell_(rawVal);
        } else {
          remoteVal = formatDateForUserEntered_(rawVal);
        }
        remoteRow.push(remoteVal);
      }
      remoteRows.push(remoteRow);
    }

    this.maxRows = Math.max(this.maxRows, this.valuesGrid.length);
    if (recordRemote) {
      const rowCount = remoteRows.length;
      const colCount = Math.max(1, ...remoteRows.map((r) => r.length));
      const startColLet = colIdx0ToLetter(startCol1 - 1);
      const endRow1 = startRow1 + rowCount - 1;
      const endColLet = colIdx0ToLetter(startCol1 - 1 + colCount - 1);
      const rangeStr =
        rowCount > 1 || colCount > 1
          ? `'${this.name}'!${startColLet}${startRow1}:${endColLet}${endRow1}`
          : `'${this.name}'!${startColLet}${startRow1}`;
      this._recordMutation({ type: "values", range: rangeStr, values: remoteRows });
    }
    return this;
  }

  clearA1Range(a1Coord, { recordRemote = true } = {}) {
    const parsed = parseA1RangeLocal_(a1Coord, this.name);
    return this.clearRange(parsed.startRow1, parsed.startCol1, parsed.numRows, parsed.numCols, {
      a1Override: a1Coord.includes("!") ? a1Coord : `'${this.name}'!${a1Coord}`,
      recordRemote,
    });
  }

  clearRange(startRow1, startCol1, numRows = 1, numCols = 1, { a1Override = null, recordRemote = true } = {}) {
    for (let r = 0; r < numRows; r++) {
      const r0 = startRow1 - 1 + r;
      if (this.valuesGrid[r0]) {
        for (let c = 0; c < numCols; c++) {
          const c0 = startCol1 - 1 + c;
          if (c0 < this.valuesGrid[r0].length) this.valuesGrid[r0][c0] = "";
        }
      }
      if (this.formulasGrid[r0]) {
        for (let c = 0; c < numCols; c++) {
          const c0 = startCol1 - 1 + c;
          if (c0 < this.formulasGrid[r0].length) this.formulasGrid[r0][c0] = "";
        }
      }
    }
    if (recordRemote) {
      const startLet = colIdx0ToLetter(startCol1 - 1);
      const endLet = colIdx0ToLetter(startCol1 - 1 + numCols - 1);
      const endRow1 = startRow1 + numRows - 1;
      const rangeStr =
        a1Override ||
        (numRows > 1 || numCols > 1
          ? `'${this.name}'!${startLet}${startRow1}:${endLet}${endRow1}`
          : `'${this.name}'!${startLet}${startRow1}`);
      this._recordMutation({ type: "clear", range: rangeStr });
    }
    return this;
  }

  setNote(row1, col1, note) {
    return this.setNotes(row1, col1, [[note === null || note === undefined ? "" : String(note)]]);
  }

  setNotes(startRow1, startCol1, notesMatrix) {
    if (!Array.isArray(notesMatrix)) return this;
    let changed = false;
    for (let r = 0; r < notesMatrix.length; r++) {
      const r0 = startRow1 - 1 + r;
      if (r0 < 0 || r0 >= 50000) throw new Error(`NativeGridTab.setNotes row out of bounds (${r0 + 1})`);
      const rowNotes = Array.isArray(notesMatrix[r]) ? notesMatrix[r] : [notesMatrix[r]];
      for (let c = 0; c < rowNotes.length; c++) {
        const c0 = startCol1 - 1 + c;
        if (c0 < 0 || c0 >= 600) throw new Error(`NativeGridTab.setNotes col out of bounds (${c0 + 1})`);
        const nStr = rowNotes[c] === null || rowNotes[c] === undefined ? "" : String(rowNotes[c]);
        const prevStr = String(this.notesGrid[`${r0}:${c0}`] || "");
        if (nStr !== prevStr) changed = true;
        if (nStr) {
          this.notesGrid[`${r0}:${c0}`] = nStr;
        } else {
          delete this.notesGrid[`${r0}:${c0}`];
        }
      }
    }
    if (changed) {
      this.dirty = true;
    }
    if (this.isRemote && notesMatrix.length > 0) {
      const rows = notesMatrix.map((r) =>
        (Array.isArray(r) ? r : [r]).map((n) => ({
          note: n === null || n === undefined ? "" : String(n),
        }))
      );
      this._recordMutation({
        type: "structural",
        request: {
          updateCells: {
            range: {
              sheetId: this.sheetId,
              startRowIndex: startRow1 - 1,
              endRowIndex: startRow1 - 1 + rows.length,
              startColumnIndex: startCol1 - 1,
              endColumnIndex: startCol1 - 1 + Math.max(1, ...rows.map((r) => r.length)),
            },
            rows: rows.map((values) => ({ values })),
            fields: "note",
          },
        },
      });
    }
    return this;
  }

  prependTimestampedNote(row1, col1, noteText, nowDate = new Date()) {
    const cleanText = sanitizeSheetCell_(String(noteText || ""));
    if (!cleanText) return "";
    const ts = formatGasDate(nowDate, "Europe/London", "dd-MMM HH:mm");
    const existing = this.getNote(row1, col1);
    const updated = existing ? `${ts}: ${cleanText}\n\n${existing}` : `${ts}: ${cleanText}`;
    this.setNote(row1, col1, updated);
    return updated;
  }

  _remapNotesRows(mapRowFn) {
    if (!this.notesGrid || typeof this.notesGrid !== "object") return;
    const next = Object.create(null);
    for (const [k, v] of Object.entries(this.notesGrid)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (k.startsWith("__")) {
        next[k] = v;
        continue;
      }
      const colonIdx = k.indexOf(":");
      if (colonIdx < 0) continue;
      const oldR0 = Number(k.slice(0, colonIdx));
      const cPart = k.slice(colonIdx + 1);
      if (!Number.isInteger(oldR0)) continue;
      const newR0 = mapRowFn(oldR0);
      if (newR0 >= 0) {
        next[`${newR0}:${cPart}`] = v;
      }
    }
    this.notesGrid = next;
  }

  insertRowsAfter(afterPosition1, howMany = 1) {
    const idx0 = Math.max(0, Number(afterPosition1) || 0);
    const count = Math.max(1, Number(howMany) || 1);
    while (this.valuesGrid.length < idx0) this.valuesGrid.push([]);
    while (this.formulasGrid.length < idx0) this.formulasGrid.push([]);
    const blankRows = Array.from({ length: count }, () => []);
    this.valuesGrid.splice(idx0, 0, ...blankRows.map((r) => [...r]));
    this.formulasGrid.splice(idx0, 0, ...blankRows.map((r) => [...r]));
    shiftFormulasGrid_(this.formulasGrid, idx0 + 1, count);
    this._remapNotesRows((oldR0) => (oldR0 >= idx0 ? oldR0 + count : oldR0));
    this.maxRows += count;
    this._recordMutation({
      type: "structural",
      request: {
        insertDimension: {
          range: {
            sheetId: this.sheetId,
            dimension: "ROWS",
            startIndex: idx0,
            endIndex: idx0 + count,
          },
          inheritFromBefore: idx0 > 0,
        },
      },
    });
    return this;
  }

  moveRows(srcStartRow1, numRows, destinationIndex1) {
    const srcStart0 = srcStartRow1 - 1;
    const dest0 = Math.max(0, (Number(destinationIndex1) || 1) - 1);
    while (this.valuesGrid.length < srcStart0 + numRows) this.valuesGrid.push([]);
    while (this.formulasGrid.length < srcStart0 + numRows) this.formulasGrid.push([]);

    const wrappedForms = this.formulasGrid.map((r, r0) => ({
      oldR1: r0 + 1,
      cells: Array.isArray(r) ? [...r] : [],
    }));
    const movedVals = this.valuesGrid.splice(srcStart0, numRows);
    const movedForms = wrappedForms.splice(srcStart0, numRows);
    const insertAt0 = srcStart0 < dest0 ? Math.max(0, dest0 - numRows) : dest0;
    this.valuesGrid.splice(insertAt0, 0, ...movedVals);
    wrappedForms.splice(insertAt0, 0, ...movedForms);
    const remapRow0_ = (oldR0) => {
      if (oldR0 >= srcStart0 && oldR0 < srcStart0 + numRows) return insertAt0 + (oldR0 - srcStart0);
      if (srcStart0 < insertAt0 && oldR0 >= srcStart0 + numRows && oldR0 < insertAt0 + numRows) return oldR0 - numRows;
      if (insertAt0 < srcStart0 && oldR0 >= insertAt0 && oldR0 < srcStart0) return oldR0 + numRows;
      return oldR0;
    };
    this.formulasGrid = wrappedForms.map((fObj) =>
      fObj.cells.map((cell) => {
        if (typeof cell !== "string" || !cell.startsWith("=")) return cell;
        return cell.replace(GAS_FORMULA_TOKEN_SHIFT_RE_, (match, colPart, dollarRow, rowStr) => {
          if (!colPart || dollarRow === "$" || /^PL$/i.test(colPart)) return match;
          const oldR1 = parseInt(rowStr, 10);
          if (!Number.isFinite(oldR1) || oldR1 < 1) return match;
          const newR1 = remapRow0_(oldR1 - 1) + 1;
          return `${colPart}${newR1}`;
        });
      })
    );
    this._remapNotesRows(remapRow0_);
    this._recordMutation({
      type: "structural",
      request: {
        moveDimension: {
          source: {
            sheetId: this.sheetId,
            dimension: "ROWS",
            startIndex: srcStart0,
            endIndex: srcStart0 + numRows,
          },
          destinationIndex: dest0,
        },
      },
    });
    return this;
  }

  getRowGroupDepth(rowPosition1) {
    const row0 = (Number(rowPosition1) || 1) - 1;
    let maxDepth = 0;
    for (const g of this.rowGroups || []) {
      if (g.range && g.range.dimension === "ROWS") {
        if (row0 >= g.range.startIndex && row0 < g.range.endIndex) {
          maxDepth = Math.max(maxDepth, Number(g.depth) || 1);
        }
      }
    }
    return maxDepth;
  }

  shiftRowGroupDepth(startRow1, numRows, delta) {
    const d = Number(delta) || 1;
    const startIndex = startRow1 - 1;
    const endIndex = startIndex + (Number(numRows) || 1);
    const range = {
      sheetId: this.sheetId,
      dimension: "ROWS",
      startIndex,
      endIndex,
    };

    if (d > 0) {
      if (this.isRemote) {
        for (let i = 0; i < d; i++) {
          this._recordMutation({ type: "structural", request: { addDimensionGroup: { range } } });
        }
      }
      if (!this.rowGroups) this.rowGroups = [];
      this.rowGroups.push({
        range,
        depth: (this.getRowGroupDepth(startRow1) || 0) + d,
      });
      this.dirty = true;
    } else if (d < 0) {
      const hasCoveringGroup = (this.rowGroups || []).some(
        (g) =>
          g.range &&
          g.range.dimension === "ROWS" &&
          g.range.startIndex <= startIndex &&
          g.range.endIndex >= endIndex
      );
      if (hasCoveringGroup) {
        if (this.isRemote) {
          for (let i = 0; i < Math.abs(d); i++) {
            this._recordMutation({ type: "structural", request: { deleteDimensionGroup: { range } } });
          }
        }
        this.rowGroups = (this.rowGroups || []).filter(
          (g) =>
            !(
              g.range &&
              g.range.dimension === "ROWS" &&
              g.range.startIndex === startIndex &&
              g.range.endIndex === endIndex
            )
        );
        this.dirty = true;
      }
    }
    return this;
  }

  unhideRow(startRow1, numRows = 1) {
    const start1 = Number(startRow1) || 0;
    const count = Math.max(1, Number(numRows) || 1);
    if (start1 >= 1) {
      this.dirty = true;
      if (this.isRemote) {
        this._recordMutation({
          type: "structural",
          request: {
            updateDimensionProperties: {
              range: {
                sheetId: this.sheetId,
                dimension: "ROWS",
                startIndex: start1 - 1,
                endIndex: start1 - 1 + count,
              },
              properties: {
                hiddenByUser: false,
              },
              fields: "hiddenByUser",
            },
          },
        });
      }
    }
    return this;
  }

  collapseRowGroup(_rowPosition1, _depth = 1) {
    // Matches VirtualSheet.getRowGroup().collapse() in gasEnvironment.js verbatim.
    return this;
  }

  setBackground(startRow1, startCol1, numRows = 1, numCols = 1, hexColor = null) {
    const rCount = Math.max(0, Number(numRows) || 0);
    const cCount = Math.max(0, Number(numCols) || 0);
    if (rCount === 0 || cCount === 0) return this;

    if (!this.notesGrid || typeof this.notesGrid !== "object") {
      this.notesGrid = Object.create(null);
    }
    if (!this.notesGrid.__bg_colors || typeof this.notesGrid.__bg_colors !== "object") {
      this.notesGrid.__bg_colors = Object.create(null);
    }
    const bgMap = this.notesGrid.__bg_colors;
    const rawClean = hexColor ? String(hexColor).trim().toLowerCase() : "";
    const isClear = !rawClean || rawClean === "#ffffff" || rawClean === "#fff" || rawClean === "white";

    let changed = false;
    for (let r = 0; r < rCount; r++) {
      const r0 = startRow1 - 1 + r;
      if (r0 < 0 || r0 >= 50000) continue;
      for (let c = 0; c < cCount; c++) {
        const c0 = startCol1 - 1 + c;
        if (c0 < 0 || c0 >= 600) continue;
        const key = `${r0}:${c0}`;
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        const prev = bgMap[key];
        if (isClear) {
          if (prev !== undefined) {
            delete bgMap[key];
            changed = true;
          }
        } else if (prev !== rawClean) {
          bgMap[key] = rawClean;
          changed = true;
        }
      }
    }
    if (changed) {
      this.dirty = true;
    }

    if (this.isRemote) {
      const rgb = hexToGoogleRgb_(hexColor);
      const cellObj = rgb ? { userEnteredFormat: { backgroundColor: rgb } } : { userEnteredFormat: {} };
      this._recordMutation({
        type: "structural",
        request: {
          repeatCell: {
            range: {
              sheetId: Number(this.sheetId || 0),
              startRowIndex: startRow1 - 1,
              endRowIndex: startRow1 - 1 + rCount,
              startColumnIndex: startCol1 - 1,
              endColumnIndex: startCol1 - 1 + cCount,
            },
            cell: cellObj,
            fields: "userEnteredFormat.backgroundColor",
          },
        },
      });
    }
    return this;
  }
}

export function hexToGoogleRgb_(hex) {
  if (!hex || typeof hex !== "string") return null;
  let clean = hex.replace("#", "").trim();
  if (clean.length === 3) {
    clean = clean.split("").map((c) => c + c).join("");
  }
  if (clean.length !== 6) return null;
  const num = parseInt(clean, 16);
  if (Number.isNaN(num)) return null;
  return {
    red: ((num >> 16) & 255) / 255,
    green: ((num >> 8) & 255) / 255,
    blue: (num & 255) / 255,
  };
}
