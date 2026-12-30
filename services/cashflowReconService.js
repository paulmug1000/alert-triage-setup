import { getSheetsClient, withRetry, colLetterToNum, extractSheetIdFromUrl, getSheetGid } from "./sheetsClient.js";
import { resolveClientNameBySheetId } from "./workspaces.js";
import { logPmaActivity } from "./pmaLogger.js";
import { parseMonthHeader, FULL_MONTH_NAMES } from "./viewsService.js";
import { sanitizeFormulaInput, formatTextForSheetUserEntered } from "./userPermissions.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { matchesClientName } from "./userPermissions.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { saveCashflowReconCellsDirect } from "./relationalViewsService.js";
import { evaluateSafeArithmetic, parseFormattedNumericInput } from "../utils/helpers.js";
import { cashRowNumToKey, resolveCashRowKeyToNum } from "../utils/cashRowKeys.js";
import { waitUntil } from "@vercel/functions";
import { unwrapSheetId } from "./sheetTokenService.js";
import { isSystemManagedCommissionOutgoingRow } from "../utils/outgoingFyVisibilityHelpers.js";
import {
  canUseRelationalFinancialViewReads,
  loadRelationalKeyInfoContext,
  loadRelationalFinancialGrids,
  buildFinancialSheetRowData,
} from "./relationalFinancialViewHelper.js";
import {
  preloadClientRelationalReconBundle,
  reconstructRelationalReconTabFromBundle,
  getAvailableReconTabsFromBundle,
  sliceReconTabValues,
  updateReconTransactionCategoryDirect,
  syncReconBankTransactionsDirect,
  syncReconUnreconciledItemsDirect,
  setReconDa1PlatformDirect,
  setReconMonthReadyStatusDirect,
  dismissNewBankTransactionsDirect,
} from "./relationalReconService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  sliceRelationalTabValues,
} from "./relationalInputsService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { hydrateLiveReconPeriodGrid } from "./relationalReconLiveService.js";
import { loadPersistedOrEvaluateMasterComparisonTab } from "./nativeMasterComparisonService.js";
import { resolveTargetBankTxnRow, sanitizeExpectedBankTxn } from "./reconTransactionsMerge.js";
import { parseContractorDescription } from "../utils/cashflowComparisonHelpers.js";
import { matchStaffPayrollToBankTxns, buildSalariesVarianceNote } from "../utils/salariesReconHelpers.js";
import { loadClientProfitShareContextForMonth } from "./profitShareContextHelper.js";
import { loadQuarantinedPLCategoriesForClient } from "./plQuarantineService.js";
import {
  buildExcludedPlCategoryKeys,
  buildCompletePlAccountOptions,
  isInvalidPlExpenseLabel,
} from "./utils/plCategoryHelpers.js";
import { extractOutgoingCashSchedule } from "../utils/outgoingsCashScheduleHelpers.js";


// Google Sheets light green 3 (used on Incredibble Cash tab)
const RESOLVED_GREEN_RGB = { red: 0.8509804, green: 0.91764706, blue: 0.827451 };
const WHITE_RGB = { red: 1, green: 1, blue: 1 };

function isGreenShaded(rgb) {
  if (!rgb) return false;
  const r = rgb.red ?? 0;
  const g = rgb.green ?? 0;
  const b = rgb.blue ?? 0;
  return g > 0.85 && r < 0.92 && b < 0.92 && g > r && g > b;
}

function parseNumeric(val) {
  if (typeof val === "number") return val;
  if (!val) return 0;
  const clean = String(val).replace(/[£,\s]/g, "");
  const num = parseFloat(clean);
  return isNaN(num) ? 0 : num;
}

function formatGBP(num) {
  if (num == null || isNaN(num)) return "£0.00";
  const sign = num < 0 ? "-" : "";
  return `${sign}£${Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function colorToCss(rgbColor) {
  if (!rgbColor) return null;
  const r = Math.round((rgbColor.red ?? 0) * 255);
  const g = Math.round((rgbColor.green ?? 0) * 255);
  const b = Math.round((rgbColor.blue ?? 0) * 255);
  if (r === 255 && g === 255 && b === 255) return null;
  const a = rgbColor.alpha !== undefined ? rgbColor.alpha : 1;
  return a < 1 ? `rgba(${r},${g},${b},${a})` : `rgb(${r},${g},${b})`;
}

function borderToCss(border) {
  if (!border || !border.style || border.style === "NONE") return null;
  const col = colorToCss(border.color) || "#d0d0d0";
  switch (border.style) {
    case "DOUBLE": return `3px double ${col}`;
    case "SOLID_THICK": return `2px solid ${col}`;
    case "SOLID_MEDIUM": return `2px solid ${col}`;
    case "DASHED": return `1px dashed ${col}`;
    case "SOLID":
    default: return `1px solid ${col}`;
  }
}

export function colIndexToLetter(colNum) {
  let letter = "";
  let n = colNum;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

/**
 * Securely sanitizes cash adjustment inputs before updating Google Sheets.
 * If the input is an arithmetic expression or formula (=1234-E19, =E19+100, =SUM(...)),
 * it validates that it does NOT contain dangerous functions (IMPORT*, HYPERLINK, WEBSERVICE, etc.)
 * or DDE / shell injection commands.
 * If safe, returns the formula as-is so Google Sheets calculates it.
 * If it contains dangerous or unrecognized tokens, it neutralizes it with a leading quote '.
 */
export function sanitizeCashAdjustmentInput(val) {
  if (val === null || val === undefined) return "";
  let str = String(val).trim();
  if (!str) return "";

  // If input has an accidental leading apostrophe before a formula, strip it for evaluation
  if (/^['’]=/.test(str)) {
    str = str.replace(/^['’]=/, "=").trim();
  }

  // 1. Valid finite numbers are always safe (never pass Infinity/+Infinity/-Infinity)
  if (Number.isFinite(Number(str))) return str;

  // 1b. Strictly normalize currency/comma/accounting-formatted numbers (e.g. "-£974", "£1,200", "(£500)")
  const formattedNum = parseFormattedNumericInput(str, { allowPlain: true, allowParens: true });
  if (formattedNum !== null) {
    return String(formattedNum);
  }

  // 2. If it begins with '=', validate if it's a safe spreadsheet formula
  if (str.startsWith("=")) {
    // Length safety check
    if (str.length > 500) {
      return `'${str}`;
    }

    // Sanctioned Recon IMPORTRANGE formula for Other Expenses adjustment (e.g. =IMPORTRANGE(KeyInfo!$G$1, "'2610'!X4")-H16)
    if (/^=IMPORTRANGE\(\s*KeyInfo!\$G\$1\s*,\s*"'[0-9]{4}'!X[0-9]+"\s*\)\s*-\s*\$?[A-Z]{1,2}\$?[0-9]+$/i.test(str)) {
      return str;
    }

    // Strictly forbid dangerous exfiltration / external execution keywords
    const dangerousPattern = /(importxml|importhtml|importdata|importfeed|importrange|hyperlink|image|webservice|encodeurl|cmd|powershell|exec|script|shell|http:|https:|ftp:|file:)/i;
    if (dangerousPattern.test(str)) {
      return `'${str}`;
    }

    // Strictly forbid cross-sheet references (!) or shell pipe, semicolons, backticks
    if (/[!|;`]/.test(str)) {
      return `'${str}`;
    }

    // Validate that the formula only contains safe arithmetic, same-sheet cell coordinates, and safe math functions
    let stripped = str.slice(1);
    // Strip allowed function names
    stripped = stripped.replace(/\b(SUM|ROUND|ABS|MIN|MAX|AVERAGE|SUBTOTAL|IF|INT)\s*\(/gi, "(");
    // Validate that any cell coordinate only references valid Cash tab columns (B..ZZ, up to col 260) and rows (1..80)
    const cellTokens = stripped.match(/\$?[A-Z]+\$?[0-9]+/gi) || [];
    for (const tok of cellTokens) {
      if (!/^\$?(?:[B-Z]|[A-Z]{2})\$?(?:[1-9]|[1-7][0-9]|80)$/i.test(tok)) {
        return `'${str}`;
      }
    }
    // Strip same-sheet cell coordinates (e.g. E6, $E$6, G6:G10)
    stripped = stripped.replace(/\$?[A-Z]+\$?[0-9]+(:?\$?[A-Z]+\$?[0-9]+)?/gi, "");
    // Strip numbers (integer and decimal)
    stripped = stripped.replace(/[0-9]+(\.[0-9]+)?/g, "");
    // Strip operators, parentheses, commas, whitespace
    stripped = stripped.replace(/[\+\-\*\/\^\%\(\)\,\s]/g, "");

    // If anything remains after stripping allowed components, it is unrecognized -> neutralize it
    if (stripped.length > 0) {
      return `'${str}`;
    }

    // Safe formula! Return as genuine formula for USER_ENTERED
    return str;
  }

  // 3. If starts with +, -, @ but isn't a number or formula, neutralize with leading quote
  if (/^[+\-@]/.test(str)) {
    return `'${str}`;
  }

  return str;
}

function reconRowNumToKey_(rowNum) {
  const n = parseInt(rowNum, 10);
  if (!Number.isInteger(n) || n < 1) return "";
  return cashRowNumToKey(n) || `t1_recon_${n}`;
}

export function resolveReconRowNum_(sheetRow, rowKey = null) {
  const direct = parseInt(sheetRow, 10);
  if (Number.isInteger(direct) && direct >= 1) return direct;
  if (rowKey && typeof rowKey === "string") {
    const trimmed = rowKey.trim();
    const mapped = resolveCashRowKeyToNum(trimmed);
    if (Number.isInteger(mapped)) return mapped;
    const m = trimmed.match(/^t[12]_recon_(\d+)$/);
    if (m) return parseInt(m[1], 10);
  }
  return NaN;
}

export function resolveReconCol_(colIdx, colLetter, { periodYm = "", resolveColByYmFn = null, columns = null } = {}) {
  let cleanCol = colLetter ? String(colLetter).trim().toUpperCase() : "";
  let idx = colIdx !== undefined && colIdx !== null && colIdx !== "" ? parseInt(colIdx, 10) : NaN;
  const ymStr = String(periodYm || "").trim();
  if (!Number.isInteger(idx) && !cleanCol && /^\d{4}-\d{2}$/.test(ymStr)) {
    if (typeof resolveColByYmFn === "function") {
      const hit = resolveColByYmFn(ymStr);
      if (hit && Number.isInteger(Number(hit.colIdx))) idx = Number(hit.colIdx);
      if (hit && hit.colLetter) cleanCol = String(hit.colLetter).trim().toUpperCase();
    } else if (Array.isArray(columns)) {
      const hit = columns.find((c) => String(c?.periodYm || c?.isoMonth || "").slice(0, 7) === ymStr);
      if (hit && Number.isInteger(Number(hit.colIdx))) idx = Number(hit.colIdx);
      if (hit && hit.colLetter) cleanCol = String(hit.colLetter).trim().toUpperCase();
    }
  }
  const colRe = /^[B-Z]$|^[A-Z]{2}$/;
  if (!Number.isInteger(idx) && cleanCol && colRe.test(cleanCol)) {
    idx = colLetterToNum(cleanCol) - 1;
  }
  if ((!cleanCol || !colRe.test(cleanCol)) && Number.isInteger(idx) && idx >= 1 && idx <= 260) {
    cleanCol = colIndexToLetter(idx + 1);
  }
  return { colIdx: idx, colLetter: cleanCol };
}

export function synthesizeReconFormulaFromSpec_(spec, resolveColLetterFn) {
  if (!spec || typeof spec !== "object") return null;
  const kind = String(spec.kind || "").trim();
  const colRe = /^[B-Z]$|^[A-Z]{2}$/;
  const resolveColLetter = (ci, cl, ym = "") => {
    if (typeof resolveColLetterFn === "function") return resolveColLetterFn(ci, cl, ym);
    return resolveReconCol_(ci, cl, { periodYm: ym || spec.periodYm, columns: spec.columns }).colLetter;
  };
  if (kind === "single_recon") {
    const amt = Number(spec.actualAmount);
    const baseRowNum = resolveReconRowNum_(spec.baseSheetRow ?? spec.baseRowNum, spec.baseRowKey);
    const colLetter = resolveColLetter(spec.colIdx, spec.colLetter, spec.periodYm);
    if (!Number.isFinite(amt) || !Number.isInteger(baseRowNum) || baseRowNum < 1 || baseRowNum > 80 || !colRe.test(colLetter)) {
      throw new Error("Invalid single recon formula specification");
    }
    return `=${amt.toFixed(2)}-${colLetter}${baseRowNum}`;
  }
  if (kind === "transfer_recon") {
    const amt = Number(spec.actualAmount);
    const r1 = resolveReconRowNum_(spec.corpBaseSheetRow, spec.corpBaseRowKey);
    const r2 = resolveReconRowNum_(spec.corpAdjSheetRow, spec.corpAdjRowKey);
    const r3 = resolveReconRowNum_(spec.vatBaseSheetRow, spec.vatBaseRowKey);
    const colLetter = resolveColLetter(spec.colIdx, spec.colLetter, spec.periodYm);
    if (
      !Number.isFinite(amt) ||
      !Number.isInteger(r1) || r1 < 1 || r1 > 80 ||
      !Number.isInteger(r2) || r2 < 1 || r2 > 80 ||
      !Number.isInteger(r3) || r3 < 1 || r3 > 80 ||
      !colRe.test(colLetter)
    ) {
      throw new Error("Invalid transfer recon formula specification");
    }
    const isContiguous = r2 === r1 + 1 && r3 === r2 + 1;
    return isContiguous
      ? `=${amt.toFixed(2)}-SUM(${colLetter}${r1}:${colLetter}${r3})`
      : `=${amt.toFixed(2)}-(${colLetter}${r1}+${colLetter}${r2}+${colLetter}${r3})`;
  }
  if (kind === "linked_offset") {
    const srcRowNum = resolveReconRowNum_(spec.sourceSheetRow, spec.sourceRowKey);
    const targetColLetter = resolveColLetter(spec.targetColIdx, spec.targetColLetter, spec.targetPeriodYm || spec.periodYm);
    if (!Number.isInteger(srcRowNum) || srcRowNum < 1 || srcRowNum > 80 || !colRe.test(targetColLetter)) {
      throw new Error("Invalid linked offset formula specification");
    }
    return `=-${targetColLetter}${srcRowNum}`;
  }
  throw new Error(`Unsupported formula specification kind: ${kind}`);
}

export function isAllowedNonAdminReconFormula_(str) {
  const s = String(str || "").trim();
  if (/^=IMPORTRANGE\(\s*KeyInfo!\$G\$1\s*,\s*"'[0-9]{4}'!X[0-9]+"\s*\)\s*-\s*\$?[A-Z]{1,2}\$?[0-9]+$/i.test(s)) {
    return true;
  }
  if (/^=-\$?[A-Z]{1,2}\$?\d+$/i.test(s)) {
    return true;
  }
  if (/^=-?\d+(?:\.\d+)?-(?:\$?[A-Z]{1,2}\$?\d+|\(\$?[A-Z]{1,2}\$?\d+(?:\+\$?[A-Z]{1,2}\$?\d+)+\)|SUM\(\$?[A-Z]{1,2}\$?\d+:\$?[A-Z]{1,2}\$?\d+\))$/i.test(s)) {
    return true;
  }
  return false;
}

/**
 * Extracts active P&L expense categories from Master Sheet PLComp Column E
 * (Overheads E89:E596 followed by Costs of Sale E30:E49), matching 7_Cost_Sync.gs.
 */
export function extractActivePlCompCategories(overheadsRows = [], cosRows = []) {
  const seen = new Set();
  const categories = [];

  for (const rows of [overheadsRows, cosRows]) {
    for (const row of rows || []) {
      const rawName = String(Array.isArray(row) ? (row[0] ?? "") : (row ?? "")).trim();
      const lowerRaw = rawName.toLowerCase();
      const isInvalid =
        !rawName ||
        rawName.startsWith("#") ||
        lowerRaw.includes("#n/a") ||
        lowerRaw.includes("#ref!") ||
        lowerRaw.includes("#value!") ||
        lowerRaw.startsWith("total") ||
        lowerRaw.startsWith("less ") ||
        lowerRaw.startsWith("---") ||
        lowerRaw.startsWith("===") ||
        lowerRaw === "depreciation total";
      if (isInvalid) continue;

      const norm = rawName.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      categories.push(rawName);
    }
  }

  return categories;
}

function slicePlCompColE_(plCompGrid, startRow0, endRow0) {
  if (!Array.isArray(plCompGrid) || plCompGrid.length === 0) return [];
  const maxR = Math.min(endRow0, plCompGrid.length - 1);
  const out = [];
  for (let r = startRow0; r <= maxR; r++) {
    const val = plCompGrid[r]?.[4];
    out.push(val !== undefined && val !== null && val !== "" ? [String(val)] : []);
  }
  let lastNonEmpty = out.length - 1;
  while (lastNonEmpty >= 0 && out[lastNonEmpty].length === 0) lastNonEmpty--;
  return lastNonEmpty >= 0 ? out.slice(0, lastNonEmpty + 1) : [];
}

/**
 * Get Cashflow Recon Data
 * Fetches the 3 months around the target month from Cash tab (Row 1 down to Difference row)
 * and retrieves actuals from Recon sheet U3:X16.
 */
