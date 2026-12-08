/**
 * ============================================================================
 * PULSE PHASE 2 (HORIZON EXTENSION): PORTAL N-YEAR HORIZON ADAPTER
 * ============================================================================
 * Bridges `computeClientRollingHorizonModel` (`Current FY + 4 future FYs` plus
 * all historical FYs from `fy_start_date`) into Portal-ready wide grid views
 * and `keyData` multi-year overlays without altering any existing `FY1..FY3`
 * calculation or `Cat8` Scenario Planner algebraic parity.
 *
 * Strictly server-only (`AGENTS.md` Rules 14, 15, 17).
 * ============================================================================
 */

import { computeClientRollingHorizonModel } from "./calcEngine/pureRelationalCalcEngine.js";
import { toNumOrZero } from "./calcEngine/outgoingsCalc.js";
import { ymdToSerial } from "./utils/sheetPrimitives.js";
import { formatCurrencyString, parseMoney } from "./deepDiveHelper.js";

if (typeof window !== "undefined") {
  throw new Error("services/portalHorizonAdapter.js is server-only and must not run in browser code.");
}

const HORIZON_CACHE_TTL_MS = 5000;
const _rollingCache = new Map();
const _inFlightRolling = new Map();

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const CASH_FALLBACK_LABELS = Object.freeze({
  4: "Opening bank balance",
  6: "Confirmed cash incoming",
  7: "Cash incoming adjustment",
  8: "Salaries outgoing",
  9: "Salaries adjustment",
  10: "Dividends as salary",
  11: "Dividends as salary adjustment",
  12: "Contractors outgoing",
  13: "Contractors adjustment",
  14: "Direct costs outgoing",
  15: "Direct costs adjustment",
  16: "Other expenses outgoing",
  17: "Other expenses adjustment",
  19: "Corporation tax",
  20: "Corporation tax adjustment",
  21: "VAT",
  22: "VAT adjustment",
  23: "VAT",
  24: "Non-operating income",
  25: "Non-operating income adjustment",
  26: "Non-operating expenses",
  27: "Non-operating expenses adjustment",
  29: "Other cash movements",
  30: "Other adjustments",
  32: "Net cash movement",
  34: "Closing bank balance",
  36: "Actual closing balance",
  37: "Difference",
  45: "Opening bank balance",
  47: "Confirmed cash incoming",
  48: "Pipeline cash incoming",
  49: "Cash incoming adjustment",
  50: "Salaries outgoing",
  51: "Salaries adjustment",
  52: "Dividends as salary",
  53: "Dividends as salary adjustment",
  54: "Contractors outgoing",
  55: "Contractors adjustment",
  56: "Direct costs outgoing",
  57: "Direct costs adjustment",
  58: "Other expenses outgoing",
  59: "Other expenses adjustment",
  61: "Corporation tax",
  62: "Corporation tax adjustment",
  63: "VAT",
  64: "VAT adjustment",
  65: "VAT",
  66: "Non-operating income",
  67: "Non-operating income adjustment",
  68: "Non-operating expenses",
  69: "Non-operating expenses adjustment",
  71: "Other cash movements",
  72: "Other adjustments",
  74: "Net cash movement",
  76: "Closing bank balance",
});

function parseYmParts_(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month1 = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12) return null;
  return { year, month1 };
}

function formatYmShortLabel_(ym) {
  const parts = parseYmParts_(ym);
  if (!parts) return String(ym || "");
  return `${MONTHS_SHORT[parts.month1 - 1]} ${String(parts.year).slice(-2)}`;
}

function deriveFyLabelFromMonths_(monthLabels = [], fallbackNum = 1) {
  if (Array.isArray(monthLabels) && monthLabels.length > 0) {
    const last = String(monthLabels[monthLabels.length - 1] || monthLabels[0] || "");
    const m = last.match(/(\d{2,4})$/);
    if (m) return `FY${m[1].slice(-2)}`;
  }
  return `FY${fallbackNum}`;
}

function ensureGridRow_(grid, r0, minCols = 6) {
  while (grid.length <= r0) grid.push([]);
  if (!Array.isArray(grid[r0])) grid[r0] = [];
  while (grid[r0].length < minCols) grid[r0].push("");
  return grid[r0];
}

function sumNums_(arr) {
  let sum = 0;
  let any = false;
  for (const v of arr || []) {
    if (v === "" || v === null || v === undefined) continue;
    const n = Number(v);
    if (Number.isFinite(n)) {
      sum += n;
      any = true;
    }
  }
  return any ? sum : 0;
}

/**
 * Computes (or returns cached/coalesced) rolling N-FY horizon model for `sbCtx`.
 * Returns `null` gracefully if `tenantKeyInfo.fy_start_date` is missing or partial fixtures fail.
 */
