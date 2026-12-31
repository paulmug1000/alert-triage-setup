import { getSheetsClient, withRetry, colLetterToNum, colIndexToLetter, getSheetGid, extractSheetIdFromUrl } from "./sheetsClient.js";
import { resolveClientNameBySheetId } from "./workspaces.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSessionUser } from "./authService.js";
import { isUserAuthorizedForClient, sanitizeFormulaInput, verifyUserAuthorizedForSheet, isReadOnlySession, canViewSalariesAndDividends, unwrapSheetId } from "./userPermissions.js";
import { sanitizeSpreadsheetTerms, parseLocaleNumberInput } from "../utils/helpers.js";
import { resolveCalendarFyLabel } from "../utils/fyLabelHelper.js";
import { memoryCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  buildRelationalSheetRowData,
  resolveAuthoritativeInputAnchor,
} from "./relationalInputsService.js";
import {
  updateViewCellDirect,
  spreadViewRowDirect,
  updateCellNoteDirect,
  validateSpreadViewRowRequest_,
  buildBudgetItemMetaByRow_,
  buildBudgetItemMetaByFyAndRow_,
} from "./relationalViewsService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { buildClientHeaderYmLookups } from "./phase8BridgeLayoutService.js";
import {
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  extractPayrollTaxTable,
  formatBudgetDateDMmmYy,
  formatBudgetMonthLabel,
  computeBudgetDefaultFyIndex,
  formatCleanFyLabel,
  isBudgetPerFyEnabled,
  mapBudgetColToCanonicalScalar,
  normalizeAssumedDirectCostsByFy,
  normalizeBudgetCommissionsByFy,
  normalizeBudgetPlannedBonuses,
  normalizeBudgetSalarySyncByFy,
  buildPublicBudgetLocksByFy,
} from "../utils/budgetCalcHelper.js";
import {
  normalizeBudgetNonOperatingByFy,
  normalizeCorpTaxConfig,
  redactBelowOperatingProfitForRestrictedUser,
} from "../utils/corpTaxCalcHelper.js";
import { DEFAULT_MATERNITY_POLICY, normalizeMaternityPolicy } from "../utils/salaryAdjustmentCore.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import {
  buildClientTargetsViewPayload,
  loadClientBudgetCommissionSuggestions,
} from "./budgetPmaService.js";
import {
  buildFinancialSheetRowData,
  canUseRelationalFinancialViewReads,
  loadRelationalFinancialGrids,
  loadRelationalKeyInfoContext,
} from "./relationalFinancialViewHelper.js";


const MONTH_NAMES = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
};

export const FULL_MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

const SHORT_MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

function formatBudgetSerialMonth_(val) {
  if (val === null || val === undefined || val === "") return val;
  const s = String(val).trim();
  if (!/^\d{5}(?:\.\d+)?$/.test(s)) return val;
  const serial = Number(s);
  if (!Number.isFinite(serial) || serial < 20000 || serial > 75000) return val;
  return formatBudgetDateDMmmYy(serial) || val;
}

export function normalizeBudgetSalaryDatesInMatrix_(matrix) {
  if (!Array.isArray(matrix)) return matrix;
  for (let rIdx = 57; rIdx <= 111 && rIdx < matrix.length; rIdx++) {
    const row = matrix[rIdx];
    if (!Array.isArray(row)) continue;
    for (const cIdx of [2, 3, 68, 69, 73, 74]) {
      if (row[cIdx]?.v !== undefined && row[cIdx]?.v !== "") {
        const formatted = formatBudgetSerialMonth_(row[cIdx].v);
        if (formatted !== row[cIdx].v) {
          row[cIdx] = { ...row[cIdx], v: formatted };
        }
      }
    }
  }
  return matrix;
}