export async function getCashflowReconData({
  clientSheetId = undefined,
  masterSheetId = undefined,
  reconSheetUrl = undefined,
  reconSheetId = undefined,
  eomMonthKey = undefined, // e.g. "2026-10" (Work month in Oct -> target month is Sept 2026)
  targetMonthKey = undefined, // e.g. "2026-10" (if provided, directly targets this month)
  clientName = "",
  _forceMode = null,
}) {
  if (!clientSheetId) throw new Error("Missing clientSheetId");

  const cleanClientSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const cleanReconSheetId = unwrapSheetId(reconSheetId || extractSheetIdFromUrl(reconSheetUrl));
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanReconSheetId || cleanClientSheetId,
    clientName
  }).catch(() => null);
  let cleanMasterSheetId = masterSheetId
    ? (extractSheetIdFromUrl(masterSheetId) || String(masterSheetId).trim())
    : (sbCtx?.masterSheetId || "");

  const forceMode = _forceMode === "grid" || _forceMode === "relational" ? _forceMode : null;
  const isGridRetired = Boolean(sbCtx?.gridStorageRetired === true);
  const useRelFinReads = isGridRetired || canUseRelationalFinancialViewReads(sbCtx, forceMode);
  const useRelInputReads = isGridRetired
    ? Boolean(sbCtx?.clientId)
    : forceMode
      ? Boolean(forceMode === "relational" && sbCtx?.clientId)
      : Boolean(sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational" && sbCtx?.clientId);
  const useRelReconReads = isGridRetired
    ? Boolean(sbCtx?.clientId)
    : forceMode
      ? Boolean(forceMode === "relational" && sbCtx?.clientId)
      : Boolean(sbCtx?.reconMode === "relational" && sbCtx?.reconReadMode === "relational" && sbCtx?.clientId);
  const useRelCompReads = isGridRetired
    ? Boolean(sbCtx?.clientId)
    : forceMode
      ? Boolean(forceMode === "relational" && sbCtx?.clientId)
      : Boolean((sbCtx?.masterComputeMode === "native" || sbCtx?.comparisonExecMode === "relational") && sbCtx?.clientId);
  const hasRealReconSheetId = Boolean(cleanReconSheetId && !String(cleanReconSheetId).startsWith("sb-"));
  const needsSheets = !(useRelFinReads && useRelInputReads && useRelReconReads && (useRelCompReads || !cleanMasterSheetId));
  const sheets = needsSheets ? await getSheetsClient() : null;

  // 1. Calculate Target Month, Month Before, and Month After
  let targetYear, targetMonth; // 0-indexed month
  if (targetMonthKey && /^\d{4}-\d{2}$/.test(targetMonthKey)) {
    const [y, m] = targetMonthKey.split("-").map(Number);
    const targetDate = new Date(y, m - 1, 1);
    targetYear = targetDate.getFullYear();
    targetMonth = targetDate.getMonth();
  } else if (eomMonthKey && /^\d{4}-\d{2}$/.test(eomMonthKey)) {
    const [y, m] = eomMonthKey.split("-").map(Number);
    // Work month (e.g. Sept 2026) targets previous month (August 2026)
    const targetDate = new Date(y, m - 2, 1);
    targetYear = targetDate.getFullYear();
    targetMonth = targetDate.getMonth();
  } else {
    const now = new Date();
    const targetDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    targetYear = targetDate.getFullYear();
    targetMonth = targetDate.getMonth();
  }

  const prevDate = new Date(targetYear, targetMonth - 1, 1);
  const nextDate = new Date(targetYear, targetMonth + 1, 1);

  const prevMonthInfo = { year: prevDate.getFullYear(), month: prevDate.getMonth() };
  const targetMonthInfo = { year: targetYear, month: targetMonth };
  const nextMonthInfo = { year: nextDate.getFullYear(), month: nextDate.getMonth() };

  // Recon tab name format: YYMM e.g. "2608"
  const reconTabName = `${String(targetYear).slice(-2)}${String(targetMonth + 1).padStart(2, "0")}`;

  // 2. Fetch Cash + KeyInfo!B10, Recon metadata/tabs, PLComp, and Salaries prefetch concurrently
  const FIELDS = "sheets(properties(sheetId,title),data.rowData.values(formattedValue,effectiveValue,note,userEnteredValue,effectiveFormat(backgroundColor,textFormat(bold,italic,foregroundColor),horizontalAlignment,borders)))";
  const reconRangesToFetch = [
    `'${reconTabName}'!U3:X16`,
    `'${reconTabName}'!A3:Q200`,
    `'${reconTabName}'!U20:X65`,
    `'${reconTabName}'!Z4:AR104`,
    `'${reconTabName}'!AT4:BL44`,
    `'${reconTabName}'!AT48:BK88`,
    `'${reconTabName}'!CD4:CN60`,
    `'${reconTabName}'!CZ3:DA60`,
    `'KeyInfo'!H12:H21`,
    `'KeyInfo'!H23:I28`,
    `'${reconTabName}'!DA1`,
    `'${reconTabName}'!CR1:CR2`,
  ];

  const [finPrefetch, prefetchedReconData, prefetchedPlCompRes, salAndInputsPrefetch, prefetchedJobsBundle] = await Promise.all([
    useRelFinReads
      ? (async () => {
        const finGridsRes = await loadRelationalFinancialGrids(sbCtx, ["Cash", "KeyInfo"], {
          includeFormulas: true,
          includeCashAdjustments: true,
        });
        const kiCtx = await loadRelationalKeyInfoContext(sbCtx, {
          preloadedFinBundle: finGridsRes.bundle,
        }).catch(() => null);
        return { finGridsRes, kiCtx };
      })()
      : withRetry(() => sheets.spreadsheets.get({
        spreadsheetId: cleanClientSheetId,
        ranges: ["Cash!A1:AK80", "KeyInfo!B10"],
        fields: FIELDS,
      })),
    useRelReconReads && sbCtx?.clientId
      ? preloadClientRelationalReconBundle(sbCtx, { source: "db" })
        .then((bundle) => ({ _relationalBundle: bundle }))
        .catch((err) => ({ _error: err }))
      : hasRealReconSheetId
        ? Promise.all([
          withRetry(() => sheets.spreadsheets.get({
            spreadsheetId: cleanReconSheetId,
            fields: "sheets.properties.title",
          })).catch((err) => ({ _error: err })),
          withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanReconSheetId,
            ranges: reconRangesToFetch,
            valueRenderOption: "FORMATTED_VALUE",
          })).catch((err) => ({ _error: err })),
        ]).then(([metaRes, batchRes]) => ({ metaRes, batchRes }))
        : Promise.resolve(null),
    (cleanReconSheetId || useRelReconReads) && (useRelCompReads || cleanMasterSheetId)
      ? useRelCompReads && sbCtx?.clientId
        ? loadPersistedOrEvaluateMasterComparisonTab(sbCtx, "PLComp")
          .then((plCompGrid) => ({
            _plCompGrid: plCompGrid,
            data: {
              valueRanges: [
                { values: slicePlCompColE_(plCompGrid, 88, 595) },
                { values: slicePlCompColE_(plCompGrid, 29, 48) },
              ],
            },
          }))
          .catch(() => null)
        : withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: cleanMasterSheetId,
          ranges: ["PLComp!E89:E596", "PLComp!E30:E49", "PLComp!B180:B229", "KeyInfo!AW2:AW"],
          valueRenderOption: "FORMATTED_VALUE",
        })).catch(() => null)
      : Promise.resolve(null),
    (useRelInputReads || (useRelReconReads && useRelFinReads)) && sbCtx?.clientId
      ? Promise.all([
        preloadClientRelationalInputsBundle(sbCtx, {
          includeSalaries: true,
          includeOutgoings: true,
          includeOutgNotes: true,
        }).catch(() => null),
        !useRelInputReads
          ? withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanClientSheetId,
            ranges: ["Salaries!A1:JC3", "Salaries!A304:JC353", "Salaries!A4:JC53"],
            valueRenderOption: "FORMATTED_VALUE",
          })).catch(() => null)
          : Promise.resolve(null),
      ]).then(([inputsBundle, sheetSalRes]) => {
        let salRes = sheetSalRes;
        if (useRelInputReads) {
          const salRec = inputsBundle ? reconstructRelationalTabFromBundle(inputsBundle, "Salaries") : null;
          salRes = salRec
            ? {
              data: {
                valueRanges: [
                  { values: sliceRelationalTabValues(salRec, "Salaries", { startRow0: 0, endRow0: 2, startCol0: 0, endCol0: 262, formatted: true }) },
                  { values: sliceRelationalTabValues(salRec, "Salaries", { startRow0: 303, endRow0: 352, startCol0: 0, endCol0: 262, formatted: true }) },
                  { values: sliceRelationalTabValues(salRec, "Salaries", { startRow0: 3, endRow0: 52, startCol0: 0, endCol0: 262, formatted: true }) },
                ],
              },
            }
            : null;
        }
        return { salRes, inputsBundle };
      })
      : withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanClientSheetId,
        ranges: ["Salaries!A1:JC3", "Salaries!A304:JC353", "Salaries!A4:JC53"],
        valueRenderOption: "FORMATTED_VALUE",
      })).catch(() => null),
    useRelReconReads && useRelFinReads && sbCtx?.clientId
      ? preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }).catch(() => null)
      : Promise.resolve(null),
  ]);
  const prefetchedSalRes = salAndInputsPrefetch && Object.prototype.hasOwnProperty.call(salAndInputsPrefetch, "salRes")
    ? salAndInputsPrefetch.salRes
    : salAndInputsPrefetch;
  const prefetchedInputsBundle = salAndInputsPrefetch?.inputsBundle ?? null;

  let cashTabSheetId = 0;
  let rowData = [];
  let taxPaymentMethodRaw = "";
  if (useRelFinReads) {
    const cashRec = finPrefetch?.finGridsRes?.tabs?.Cash;
    const relFyCount = Math.max(
      3,
      Number(finPrefetch?.kiCtx?.fyCount || finPrefetch?.kiCtx?.tki?.fy_count || finPrefetch?.kiCtx?.tki?.fyCalendar?.fyCount || 3) || 3
    );
    const dynamicEndCol0 = Math.min(260, Math.max(36, relFyCount * 12));
    rowData = cashRec
      ? buildFinancialSheetRowData(cashRec, "Cash", {
        startRow0: 0,
        endRow0: 79,
        startCol0: 0,
        endCol0: dynamicEndCol0,
        includeFormulas: true,
      })
      : [];
    const ctxTaxMethod = String(finPrefetch?.kiCtx?.taxPaymentMethod || "").trim();
    if (ctxTaxMethod) {
      taxPaymentMethodRaw = ctxTaxMethod === "Standard" ? "" : ctxTaxMethod;
    } else {
      const rawKeyInfoGrid =
        Array.isArray(finPrefetch?.kiCtx?.clientKeyInfoGrid) && finPrefetch.kiCtx.clientKeyInfoGrid.length > 0
          ? finPrefetch.kiCtx.clientKeyInfoGrid
          : finPrefetch?.finGridsRes?.tabs?.KeyInfo?.values_grid;
      taxPaymentMethodRaw = Array.isArray(rawKeyInfoGrid) ? String(rawKeyInfoGrid?.[9]?.[1] ?? "").trim() : "";
    }
  } else {
    const cashSheet = finPrefetch.data.sheets.find(s => s.properties.title === "Cash") || finPrefetch.data.sheets[0];
    cashTabSheetId = cashSheet?.properties?.sheetId ?? 0;
    rowData = cashSheet?.data?.[0]?.rowData || [];

    const keyInfoSheet = finPrefetch.data.sheets.find(s => s.properties.title === "KeyInfo");
    taxPaymentMethodRaw = String(keyInfoSheet?.data?.[0]?.rowData?.[0]?.values?.[0]?.formattedValue || "").trim();
  }
  const isTransfersMode = taxPaymentMethodRaw.toLowerCase().startsWith("transfer");

  if (rowData.length === 0) {
    throw new Error("Cash tab is empty or not found in client spreadsheet");
  }

  // Row 0: Headers
  const row0 = (rowData[0]?.values || []).map(c => c?.formattedValue || "");

  // Find column indices for prev, target, next months
  let prevColIdx = -1;
  let targetColIdx = -1;
  let nextColIdx = -1;

  for (let c = 1; c < row0.length; c++) {
    const parsed = parseMonthHeader(row0[c]);
    if (parsed) {
      if (parsed.year === prevMonthInfo.year && parsed.month === prevMonthInfo.month) {
        prevColIdx = c;
      }
      if (parsed.year === targetMonthInfo.year && parsed.month === targetMonthInfo.month) {
        targetColIdx = c;
      }
      if (parsed.year === nextMonthInfo.year && parsed.month === nextMonthInfo.month) {
        nextColIdx = c;
      }
    }
  }

  const resolvedTargetMonthKey = `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}`;
  // Never silently show/overwrite FY1 months under an FY4+ header when an explicit targetMonthKey is out of range
  if (targetColIdx === -1) {
    if (targetMonthKey && /^\d{4}-\d{2}$/.test(targetMonthKey)) {
      const err = new Error(`Target month ${resolvedTargetMonthKey} is outside this workspace's Cash horizon.`);
      err.statusCode = 400;
      throw err;
    }
    if (row0.length > 2) {
      targetColIdx = 2;
      prevColIdx = 1;
      nextColIdx = 3 < row0.length ? 3 : -1;
    }
  }
  const shiftYmStr = (ymStr, delta) => {
    const m = /^(\d{4})-(\d{2})$/.exec(String(ymStr || "").trim());
    if (!m) return "";
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + delta, 1));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
  };
  const selectedCols = [
    { colIdx: prevColIdx, colLetter: prevColIdx >= 0 ? colIndexToLetter(prevColIdx + 1) : "", label: row0[prevColIdx] || "Prev Month", monthKey: shiftYmStr(resolvedTargetMonthKey, -1), type: "prev" },
    { colIdx: targetColIdx, colLetter: targetColIdx >= 0 ? colIndexToLetter(targetColIdx + 1) : "", label: row0[targetColIdx] || "Target Month", monthKey: resolvedTargetMonthKey, type: "target" },
    { colIdx: nextColIdx, colLetter: nextColIdx >= 0 ? colIndexToLetter(nextColIdx + 1) : "", label: row0[nextColIdx] || "Next Month", monthKey: shiftYmStr(resolvedTargetMonthKey, 1), type: "next" },
  ].filter(c => c.colIdx >= 0);

  // 3. Find Difference row boundary (Row 1 down to Difference row)
  let differenceRowIndex = -1;
  for (let r = 1; r < rowData.length; r++) {
    const label = String(rowData[r]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
    if (label === "difference") {
      differenceRowIndex = r;
      break;
    }
  }

  // If difference row not explicitly found, default to row 36 (row 37 1-indexed)
  if (differenceRowIndex === -1) {
    differenceRowIndex = Math.min(36, rowData.length - 1);
  }

  // Pre-scan row labels to locate adjustment rows dynamically across different client layouts
  let incomingCashAdjRow = 7;
  let otherAdjustmentsRow = 30;
  let salariesAdjRow = 9;
  let dividendsAdjRow = 11;
  let contractorsAdjRow = 13;
  let directCostsAdjRow = 15;
  let otherExpensesAdjRow = 17;
  let corpTaxAdjRow = 20;
  let vatAdjRow = 22;
  let nonOpIncomeAdjRow = 25;
  let nonOpExpensesAdjRow = 27;

  // Only scan Table 1 (up to differenceRowIndex) so Table 2 rows (44..79, which repeat
  // identical adjustment labels) never overwrite Table 1 targetAdjustmentRow pointers.
  for (let r = 0; r <= differenceRowIndex; r++) {
    const lbl = String(rowData[r]?.values?.[0]?.formattedValue || "").toLowerCase().trim();
    const sheetNum = r + 1;
    if (lbl.includes("other adjustment")) otherAdjustmentsRow = sheetNum;
    else if ((lbl.includes("cash incoming") || lbl.includes("incoming cash")) && lbl.includes("adjustment")) incomingCashAdjRow = sheetNum;
    else if (lbl.includes("salaries adjustment")) salariesAdjRow = sheetNum;
    else if (lbl.includes("dividends as salary adjustment")) dividendsAdjRow = sheetNum;
    else if (lbl.includes("contractors adjustment")) contractorsAdjRow = sheetNum;
    else if (lbl.includes("direct costs adjustment")) directCostsAdjRow = sheetNum;
    else if (lbl.includes("other expenses adjustment")) otherExpensesAdjRow = sheetNum;
    else if (lbl.includes("corporation tax adjustment")) corpTaxAdjRow = sheetNum;
    else if (lbl.includes("vat adjustment")) vatAdjRow = sheetNum;
    else if (lbl.includes("non-operating income adjustment")) nonOpIncomeAdjRow = sheetNum;
    else if (lbl.includes("non-operating expense") && lbl.includes("adjustment")) nonOpExpensesAdjRow = sheetNum;
  }
  let closingBalanceRowNum = null;
  for (let r = 1; r <= differenceRowIndex; r++) {
    const lbl = String(rowData[r]?.values?.[0]?.formattedValue || "").toLowerCase().trim();
    if (lbl === "closing balance") {
      closingBalanceRowNum = r + 1;
      break;
    }
  }

  // Build top section matrix (down to differenceRowIndex, excluding pipeline row)
  const rows = [];
  for (let rIdx = 1; rIdx <= differenceRowIndex; rIdx++) {
    const rowValues = rowData[rIdx]?.values || [];
    const labelCell = rowValues[0];
    const labelText = String(labelCell?.formattedValue || "").trim();

    // Check if adjustment row
    const lowerLabel = labelText.toLowerCase();

    // Exclude "Excluding pipeline" row entirely
    if (lowerLabel.includes("excluding pipeline")) {
      continue;
    }

    // Exclude non-numeric Row 23 VAT quarter indicator row (displays "VAT" text in VAT-quarter months)
    const isVatIndicatorRow =
      lowerLabel === "vat" &&
      (
        (rIdx === 22 && !selectedCols.some(col => typeof rowValues[col.colIdx]?.effectiveValue?.numberValue === "number")) ||
        selectedCols.some(col => String(rowValues[col.colIdx]?.formattedValue || "").trim().toLowerCase() === "vat")
      );
    if (isVatIndicatorRow) {
      continue;
    }

    const isAdjustmentRow = lowerLabel.includes("adjustment");

    // Check if non-adjustment mapped row
    const isConfirmedCash = lowerLabel.includes("confirmed cash incoming");
    const isSalaries = lowerLabel === "salaries outgoing" || lowerLabel.includes("salaries outgoing");
    const isDividends = lowerLabel.includes("dividends as salary") && !lowerLabel.includes("adjustment");
    const isContractors = lowerLabel.includes("contractors outgoing");
    const isDirectCosts = lowerLabel.includes("direct costs outgoing");
    const isOtherExpenses = lowerLabel.includes("other expenses outgoing");
    const isCorpTax = lowerLabel.includes("corporation tax") && !lowerLabel.includes("adjustment");
    const isVat = (lowerLabel === "vat" || lowerLabel.startsWith("vat ") || lowerLabel.includes(" vat")) && !lowerLabel.includes("adjustment");
    const isNonOpIncome = lowerLabel.includes("non-operating income") && !lowerLabel.includes("adjustment");
    const isNonOpExpenses = lowerLabel.includes("non-operating expense") && !lowerLabel.includes("adjustment");
    const isOtherCashMovements = lowerLabel.includes("other cash movement") && !lowerLabel.includes("adjustment");

    let mappedItemType = null;
    let targetAdjustmentRow = null;
    if (isConfirmedCash) {
      mappedItemType = "confirmed_cash";
      targetAdjustmentRow = incomingCashAdjRow; // Incoming cash adjustment row (row 7)
    } else if (isSalaries) {
      mappedItemType = "salaries";
      targetAdjustmentRow = salariesAdjRow; // Salaries adjustment
    } else if (isDividends) {
      mappedItemType = "dividends";
      targetAdjustmentRow = dividendsAdjRow; // Dividends as salary adjustment
    } else if (isContractors) {
      mappedItemType = "contractors";
      targetAdjustmentRow = contractorsAdjRow; // Contractors adjustment
    } else if (isDirectCosts) {
      mappedItemType = "direct_costs";
      targetAdjustmentRow = directCostsAdjRow; // Direct costs adjustment
    } else if (isOtherExpenses) {
      mappedItemType = "other_expenses";
      targetAdjustmentRow = otherExpensesAdjRow; // Other expenses adjustment
    } else if (isCorpTax) {
      mappedItemType = "corporation_tax";
      targetAdjustmentRow = corpTaxAdjRow; // Corporation tax adjustment
    } else if (isVat) {
      mappedItemType = "vat";
      targetAdjustmentRow = vatAdjRow; // VAT adjustment
    } else if (isNonOpIncome) {
      mappedItemType = "non_operating_income";
      targetAdjustmentRow = nonOpIncomeAdjRow; // Non-operating income adjustment
    } else if (isNonOpExpenses) {
      mappedItemType = "non_operating_expenses";
      targetAdjustmentRow = nonOpExpensesAdjRow; // Non-operating expenses adjustment
    } else if (isOtherCashMovements) {
      mappedItemType = "other_cash_movements";
      targetAdjustmentRow = otherAdjustmentsRow; // Other adjustments (row 30)
    }

    const rowKey = reconRowNumToKey_(rIdx + 1);
    const parsedCells = selectedCols.map(col => {
      const cell = rowValues[col.colIdx];
      if (!cell) {
        return {
          v: "",
          sheetRow: rIdx + 1,
          rowKey,
          colLetter: col.colLetter,
          colIdx: col.colIdx,
          isResolved: false,
          hasFormula: false,
          reconMatchedTargetAmount: null,
          isReconTransferFormula: false,
          isLinkedNextOffset: false,
          isClosingSubtracted: false,
        };
      }

      const fmt = cell.effectiveFormat || {};
      const bg = colorToCss(fmt.backgroundColor);
      const isResolved = isGreenShaded(fmt.backgroundColor);
      const tf = fmt.textFormat || {};
      const align = fmt.horizontalAlignment ? fmt.horizontalAlignment.toLowerCase() : null;

      const rawVal = cell.userEnteredValue?.formulaValue ??
        cell.userEnteredValue?.numberValue ??
        cell.userEnteredValue?.stringValue ??
        null;

      const rawFormulaStr = typeof rawVal === "string" ? rawVal.replace(/^['’]=/, "=").trim() : "";
      const hasFormula = rawFormulaStr.startsWith("=");
      const reconAmtMatch = hasFormula
        ? rawFormulaStr.match(/^=\s*(-?\d+(?:\.\d+)?)\s*-\s*(?:\$?[A-Z]{1,2}\$?\d+|SUM\([^)]+\)|\([^)]+\))$/i)
        : null;
      const reconMatchedTargetAmount = reconAmtMatch ? parseFloat(reconAmtMatch[1]) : null;
      const isReconTransferFormula = hasFormula && /^=\s*(-?\d+(?:\.\d+)?)\s*-\s*(?:SUM\(|\()/i.test(rawFormulaStr);
      const isLinkedNextOffset = hasFormula && /^=\s*-\s*\$?[A-Z]{1,2}\$?\d+$/i.test(rawFormulaStr);
      const isClosingSubtracted = Boolean(
        hasFormula &&
        closingBalanceRowNum &&
        col.colLetter &&
        rawFormulaStr.toUpperCase().includes(`-${col.colLetter.toUpperCase()}${closingBalanceRowNum}`)
      );

      const numVal = (typeof cell.effectiveValue?.numberValue === "number")
        ? cell.effectiveValue.numberValue
        : (typeof cell.userEnteredValue?.numberValue === "number" ? cell.userEnteredValue.numberValue : null);

      return {
        v: numVal !== null ? formatGBP(numVal) : (cell.formattedValue ?? ""),
        numVal,
        rawVal,
        hasFormula,
        reconMatchedTargetAmount,
        isReconTransferFormula,
        isLinkedNextOffset,
        isClosingSubtracted,
        note: cell.note || "",
        bg,
        isResolved,
        b: tf.bold || false,
        i: tf.italic || false,
        c: colorToCss(tf.foregroundColor),
        a: align,
        bt: borderToCss(fmt.borders?.top),
        bb: borderToCss(fmt.borders?.bottom),
        sheetRow: rIdx + 1,
        rowKey,
        colLetter: col.colLetter,
        colIdx: col.colIdx,
      };
    });

    const isHeaderRow = rIdx === 0;
    const isDifferenceRow = rIdx === differenceRowIndex;

    rows.push({
      sheetRow: rIdx + 1,
      rowKey,
      rIdx,
      label: labelText,
      isHeaderRow,
      isDifferenceRow,
      isAdjustmentRow,
      mappedItemType,
      targetAdjustmentRow,
      targetAdjustmentRowKey: targetAdjustmentRow ? reconRowNumToKey_(targetAdjustmentRow) : null,
      cells: parsedCells
    });
  }

  // 4. Fetch Recon Sheet Actuals, Full Transactions, Comparisons & Breakdowns
  let reconActuals = null;
  let reconError = null;
  let availableReconTabs = [];
  let bankTransactions = [];
  let cashflowComparisons = [];
  let revenueBreakdown = { bankItems: [], pulseInvoices: [] };
  let contractorsBreakdown = { bankItems: [], pulseContractors: [] };
  let directCostsBreakdown = { bankItems: [], pulseDirectCosts: [] };
  let unreconciledItems = [];
  let plAdds = [];
  let plAccountOptions = [];
  let trackedBankAccounts = [];
  let trackedNonCashBankAccounts = [];
  let hasTargetTab = false;
  let canAutoCreateTab = false;
  let da1Platform = "Xero";
  let isReconciledComplete = false;

  const reconBundle = useRelReconReads ? (prefetchedReconData?._relationalBundle || null) : null;
  const useSqlReconData = Boolean(useRelReconReads && reconBundle);
  const canReadRecon = useRelReconReads ? Boolean(cleanReconSheetId || reconBundle) : Boolean(hasRealReconSheetId);

  if (canReadRecon) {
    try {
      if (useRelReconReads) {
        if (prefetchedReconData?._error) throw prefetchedReconData._error;
        if (!reconBundle) {
          throw new Error("Reconciliation bundle not found in relational database");
        }
        availableReconTabs = getAvailableReconTabsFromBundle(reconBundle);
        hasTargetTab = availableReconTabs.includes(reconTabName);
        canAutoCreateTab =
          availableReconTabs.includes("Template") ||
          Boolean(reconBundle?.config?.template_meta?.values_grid?.length);
      } else {
        const prefetchedReconMeta = prefetchedReconData?.metaRes || null;
        if (prefetchedReconMeta?._error) throw prefetchedReconMeta._error;
        const reconMeta = prefetchedReconMeta || await withRetry(() => sheets.spreadsheets.get({
          spreadsheetId: cleanReconSheetId,
          fields: "sheets.properties.title"
        }));
        availableReconTabs = (reconMeta.data.sheets || []).map(s => s.properties.title);
        hasTargetTab = availableReconTabs.includes(reconTabName);
        canAutoCreateTab = availableReconTabs.includes("Template");
      }

      if (!hasTargetTab) {
        reconError = `Reconciliation period '${reconTabName}' not found (available periods: ${availableReconTabs.filter(t => /^\d{4}$/.test(t)).join(", ") || "none"}). Click 'Create period' to auto-provision.`;
      } else {
        let reconTabRec = null;
        /** @type {Record<string, any> | null} */
        let reconHydrationMeta = null;
        let vRanges = [];
        if (useSqlReconData) {
          reconTabRec = reconstructRelationalReconTabFromBundle(reconBundle, reconTabName);
          if (reconTabRec?.values_grid && useRelFinReads) {
            try {
              reconHydrationMeta = {};
              hydrateLiveReconPeriodGrid({
                monthKey: reconTabName,
                valuesGrid: reconTabRec.values_grid,
                cashValuesGrid: finPrefetch?.finGridsRes?.tabs?.Cash?.values_grid || [],
                salariesRollups:
                  prefetchedInputsBundle?.rollups?._salariesRollups ||
                  prefetchedInputsBundle?.nbRecord?.salaries_rollups ||
                  null,
                jobsBundle: prefetchedJobsBundle,
                inputsBundle: prefetchedInputsBundle,
                tenantKeyInfo: finPrefetch?.kiCtx?.tki || null,
                periodItems: reconBundle.itemsByMonth?.get(reconTabName) || [],
                outMeta: reconHydrationMeta,
              });
            } catch (hydrateErr) {
              console.warn(`[cashflowReconService] Live relational recon hydration warning (${clientName}/${reconTabName}):`, hydrateErr?.message);
            }
          }
          const maxReconRow0 = Math.max(1499, (reconTabRec?.values_grid?.length || 0) - 1);
          const maxRevEndRow0 = Math.max(103, (reconHydrationMeta?.uncappedPulseBreakdowns?.revenue?.length || 0) + 4);
          const maxDcEndRow0 = Math.max(87, (reconHydrationMeta?.uncappedPulseBreakdowns?.directCosts?.length || 0) + 48);
          const reconKiRec = reconstructRelationalReconTabFromBundle(reconBundle, "KeyInfo");
          vRanges = [
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 2, endRow0: 15, startCol0: 20, endCol0: 23, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 2, endRow0: maxReconRow0, startCol0: 0, endCol0: 16, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 19, endRow0: 64, startCol0: 20, endCol0: 23, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 3, endRow0: maxRevEndRow0, startCol0: 25, endCol0: 43, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 3, endRow0: 43, startCol0: 45, endCol0: 63, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 47, endRow0: maxDcEndRow0, startCol0: 45, endCol0: 62, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 3, endRow0: maxReconRow0, startCol0: 81, endCol0: 91, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 2, endRow0: maxReconRow0, startCol0: 103, endCol0: 104, formatted: true }) },
            { values: sliceReconTabValues(reconKiRec, "KeyInfo", { startRow0: 11, endRow0: 20, startCol0: 7, endCol0: 7, formatted: true }) },
            { values: sliceReconTabValues(reconKiRec, "KeyInfo", { startRow0: 22, endRow0: 27, startCol0: 7, endCol0: 8, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 0, endRow0: 0, startCol0: 104, endCol0: 104, formatted: true }) },
            { values: sliceReconTabValues(reconTabRec, reconTabName, { startRow0: 0, endRow0: 1, startCol0: 95, endCol0: 95, formatted: true }) },
          ];
        } else {
          // Fetch all sections in a single batchGet
          const rangesToFetch = [
            `'${reconTabName}'!U3:X16`,    // [0] Totals (categories U3:X16, excludes U17 Total)
            `'${reconTabName}'!A3:Q200`,   // [1] Bank transactions
            `'${reconTabName}'!U20:X65`,   // [2] Comparisons (includes U59 Non-operating income, U62 Non-operating expenses)
            `'${reconTabName}'!Z4:AR104`,  // [3] Revenue breakdown
            `'${reconTabName}'!AT4:BL44`,  // [4] Contractors breakdown
            `'${reconTabName}'!AT48:BK88`, // [5] Direct costs breakdown
            `'${reconTabName}'!CD4:CN60`,  // [6] Unreconciled items
            `'${reconTabName}'!CZ3:DA60`,  // [7] P&L Adds by account & categories
            `'KeyInfo'!H12:H21`,           // [8] Tracked bank accounts (cash, max 10 rows 12-21)
            `'KeyInfo'!H23:I28`,           // [9] Tracked non-cash bank accounts (P&L additions, max 6 rows 23-28)
            `'${reconTabName}'!DA1`,       // [10] Accounting platform toggle (Xero / Quickbooks)
            `'${reconTabName}'!CR1:CR2`    // [11] Month ready & checkbox gate
          ];

          const prefetchedReconBatchRes = prefetchedReconData?.batchRes || null;
          const reconBatchRes = prefetchedReconBatchRes && !prefetchedReconBatchRes._error
            ? prefetchedReconBatchRes
            : await withRetry(() => sheets.spreadsheets.values.batchGet({
              spreadsheetId: cleanReconSheetId,
              ranges: rangesToFetch,
              valueRenderOption: "FORMATTED_VALUE"
            }));
          vRanges = reconBatchRes.data.valueRanges || [];
        }

        const plCompRes = prefetchedPlCompRes || (
          useRelCompReads && sbCtx?.clientId
            ? await loadPersistedOrEvaluateMasterComparisonTab(sbCtx, "PLComp")
              .then((plCompGrid) => ({
                _plCompGrid: plCompGrid,
                data: {
                  valueRanges: [
                    { values: slicePlCompColE_(plCompGrid, 88, 595) },
                    { values: slicePlCompColE_(plCompGrid, 29, 48) },
                  ],
                },
              }))
              .catch(() => null)
            : cleanMasterSheetId && sheets
              ? await withRetry(() => sheets.spreadsheets.values.batchGet({
                spreadsheetId: cleanMasterSheetId,
                ranges: ["PLComp!E89:E596", "PLComp!E30:E49", "PLComp!B180:B229", "KeyInfo!AW2:AW"],
                valueRenderOption: "FORMATTED_VALUE"
              })).catch(() => null)
              : null
        );

        const activePlCompCategories = plCompRes?.data?.valueRanges
          ? extractActivePlCompCategories(
            plCompRes.data.valueRanges[0]?.values || [],
            plCompRes.data.valueRanges[1]?.values || []
          )
          : [];

        // Parse [11] CR1:CR2 Month ready & complete gate
        const cr2Raw = vRanges[11]?.values?.[1]?.[0];
        isReconciledComplete = Boolean(cr2Raw === true || String(cr2Raw || "").trim().toUpperCase() === "TRUE");

        // Parse [10] DA1 Accounting platform toggle (Xero / Quickbooks)
        const da1PlatformRaw = String(vRanges[10]?.values?.[0]?.[0] || "").trim();
        da1Platform = da1PlatformRaw.toLowerCase().includes("quick") ? "Quickbooks" : "Xero";

        // Parse [8] Tracked Bank Accounts from KeyInfo!H12:H21 early (prefer canonical tenant_key_info when present;
        // in legacy grid mode, fall back to Client Sheet KeyInfo!H12:H21 if Recon Sheet KeyInfo is blank/#REF!)
        const tkiRecord = finPrefetch?.kiCtx?.tki || null;
        const reconBankMeta = reconBundle?.config?.bank_accounts_meta || null;
        const rawAccounts = vRanges[8]?.values || [];
        if (Array.isArray(tkiRecord?.tracked_bank_accounts) && tkiRecord.tracked_bank_accounts.length > 0) {
          trackedBankAccounts = tkiRecord.tracked_bank_accounts
            .map(a => String(a || "").trim())
            .filter(acc => acc && !acc.toLowerCase().includes("non-cash") && !acc.endsWith(":"));
        } else if (Array.isArray(reconBankMeta?.cashDetails) && reconBankMeta.cashDetails.length > 0) {
          trackedBankAccounts = reconBankMeta.cashDetails
            .map(a => String(a?.name || "").trim())
            .filter(acc => acc && !acc.toLowerCase().includes("non-cash") && !acc.endsWith(":"));
        } else {
          trackedBankAccounts = rawAccounts
            .map(r => String(r[0] || "").trim())
            .filter(acc => acc && !acc.toLowerCase().includes("non-cash") && !acc.endsWith(":"));
        }

        // Parse [9] Tracked Non-Cash Bank Accounts from KeyInfo!H23:I28 (prefer canonical tenant_key_info when present)
        const rawNonCashAccounts = vRanges[9]?.values || [];
        if (Array.isArray(tkiRecord?.tracked_non_cash_accounts)) {
          trackedNonCashBankAccounts = tkiRecord.tracked_non_cash_accounts
            .map(a => ({
              name: String(a?.name || "").trim(),
              id: String(a?.id || "").trim()
            }))
            .filter(a => a.name && !a.name.toLowerCase().includes("non-cash bank accounts") && !a.name.endsWith(":"));
        } else {
          trackedNonCashBankAccounts = rawNonCashAccounts
            .map(r => ({
              name: String(r[0] || "").trim(),
              id: String(r[1] || "").trim()
            }))
            .filter(a => a.name && !a.name.toLowerCase().includes("non-cash bank accounts") && !a.name.endsWith(":"));
        }

        if (
          !tkiRecord &&
          trackedBankAccounts.length === 0 &&
          trackedNonCashBankAccounts.length === 0 &&
          cleanClientSheetId &&
          !String(cleanClientSheetId).startsWith("sb-") &&
          sheets
        ) {
          const clientKiFallback = await withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanClientSheetId,
            ranges: ["KeyInfo!H12:H21", "KeyInfo!H23:I28"],
            valueRenderOption: "FORMATTED_VALUE"
          })).catch(() => null);
          const fbRanges = clientKiFallback?.data?.valueRanges || [];
          trackedBankAccounts = (fbRanges[0]?.values || [])
            .map(r => String(r[0] || "").trim())
            .filter(acc => acc && !acc.toLowerCase().includes("non-cash") && !acc.endsWith(":"));
          trackedNonCashBankAccounts = (fbRanges[1]?.values || [])
            .map(r => ({
              name: String(r[0] || "").trim(),
              id: String(r[1] || "").trim()
            }))
            .filter(a => a.name && !a.name.toLowerCase().includes("non-cash bank accounts") && !a.name.endsWith(":"));
        }

        // Parse [0] U3:X16 Totals
        const rawReconRows = vRanges[0]?.values || [];
        let revenue = 0, salaries = 0, dividends = 0, contractors = 0, directCosts = 0, outgoings = 0, vat = 0, corpTax = 0, transfer = 0, nonOperatingIncome = 0, nonOperatingExpenses = 0, other = 0;

        rawReconRows.forEach(r => {
          const label = String(r[0] || "").trim().toLowerCase();
          if (!label || label === "total") return;
          const val = parseNumeric(r[3]); // Column X (Total)
          if (label.includes("non-operating income")) nonOperatingIncome += val;
          else if (label.includes("non-operating expense")) nonOperatingExpenses += val;
          else if (label.includes("revenue")) revenue += val;
          else if (label.includes("salaries") || label.includes("salary") || label.includes("paye") || label.includes("pension")) salaries += val;
          else if (label.includes("dividend")) dividends += val;
          else if (label.includes("contractor")) contractors += val;
          else if (label.includes("direct cost")) directCosts += val;
          else if (label.includes("outgoing")) outgoings += val;
          else if (label.includes("transfer")) transfer += val;
          else if (label.includes("vat")) vat += val;
          else if (label.includes("corp") || label.includes("corporation tax") || (label.includes("tax") && !label.includes("vat"))) corpTax += val;
          else if (label === "other" || (label.includes("other") && !label.includes("outgoing") && !label.includes("expense"))) other += val;
        });

        reconActuals = {
          revenue,
          salaries,
          dividends,
          contractors,
          directCosts,
          outgoings,
          vat,
          corpTax,
          transfer,
          nonOperatingIncome,
          nonOperatingExpenses,
          other,
          tabName: reconTabName
        };

        // Fetch row background colors for B3:B200 to detect newly imported transactions
        const rawTxRows = vRanges[1]?.values || [];
        let txColorData = [];
        if (useSqlReconData && reconTabRec) {
          const bgColors = reconTabRec.notes_grid?.__bg_colors || {};
          const isNewRow0Set = new Set();
          for (const it of reconBundle.itemsByMonth?.get(reconTabName) || []) {
            if (it?.item_type === "reconciled" && it?.is_new) {
              isNewRow0Set.add(Number(it.row_index) - 1);
            }
          }
          txColorData = rawTxRows.map((_, i) => {
            const r0 = i + 2;
            const bgColor = bgColors[`${r0}:1`] || (isNewRow0Set.has(r0) ? RESOLVED_GREEN_RGB : null);
            return bgColor
              ? { values: [{ effectiveFormat: { backgroundColor: bgColor } }] }
              : { values: [{}] };
          });
        } else if (hasRealReconSheetId && sheets) {
          try {
            const colorResp = await withRetry(() => sheets.spreadsheets.get({
              spreadsheetId: cleanReconSheetId,
              ranges: [`'${reconTabName}'!B3:B200`],
              fields: "sheets.data.rowData.values.effectiveFormat.backgroundColor"
            }));
            txColorData = colorResp.data.sheets?.[0]?.data?.[0]?.rowData || [];
          } catch (colorErr) {
            console.warn("Could not fetch bank transaction row colors:", colorErr.message);
          }
        }

        const sqlRecItemByRow = new Map();
        const sqlUnrecItemByRow = new Map();
        if (useSqlReconData) {
          for (const it of reconBundle.itemsByMonth?.get(reconTabName) || []) {
            const rn = Number(it?.row_index) || 0;
            if (it?.item_type === "reconciled") sqlRecItemByRow.set(rn, it);
            else if (it?.item_type === "unreconciled") sqlUnrecItemByRow.set(rn, it);
          }
        }
        // Parse [1] Bank Transactions A3:Q200
        bankTransactions = rawTxRows.map((r, i) => {
          const date = r[1] || r[0] || "";
          let accountName = String(r[2] || "").trim(); // Column C
          const payee = r[3] || r[4] || "";
          const particulars = r[4] || "";
          const ref = r[6] || r[5] || "";
          const outAmt = r[8] || "";
          const inAmt = r[9] || "";
          const category = r[16] || "";

          // Check if row has light green fill indicating a newly imported item
          const bgRgb = txColorData[i]?.values?.[0]?.effectiveFormat?.backgroundColor;
          const isNew = isGreenShaded(bgRgb);

          // Fallback heuristic: If accountName is empty in Column C, infer from trackedBankAccounts
          if (!accountName && trackedBankAccounts.length > 0) {
            const combined = `${payee} ${particulars} ${ref}`.toLowerCase();
            const matched = trackedBankAccounts.find(acc => combined.includes(acc.toLowerCase()));
            if (matched) {
              accountName = matched;
            } else if (trackedBankAccounts.length === 1) {
              accountName = trackedBankAccounts[0];
            } else {
              const primary = trackedBankAccounts.find(acc => acc.toLowerCase().includes("primary"));
              accountName = primary || trackedBankAccounts[0];
            }
          }

          // Safe exclusion of internal pot transfers within the same bank account:
          // The transfers setting works with EXTERNAL bank accounts. ALL pot transfers within the same bank account are excluded.
          const isSubPot = accountName && (
            payee.toLowerCase().startsWith(accountName.toLowerCase() + ":") ||
            particulars.toLowerCase().startsWith(accountName.toLowerCase() + ":") ||
            (accountName.includes(" ") && (payee.toLowerCase().startsWith(accountName.toLowerCase() + " - ") || particulars.toLowerCase().startsWith(accountName.toLowerCase() + " - ")))
          );
          if (isSubPot) {
            return null;
          }

          const sqlRecIt = sqlRecItemByRow.get(i + 3) || null;
          return {
            rowNum: i + 3,
            ...(sqlRecIt?.id ? { bankReconItemId: sqlRecIt.id } : {}),
            ...(Array.isArray(sqlRecIt?.splits) && sqlRecIt.splits.length > 0 ? { splits: sqlRecIt.splits } : {}),
            date,
            accountName,
            payee,
            particulars,
            reference: ref,
            outAmount: outAmt,
            inAmount: inAmt,
            category: category.trim(),
            isReconciled: true,
            isNew,
            source: "recon_sheet"
          };
        }).filter(t => t && (t.date || t.payee || t.outAmount || t.inAmount));

        // Parse [2] Comparisons from U3:X16 (Categories) + U20:X50 (Forecasts)
        const rawCompRows = vRanges[2]?.values || [];

        const isFormulaError = (val) => {
          if (val == null) return false;
          const s = String(val).trim();
          return s.startsWith("#") || s === "—";
        };

        const mapCategoryToForecast = (catName, compRows) => {
          const norm = catName.toLowerCase().trim();
          const hasPayrollRow = (compRows || []).some(cr => String(cr[0] || "").toLowerCase().includes("payroll") || String(cr[1] || "").toLowerCase().includes("payroll"));

          for (let i = 0; i < compRows.length; i++) {
            const row = compRows[i];
            const rLabel = String(row[0] || "").trim().toLowerCase();
            const rSub = String(row[1] || "").trim().toLowerCase();
            let matches = false;
            if (norm === "revenue" && rLabel.includes("revenue")) matches = true;
            else if (norm === "contractors" && rLabel.includes("contractor")) matches = true;
            else if (norm === "direct costs" && rLabel.includes("direct cost")) matches = true;
            else if (norm === "dividends" && rLabel.includes("dividend")) matches = true;
            else if (norm === "salaries") {
              if (rSub.includes("payroll") || rLabel.includes("payroll")) matches = true;
              else if (!hasPayrollRow && rLabel.includes("salar") && !rSub) matches = true;
            }
            else if (norm === "paye" && (rSub.includes("paye") || rLabel.includes("paye"))) matches = true;
            else if (norm === "pension" && (rSub.includes("pension") || rLabel.includes("pension"))) matches = true;
            else if (norm === "outgoings" && (rLabel.includes("other exp") || rLabel.includes("outgoing") || rLabel.includes("overhead"))) matches = true;
            else if (norm === "corp tax" && (rLabel.includes("corp") || rLabel.includes("tax"))) matches = true;
            else if (norm === "vat" && rLabel.includes("vat")) matches = true;
            else if (norm.includes("non-operating income") && rLabel.includes("non-operating income")) matches = true;
            else if (norm.includes("non-operating expense") && rLabel.includes("non-operating expense")) matches = true;
            else if (norm === "other" && (rLabel === "other" || rSub === "other" || (rLabel.includes("other") && !rLabel.includes("other exp")))) matches = true;

            if (matches && row[2]) {
              const forecastVal = String(row[2]).trim();
              const diffVal = (i + 1 < compRows.length && !compRows[i + 1][0] && !compRows[i + 1][1]) ? String(compRows[i + 1][3] || "").trim() : "";
              return { cashflow: forecastVal, diff: diffVal };
            }
          }
          return { cashflow: "£0.00", diff: "£0.00" };
        };

        const canonicalCategories = [
          "Revenue", "Outgoings", "Contractors", "Direct costs", "Dividends",
          "Salaries", "PAYE", "Pension", "Transfer", "Corp tax", "VAT",
          "Non-operating income", "Non-operating expenses", "Other"
        ];

        // Map categories from rawReconRows (U3:X16), falling back to canonical list if sheet range empty
        const sourceRows = (rawReconRows && rawReconRows.length > 0)
          ? rawReconRows
          : canonicalCategories.map(c => [c, "£0.00", "£0.00", "£0.00"]);

        cashflowComparisons = sourceRows.map(r => {
          const catLabel = String(r[0] || "").trim();
          if (!catLabel || isFormulaError(catLabel) || catLabel.toLowerCase() === "total") return null;
          const outVal = String(r[1] || "").trim();
          const inVal = String(r[2] || "").trim();
          const netVal = String(r[3] || "").trim();
          const forecast = mapCategoryToForecast(catLabel, rawCompRows);
          return {
            label: catLabel,
            outAmount: outVal,
            inAmount: inVal,
            bankRecon: netVal || "£0.00",
            cashflow: forecast.cashflow,
            diff: forecast.diff
          };
        }).filter(Boolean);

        // Parse [3] Revenue Breakdown Z4:AR60
        const rawRevRows = vRanges[3]?.values || [];
        const revBank = [];
        const revPulse = [];
        rawRevRows.slice(1).forEach((r, i) => {
          // Left: Bank side Z:AG
          const hasBankData = (r[0] || r[4] || r[5]) && !isFormulaError(r[0]) && !isFormulaError(r[1]) && !isFormulaError(r[4]) && !isFormulaError(r[5]);
          if (hasBankData) {
            revBank.push({
              rowNum: i + 5,
              date: r[0] || "",
              payee: r[1] || "",
              particulars: r[2] || "",
              ref: r[3] || "",
              outAmt: r[4] || "",
              inAmt: r[5] || "",
              matched: r[6] || "",
              manual: r[7] || ""
            });
          }
          // Right: Pulse side AI:AR
          const hasPulseData = (r[9] || r[10] || r[13]) && !isFormulaError(r[9]) && !isFormulaError(r[10]) && !isFormulaError(r[13]);
          if (hasPulseData) {
            const invMeta = reconHydrationMeta?.invoiceRows?.[i] || null;
            revPulse.push({
              rowNum: i + 5,
              client: r[9] || "",
              job: r[10] || "",
              type: r[11] || "",
              ref: r[12] || "",
              amount: r[13] || "",
              expDate: r[14] || "",
              status: r[15] || "",
              matchedRow: r[16] || "",
              pulseId: String(r[16] || "").trim(),
              matched: r[17] || "",
              manual: r[18] || "",
              invoiceUuid: invMeta?.invoiceUuid || null,
              jobUuid: invMeta?.jobUuid || null,
              sendDate: invMeta?.sendDate || "",
              daysToPay: invMeta?.daysToPay ?? null,
              isEditableTiming: Boolean(invMeta?.isEditableTiming),
            });
          }
        });
        revenueBreakdown = { bankItems: revBank, pulseInvoices: revPulse };

        // Parse [4] Contractors Breakdown AT4:BL40
        const rawContrRows = vRanges[4]?.values || [];
        const contrBank = [];
        const contrPulse = [];
        rawContrRows.slice(1).forEach((r, i) => {
          const hasBankData = (r[0] || r[4] || r[5]) && !isFormulaError(r[0]) && !isFormulaError(r[1]) && !isFormulaError(r[4]) && !isFormulaError(r[5]);
          if (hasBankData) {
            contrBank.push({
              rowNum: i + 5,
              date: r[0] || "",
              payee: r[1] || "",
              particulars: r[2] || "",
              ref: r[3] || "",
              outAmt: r[4] || "",
              inAmt: r[5] || "",
              matched: r[6] || "",
              manual: r[7] || ""
            });
          }
          const hasPulseData = (r[9] || r[10] || r[11] || r[13]) && !isFormulaError(r[9]) && !isFormulaError(r[10]) && !isFormulaError(r[13]);
          if (hasPulseData) {
            const meta = reconHydrationMeta?.contractorRows?.[i] || null;
            const rawDesc = r[11] || meta?.description || "";
            const parsedContr = parseContractorDescription(rawDesc);
            const vendor = meta?.vendor || parsedContr.vendorName || "";
            contrPulse.push({
              rowNum: i + 5,
              client: r[9] || "",
              job: r[10] || "",
              vendor,
              description: rawDesc,
              ref: r[12] || "",
              amount: r[13] || "",
              payDate: r[14] || "",
              status: r[15] || "",
              matchedRow: r[16] || "",
              pulseId: String(r[16] || "").trim(),
              matched: r[17] || "",
              manual: r[18] || ""
            });
          }
        });
        const overflowContractors = reconHydrationMeta?.uncappedPulseBreakdowns?.contractors || [];
        if (overflowContractors.length > 40) {
          for (let i = 40; i < overflowContractors.length; i++) {
            const cRow = overflowContractors[i] || [];
            const meta = reconHydrationMeta?.contractorRows?.[i] || null;
            const rawDesc = String(cRow[2] || meta?.description || "");
            const parsedContr = parseContractorDescription(rawDesc);
            contrPulse.push({
              rowNum: i + 5,
              client: String(cRow[0] || ""),
              job: String(cRow[1] || ""),
              vendor: meta?.vendor || parsedContr.vendorName || "",
              description: rawDesc,
              ref: String(cRow[3] || ""),
              amount: cRow[4] ?? "",
              payDate: cRow[5] ?? "",
              status: String(cRow[6] || ""),
              matchedRow: "",
              pulseId: "",
              matched: "",
              manual: "",
            });
          }
        }
        contractorsBreakdown = { bankItems: contrBank, pulseContractors: contrPulse };

        // Parse [5] Direct Costs Breakdown AT48:BK75
        const rawDcRows = vRanges[5]?.values || [];
        const dcBank = [];
        const dcPulse = [];
        rawDcRows.slice(1).forEach((r, i) => {
          const hasBankData = (r[0] || r[4] || r[5]) && !isFormulaError(r[0]) && !isFormulaError(r[1]) && !isFormulaError(r[4]) && !isFormulaError(r[5]);
          if (hasBankData) {
            dcBank.push({
              rowNum: i + 49,
              date: r[0] || "",
              payee: r[1] || "",
              particulars: r[2] || "",
              ref: r[3] || "",
              outAmt: r[4] || "",
              inAmt: r[5] || "",
              matched: r[6] || "",
              manual: r[7] || ""
            });
          }
          const hasPulseData = (r[9] || r[10] || r[11] || r[13]) && !isFormulaError(r[9]) && !isFormulaError(r[10]) && !isFormulaError(r[13]);
          if (hasPulseData) {
            const meta = reconHydrationMeta?.directCostRows?.[i] || null;
            const rawDesc = r[11] || meta?.description || "";
            const parsedDc = parseContractorDescription(rawDesc);
            const rawRef = String(r[12] || "").trim();
            const jobType = meta?.jobType || (["project", "retainer"].includes(rawRef.toLowerCase()) ? rawRef : "");
            dcPulse.push({
              rowNum: i + 49,
              client: r[9] || "",
              job: r[10] || "",
              vendor: parsedDc.vendorName || "",
              description: rawDesc,
              type: r[11] || "",
              jobType,
              ref: r[12] || "",
              amount: r[13] || "",
              expDate: r[14] || "",
              status: r[15] || "",
              matchedRow: r[16] || "",
              pulseId: String(r[16] || "").trim(),
              matched: r[17] || "",
              manual: r[18] || "",
              expenseUuid: meta?.expenseUuid || null,
              jobUuid: meta?.jobUuid || null,
              receivedDate: meta?.receivedDate || "",
              daysToPay: meta?.daysToPay ?? null,
              isEditableTiming: Boolean(meta?.isEditableTiming),
            });
          }
        });
        directCostsBreakdown = { bankItems: dcBank, pulseDirectCosts: dcPulse };

        // Parse [6] Unreconciled Items CD4:CN60
        const rawUnreconRows = vRanges[6]?.values || [];
        const isQbDa1 = da1Platform.toLowerCase().includes("quick");
        const nonCashNameSet = new Set(
          (trackedNonCashBankAccounts || [])
            .map(a => String(a?.name || a || "").trim().toLowerCase())
            .filter(Boolean)
        );
        unreconciledItems = rawUnreconRows.map((r, i) => {
          const rawCd = String(r[0] || "").trim();
          const rawCe = String(r[1] || "").trim();
          const hasCfDate = r[2] !== "" && r[2] !== undefined && r[2] !== null && String(r[2]).trim() !== "";
          const cdLooksLikeLegacyDate =
            !hasCfDate &&
            rawCd !== "" &&
            (/^\d{5}$/.test(rawCd) ||
              /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$|^\d{4}-\d{2}-\d{2}$|^\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{2,4}$/.test(rawCd));
          const date = hasCfDate ? r[2] : (cdLooksLikeLegacyDate ? rawCd : "");
          const accountName = cdLooksLikeLegacyDate ? "" : rawCd;
          const isNonCash =
            rawCe.toLowerCase() === "non-cash" ||
            Boolean(accountName && nonCashNameSet.has(accountName.toLowerCase()));
          const payee = r[3] || "";
          const particulars = r[4] || "";
          const amount = r[5] || "";
          const category = r[9] || "";
          const vat = r[10] || "";
          const numAmt = parseNumeric(amount);
          const absAmt = Math.abs(numAmt);
          // In Xero mode (DA1="Xero"), outflows in CI are negative (< 0).
          // In QuickBooks mode (DA1="Quickbooks"), outflows in CI are positive (> 0).
          const isNegative = isQbDa1 ? numAmt > 0 : numAmt < 0;
          const sqlUnrecIt = sqlUnrecItemByRow.get(i + 4) || null;
          return {
            rowNum: i + 4,
            ...(sqlUnrecIt?.id ? { bankReconItemId: sqlUnrecIt.id } : {}),
            ...(Array.isArray(sqlUnrecIt?.splits) && sqlUnrecIt.splits.length > 0 ? { splits: sqlUnrecIt.splits } : {}),
            date,
            accountName,
            isNonCash,
            payee,
            particulars,
            amount: absAmt || amount,
            outAmount: isNegative ? absAmt : 0,
            inAmount: !isNegative ? absAmt : 0,
            isNegative,
            category: category.trim(),
            vatApplies: vat.trim() || "No"
          };
        }).filter(u => u.date || u.payee || u.amount);

        // Parse [7] P&L Adds by Account & All Available Categories CZ3:DA60
        const rawPlRows = vRanges[7]?.values || [];
        plAdds = rawPlRows.map(r => ({
          accountName: String(r[0] || "").trim(),
          amount: String(r[1] || "").trim()
        })).filter(p => p.accountName && !p.accountName.startsWith("#") && p.amount && p.amount !== "£0.00" && p.amount !== "0.00" && p.amount !== "0");

        const existingPlAddNorms = new Set(
          plAdds.map(p => p.accountName.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim())
        );
        const czKnownNorms = new Set(
          rawPlRows.map(r => String(r[0] || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim()).filter(Boolean)
        );
        const extraUnreconSums = new Map();
        for (const u of unreconciledItems) {
          const catName = String(u.category || "").trim();
          const normCat = catName.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
          if (!normCat || existingPlAddNorms.has(normCat) || czKnownNorms.has(normCat)) continue;
          const grossAmt = Math.abs(parseNumeric(u.amount));
          if (!grossAmt) continue;
          const netAmt = String(u.vatApplies || "").toLowerCase() === "yes" ? grossAmt / 1.2 : grossAmt;
          const signedNet = u.isNegative ? netAmt : -netAmt;
          const cur = extraUnreconSums.get(normCat) || { accountName: catName, total: 0 };
          cur.total += signedNet;
          extraUnreconSums.set(normCat, cur);
        }
        for (const extra of extraUnreconSums.values()) {
          const rounded = Math.round(extra.total * 100) / 100;
          if (Math.abs(rounded) >= 0.01) {
            plAdds.push({ accountName: extra.accountName, amount: formatGBP(rounded) });
          }
        }

        const outgoingsCategoryNames = Array.isArray(prefetchedInputsBundle?.outgoingItems)
          ? [...prefetchedInputsBundle.outgoingItems]
            .filter((it) => {
              const sec = String(it?.section || "").trim().toLowerCase();
              const rn = Number(it?.sheet_row_num);
              if (sec !== "expense" || rn === 225 || rn === 226) return false;
              const name = String(it?.name || "").trim();
              return Boolean(name && name !== "0" && !isInvalidPlExpenseLabel(name));
            })
            .sort((a, b) => Number(a?.sheet_row_num ?? a?.sort_order ?? 9999) - Number(b?.sheet_row_num ?? b?.sort_order ?? 9999))
            .map((it) => String(it.name).trim())
          : [];

        const chartOfAccounts =
          Array.isArray(tkiRecord?.chart_of_accounts) && tkiRecord.chart_of_accounts.length > 0
            ? tkiRecord.chart_of_accounts
            : (plCompRes?.data?.valueRanges?.[3]?.values || [])
              .map((r) => String(r?.[0] || "").trim())
              .filter(Boolean);

        const excludedPlKeys = buildExcludedPlCategoryKeys({
          tenantKeyInfo: tkiRecord,
          plCompGrid: plCompRes?._plCompGrid || null,
          plCompB180To229: plCompRes?.data?.valueRanges?.[2]?.values || null,
        });

        plAccountOptions = buildCompletePlAccountOptions({
          activePlCompCategories,
          otherCostOfSale: tkiRecord?.accounting_category_mappings?.otherCostOfSale || [],
          outgoingsCategoryNames,
          chartOfAccounts,
          excludedKeys: excludedPlKeys,
          fallbackRawPlRows: rawPlRows,
        });

        if (!trackedBankAccounts || trackedBankAccounts.length === 0) {
          trackedBankAccounts = (vRanges[8]?.values || [])
            .map(r => String(r[0] || "").trim())
            .filter(acc => acc && !acc.toLowerCase().includes("non-cash") && !acc.endsWith(":"));
        }
      }
    } catch (err) {
      console.warn(`⚠️ Recon sheet fetch failed for ${cleanReconSheetId}:`, err.message);
      if (err.message && err.message.includes("does not have permission")) {
        reconError = "Recon sheet permission required: please grant Viewer/Editor access to alert-triage-backend@automation-commander.iam.gserviceaccount.com";
      } else {
        reconError = err.message;
      }
    }
  } else {
    reconError = "No Recon Sheet configured in AutoUpdates for this client";
  }

  // 9. Build profit share context, person-by-person payroll breakdown and intelligent variance explanation note
  let salariesProfitShare = {
    forecastAmount: 0,
    releasedAmount: 0,
    priorFyAccruedTotal: 0,
    sourceFyLabel: "",
    profitSharePct: 0,
    paymentRule: "None",
    isScheduledPayoutMonth: false,
    isSettledViaPayroll: false,
    deliveryRatio: null,
  };
  try {
    const psCtx = sbCtx?.clientId
      ? await loadClientProfitShareContextForMonth(sbCtx, resolvedTargetMonthKey).catch(() => null)
      : null;
    if (psCtx?.month) {
      salariesProfitShare = {
        forecastAmount: psCtx.month.forecastCashAddition ?? 0,
        releasedAmount: psCtx.month.releasedInMonth ?? 0,
        priorFyAccruedTotal: psCtx.month.priorFyAccruedTotal ?? 0,
        sourceFyLabel: psCtx.month.sourceFyLabel || "",
        profitSharePct: psCtx.config?.pct || 0,
        paymentRule: psCtx.config?.paymentRule || "None",
        isScheduledPayoutMonth: Boolean(psCtx.month.isScheduledPayoutMonth),
        isSettledViaPayroll: Boolean(psCtx.month.isSettledViaPayroll),
        deliveryRatio: psCtx.month.priorFyDeliveryRatio ?? null,
      };
    }
  } catch (psErr) {
    console.warn("Could not resolve salaries profit share context:", psErr.message);
  }

  let staffPayrollBreakdown = [];
  let generatedSalariesNote = "";
  try {
    const payrollResult = await buildStaffPayrollBreakdown_({
      sheets,
      clientSheetId: cleanClientSheetId,
      targetMonthInfo,
      bankTransactions,
      cashflowComparisons,
      preloadedSalRes: prefetchedSalRes,
      inputsBundle: prefetchedInputsBundle,
      salariesProfitShare,
    });
    staffPayrollBreakdown = payrollResult.staff || [];
    generatedSalariesNote = payrollResult.generatedNote || "";
  } catch (payErr) {
    console.warn("Could not build staff payroll breakdown:", payErr.message);
  }

  const quarantinedCategories = await loadQuarantinedPLCategoriesForClient({
    sbCtx,
    clientName: sbCtx?.clientName || clientName,
    masterSheetId: cleanMasterSheetId,
    targetMonthKey: resolvedTargetMonthKey,
    sheets,
    plCompGrid: prefetchedPlCompRes?._plCompGrid || null,
    plCompB180To229: prefetchedPlCompRes?.data?.valueRanges?.[2]?.values || null,
  }).catch(() => []);

  let taxBillsForMonth = { vat: [], corpTax: [] };
  let carryoverByPair = {};
  let composableByPair = {};
  if (sbCtx?.clientId && isSupabaseConfigured()) {
    const sbAdm = getSupabaseAdmin();
    const [tbRes, adjMapsRes] = await Promise.all([
      import("./taxBillsService.js")
        .then(({ loadTaxBillsForReconMonth }) =>
          loadTaxBillsForReconMonth(sbAdm, sbCtx.clientId, resolvedTargetMonthKey)
        )
        .catch(() => ({ vat: [], corpTax: [] })),
      import("./cashAdjustmentsService.js")
        .then(({ listClientCarryoverMap, listClientComposableReconMap }) =>
          Promise.all([
            listClientCarryoverMap(sbAdm, sbCtx.clientId).catch(() => ({})),
            listClientComposableReconMap(sbAdm, sbCtx.clientId).catch(() => ({})),
          ])
        )
        .catch(() => [{}, {}]),
    ]);
    taxBillsForMonth = tbRes || { vat: [], corpTax: [] };
    carryoverByPair = adjMapsRes?.[0] || {};
    composableByPair = adjMapsRes?.[1] || {};
  }

  const overheadScheduleItems = (Array.isArray(prefetchedInputsBundle?.outgoingItems)
    ? prefetchedInputsBundle.outgoingItems
    : []
  )
    .filter((item) => {
      if (!item || item.is_hidden || item.is_system_row || item.row_type === "header") return false;
      if (isSystemManagedCommissionOutgoingRow(item)) return false;
      const name = String(item?.name || item?.item_name || "").trim();
      if (!name || /depreciation/i.test(name) || /^recharged expenses recovery$/i.test(name)) return false;
      const rowNum = Number(item?.sheet_row_num);
      if (rowNum === 125 || rowNum === 225 || rowNum === 226) return false;
      return (
        item?.section === "expense" ||
        item?.section_key === "overheads" ||
        (Number.isFinite(rowNum) && rowNum >= 126 && rowNum <= 224)
      );
    })
    .map((item) => {
      const sched = extractOutgoingCashSchedule(item);
      return {
        outgoingItemUuid: item.id || null,
        sheetRow: item.sheet_row_num ?? null,
        category: String(item.name || item.item_name || "").trim(),
        vat: String(item.vat_applicable || "No").trim() || "No",
        deliveryPct:
          item.delivery_pct !== null && item.delivery_pct !== undefined && item.delivery_pct !== ""
            ? String(item.delivery_pct).includes("%")
              ? String(item.delivery_pct)
              : `${Math.round((Number(item.delivery_pct) > 1 ? Number(item.delivery_pct) : Number(item.delivery_pct) * 100) * 100) / 100}%`
            : "0%",
        cashScheduleMode: sched.cashScheduleMode || "follow_pnl",
        cashScheduleConfig: sched.cashScheduleConfig || {},
        effectiveVatRate: sched.effectiveVatRate ?? null,
      };
    });

  return {
    success: true,
    clientSheetId: cleanClientSheetId,
    cashTabSheetId,
    reconSheetId: cleanReconSheetId,
    taxPaymentMethod: taxPaymentMethodRaw || "Actual",
    isTransfersMode: Boolean(isTransfersMode),
    taxBillsForMonth,
    carryoverByPair,
    composableByPair,
    overheadScheduleItems,
    targetMonthLabel: `${FULL_MONTH_NAMES[targetMonthInfo.month]} ${targetMonthInfo.year}`,
    targetMonthKey: resolvedTargetMonthKey,
    reconTabName,
    hasTargetTab,
    canAutoCreateTab,
    isReconciledComplete: Boolean(isReconciledComplete),
    quarantinedCategories,
    selectedCols,
    rows,
    reconActuals,
    reconError,
    availableReconTabs,
    bankTransactions,
    cashflowComparisons,
    revenueBreakdown,
    contractorsBreakdown,
    directCostsBreakdown,
    unreconciledItems,
    staffPayrollBreakdown,
    salariesProfitShare,
    generatedSalariesNote,
    plAdds,
    plAccountOptions: plAccountOptions || [],
    trackedBankAccounts: trackedBankAccounts || [],
    trackedNonCashBankAccounts: trackedNonCashBankAccounts || [],
    bankReconRulesCount: Array.isArray(reconBundle?.rules) ? reconBundle.rules.length : 0,
    bankReconRulesSchemaReady: Boolean(reconBundle?.rulesSchemaReady),
    da1Platform,
    accountingPlatform: da1Platform
  };
}