export async function getPortalRollingHorizon(
  sbCtx,
  { bypassCache = false, forwardYearsAfterCurrent = 4 } = {}
) {
  const clientId = String(sbCtx?.clientId || "").trim();
  if (!clientId) return null;

  const cacheKey = `${clientId}:${forwardYearsAfterCurrent}`;
  if (!bypassCache) {
    const cached = _rollingCache.get(cacheKey);
    if (cached && cached.expiry > Date.now()) {
      return cached.value;
    }
  } else {
    _rollingCache.delete(cacheKey);
  }

  if (_inFlightRolling.has(cacheKey)) {
    return _inFlightRolling.get(cacheKey);
  }

  const p = (async () => {
    try {
      const rolling = await computeClientRollingHorizonModel(clientId, {
        forwardYearsAfterCurrent,
        includeInputs: true,
      });
      if (!rolling?.ok || !(Number(rolling.fyCount) >= 3) || !rolling?.result) {
        return null;
      }
      _rollingCache.set(cacheKey, {
        value: rolling,
        expiry: Date.now() + HORIZON_CACHE_TTL_MS,
      });
      return rolling;
    } catch (err) {
      console.warn(`[portalHorizonAdapter] Unable to compute rolling horizon for ${clientId}:`, err?.message);
      return null;
    }
  })();

  _inFlightRolling.set(cacheKey, p);
  try {
    return await p;
  } finally {
    _inFlightRolling.delete(cacheKey);
  }
}

/**
 * Synthesizes an N-FY `values_grid` tab (`Dashboard`, `Performance`, `GPbyPL`)
 * using `computeClientRollingHorizonModel` output while preserving Col A..F metadata.
 */
export function buildHorizonStatementTab(rolling, statementType, fallbackTab = null) {
  const fyCount = Math.max(3, Number(rolling?.fyCount) || 3);
  const totalCols = 6 + fyCount * 15;
  const result = rolling?.result || {};
  const stmtRes =
    statementType === "performance"
      ? result.performanceResult
      : statementType === "gp_by_pl"
        ? result.gpByPlResult
        : result.dashboardResult;
  const calMonths = rolling?.fyCalendar?.months || [];
  const defaultTitle =
    statementType === "performance" ? "Performance" : statementType === "gp_by_pl" ? "GPbyPL" : "Dashboard";

  const fbValues = Array.isArray(fallbackTab?.values_grid)
    ? fallbackTab.values_grid
    : Array.isArray(fallbackTab?.valuesGrid)
      ? fallbackTab.valuesGrid
      : Array.isArray(fallbackTab?.values)
        ? fallbackTab.values
        : [];
  const fbNotes =
    fallbackTab?.notes_grid || fallbackTab?.notesGrid || fallbackTab?.notes || {};
  const stmts = (rolling?.inputs?.existingStatements || []).filter(
    (s) => s && s.statement_type === statementType
  );
  let maxRowCount = Math.max(
    fbValues.length,
    statementType === "performance" ? 84 : statementType === "dashboard" ? 96 : 206
  );
  for (const s of stmts) {
    if (Number(s.row_index) > maxRowCount) maxRowCount = Number(s.row_index);
  }

  const values = [];
  for (let r0 = 0; r0 < maxRowCount; r0++) {
    const row = new Array(totalCols).fill("");
    const fbRow = Array.isArray(fbValues[r0]) ? fbValues[r0] : [];
    for (let c = 0; c < Math.min(6, fbRow.length); c++) {
      if (fbRow[c] !== undefined && fbRow[c] !== null) row[c] = fbRow[c];
    }
    values.push(row);
  }

  for (const s of stmts) {
    const r0 = Number(s.row_index) - 1;
    if (r0 < 0 || r0 >= values.length) continue;
    const rawArr = Array.isArray(s.raw_row) ? s.raw_row : [];
    for (let c = 0; c < Math.min(6, rawArr.length); c++) {
      if (values[r0][c] === "" && rawArr[c] !== undefined && rawArr[c] !== null && rawArr[c] !== "") {
        values[r0][c] = rawArr[c];
      }
    }
    if (values[r0][0] === "" && s.line_label) values[r0][0] = s.line_label;
  }

  if (values[0][0] === "") values[0][0] = defaultTitle;

  const actualCount = Number(result?.calcsRollups?.filter((r) => r?.isActual)?.length ?? 0);
  const statusArr = stmtRes?.rows?.R2 || [];

  for (let fy = 0; fy < fyCount; fy++) {
    const startCol = 6 + fy * 15;
    for (let m = 0; m < 12; m++) {
      const gIdx = fy * 12 + m;
      const parts = parseYmParts_(calMonths[gIdx]?.ym);
      if (parts) {
        values[0][startCol + m] = ymdToSerial(parts.year, parts.month1, 1);
      } else {
        values[0][startCol + m] = calMonths[gIdx]?.label || `M${gIdx + 1}`;
      }
      const st = statusArr[gIdx];
      values[1][startCol + m] =
        st !== undefined && st !== "" ? st : gIdx < actualCount ? "Actual" : "Forecast";
    }
    const fyEndYm = calMonths[fy * 12 + 11]?.ym || "";
    const fyEndParts = parseYmParts_(fyEndYm);
    const derivedTotalHdr = fyEndParts
      ? `FY${String(fyEndParts.year).slice(-2)} total`
      : `FY${fy + 1} total`;
    const preservedHdr =
      rolling?.bridgeOffsetYears === 0 && fy < 3 && fbValues[0]?.[startCol + 13]
        ? String(fbValues[0][startCol + 13]).trim()
        : "";
    values[0][startCol + 13] = preservedHdr || derivedTotalHdr;
  }

  const rowsMap = stmtRes?.rows || {};
  for (const [rKey, arrN] of Object.entries(rowsMap)) {
    const rNum = Number(rKey.slice(1));
    if (!Number.isInteger(rNum) || rNum <= 2) continue;
    const r0 = rNum - 1;
    ensureGridRow_(values, r0, totalCols);
    for (let fy = 0; fy < fyCount; fy++) {
      const startCol = 6 + fy * 15;
      for (let m = 0; m < 12; m++) {
        const v = arrN?.[fy * 12 + m];
        if (v !== undefined && v !== null) values[r0][startCol + m] = v;
      }
      const tot = stmtRes?.fyTotals?.[fy]?.[rKey];
      if (tot !== undefined && tot !== null) {
        values[r0][startCol + 13] = tot;
      }
    }
  }

  // Populate FY-total-only rows (e.g. Perf R66/R67, Dash scenario summary rows)
  if (Array.isArray(stmtRes?.fyTotals)) {
    for (let fy = 0; fy < fyCount; fy++) {
      const startCol = 6 + fy * 15;
      const fyMap = stmtRes.fyTotals[fy];
      if (!fyMap || typeof fyMap !== "object") continue;
      for (const [rKey, tot] of Object.entries(fyMap)) {
        const rNum = Number(rKey.slice(1));
        if (!Number.isInteger(rNum) || rNum <= 2 || tot === undefined || tot === null) continue;
        const r0 = rNum - 1;
        ensureGridRow_(values, r0, totalCols);
        if (values[r0][startCol + 13] === "") {
          values[r0][startCol + 13] = tot;
        }
      }
    }
  }

  return {
    tabName: defaultTitle,
    values,
    notes: fbNotes,
    values_grid: values,
    valuesGrid: values,
    notes_grid: fbNotes,
    notesGrid: fbNotes,
  };
}