export function parseMonthHeader(label) {
  if (!label || typeof label !== "string") return null;
  const match = label.trim().match(/^([A-Za-z]{3})\s*'?(\d{2,4})$/);
  if (!match) return null;
  const mStr = match[1].toLowerCase();
  const month = MONTH_NAMES[mStr];
  if (month === undefined) return null;
  let year = parseInt(match[2], 10);
  if (year < 100) year += 2000;
  return { month, year, label: `${match[1]} ${String(year).slice(-2)}`, isoMonth: `${year}-${String(month + 1).padStart(2, "0")}` };
}

export function getFullMonthYear(label) {
  const parsed = parseMonthHeader(label);
  if (parsed && FULL_MONTH_NAMES[parsed.month] !== undefined) {
    return `${FULL_MONTH_NAMES[parsed.month]} ${parsed.year}`;
  }
  return label ? String(label).trim() : "";
}

function colorToCss(rgbColor) {
  if (!rgbColor) return null;
  const r = Math.round((rgbColor.red ?? 0) * 255);
  const g = Math.round((rgbColor.green ?? 0) * 255);
  const b = Math.round((rgbColor.blue ?? 0) * 255);
  if (r === 255 && g === 255 && b === 255) return null; // Default pure white is treated as transparent/inherited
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

export function parseCell(cell) {
  if (!cell) return null;
  const val = cell.formattedValue ?? "";
  const fmt = cell.effectiveFormat || {};
  const bg = colorToCss(fmt.backgroundColor);
  const tf = fmt.textFormat || {};
  const fg = colorToCss(tf.foregroundColor);
  const align = fmt.horizontalAlignment ? fmt.horizontalAlignment.toLowerCase() : null;

  const borders = fmt.borders || {};
  const bt = borderToCss(borders.top);
  const bb = borderToCss(borders.bottom);
  const bl = borderToCss(borders.left);
  const br = borderToCss(borders.right);

  const res = {};
  if (val !== "") res.v = val;
  if (cell.note) res.note = cell.note;
  if (bg) res.bg = bg;
  if (fg) res.c = fg;
  if (tf.bold) res.b = true;
  if (tf.italic) res.i = true;
  if (align && align !== "left") res.a = align;
  if (bt) res.bt = bt;
  if (bb) res.bb = bb;
  if (bl) res.bl = bl;
  if (br) res.br = br;

  return Object.keys(res).length > 0 ? res : null;
}

const FIELDS = "sheets(properties.title,data.rowData.values(formattedValue,note,effectiveFormat(backgroundColor,textFormat(bold,italic,foregroundColor),horizontalAlignment,borders)))";

export function isBudgetCellEditable(sheetRow, colIdx) {
  const isMonthCol =
    (colIdx >= 6 && colIdx <= 17) ||
    (colIdx >= 21 && colIdx <= 32) ||
    (colIdx >= 36 && colIdx <= 47);

  // Rows 5-7: months
  if (sheetRow >= 5 && sheetRow <= 7) return isMonthCol;
  // Rows 13-15: months
  if (sheetRow >= 13 && sheetRow <= 15) return isMonthCol;
  // Employees: Rows 58-112, FY1 A-E (0-4), FY2 U (20)+BP-BS (67-70), FY3 AJ (35)+BU-BX (72-75)
  if (sheetRow >= 58 && sheetRow <= 112) {
    return (
      (colIdx >= 0 && colIdx <= 4) ||
      colIdx === 20 ||
      colIdx === 35 ||
      (colIdx >= 67 && colIdx <= 70) ||
      (colIdx >= 72 && colIdx <= 75)
    );
  }
  // Dividends: Row 119, Col E (4) + months
  if (sheetRow === 119) return colIdx === 4 || isMonthCol;
  // Contractors: Rows 126-140, Cols A (0)/E (4)/U (20)/AJ (35)/BS (70)/BX (75) + months
  if (sheetRow >= 126 && sheetRow <= 140) {
    return colIdx === 0 || colIdx === 4 || colIdx === 20 || colIdx === 35 || colIdx === 70 || colIdx === 75 || isMonthCol;
  }
  // Making up CoS: B142 (Col B = 1), BP142 (Col BP = 67), BU142 (Col BU = 72)
  if (sheetRow === 142) return colIdx === 1 || colIdx === 67 || colIdx === 72;
  // Other expenses: Rows 149-251, Cols A (0)/E (4)/U (20)/AJ (35)/BS (70)/BX (75) + months
  if (sheetRow >= 149 && sheetRow <= 251) {
    return colIdx === 0 || colIdx === 4 || colIdx === 20 || colIdx === 35 || colIdx === 70 || colIdx === 75 || isMonthCol;
  }

  return false;
}

export function sanitizeViewDataForUser(result, sessionUser) {
  if (!result || !sessionUser || canViewSalariesAndDividends(sessionUser)) {
    return result;
  }
  const SENSITIVE_VIEW_ROW_RE =
    /salar|staff\s*cost|staff\s*ratio|staff.*%|divid|retained\s*profit|payroll|wages|director|remuneration|net\s*pay|pension|paye|\bnic\b/i;
  const redactCellRow_ = (row) =>
    Array.isArray(row)
      ? row.map((cell, cIdx) => (cIdx === 0 ? cell : cell ? { ...cell, v: "—", note: undefined } : null))
      : row;

  if (result.tab === "dashboard" && Array.isArray(result.matrix)) {
    return {
      ...result,
      matrix: result.matrix.map((row, idx) => {
        if (idx <= 1 || !Array.isArray(row)) return row;
        const lbl = String(row[0]?.v || "");
        if (SENSITIVE_VIEW_ROW_RE.test(lbl)) {
          return redactCellRow_(row);
        }
        return row;
      }),
    };
  }
  if (result.tab === "outgoings") {
    return {
      ...result,
      ...(Array.isArray(result.outgoingRows)
        ? {
          outgoingRows: result.outgoingRows.map((row) =>
            Array.isArray(row) && SENSITIVE_VIEW_ROW_RE.test(String(row[0]?.v || ""))
              ? redactCellRow_(row)
              : row
          ),
        }
        : {}),
      ...(Array.isArray(result.mainRows)
        ? {
          mainRows: result.mainRows.map((row) =>
            Array.isArray(row) && SENSITIVE_VIEW_ROW_RE.test(String(row[0]?.v || ""))
              ? redactCellRow_(row)
              : row
          ),
        }
        : {}),
    };
  }
  if (result.tab === "contractors") {
    return {
      ...result,
      section1Rows: [],
      section2Rows: [],
    };
  }
  if (result.tab === "budget" && Array.isArray(result.matrix)) {
    const safeMeta = {};
    if (result.budgetItemMetaByRow && typeof result.budgetItemMetaByRow === "object") {
      for (const [rk, rv] of Object.entries(result.budgetItemMetaByRow)) {
        const rn = Number(rk);
        if (Number.isInteger(rn) && rn >= 58 && rn <= 120) continue;
        safeMeta[rk] = rv;
      }
    }
    let safeMetaByFy = result.budgetItemMetaByFyAndRow;
    if (safeMetaByFy && typeof safeMetaByFy === "object") {
      safeMetaByFy = {};
      for (const [fKey, fMap] of Object.entries(result.budgetItemMetaByFyAndRow)) {
        const fSafe = {};
        if (fMap && typeof fMap === "object") {
          for (const [rk, rv] of Object.entries(fMap)) {
            const rn = Number(rk);
            if (Number.isInteger(rn) && rn >= 58 && rn <= 120) continue;
            fSafe[rk] = rv;
          }
        }
        safeMetaByFy[fKey] = fSafe;
      }
    }
    const {
      payrollTaxTable: _pt,
      payrollTaxTables: _pts,
      employmentAllowanceConfig: _eac,
      statutoryRecoveryConfig: _src,
      ...restResult
    } = result;
    const redactedLocksByFy =
      restResult.budgetLocksByFy && typeof restResult.budgetLocksByFy === "object"
        ? Object.fromEntries(
            Object.entries(restResult.budgetLocksByFy).map(([k, v]) => {
              if (!v || typeof v !== "object") return [k, v];
              const { frozenConfig: _fc, ...safeLock } = v;
              return [k, safeLock];
            })
          )
        : undefined;
    const redactedBelowOpByFy =
      restResult.belowOperatingProfitByFy && typeof restResult.belowOperatingProfitByFy === "object"
        ? Object.fromEntries(
            Object.entries(restResult.belowOperatingProfitByFy).map(([k, v]) => [
              k,
              v && typeof v === "object" ? redactBelowOperatingProfitForRestrictedUser(v) : v,
            ])
          )
        : undefined;
    return {
      ...restResult,
      salaryIncreaseRules: [],
      temporaryAdjustments: [],
      plannedBonuses: [],
      commissionsAssumptionsByFy: {},
      commissionSuggestionsByFy: {},
      salaryParityByFy: null,
      ...(redactedLocksByFy ? { budgetLocksByFy: redactedLocksByFy } : {}),
      ...(redactedBelowOpByFy ? { belowOperatingProfitByFy: redactedBelowOpByFy } : {}),
      ...(Object.prototype.hasOwnProperty.call(restResult, "salarySyncByFy") ? { salarySyncByFy: {} } : {}),
      budgetItemMetaByRow: safeMeta,
      ...(safeMetaByFy ? { budgetItemMetaByFyAndRow: safeMetaByFy } : {}),
      matrix: result.matrix.map((row, idx) => {
        const sheetRow = idx + 1;
        if (sheetRow >= 58 && sheetRow <= 120) {
          return Array.isArray(row) ? row.map(() => null) : row;
        }
        if (idx > 0 && Array.isArray(row)) {
          const lbl = String(row[0]?.v || "");
          if (SENSITIVE_VIEW_ROW_RE.test(lbl)) {
            return redactCellRow_(row);
          }
        }
        return row;
      }),
    };
  }
  if (result.tab === "cash" && Array.isArray(result.matrix)) {
    return {
      ...result,
      matrix: result.matrix.map((row, idx) => {
        if (idx === 0 || !Array.isArray(row)) return row;
        const lbl = String(row[0]?.v || "");
        if (SENSITIVE_VIEW_ROW_RE.test(lbl)) {
          return redactCellRow_(row);
        }
        return row;
      }),
    };
  }
  return result;
}

export async function getClientViewData({ clientSheetId, masterSheetId, tab, bypassCache = false, sessionUser = null, _forceInputsReadMode = null, _forceFinancialsReadMode = null }) {
  if (!clientSheetId && !masterSheetId) {
    throw new Error("Missing clientSheetId or masterSheetId");
  }

  const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId || "");
  const cleanMasterId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId || "");
  const targetId = cleanClientId || cleanMasterId;
  const cacheKey = `pulse:view_data:${targetId}:${tab}`;
  const forceMode =
    _forceInputsReadMode === "grid" || _forceInputsReadMode === "relational"
      ? _forceInputsReadMode
      : null;
  const forceFinMode =
    _forceFinancialsReadMode === "grid" || _forceFinancialsReadMode === "relational"
      ? _forceFinancialsReadMode
      : forceMode;

  const fetchFreshFn = async () => {
    const saveAndReturn = (result) => result;

    const now = new Date();
    const curMonth = now.getMonth();
    const curYear = now.getFullYear();

    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: targetId }).catch(() => null);
    const isPureRel = Boolean(
      sbCtx?.phase9CalcMode === "pure_relational" ||
      sbCtx?.gridStorageRetired === true ||
      forceMode === "relational" ||
      forceFinMode === "relational"
    );
    const useRelReads = forceMode
      ? forceMode === "relational"
      : Boolean((isPureRel || (sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational")) && sbCtx?.clientId);
    const useRelFinReads = isPureRel || canUseRelationalFinancialViewReads(sbCtx, forceFinMode);
    const sheets = (!useRelReads || !useRelFinReads) ? await getSheetsClient() : null;

    if (tab === "dashboard") {
      let rowData = [];
      let rawMode = "Revenue";
      let rawDirectCostsMode = "Contractors";
      let usedRelDash = false;

      if (useRelFinReads && sbCtx?.clientId) {
        const { bundle, tabs } = await loadRelationalFinancialGrids(sbCtx, ["Dashboard"]);
        if (tabs.Dashboard) {
          const kiCtx = await loadRelationalKeyInfoContext(sbCtx, { preloadedFinBundle: bundle });
          usedRelDash = true;
          rowData = buildFinancialSheetRowData(tabs.Dashboard, "Dashboard", {
            startRow0: 0,
            endRow0: 53,
            startCol0: 0,
            endCol0: 49,
          });
          rawMode = kiCtx.revenueFocus || "Revenue";
          rawDirectCostsMode = kiCtx.directCostsMode || "Contractors";
        }
      }

      if (!usedRelDash) {
        const activeSheets = sheets || (await getSheetsClient());
        const [res, keyInfoRes] = await Promise.all([
          withRetry(() => activeSheets.spreadsheets.get({
            spreadsheetId: cleanClientId,
            ranges: ["Dashboard!A1:AX54"],
            fields: FIELDS,
          })),
          withRetry(() => activeSheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanClientId,
            ranges: ["KeyInfo!B15", "KeyInfo!D8"],
            valueRenderOption: "FORMATTED_VALUE",
          })).catch(() => ({ data: { valueRanges: [] } })),
        ]);

        rowData = res.data.sheets[0]?.data[0]?.rowData || [];
        rawMode = String(keyInfoRes.data?.valueRanges?.[0]?.values?.[0]?.[0] || "Revenue").trim();
        rawDirectCostsMode = String(keyInfoRes.data?.valueRanges?.[1]?.values?.[0]?.[0] || "Contractors").trim();
      }

      const matrix = rowData.map(r => (r.values || []).map(parseCell));
      const row0 = (rowData[0]?.values || []).map(c => c?.formattedValue || "");

      const isIncomeMode = rawMode.toLowerCase() === "income";
      const directCostsMode = isIncomeMode
        ? "Pass-through"
        : rawDirectCostsMode === "Pass-through"
          ? "Pass-through"
          : "Contractors";

      const fyConfigs = [
        { label: row0[19] || "FY1", totalCol: 19, monthCols: Array.from({ length: 12 }, (_, i) => 6 + i) },
        { label: row0[34] || "FY2", totalCol: 34, monthCols: Array.from({ length: 12 }, (_, i) => 21 + i) },
        { label: row0[49] || "FY3", totalCol: 49, monthCols: Array.from({ length: 12 }, (_, i) => 36 + i) },
      ];

      let defaultFyIndex = 0;
      fyConfigs.forEach((fy, idx) => {
        fy.months = fy.monthCols.map(colIdx => {
          const label = row0[colIdx];
          const parsed = parseMonthHeader(label);
          if (parsed && parsed.year === curYear && parsed.month === curMonth) {
            defaultFyIndex = idx;
          }
          return { colIdx, label, parsed };
        });
        fy.label = resolveCalendarFyLabel({
          rawHeader: fy.label,
          months: fy.months,
          fallback: fy.label,
        });
      });

      return saveAndReturn({
        success: true,
        tab: "dashboard",
        fyConfigs,
        defaultFyIndex,
        isIncomeMode,
        directCostsMode,
        matrix, // row 0: month headers, row 1: status headers, row 2..53: data
      });
    }

    if (tab === "cash") {
      let rowData = [];
      let usedRelCash = false;

      if (useRelFinReads && sbCtx?.clientId) {
        const { tabs } = await loadRelationalFinancialGrids(sbCtx, ["Cash"], {
          includeCashAdjustments: true,
        });
        if (tabs.Cash) {
          usedRelCash = true;
          rowData = buildFinancialSheetRowData(tabs.Cash, "Cash", {
            startRow0: 0,
            endRow0: 75,
            startCol0: 0,
            endCol0: 36,
          });
        }
      }

      if (!usedRelCash) {
        const activeSheets = sheets || (await getSheetsClient());
        const res = await withRetry(() => activeSheets.spreadsheets.get({
          spreadsheetId: cleanClientId,
          ranges: ["Cash!A1:AK76"],
          fields: FIELDS,
        }));
        rowData = res.data.sheets[0]?.data[0]?.rowData || [];
      }

      const matrix = rowData.map(r => (r.values || []).map(parseCell));
      const row0 = (rowData[0]?.values || []).map(c => c?.formattedValue || "");

      let prevMonth = curMonth - 1;
      let prevYear = curYear;
      if (prevMonth < 0) {
        prevMonth = 11;
        prevYear -= 1;
      }

      let prevMonthColIdx = 1;
      const monthCols = [];
      for (let c = 1; c < row0.length; c++) {
        const label = row0[c];
        const parsed = parseMonthHeader(label);
        if (parsed) {
          if (parsed.year === prevYear && parsed.month === prevMonth) {
            prevMonthColIdx = c;
          }
          monthCols.push({ colIdx: c, label, parsed });
        }
      }

      return saveAndReturn({
        success: true,
        tab: "cash",
        monthCols,
        prevMonthColIdx,
        matrix, // row 0: headers, row 1..75: cash data
      });
    }

    if (tab === "contractors" || tab === "outgoings") {
      let rowData = [];
      let usedRelReads = false;
      if (useRelReads && sbCtx?.clientId) {
        const relBundle = await preloadClientRelationalInputsBundle(sbCtx, { includeOutgoings: true }).catch(() => null);
        if (relBundle?.rollups?._outgoingsRollups || (isPureRel && relBundle)) {
          usedRelReads = true;
          const outState = reconstructRelationalTabFromBundle(relBundle, "Outgoings");
          rowData = buildRelationalSheetRowData(outState, "Outgoings", { startRow0: 0, endRow0: 237, startCol0: 0, endCol0: 49, notesOnly: false });
        }
      }
      if (!usedRelReads) {
        const res = await withRetry(() => sheets.spreadsheets.get({
          spreadsheetId: cleanClientId,
          ranges: ["Outgoings!A1:AX238"],
          fields: FIELDS,
        }));
        rowData = res.data.sheets[0]?.data[0]?.rowData || [];
      }

      const matrix = rowData.map(r => (r.values || []).map(parseCell));
      const row0 = (rowData[0]?.values || []).map(c => c?.formattedValue || "");

      const fyConfigs = [
        { label: row0[19] || "FY1", totalCol: 19, monthCols: Array.from({ length: 12 }, (_, i) => 6 + i) },
        { label: row0[34] || "FY2", totalCol: 34, monthCols: Array.from({ length: 12 }, (_, i) => 21 + i) },
        { label: row0[49] || "FY3", totalCol: 49, monthCols: Array.from({ length: 12 }, (_, i) => 36 + i) },
      ];

      let defaultFyIndex = 0;
      fyConfigs.forEach((fy, idx) => {
        fy.months = fy.monthCols.map(colIdx => {
          const label = row0[colIdx];
          const parsed = parseMonthHeader(label);
          if (parsed && parsed.year === curYear && parsed.month === curMonth) {
            defaultFyIndex = idx;
          }
          return { colIdx, label, parsed };
        });
        fy.label = resolveCalendarFyLabel({
          rawHeader: fy.label,
          months: fy.months,
          fallback: fy.label,
        });
      });

      if (tab === "contractors") {
        return saveAndReturn({
          success: true,
          tab: "contractors",
          fyConfigs,
          defaultFyIndex,
          headerRow: matrix[0] || [],
          contractorRows: matrix.slice(12, 110), // rows 13 to 110 (editable)
          totalRows: matrix.slice(110, 114), // rows 111 to 114 (summary/totals, non-editable)
          section1Rows: matrix.slice(117, 123), // rows 118 to 123
          section2Rows: matrix.slice(230, 237), // rows 231 to 237
        });
      } else {
        return saveAndReturn({
          success: true,
          tab: "outgoings",
          fyConfigs,
          defaultFyIndex,
          headerRow: matrix[0] || [],
          outgoingRows: matrix.slice(125, 224), // rows 126 to 224 (editable)
          totalRows: matrix.slice(224, 228), // rows 225 to 228 (system & summary/totals, non-editable)
          mainRows: matrix.slice(125, 228), // rows 126 to 228 (kept for backwards compatibility)
        });
      }
    }

    if (tab === "budget") {
      let targetBudgetSheetId = cleanClientId;
      if (!targetBudgetSheetId && sbCtx?.clientSheetId) {
        targetBudgetSheetId = unwrapSheetId(extractSheetIdFromUrl(sbCtx.clientSheetId) || sbCtx.clientSheetId);
      }
      if (!targetBudgetSheetId && cleanMasterId) {
        try {
          const activeSheets = sheets || (isPureRel ? null : await getSheetsClient());
          if (activeSheets) {
            const c1Res = await withRetry(() => activeSheets.spreadsheets.values.get({
              spreadsheetId: cleanMasterId,
              range: "KeyInfo!C1",
            }));
            const c1Val = c1Res.data.values?.[0]?.[0];
            if (c1Val) targetBudgetSheetId = extractSheetIdFromUrl(c1Val) || String(c1Val).trim();
          }
        } catch (e) {
          console.warn("Could not read KeyInfo!C1 for clientSheetId fallback:", e);
        }
        if (!targetBudgetSheetId) targetBudgetSheetId = cleanMasterId;
      }

      if (!targetBudgetSheetId) {
        throw new Error("Missing clientSheetId for Budget view");
      }

      let rowData = [];
      let keyInfoRes = { data: { valueRanges: [] } };
      let usedRelReads = false;
      let salaryIncreaseRules = [];
      let payrollTaxTable = extractPayrollTaxTable(null);
      let payrollTaxTables = {};
      let employmentAllowanceConfig = { eligible: false, amount: 0, openingBalance: null };
      let salaryParityMinFyStartYm = DEFAULT_SALARY_PARITY_MIN_FY_START_YM;
      let salaryParityByFy = null;
      let profitSharePct = 0;
      let profitShareNone = true;
      let profitShareAccrual = "None";
      let useGpMethod = true;
      let showStaffCostsRatio = true;
      let commissionsEnabled = true;
      let temporaryAdjustments = [];
      let statutoryRecoveryConfig = {
        smallEmployersReliefEligible: false,
        defaultMaternityPolicy: normalizeMaternityPolicy(DEFAULT_MATERNITY_POLICY),
      };
      let assumedDirectCostsByFy = {};
      let commissionsAssumptionsByFy = {};
      let plannedBonuses = [];
      let nonOperatingByFy = {};
      let budgetLocksByFy = {};
      let salarySyncByFy = {};
      let corpTaxConfig = normalizeCorpTaxConfig(null);
      let budgetItemMetaByRow = {};
      let budgetItemMetaByFyAndRow = null;
      let budgetYmLookups = null;
      let budgetHorizonFyCount = 3;
      let budgetThousandsSep = ",";
      let perFyListsEnabled = false;
      let relBundleForTargets = null;
      let budgetTki = null;
      let dash88RowForTargets = null;
      let dashPrevRevRows = [];
      let year0PrevRevRows = [];
      if (useRelReads && sbCtx?.clientId) {
        const sbAdmin = getSupabaseAdmin();
        const [relBundle, kiCtx, tki, dashRowsRes, y0RowsRes] = await Promise.all([
          preloadClientRelationalInputsBundle(sbCtx, { includeBudget: true }).catch(() => null),
          useRelFinReads
            ? loadRelationalKeyInfoContext(sbCtx).catch(() => null)
            : withRetry(() => Promise.resolve(sheets || getSheetsClient()).then((s) => s.spreadsheets.values.batchGet({
                spreadsheetId: targetBudgetSheetId,
                ranges: ["KeyInfo!B15", "KeyInfo!D8"],
                valueRenderOption: "FORMATTED_VALUE",
              }))).catch(() => ({ data: { valueRanges: [] } })),
          loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
          sbAdmin
            ? sbAdmin
                .from("pulse_financial_statements")
                .select("row_index, fy1_months, fy2_months, fy3_months, fy_months_by_index, raw_row")
                .eq("client_id", sbCtx.clientId)
                .eq("statement_type", "dashboard")
                .in("row_index", [1, 2, 9, 88])
                .then((r) => r, () => ({ data: [] }))
            : Promise.resolve({ data: [] }),
          sbAdmin
            ? sbAdmin
                .from("pulse_year0_lines")
                .select("row_index, fy0_months, raw_row")
                .eq("client_id", sbCtx.clientId)
                .in("row_index", [1, 9])
                .then((r) => r, () => ({ data: [] }))
            : Promise.resolve({ data: [] }),
        ]);
        relBundleForTargets = relBundle;
        dashPrevRevRows = Array.isArray(dashRowsRes?.data) ? dashRowsRes.data : [];
        year0PrevRevRows = Array.isArray(y0RowsRes?.data) ? y0RowsRes.data : [];
        dash88RowForTargets = dashPrevRevRows.find((r) => Number(r?.row_index) === 88) || null;
        budgetTki = tki || null;
        if (tki) {
          budgetHorizonFyCount = Math.min(10, Math.max(3, Number(tki?.fyCalendar?.fyCount) || Number(tki?.fy_count) || 3));
          budgetThousandsSep = tki?.thousands_separator || (String(tki?.currency_symbol || "").trim() === "€" ? "." : ",");
          payrollTaxTable = extractPayrollTaxTable(tki.payroll_tax_tables);
          payrollTaxTables = tki.payroll_tax_tables && typeof tki.payroll_tax_tables === "object" ? tki.payroll_tax_tables : {};
          employmentAllowanceConfig = {
            eligible: String(tki.employment_allowance_eligible || "").trim().toLowerCase() === "yes",
            amount: Number(tki.employment_allowance_amount) || 0,
            openingBalance:
              tki?.key_info_extra?.employmentAllowanceOpeningBalance ??
              tki?.employment_allowance_opening_balance ??
              null,
          };
          profitSharePct = Number(tki.profit_share_pct) || 0;
          profitShareAccrual = String(tki.profit_share_accrual || "None").trim() || "None";
          profitShareNone = profitShareAccrual.toLowerCase() === "none";
          useGpMethod = String(tki.use_gross_profit_method || "Yes").trim().toLowerCase() !== "no";
          showStaffCostsRatio = String(tki?.portal_feature_flags?.showStaffCostsRatio ?? "Yes").trim().toLowerCase() !== "no";
          commissionsEnabled = String(tki?.portal_feature_flags?.commissionsEnabled ?? "Yes").trim().toLowerCase() !== "no";
          const tkiExtra = tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
          const serRaw = String(tkiExtra.smallEmployersReliefEligible ?? tki?.small_employers_relief_eligible ?? "No")
            .trim()
            .toLowerCase();
          statutoryRecoveryConfig = {
            smallEmployersReliefEligible: serRaw === "yes" || serRaw === "true" || serRaw === "1",
            defaultMaternityPolicy: normalizeMaternityPolicy(tkiExtra.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY),
          };
          corpTaxConfig = normalizeCorpTaxConfig(tkiExtra.corpTaxConfig);
        }
        temporaryAdjustments = Array.isArray(relBundle?.employeeAdjustments)
          ? relBundle.employeeAdjustments.filter((a) => String(a?.scope || "").toLowerCase() === "budget")
          : [];
        assumedDirectCostsByFy = normalizeAssumedDirectCostsByFy(
          relBundle?.rollups?._budgetRollups?.assumedDirectCostsByFy
        );
        commissionsAssumptionsByFy = normalizeBudgetCommissionsByFy(
          relBundle?.rollups?._budgetRollups?.commissionsAssumptionsByFy
        );
        plannedBonuses = normalizeBudgetPlannedBonuses(
          relBundle?.rollups?._budgetRollups?.plannedBonuses
        );
        nonOperatingByFy = normalizeBudgetNonOperatingByFy(
          relBundle?.rollups?._budgetRollups?.nonOperatingByFy
        );
        budgetLocksByFy = buildPublicBudgetLocksByFy(
          relBundle?.rollups?._budgetRollups?.budgetLocksByFy,
          { includeFrozenConfig: true, includeStaffIdentity: true }
        );
        salarySyncByFy = normalizeBudgetSalarySyncByFy(
          relBundle?.rollups?._budgetRollups?.salarySyncByFy
        );
        if (kiCtx && !kiCtx.data && (kiCtx.revenueFocus || kiCtx.directCostsMode)) {
          keyInfoRes = {
            data: {
              valueRanges: [
                { values: [[kiCtx.revenueFocus || "Revenue"]] },
                { values: [[kiCtx.directCostsMode || "Contractors"]] },
              ],
            },
          };
        } else {
          keyInfoRes = kiCtx || { data: { valueRanges: [] } };
        }
        if (relBundle?.rollups?._budgetRollups || (isPureRel && relBundle)) {
          usedRelReads = true;
          const budState = reconstructRelationalTabFromBundle(relBundle, "Budget");
          rowData = buildRelationalSheetRowData(budState, "Budget", { startRow0: 0, endRow0: 252, startCol0: 0, endCol0: 76, notesOnly: false });
          salaryIncreaseRules = Array.isArray(relBundle?.rollups?._budgetRollups?.salaryIncreaseRules)
            ? relBundle.rollups._budgetRollups.salaryIncreaseRules
            : [];
          salaryParityMinFyStartYm =
            relBundle?.rollups?._budgetRollups?.salaryParityMinFyStartYm ||
            DEFAULT_SALARY_PARITY_MIN_FY_START_YM;
          salaryParityByFy =
            relBundle?.rollups?._budgetRollups?.salaryParityByFy &&
            typeof relBundle.rollups._budgetRollups.salaryParityByFy === "object"
              ? relBundle.rollups._budgetRollups.salaryParityByFy
              : null;
          perFyListsEnabled = isBudgetPerFyEnabled(relBundle.budgetItems || [], relBundle.rollups?._budgetRollups || null);
          const ymLookups = buildClientHeaderYmLookups({ rollups: relBundle.rollups || {}, inputsBundle: relBundle });
          budgetYmLookups = ymLookups;
          budgetItemMetaByRow = buildBudgetItemMetaByRow_(relBundle.budgetItems || [], ymLookups?.Budget || null);
          budgetItemMetaByFyAndRow = buildBudgetItemMetaByFyAndRow_(relBundle.budgetItems || [], ymLookups?.Budget || null, {
            perFyEnabled: perFyListsEnabled,
          });
        }
      }
      if (!usedRelReads) {
        const [budgetRes, kiResp] = await Promise.all([
          withRetry(() => sheets.spreadsheets.get({
            spreadsheetId: targetBudgetSheetId,
            ranges: ["Budget!A1:BY253"],
            fields: FIELDS,
          })),
          withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: targetBudgetSheetId,
            ranges: ["KeyInfo!B15", "KeyInfo!D8"],
            valueRenderOption: "FORMATTED_VALUE",
          })).catch(() => ({ data: { valueRanges: [] } }))
        ]);
        rowData = budgetRes.data.sheets[0]?.data[0]?.rowData || [];
        keyInfoRes = kiResp;
      }
      const matrix = normalizeBudgetSalaryDatesInMatrix_(rowData.map(r => (r.values || []).map(parseCell)));
      const row0 = (rowData[0]?.values || []).map(c => c?.formattedValue || "");

      const fyConfigs = [
        { label: formatCleanFyLabel(row0[19], "FY1"), totalCol: 19, monthCols: Array.from({ length: 12 }, (_, i) => 6 + i) },
        { label: formatCleanFyLabel(row0[34], "FY2"), totalCol: 34, monthCols: Array.from({ length: 12 }, (_, i) => 21 + i) },
        { label: formatCleanFyLabel(row0[49], "FY3"), totalCol: 49, monthCols: Array.from({ length: 12 }, (_, i) => 36 + i) },
      ];

      fyConfigs.forEach((fy) => {
        fy.months = fy.monthCols.map(colIdx => {
          const label = row0[colIdx];
          const parsed = parseMonthHeader(label);
          return { colIdx, label, parsed };
        });
        fy.label = resolveCalendarFyLabel({
          rawHeader: fy.label,
          months: fy.months,
          fallback: fy.label,
        });
      });
      const defaultFyIndex = computeBudgetDefaultFyIndex(fyConfigs, now);

      const rawMode = String(keyInfoRes.data?.valueRanges?.[0]?.values?.[0]?.[0] || "Revenue").trim();
      const isIncomeMode = rawMode.toLowerCase() === "income";
      const rawDirectCostsMode = String(keyInfoRes.data?.valueRanges?.[1]?.values?.[0]?.[0] || "Contractors").trim();
      const directCostsMode = isIncomeMode
        ? "Pass-through"
        : rawDirectCostsMode === "Pass-through"
          ? "Pass-through"
          : "Contractors";

      const clientTargets = buildClientTargetsViewPayload({
        nbRecord: relBundleForTargets?.nbRecord || null,
        existingDashR88Row: dash88RowForTargets,
        fyConfigs,
        matrix,
        isIncomeMode,
      });

      const parseRevNum_ = (v) => {
        if (typeof v === "number") return Number.isFinite(v) ? v : null;
        if (v === null || v === undefined || v === "") return null;
        const n = parseLocaleNumberInput(String(v), budgetThousandsSep);
        return Number.isFinite(n) ? n : null;
      };
      const y0ByIdx = new Map((year0PrevRevRows || []).map((r) => [Number(r.row_index), r]));
      const dashByIdx = new Map((dashPrevRevRows || []).map((r) => [Number(r.row_index), r]));
      const y0Row1 = y0ByIdx.get(1);
      const y0Row9 = y0ByIdx.get(9);
      const dashRow1 = dashByIdx.get(1);
      const dashRow2 = dashByIdx.get(2);
      const dashRow9 = dashByIdx.get(9);

      const derivePrevFyLabel_ = (fy0Label) => {
        const m = String(fy0Label || "").match(/(\d{2})$/);
        if (m) {
          const prevNum = parseInt(m[1], 10) - 1;
          return `FY${String((prevNum + 100) % 100).padStart(2, "0")}`;
        }
        return "Previous FY";
      };

      const prevFyRevenueByFyIdx = [0, 1, 2].map((fyIdx) => {
        if (fyIdx === 0) {
          const vals = Array.isArray(y0Row9?.fy0_months) ? y0Row9.fy0_months : [];
          const hdrs = Array.isArray(y0Row1?.fy0_months) ? y0Row1.fy0_months : [];
          const months = Array.from({ length: 12 }, (_, m) => {
            const val = parseRevNum_(vals[m]);
            const rawLbl = String(hdrs[m] || "").trim();
            const fallbackLbl = fyConfigs[0]?.months?.[m]?.label ? String(fyConfigs[0].months[m].label).replace(/(\d{2})$/, (yy) => String((parseInt(yy, 10) + 99) % 100).padStart(2, "0")) : `M${m + 1}`;
            return {
              label: formatBudgetMonthLabel(rawLbl || fallbackLbl, `M${m + 1}`),
              value: val ?? 0,
              isActual: val !== null,
            };
          });
          return {
            fyLabel: derivePrevFyLabel_(fyConfigs[0]?.label),
            months,
          };
        }
        const prop = fyIdx === 1 ? "fy1_months" : "fy2_months";
        const vals = Array.isArray(dashRow9?.[prop]) ? dashRow9[prop] : [];
        const statuses = Array.isArray(dashRow2?.[prop]) ? dashRow2[prop] : [];
        const hdrs = Array.isArray(dashRow1?.[prop]) ? dashRow1[prop] : [];
        const refCfg = fyConfigs[fyIdx - 1];
        const months = Array.from({ length: 12 }, (_, m) => {
          const val = parseRevNum_(vals[m]);
          const lbl = formatBudgetMonthLabel(hdrs[m] || refCfg?.months?.[m]?.label, `M${m + 1}`);
          const st = String(statuses[m] || "").trim().toLowerCase();
          return {
            label: lbl,
            value: val ?? 0,
            isActual: st === "actual",
          };
        });
        return {
          fyLabel: refCfg?.label || `FY${fyIdx}`,
          months,
        };
      });

      // bridge-36m-only: 3-FY Google Sheet Bridge Budget FY start columns (G/V/AK); extends to horizonFyCount for FY4+
      const bridgeFyStartYms = [6, 21, 36].map((startCol, idx) =>
        String(
          budgetYmLookups?.Budget?.colToYm?.get(startCol) ||
          fyConfigs[idx]?.months?.[0]?.parsed?.isoMonth ||
          ""
        ).trim()
      );
      const effHorizonFyCount = Math.min(10, Math.max(3, fyConfigs.length, budgetHorizonFyCount));
      const fyStartYms =
        effHorizonFyCount > 3 && /^\d{4}-\d{2}$/.test(bridgeFyStartYms[0] || "")
          ? Array.from({ length: effHorizonFyCount }, (_, idx) => {
              if (idx < 3 && /^\d{4}-\d{2}$/.test(bridgeFyStartYms[idx] || "")) return bridgeFyStartYms[idx];
              const [by, bm] = bridgeFyStartYms[0].split("-").map(Number);
              const dt = new Date(Date.UTC(by, bm - 1 + idx * 12, 1));
              return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
            })
          : bridgeFyStartYms;

      const commissionSuggestionsByFy = await loadClientBudgetCommissionSuggestions(
        sbCtx?.clientId ? getSupabaseAdmin() : null,
        sbCtx?.clientId || null,
        {
          fyStartYms,
          fyConfigs,
          outgoingItems: relBundleForTargets?.outgoingItems || [],
          payrollTaxTables,
          dashRows: dashPrevRevRows,
          year0Rows: year0PrevRevRows,
        }
      );

      const dcCfgBudget = resolveDirectCostsSettings(
        budgetTki || {
          revenue_or_income_mode: isIncomeMode ? "Income" : "Revenue",
          direct_costs_mode: directCostsMode,
        }
      );

      return saveAndReturn({
        success: true,
        tab: "budget",
        fyConfigs,
        fyStartYms,
        perFyListsEnabled,
        defaultFyIndex,
        isIncomeMode,
        directCostsMode,
        useDirectContractorCosts: Boolean(dcCfgBudget.useDirectContractorCosts),
        useDirectPassthroughCosts: Boolean(dcCfgBudget.useDirectPassthroughCosts),
        salaryIncreaseRules,
        payrollTaxTable,
        payrollTaxTables,
        employmentAllowanceConfig,
        salaryParityMinFyStartYm,
        salaryParityByFy,
        profitSharePct,
        profitShareNone,
        profitShareAccrual,
        useGpMethod,
        showStaffCostsRatio,
        commissionsEnabled,
        temporaryAdjustments,
        statutoryRecoveryConfig,
        assumedDirectCostsByFy,
        commissionsAssumptionsByFy,
        commissionSuggestionsByFy,
        plannedBonuses,
        nonOperatingByFy,
        budgetLocksByFy,
        salarySyncByFy,
        corpTaxConfig,
        budgetItemMetaByRow,
        budgetItemMetaByFyAndRow,
        clientTargets,
        prevFyRevenueByFyIdx,
        matrix, // rows 0 to 252 (Budget rows 1 to 253)
      });
    }

    throw new Error(`Unsupported tab: ${tab}`);
  };

  if (forceMode) {
    const fresh = await fetchFreshFn();
    return sanitizeViewDataForUser(fresh, sessionUser);
  }

  const cachedResult = await resolvePortalCache({
    cacheKey,
    bypassCache: Boolean(bypassCache),
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (p) =>
      Boolean(
        p &&
        p.success &&
        (p.tab !== "budget" ||
          (Array.isArray(p.prevFyRevenueByFyIdx) && typeof p.useDirectContractorCosts === "boolean"))
      ),
    fetchFreshFn,
  });

  return sanitizeViewDataForUser(cachedResult.data, sessionUser);
}