/**
 * Ensures that KeyInfo!G1 in the Client Sheet is populated with the Recon Sheet URL
 * so that dynamic IMPORTRANGE formulas can resolve immediately.
 */
async function ensureClientReconSheetUrl_(sheets, cleanClientSheetId, automationCommanderSheetId, clientName) {
  try {
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanClientSheetId,
      clientName: clientName || "",
    }).catch(() => null);
    const skipSheetIo = sbCtx?.clientMode === "supabase" && sbCtx?.sheetBridgeMode === "off";
    if (skipSheetIo) {
      const rawRecon = String(sbCtx?.reconSheetId || "").trim();
      if (rawRecon && !rawRecon.startsWith("sb-")) {
        return rawRecon.startsWith("http")
          ? rawRecon
          : `https://docs.google.com/spreadsheets/d/${rawRecon}/edit`;
      }
      return "";
    }

    const activeSheets = sheets || await getSheetsClient();
    const res = await withRetry(() => activeSheets.spreadsheets.values.get({
      spreadsheetId: cleanClientSheetId,
      range: "KeyInfo!G1"
    }));
    const curVal = res.data?.values?.[0]?.[0];
    if (curVal && String(curVal).trim().startsWith("http")) return curVal;

    let reconUrl = "";
    if (isSupabaseConfigured() && await isSupabaseControlPlaneActive()) {
      const sb = getSupabaseAdmin();
      let q = sb.from("clients").select("client_name, client_sheet_id, recon_sheet_id");
      const cleanName = String(clientName || "").trim();
      const filters = [];
      if (cleanName) filters.push(`client_name.ilike.${cleanName.replace(/[%_,()]/g, "")}`);
      if (cleanClientSheetId) filters.push(`client_sheet_id.ilike.%${String(cleanClientSheetId).replace(/[%_,()]/g, "")}%`);
      if (filters.length > 0) q = q.or(filters.join(","));
      const { data: sbClients } = await q.limit(10);
      const sbMatch = (sbClients || []).find(
        c => matchesClientName(c.client_name, clientName) || (cleanClientSheetId && String(c.client_sheet_id || "").includes(cleanClientSheetId))
      );
      if (sbMatch) {
        const rawRecon = String(sbMatch.recon_sheet_id || "").trim();
        if (rawRecon && !rawRecon.startsWith("sb-")) {
          reconUrl = rawRecon.startsWith("http")
            ? rawRecon
            : `https://docs.google.com/spreadsheets/d/${rawRecon}/edit`;
        }
      }
    }

    if (reconUrl && !skipSheetIo) {
      await withRetry(() => activeSheets.spreadsheets.values.update({
        spreadsheetId: cleanClientSheetId,
        range: "KeyInfo!G1",
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [[reconUrl]] }
      }));
    }
    return reconUrl;
  } catch (err) {
    console.warn("Could not ensure KeyInfo!G1 in Client Sheet:", err.message);
  }
}