/**
 * Synthesizes an N-FY `Budget` tab grid (`values_grid` + `notes_grid`) from
 * `rolling.result.budgetResult` while preserving Col A..F metadata from `fallbackTab`.
 */
export function buildHorizonBudgetTab(rolling, fallbackTab = null) {
  const fyCount = Math.max(3, Number(rolling?.fyCount) || 3);
  const totalCols = 6 + fyCount * 15;
  const budRes = rolling?.result?.budgetResult || {};
  const calMonths = rolling?.fyCalendar?.months || [];
  const fbValues = Array.isArray(fallbackTab?.values_grid)
    ? fallbackTab.values_grid
    : Array.isArray(fallbackTab?.valuesGrid)
      ? fallbackTab.valuesGrid
      : Array.isArray(fallbackTab?.values)
        ? fallbackTab.values
        : [];
  const fbNotes =
    fallbackTab?.notes_grid || fallbackTab?.notesGrid || fallbackTab?.notes || {};
  const maxRows = Math.max(fbValues.length, 49);

  const values = [];
  for (let r0 = 0; r0 < maxRows; r0++) {
    const row = new Array(totalCols).fill("");
    const fbRow = Array.isArray(fbValues[r0]) ? fbValues[r0] : [];
    for (let c = 0; c < Math.min(6, fbRow.length); c++) {
      if (fbRow[c] !== undefined && fbRow[c] !== null) row[c] = fbRow[c];
    }
    values.push(row);
  }
  if (values[0][0] === "") values[0][0] = "Budget";

  for (let fy = 0; fy < fyCount; fy++) {
    const startCol = 6 + fy * 15;
    for (let m = 0; m < 12; m++) {
      const gIdx = fy * 12 + m;
      const parts = parseYmParts_(calMonths[gIdx]?.ym);
      values[0][startCol + m] = parts ? ymdToSerial(parts.year, parts.month1, 1) : (calMonths[gIdx]?.label || `M${gIdx + 1}`);
      values[1][startCol + m] = "Budget";
    }
    const fyEndYm = calMonths[fy * 12 + 11]?.ym || "";
    const fyEndParts = parseYmParts_(fyEndYm);
    const derivedTotalHdr = fyEndParts
      ? `FY${String(fyEndParts.year).slice(-2)} total`
      : `FY${fy + 1} total`;
    const preservedHdr =
      rolling?.bridgeOffsetYears === 0 && fy < 3 && fbValues[0]?.[startCol + 13]
        ? String(fbValues[0][startCol + 13]).trim()
        : "";
    values[0][startCol + 13] = preservedHdr || derivedTotalHdr;
  }

  const rowsMap = budRes?.rows || {};
  const RATIO_RNUMS = new Set([37, 45, 49]);
  for (const [rKey, arrN] of Object.entries(rowsMap)) {
    const rNum = Number(rKey.slice(1));
    if (!Number.isInteger(rNum) || rNum <= 2) continue;
    const r0 = rNum - 1;
    ensureGridRow_(values, r0, totalCols);
    for (let fy = 0; fy < fyCount; fy++) {
      const startCol = 6 + fy * 15;
      const slice12 = [];
      for (let m = 0; m < 12; m++) {
        const v = arrN?.[fy * 12 + m];
        if (v !== undefined && v !== null && v !== "") {
          values[r0][startCol + m] = v;
          slice12.push(v);
        }
      }
      const tot = budRes?.fyTotals?.[fy]?.[rKey];
      if (tot !== undefined && tot !== null && tot !== "") {
        values[r0][startCol + 13] = tot;
      } else if (!RATIO_RNUMS.has(rNum)) {
        values[r0][startCol + 13] = sumNums_(slice12);
      }
    }
  }

  return {
    tabName: "Budget",
    values,
    notes: fbNotes,
    values_grid: values,
    valuesGrid: values,
    notes_grid: fbNotes,
    notesGrid: fbNotes,
  };
}