export async function handleUpdateViewCell(req, res, sheets) {
  const {
    clientSheetId,
    masterSheetId,
    tab,
    sheetRow,
    colLetter,
    colIdx,
    value,
    screenTab,
    contractorName,
    rowDescription
  } = req.body;

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Read-only sessions cannot modify view cells." });
  }

  if ((!clientSheetId && !masterSheetId) || !sheetRow || !colLetter) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }

  let resolvedClient = req.body.clientName || "";
  for (const sid of [clientSheetId, masterSheetId].filter(Boolean)) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, resolvedClient, sheets || null);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client" });
    }
    resolvedClient = auth.clientName || resolvedClient;
  }

  const cleanColLetter = String(colLetter || "").trim().toUpperCase();
  if (!/^[A-Z]{1,2}$/.test(cleanColLetter)) {
    return res.status(400).json({ success: false, error: "Invalid column letter" });
  }
  let rowNum = parseInt(sheetRow, 10);
  const colIndex = colLetterToNum(cleanColLetter) - 1;
  if (colIdx !== undefined && parseInt(colIdx, 10) !== colIndex) {
    return res.status(400).json({ success: false, error: "Column index mismatch" });
  }

  const entityUuid = req.body.outgoingItemUuid || req.body.budgetItemUuid || null;
  if (entityUuid) {
    try {
      const anchor = await resolveAuthoritativeInputAnchor({
        spreadsheetId: clientSheetId || masterSheetId,
        clientName: resolvedClient || req.body.clientName || "",
        entityType: screenTab === "budget" ? "budget_item" : "outgoing_item",
        entityUuid,
        fallbackRowNum: rowNum,
      });
      if (anchor.rowNum) rowNum = anchor.rowNum;
    } catch (anchorErr) {
      return res.status(anchorErr.statusCode || 409).json({
        success: false,
        error: sessionUser.isAdmin ? anchorErr.message : sanitizeSpreadsheetTerms(anchorErr.message),
      });
    }
  }

  // Validate allowed ranges:
  // Contractors: A13:F110, G13:R110, V13:AG110, AK13:AV110
  // Outgoings: A126:F224, G126:R224, V126:AG224, AK126:AV224
  // Budget: custom via isBudgetCellEditable
  const isAllowedCol =
    (colIndex >= 0 && colIndex <= 5) ||   // A:F
    (colIndex >= 6 && colIndex <= 17) ||  // G:R
    (colIndex >= 21 && colIndex <= 32) || // V:AG
    (colIndex >= 36 && colIndex <= 47);   // AK:AV

  let isAllowed = false;
  if (screenTab === "contractors") {
    isAllowed = rowNum >= 13 && rowNum <= 110 && isAllowedCol;
  } else if (screenTab === "outgoings") {
    isAllowed = rowNum >= 126 && rowNum <= 224 && isAllowedCol;
  } else if (screenTab === "budget") {
    isAllowed = isBudgetCellEditable(rowNum, colIndex);
  }

  if (!isAllowed) {
    return res.status(403).json({
      success: false,
      error: sessionUser.isAdmin
        ? `Cell ${colLetter}${rowNum} is not within the editable range for ${screenTab}`
        : "This field is not within the editable range."
    });
  }

  if (!canViewSalariesAndDividends(sessionUser)) {
    const isRestrictedBudgetRow = screenTab === "budget" && rowNum >= 58 && rowNum <= 120;
    const isRestrictedOutgoingsRow =
      (screenTab === "contractors" || screenTab === "outgoings") &&
      ((rowNum >= 115 && rowNum <= 123) || (rowNum >= 230 && rowNum <= 238) || (rowNum >= 6 && rowNum <= 7));
    if (isRestrictedBudgetRow || isRestrictedOutgoingsRow) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: You do not have permission to modify salary or dividend figures."
      });
    }
  }

  const isMonthlyOutgoingsCol =
    (colIndex >= 6 && colIndex <= 17) || (colIndex >= 21 && colIndex <= 32) || (colIndex >= 36 && colIndex <= 47);
  if (
    !sessionUser?.isAdmin &&
    (screenTab === "outgoings" || screenTab === "contractors") &&
    rowNum >= 126 &&
    rowNum <= 224 &&
    isMonthlyOutgoingsCol
  ) {
    const { fetchOutgoingsReconciledColLetters } = await import("./expensesService.js");
    const reconciledCols = await fetchOutgoingsReconciledColLetters(
      resolvedClient || req.body.clientName || "",
      clientSheetId || masterSheetId
    );
    if (reconciledCols.has(cleanColLetter)) {
      return res.status(403).json({
        success: false,
        error: "Cannot modify expenses for a reconciled month.",
      });
    }
  }

  // Column-specific data validation
  const strVal = String(value ?? "").trim();
  if (screenTab === "budget") {
    const budScalar = mapBudgetColToCanonicalScalar(colIndex);
    const canonBudgetCol = budScalar ? budScalar.scalarIdx : colIndex;
    if (canonBudgetCol === 4 || (rowNum === 142 && canonBudgetCol === 1)) {
      if (strVal !== "") {
        const cleanNum = parseFloat(strVal.replace(/%/g, ""));
        if (isNaN(cleanNum) || cleanNum < 0 || cleanNum > 100) {
          return res.status(400).json({
            success: false,
            error: `${rowNum === 142 && canonBudgetCol === 1 ? "Des. CoS %" : "Del %"} must be a percentage between 0 and 100`
          });
        }
      }
    }
  } else {
    if (colIndex === 1) { // VAT?
      const lower = strVal.toLowerCase();
      if (lower !== "" && lower !== "yes" && lower !== "no") {
        return res.status(400).json({ success: false, error: "VAT? must be 'Yes' or 'No'" });
      }
    } else if (colIndex === 2 || colIndex === 3) { // Inv? or Pay?
      const lower = strVal.toLowerCase();
      if (lower !== "" && lower !== "curr" && lower !== "next") {
        return res.status(400).json({ success: false, error: `${colIndex === 2 ? "Inv?" : "Pay?"} must be 'Curr' or 'Next'` });
      }
    } else if (colIndex === 4 || colIndex === 5) { // Del or Likl. %
      if (strVal !== "") {
        const cleanNum = parseFloat(strVal.replace(/%/g, ""));
        if (isNaN(cleanNum) || cleanNum < 0 || cleanNum > 100) {
          return res.status(400).json({
            success: false,
            error: `${colIndex === 4 ? "Del" : "Likl. %"} must be a percentage between 0 and 100`
          });
        }
      }
    }
  }

  try {
    let targetSpreadsheetId = clientSheetId || masterSheetId;
    if (!clientSheetId && masterSheetId && screenTab === "budget") {
      try {
        const c1Res = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: extractSheetIdFromUrl(masterSheetId) || masterSheetId,
          range: "KeyInfo!C1",
        }));
        const c1Val = c1Res.data.values?.[0]?.[0];
        if (c1Val) targetSpreadsheetId = extractSheetIdFromUrl(c1Val) || String(c1Val).trim();
      } catch (e) { }
    }

    const sheetIdClean = extractSheetIdFromUrl(targetSpreadsheetId) || targetSpreadsheetId;
    const targetTab = screenTab === "budget" ? "Budget" : "Outgoings";
    const cellRange = `${targetTab}!${cleanColLetter}${rowNum}`;

    // Sanitize user inputs to prevent CSV / Spreadsheet formula injection (CWE-1236)
    const safeValue = sanitizeFormulaInput(value ?? "");

    let formattedValue = value ?? "";
    let rawHeader = req.body.headerLabel || req.body.monthLabel || "";
    let updatedMatrix = null;

    const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
    const directRes = await updateViewCellDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      screenTab,
      rowNum,
      colIdx: colIndex,
      value: safeValue,
      outgoingItemUuid: req.body.outgoingItemUuid || null,
      budgetItemUuid: req.body.budgetItemUuid || null,
      lineKey: req.body.lineKey || "",
      section: req.body.section || "",
      periodYm: req.body.periodYm || "",
      fieldKey: req.body.fieldKey || "",
      confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
      isSysAdmin,
    });

    if (directRes?.requiresFormulaOverride) {
      return res.status(directRes.statusCode || 409).json(directRes);
    }

    if (directRes?.handled) {
      if (directRes.formattedValue !== undefined) {
        formattedValue = directRes.formattedValue;
      }
      if (directRes.headerLabel && !rawHeader) {
        rawHeader = directRes.headerLabel;
      }
      updatedMatrix = directRes.updatedMatrix || null;
      if (screenTab === "budget" && rowNum >= 58 && rowNum <= 112 && (colIndex === 2 || colIndex === 3 || colIndex === 68 || colIndex === 69 || colIndex === 73 || colIndex === 74)) {
        formattedValue = formatBudgetSerialMonth_(formattedValue);
      }
    } else {
      const updateRes = await withRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean,
          range: cellRange,
          valueInputOption: "USER_ENTERED",
          includeValuesInResponse: true,
          responseValueRenderOption: "FORMATTED_VALUE",
          _deferBackgroundRecompute: true,
          requestBody: { values: [[safeValue]] }
        })
      );

      const returnedCellVal = updateRes?.data?.updatedData?.values?.[0]?.[0];
      if (returnedCellVal !== undefined) {
        formattedValue = returnedCellVal;
      }
      if (screenTab === "budget" && rowNum >= 58 && rowNum <= 112 && (colIndex === 2 || colIndex === 3 || colIndex === 68 || colIndex === 69 || colIndex === 73 || colIndex === 74)) {
        formattedValue = formatBudgetSerialMonth_(formattedValue);
      }

      if (screenTab === "budget") {
        try {
          const getBudgetRes = await withRetry(() =>
            sheets.spreadsheets.get({
              spreadsheetId: sheetIdClean,
              ranges: ["Budget!A1:BY253"],
              fields: FIELDS,
            })
          );
          const rData = getBudgetRes.data.sheets[0]?.data[0]?.rowData || [];
          updatedMatrix = normalizeBudgetSalaryDatesInMatrix_(rData.map(r => (r.values || []).map(parseCell)));
        } catch (e) {
          console.warn("Could not fetch updated budget matrix:", e);
        }
      }
    }

    const budLogScalar = screenTab === "budget" ? mapBudgetColToCanonicalScalar(colIndex) : null;
    const logColIdx = budLogScalar ? budLogScalar.scalarIdx : colIndex;
    const monthText = logColIdx >= 6 && rawHeader ? getFullMonthYear(rawHeader) : "";

    (async () => {
      try {
        let resolvedClient = directRes?.clientName || req.body.clientName || "";
        if (!resolvedClient) {
          resolvedClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
        }
        let headerForLog = rawHeader;
        if (!headerForLog && logColIdx >= 6 && !directRes?.handled) {
          try {
            const hRes = await sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: `${targetTab}!${colLetter}1`,
              valueRenderOption: "FORMATTED_VALUE"
            });
            headerForLog = hRes.data?.values?.[0]?.[0] || "";
          } catch (_) { }
        }
        const resolvedMonthText = logColIdx >= 6 ? getFullMonthYear(headerForLog) : "";
        const ident = contractorName || rowDescription || `Row ${rowNum}`;
        const isCleared = formattedValue === "" || formattedValue === null || formattedValue === undefined;
        let summary = "";

        if (logColIdx >= 6) {
          if (resolvedMonthText) {
            summary = isCleared
              ? `Updated ${ident} for ${resolvedMonthText} (cleared)`
              : `Updated ${ident} for ${resolvedMonthText} to ${formattedValue}`;
          } else {
            summary = isCleared
              ? `Updated ${ident} (cleared)`
              : `Updated ${ident} to ${formattedValue}`;
          }
        } else if (logColIdx === 0) {
          const typeLabel = screenTab === "contractors" ? "contractor name" : (screenTab === "budget" ? "name / description" : "outgoing description");
          summary = isCleared
            ? `Cleared ${typeLabel} (was "${ident}")`
            : `Updated ${typeLabel} to "${formattedValue}"`;
        } else if (logColIdx === 1) {
          if (screenTab === "budget" && rowNum === 142) {
            summary = isCleared
              ? `Cleared Des. CoS % for Making up CoS`
              : `Updated Des. CoS % for Making up CoS to "${formattedValue}"`;
          } else if (screenTab === "budget" && rowNum >= 58 && rowNum <= 112) {
            summary = isCleared
              ? `Cleared Equiv salary for ${ident}`
              : `Updated Equiv salary for ${ident} to "${formattedValue}"`;
          } else {
            summary = isCleared
              ? `Cleared VAT? for ${ident}`
              : `Updated VAT? for ${ident} to "${formattedValue}"`;
          }
        } else if (logColIdx === 2) {
          if (screenTab === "budget" && rowNum >= 58 && rowNum <= 112) {
            summary = isCleared
              ? `Cleared start month for ${ident}`
              : `Updated start month for ${ident} to "${formattedValue}"`;
          } else {
            summary = isCleared
              ? `Cleared Inv? for ${ident}`
              : `Updated Inv? for ${ident} to "${formattedValue}"`;
          }
        } else if (logColIdx === 3) {
          if (screenTab === "budget" && rowNum >= 58 && rowNum <= 112) {
            summary = isCleared
              ? `Cleared end month for ${ident}`
              : `Updated end month for ${ident} to "${formattedValue}"`;
          } else {
            summary = isCleared
              ? `Cleared Pay? for ${ident}`
              : `Updated Pay? for ${ident} to "${formattedValue}"`;
          }
        } else if (logColIdx === 4) {
          summary = isCleared
            ? `Cleared Del for ${ident}`
            : `Updated Del for ${ident} to "${formattedValue}"`;
        } else if (logColIdx === 5) {
          summary = isCleared
            ? `Cleared Likl. % for ${ident}`
            : `Updated Likl. % for ${ident} to "${formattedValue}"`;
        } else {
          summary = isCleared
            ? `Updated ${ident} (cleared)`
            : `Updated ${ident} to ${formattedValue}`;
        }

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: resolvedClient,
          category: screenTab === "budget" ? "BUDGET" : "EXPENSES",
          action: screenTab === "budget" ? "Budget Cell Updated" : (screenTab === "contractors" ? "Contractor Cell Updated" : "Outgoing Cell Updated"),
          summary,
          details: {
            tab: targetTab,
            cellRef: `${colLetter}${rowNum}`,
            sheetRow: rowNum,
            colLetter,
            month: resolvedMonthText || undefined,
            fieldName: resolvedMonthText || headerForLog || colLetter,
            rowIdentifier: ident,
            newValue: formattedValue,
            screenTab,
            clientName: resolvedClient
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();

    // Invalidate cached view data across both PMA and Portal
    const cleanId = unwrapSheetId(extractSheetIdFromUrl(sheetIdClean) || sheetIdClean);
    const cleanClientArg = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || cleanId);
    const cleanMasterArg = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
    memoryCache.del(`pulse:view_data:${cleanId}:*`);
    memoryCache.del(`pulse:view_data:${cleanId}:${screenTab}`);
    if (redisClient?.isOpen) {
      redisClient.del(`pulse:view_data:${cleanId}:${screenTab}`).catch(() => { });
    }
    if (!directRes?.didInvalidateCache) {
      await invalidatePmaClientCache(
        cleanClientArg,
        cleanMasterArg,
        screenTab === "budget"
          ? ["views", "budget", "settings", "keyinfo", "outgoings", "jobs"]
          : ["outgoings", "views", "cash", "settings", "keyinfo"]
      ).catch(() => { });
    }

    return res.status(200).json({
      success: true,
      ...(sessionUser.isAdmin ? { cellRef: `${colLetter}${rowNum}` } : {}),
      value: formattedValue,
      monthText,
      updatedMatrix: sanitizeViewDataForUser({ tab: screenTab, matrix: updatedMatrix }, sessionUser)?.matrix ?? updatedMatrix
    });
  } catch (err) {
    console.error("❌ handleUpdateViewCell error:", err);
    return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

export async function handleSpreadViewRow(req, res, sheets) {
  const {
    clientSheetId,
    masterSheetId,
    sheetRow,
    startColLetter,
    endColLetter,
    values,
    rowDescription,
    screenTab = "budget",
  } = req.body;

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Read-only sessions cannot modify budget rows." });
  }

  if ((!clientSheetId && !masterSheetId) || !sheetRow || !startColLetter || !endColLetter || !Array.isArray(values)) {
    return res.status(400).json({ success: false, error: "Missing required fields for spread" });
  }

  let resolvedClient = req.body.clientName || "";
  for (const sid of [clientSheetId, masterSheetId].filter(Boolean)) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, resolvedClient, sheets || null);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client" });
    }
    resolvedClient = auth.clientName || resolvedClient;
  }

  const spreadValidation = validateSpreadViewRowRequest_({
    screenTab,
    rowNum: sheetRow,
    startColLetter,
    endColLetter,
  });
  if (!spreadValidation.allowed) {
    return res.status(spreadValidation.statusCode).json({ success: false, error: spreadValidation.error });
  }
  const { rowNum, startColLetter: cleanStartCol, endColLetter: cleanEndCol } = spreadValidation;

  const startColIdx = colLetterToNum(cleanStartCol) - 1;
  const endColIdx = colLetterToNum(cleanEndCol) - 1;
  if (
    isNaN(startColIdx) ||
    isNaN(endColIdx) ||
    startColIdx < 6 ||
    endColIdx < startColIdx ||
    endColIdx > 47
  ) {
    return res.status(400).json({ success: false, error: "Invalid column range for spread." });
  }
  for (let c = startColIdx; c <= endColIdx; c++) {
    if (!isBudgetCellEditable(rowNum, c)) {
      return res.status(403).json({ success: false, error: "One or more target columns are not editable." });
    }
  }
  const maxLen = endColIdx - startColIdx + 1;
  if (values.length > maxLen) {
    return res.status(400).json({ success: false, error: "Too many values for specified column range." });
  }

  try {
    let targetSpreadsheetId = clientSheetId || masterSheetId;
    if (!clientSheetId && masterSheetId) {
      try {
        const c1Res = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: extractSheetIdFromUrl(masterSheetId) || masterSheetId,
          range: "KeyInfo!C1",
        }));
        const c1Val = c1Res.data.values?.[0]?.[0];
        if (c1Val) targetSpreadsheetId = extractSheetIdFromUrl(c1Val) || String(c1Val).trim();
      } catch (e) { }
    }

    const sheetIdClean = extractSheetIdFromUrl(targetSpreadsheetId) || targetSpreadsheetId;
    const targetTab = "Budget";
    const range = `${targetTab}!${cleanStartCol}${rowNum}:${cleanEndCol}${rowNum}`;

    const safeValues = values.map((v) => sanitizeFormulaInput(v ?? ""));

    let updatedMatrix = null;
    const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
    const directRes = await spreadViewRowDirect({
      clientSheetId: sheetIdClean,
      clientName: resolvedClient || req.body.clientName || "",
      rowNum,
      startColIdx,
      endColIdx,
      values: safeValues,
      budgetItemUuid: req.body?.budgetItemUuid || null,
      lineKey: req.body?.lineKey || "",
      section: req.body?.section || "",
      periodYms: Array.isArray(req.body?.periodYms) ? req.body.periodYms : null,
      confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
      isSysAdmin,
    });

    if (directRes?.requiresFormulaOverride) {
      return res.status(directRes.statusCode || 409).json(directRes);
    }

    if (directRes?.handled) {
      updatedMatrix = directRes.updatedMatrix || null;
      if (!resolvedClient && directRes.clientName) resolvedClient = directRes.clientName;
    } else {
      await withRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean,
          range,
          valueInputOption: "USER_ENTERED",
          _deferBackgroundRecompute: true,
          requestBody: { values: [safeValues] },
        })
      );

      // Fetch updated budget matrix
      try {
        const getBudgetRes = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges: ["Budget!A1:BY253"],
            fields: FIELDS,
          })
        );
        const rData = getBudgetRes.data.sheets[0]?.data[0]?.rowData || [];
        updatedMatrix = normalizeBudgetSalaryDatesInMatrix_(rData.map((r) => (r.values || []).map(parseCell)));
      } catch (e) {
        console.warn("Could not fetch updated budget matrix after spread:", e);
      }
    }

    (async () => {
      try {
        if (!resolvedClient) {
          resolvedClient = await resolveClientNameBySheetId(
            sheets,
            extractSheetIdFromUrl(clientSheetId || masterSheetId) || clientSheetId || masterSheetId,
            req.body.automationCommanderSheetId
          );
        }
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: resolvedClient,
          category: "BUDGET",
          action: "Budget Row Spread",
          summary: `Spread ${rowDescription || `Row ${rowNum}`} across ${cleanStartCol}-${cleanEndCol}`,
          details: {
            tab: targetTab,
            range,
            sheetRow: rowNum,
            values: safeValues,
            clientName: resolvedClient,
          },
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();

    const cleanId = unwrapSheetId(extractSheetIdFromUrl(sheetIdClean) || sheetIdClean);
    const cleanClientArg = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || cleanId);
    const cleanMasterArg = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
    memoryCache.del(`pulse:view_data:${cleanId}:*`);
    memoryCache.del(`pulse:view_data:${cleanId}:budget`);
    if (redisClient?.isOpen) {
      redisClient.del(`pulse:view_data:${cleanId}:budget`).catch(() => { });
    }
    if (!directRes?.didInvalidateCache) {
      await invalidatePmaClientCache(
        cleanClientArg,
        cleanMasterArg,
        ["views", "budget", "settings", "keyinfo", "outgoings", "jobs"]
      ).catch(() => { });
    }

    return res.status(200).json({
      success: true,
      ...(sessionUser.isAdmin ? { range } : {}),
      values: safeValues,
      updatedMatrix: sanitizeViewDataForUser({ tab: "budget", matrix: updatedMatrix }, sessionUser)?.matrix ?? updatedMatrix,
    });
  } catch (err) {
    console.error("❌ handleSpreadViewRow error:", err);
    return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

/**
 * Update or clear a cell note on any spreadsheet tab (Budget, Salaries, Outgoings, NBtoFind)
 */
export async function handleUpdateCellNote(req, res, sheets) {
  const {
    clientSheetId,
    masterSheetId,
    tab = "Budget",
    sheetRow,
    colLetter,
    colIdx,
    note = "",
    clientName,
    jobUuid = null,
    invoiceUuid = null,
    expenseUuid = null,
    fieldIdx = null,
  } = req.body;

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Read-only sessions cannot modify cell notes." });
  }

  if (!clientSheetId && !masterSheetId) {
    return res.status(400).json({ success: false, error: "Missing sheet ID" });
  }
  const hasEntityUuidForJob = Boolean(jobUuid || invoiceUuid || expenseUuid);
  const targetTabNormPre = String(tab || "").toLowerCase();
  const isJobTabPre = targetTabNormPre.includes("confirmed") || targetTabNormPre.includes("pipeline");
  if (!sheetRow && !(isJobTabPre && hasEntityUuidForJob)) {
    return res.status(400).json({ success: false, error: "Missing sheetRow" });
  }

  let boundClient = clientName || "";
  for (const sid of [clientSheetId, masterSheetId].filter(Boolean)) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, boundClient, sheets || null);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client" });
    }
    boundClient = auth.clientName || boundClient;
  }

  const rowNum = sheetRow ? parseInt(sheetRow, 10) : 2;
  if (!Number.isInteger(rowNum) || rowNum < 2 || rowNum > 5000) {
    return res.status(400).json({ success: false, error: "Invalid row index for note" });
  }
  let colIndex = 0;
  let finalColLetter = colLetter || "A";
  if (colIdx !== undefined) {
    colIndex = parseInt(colIdx, 10);
    finalColLetter = colIndexToLetter(colIndex + 1);
  } else if (colLetter) {
    colIndex = colLetterToNum(colLetter) - 1;
    finalColLetter = String(colLetter).toUpperCase();
  } else if (fieldIdx !== null && fieldIdx !== undefined && (invoiceUuid || expenseUuid)) {
    const fIdxNum = parseInt(fieldIdx, 10);
    const slotBase = invoiceUuid ? 41 : 75;
    if (Number.isInteger(fIdxNum) && fIdxNum >= 0 && fIdxNum <= 6) {
      colIndex = slotBase + fIdxNum;
      finalColLetter = colIndexToLetter(colIndex + 1);
    }
  }
  if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= 265 || !/^[A-Z]{1,3}$/.test(finalColLetter)) {
    return res.status(400).json({ success: false, error: "Invalid column index for note" });
  }

  const targetTabNormalized = String(tab || "").toLowerCase();
  let targetTab = "Budget";
  let targetSpreadsheetId = masterSheetId || clientSheetId;

  if (targetTabNormalized.includes("budget")) {
    targetTab = "Budget";
    targetSpreadsheetId = clientSheetId || masterSheetId;
  } else if (targetTabNormalized.includes("outgnotes")) {
    targetTab = "OutgNotes";
    targetSpreadsheetId = clientSheetId || masterSheetId;
  } else if (targetTabNormalized.includes("outgoings")) {
    targetTab = "Outgoings";
    targetSpreadsheetId = clientSheetId;
  } else if (targetTabNormalized.includes("nbtofind")) {
    targetTab = "NBtoFind";
    targetSpreadsheetId = clientSheetId;
  } else if (targetTabNormalized.includes("salaries")) {
    targetTab = "Salaries";
    targetSpreadsheetId = clientSheetId || masterSheetId;
  } else if (targetTabNormalized.includes("confirmed")) {
    targetTab = "Confirmed";
    targetSpreadsheetId = clientSheetId;
  } else if (targetTabNormalized.includes("pipeline")) {
    targetTab = "Pipeline";
    targetSpreadsheetId = clientSheetId;
  } else {
    return res.status(400).json({ success: false, error: "Unsupported section for notes" });
  }

  // Per-tab coordinate bounds validation
  const TAB_NOTE_BOUNDS = {
    Budget: { minRow: 2, maxRow: 300, minCol: 0, maxCol: 60 },
    Outgoings: { minRow: 13, maxRow: 224, minCol: 6, maxCol: 47 },
    OutgNotes: { minRow: 13, maxRow: 224, minCol: 6, maxCol: 47 },
    NBtoFind: { minRow: 2, maxRow: 300, minCol: 0, maxCol: 60 },
    Salaries: { minRow: 2, maxRow: 300, minCol: 0, maxCol: 263 },
    Confirmed: { minRow: 2, maxRow: 5000, minCol: 0, maxCol: 100 },
    Pipeline: { minRow: 2, maxRow: 5000, minCol: 0, maxCol: 100 },
  };
  const hasSemanticEntityNote = Boolean(
    (req.body?.outgoingItemUuid ||
      req.body?.budgetItemUuid ||
      req.body?.employeeUuid ||
      jobUuid) &&
      (/^\d{4}-\d{2}$/.test(String(req.body?.periodYm || req.body?.monthKey || "").trim()) ||
        Boolean(req.body?.fieldKey || req.body?.lineKey))
  );
  const tabBounds = TAB_NOTE_BOUNDS[targetTab];
  if (
    !tabBounds ||
    (!hasSemanticEntityNote &&
      (rowNum < tabBounds.minRow ||
        rowNum > tabBounds.maxRow ||
        colIndex < tabBounds.minCol ||
        colIndex > tabBounds.maxCol))
  ) {
    return res.status(400).json({ success: false, error: "Invalid cell coordinates for note update" });
  }

  if (!canViewSalariesAndDividends(sessionUser)) {
    const isRestrictedNote =
      targetTab === "Salaries" ||
      (targetTab === "Budget" && rowNum >= 58 && rowNum <= 120) ||
      ((targetTab === "Outgoings" || targetTab === "OutgNotes") &&
        ((rowNum >= 115 && rowNum <= 123) || (rowNum >= 230 && rowNum <= 238) || (rowNum >= 6 && rowNum <= 7)));
    if (isRestrictedNote) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: You do not have permission to modify salary or dividend notes."
      });
    }
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(targetSpreadsheetId) || targetSpreadsheetId;
    let cleanNote = String(note ?? "");

    const directRes = await updateCellNoteDirect({
      clientSheetId: clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : sheetIdClean,
      masterSheetId: masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "",
      clientName: clientName || "",
      targetTab,
      rowNum,
      colIdx: colIndex,
      note: cleanNote,
      jobUuid,
      invoiceUuid,
      expenseUuid,
      fieldIdx,
      outgoingItemUuid: req.body?.outgoingItemUuid || null,
      budgetItemUuid: req.body?.budgetItemUuid || null,
      employeeUuid: req.body?.employeeUuid || null,
      rowKey: req.body?.rowKey || null,
      lineKey: req.body?.lineKey || null,
      periodYm: req.body?.periodYm || null,
      monthKey: req.body?.monthKey || null,
      fieldKey: req.body?.fieldKey || null,
    });

    if (directRes?.handled) {
      cleanNote = directRes.cleanNote ?? cleanNote;
    } else {
      const gid = await getSheetGid(sheets, sheetIdClean, targetTab);

      if (targetTab === "Outgoings" || targetTab === "OutgNotes") {
        const sanitizedUserText = cleanNote.replace(/[{}]/g, "").trim();
        let existingNote = "";
        try {
          const existingResp = await withRetry(() =>
            sheets.spreadsheets.get({
              spreadsheetId: sheetIdClean,
              ranges: [`${targetTab}!${finalColLetter}${rowNum}`],
              includeGridData: true,
              fields: "sheets.data.rowData.values.note",
            })
          );
          existingNote = String(existingResp?.data?.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0]?.note || "");
        } catch (readNoteErr) {
          console.warn(`[handleUpdateCellNote] Existing note lookup skipped for ${targetTab}!${finalColLetter}${rowNum}:`, readNoteErr.message);
        }
        const preservedMetaLines = existingNote
          .split(/\r?\n/)
          .filter((line) => /\{App ID:/i.test(line));
        cleanNote = [sanitizedUserText, ...preservedMetaLines].filter(Boolean).join("\n\n");
      }

      const hasOutgMirror = targetTab === "Outgoings" && rowNum >= 1 && rowNum <= 111 && colIndex < 48;

      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          ...(hasOutgMirror ? { _skipFormulaRecompute: true } : { _deferBackgroundRecompute: true }),
          requestBody: {
            requests: [
              {
                updateCells: {
                  range: {
                    sheetId: gid,
                    startRowIndex: rowNum - 1,
                    endRowIndex: rowNum,
                    startColumnIndex: colIndex,
                    endColumnIndex: colIndex + 1,
                  },
                  rows: [{ values: [{ note: cleanNote }] }],
                  fields: "note",
                },
              },
            ],
          },
        })
      );

      if (hasOutgMirror) {
        const safeOutgNote = /^[\s'’]*[=+\-@]/.test(cleanNote)
          ? "'" + cleanNote.replace(/^[\s'’]+/, "")
          : cleanNote;
        const outgCellRange = `OutgNotes!${finalColLetter}${rowNum}`;
        const cIdClean = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : null;
        const mIdClean = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
        const sbCtx = mIdClean
          ? await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean, clientName }).catch(() => null)
          : null;
        const shouldMirrorMasterOutgNotes = Boolean(mIdClean) && sbCtx?.masterComputeMode !== "native";
        const outgWrites = [];
        if (cIdClean) {
          outgWrites.push(
            sheets.spreadsheets.values.update({
              spreadsheetId: cIdClean,
              range: outgCellRange,
              valueInputOption: "RAW",
              _deferBackgroundRecompute: true,
              requestBody: { values: [[safeOutgNote]] }
            }).catch(() => { })
          );
        }
        if (shouldMirrorMasterOutgNotes) {
          outgWrites.push(
            sheets.spreadsheets.values.update({
              spreadsheetId: mIdClean,
              range: outgCellRange,
              valueInputOption: "RAW",
              _deferBackgroundRecompute: true,
              requestBody: { values: [[safeOutgNote]] }
            }).catch(() => { })
          );
        }
        if (outgWrites.length > 0) await Promise.allSettled(outgWrites);
      }
    }

    // Invalidate caches
    const cleanId = unwrapSheetId(extractSheetIdFromUrl(sheetIdClean) || sheetIdClean);
    const cleanMasterArg = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
    memoryCache.del(`pulse:view_data:${cleanId}:*`);
    if (redisClient?.isOpen) {
      const tabKeysToBust = [...new Set([targetTab.toLowerCase(), targetTabNormalized].filter(Boolean))];
      await Promise.all(
        tabKeysToBust.map((tk) => redisClient.del(`pulse:view_data:${cleanId}:${tk}`).catch(() => { }))
      );
    }
    await invalidatePmaClientCache(cleanId, cleanMasterArg, ["outgoings", "views"]).catch(() => { });

    let resolvedClient = directRes?.clientName || clientName || "";
    if (!resolvedClient) {
      resolvedClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: resolvedClient,
      category: "NOTE",
      action: cleanNote ? "Cell Note Updated" : "Cell Note Cleared",
      summary: cleanNote
        ? `Updated cell note on ${targetTab}!${finalColLetter}${rowNum}`
        : `Cleared cell note on ${targetTab}!${finalColLetter}${rowNum}`,
      details: {
        tab: targetTab,
        cellRef: `${finalColLetter}${rowNum}`,
        sheetRow: rowNum,
        colLetter: finalColLetter,
        note: cleanNote,
        clientName: resolvedClient,
      },
    }).catch((e) => console.error("PMA log failed:", e));

    return res.status(200).json({
      success: true,
      ...(sessionUser.isAdmin ? { tab: targetTab } : {}),
      sheetRow: rowNum,
      colLetter: finalColLetter,
      note: cleanNote,
    });
  } catch (err) {
    console.error("❌ handleUpdateCellNote error:", err);
    return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