/**
 * Build Person-by-Person Payroll Breakdown & Intelligent Explanation Note
 * Matches imported payroll actuals from the Salaries sheet against bank transactions.
 */
async function buildStaffPayrollBreakdown_({
  sheets,
  clientSheetId,
  targetMonthInfo,
  bankTransactions,
  cashflowComparisons,
  preloadedSalRes = null,
  inputsBundle = null,
  salariesProfitShare = null,
}) {
  try {
    const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const targetLabel = `${SHORT_MONTHS[targetMonthInfo.month]} ${String(targetMonthInfo.year).slice(-2)}`;
    const targetYm = `${targetMonthInfo.year}-${String(targetMonthInfo.month + 1).padStart(2, "0")}`;

    const relEmployees = Array.isArray(inputsBundle?.employees) ? inputsBundle.employees : [];
    const relActuals = Array.isArray(inputsBundle?.salaryActuals) ? inputsBundle.salaryActuals : [];
    const staff = [];
    if (relEmployees.length > 50 || (!preloadedSalRes && !sheets && relEmployees.length > 0)) {
      const actualByEmp = new Map();
      for (const a of relActuals) {
        if (String(a?.period_ym || a?.iso_month || "").slice(0, 7) !== targetYm) continue;
        if (a?.employee_id) actualByEmp.set(String(a.employee_id), a);
      }
      for (const emp of relEmployees) {
        const name = String(emp?.name || "").trim();
        if (!name || name.toLowerCase().includes("total") || name.toLowerCase().includes("likel") || name.toLowerCase().includes("allowance")) continue;
        const a = actualByEmp.get(String(emp?.id || "")) || {};
        const gross = Number(a.gross_salary ?? a.gross ?? 0) || 0;
        const eeNics = Number(a.employee_nics ?? a.ee_nics ?? 0) || 0;
        const erNics = Number(a.employer_nics ?? a.er_nics ?? 0) || 0;
        const studLoan = Number(a.student_loan ?? 0) || 0;
        const eePension = Number(a.employee_pension ?? a.ee_pension ?? 0) || 0;
        const erPension = Number(a.employer_pension ?? a.er_pension ?? 0) || 0;
        const paye = Number(a.paye ?? 0) || 0;
        const expectedNet = Math.round((gross - paye - eeNics - studLoan - eePension) * 100) / 100;
        if (gross > 0 || expectedNet > 0) {
          staff.push({
            name, gross, paye, eeNics, erNics, studLoan, eePension, erPension, expectedNet,
            bankPaid: 0, diff: 0, status: "unpaid", matchReason: "", matchedTxId: null, bankDesc: "", bankItems: [],
          });
        }
      }
      const matchedRes = matchStaffPayrollToBankTxns(staff, bankTransactions || []);
      const generatedNote = buildSalariesVarianceNote({
        staff: matchedRes.staff,
        unmatchedBank: matchedRes.unmatchedBank,
        cashflowComparisons,
        salariesProfitShare,
      });
      return {
        staff: matchedRes.staff,
        unmatchedBank: matchedRes.unmatchedBank,
        matchedCount: matchedRes.matchedCount,
        totalExpectedNet: matchedRes.totalExpectedNet,
        totalBankPaid: matchedRes.totalBankPaid,
        generatedNote,
      };
    }

    if (!preloadedSalRes && !sheets) {
      return { staff: [], unmatchedBank: [], generatedNote: "" };
    }
    const salRes = preloadedSalRes || await withRetry(() => sheets.spreadsheets.values.batchGet({
      spreadsheetId: clientSheetId,
      ranges: [
        "Salaries!A1:JC3",
        "Salaries!A304:JC353",
        "Salaries!A4:JC53",
      ],
      valueRenderOption: "FORMATTED_VALUE"
    }));

    const salRanges = salRes.data?.valueRanges || [];
    const headerRows = salRanges[0]?.values || [];
    const effectiveRows = salRanges[1]?.values || [];
    const overrideRows = salRanges[2]?.values || [];
    const hasEffective = effectiveRows.some(r => Array.isArray(r) && r.slice(11).some(c => String(c || "").trim() !== ""));
    const employeeRows = hasEffective ? effectiveRows : overrideRows;
    if (headerRows.length < 1 || employeeRows.length === 0) return { staff: [], unmatchedBank: [], generatedNote: "" };

    const header = headerRows[0] || [];
    let octCol = -1;
    for (let c = 0; c < header.length; c++) {
      if (String(header[c] || "").trim().toLowerCase() === targetLabel.toLowerCase()) {
        octCol = c;
        break;
      }
    }
    if (octCol === -1) return { staff: [], unmatchedBank: [], generatedNote: "" };

    const cleanNum = (v) => {
      if (!v) return 0;
      const n = parseFloat(String(v).replace(/[£,\s]/g, ""));
      return isNaN(n) ? 0 : n;
    };

    for (let r = 0; r < employeeRows.length; r++) {
      const row = employeeRows[r] || [];
      const fallbackRow = overrideRows[r] || [];
      const name = String(row[0] || fallbackRow[0] || "").trim();
      if (!name || name.toLowerCase().includes("total") || name.toLowerCase().includes("likel") || name.toLowerCase().includes("allowance")) continue;
      const gross = cleanNum(row[octCol]);
      const eeNics = cleanNum(row[octCol + 1]);
      const erNics = cleanNum(row[octCol + 2]);
      const studLoan = cleanNum(row[octCol + 3]);
      const eePension = cleanNum(row[octCol + 4]);
      const erPension = cleanNum(row[octCol + 5]);
      const paye = cleanNum(row[octCol + 6]);
      // Net wage = Gross Salary - PAYE - Employee NICs - Student Loan - Employee Pension
      const expectedNet = Math.round((gross - paye - eeNics - studLoan - eePension) * 100) / 100;
      if (gross > 0 || expectedNet > 0) {
        staff.push({
          name,
          gross,
          paye,
          eeNics,
          erNics,
          studLoan,
          eePension,
          erPension,
          expectedNet,
          bankPaid: 0,
          diff: 0,
          status: "unpaid",
          matchReason: "",
          matchedTxId: null,
          bankDesc: "",
          bankItems: []
        });
      }
    }

    const {
      staff: matchedStaff,
      unmatchedBank,
      matchedCount,
      totalExpectedNet,
      totalBankPaid,
    } = matchStaffPayrollToBankTxns(staff, bankTransactions || []);

    const generatedNote = buildSalariesVarianceNote({
      staff: matchedStaff,
      unmatchedBank,
      cashflowComparisons,
      salariesProfitShare,
    });

    return {
      staff: matchedStaff,
      unmatchedBank,
      matchedCount,
      totalExpectedNet,
      totalBankPaid,
      generatedNote
    };
  } catch (err) {
    console.warn("Could not build staff payroll breakdown:", err.message);
    return { staff: [], unmatchedBank: [], generatedNote: "" };
  }
}