/**
 * Synthesizes an N-FY `Cash` tab (`values_grid` + `notes_grid`) across `fyCount * 12` months
 * and places Cash cell notes from `pulse_cash_adjustments` by `period_ym` (with bridge offset fallback).
 */
export function buildHorizonCashTab(rolling, fallbackTab = null) {
  const fyCount = Math.max(3, Number(rolling?.fyCount) || 3);
  const totalMonths = fyCount * 12;
  const totalCols = 1 + totalMonths;
  const cashRes = rolling?.result?.cashResult || {};
  const calMonths = rolling?.fyCalendar?.months || [];
  const fbValues = Array.isArray(fallbackTab?.values_grid)
    ? fallbackTab.values_grid
    : Array.isArray(fallbackTab?.valuesGrid)
      ? fallbackTab.valuesGrid
      : Array.isArray(fallbackTab?.values)
        ? fallbackTab.values
        : [];
  const existingRows = rolling?.inputs?.existingCashRows || [];
  const byExistingRow = new Map(existingRows.map((r) => [Number(r.row_index), r]));

  let maxRow = Math.max(fbValues.length, 79);
  for (const rKey of Object.keys(cashRes?.rows || {})) {
    const rNum = Number(rKey.slice(1));
    if (Number.isInteger(rNum) && rNum > maxRow) maxRow = rNum;
  }

  const values = [];
  for (let r0 = 0; r0 < maxRow; r0++) {
    const rNum = r0 + 1;
    const row = new Array(totalCols).fill("");
    const fbLabel = fbValues[r0]?.[0];
    const exRow = byExistingRow.get(rNum);
    row[0] =
      fbLabel !== undefined && fbLabel !== null && fbLabel !== ""
        ? fbLabel
        : exRow?.line_label || CASH_FALLBACK_LABELS[rNum] || "";
    values.push(row);
  }
  if (!values[0][0]) values[0][0] = "Cashflow";

  for (let m = 0; m < totalMonths; m++) {
    const parts = parseYmParts_(calMonths[m]?.ym);
    values[0][1 + m] = parts ? ymdToSerial(parts.year, parts.month1, 1) : (calMonths[m]?.label || `M${m + 1}`);
  }

  for (const [rKey, arrN] of Object.entries(cashRes?.rows || {})) {
    const rNum = Number(rKey.slice(1));
    if (!Number.isInteger(rNum) || rNum <= 1) continue;
    const r0 = rNum - 1;
    ensureGridRow_(values, r0, totalCols);
    for (let m = 0; m < totalMonths; m++) {
      const v = arrN?.[m];
      if (v !== undefined && v !== null) values[r0][1 + m] = v;
    }
  }

  // Remap notes by period_ym -> global month column (keeping legacy fallback notes preserved)
  const monthIdxByYm = new Map();
  for (let m = 0; m < calMonths.length; m++) {
    if (calMonths[m]?.ym) monthIdxByYm.set(calMonths[m].ym, m);
  }
  const offsetMonths = (Number(rolling?.bridgeOffsetYears) || 0) * 12;
  const notes = {};
  const fbNotesRaw = fallbackTab?.notes_grid || fallbackTab?.notesGrid || fallbackTab?.notes;
  const fbNotes = fbNotesRaw && typeof fbNotesRaw === "object" ? fbNotesRaw : {};
  for (const [k, v] of Object.entries(fbNotes)) {
    if (k.startsWith("__") && !PROTOTYPE_KEYS.has(k)) notes[k] = v;
  }
  for (const adj of rolling?.inputs?.existingCashAdjRows || rolling?.inputs?.cashAdjustments || []) {
    if (!adj) continue;
    const rNum = Number(adj.sheet_row_num ?? adj.row_index);
    if (!Number.isInteger(rNum) || rNum < 1) continue;
    let mIdx = -1;
    const ym = String(adj.period_ym || "").trim();
    if (ym && monthIdxByYm.has(ym)) {
      mIdx = monthIdxByYm.get(ym);
    } else {
      const colIdx = Number(adj.sheet_col_idx ?? adj.col_index);
      if (Number.isInteger(colIdx) && colIdx >= 1 && colIdx <= 36) {
        mIdx = offsetMonths + (colIdx - 1);
      }
    }
    if (mIdx < 0 || mIdx >= totalMonths) continue;
    const noteText = String(adj.note ?? adj.note_text ?? "").trim();
    if (noteText) {
      notes[`${rNum - 1}:${1 + mIdx}`] = noteText;
    }
  }

  return {
    tabName: "Cash",
    values,
    notes,
    values_grid: values,
    valuesGrid: values,
    notes_grid: notes,
    notesGrid: notes,
  };
}

/**
 * Resolves a monthly vector across all N*12 months from a relational `pulse_outgoing_items` or
 * `pulse_budget_items` row (`monthly_ym_values` / `monthly_ym_amounts`, with fallback to `FY1..FY3` col indices).
 */