/**
 * Updates a single bank transaction's category cell in column Q of the Recon Sheet
 */
export async function updateReconTransactionCategory({
  reconSheetId,
  tabName,
  rowNum,
  category,
  expectedTx = null,
  clientName,
  automationCommanderSheetId
}) {
  if (!reconSheetId || !tabName || !rowNum) {
    throw new Error("Missing reconSheetId, tabName, or rowNum");
  }

  const cleanId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);
  const cleanTab = String(tabName || "").trim();
  if (!/^\d{4}$/.test(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  const cleanRow = parseInt(rowNum, 10);
  if (isNaN(cleanRow) || cleanRow < 3 || cleanRow > 100000) {
    throw new Error("Invalid rowNum.");
  }
  const safeExpectedTx = sanitizeExpectedBankTxn(expectedTx);

  const directRes = await updateReconTransactionCategoryDirect({
    reconSheetId: cleanId,
    tabName: cleanTab,
    rowNum: cleanRow,
    category,
    expectedTx: safeExpectedTx,
    clientName,
  });
  if (directRes?.handled) {
    return {
      success: true,
      tabName: cleanTab,
      rowNum: directRes.rowNum,
      requestedRowNum: directRes.requestedRowNum,
      rowOrderChanged: Boolean(directRes.rowOrderChanged),
      category,
    };
  }

  const sheets = await getSheetsClient();
  let resolvedRowNum = cleanRow;
  let rowOrderChanged = false;
  if (safeExpectedTx) {
    const verifyRes = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: cleanId,
      range: `'${cleanTab}'!A3:Q500`,
      valueRenderOption: "FORMATTED_VALUE",
    }));
    const resolution = resolveTargetBankTxnRow(verifyRes?.data?.values || [], cleanRow, safeExpectedTx, {
      startRowNum: 3,
      minRowNum: 3,
    });
    if (resolution.conflict) {
      const err = new Error(
        "Transaction list changed in the background; please refresh before updating this category."
      );
      err.statusCode = 409;
      err.code = "RECON_ROW_MISMATCH";
      throw err;
    }
    resolvedRowNum = resolution.rowNum;
    rowOrderChanged = Boolean(resolution.rowOrderChanged);
  }
  const targetRange = `'${cleanTab}'!Q${resolvedRowNum}`;

  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: cleanId,
    range: targetRange,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [[sanitizeFormulaInput(category || "")]] }
  }));

  return {
    success: true,
    tabName: cleanTab,
    rowNum: resolvedRowNum,
    requestedRowNum: cleanRow,
    rowOrderChanged,
    category,
  };
}

/**
 * Writes a full list of bank transactions to columns A3:J and Q3:Q in the Recon Sheet
 */
export async function syncReconBankTransactions({
  reconSheetId,
  tabName,
  transactions = [],
  allowEmpty = false,
  learnPayeeRule = false,
  clientName = "",
}) {
  if (!reconSheetId || !tabName) {
    throw new Error("Missing reconSheetId or tabName");
  }
  const cleanTab = String(tabName || "").trim();
  if (!/^\d{4}$/.test(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  tabName = cleanTab;

  if (!Array.isArray(transactions)) {
    throw new Error("Invalid transactions payload: expected an array.");
  }
  if (transactions.length > 1500) {
    throw new Error("Too many bank transactions in a single sync (max 1500).");
  }

  // Safety guard: Never wipe out transactions with an empty array unless allowEmpty is explicitly specified
  if (transactions.length === 0 && !allowEmpty) {
    return { success: true, count: 0, skipped: true };
  }

  const cleanId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);
  const directRes = await syncReconBankTransactionsDirect({
    reconSheetId: cleanId,
    tabName,
    transactions,
    allowEmpty,
    learnPayeeRule: Boolean(learnPayeeRule),
    clientName,
  });
  if (directRes?.handled) {
    return { success: true, count: directRes.count };
  }

  const sheets = await getSheetsClient();
  const bankOnlyTxns = (transactions || []).filter(tx => tx.isReconciled !== false && !tx.unreconRowNum && tx.source !== "unreconciled_pasted");

  // Check existing populated row count past 200 so leftover rows are never orphaned
  let existingLastRow = 200;
  try {
    const existingColA = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: cleanId,
      range: `'${tabName}'!A3:A1500`,
      valueRenderOption: "FORMATTED_VALUE",
    }));
    const len = (existingColA.data?.values || []).length;
    if (len > 0) existingLastRow = Math.max(200, 2 + len + 5);
  } catch { }
  const clearEndRow = Math.max(200, existingLastRow, 2 + bankOnlyTxns.length + 5);

  // 1. Manage background formatting FIRST while the Recon sheet is idle (<1s):
  // reset regular rows to white, and highlight newly reconciled bank-feed rows green (#dcfce7)
  if (bankOnlyTxns.length > 0 || transactions.length > 0) {
    try {
      const tabGid = await getSheetGid(sheets, cleanId, tabName);
      const WHITE_RGB = { red: 1, green: 1, blue: 1 };
      const NEW_GREEN_RGB = { red: 0.862745, green: 0.988235, blue: 0.905882 }; // #dcfce7

      const colorRequests = [
        {
          repeatCell: {
            range: {
              sheetId: tabGid,
              startRowIndex: 2, // Row 3 (0-indexed)
              endRowIndex: clearEndRow,
              startColumnIndex: 1, // Col B
              endColumnIndex: 16   // Col P
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: WHITE_RGB
              }
            },
            fields: "userEnteredFormat.backgroundColor"
          }
        }
      ];

      // Highlight only genuinely newly reconciled transactions in bankOnlyTxns
      bankOnlyTxns.forEach((tx, idx) => {
        if (tx.isNew) {
          colorRequests.push({
            repeatCell: {
              range: {
                sheetId: tabGid,
                startRowIndex: idx + 2,
                endRowIndex: idx + 3,
                startColumnIndex: 1, // Col B
                endColumnIndex: 16   // Col P
              },
              cell: {
                userEnteredFormat: {
                  backgroundColor: NEW_GREEN_RGB
                }
              },
              fields: "userEnteredFormat.backgroundColor"
            }
          });
        }
      });

      await withRetry(() => sheets.spreadsheets.batchUpdate({
        spreadsheetId: cleanId,
        requestBody: { requests: colorRequests }
      }));
    } catch (colorErr) {
      console.warn("Could not update bank transaction background formatting:", colorErr.message);
    }
  }

  // 2. Clear existing A3:J<clearEndRow> and Q3:Q<clearEndRow>, then write transaction values SECOND
  await withRetry(() => sheets.spreadsheets.values.batchClear({
    spreadsheetId: cleanId,
    requestBody: {
      ranges: [`'${tabName}'!A3:J${clearEndRow}`, `'${tabName}'!Q3:Q${clearEndRow}`]
    },
    _skipFormulaRecompute: bankOnlyTxns.length > 0,
  }));

  if (bankOnlyTxns.length === 0) {
    return { success: true, count: 0 };
  }

  const rowsAJ = [];
  const rowsQ = [];

  bankOnlyTxns.forEach(tx => {
    const date = tx.date || "";
    const payee = tx.payee || "";
    const particulars = tx.particulars || "";
    const ref = tx.reference || "";
    const outAmt = tx.outAmount ? String(tx.outAmount) : "";
    const inAmt = tx.inAmount ? String(tx.inAmount) : "";
    const inNum = parseFloat(String(inAmt).replace(/[£,\s]/g, "")) || 0;
    const cat = tx.category || tx.suggestedCategory || (inNum > 0 ? "Revenue" : "Outgoings");
    const accountName = tx.accountName || "";

    // Columns: [A: Date, B: Date, C: Account Name, D: Payee, E: Particulars, F: Ref, G: '', H: '', I: Out, J: In]
    rowsAJ.push([sanitizeFormulaInput(date), sanitizeFormulaInput(date), formatTextForSheetUserEntered(accountName), formatTextForSheetUserEntered(payee), formatTextForSheetUserEntered(particulars), formatTextForSheetUserEntered(ref), "", "", sanitizeFormulaInput(outAmt), sanitizeFormulaInput(inAmt)]);
    rowsQ.push([formatTextForSheetUserEntered(cat)]);
  });

  await withRetry(() => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: cleanId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: [
        {
          range: `'${tabName}'!A3:J${2 + rowsAJ.length}`,
          values: rowsAJ
        },
        {
          range: `'${tabName}'!Q3:Q${2 + rowsQ.length}`,
          values: rowsQ
        }
      ]
    }
  }));

  return { success: true, count: transactions.length };
}

/**
 * Syncs unreconciled statement lines and manual P&L categories to CD4:CN in the Recon Sheet
 */
export async function syncReconUnreconciledItems({
  reconSheetId,
  tabName,
  unreconciledItems = [],
  clientName = "",
}) {
  if (!reconSheetId || !tabName) {
    throw new Error("Missing reconSheetId or tabName");
  }
  const cleanTab = String(tabName || "").trim();
  if (!/^\d{4}$/.test(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  tabName = cleanTab;
  if (!Array.isArray(unreconciledItems)) {
    throw new Error("Invalid unreconciledItems payload: expected an array.");
  }
  if (unreconciledItems.length > 300) {
    throw new Error("Too many unreconciled items in a single sync (max 300).");
  }

  const cleanId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);
  const directRes = await syncReconUnreconciledItemsDirect({
    reconSheetId: cleanId,
    tabName,
    unreconciledItems,
    clientName,
  });
  if (directRes?.handled) {
    return { success: true, count: unreconciledItems.length };
  }

  const sheets = await getSheetsClient();

  // Read DA1 platform setting on this tab so CI sign matches the sheet's DA3:DA formula:
  // CP4 is =-if(CN4="Yes",CI4/1.2,CI4) and DA3 is =sumif($CM$3:$CM$350,CZ3,$CP$3:$CP$350)*if(DA$1="Xero",1,-1)
  // Therefore, DA1="Xero" expects outflows in CI to be negative, while DA1="Quickbooks" expects outflows in CI to be positive.
  let isQbDa1 = false;
  try {
    const da1Resp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: cleanId,
      range: `'${tabName}'!DA1`
    }));
    const da1Val = String(da1Resp.data.values?.[0]?.[0] || "").trim().toLowerCase();
    isQbDa1 = da1Val.includes("quick");
  } catch (e) {
    isQbDa1 = false;
  }

  // Clear existing CD4:CI100 and CM4:CN100
  await withRetry(() => sheets.spreadsheets.values.batchClear({
    spreadsheetId: cleanId,
    requestBody: {
      ranges: [`'${tabName}'!CD4:CI100`, `'${tabName}'!CM4:CN100`]
    },
    _skipFormulaRecompute: unreconciledItems.length > 0,
  }));

  if (unreconciledItems.length === 0) {
    return { success: true, count: 0 };
  }

  const rowsCD = [];
  const rowsCM = [];

  unreconciledItems.forEach(u => {
    const date = u.date || "";
    const payee = u.payee || "";
    const particulars = u.particulars || "";
    const rawNum = Math.abs(parseNumeric(u.amount || u.outAmount || u.inAmount));
    const isOutflow = u.isNegative !== undefined
      ? Boolean(u.isNegative)
      : (parseNumeric(u.outAmount) > 0 || parseNumeric(u.amount) < 0);
    let amt = "";
    if (rawNum > 0) {
      if (isQbDa1) {
        amt = isOutflow ? String(rawNum) : `-${rawNum}`;
      } else {
        amt = isOutflow ? `-${rawNum}` : String(rawNum);
      }
    }
    // Sourced category: preserve "[Split]" explicitly, otherwise prefer plCategory if set
    const rawPl = String(u.plCategory || "").trim();
    const rawCat = String(u.category || u.cashflowCategory || "").trim();
    let cat = rawCat.toLowerCase() === "[split]" ? "[Split]" : (rawPl || rawCat || "");
    if (cat === "Outgoings" || cat === "Revenue") {
      cat = rawPl && rawPl !== "Outgoings" && rawPl !== "Revenue" ? rawPl : "";
    }
    const vat = u.vatApplies || "No";
    const accountName = String(u.accountName || "").trim();
    const isNonCash = Boolean(u.isNonCash);

    // CD:CI: [CD: accountName, CE: 'Non-cash' | '', CF: Date, CG: Payee, CH: Particulars, CI: Amount]
    rowsCD.push([
      accountName ? formatTextForSheetUserEntered(accountName) : "",
      isNonCash ? "Non-cash" : "",
      sanitizeFormulaInput(date),
      formatTextForSheetUserEntered(payee),
      formatTextForSheetUserEntered(particulars),
      sanitizeFormulaInput(amt)
    ]);
    // CM:CN: [CM: Category, CN: VAT?]
    rowsCM.push([formatTextForSheetUserEntered(cat), formatTextForSheetUserEntered(vat)]);
  });

  await withRetry(() => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: cleanId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: [
        {
          range: `'${tabName}'!CD4:CI${3 + rowsCD.length}`,
          values: rowsCD
        },
        {
          range: `'${tabName}'!CM4:CN${3 + rowsCM.length}`,
          values: rowsCM
        }
      ]
    }
  }));

  return { success: true, count: unreconciledItems.length };
}