function resolveItemMonthsN_(item, calMonths, totalMonths, offsetMonths) {
  const out = new Array(totalMonths).fill(0);
  const ymMap = item?.monthly_ym_amounts ?? item?.monthly_ym_values ?? {};
  const colMap = item?.monthly_amounts ?? item?.monthly_values ?? {};
  const fyCount = Math.ceil(totalMonths / 12);

  for (let m = 0; m < totalMonths; m++) {
    const ym = calMonths[m]?.ym || "";
    if (ym && ymMap && !PROTOTYPE_KEYS.has(ym) && Object.prototype.hasOwnProperty.call(ymMap, ym)) {
      out[m] = toNumOrZero(ymMap[ym]);
      continue;
    }
    const relBridgeM = m - offsetMonths;
    if (relBridgeM >= 0 && relBridgeM < 36) {
      const fy = Math.floor(relBridgeM / 12);
      const colIdx = 6 + fy * 15 + (relBridgeM % 12);
      const colStr = String(colIdx);
      if (colMap && Object.prototype.hasOwnProperty.call(colMap, colStr)) {
        out[m] = toNumOrZero(colMap[colStr]);
      }
    }
  }

  // Ensure FY summary keys don't exceed fyCount
  void fyCount;
  return out;
}

/**
 * Extends `keyData` (`outgoings`, `outgoingsMeta`, `nbtofind`, `salaries`, plus `horizon` and
 * `taxMeta`) across all `fyCount` financial years of the continuous horizon.
 *
 * Preserves existing `FY1..FY3` arrays verbatim when `bridgeOffsetYears === 0` (guaranteeing zero
 * drift on all `Cat8` invariants) and appends `FY4..FY{fyCount}` from `rolling`.
 */
export function buildHorizonKeyDataOverlay(
  rolling,
  baseKeyData,
  { currencySymbol = "£", thousandsSeparator = ",", isSenior = false, now = null } = {}
) {
  if (!rolling?.result || !baseKeyData || typeof baseKeyData !== "object") return baseKeyData;

  const fyCount = Math.max(3, Number(rolling.fyCount) || 3);
  const totalMonths = fyCount * 12;
  const calMonths = rolling.fyCalendar?.months || [];
  const offsetMonths = (Number(rolling.bridgeOffsetYears) || 0) * 12;
  const result = rolling.result;
  const outRes = result.outgoingsResult || {};
  const nbRes = result.nbToFindResult || {};
  const salRes = result.salariesResult || {};
  const ccy = currencySymbol || baseKeyData.currencySymbol || "£";
  const sep = thousandsSeparator || baseKeyData.thousandsSeparator || ",";
  const fmtMoney0 = (val) => formatCurrencyString(Math.round(toNumOrZero(val)), 0, ccy, sep);

  const horizonHeaders = {};
  const horizonFyLabels = {};
  for (let y = 1; y <= fyCount; y++) {
    const start = (y - 1) * 12;
    const labels12 = [];
    for (let m = 0; m < 12; m++) {
      labels12.push(formatYmShortLabel_(calMonths[start + m]?.ym));
    }
    horizonHeaders[y] = labels12;
    horizonFyLabels[y] = deriveFyLabelFromMonths_(labels12, y);
  }

  // Clone outgoings & extend items to all FYs 1..fyCount
  const prevOut = baseKeyData.outgoings || {};
  const itemsByRow = new Map();
  const itemsByUuid = new Map();
  for (const it of rolling.inputs?.outgoingItems || []) {
    if (it?.id) itemsByUuid.set(it.id, it);
    if (it?.sheet_row_num) itemsByRow.set(Number(it.sheet_row_num), it);
  }

  const extendOutgoingsList = (list = []) =>
    (Array.isArray(list) ? list : []).map((entry) => {
      const rn = Number(entry?.rowIndex);
      const itemRec =
        (entry?.outgoingItemUuid && itemsByUuid.get(entry.outgoingItemUuid)) ||
        (Number.isInteger(rn) ? itemsByRow.get(rn) : null);
      const computedVec =
        (Number.isInteger(rn) ? outRes.rowValuesBySheetNum?.get(rn) : null) ||
        (rn === 225 ? outRes.R225 : rn === 226 ? outRes.R226 : null);
      const fallbackVec = itemRec ? resolveItemMonthsN_(itemRec, calMonths, totalMonths, offsetMonths) : null;

      const allocations = { ...(entry.allocations || {}) };
      const rawAllocations = { ...(entry.rawAllocations || {}) };
      const totals = { ...(entry.totals || {}) };
      const lockedCells = { ...(entry.lockedCells || {}) };
      const monthlyBlocks = { ...(entry.monthlyBlocks || {}) };

      for (let y = 1; y <= fyCount; y++) {
        const alreadyHas = y <= 3 && rolling.bridgeOffsetYears === 0 && Array.isArray(allocations[y]) && allocations[y].length === 12;
        if (!alreadyHas) {
          const start = (y - 1) * 12;
          const nums = [];
          const strs = [];
          let sum = 0;
          for (let m = 0; m < 12; m++) {
            const gIdx = start + m;
            let rawNum = 0;
            if (computedVec && gIdx < computedVec.length) rawNum = toNumOrZero(computedVec[gIdx]);
            else if (fallbackVec && gIdx < fallbackVec.length) rawNum = toNumOrZero(fallbackVec[gIdx]);
            nums.push(rawNum);
            strs.push(fmtMoney0(rawNum));
            sum += rawNum;
          }
          rawAllocations[y] = nums;
          allocations[y] = strs;
          totals[y] = fmtMoney0(sum);
        }
        if (!Array.isArray(lockedCells[y])) {
          lockedCells[y] = new Array(12).fill(false);
        }
        if (!Array.isArray(monthlyBlocks[y])) {
          monthlyBlocks[y] = Array.from({ length: 12 }, () => []);
        }
      }

      return {
        ...entry,
        allocations,
        rawAllocations,
        totals,
        lockedCells,
        monthlyBlocks,
      };
    });

  const nextOutHeaders = { ...(prevOut.headers || {}) };
  const nextOutFyLabels = { ...(prevOut.fyLabels || {}) };
  const nextTxByMonth = { ...(prevOut.transactionsByMonth || {}) };
  const nextVatCashByMonth = { ...(prevOut.vatCashByMonth || {}) };
  const nextVatAccrualByMonth = { ...(prevOut.vatAccrualByMonth || {}) };
  const nextReconciledMonths = { ...(prevOut.reconciledMonths || {}) };

  const vatByYm = new Map();
  for (const vr of rolling.inputs?.vatPeriodActuals || []) {
    const ym = String(vr?.period_ym || "").trim();
    if (ym) vatByYm.set(ym, vr);
  }
  const txnsByYm = new Map();
  for (const t of rolling.inputs?.outgoingPeriodTransactions || []) {
    const ym = String(t?.period_ym || "").trim();
    if (!ym) continue;
    if (!txnsByYm.has(ym)) txnsByYm.set(ym, []);
    txnsByYm.get(ym).push(t);
  }

  for (let y = 1; y <= fyCount; y++) {
    const keepLegacy3y = y <= 3 && rolling.bridgeOffsetYears === 0;
    if (!keepLegacy3y || !Array.isArray(nextOutHeaders[y]) || nextOutHeaders[y].length < 12) {
      nextOutHeaders[y] = horizonHeaders[y];
    }
    if (!keepLegacy3y || !nextOutFyLabels[y]) {
      nextOutFyLabels[y] = horizonFyLabels[y];
    }
    const txYear = Array.isArray(nextTxByMonth[y]) && nextTxByMonth[y].length === 12
      ? nextTxByMonth[y].map((arr) => (Array.isArray(arr) ? arr : []))
      : Array.from({ length: 12 }, () => []);
    const cashYear = Array.isArray(nextVatCashByMonth[y]) && nextVatCashByMonth[y].length === 12
      ? [...nextVatCashByMonth[y]]
      : Array.from({ length: 12 }, () => fmtMoney0(0));
    const accYear = Array.isArray(nextVatAccrualByMonth[y]) && nextVatAccrualByMonth[y].length === 12
      ? [...nextVatAccrualByMonth[y]]
      : Array.from({ length: 12 }, () => fmtMoney0(0));
    const reconYear = Array.isArray(nextReconciledMonths[y]) && nextReconciledMonths[y].length === 12
      ? [...nextReconciledMonths[y]]
      : new Array(12).fill(false);

    const start = (y - 1) * 12;
    for (let m = 0; m < 12; m++) {
      const gIdx = start + m;
      const ym = calMonths[gIdx]?.ym || "";
      if (!ym) continue;
      const vr = vatByYm.get(ym);
      const tList = txnsByYm.get(ym);
      if (tList && tList.length > 0) {
        const sortedT = [...tList].sort((a, b) => (Number(a?.txn_index) || 0) - (Number(b?.txn_index) || 0));
        txYear[m] = sortedT.map((t) => ({
          date: t.txn_date || "",
          category: t.category || "",
          supplier: t.supplier_desc || "",
          reference: t.reference || "",
          net: Number(t.net_amount) || 0,
          vat: Number(t.vat_amount) || 0,
          gross: Number(t.gross_amount) || 0,
          paidDate: t.paid_date || "",
          unreconciled: Boolean(t.is_unreconciled),
        }));
      }
      if (vr) {
        if (vr.is_reconciled) reconYear[m] = true;
        if (vr.cash_vat_actual !== null && vr.cash_vat_actual !== undefined && vr.cash_vat_actual !== "") {
          cashYear[m] = fmtMoney0(vr.cash_vat_actual);
        }
        if (vr.accrual_vat_actual !== null && vr.accrual_vat_actual !== undefined && vr.accrual_vat_actual !== "") {
          accYear[m] = fmtMoney0(vr.accrual_vat_actual);
        }
      }
    }

    nextTxByMonth[y] = txYear;
    nextVatCashByMonth[y] = cashYear;
    nextVatAccrualByMonth[y] = accYear;
    nextReconciledMonths[y] = reconYear;
  }

  // Determine currentOutgoingsYear from rolling calendar (fyIndex in monthByYm is already 1-based)
  const refNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const curYm = `${refNow.getUTCFullYear()}-${String(refNow.getUTCMonth() + 1).padStart(2, "0")}`;
  const curMonthEntry = rolling.fyCalendar?.monthByYm?.get(curYm);
  let currentOutgoingsYear;
  if (curMonthEntry && Number.isInteger(curMonthEntry.fyIndex) && curMonthEntry.fyIndex >= 1) {
    currentOutgoingsYear = Math.min(fyCount, curMonthEntry.fyIndex);
  } else if (calMonths.length > 0 && curYm < (calMonths[0]?.ym || "")) {
    currentOutgoingsYear = 1;
  } else if (calMonths.length > 0 && curYm > (calMonths[calMonths.length - 1]?.ym || "")) {
    currentOutgoingsYear = fyCount;
  } else {
    currentOutgoingsYear = Math.min(fyCount, Math.max(1, Number(prevOut.currentYear) || 1));
  }

  // Extend outgoingsMeta to length fyCount (idx 0..fyCount-1)
  const prevMeta = baseKeyData.outgoingsMeta || {};
  const nextMeta = { ...prevMeta };
  const padFyArr = (existingArr, srcVecN, { emptyZero = false, isBool = false } = {}) => {
    const baseArr = Array.isArray(existingArr) ? existingArr.slice(0, fyCount) : [];
    const out = [];
    for (let fy = 0; fy < fyCount; fy++) {
      if (fy < 3 && rolling.bridgeOffsetYears === 0 && Array.isArray(baseArr[fy]) && baseArr[fy].length === 12) {
        out.push(baseArr[fy]);
        continue;
      }
      if (emptyZero && Array.isArray(existingArr) && existingArr.length === 0) {
        // Respect caller's intentionally empty array (e.g. salaries when empty)
        out.push(new Array(12).fill(isBool ? false : 0));
        continue;
      }
      const start = fy * 12;
      const sl = [];
      for (let m = 0; m < 12; m++) {
        const val = srcVecN?.[start + m];
        if (isBool) sl.push(Boolean(val));
        else sl.push(val === null || val === undefined || val === "" ? 0 : toNumOrZero(val));
      }
      out.push(sl);
    }
    return out;
  };

  const r9ContrVec = outRes.rowValuesBySheetNum?.get(9) || outRes.R9 || outRes.R8 || [];
  const sDelRatioVec = calMonths.map((_, gIdx) => {
    const sd = toNumOrZero(outRes.R6?.[gIdx]);
    const snd = toNumOrZero(outRes.R7?.[gIdx]);
    return sd + snd > 0 ? sd / (sd + snd) : null;
  });

  nextMeta.salariesDel = isSenior ? [] : padFyArr(prevMeta.salariesDel, outRes.R6 || []);
  nextMeta.salariesNonDel = isSenior ? [] : padFyArr(prevMeta.salariesNonDel, outRes.R7 || []);
  nextMeta.salaryDelRatio = [];
  for (let fy = 0; fy < fyCount; fy++) {
    if (fy < 3 && rolling.bridgeOffsetYears === 0 && Array.isArray(prevMeta.salaryDelRatio?.[fy]) && prevMeta.salaryDelRatio[fy].length === 12) {
      nextMeta.salaryDelRatio.push(prevMeta.salaryDelRatio[fy]);
    } else {
      nextMeta.salaryDelRatio.push(sDelRatioVec.slice(fy * 12, fy * 12 + 12));
    }
  }
  nextMeta.directCostsAsContractors = padFyArr(prevMeta.directCostsAsContractors, r9ContrVec);
  nextMeta.makingUpCosBase = padFyArr(prevMeta.makingUpCosBase, outRes.R111 || []);
  nextMeta.makingUpCosBaseConf = padFyArr(prevMeta.makingUpCosBaseConf, outRes.R245 || []);
  const a112Pct = Number(outRes.a112) || 0;
  const hzVec = calMonths.map((_, gIdx) => {
    const ov = rolling.inputs?.nbToFindRow?.outgoings_rollups?.[111];
    return ov && a112Pct === 0 ? true : false;
  });
  void hzVec;
  nextMeta.makingUpCosHardZero = [];
  for (let fy = 0; fy < fyCount; fy++) {
    if (fy < 3 && rolling.bridgeOffsetYears === 0 && Array.isArray(prevMeta.makingUpCosHardZero?.[fy]) && prevMeta.makingUpCosHardZero[fy].length === 12) {
      nextMeta.makingUpCosHardZero.push(prevMeta.makingUpCosHardZero[fy]);
    } else {
      nextMeta.makingUpCosHardZero.push(new Array(12).fill(false));
    }
  }
  nextMeta.profitShareBaseDel = padFyArr(prevMeta.profitShareBaseDel, outRes.R235 || []);
  nextMeta.profitShareBaseNonDel = padFyArr(prevMeta.profitShareBaseNonDel, outRes.R236 || []);

  // Extend nbtofind across 1..fyCount
  const prevNb = baseKeyData.nbtofind || {};
  const nextNbHeaders = { ...(prevNb.headers || {}) };
  const nextNbAlloc = { ...(prevNb.allocations || {}) };
  const nextNbTotals = { ...(prevNb.totalTargets || {}) };
  const nextNbDc = { ...(prevNb.directCosts || {}) };
  const nextNbDcTotals = { ...(prevNb.totalDirectCosts || {}) };

  for (let y = 1; y <= fyCount; y++) {
    const start = (y - 1) * 12;
    if (rolling.bridgeOffsetYears !== 0 || !Array.isArray(nextNbHeaders[y]) || nextNbHeaders[y].length < 12) {
      nextNbHeaders[y] = horizonHeaders[y];
    }
    const keepLegacy = y <= 3 && rolling.bridgeOffsetYears === 0;
    if (!keepLegacy || !Array.isArray(nextNbAlloc[y]) || nextNbAlloc[y].length < 12) {
      const vals = [];
      let sum = 0;
      for (let m = 0; m < 12; m++) {
        const v = toNumOrZero(nbRes.R18?.[start + m]);
        vals.push(fmtMoney0(v));
        sum += v;
      }
      nextNbAlloc[y] = vals;
      nextNbTotals[y] = sum;
    }
    if (!keepLegacy || !Array.isArray(nextNbDc[y]) || nextNbDc[y].length < 12) {
      const dcs = [];
      let dSum = 0;
      for (let m = 0; m < 12; m++) {
        const v = toNumOrZero(nbRes.R23?.[start + m]);
        dcs.push(fmtMoney0(v));
        dSum += v;
      }
      nextNbDc[y] = dcs;
      nextNbDcTotals[y] = dSum;
    }
  }

  // Extend salaries fyData when not isSenior
  let nextSalaries = baseKeyData.salaries;
  if (!isSenior && nextSalaries && Array.isArray(nextSalaries.staff)) {
    const empById = new Map();
    const empByName = new Map();
    for (const eb of salRes.employeeBreakdowns || []) {
      if (eb?.id) empById.set(String(eb.id), eb);
      if (eb?.employeeName) empByName.set(String(eb.employeeName).trim().toLowerCase(), eb);
    }
    const fyHeaders = {};
    for (let y = 1; y <= fyCount; y++) {
      fyHeaders[`fy${y}`] = nextSalaries.fyHeaders?.[`fy${y}`] || horizonHeaders[y];
    }
    const staff = nextSalaries.staff.map((st) => {
      const eb =
        (st?.employeeUuid && empById.get(String(st.employeeUuid))) ||
        (st?.id && empById.get(String(st.id))) ||
        empByName.get(String(st?.name || "").trim().toLowerCase());
      const fyData = { ...(st.fyData || {}) };
      for (let y = 1; y <= fyCount; y++) {
        const k = `fy${y}`;
        if (y <= 3 && rolling.bridgeOffsetYears === 0 && fyData[k]?.months) continue;
        const start = (y - 1) * 12;
        const months = [];
        let total = 0;
        for (let m = 0; m < 12; m++) {
          const ebM = eb?.months?.[start + m];
          const v = ebM
            ? toNumOrZero(ebM.salary) + toNumOrZero(ebM.er_nic) + toNumOrZero(ebM.er_pension)
            : 0;
          months.push(Math.round(v * 100) / 100);
          total += v;
        }
        fyData[k] = { months, total: Math.round(total * 100) / 100 };
      }
      return { ...st, fyData };
    });
    nextSalaries = { ...nextSalaries, fyHeaders, staff };
  }

  const tki = rolling.result.tenantKeyInfo || {};
  const corpTaxRaw = Number(tki?.key_info_extra?.corpTaxRate);
  const taxMeta = {
    vatRate: Number.isFinite(Number(tki.vat_rate)) ? Number(tki.vat_rate) : 0.2,
    vatLagMonths: 1,
    vatQuarters: String(tki.vat_quarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim(),
    corpTaxRate: Number.isFinite(corpTaxRaw) && corpTaxRaw > 0 && corpTaxRaw <= 1 ? corpTaxRaw : 0.25,
    corpTaxPaymentMonthOffset: 9,
  };

  return {
    ...baseKeyData,
    _horizonV: 3,
    horizon: {
      fyCount,
      fyStartIso: rolling.fyCalendar?.fyStartIso || null,
      fyLabels: Array.from({ length: fyCount }, (_, fy) => ({
        fyIndex: fy,
        fyNumber: fy + 1,
        label: horizonFyLabels[fy + 1],
        rangeLabel: `${horizonHeaders[fy + 1]?.[0] || ""} – ${horizonHeaders[fy + 1]?.[11] || ""}`,
      })),
    },
    taxMeta,
    outgoingsMeta: nextMeta,
    salaries: nextSalaries,
    outgoings: {
      ...prevOut,
      headers: nextOutHeaders,
      currentYear: currentOutgoingsYear,
      fyLabels: nextOutFyLabels,
      contractors: extendOutgoingsList(prevOut.contractors),
      dividends: isSenior ? prevOut.dividends : extendOutgoingsList(prevOut.dividends),
      expenses: extendOutgoingsList(prevOut.expenses),
      transactionsByMonth: nextTxByMonth,
      vatCashByMonth: nextVatCashByMonth,
      vatAccrualByMonth: nextVatAccrualByMonth,
      reconciledMonths: nextReconciledMonths,
    },
    nbtofind: {
      ...prevNb,
      headers: nextNbHeaders,
      currentYear: currentOutgoingsYear,
      allocations: nextNbAlloc,
      monthlyAllocations: nextNbAlloc[currentOutgoingsYear] || prevNb.monthlyAllocations || [],
      totalTargets: nextNbTotals,
      directCosts: nextNbDc,
      monthlyDirectCosts: nextNbDc[currentOutgoingsYear] || prevNb.monthlyDirectCosts || [],
      totalDirectCosts: nextNbDcTotals,
    },
  };
}