/**
 * Update an adjustment cell in the Client Sheet Cash tab
 */
export async function updateCashAdjustment({
  clientSheetId,
  colLetter,
  sheetRow,
  rowKey = null,
  value,
  formulaSpec = null,
  note,
  cashTabSheetId = undefined,
  colIdx,
  clientName,
  automationCommanderSheetId,
  isAdmin = true
}) {
  const rowNum = resolveReconRowNum_(sheetRow, rowKey);
  const { colIdx: resolvedColIdx, colLetter: cleanCol } = resolveReconCol_(colIdx, colLetter);
  if (!clientSheetId || !cleanCol || !Number.isInteger(rowNum)) {
    throw new Error("Missing clientSheetId, column, or row identifier");
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  const cleanClientSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const ALLOWED_ADJUSTMENT_ROWS = new Set([7, 9, 11, 13, 14, 15, 17, 19, 20, 21, 22, 25, 27, 29, 30]);
  if (!ALLOWED_ADJUSTMENT_ROWS.has(rowNum) || !/^[B-Z]$|^[A-Z]{2}$/.test(cleanCol) || !Number.isInteger(resolvedColIdx) || resolvedColIdx < 1 || resolvedColIdx > 260) {
    throw new Error("Invalid adjustment row or column");
  }
  const cellRange = `Cash!${cleanCol}${rowNum}`;

  const effectiveValue = formulaSpec
    ? synthesizeReconFormulaFromSpec_(formulaSpec, (ci, cl) => resolveReconCol_(ci ?? resolvedColIdx, cl ?? cleanCol).colLetter)
    : value;
  const cleanValue = typeof effectiveValue === "string" ? effectiveValue.trim().replace(/^['’]=/, "=") : effectiveValue;
  let safeValue = sanitizeCashAdjustmentInput(cleanValue ?? "");
  if (!isAdmin && typeof safeValue === "string" && safeValue.startsWith("=")) {
    if (/^=[0-9+\-*/().\s]+$/.test(safeValue)) {
      const evaluated = evaluateSafeArithmetic(safeValue);
      const resolved = typeof evaluated === "number" && isFinite(evaluated) ? Math.round(evaluated * 100) / 100 : null;
      safeValue = resolved !== null ? resolved : sanitizeFormulaInput(safeValue.replace(/^=+/, ""));
    } else if (!isAllowedNonAdminReconFormula_(safeValue)) {
      safeValue = sanitizeFormulaInput(safeValue.replace(/^=+/, ""));
    }
  }

  // Ensure KeyInfo!G1 in Client Sheet has the Recon Sheet URL if dynamic IMPORTRANGE is used
  if (typeof safeValue === "string" && safeValue.includes("KeyInfo!$G$1")) {
    await ensureClientReconSheetUrl_(null, cleanClientSheetId, automationCommanderSheetId, clientName);
  }

  const directRes = await saveCashflowReconCellsDirect({
    clientSheetId: cleanClientSheetId,
    clientName: clientName || "",
    updates: [{
      rowNum,
      colIdx: resolvedColIdx,
      colLetter: cleanCol,
      value: cleanValue ?? "",
      formulaSpec: formulaSpec || null,
    }],
    notes:
      note !== undefined && !isNaN(resolvedColIdx) && resolvedColIdx >= 1 && resolvedColIdx <= 50
        ? [{ rowNum, colIdx: resolvedColIdx, colLetter: cleanCol, note: String(note || "") }]
        : [],
    isAdmin,
    cashTabSheetId: 0,
  });

  let formattedValue = directRes?.handled ? (directRes.formattedValue ?? (effectiveValue ?? "")) : (effectiveValue ?? "");

  if (!directRes?.handled) {
    const activeSheets = await ensureSheets();
    // Update cell note first (if provided) so formatting/notes do not wait on formula recalculation
    if (note !== undefined && colIdx !== undefined) {
      const tColIdx = parseInt(colIdx, 10);
      if (!isNaN(tColIdx) && tColIdx >= 1 && tColIdx <= 50) {
        const resolvedCashTabGid = await getSheetGid(activeSheets, cleanClientSheetId, "Cash");
        await withRetry(() => activeSheets.spreadsheets.batchUpdate({
          spreadsheetId: cleanClientSheetId,
          requestBody: {
            requests: [{
              updateCells: {
                range: {
                  sheetId: resolvedCashTabGid,
                  startRowIndex: rowNum - 1,
                  endRowIndex: rowNum,
                  startColumnIndex: tColIdx,
                  endColumnIndex: tColIdx + 1
                },
                rows: [{ values: [{ note: String(note || "") }] }],
                fields: "note"
              }
            }]
          },
          _skipFormulaRecompute: true
        }));
      }
    }

    const updateRes = await withRetry(() => activeSheets.spreadsheets.values.update({
      spreadsheetId: cleanClientSheetId,
      range: cellRange,
      valueInputOption: "USER_ENTERED",
      includeValuesInResponse: true,
      responseValueRenderOption: "FORMATTED_VALUE",
      requestBody: { values: [[safeValue]] }
    }));

    formattedValue = updateRes.data?.updatedData?.values?.[0]?.[0] ?? (value ?? "");
  }

  await invalidatePmaClientCache(cleanClientSheetId, directRes?.masterSheetId || null, ["cash"]).catch(() => { });

  try {
    waitUntil((async () => {
      let resolvedClient = directRes?.clientName || clientName || "";
      if (!resolvedClient) {
        resolvedClient = await resolveClientNameBySheetId(await ensureSheets(), cleanClientSheetId, automationCommanderSheetId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: resolvedClient,
        category: "CASH_RECON",
        action: "Cash Adjustment Updated",
        summary: `Updated Cash adjustment cell ${cellRange} to ${formattedValue}`,
        details: {
          tab: "Cash",
          cellRef: `${cleanCol}${rowNum}`,
          sheetRow: rowNum,
          colLetter: cleanCol,
          newValue: formattedValue,
          clientName: resolvedClient
        }
      });
    })().catch(e => console.error("PMA log failed:", e)));
  } catch { }

  return { success: true, cellRef: `${cleanCol}${rowNum}`, formattedValue };
}

/**
 * Toggle "Mark Resolved" on a Cash cell (light green background #d9ead3)
 */
export async function toggleCashCellResolved({
  clientSheetId,
  cashTabSheetId = undefined,
  sheetRow,
  rowKey = null,
  colIdx,
  colLetter: rawColLetter = null,
  resolved, // boolean: true to resolve (green), false to un-resolve (white)
  clientName,
  automationCommanderSheetId
}) {
  const rowNum = resolveReconRowNum_(sheetRow, rowKey);
  const { colIdx: colIndex } = resolveReconCol_(colIdx, rawColLetter);
  if (!clientSheetId || !Number.isInteger(rowNum) || !Number.isInteger(colIndex)) {
    throw new Error("Missing clientSheetId, row, or column identifier");
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  const cleanClientSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  if (isNaN(rowNum) || rowNum < 3 || rowNum > 80 || isNaN(colIndex) || colIndex < 1 || colIndex > 260) {
    throw new Error("Invalid Cash row or column index");
  }
  const targetBg = resolved ? RESOLVED_GREEN_RGB : WHITE_RGB;

  const directRes = await saveCashflowReconCellsDirect({
    clientSheetId: cleanClientSheetId,
    clientName: clientName || "",
    bgChanges: [{ rowNum, colIdx: colIndex, backgroundColor: targetBg, resolved: Boolean(resolved) }],
    isAdmin: true,
    cashTabSheetId: 0,
  });

  if (!directRes?.handled) {
    const activeSheets = await ensureSheets();
    const resolvedCashTabGid = await getSheetGid(activeSheets, cleanClientSheetId, "Cash");
    await withRetry(() => activeSheets.spreadsheets.batchUpdate({
      spreadsheetId: cleanClientSheetId,
      requestBody: {
        requests: [{
          repeatCell: {
            range: {
              sheetId: resolvedCashTabGid,
              startRowIndex: rowNum - 1,
              endRowIndex: rowNum,
              startColumnIndex: colIndex,
              endColumnIndex: colIndex + 1,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: targetBg
              }
            },
            fields: "userEnteredFormat.backgroundColor"
          }
        }]
      }
    }));
  }

  await invalidatePmaClientCache(cleanClientSheetId, directRes?.masterSheetId || null, ["cash"]).catch(() => { });

  const resolvedColLetter = colIndexToLetter(colIndex + 1);
  try {
    waitUntil((async () => {
      let resolvedClient = directRes?.clientName || clientName || "";
      if (!resolvedClient) {
        resolvedClient = await resolveClientNameBySheetId(await ensureSheets(), cleanClientSheetId, automationCommanderSheetId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: resolvedClient,
        category: "CASH_RECON",
        action: resolved ? "Cash Cell Marked Resolved" : "Cash Cell Unmarked Resolved",
        summary: `${resolved ? "Marked resolved" : "Unmarked resolved"} on Cash!${resolvedColLetter}${rowNum}`,
        details: {
          tab: "Cash",
          cellRef: `${resolvedColLetter}${rowNum}`,
          sheetRow: rowNum,
          colIndex,
          resolved,
          clientName: resolvedClient
        }
      });
    })().catch(e => console.error("PMA log failed:", e)));
  } catch { }

  return { success: true, cellRef: `${resolvedColLetter}${rowNum}`, resolved };
}

/**
 * View, Add, or Edit a cell note in the Client Sheet Cash tab
 */
export async function updateCashCellNote({
  clientSheetId,
  cashTabSheetId = undefined,
  sheetRow,
  rowKey = null,
  colIdx,
  colLetter: rawColLetter = null,
  note,
  clientName,
  automationCommanderSheetId
}) {
  const rowNum = resolveReconRowNum_(sheetRow, rowKey);
  const { colIdx: colIndex } = resolveReconCol_(colIdx, rawColLetter);
  if (!clientSheetId || !Number.isInteger(rowNum) || !Number.isInteger(colIndex)) {
    throw new Error("Missing clientSheetId, row, or column identifier");
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  const cleanClientSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  if (isNaN(rowNum) || rowNum < 3 || rowNum > 80 || isNaN(colIndex) || colIndex < 1 || colIndex > 260) {
    throw new Error("Invalid Cash row or column index");
  }

  const resolvedColLetter = colIndexToLetter(colIndex + 1);
  const directRes = await saveCashflowReconCellsDirect({
    clientSheetId: cleanClientSheetId,
    clientName: clientName || "",
    notes: [{ rowNum, colIdx: colIndex, colLetter: resolvedColLetter, note: note || "" }],
    isAdmin: true,
    cashTabSheetId: 0,
  });

  if (!directRes?.handled) {
    const activeSheets = await ensureSheets();
    const resolvedCashTabGid = await getSheetGid(activeSheets, cleanClientSheetId, "Cash");
    await withRetry(() => activeSheets.spreadsheets.batchUpdate({
      spreadsheetId: cleanClientSheetId,
      requestBody: {
        requests: [{
          updateCells: {
            range: {
              sheetId: resolvedCashTabGid,
              startRowIndex: rowNum - 1,
              endRowIndex: rowNum,
              startColumnIndex: colIndex,
              endColumnIndex: colIndex + 1,
            },
            rows: [{
              values: [{
                note: note || ""
              }]
            }],
            fields: "note"
          }
        }]
      }
    }));
  }

  await invalidatePmaClientCache(cleanClientSheetId, directRes?.masterSheetId || null, ["cash"]).catch(() => { });

  try {
    waitUntil((async () => {
      let resolvedClient = directRes?.clientName || clientName || "";
      if (!resolvedClient) {
        resolvedClient = await resolveClientNameBySheetId(await ensureSheets(), cleanClientSheetId, automationCommanderSheetId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: resolvedClient,
        category: "CASH_RECON",
        action: "Cash Cell Note Updated",
        summary: `Updated note on Cash!${resolvedColLetter}${rowNum}: "${note || ""}"`,
        details: {
          tab: "Cash",
          cellRef: `${resolvedColLetter}${rowNum}`,
          sheetRow: rowNum,
          colIndex,
          note,
          clientName: resolvedClient
        }
      });
    })().catch(e => console.error("PMA log failed:", e)));
  } catch { }

  return { success: true, cellRef: `${resolvedColLetter}${rowNum}`, note };
}

/**
 * Applies a future-month offset (linked formula e.g. =-G7 or custom carry-over amount)
 * and optionally updates both the Target Month and Next Month adjustment cell notes in one call.
 */
export async function applyCashFutureOffset({
  clientSheetId,
  cashTabSheetId = undefined,
  sheetRow,
  rowKey = null,
  targetColIdx,
  targetColLetter,
  nextColIdx,
  nextColLetter,
  targetPeriodYm = "",
  nextPeriodYm = "",
  targetValue, // optional: if also updating target month adjustment
  targetFormulaSpec = null,
  nextValue,   // required: value or formula for next month adjustment (e.g. "=-G7" or "-4000")
  nextValueSpec = null,
  carryOverAmount = undefined,
  clearNextOnly = false,
  offsetMode = "",
  modelledBaseSnapshot = undefined,
  permanentFxImpact = undefined,
  unreconciledFingerprints = undefined,
  targetNote,  // optional string (if !== undefined, updates target month note)
  nextNote,    // optional string (if !== undefined, updates next month note)
  clientName,
  automationCommanderSheetId,
  isAdmin = true
}) {
  const rowNum = resolveReconRowNum_(sheetRow, rowKey);
  const { colIdx: resolvedNextColIdx, colLetter: cleanNextCol } = resolveReconCol_(nextColIdx, nextColLetter);
  const { colIdx: resolvedTargetColIdx, colLetter: cleanTargetCol } = resolveReconCol_(targetColIdx, targetColLetter);

  if (!clientSheetId || !Number.isInteger(rowNum) || !cleanNextCol) {
    throw new Error("Missing clientSheetId, row, or next column identifier");
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  const cleanClientSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const ALLOWED_ADJUSTMENT_ROWS = new Set([7, 9, 11, 13, 14, 15, 17, 19, 20, 21, 22, 25, 27, 29, 30]);

  if (!ALLOWED_ADJUSTMENT_ROWS.has(rowNum) || !/^[B-Z]$|^[A-Z]{2}$/.test(cleanNextCol) || !Number.isInteger(resolvedNextColIdx) || resolvedNextColIdx < 1 || resolvedNextColIdx > 260) {
    throw new Error("Invalid adjustment row or column");
  }

  const effectiveTargetValue = targetFormulaSpec
    ? synthesizeReconFormulaFromSpec_(targetFormulaSpec, (ci, cl) => resolveReconCol_(ci ?? resolvedTargetColIdx, cl ?? cleanTargetCol).colLetter)
    : targetValue;
  const effectiveNextValue = nextValueSpec
    ? synthesizeReconFormulaFromSpec_(nextValueSpec, (ci, cl) => resolveReconCol_(ci ?? resolvedTargetColIdx, cl ?? cleanTargetCol).colLetter)
    : nextValue;

  const cleanNextVal = typeof effectiveNextValue === "string" ? effectiveNextValue.trim().replace(/^['’]=/, "=") : effectiveNextValue;
  let safeNextVal = sanitizeCashAdjustmentInput(cleanNextVal ?? "");
  if (!isAdmin && typeof safeNextVal === "string" && safeNextVal.startsWith("=")) {
    if (/^=[0-9+\-*/().\s]+$/.test(safeNextVal)) {
      const evaluated = evaluateSafeArithmetic(safeNextVal);
      const resolvedNext =
        typeof evaluated === "number" && isFinite(evaluated)
          ? Math.round(evaluated * 100) / 100
          : null;
      safeNextVal = resolvedNext !== null ? resolvedNext : sanitizeFormulaInput(safeNextVal.replace(/^=+/, ""));
    } else if (!isAllowedNonAdminReconFormula_(safeNextVal)) {
      safeNextVal = sanitizeFormulaInput(safeNextVal.replace(/^=+/, ""));
    }
  }

  const directUpdates = [];
  const directNotes = [];
  if (effectiveTargetValue !== undefined && cleanTargetCol && /^[B-Z]$|^[A-Z]{2}$/.test(cleanTargetCol)) {
    directUpdates.push({
      rowNum,
      colIdx: Number.isInteger(resolvedTargetColIdx) ? resolvedTargetColIdx : colLetterToNum(cleanTargetCol) - 1,
      colLetter: cleanTargetCol,
      value: typeof effectiveTargetValue === "string" ? effectiveTargetValue.trim().replace(/^['’]=/, "=") : effectiveTargetValue,
      formulaSpec: targetFormulaSpec || null,
    });
  }
  directUpdates.push({
    rowNum,
    colIdx: Number.isInteger(resolvedNextColIdx) ? resolvedNextColIdx : colLetterToNum(cleanNextCol) - 1,
    colLetter: cleanNextCol,
    value: cleanNextVal ?? "",
  });
  if (targetNote !== undefined && Number.isInteger(resolvedTargetColIdx) && resolvedTargetColIdx >= 1 && resolvedTargetColIdx <= 50) {
    directNotes.push({ rowNum, colIdx: resolvedTargetColIdx, colLetter: cleanTargetCol || colIndexToLetter(resolvedTargetColIdx + 1), note: targetNote || "" });
  }
  if (nextNote !== undefined && Number.isInteger(resolvedNextColIdx) && resolvedNextColIdx >= 1 && resolvedNextColIdx <= 50) {
    directNotes.push({ rowNum, colIdx: resolvedNextColIdx, colLetter: cleanNextCol, note: nextNote || "" });
  }

  // Phase 2 composable path: when Migration 0056 is ready and we can resolve target/next YMs,
  // write the target month recon_pin (preserving pre-close deltas) and the M+1 recon_carryover
  // additively (preserving unrelated M+1 forecast adjustments).
  let handledComposable = false;
  let directRes = null;
  if (isSupabaseConfigured()) {
    try {
      const sbAdm = getSupabaseAdmin();
      const { checkCashAdjustmentsSchemaStatus } = await import("./cashAdjustmentsSchemaStatus.js");
      const adjSchema = await checkCashAdjustmentsSchemaStatus(sbAdm);
      if (adjSchema.schemaReady) {
        const sbCtxOffset = await resolveSupabaseSheetContext({
          spreadsheetId: cleanClientSheetId,
          clientName: clientName || "",
        }).catch(() => null);
        if (sbCtxOffset?.clientId) {
          const { resolveComposableCategoryMeta } = await import("./cashAdjustmentsCompiler.js");
          const meta = resolveComposableCategoryMeta(rowNum);
          if (meta) {
            const { loadTenantKeyInfo, computeFyCalendar } = await import("./tenantKeyInfoService.js");
            const tkiOff = await loadTenantKeyInfo(sbCtxOffset.clientId, { supabase: sbAdm }).catch(() => null);
            const calOff =
              tkiOff?.bridgeFyCalendar ||
              tkiOff?.fyCalendar ||
              (tkiOff?.fy_start_date ? computeFyCalendar(tkiOff.sheet_fy_start_date || tkiOff.fy_start_date) : null);
            const colIdxToYm = (ci) => {
              if (!Number.isInteger(ci) || ci < 1 || !Array.isArray(calOff?.months)) return "";
              return String(calOff.months[ci - 1]?.ym || "").trim();
            };
            const effTargetYm = /^\d{4}-\d{2}$/.test(String(targetPeriodYm || "").trim())
              ? String(targetPeriodYm).trim()
              : colIdxToYm(resolvedTargetColIdx);
            const effNextYm = /^\d{4}-\d{2}$/.test(String(nextPeriodYm || "").trim())
              ? String(nextPeriodYm).trim()
              : colIdxToYm(resolvedNextColIdx);

            if (/^\d{4}-\d{2}$/.test(effTargetYm) && /^\d{4}-\d{2}$/.test(effNextYm)) {
              const {
                upsertReconPinCashAdjustment,
                applyReconCarryoverCashAdjustment,
              } = await import("./cashAdjustmentsService.js");
              const { ensurePreReconCashflowSnapshot } = await import("./cashflowSnapshotsService.js");

              // Snapshot pre_recon baseline before writing target month recon pin
              if (targetFormulaSpec) {
                await ensurePreReconCashflowSnapshot({
                  supabase: sbAdm,
                  clientId: sbCtxOffset.clientId,
                  clientName: sbCtxOffset.clientName,
                  periodYm: effTargetYm,
                  capturedBy: "eom_recon",
                });
                await upsertReconPinCashAdjustment({
                  supabase: sbAdm,
                  sbCtx: sbCtxOffset,
                  targetRowKey: meta.targetRowKey,
                  periodYm: effTargetYm,
                  actualAmount: Number(targetFormulaSpec.actualAmount) || 0,
                  reconKind: targetFormulaSpec.kind || "single_recon",
                  note: targetNote,
                  metadata: {
                    ...(modelledBaseSnapshot !== undefined
                      ? { modelledBaseSnapshot: Math.round((Number(modelledBaseSnapshot) || 0) * 100) / 100 }
                      : {}),
                  },
                  userEmail: "eom_recon",
                  commitEngine: false,
                });
              }

              // Derive carry-over numeric amount
              const isClear = Boolean(
                clearNextOnly ||
                  (nextValue === "" && carryOverAmount === undefined && !nextValueSpec)
              );
              let resolvedCarryAmt = 0;
              if (!isClear) {
                if (carryOverAmount !== undefined && carryOverAmount !== null && carryOverAmount !== "") {
                  resolvedCarryAmt = Number(carryOverAmount) || 0;
                } else if (typeof safeNextVal === "number" && Number.isFinite(safeNextVal)) {
                  resolvedCarryAmt = safeNextVal;
                } else if (typeof safeNextVal === "string" && !safeNextVal.startsWith("=")) {
                  resolvedCarryAmt = parseFloat(safeNextVal.replace(/[£$€,\s]/g, "")) || 0;
                } else if (targetFormulaSpec && modelledBaseSnapshot !== undefined) {
                  resolvedCarryAmt = -(
                    (Number(targetFormulaSpec.actualAmount) || 0) -
                    (Number(modelledBaseSnapshot) || 0) -
                    (Number(permanentFxImpact) || 0)
                  );
                } else {
                  resolvedCarryAmt = NaN;
                }
              }

              if (isClear || Number.isFinite(resolvedCarryAmt)) {
                // Collect unreconciled bank item fingerprints from target month if not explicitly passed
                let snapFingerprints = Array.isArray(unreconciledFingerprints)
                  ? unreconciledFingerprints.slice(0, 100)
                  : [];
                if (!isClear && snapFingerprints.length === 0 && adjSchema.itemsMetadataReady) {
                  try {
                    const monthKey4 = `${effTargetYm.slice(2, 4)}${effTargetYm.slice(5, 7)}`;
                    const { data: unrecRows } = await sbAdm
                      .from("bank_recon_items")
                      .select("id, txn_date, payee, particulars, out_amount, in_amount, category")
                      .eq("client_id", sbAdm ? sbCtxOffset.clientId : "")
                      .eq("month_key", monthKey4)
                      .eq("item_type", "unreconciled")
                      .limit(200);
                    snapFingerprints = (unrecRows || [])
                      .map((ur) => ({
                        id: ur.id,
                        date: String(ur.txn_date || "").slice(0, 10),
                        payee: String(ur.payee || "").slice(0, 80),
                        amount: Math.round(((Number(ur.in_amount) || 0) - (Number(ur.out_amount) || 0)) * 100) / 100,
                        category: String(ur.category || "").slice(0, 60),
                      }))
                      .slice(0, 100);
                  } catch { }
                }

                await applyReconCarryoverCashAdjustment({
                  supabase: sbAdm,
                  sbCtx: sbCtxOffset,
                  targetRowKey: meta.targetRowKey,
                  targetPeriodYm: effTargetYm,
                  nextPeriodYm: effNextYm,
                  carryOverAmount: isClear ? 0 : Math.round(resolvedCarryAmt * 100) / 100,
                  clearOnly: isClear,
                  offsetMode: offsetMode === "linked" || nextValueSpec?.kind === "linked_offset" ? "linked" : "custom",
                  nextNote,
                  metadata: {
                    ...(modelledBaseSnapshot !== undefined
                      ? { modelledBaseSnapshot: Math.round((Number(modelledBaseSnapshot) || 0) * 100) / 100 }
                      : {}),
                    ...(permanentFxImpact !== undefined
                      ? { permanentFxImpact: Math.round((Number(permanentFxImpact) || 0) * 100) / 100 }
                      : {}),
                    ...(snapFingerprints.length > 0 ? { unreconciledFingerprints: snapFingerprints } : {}),
                  },
                  userEmail: "eom_recon",
                  commitEngine: true,
                });

                handledComposable = true;
                directRes = {
                  handled: true,
                  success: true,
                  clientName: sbCtxOffset.clientName,
                  masterSheetId: sbCtxOffset.masterSheetId,
                };
              }
            }
          }
        }
      }
    } catch (compErr) {
      console.warn("[applyCashFutureOffset] Composable path fallback:", compErr?.message || compErr);
    }
  }

  if (!handledComposable) {
    directRes = await saveCashflowReconCellsDirect({
      clientSheetId: cleanClientSheetId,
      clientName: clientName || "",
      updates: directUpdates,
      notes: directNotes,
      isAdmin,
      cashTabSheetId: 0,
      skipComposableSync: false,
    });
  }

  if (!directRes?.handled) {
    const activeSheets = await ensureSheets();
    // 1. Update cell notes first (if provided) via spreadsheets.batchUpdate
    const noteRequests = [];
    if (
      (targetNote !== undefined && Number.isInteger(resolvedTargetColIdx) && resolvedTargetColIdx >= 1 && resolvedTargetColIdx <= 50) ||
      (nextNote !== undefined && Number.isInteger(resolvedNextColIdx) && resolvedNextColIdx >= 1 && resolvedNextColIdx <= 50)
    ) {
      const resolvedCashTabGid = await getSheetGid(activeSheets, cleanClientSheetId, "Cash");
      if (targetNote !== undefined && Number.isInteger(resolvedTargetColIdx) && resolvedTargetColIdx >= 1 && resolvedTargetColIdx <= 50) {
        noteRequests.push({
          updateCells: {
            range: {
              sheetId: resolvedCashTabGid,
              startRowIndex: rowNum - 1,
              endRowIndex: rowNum,
              startColumnIndex: resolvedTargetColIdx,
              endColumnIndex: resolvedTargetColIdx + 1
            },
            rows: [{ values: [{ note: targetNote || "" }] }],
            fields: "note"
          }
        });
      }

      if (nextNote !== undefined && Number.isInteger(resolvedNextColIdx) && resolvedNextColIdx >= 1 && resolvedNextColIdx <= 50) {
        noteRequests.push({
          updateCells: {
            range: {
              sheetId: resolvedCashTabGid,
              startRowIndex: rowNum - 1,
              endRowIndex: rowNum,
              startColumnIndex: resolvedNextColIdx,
              endColumnIndex: resolvedNextColIdx + 1
            },
            rows: [{ values: [{ note: nextNote || "" }] }],
            fields: "note"
          }
        });
      }
    }

    if (noteRequests.length > 0) {
      await withRetry(() => activeSheets.spreadsheets.batchUpdate({
        spreadsheetId: cleanClientSheetId,
        requestBody: { requests: noteRequests },
        _skipFormulaRecompute: true,
      }));
    }

    // 2. Update value(s) / formula(s)
    const valueData = [];
    if (effectiveTargetValue !== undefined && cleanTargetCol && /^[B-Z]$|^[A-Z]{2}$/.test(cleanTargetCol)) {
      const cleanTargetVal = typeof effectiveTargetValue === "string" ? effectiveTargetValue.trim().replace(/^['’]=/, "=") : effectiveTargetValue;
      let safeTargetVal = sanitizeCashAdjustmentInput(cleanTargetVal ?? "");
      if (!isAdmin && typeof safeTargetVal === "string" && safeTargetVal.startsWith("=")) {
        if (/^=[0-9+\-*/().\s]+$/.test(safeTargetVal)) {
          const evT = evaluateSafeArithmetic(safeTargetVal);
          const resolvedTarget =
            typeof evT === "number" && isFinite(evT)
              ? Math.round(evT * 100) / 100
              : null;
          safeTargetVal = resolvedTarget !== null ? resolvedTarget : sanitizeFormulaInput(safeTargetVal.replace(/^=+/, ""));
        } else if (!isAllowedNonAdminReconFormula_(safeTargetVal)) {
          safeTargetVal = sanitizeFormulaInput(safeTargetVal.replace(/^=+/, ""));
        }
      }
      valueData.push({
        range: `Cash!${cleanTargetCol}${rowNum}`,
        values: [[safeTargetVal]]
      });
    }

    valueData.push({
      range: `Cash!${cleanNextCol}${rowNum}`,
      values: [[safeNextVal]]
    });

    await withRetry(() => activeSheets.spreadsheets.values.batchUpdate({
      spreadsheetId: cleanClientSheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: valueData
      }
    }));
  }

  await invalidatePmaClientCache(cleanClientSheetId, directRes?.masterSheetId || null, ["cash"]).catch(() => { });

  try {
    waitUntil((async () => {
      let resolvedClient = directRes?.clientName || clientName || "";
      if (!resolvedClient) {
        resolvedClient = await resolveClientNameBySheetId(await ensureSheets(), cleanClientSheetId, automationCommanderSheetId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: resolvedClient,
        category: "CASH_RECON",
        action: "Cash Future Offset Applied",
        summary: `Applied future-month cash offset on row ${rowNum} (${cleanNextCol}${rowNum}: ${safeNextVal})`,
        details: {
          tab: "Cash",
          sheetRow: rowNum,
          targetColLetter: cleanTargetCol,
          nextColLetter: cleanNextCol,
          nextValue: safeNextVal,
          clientName: resolvedClient
        }
      });
    })().catch(e => console.error("PMA log failed:", e)));
  } catch { }

  return {
    success: true,
    sheetRow: rowNum,
    nextValue: safeNextVal,
    targetNote,
    nextNote
  };
}

/**
 * Batch match actuals: applies recon adjustment formulas and marks cells resolved in a single batch
 */
export async function batchMatchCashflowActuals({
  clientSheetId,
  cashTabSheetId = undefined,
  colIdx,
  colLetter,
  adjustments = [], // array of { sheetRow?, rowKey?, formula?, formulaSpec?, note? }
  resolvedRows = [], // array of sheetRow numbers to mark resolved
  resolvedRowKeys = [], // array of semantic rowKeys to mark resolved
  clientName,
  automationCommanderSheetId,
  isAdmin = false
}) {
  const { colIdx: colIndex, colLetter: cleanCol } = resolveReconCol_(colIdx, colLetter);
  if (!clientSheetId || !cleanCol || !Number.isInteger(colIndex)) {
    throw new Error("Missing clientSheetId or Cash column identifier");
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  const cleanClientSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const ALLOWED_ADJUSTMENT_ROWS = new Set([7, 9, 11, 13, 14, 15, 17, 19, 20, 21, 22, 25, 27, 29, 30]);
  if (!/^[B-Z]$|^[A-Z]{2}$/.test(cleanCol) || isNaN(colIndex) || colIndex < 1 || colIndex > 260 || colIndexToLetter(colIndex + 1) !== cleanCol) {
    throw new Error("Invalid Cash column");
  }

  const validResolvedRowsSet = new Set();
  for (const r of resolvedRows || []) {
    const n = parseInt(r, 10);
    if (!isNaN(n) && n >= 3 && n <= 80) validResolvedRowsSet.add(n);
  }
  for (const rk of resolvedRowKeys || []) {
    const n = resolveReconRowNum_(null, rk);
    if (!isNaN(n) && n >= 3 && n <= 80) validResolvedRowsSet.add(n);
  }
  const validResolvedRows = Array.from(validResolvedRowsSet);

  const normalizedAdjustments = (adjustments || [])
    .map((adj) => {
      const rowNum = resolveReconRowNum_(adj?.sheetRow, adj?.rowKey);
      const formula = adj?.formulaSpec
        ? synthesizeReconFormulaFromSpec_(adj.formulaSpec, (ci, cl) => resolveReconCol_(ci ?? colIndex, cl ?? cleanCol).colLetter)
        : adj?.formula;
      return { ...adj, rowNum, formula };
    })
    .filter((adj) => ALLOWED_ADJUSTMENT_ROWS.has(adj.rowNum));

  if (normalizedAdjustments.length > 0) {
    const hasG1 = normalizedAdjustments.some(a => typeof a?.formula === "string" && a.formula.includes("KeyInfo!$G$1"));
    if (hasG1) {
      await ensureClientReconSheetUrl_(sheets, cleanClientSheetId, automationCommanderSheetId, clientName);
    }
  }

  const directUpdates = normalizedAdjustments.map(adj => ({
    rowNum: adj.rowNum,
    colIdx: colIndex,
    colLetter: cleanCol,
    value: adj.formula,
    formulaSpec: adj.formulaSpec || null,
  }));
  const directNotes = normalizedAdjustments
    .filter(adj => adj?.note !== undefined)
    .map(adj => ({
      rowNum: adj.rowNum,
      colIdx: colIndex,
      colLetter: cleanCol,
      note: String(adj.note || ""),
    }));
  const directBgChanges = validResolvedRows.map(rowNum => ({
    rowNum,
    colIdx: colIndex,
    backgroundColor: RESOLVED_GREEN_RGB,
    resolved: true,
  }));

  const directRes = await saveCashflowReconCellsDirect({
    clientSheetId: cleanClientSheetId,
    clientName: clientName || "",
    updates: directUpdates,
    notes: directNotes,
    bgChanges: directBgChanges,
    isAdmin,
    cashTabSheetId: 0,
  });

  if (!directRes?.handled) {
    const activeSheets = await ensureSheets();
    const resolvedCashTabGid = (validResolvedRows.length > 0 || normalizedAdjustments.some(adj => adj?.note !== undefined))
      ? await getSheetGid(activeSheets, cleanClientSheetId, "Cash")
      : null;
    // 1. Batch update resolved background colors and optional cell notes FIRST while the sheet is idle (<1s)
    const formatRequests = validResolvedRows.map(rowNum => ({
      repeatCell: {
        range: {
          sheetId: resolvedCashTabGid,
          startRowIndex: rowNum - 1,
          endRowIndex: rowNum,
          startColumnIndex: colIndex,
          endColumnIndex: colIndex + 1
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: RESOLVED_GREEN_RGB
          }
        },
        fields: "userEnteredFormat.backgroundColor"
      }
    }));

    const noteRequests = normalizedAdjustments
      .filter(adj => adj?.note !== undefined)
      .map(adj => {
        const rowNum = adj.rowNum;
        return {
          updateCells: {
            range: {
              sheetId: resolvedCashTabGid,
              startRowIndex: rowNum - 1,
              endRowIndex: rowNum,
              startColumnIndex: colIndex,
              endColumnIndex: colIndex + 1
            },
            rows: [{ values: [{ note: String(adj.note || "") }] }],
            fields: "note"
          }
        };
      });

    const cellRequests = [...formatRequests, ...noteRequests];
    if (cellRequests.length > 0 && resolvedCashTabGid !== null && resolvedCashTabGid !== undefined) {
      await withRetry(() => activeSheets.spreadsheets.batchUpdate({
        spreadsheetId: cleanClientSheetId,
        requestBody: {
          requests: cellRequests
        }
      }));
    }

    // 2. Batch update adjustment formulas SECOND so formatting never waits on formula recalculation
    if (normalizedAdjustments.length > 0) {
      const dataUpdates = normalizedAdjustments.map(adj => {
        const cleanFormula = typeof adj.formula === "string" ? adj.formula.trim().replace(/^['’]=/, "=") : adj.formula;
        let finalVal = sanitizeCashAdjustmentInput(cleanFormula);
        if (!isAdmin && typeof finalVal === "string" && finalVal.startsWith("=")) {
          if (/^=[0-9+\-*/().\s]+$/.test(finalVal)) {
            const evaluated = evaluateSafeArithmetic(finalVal);
            const resolved = typeof evaluated === "number" && isFinite(evaluated) ? Math.round(evaluated * 100) / 100 : null;
            finalVal = resolved !== null ? resolved : sanitizeFormulaInput(finalVal.replace(/^=+/, ""));
          } else if (!isAllowedNonAdminReconFormula_(finalVal)) {
            finalVal = sanitizeFormulaInput(finalVal.replace(/^=+/, ""));
          }
        }
        return {
          range: `Cash!${cleanCol}${adj.rowNum}`,
          values: [[finalVal]]
        };
      });

      if (dataUpdates.length > 0) {
        await withRetry(() => activeSheets.spreadsheets.values.batchUpdate({
          spreadsheetId: cleanClientSheetId,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: dataUpdates
          }
        }));
      }
    }
  }

  await invalidatePmaClientCache(cleanClientSheetId, directRes?.masterSheetId || null, ["cash"]).catch(() => { });

  try {
    waitUntil((async () => {
      let resolvedClient = directRes?.clientName || clientName || "";
      if (!resolvedClient) {
        resolvedClient = await resolveClientNameBySheetId(await ensureSheets(), cleanClientSheetId, automationCommanderSheetId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: resolvedClient,
        category: "CASH_RECON",
        action: "Matched Actuals Applied",
        summary: `Applied actuals matching and resolved ${resolvedRows.length} items in target month ${colLetter}`,
        details: {
          tab: "Cash",
          colLetter,
          adjustmentsCount: adjustments.length,
          resolvedCount: resolvedRows.length,
          clientName: resolvedClient
        }
      });
    })().catch(e => console.error("PMA log failed:", e)));
  } catch { }

  return { success: true, count: adjustments.length };
}

/**
 * Updates cell DA1 (Accounting platform: Xero or Quickbooks) on the Recon Sheet
 */
export async function setReconDa1Platform({
  reconSheetId,
  tabName,
  platform,
  clientName = "",
}) {
  if (!reconSheetId || !tabName || !platform) {
    throw new Error("Missing parameters for setReconDa1Platform");
  }
  const cleanTab = String(tabName || "").trim();
  if (!/^\d{4}$/.test(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  tabName = cleanTab;
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);
  const directRes = await setReconDa1PlatformDirect({
    reconSheetId: cleanId,
    tabName,
    platform,
    clientName,
  });
  if (directRes?.handled) {
    return { success: true, platform: directRes.platform };
  }

  const cleanPlatform = platform.toLowerCase().includes("quick") ? "Quickbooks" : "Xero";
  const sheets = await getSheetsClient();
  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: cleanId,
    range: `'${tabName}'!DA1`,
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: [[cleanPlatform]]
    }
  }));
  return { success: true, platform: cleanPlatform };
}

/**
 * Sets the "Reconciled & complete for P&L" status in cell CR2 (and CR1 header) of the Recon Sheet
 */
export async function setReconMonthReadyStatus({
  reconSheetId,
  tabName,
  isComplete,
  clientName,
  automationCommanderSheetId
}) {
  if (!reconSheetId || !tabName) {
    throw new Error("Missing reconSheetId or tabName");
  }
  const cleanTab = String(tabName || "").trim();
  if (!/^\d{4}$/.test(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  tabName = cleanTab;
  const boolVal = Boolean(isComplete);
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);

  const directRes = await setReconMonthReadyStatusDirect({
    reconSheetId: cleanId,
    tabName,
    isComplete: boolVal,
    clientName,
  });
  if (directRes?.handled) {
    const resolvedClient = directRes.clientName || clientName || "";
    const _pmaReadyLog = logPmaActivity(null, {
      automationCommanderSheetId,
      clientName: resolvedClient,
      category: "CASH_RECON",
      action: boolVal ? "Month marked complete for P&L" : "Month marked in-progress",
      summary: `${boolVal ? "Marked complete for P&L" : "Marked in-progress"} on ${tabName}!CR2`,
      details: {
        tab: tabName,
        cellRef: "CR2",
        isComplete: boolVal,
        clientName: resolvedClient
      }
    }).catch(e => console.error("PMA log failed:", e));
    try { waitUntil(_pmaReadyLog); } catch { }
    return { success: true, isComplete: boolVal };
  }

  const sheets = await getSheetsClient();

  await withRetry(() => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: cleanId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: [
        {
          range: `'${tabName}'!CR1`,
          values: [["Month ready:"]]
        },
        {
          range: `'${tabName}'!CR2`,
          values: [[boolVal]]
        }
      ]
    }
  }));

  let resolvedClient = clientName || "";
  if (!resolvedClient && automationCommanderSheetId) {
    resolvedClient = await resolveClientNameBySheetId(sheets, cleanId, automationCommanderSheetId);
  }

  const _pmaReadyLog = logPmaActivity(sheets, {
    automationCommanderSheetId,
    clientName: resolvedClient,
    category: "CASH_RECON",
    action: boolVal ? "Month marked complete for P&L" : "Month marked in-progress",
    summary: `${boolVal ? "Marked complete for P&L" : "Marked in-progress"} on ${tabName}!CR2`,
    details: {
      tab: tabName,
      cellRef: "CR2",
      isComplete: boolVal,
      clientName: resolvedClient
    }
  }).catch(e => console.error("PMA log failed:", e));
  try { waitUntil(_pmaReadyLog); } catch { }

  return { success: true, isComplete: boolVal };
}

/**
 * Dismisses "new" badges on bank transactions by resetting background color of columns B:P to white
 */
export async function dismissNewBankTransactions({
  reconSheetId,
  tabName,
  clientName,
  automationCommanderSheetId
}) {
  if (!reconSheetId || !tabName) {
    throw new Error("Missing reconSheetId or tabName");
  }
  const cleanTab = String(tabName || "").trim();
  if (!/^\d{4}$/.test(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  tabName = cleanTab;
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);

  const directRes = await dismissNewBankTransactionsDirect({
    reconSheetId: cleanId,
    tabName,
    clientName,
  });
  if (directRes?.handled) {
    const resolvedClient = directRes.clientName || clientName || "";
    const _pmaDismissLog = logPmaActivity(null, {
      automationCommanderSheetId,
      clientName: resolvedClient,
      category: "CASH_RECON",
      action: "New transactions dismissed",
      summary: `Dismissed new bank transaction highlights on ${tabName}`,
      details: {
        tabName,
        clientName: resolvedClient
      }
    }).catch(e => console.error("PMA log failed:", e));
    try { waitUntil(_pmaDismissLog); } catch { }
    return { success: true };
  }

  const sheets = await getSheetsClient();
  const tabGid = await getSheetGid(sheets, cleanId, tabName);

  // Reset background color of B3:P200 to white
  await withRetry(() => sheets.spreadsheets.batchUpdate({
    spreadsheetId: cleanId,
    requestBody: {
      requests: [{
        repeatCell: {
          range: {
            sheetId: tabGid,
            startRowIndex: 2, // Row 3
            endRowIndex: 200,
            startColumnIndex: 1, // Col B
            endColumnIndex: 16   // Col P
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: WHITE_RGB
            }
          },
          fields: "userEnteredFormat.backgroundColor"
        }
      }]
    }
  }));

  let resolvedClient = clientName || "";
  if (!resolvedClient && automationCommanderSheetId) {
    resolvedClient = await resolveClientNameBySheetId(sheets, cleanId, automationCommanderSheetId);
  }

  const _pmaDismissLog = logPmaActivity(sheets, {
    automationCommanderSheetId,
    clientName: resolvedClient,
    category: "CASH_RECON",
    action: "New transactions dismissed",
    summary: `Dismissed new bank transaction highlights on ${tabName}`,
    details: {
      tabName,
      clientName: resolvedClient
    }
  }).catch(e => console.error("PMA log failed:", e));
  try { waitUntil(_pmaDismissLog); } catch { }

  return { success: true };
}

export { computeSplitTaxTransferAllocation } from "../utils/cashflowHorizonAndBasisHelper.js";

/**
 * Option A atomic split reconciliation for combined Tax transfers (Corporation tax & VAT).
 * Applies separate `single_recon` pins to Corporation tax and VAT adjustment rows
 * in the target month, and optionally writes two separate `recon_carryover` make-up
 * items into the following month.
 */
export async function applySplitTaxTransferRecon({
  clientSheetId = undefined,
  clientName = "",
  automationCommanderSheetId = undefined,
  isAdmin = false,
  targetColIdx = undefined,
  targetColLetter = "",
  targetPeriodYm = "",
  nextColIdx = undefined,
  nextColLetter = "",
  nextPeriodYm = "",
  corpBaseRowKey = "t1_corporation_tax",
  corpBaseSheetRow = 19,
  corpAdjRowKey = "t1_corporation_tax_adjustment",
  corpAdjSheetRow = 20,
  vatBaseRowKey = "t1_vat",
  vatBaseSheetRow = 21,
  vatAdjRowKey = "t1_vat_adjustment",
  vatAdjSheetRow = 22,
  corpBaseSnapshot = 0,
  vatBaseSnapshot = 0,
  corpActualAmount = 0,
  vatActualAmount = 0,
  deferToNextMonth = false,
  corpCarryOverAmount = 0,
  vatCarryOverAmount = 0,
  offsetMode = "custom",
  corpTargetNote = "",
  vatTargetNote = "",
  corpNextNote = "",
  vatNextNote = "",
  markResolved = true,
} = {}) {
  const { colIdx: resolvedTargetIdx, colLetter: resolvedTargetLetter } = resolveReconCol_(targetColIdx, targetColLetter);
  if (!clientSheetId || !Number.isInteger(resolvedTargetIdx) || !resolvedTargetLetter) {
    throw new Error("Missing client workspace or target column for split tax transfer recon.");
  }

  const cleanCorpActual = Math.round((Number(corpActualAmount) || 0) * 100) / 100;
  const cleanVatActual = Math.round((Number(vatActualAmount) || 0) * 100) / 100;
  const cleanCorpCarry = Math.round((Number(corpCarryOverAmount) || 0) * 100) / 100;
  const cleanVatCarry = Math.round((Number(vatCarryOverAmount) || 0) * 100) / 100;
  const effOffsetMode = offsetMode === "linked" ? "linked" : "custom";

  const corpFormula = `${resolvedTargetLetter}${Number(corpBaseSheetRow) || 19}`;
  const vatFormula = `${resolvedTargetLetter}${Number(vatBaseSheetRow) || 21}`;
  const corpTargetFormula = `=${cleanCorpActual.toFixed(2)}-${corpFormula}`;
  const vatTargetFormula = `=${cleanVatActual.toFixed(2)}-${vatFormula}`;

  const corpTargetSpec = {
    kind: "single_recon",
    actualAmount: cleanCorpActual,
    baseRowKey: corpBaseRowKey,
    ...(corpBaseSheetRow ? { baseSheetRow: corpBaseSheetRow } : {}),
    colIdx: resolvedTargetIdx,
    colLetter: resolvedTargetLetter,
  };
  const vatTargetSpec = {
    kind: "single_recon",
    actualAmount: cleanVatActual,
    baseRowKey: vatBaseRowKey,
    ...(vatBaseSheetRow ? { baseSheetRow: vatBaseSheetRow } : {}),
    colIdx: resolvedTargetIdx,
    colLetter: resolvedTargetLetter,
  };

  const canDefer =
    Boolean(deferToNextMonth) &&
    (Number.isInteger(Number(nextColIdx)) || /^\d{4}-\d{2}$/.test(String(nextPeriodYm || "")));

  if (canDefer) {
    const { colIdx: resolvedNextIdx, colLetter: resolvedNextLetter } = resolveReconCol_(nextColIdx, nextColLetter);
    await applyCashFutureOffset({
      clientSheetId,
      sheetRow: corpAdjSheetRow,
      rowKey: corpAdjRowKey,
      targetColIdx: resolvedTargetIdx,
      targetColLetter: resolvedTargetLetter,
      targetPeriodYm,
      nextColIdx: resolvedNextIdx,
      nextColLetter: resolvedNextLetter,
      nextPeriodYm,
      targetValue: corpTargetFormula,
      targetFormulaSpec: corpTargetSpec,
      nextValue: effOffsetMode === "linked" ? `=-${resolvedTargetLetter}${corpAdjSheetRow}` : String(cleanCorpCarry),
      nextValueSpec:
        effOffsetMode === "linked"
          ? {
              kind: "linked_offset",
              sourceRowKey: corpAdjRowKey,
              sourceSheetRow: corpAdjSheetRow,
              targetColIdx: resolvedTargetIdx,
              targetColLetter: resolvedTargetLetter,
            }
          : null,
      carryOverAmount: cleanCorpCarry,
      clearNextOnly: Math.abs(cleanCorpCarry) < 0.005 && effOffsetMode !== "linked",
      offsetMode: effOffsetMode,
      modelledBaseSnapshot: Number(corpBaseSnapshot) || 0,
      targetNote: corpTargetNote || undefined,
      nextNote: corpNextNote || undefined,
      clientName,
      automationCommanderSheetId,
      isAdmin,
    });

    await applyCashFutureOffset({
      clientSheetId,
      sheetRow: vatAdjSheetRow,
      rowKey: vatAdjRowKey,
      targetColIdx: resolvedTargetIdx,
      targetColLetter: resolvedTargetLetter,
      targetPeriodYm,
      nextColIdx: resolvedNextIdx,
      nextColLetter: resolvedNextLetter,
      nextPeriodYm,
      targetValue: vatTargetFormula,
      targetFormulaSpec: vatTargetSpec,
      nextValue: effOffsetMode === "linked" ? `=-${resolvedTargetLetter}${vatAdjSheetRow}` : String(cleanVatCarry),
      nextValueSpec:
        effOffsetMode === "linked"
          ? {
              kind: "linked_offset",
              sourceRowKey: vatAdjRowKey,
              sourceSheetRow: vatAdjSheetRow,
              targetColIdx: resolvedTargetIdx,
              targetColLetter: resolvedTargetLetter,
            }
          : null,
      carryOverAmount: cleanVatCarry,
      clearNextOnly: Math.abs(cleanVatCarry) < 0.005 && effOffsetMode !== "linked",
      offsetMode: effOffsetMode,
      modelledBaseSnapshot: Number(vatBaseSnapshot) || 0,
      targetNote: vatTargetNote || undefined,
      nextNote: vatNextNote || undefined,
      clientName,
      automationCommanderSheetId,
      isAdmin,
    });

    if (markResolved) {
      await batchMatchCashflowActuals({
        clientSheetId,
        colIdx: resolvedTargetIdx,
        colLetter: resolvedTargetLetter,
        adjustments: [],
        resolvedRows: [corpBaseSheetRow, vatBaseSheetRow].filter(Boolean),
        resolvedRowKeys: [corpBaseRowKey, vatBaseRowKey].filter(Boolean),
        clientName,
        automationCommanderSheetId,
        isAdmin,
      }).catch(() => {});
    }
  } else {
    await batchMatchCashflowActuals({
      clientSheetId,
      colIdx: resolvedTargetIdx,
      colLetter: resolvedTargetLetter,
      adjustments: [
        {
          rowKey: corpAdjRowKey,
          ...(corpAdjSheetRow ? { sheetRow: corpAdjSheetRow } : {}),
          formula: corpTargetFormula,
          formulaSpec: corpTargetSpec,
          ...(corpTargetNote ? { note: corpTargetNote } : {}),
        },
        {
          rowKey: vatAdjRowKey,
          ...(vatAdjSheetRow ? { sheetRow: vatAdjSheetRow } : {}),
          formula: vatTargetFormula,
          formulaSpec: vatTargetSpec,
          ...(vatTargetNote ? { note: vatTargetNote } : {}),
        },
      ],
      resolvedRows: markResolved ? [corpBaseSheetRow, vatBaseSheetRow].filter(Boolean) : [],
      resolvedRowKeys: markResolved ? [corpBaseRowKey, vatBaseRowKey].filter(Boolean) : [],
      clientName,
      automationCommanderSheetId,
      isAdmin,
    });
  }

  return {
    success: true,
    corpActualAmount: cleanCorpActual,
    vatActualAmount: cleanVatActual,
    deferredToNextMonth: canDefer,
    corpCarryOverAmount: canDefer ? cleanCorpCarry : 0,
    vatCarryOverAmount: canDefer ? cleanVatCarry : 0,
  };
}

const RECON_ITEM_UUID_RE_ = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECON_ISO_DATE_RE_ = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const RECON_SETTLED_STATUS_RE_ = /^(paid|complete|part-paid\s*\(paid\)|void|deleted|cancelled)$/i;

/**
 * Shifts the expected payment date of an unpaid Confirmed invoice or direct cost
 * by recomputing `days_to_pay` relative to its anchor date (`send_date` or
 * `received_date`), syncing relational projections and the Client Sheet Bridge.
 */
export async function shiftReconJobItemExpectedPaymentDate({
  clientSheetId,
  clientName = "",
  entityType,
  entityUuid,
  targetPaymentDate,
  userEmail = "eom_recon",
  automationCommanderSheetId = "",
}) {
  if (entityType !== "invoice" && entityType !== "direct_cost") {
    throw new Error("Invalid entityType: expected 'invoice' or 'direct_cost'.");
  }
  const cleanUuid = String(entityUuid || "").trim();
  if (!RECON_ITEM_UUID_RE_.test(cleanUuid)) {
    throw new Error("Invalid item identifier.");
  }
  const cleanDateStr = String(targetPaymentDate || "").trim();
  const dm = RECON_ISO_DATE_RE_.exec(cleanDateStr);
  if (!dm) {
    throw new Error("Invalid targetPaymentDate: expected YYYY-MM-DD.");
  }
  const tYear = Number(dm[1]);
  const tMonth = Number(dm[2]);
  const tDay = Number(dm[3]);
  const targetDateUtc = new Date(Date.UTC(tYear, tMonth - 1, tDay));
  if (
    targetDateUtc.getUTCFullYear() !== tYear ||
    targetDateUtc.getUTCMonth() !== tMonth - 1 ||
    targetDateUtc.getUTCDate() !== tDay
  ) {
    throw new Error("Invalid calendar date.");
  }

  if (!isSupabaseConfigured()) {
    throw new Error("Database is not configured.");
  }
  const cleanClientSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanClientSheetId,
    clientName: String(clientName || "").trim(),
  });
  if (!sbCtx?.clientId) {
    throw new Error("Client workspace could not be resolved.");
  }

  const supabase = getSupabaseAdmin();
  const tableName = entityType === "invoice" ? "pulse_job_invoices" : "pulse_job_expenses";
  const { data: itemRow, error: itemErr } = await supabase
    .from(tableName)
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("id", cleanUuid)
    .maybeSingle();
  if (itemErr) throw new Error(`Failed loading item: ${itemErr.message}`);
  if (!itemRow?.id) throw new Error("Item not found for this client.");

  if (RECON_SETTLED_STATUS_RE_.test(String(itemRow.status || "").trim())) {
    throw new Error("Paid or completed items cannot have their expected payment timing shifted.");
  }

  const { data: job, error: jobErr } = await supabase
    .from("pulse_jobs")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("id", itemRow.job_id)
    .maybeSingle();
  if (jobErr) throw new Error(`Failed loading parent job: ${jobErr.message}`);
  if (!job?.id) throw new Error("Parent job not found for this item.");

  const { parseConfirmedDate_ } = await import("./proactiveChecks.js");
  const anchorRaw = entityType === "invoice" ? itemRow.send_date : itemRow.received_date;
  const parsedAnchor = anchorRaw ? parseConfirmedDate_(anchorRaw) : null;
  const hasValidAnchor =
    parsedAnchor instanceof Date && !Number.isNaN(parsedAnchor.getTime());
  const anchorDateUtc = hasValidAnchor
    ? new Date(Date.UTC(parsedAnchor.getFullYear(), parsedAnchor.getMonth(), parsedAnchor.getDate()))
    : targetDateUtc;
  if (hasValidAnchor && targetDateUtc.getTime() < anchorDateUtc.getTime()) {
    throw new Error(
      `Expected payment date cannot be earlier than the ${entityType === "invoice" ? "invoice send" : "bill received"} date.`
    );
  }
  const newDaysToPay = Math.max(
    0,
    Math.min(1095, Math.round((targetDateUtc.getTime() - anchorDateUtc.getTime()) / 86400000))
  );

  const isInvoice = entityType === "invoice";
  const daysIdx = isInvoice ? 3 : 4;
  const entitySplitType = isInvoice ? "job_invoice" : "job_expense";
  const rawCells = Array.isArray(itemRow.raw_cells)
    ? [...itemRow.raw_cells]
    : isInvoice
      ? [
          itemRow.amount ?? "",
          itemRow.invoice_ref || "",
          itemRow.send_date || "",
          itemRow.days_to_pay ?? 30,
          itemRow.status || "",
          itemRow.of_which_recharged || "",
          itemRow.cost_month || "",
        ]
      : [
          itemRow.description || "",
          itemRow.amount ?? "",
          itemRow.vat_applicable || "",
          itemRow.received_date || "",
          itemRow.days_to_pay ?? 30,
          itemRow.status || "",
          itemRow.external_app_id || "",
        ];
  while (rawCells.length < 7) rawCells.push("");
  rawCells[daysIdx] = newDaysToPay;

  const customFormulas =
    itemRow.custom_formulas && typeof itemRow.custom_formulas === "object"
      ? { ...itemRow.custom_formulas }
      : {};
  delete customFormulas[String(daysIdx)];

  const timestamp = new Date().toISOString().slice(0, 10);
  const auditNote = `${timestamp}: Expected payment date moved to ${cleanDateStr} (${newDaysToPay} days to pay) by ${userEmail || "eom_recon"}.`;
  const cellNotes =
    itemRow.cell_notes && typeof itemRow.cell_notes === "object" ? { ...itemRow.cell_notes } : {};
  cellNotes[String(daysIdx)] = auditNote;

  const cleanedFieldFormulas =
    itemRow.field_formulas && typeof itemRow.field_formulas === "object"
      ? { ...itemRow.field_formulas }
      : {};
  delete cleanedFieldFormulas.days_to_pay;

  const { splitEntityFormulasAndNotes } = await import("./phase8BridgeLayoutService.js");
  const splitRes = splitEntityFormulasAndNotes({
    entityType: entitySplitType,
    record: {
      ...itemRow,
      field_formulas: cleanedFieldFormulas,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
    },
    tabName: "Confirmed",
  });
  /** @type {Record<string, any>} */
  const nextFieldFormulas = { ...splitRes.fieldFormulas };
  delete nextFieldFormulas.days_to_pay;

  const nextSemanticFormulas =
    itemRow.semantic_formulas && typeof itemRow.semantic_formulas === "object"
      ? { ...itemRow.semantic_formulas }
      : {};
  delete nextSemanticFormulas.days_to_pay;
  if (nextSemanticFormulas._exact && typeof nextSemanticFormulas._exact === "object") {
    nextSemanticFormulas._exact = { ...nextSemanticFormulas._exact };
    delete nextSemanticFormulas._exact.days_to_pay;
  }
  if (nextSemanticFormulas._computed && typeof nextSemanticFormulas._computed === "object") {
    nextSemanticFormulas._computed = { ...nextSemanticFormulas._computed };
    delete nextSemanticFormulas._computed.days_to_pay;
  }

  const { error: updErr } = await supabase
    .from(tableName)
    .update({
      days_to_pay: newDaysToPay,
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: nextFieldFormulas,
      field_notes: splitRes.fieldNotes,
      semantic_formulas: nextSemanticFormulas,
    })
    .eq("id", itemRow.id)
    .eq("client_id", sbCtx.clientId);
  if (updErr) throw new Error(`Failed updating expected payment timing: ${updErr.message}`);

  const { syncJobBridgeLayoutAfterDirectWrite } = await import("./phase8BridgeLayoutService.js");
  const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
  const { invalidateClientRelationalReconCache } = await import("./relationalReconService.js");

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
    tabName: "Confirmed",
    jobId: job.id,
    repackSlots: false,
  });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
    notesChangedTabs: ["Confirmed"],
    allowClearAllNotesTabs: ["Confirmed"],
    deferComparisonRecompute: true,
  });

  invalidateClientRelationalReconCache(sbCtx.clientName);
  await invalidatePmaClientCache(
    sbCtx.clientSheetId,
    sbCtx.masterSheetId,
    ["jobs", "invoices", "direct-costs", "cash", "views", "dashboard"]
  ).catch(() => {});

  try {
    await logPmaActivity(null, {
      automationCommanderSheetId,
      clientName: sbCtx.clientName,
      category: "CASH_RECON",
      action: isInvoice ? "Invoice Expected Payment Shifted" : "Direct Cost Expected Payment Shifted",
      summary: `Moved expected payment date to ${cleanDateStr} (${newDaysToPay} days to pay) for ${job.customer_name || job.job_name || entityType}`,
      details: {
        entityType,
        entityUuid: itemRow.id,
        jobId: job.id,
        targetPaymentDate: cleanDateStr,
        newDaysToPay,
        userEmail: userEmail || "eom_recon",
      },
    });
  } catch { }

  return {
    success: true,
    entityType,
    entityUuid: itemRow.id,
    newDaysToPay,
    targetPaymentDate: cleanDateStr,
  };
}


