/**
 * ============================================================================
 * SALARIES SERVICE
 * ============================================================================
 * Provides data reading and editing capabilities for:
 * 1. Master Sheet "Salaries" tab:
 *    - Employee metadata (A4:I53)
 *    - Monthly 7-column figures (Column L onwards: Salary, Ee NICs, Er NICs,
 *      Student loan payments, Ee pension, Er pension, PAYE)
 *    - Actuals (rows 304:353) vs Forecast (rows 154:203) detection
 *    - Column totals (rows 55, 57, 58)
 *    - Monthly summary calculations (rows 60 to 77)
 * 2. Client Sheet "Outgoings" tab:
 *    - "Dividends in lieu of salary" (rows 118 to 121)
 *    - Delivery % (Col E)
 *    - 3 Financial Years (FY1, FY2, FY3) with 12 months each + FY totals
 *    - Totals for delivery (row 120) and non-delivery (row 121)
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSheetsClient, withRetry, getSheetGid, extractSheetIdFromUrl } from "./sheetsClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import { sanitizeFormulaInput, formatTextForSheetUserEntered, unwrapSheetId } from "./userPermissions.js";
import { memoryCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { readEntityMetaField } from "./phase12SchemaStatus.js";
import { redisClient } from "./redisClient.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { scheduleWaitUntil_ } from "./alertState.js";
import { parseSheetDate, toInputDateFormat, toSheetDateFormat, stripSheetTextEscape } from "../utils/helpers.js";
import { deriveCalendarFyLabelFromEndYm, resolveCalendarFyLabel } from "../utils/fyLabelHelper.js";
import {
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  extractPayrollTaxTable,
  filterSalaryIncreaseRulesForFy,
  formatBudgetDateDMmmYy,
  formatCleanFyLabel,
  isBudgetPerFyEnabled,
  isBudgetSalaryParityFy,
  normalizeBudgetCategoryName,
  normalizeBudgetLocksByFy,
  normalizeBudgetSalarySyncByFy,
  parseBudgetDateToSerial,
} from "../utils/budgetCalcHelper.js";
import {
  ensurePerFyBudgetEnabledForClient,
  mapSalaryIncreaseRulesToEmployees,
} from "./budgetSalarySyncService.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { buildClientHeaderYmLookups } from "./phase8BridgeLayoutService.js";
import {
  resolveSupabaseSheetContext,
  flushImmediateAndScheduleBackgroundClientRecomputes,
  commitDirectRelationalProjectionToEngine_,
} from "./masterEngineService.js";
import {
  getClientRelationalInputsLookup,
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  sliceRelationalTabValues,
  buildRelationalSheetRowData,
  resolveAuthoritativeInputAnchor,
} from "./relationalInputsService.js";
import {
  saveEmployeeDataDirect,
  deleteEmployeeDataDirect,
  syncLiveSalaryIncreaseRulesToEmployees_,
  loadClientYmLookups_,
  saveSalaryAmountOverrideDirect,
  saveSalaryActualsBatchDirect,
  copySalaryMonthDirect,
  saveSalaryForecastOverrideDirect,
  saveDividendsDataDirect,
  saveProfitShareReleaseDirect,
  saveEmploymentAllowanceActualDirect,
  saveEmploymentAllowanceOpeningBalanceDirect,
} from "./relationalWorkspaceService.js";
import { loadClientProfitShareContextForMonth } from "./profitShareContextHelper.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { DEFAULT_MATERNITY_POLICY, normalizeMaternityPolicy } from "../utils/salaryAdjustmentCore.js";
import { buildPayrollOverrideSignature, computeStandingFutureSheetOverrideMap } from "../utils/salariesPeriodUtils.js";

export function colIdxToLetter(colIdx) {
  let temp = colIdx + 1;
  let letter = "";
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

export function colLetterToIdx(colLetter) {
  let idx = 0;
  const s = String(colLetter || "").toUpperCase().trim();
  for (let i = 0; i < s.length; i++) {
    idx = idx * 26 + (s.charCodeAt(i) - 64);
  }
  return idx - 1;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseMonthYearHeader(label) {
  if (!label || typeof label !== "string") return null;
  const match = label.trim().match(/^([A-Za-z]{3})\s*'?(\d{2,4})$/i);
  if (!match) return null;
  const mStr = match[1].toLowerCase();
  const monthIdx = MONTH_NAMES.indexOf(mStr);
  if (monthIdx === -1) return null;
  let year = parseInt(match[2], 10);
  if (year < 100) year += 2000;
  return { monthIdx, year, label: `${match[1]} ${String(year).slice(-2)}` };
}

export function parseHeaderMonthMeta_(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === "") return null;
  if (typeof rawVal === "string") {
    const parsed = parseMonthYearHeader(rawVal);
    if (parsed) return parsed;
  }
  const d = parseSheetDate(rawVal);
  if (!d) return null;
  const mNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return {
    monthIdx: d.getMonth(),
    year: d.getFullYear(),
    label: `${mNames[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`,
  };
}

export function getPreviousCalendarMonthLabel() {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  const mStr = MONTH_NAMES[d.getMonth()];
  const capitalized = mStr.charAt(0).toUpperCase() + mStr.slice(1);
  const yStr = String(d.getFullYear()).slice(-2);
  return `${capitalized} ${yStr}`;
}

export function buildDividendsSectionFromRaw_({
  outgoingsHeaders = [],
  outgoingsDividendsRaw = [],
  row118Uuid = null,
  row119Uuid = null,
} = {}) {
  // Outgoings FY1: cols 6..17 (G..R), Total col 19 (T)
  // Outgoings FY2: cols 21..32 (V..AG), Total col 34 (AI)
  // Outgoings FY3: cols 36..47 (AK..AV), Total col 49 (AX)
  const buildDivMonthCol = (colIdx, fallbackIdx) => {
    const lbl = String(outgoingsHeaders[colIdx] || `M${fallbackIdx + 1}`).trim();
    const parsed = parseMonthYearHeader(lbl);
    return {
      colIdx,
      colLetter: colIdxToLetter(colIdx),
      label: lbl,
      isoMonth: parsed ? `${parsed.year}-${String(parsed.monthIdx + 1).padStart(2, "0")}` : null,
    };
  };
  const fyConfigs = [
    { fyIndex: 0, totalColIdx: 19, totalColLetter: "T", startCol: 6 },
    { fyIndex: 1, totalColIdx: 34, totalColLetter: "AI", startCol: 21 },
    { fyIndex: 2, totalColIdx: 49, totalColLetter: "AX", startCol: 36 },
  ].map(({ fyIndex, totalColIdx, totalColLetter, startCol }) => {
    const monthCols = Array.from({ length: 12 }, (_, i) => buildDivMonthCol(startCol + i, i));
    const label = resolveCalendarFyLabel({
      rawHeader: outgoingsHeaders[totalColIdx],
      months: monthCols,
      fyStartYm: monthCols[0]?.isoMonth || "",
      fallback: `FY${fyIndex + 1}`,
    });
    return {
      fyIndex,
      label,
      totalColIdx,
      totalColLetter,
      monthCols,
    };
  });

  // Find default FY matching current date
  const now = new Date();
  const curMonthIdx = now.getMonth();
  const curYear = now.getFullYear();
  let defaultFyIndex = 0;

  fyConfigs.forEach((fy, fIdx) => {
    const hasCur = fy.monthCols.some((m) => {
      const parsed = parseMonthYearHeader(m.label);
      return parsed && parsed.monthIdx === curMonthIdx && parsed.year === curYear;
    });
    if (hasCur) defaultFyIndex = fIdx;
  });

  // Outgoings Rows:
  // outgoingsDividendsRaw[0] = Row 118 (Dividends in lieu of salary)
  // outgoingsDividendsRaw[1] = Row 119 (Second row / slot)
  // outgoingsDividendsRaw[2] = Row 120 (Total div in lieu of salary - delivery)
  // outgoingsDividendsRaw[3] = Row 121 (Total div in lieu of salary - non-delivery)
  const row118 = outgoingsDividendsRaw[0] || [];
  const row119 = outgoingsDividendsRaw[1] || [];
  const row120 = outgoingsDividendsRaw[2] || [];
  const row121 = outgoingsDividendsRaw[3] || [];

  return {
    defaultFyIndex,
    fyConfigs: fyConfigs.map((fy) => {
      const getMonthVals = (rowArr) =>
        fy.monthCols.map((m) => ({
          colLetter: m.colLetter,
          label: m.label,
          isoMonth: m.isoMonth || null,
          value: rowArr[m.colIdx] || "£0",
        }));

      return {
        ...fy,
        row118: {
          sheetRow: 118,
          outgoingItemUuid: row118Uuid || null,
          description: row118[0] || "Dividends in lieu of salary",
          deliveryPct: row118[4] || "0%", // Col E (idx 4)
          months: getMonthVals(row118),
          total: row118[fy.totalColIdx] || "£0",
        },
        row119: {
          sheetRow: 119,
          outgoingItemUuid: row119Uuid || null,
          description: row119[0] || "",
          deliveryPct: row119[4] || "",
          months: getMonthVals(row119),
          total: row119[fy.totalColIdx] || "",
          hasData: Boolean(row119[0] || row119[fy.totalColIdx]),
        },
        totalsDelivery: {
          sheetRow: 120,
          label: row120[0] || "Total div in lieu of salary - delivery",
          months: getMonthVals(row120),
          total: row120[fy.totalColIdx] || "£0",
        },
        totalsNonDelivery: {
          sheetRow: 121,
          label: row121[0] || "Total div in lieu of salary - non-delivery",
          months: getMonthVals(row121),
          total: row121[fy.totalColIdx] || "£0",
        },
      };
    }),
  };
}

export async function getSalariesData({ clientName, masterSheetId, clientSheetId, bypassCache = false, minBypassAgeMs = 0, _forceInputsReadMode = null }) {
  if (!clientSheetId && !masterSheetId) {
    throw new Error("clientSheetId is required.");
  }

  const cleanClientId = unwrapSheetId(
    extractSheetIdFromUrl(clientSheetId || masterSheetId) || clientSheetId || masterSheetId
  );
  const cacheKey = `salaries_data:${cleanClientId}`;

  const fetchFreshFn = async () => {
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanClientId,
      clientName: clientName && clientName !== "Client" ? clientName : "",
    }).catch(() => null);

    const forceMode = _forceInputsReadMode === "grid" || _forceInputsReadMode === "relational" ? _forceInputsReadMode : null;
    const isPureRel = Boolean(
      sbCtx?.phase9CalcMode === "pure_relational" ||
      sbCtx?.gridStorageRetired === true ||
      forceMode === "relational"
    );
    const useRelReads = forceMode
      ? forceMode === "relational"
      : Boolean(
          (isPureRel || (sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational")) &&
          sbCtx?.clientId
        );

    let outgoingsHeaders = [];
    let outgoingsDividendsRaw = [];
    let clientHeaders = [];
    let clientEmployeesRaw = [];
    let clientActualAmountsRaw = [];
    let clientSummaryRaw = [];
    let clientForecastAmountsRaw = [];
    let clientEffectiveAmountsRaw = [];
    let clientEffectiveTotalsRaw = [];
    let clientActualAmountsNum = [];
    let clientForecastAmountsNum = [];
    let clientEffectiveAmountsNum = [];
    let clientEffectiveTotalsNum = [];
    let clientSummaryNum = [];
    let employeeRowData = [];
    let relLookup = null;
    let relBundleEmployees = [];
    let relBundleAdjustments = [];
    let usedRelReads = false;

    if (useRelReads && sbCtx?.clientId) {
      const bundle = await preloadClientRelationalInputsBundle(sbCtx, { includeSalaries: true, includeOutgoings: true });
      if ((bundle?.rollups?._salariesRollups && bundle?.rollups?._outgoingsRollups) || (isPureRel && bundle)) {
        usedRelReads = true;
        relBundleEmployees = Array.isArray(bundle?.employees) ? bundle.employees : [];
        relBundleAdjustments = Array.isArray(bundle?.employeeAdjustments) ? bundle.employeeAdjustments : [];
        const salState = reconstructRelationalTabFromBundle(bundle, "Salaries");
        const outState = reconstructRelationalTabFromBundle(bundle, "Outgoings");
        outgoingsHeaders = sliceRelationalTabValues(outState, "Outgoings", { startRow0: 0, endRow0: 0, startCol0: 0, endCol0: 52, formatted: true })[0] || [];
        outgoingsDividendsRaw = sliceRelationalTabValues(outState, "Outgoings", { startRow0: 117, endRow0: 120, startCol0: 0, endCol0: 52, formatted: true });
        clientHeaders = sliceRelationalTabValues(salState, "Salaries", { startRow0: 0, endRow0: 2, startCol0: 0, endCol0: 262, formatted: true });
        if (isPureRel) {
          const hasSalHdr = Array.isArray(clientHeaders[0]) && clientHeaders[0].slice(11).some((v) => String(v || "").trim());
          const hasOutHdr = Array.isArray(outgoingsHeaders) && outgoingsHeaders.slice(6).some((v) => String(v || "").trim());
          if (!hasSalHdr || !hasOutHdr) {
            const tki = await loadTenantKeyInfo(sbCtx.clientId, { includeConnectorState: false }).catch(() => null);
            const fyMonths = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
            if (!hasSalHdr && fyMonths.length > 0) {
              if (!Array.isArray(clientHeaders[0])) clientHeaders[0] = [];
              for (let m = 0; m < Math.min(36, fyMonths.length); m++) {
                const lbl = String(fyMonths[m]?.label || "").trim();
                if (lbl) clientHeaders[0][11 + m * 7] = lbl;
              }
            }
            if (!hasOutHdr && fyMonths.length > 0) {
              // bridge-36m-only: synthesizes 3-FY Google Sheet Bridge Outgoings headers (G/V/AK)
              const fyStarts = [6, 21, 36];
              const fyTotals = [19, 34, 49];
              for (let f = 0; f < 3; f++) {
                const endMo = fyMonths[f * 12 + 11];
                outgoingsHeaders[fyTotals[f]] = deriveCalendarFyLabelFromEndYm(endMo?.ym || endMo, `FY${f + 1}`);
                for (let j = 0; j < 12; j++) {
                  const lbl = String(fyMonths[f * 12 + j]?.label || "").trim();
                  if (lbl) outgoingsHeaders[fyStarts[f] + j] = lbl;
                }
              }
            }
          }
        }
        clientEmployeesRaw = sliceRelationalTabValues(salState, "Salaries", { startRow0: 3, endRow0: 52, startCol0: 0, endCol0: 8, formatted: true });
        clientActualAmountsRaw = sliceRelationalTabValues(salState, "Salaries", { startRow0: 3, endRow0: 52, startCol0: 11, endCol0: 262, formatted: true });
        clientSummaryRaw = sliceRelationalTabValues(salState, "Salaries", { startRow0: 59, endRow0: 76, startCol0: 11, endCol0: 262, formatted: true });
        clientForecastAmountsRaw = sliceRelationalTabValues(salState, "Salaries", { startRow0: 153, endRow0: 202, startCol0: 11, endCol0: 262, formatted: true });
        clientEffectiveAmountsRaw = sliceRelationalTabValues(salState, "Salaries", { startRow0: 303, endRow0: 352, startCol0: 11, endCol0: 262, formatted: true });
        clientEffectiveTotalsRaw = sliceRelationalTabValues(salState, "Salaries", { startRow0: 353, endRow0: 357, startCol0: 11, endCol0: 262, formatted: true });
        clientActualAmountsNum = sliceRelationalTabValues(salState, "Salaries", { startRow0: 3, endRow0: 52, startCol0: 11, endCol0: 262, formatted: false });
        clientForecastAmountsNum = sliceRelationalTabValues(salState, "Salaries", { startRow0: 153, endRow0: 202, startCol0: 11, endCol0: 262, formatted: false });
        clientEffectiveAmountsNum = sliceRelationalTabValues(salState, "Salaries", { startRow0: 303, endRow0: 352, startCol0: 11, endCol0: 262, formatted: false });
        clientEffectiveTotalsNum = sliceRelationalTabValues(salState, "Salaries", { startRow0: 353, endRow0: 357, startCol0: 11, endCol0: 262, formatted: false });
        clientSummaryNum = sliceRelationalTabValues(salState, "Salaries", { startRow0: 59, endRow0: 76, startCol0: 11, endCol0: 262, formatted: false });
        employeeRowData = buildRelationalSheetRowData(salState, "Salaries", { startRow0: 3, endRow0: 52, startCol0: 0, endCol0: 8, notesOnly: false });
        relLookup = bundle.relLookup;
      }
    }

    if (!usedRelReads) {
      const sheets = await getSheetsClient();
      // 1. Fetch Salaries & Dividends directly from Client Sheet
      const [clientBatchResp, clientNumBatchResp, employeesGetResp, fetchedLookup] = await Promise.all([
        withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanClientId,
            ranges: [
              "Outgoings!A1:BA1",
              "Outgoings!A118:BA121",
              "Salaries!A1:JC3",      // Headers
              "Salaries!A4:I53",      // Employees metadata
              "Salaries!L4:JC53",     // Client Sheet: Manual overrides / Actuals
              "Salaries!L60:JC77",    // Client Sheet: Summary, EA, HMRC, Bank outflows
              "Salaries!L154:JC203",  // Client Sheet: Forecast amounts
              "Salaries!L304:JC353",  // Client Sheet: Effective amounts (override if present, else forecast)
              "Salaries!L354:JC358",  // Client Sheet: Effective totals (row 355 all, 357 delivery, 358 non-delivery)
            ],
            valueRenderOption: "FORMATTED_VALUE",
          })
        ),
        withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanClientId,
            ranges: [
              "Salaries!L4:JC53",
              "Salaries!L154:JC203",
              "Salaries!L304:JC353",
              "Salaries!L354:JC358",
              "Salaries!L60:JC77",
            ],
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        ),
        withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: cleanClientId,
            ranges: ["Salaries!A4:I53"],
            fields: "sheets.data.rowData.values(formattedValue,note)",
          })
        ),
        sbCtx?.inputsMode === "relational"
          ? getClientRelationalInputsLookup(sbCtx, { includeEmployees: true, includeOutgoing: true }).catch(() => null)
          : Promise.resolve(null),
      ]);

      const clientRanges = clientBatchResp.data.valueRanges || [];
      outgoingsHeaders = clientRanges[0]?.values?.[0] || [];
      outgoingsDividendsRaw = clientRanges[1]?.values || [];
      clientHeaders = clientRanges[2]?.values || [];
      clientEmployeesRaw = clientRanges[3]?.values || [];
      clientActualAmountsRaw = clientRanges[4]?.values || [];
      clientSummaryRaw = clientRanges[5]?.values || [];
      clientForecastAmountsRaw = clientRanges[6]?.values || [];
      clientEffectiveAmountsRaw = clientRanges[7]?.values || [];
      clientEffectiveTotalsRaw = clientRanges[8]?.values || [];
      const clientNumRanges = clientNumBatchResp.data.valueRanges || [];
      clientActualAmountsNum = clientNumRanges[0]?.values || [];
      clientForecastAmountsNum = clientNumRanges[1]?.values || [];
      clientEffectiveAmountsNum = clientNumRanges[2]?.values || [];
      clientEffectiveTotalsNum = clientNumRanges[3]?.values || [];
      clientSummaryNum = clientNumRanges[4]?.values || [];
      employeeRowData = employeesGetResp.data?.sheets?.[0]?.data?.[0]?.rowData || [];
      relLookup = fetchedLookup;
    }

    const masterHeaders = clientHeaders;
    const masterEmployeesRaw = clientEmployeesRaw;
    const effectiveAmountsRaw = clientEffectiveAmountsRaw;
    const totalsRaw = clientEffectiveTotalsRaw;
    const summaryRaw = clientSummaryRaw;
    const forecastAmountsRaw = clientForecastAmountsRaw;
    const masterActualAmountsRaw = clientActualAmountsRaw;

    const employeesRaw = clientEmployeesRaw.length > 0 ? clientEmployeesRaw : masterEmployeesRaw;
    const actualAmountsRaw = clientActualAmountsRaw.length > 0 ? clientActualAmountsRaw : masterActualAmountsRaw;

    // =========================================================================
    // PARSE SALARIES: EMPLOYEES (A4:I53)
    // =========================================================================
    const employees = [];
    for (let i = 0; i < 50; i++) {
      const row = employeesRaw[i] || masterEmployeesRaw[i] || [];
      const rowCells = employeeRowData[i]?.values || [];
      const sheetRow = 4 + i;
      const relEmp = relLookup?.employeesByRow?.get(sheetRow) || null;
      const name = String(row[0] || "").trim();
      const role = String(row[1] || "").trim();
      const fteSalary = String(row[2] || "").trim();
      const fte = String(row[3] || "").trim();
      const startDate = String(row[4] || "").trim();
      const endDate = String(row[5] || "").trim();
      const deliveryPct = String(row[6] || "").trim();
      const studentLoan = String(row[7] || "").trim();
      const pension = String(row[8] || "").trim();

      // Consolidate onto a single employee note attached to the Name cell (index 0),
      // falling back to any legacy field notes if Name note is empty.
      const rawNameNote = rowCells[0]?.note || "";
      const legacyNotes = [1, 2, 3, 4, 5, 6, 7, 8]
        .map((idx) => String(rowCells[idx]?.note || "").trim())
        .filter(Boolean);
      const combinedNameNote = rawNameNote || legacyNotes.join(" | ");

      const notes = {
        name: combinedNameNote,
        role: "",
        fteSalary: "",
        fte: "",
        startDate: "",
        endDate: "",
        deliveryPct: "",
        studentLoan: "",
        pension: "",
      };

      employees.push({
        sheetRow,
        employeeUuid: relEmp?.id || null,
        index: i,
        name,
        role,
        fteSalary,
        fte,
        startDate,
        endDate,
        deliveryPct,
        studentLoan,
        pension,
        notes,
        isPopulated: !!name,
        isSystemCommissionRow: Boolean(relEmp?.raw_scalars?._isSystemCommissionRow),
      });
    }

    const overflowRelEmpByIndex = new Map();
    const overflowRelEmployees = usedRelReads
      ? relBundleEmployees
          .filter((e) => e && (e.sheet_row_num === null || e.sheet_row_num === undefined))
          .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0))
      : [];
    for (const oe of overflowRelEmployees) {
      const name = String(oe.employee_name || "").trim();
      if (!name) continue;
      const pctNum = Number(oe.delivery_pct);
      const delStr = Number.isFinite(pctNum) ? `${Number((pctNum * 100).toFixed(2))}%` : "0%";
      const hasRawPen = oe.pension_pct !== null && oe.pension_pct !== undefined && String(oe.pension_pct).trim() !== "";
      const penPct = hasRawPen ? Number(oe.pension_pct) : NaN;
      const penStr = hasRawPen && Number.isFinite(penPct) && penPct >= 0 ? `${Number((penPct * 100).toFixed(2))}%` : "";
      const empIdx = employees.length;
      overflowRelEmpByIndex.set(empIdx, oe);
      employees.push({
        sheetRow: null,
        employeeUuid: oe.id || null,
        index: empIdx,
        name,
        role: String(oe.role_title || "").trim(),
        fteSalary: String(oe.fte_salary ?? ""),
        fte: String(oe.fte ?? 1),
        startDate: String(oe.start_date || "").trim(),
        endDate: String(oe.end_date || "").trim(),
        deliveryPct: delStr,
        studentLoan: String(oe.student_loan_plan || "").trim(),
        pension: penStr,
        notes: {
          name: String(oe.cell_notes?.["0"] ?? oe.field_notes?.employee_name ?? ""),
          role: String(oe.cell_notes?.["1"] ?? oe.field_notes?.role_title ?? ""),
          fteSalary: String(oe.cell_notes?.["2"] ?? oe.field_notes?.fte_salary ?? ""),
          fte: String(oe.cell_notes?.["3"] ?? oe.field_notes?.fte ?? ""),
          startDate: String(oe.cell_notes?.["4"] ?? oe.field_notes?.start_date ?? ""),
          endDate: String(oe.cell_notes?.["5"] ?? oe.field_notes?.end_date ?? ""),
          deliveryPct: String(oe.cell_notes?.["6"] ?? oe.field_notes?.delivery_pct ?? ""),
          studentLoan: String(oe.cell_notes?.["7"] ?? oe.field_notes?.student_loan_plan ?? ""),
          pension: String(oe.cell_notes?.["8"] ?? oe.field_notes?.pension_pct ?? ""),
        },
        isPopulated: true,
        isSystemCommissionRow: Boolean(oe?.raw_scalars?._isSystemCommissionRow),
      });
    }

    // =========================================================================
    // PARSE CLIENT SHEET: "DIVIDENDS IN LIEU OF SALARY" (Outgoings Rows 118:121)
    // =========================================================================
    const dividendsSection = buildDividendsSectionFromRaw_({
      outgoingsHeaders,
      outgoingsDividendsRaw,
      row118Uuid: relLookup?.outgoingsByRow?.get(118)?.id || null,
      row119Uuid: relLookup?.outgoingsByRow?.get(119)?.id || null,
    });
    const fyByIsoMonth = new Map();
    for (const fy of dividendsSection?.fyConfigs || []) {
      for (const mc of fy.monthCols || []) {
        if (mc?.isoMonth) {
          fyByIsoMonth.set(mc.isoMonth, { fyIndex: fy.fyIndex, fyLabel: fy.label });
        }
      }
    }

    // =========================================================================
    // PARSE MASTER SHEET: MONTHS & AMOUNTS (Column L onwards)
    // =========================================================================
    const row1 = masterHeaders[0] || [];
    const allIsoMonths = [];
    /** @type {Map<string, Map<string, string>>} */
    const untaggedOverrideSigsByEmp = new Map();
    const recordUntaggedSig = (empKey, ym, raw7) => {
      if (!empKey || !ym) return;
      const sig = buildPayrollOverrideSignature(raw7);
      if (!untaggedOverrideSigsByEmp.has(empKey)) untaggedOverrideSigsByEmp.set(empKey, new Map());
      untaggedOverrideSigsByEmp.get(empKey).set(ym, sig);
    };

    for (let c = 11; c < row1.length; c += 7) {
      const rawMonthHeader = String(row1[c] || "").trim();
      if (!rawMonthHeader) continue;
      const parsedM = parseMonthYearHeader(rawMonthHeader);
      const isoMonth = parsedM
        ? `${parsedM.year}-${String(parsedM.monthIdx + 1).padStart(2, "0")}`
        : null;
      if (!isoMonth) continue;
      allIsoMonths.push(isoMonth);
      const colOffset = c - 11;

      for (let i = 0; i < 50; i++) {
        const emp = employees[i];
        const actRow = actualAmountsRaw[i] || [];
        const actVals = [0, 1, 2, 3, 4, 5, 6].map((sub) => actRow[colOffset + sub]);
        const hasAct = actVals.some((v) => v !== undefined && v !== null && String(v).trim() !== "");
        if (!hasAct) continue;
        const relEmp = relLookup?.employeesByRow?.get(emp.sheetRow) || overflowRelEmpByIndex.get(emp.index) || null;
        const rawFcOv = readEntityMetaField(relEmp, "_forecastOverrideMonths");
        const fcOvMap = rawFcOv && typeof rawFcOv === "object" ? rawFcOv : null;
        if (fcOvMap && Object.prototype.hasOwnProperty.call(fcOvMap, isoMonth)) continue;
        const actNumRow = clientActualAmountsNum[i] || [];
        const raw7 = [0, 1, 2, 3, 4, 5, 6].map((sub) =>
          actNumRow[colOffset + sub] !== undefined && actNumRow[colOffset + sub] !== null && actNumRow[colOffset + sub] !== ""
            ? actNumRow[colOffset + sub]
            : actVals[sub]
        );
        recordUntaggedSig(`idx:${i}`, isoMonth, raw7);
      }

      for (let oi = 50; oi < employees.length; oi++) {
        const emp = employees[oi];
        const oe = overflowRelEmpByIndex.get(emp.index) || {};
        const ymOv = oe.monthly_ym_overrides && typeof oe.monthly_ym_overrides === "object" ? oe.monthly_ym_overrides : {};
        const subKeys = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
        const hasAct = subKeys.some((sk) => ymOv[`${isoMonth}:${sk}`] !== undefined && ymOv[`${isoMonth}:${sk}`] !== "");
        if (!hasAct) continue;
        const rawFcOvOe = readEntityMetaField(oe, "_forecastOverrideMonths");
        const fcOvMap = rawFcOvOe && typeof rawFcOvOe === "object" ? rawFcOvOe : null;
        if (fcOvMap && Object.prototype.hasOwnProperty.call(fcOvMap, isoMonth)) continue;
        recordUntaggedSig(
          `idx:${oi}`,
          isoMonth,
          subKeys.map((sk) => ymOv[`${isoMonth}:${sk}`])
        );
      }
    }

    const inferredStandingFutureOverrides = computeStandingFutureSheetOverrideMap({
      employeeOverrideSigsByYm: untaggedOverrideSigsByEmp,
      allIsoMonths,
    });

    const months = [];
    const prevMonthTarget = getPreviousCalendarMonthLabel().toLowerCase();
    let defaultMonthIndex = 0;

    for (let c = 11; c < row1.length; c += 7) {
      const rawMonthHeader = String(row1[c] || "").trim();
      if (!rawMonthHeader) continue;

      const startColLetter = colIdxToLetter(c);
      const endColLetter = colIdxToLetter(c + 6);
      const parsedM = parseMonthYearHeader(rawMonthHeader);
      const monthLabel = parsedM ? parsedM.label : rawMonthHeader;

      // Check if this month matches the previous calendar month
      if (parsedM && monthLabel.toLowerCase() === prevMonthTarget) {
        defaultMonthIndex = months.length;
      }

      // Offset in effectiveAmountsRaw / forecastAmountsRaw / actualAmountsRaw is (c - 11)
      const colOffset = c - 11;

      // Totals from row 55, 57, 58:
      // totalsRaw index 0 = row 54, 1 = row 55, 2 = row 56, 3 = row 57, 4 = row 58
      const row55 = totalsRaw[1] || [];
      const row57 = totalsRaw[3] || [];
      const row58 = totalsRaw[4] || [];

      const colTotals = {
        all: [
          row55[colOffset + 0] || "£0.00",
          row55[colOffset + 1] || "£0.00",
          row55[colOffset + 2] || "£0.00",
          row55[colOffset + 3] || "£0.00",
          row55[colOffset + 4] || "£0.00",
          row55[colOffset + 5] || "£0.00",
          row55[colOffset + 6] || "£0.00",
        ],
        delivery: [
          row57[colOffset + 0] || "£0.00",
          row57[colOffset + 1] || "£0.00",
          row57[colOffset + 2] || "£0.00",
          row57[colOffset + 3] || "£0.00",
          row57[colOffset + 4] || "£0.00",
          row57[colOffset + 5] || "£0.00",
          row57[colOffset + 6] || "£0.00",
        ],
        nonDelivery: [
          row58[colOffset + 0] || "£0.00",
          row58[colOffset + 1] || "£0.00",
          row58[colOffset + 2] || "£0.00",
          row58[colOffset + 3] || "£0.00",
          row58[colOffset + 4] || "£0.00",
          row58[colOffset + 5] || "£0.00",
          row58[colOffset + 6] || "£0.00",
        ],
      };

      // Summary calculations (rows 60 to 77)
      // summaryRaw index = (sheetRowNum - 60)
      // Row 60: Total cost for the month (before employment allowance) -> idx 0
      // Row 62: Total delivery staff cost for month (post-EA) -> idx 2
      // Row 63: Total non-delivery staff cost for month (post-EA) -> idx 3
      // Row 66: Employment allowance b/f -> idx 6
      // Row 67: Employment allowance usage this month -> idx 7
      // Row 68: Adjusted Er NICs for this month -> idx 8
      // Row 71: Total due to HMRC related to this month -> idx 11
      // Row 73: Total leaving bank account for payroll -> idx 13
      // Row 74: Total leaving bank account to HMRC (prev month/quarter) -> idx 14
      // Row 75: Total leaving bank account for pension -> idx 15
      // Row 77: Total leaving bank account in this month -> idx 17
      const getSummVal = (rowNum) => {
        const r = summaryRaw[rowNum - 60];
        return r ? (r[colOffset] || "£0.00") : "£0.00";
      };

      const summary = {
        totalCostBeforeEA: getSummVal(60),
        employmentAllowanceBf: getSummVal(66),
        employmentAllowanceUsage: getSummVal(67),
        adjustedErNic: getSummVal(68),
        totalDeliveryStaffCostPostEA: getSummVal(62),
        totalNonDeliveryStaffCostPostEA: getSummVal(63),
        totalDueHmrc: getSummVal(71),
        totalLeavingBankPayroll: getSummVal(73),
        totalLeavingBankHmrc: getSummVal(74),
        totalLeavingBankPension: getSummVal(75),
        totalLeavingBankMonth: getSummVal(77),
      };

      const monthCurrencySym = detectSalaryCurrencySymbol_([summary.totalLeavingBankPayroll, ...colTotals.all]);
      const toRawNum = (rawNum, fmtFallback) =>
        rawNum !== undefined && rawNum !== null && rawNum !== ""
          ? parseSalaryCellNum_(rawNum)
          : parseSalaryCellNum_(fmtFallback);
      const row55Num = clientEffectiveTotalsNum[1] || [];
      const row57Num = clientEffectiveTotalsNum[3] || [];
      const row58Num = clientEffectiveTotalsNum[4] || [];
      const colTotalsNum = {
        all: Array.from({ length: 7 }, (_, subIdx) => toRawNum(row55Num[colOffset + subIdx], colTotals.all[subIdx])),
        delivery: Array.from({ length: 7 }, (_, subIdx) => toRawNum(row57Num[colOffset + subIdx], colTotals.delivery[subIdx])),
        nonDelivery: Array.from({ length: 7 }, (_, subIdx) => toRawNum(row58Num[colOffset + subIdx], colTotals.nonDelivery[subIdx])),
      };
      const computeTierNetPaymentNum = (numArr) =>
        computeSalaryNetPaymentNumeric_(numArr[0], numArr[1], numArr[3], numArr[4], numArr[6]);
      const netPaymentTotalsNum = {
        all: computeTierNetPaymentNum(colTotalsNum.all),
        delivery: computeTierNetPaymentNum(colTotalsNum.delivery),
        nonDelivery: computeTierNetPaymentNum(colTotalsNum.nonDelivery),
      };
      const netPaymentTotals = {
        all: formatSalaryTwoDecCurrency_(netPaymentTotalsNum.all, monthCurrencySym),
        delivery: formatSalaryTwoDecCurrency_(netPaymentTotalsNum.delivery, monthCurrencySym),
        nonDelivery: formatSalaryTwoDecCurrency_(netPaymentTotalsNum.nonDelivery, monthCurrencySym),
      };
      const getSummNumVal = (rowNum, fmtFallback) => {
        const r = clientSummaryNum[rowNum - 60];
        return toRawNum(r ? r[colOffset] : undefined, fmtFallback);
      };
      const summaryNum = {
        totalCostBeforeEA: getSummNumVal(60, summary.totalCostBeforeEA),
        employmentAllowanceBf: getSummNumVal(66, summary.employmentAllowanceBf),
        employmentAllowanceUsage: getSummNumVal(67, summary.employmentAllowanceUsage),
        adjustedErNic: getSummNumVal(68, summary.adjustedErNic),
        totalDeliveryStaffCostPostEA: getSummNumVal(62, summary.totalDeliveryStaffCostPostEA),
        totalNonDeliveryStaffCostPostEA: getSummNumVal(63, summary.totalNonDeliveryStaffCostPostEA),
        totalDueHmrc: getSummNumVal(71, summary.totalDueHmrc),
        totalLeavingBankPayroll: getSummNumVal(73, summary.totalLeavingBankPayroll),
        totalLeavingBankHmrc: getSummNumVal(74, summary.totalLeavingBankHmrc),
        totalLeavingBankPension: getSummNumVal(75, summary.totalLeavingBankPension),
        totalLeavingBankMonth: getSummNumVal(77, summary.totalLeavingBankMonth),
      };

      const isoMonth = parsedM
        ? `${parsedM.year}-${String(parsedM.monthIdx + 1).padStart(2, "0")}`
        : null;

      // Employee amounts for this month
      let monthHasActuals = false;
      let monthHasForecastOverrides = false;
      let monthBonusTotal = 0;
      let monthBonusEmployees = 0;
      let monthBonusItems = 0;
      const employeeAmounts = [];

      for (let i = 0; i < 50; i++) {
        const emp = employees[i];
        const effRow = effectiveAmountsRaw[i] || [];
        const actRow = actualAmountsRaw[i] || [];
        const fcRow = forecastAmountsRaw[i] || [];
        const effNumRow = clientEffectiveAmountsNum[i] || [];
        const actNumRow = clientActualAmountsNum[i] || [];
        const fcNumRow = clientForecastAmountsNum[i] || [];

        // Check whether this employee row has overrides/actuals in rows 4..53 (relocated to 304..353 in effective)
        const actSalary = actRow[colOffset + 0];
        const actEeNic = actRow[colOffset + 1];
        const actErNic = actRow[colOffset + 2];
        const actStudLoan = actRow[colOffset + 3];
        const actEePen = actRow[colOffset + 4];
        const actErPen = actRow[colOffset + 5];
        const actPaye = actRow[colOffset + 6];

        const hasAct = [actSalary, actEeNic, actErNic, actStudLoan, actEePen, actErPen, actPaye].some(
          (v) => v !== undefined && v !== null && String(v).trim() !== ""
        );

        const relEmp = relLookup?.employeesByRow?.get(emp.sheetRow) || overflowRelEmpByIndex.get(emp.index) || null;
        const rawFcOv = readEntityMetaField(relEmp, "_forecastOverrideMonths");
        const fcOvMap = rawFcOv && typeof rawFcOv === "object" ? rawFcOv : null;
        const hasExplicitFcOv = Boolean(
          hasAct && isoMonth && fcOvMap && Object.prototype.hasOwnProperty.call(fcOvMap, isoMonth)
        );
        const isStandingFutureOverride = Boolean(
          hasAct && !hasExplicitFcOv && isoMonth && inferredStandingFutureOverrides.has(`idx:${i}::${isoMonth}`)
        );
        const isForecastOverride = Boolean(hasExplicitFcOv || isStandingFutureOverride);
        const isActual = Boolean(hasAct && !isForecastOverride);

        if (isActual) monthHasActuals = true;
        if (isForecastOverride) monthHasForecastOverrides = true;

        const salary = effRow[colOffset + 0] ?? (hasAct ? actSalary : fcRow[colOffset + 0]) ?? "";
        const eeNic = effRow[colOffset + 1] ?? (hasAct ? actEeNic : fcRow[colOffset + 1]) ?? "";
        const erNic = effRow[colOffset + 2] ?? (hasAct ? actErNic : fcRow[colOffset + 2]) ?? "";
        const studentLoan = effRow[colOffset + 3] ?? (hasAct ? actStudLoan : fcRow[colOffset + 3]) ?? "";
        const eePension = effRow[colOffset + 4] ?? (hasAct ? actEePen : fcRow[colOffset + 4]) ?? "";
        const erPension = effRow[colOffset + 5] ?? (hasAct ? actErPen : fcRow[colOffset + 5]) ?? "";
        const paye = effRow[colOffset + 6] ?? (hasAct ? actPaye : fcRow[colOffset + 6]) ?? "";

        const pickEmpNum = (subIdx, fmtFallback) => {
          const effN = effNumRow[colOffset + subIdx];
          if (effN !== undefined && effN !== null && effN !== "") return effN;
          const srcN = hasAct ? actNumRow[colOffset + subIdx] : fcNumRow[colOffset + subIdx];
          if (srcN !== undefined && srcN !== null && srcN !== "") return srcN;
          return fmtFallback;
        };

        const hasAnyNetVal = [salary, eeNic, studentLoan, eePension, paye].some(
          (v) => v !== undefined && v !== null && String(v).trim() !== ""
        );
        const empSalaryNum = toRawNum(pickEmpNum(0, salary), salary);
        const empEeNicNum = toRawNum(pickEmpNum(1, eeNic), eeNic);
        const empErNicNum = toRawNum(pickEmpNum(2, erNic), erNic);
        const empStudLoanNum = toRawNum(pickEmpNum(3, studentLoan), studentLoan);
        const empEePenNum = toRawNum(pickEmpNum(4, eePension), eePension);
        const empErPenNum = toRawNum(pickEmpNum(5, erPension), erPension);
        const empPayeNum = toRawNum(pickEmpNum(6, paye), paye);
        const hasAnyEmpVal =
          emp.isPopulated ||
          hasAct ||
          hasAnyNetVal ||
          Math.abs(empErNicNum) >= 0.0001 ||
          Math.abs(empErPenNum) >= 0.0001;
        if (!hasAnyEmpVal) continue;
        const empNetNum = hasAnyNetVal
          ? computeSalaryNetPaymentNumeric_(empSalaryNum, empEeNicNum, empStudLoanNum, empEePenNum, empPayeNum)
          : 0;
        const netPayment = hasAnyNetVal
          ? formatSalaryTwoDecCurrency_(empNetNum, monthCurrencySym)
          : "";

        const rawCommMap = readEntityMetaField(relEmp, "_commissionForecastByYm");
        const commMap = rawCommMap && typeof rawCommMap === "object" ? rawCommMap : null;
        const commEntry =
          !isActual && isoMonth && commMap && Object.prototype.hasOwnProperty.call(commMap, isoMonth)
            ? commMap[isoMonth]
            : null;
        const commAmt = commEntry ? Math.round((Number(commEntry.commissionAmount ?? commEntry.totalCommission) || 0) * 100) / 100 : 0;
        const commBase = commAmt > 0 ? Math.round((Number(commEntry.baseSalary) || 0) * 100) / 100 : 0;
        const hasCommissionForecast = commAmt > 0;
        const fcOvEntry = !isActual && isoMonth && fcOvMap ? fcOvMap[isoMonth] : null;
        const isPlannedIncrease = Boolean(isForecastOverride && fcOvEntry?.managedBySalaryRules);
        const plannedIncreaseFteSalary = isPlannedIncrease && fcOvEntry?.effectiveFteSalary != null
          ? Number(fcOvEntry.effectiveFteSalary)
          : null;
        const hasOneOffBonus = Boolean(
          isForecastOverride && fcOvEntry?.hasOneOffBonus && Number(fcOvEntry?.bonusAmount) > 0
        );
        const bonusAmt = hasOneOffBonus ? Math.round((Number(fcOvEntry.bonusAmount) || 0) * 100) / 100 : 0;
        const bonusBaseSal = hasOneOffBonus
          ? Math.round((Number(fcOvEntry.baseSalary ?? Math.max(0, empSalaryNum - bonusAmt)) || 0) * 100) / 100
          : 0;
        const bonusItemsList = hasOneOffBonus && Array.isArray(fcOvEntry?.bonusItems) ? fcOvEntry.bonusItems : [];
        const manualBaseSal =
          isForecastOverride && fcOvEntry?.manualBaseSalary != null ? Number(fcOvEntry.manualBaseSalary) : null;
        const hasTemporaryAdjustment = Boolean(isForecastOverride && fcOvEntry?.managedByTemporaryAdjustment);
        const temporaryAdjustmentSummary = hasTemporaryAdjustment ? String(fcOvEntry?.phaseSummary || "") : "";
        const temporaryAdjustmentTypes =
          hasTemporaryAdjustment && Array.isArray(fcOvEntry?.adjustmentTypes) ? fcOvEntry.adjustmentTypes : [];
        const temporaryAdjustmentIds =
          hasTemporaryAdjustment && Array.isArray(fcOvEntry?.adjustmentIds) ? fcOvEntry.adjustmentIds : [];
        const empStatRecovAmt = hasTemporaryAdjustment
          ? Math.round((Number(fcOvEntry?.statutoryRecoveryAmount) || 0) * 100) / 100
          : 0;
        const isManualForecastOverride = Boolean(
          isForecastOverride &&
            !isPlannedIncrease &&
            !hasTemporaryAdjustment &&
            !fcOvEntry?.managedByBonusOnly &&
            (!hasCommissionForecast || Math.abs(empSalaryNum - (commBase + commAmt)) >= 0.02)
        );
        if (hasOneOffBonus) {
          monthBonusTotal = Math.round((monthBonusTotal + bonusAmt) * 100) / 100;
          monthBonusEmployees += 1;
          monthBonusItems += bonusItemsList.length || Number(fcOvEntry?.bonusCount) || 1;
        }

        employeeAmounts.push({
          employeeIndex: i,
          sheetRow: emp.sheetRow,
          employeeUuid: emp.employeeUuid || null,
          name: emp.name,
          isSystemCommissionRow: Boolean(emp.isSystemCommissionRow),
          isActual,
          isForecastOverride,
          isManualForecastOverride,
          isPlannedIncrease,
          plannedIncreaseFteSalary,
          hasTemporaryAdjustment,
          temporaryAdjustmentSummary,
          temporaryAdjustmentTypes,
          temporaryAdjustmentIds,
          statutoryRecoveryAmount: empStatRecovAmt,
          hasOneOffBonus,
          bonusAmount: bonusAmt,
          bonusFormatted: hasOneOffBonus ? formatSalaryTwoDecCurrency_(bonusAmt, monthCurrencySym) : "",
          bonusBaseSalary: bonusBaseSal,
          bonusBaseSalaryFormatted: hasOneOffBonus ? formatSalaryTwoDecCurrency_(bonusBaseSal, monthCurrencySym) : "",
          bonusItems: bonusItemsList,
          manualBaseSalary: manualBaseSal,
          hasCommissionForecast,
          commissionAmount: commAmt,
          commissionFormatted: hasCommissionForecast ? formatSalaryTwoDecCurrency_(commAmt, monthCurrencySym) : "",
          commissionBaseSalary: commBase,
          commissionItems: hasCommissionForecast && Array.isArray(commEntry?.items) ? commEntry.items : [],
          type: isActual ? "actual" : isForecastOverride ? "forecast_override" : "forecast",
          defaultForecastSalary: fcRow[colOffset + 0] ?? "",
          salary,
          eeNic,
          erNic,
          studentLoan,
          eePension,
          erPension,
          paye,
          netPayment,
          numeric: {
            salary: empSalaryNum,
            eeNic: empEeNicNum,
            erNic: empErNicNum,
            studentLoan: empStudLoanNum,
            eePension: empEePenNum,
            erPension: empErPenNum,
            paye: empPayeNum,
            netPayment: empNetNum,
          },
        });
      }

      for (let oi = 50; oi < employees.length; oi++) {
        const emp = employees[oi];
        const oe = overflowRelEmpByIndex.get(emp.index) || {};
        const ymOv = oe.monthly_ym_overrides && typeof oe.monthly_ym_overrides === "object" ? oe.monthly_ym_overrides : {};
        const ymFc = oe.monthly_ym_forecasts && typeof oe.monthly_ym_forecasts === "object" ? oe.monthly_ym_forecasts : {};
        const ymEff = oe.monthly_ym_effective && typeof oe.monthly_ym_effective === "object" ? oe.monthly_ym_effective : {};
        const pickSub = (subKey) => {
          if (!isoMonth) return 0;
          const k = `${isoMonth}:${subKey}`;
          if (ymEff[k] !== undefined && ymEff[k] !== null && ymEff[k] !== "") return Number(ymEff[k]) || 0;
          if (ymOv[k] !== undefined && ymOv[k] !== null && ymOv[k] !== "") return Number(ymOv[k]) || 0;
          if (ymFc[k] !== undefined && ymFc[k] !== null && ymFc[k] !== "") return Number(ymFc[k]) || 0;
          return 0;
        };
        const hasAct = isoMonth ? ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"].some((sk) => ymOv[`${isoMonth}:${sk}`] !== undefined && ymOv[`${isoMonth}:${sk}`] !== "") : false;
        const rawFcOvOe = readEntityMetaField(oe, "_forecastOverrideMonths");
        const fcOvMap = rawFcOvOe && typeof rawFcOvOe === "object" ? rawFcOvOe : null;
        const hasExplicitFcOvOe = Boolean(
          hasAct && isoMonth && fcOvMap && Object.prototype.hasOwnProperty.call(fcOvMap, isoMonth)
        );
        const isStandingFutureOverrideOe = Boolean(
          hasAct && !hasExplicitFcOvOe && isoMonth && inferredStandingFutureOverrides.has(`idx:${oi}::${isoMonth}`)
        );
        const isForecastOverride = Boolean(hasExplicitFcOvOe || isStandingFutureOverrideOe);
        const isActual = Boolean(hasAct && !isForecastOverride);
        if (isActual) monthHasActuals = true;
        if (isForecastOverride) monthHasForecastOverrides = true;
        const empSalaryNum = pickSub("salary");
        const empEeNicNum = pickSub("ee_nic");
        const empErNicNum = pickSub("er_nic");
        const empStudLoanNum = pickSub("student_loan");
        const empEePenNum = pickSub("ee_pension");
        const empErPenNum = pickSub("er_pension");
        const empPayeNum = pickSub("paye");
        const hasAny =
          hasAct ||
          Math.abs(empSalaryNum) +
            Math.abs(empEeNicNum) +
            Math.abs(empErNicNum) +
            Math.abs(empStudLoanNum) +
            Math.abs(empEePenNum) +
            Math.abs(empErPenNum) +
            Math.abs(empPayeNum) > 0;
        const empNetNum = hasAny ? computeSalaryNetPaymentNumeric_(empSalaryNum, empEeNicNum, empStudLoanNum, empEePenNum, empPayeNum) : 0;
        const fmtVal = (v) => (hasAny ? formatSalaryTwoDecCurrency_(v, monthCurrencySym) : "");
        const rawCommMapOv = readEntityMetaField(oe, "_commissionForecastByYm");
        const commMapOv = rawCommMapOv && typeof rawCommMapOv === "object" ? rawCommMapOv : null;
        const commEntryOv =
          !isActual && isoMonth && commMapOv && Object.prototype.hasOwnProperty.call(commMapOv, isoMonth)
            ? commMapOv[isoMonth]
            : null;
        const commAmtOv = commEntryOv
          ? Math.round((Number(commEntryOv.totalCommission ?? commEntryOv.commissionAmount) || 0) * 100) / 100
          : 0;
        const commBaseOv = commAmtOv > 0 ? Math.round((Number(commEntryOv.baseSalary) || 0) * 100) / 100 : 0;
        const hasCommOv = commAmtOv > 0;
        const fcOvEntryOv = !isActual && isoMonth && fcOvMap ? fcOvMap[isoMonth] : null;
        const isPlannedIncreaseOv = Boolean(isForecastOverride && fcOvEntryOv?.managedBySalaryRules);
        const plannedIncreaseFteSalaryOv = isPlannedIncreaseOv && fcOvEntryOv?.effectiveFteSalary != null
          ? Number(fcOvEntryOv.effectiveFteSalary)
          : null;
        const hasOneOffBonusOv = Boolean(
          isForecastOverride && fcOvEntryOv?.hasOneOffBonus && Number(fcOvEntryOv?.bonusAmount) > 0
        );
        const bonusAmtOv = hasOneOffBonusOv ? Math.round((Number(fcOvEntryOv.bonusAmount) || 0) * 100) / 100 : 0;
        const bonusBaseSalOv = hasOneOffBonusOv
          ? Math.round((Number(fcOvEntryOv.baseSalary ?? Math.max(0, empSalaryNum - bonusAmtOv)) || 0) * 100) / 100
          : 0;
        const bonusItemsListOv = hasOneOffBonusOv && Array.isArray(fcOvEntryOv?.bonusItems) ? fcOvEntryOv.bonusItems : [];
        const manualBaseSalOv =
          isForecastOverride && fcOvEntryOv?.manualBaseSalary != null ? Number(fcOvEntryOv.manualBaseSalary) : null;
        const hasTempAdjOv = Boolean(isForecastOverride && fcOvEntryOv?.managedByTemporaryAdjustment);
        const tempAdjSummaryOv = hasTempAdjOv ? String(fcOvEntryOv?.phaseSummary || "") : "";
        const tempAdjTypesOv =
          hasTempAdjOv && Array.isArray(fcOvEntryOv?.adjustmentTypes) ? fcOvEntryOv.adjustmentTypes : [];
        const tempAdjIdsOv =
          hasTempAdjOv && Array.isArray(fcOvEntryOv?.adjustmentIds) ? fcOvEntryOv.adjustmentIds : [];
        const empStatRecovOv = hasTempAdjOv
          ? Math.round((Number(fcOvEntryOv?.statutoryRecoveryAmount) || 0) * 100) / 100
          : 0;
        const isManualOvOv = Boolean(
          isForecastOverride &&
            !isPlannedIncreaseOv &&
            !hasTempAdjOv &&
            !fcOvEntryOv?.managedByBonusOnly &&
            (!hasCommOv || Math.abs(empSalaryNum - (commBaseOv + commAmtOv)) >= 0.02)
        );
        if (hasOneOffBonusOv) {
          monthBonusTotal = Math.round((monthBonusTotal + bonusAmtOv) * 100) / 100;
          monthBonusEmployees += 1;
          monthBonusItems += bonusItemsListOv.length || Number(fcOvEntryOv?.bonusCount) || 1;
        }
        employeeAmounts.push({
          employeeIndex: oi,
          sheetRow: null,
          employeeUuid: emp.employeeUuid || null,
          isSystemCommissionRow: Boolean(emp.isSystemCommissionRow),
          name: emp.name,
          isActual,
          isForecastOverride,
          isManualForecastOverride: isManualOvOv,
          isPlannedIncrease: isPlannedIncreaseOv,
          plannedIncreaseFteSalary: plannedIncreaseFteSalaryOv,
          hasTemporaryAdjustment: hasTempAdjOv,
          temporaryAdjustmentSummary: tempAdjSummaryOv,
          temporaryAdjustmentTypes: tempAdjTypesOv,
          temporaryAdjustmentIds: tempAdjIdsOv,
          statutoryRecoveryAmount: empStatRecovOv,
          hasOneOffBonus: hasOneOffBonusOv,
          bonusAmount: bonusAmtOv,
          bonusFormatted: hasOneOffBonusOv ? formatSalaryTwoDecCurrency_(bonusAmtOv, monthCurrencySym) : "",
          bonusBaseSalary: bonusBaseSalOv,
          bonusBaseSalaryFormatted: hasOneOffBonusOv ? formatSalaryTwoDecCurrency_(bonusBaseSalOv, monthCurrencySym) : "",
          bonusItems: bonusItemsListOv,
          manualBaseSalary: manualBaseSalOv,
          hasCommissionForecast: hasCommOv,
          commissionAmount: commAmtOv,
          commissionFormatted: hasCommOv ? formatSalaryTwoDecCurrency_(commAmtOv, monthCurrencySym) : "",
          commissionBaseSalary: commBaseOv,
          commissionItems: hasCommOv && Array.isArray(commEntryOv?.items) ? commEntryOv.items : [],
          type: isActual ? "actual" : isForecastOverride ? "forecast_override" : "forecast",
          defaultForecastSalary: isoMonth && ymFc[`${isoMonth}:salary`] != null ? formatSalaryTwoDecCurrency_(Number(ymFc[`${isoMonth}:salary`]) || 0, monthCurrencySym) : "",
          salary: fmtVal(empSalaryNum),
          eeNic: fmtVal(empEeNicNum),
          erNic: fmtVal(empErNicNum),
          studentLoan: fmtVal(empStudLoanNum),
          eePension: fmtVal(empEePenNum),
          erPension: fmtVal(empErPenNum),
          paye: fmtVal(empPayeNum),
          netPayment: hasAny ? formatSalaryTwoDecCurrency_(empNetNum, monthCurrencySym) : "",
          numeric: {
            salary: empSalaryNum,
            eeNic: empEeNicNum,
            erNic: empErNicNum,
            studentLoan: empStudLoanNum,
            eePension: empEePenNum,
            erPension: empErPenNum,
            paye: empPayeNum,
            netPayment: empNetNum,
          },
        });
      }

      const fyMeta = (isoMonth && fyByIsoMonth.get(isoMonth)) || null;
      const fallbackFyIdx = Math.floor(months.length / 12);
      const fyIndex = fyMeta ? fyMeta.fyIndex : fallbackFyIdx;
      const fyLabel =
        fyMeta?.fyLabel || dividendsSection?.fyConfigs?.[fallbackFyIdx]?.label || `FY${fallbackFyIdx + 1}`;

      months.push({
        monthIndex: months.length,
        fyIndex,
        fyLabel,
        label: monthLabel,
        isoMonth,
        rawHeader: rawMonthHeader,
        colStartIdx: c,
        colStartLetter: startColLetter,
        colEndLetter: endColLetter,
        isActualMonth: monthHasActuals,
        hasForecastOverrides: monthHasForecastOverrides,
        colTotals,
        colTotalsNum,
        netPaymentTotals,
        netPaymentTotalsNum,
        summary,
        summaryNum,
        oneOffBonusSummary: {
          totalAmount: monthBonusTotal,
          formattedTotal: formatSalaryTwoDecCurrency_(monthBonusTotal, monthCurrencySym),
          employeeCount: monthBonusEmployees,
          itemCount: monthBonusItems,
        },
        employeeAmounts,
      });
    }

    const [psContext, salMetaRes, salTki, adjCheck] = await Promise.all([
      sbCtx?.clientId ? loadClientProfitShareContextForMonth(sbCtx).catch(() => null) : Promise.resolve(null),
      sbCtx?.clientId
        ? getSupabaseAdmin()
            .from("pulse_nb_to_find")
            .select("salaries_rollups, budget_rollups")
            .eq("client_id", sbCtx.clientId)
            .maybeSingle()
            .then((r) => r, () => ({ data: null }))
        : Promise.resolve({ data: null }),
      sbCtx?.clientId ? loadTenantKeyInfo(sbCtx.clientId, { includeConnectorState: false }).catch(() => null) : Promise.resolve(null),
      !usedRelReads && sbCtx?.clientId
        ? checkEmployeeAdjustmentsSchemaStatus(getSupabaseAdmin()).catch(() => ({ schemaReady: false }))
        : Promise.resolve({ schemaReady: true }),
    ]);
    let liveTemporaryAdjustments = [];
    let temporaryAdjustmentsSchemaReady = Boolean(adjCheck?.schemaReady);
    if (usedRelReads) {
      liveTemporaryAdjustments = (relBundleAdjustments || []).filter(
        (a) => String(a?.scope || "live").toLowerCase() === "live"
      );
      if (liveTemporaryAdjustments.length === 0 && sbCtx?.clientId) {
        const st = await checkEmployeeAdjustmentsSchemaStatus(getSupabaseAdmin()).catch(() => ({ schemaReady: false }));
        temporaryAdjustmentsSchemaReady = Boolean(st?.schemaReady);
      } else {
        temporaryAdjustmentsSchemaReady = true;
      }
    } else if (temporaryAdjustmentsSchemaReady && sbCtx?.clientId) {
      const { data: adjRows } = await Promise.resolve(
        getSupabaseAdmin()
          .from("pulse_employee_adjustments")
          .select("id, client_id, client_name, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note, created_by, created_at, updated_at")
          .eq("client_id", sbCtx.clientId)
          .eq("scope", "live")
          .order("start_date", { ascending: true })
          .range(0, 999)
      ).catch(() => ({ data: [] }));
      liveTemporaryAdjustments = Array.isArray(adjRows) ? adjRows : [];
    }

    const eaActualsByYm =
      salMetaRes?.data?.salaries_rollups?.eaActualsByYm &&
      typeof salMetaRes.data.salaries_rollups.eaActualsByYm === "object"
        ? salMetaRes.data.salaries_rollups.eaActualsByYm
        : {};
    const statutoryRecoveryActualsByYm =
      salMetaRes?.data?.salaries_rollups?.statutoryRecoveryActualsByYm &&
      typeof salMetaRes.data.salaries_rollups.statutoryRecoveryActualsByYm === "object"
        ? salMetaRes.data.salaries_rollups.statutoryRecoveryActualsByYm
        : {};
    const statutoryRecoveryByYm =
      salMetaRes?.data?.salaries_rollups?.statutoryRecoveryByYm &&
      typeof salMetaRes.data.salaries_rollups.statutoryRecoveryByYm === "object"
        ? salMetaRes.data.salaries_rollups.statutoryRecoveryByYm
        : {};
    const eaOpeningVal =
      salTki?.key_info_extra?.employmentAllowanceOpeningBalance ??
      salMetaRes?.data?.salaries_rollups?.eaOpeningBalance ??
      null;

    for (const mEntryRaw of months) {
      /** @type {Record<string, any>} */
      const mEntry = mEntryRaw;
      if (mEntry?.isoMonth && psContext?.byMonth?.[mEntry.isoMonth]) {
        mEntry.profitShare = psContext.byMonth[mEntry.isoMonth];
      }
      const eaEntry =
        mEntry?.isoMonth && Object.prototype.hasOwnProperty.call(eaActualsByYm, mEntry.isoMonth)
          ? eaActualsByYm[mEntry.isoMonth]
          : null;
      const eaAmt =
        eaEntry !== null && eaEntry !== undefined
          ? Number(typeof eaEntry === "object" ? eaEntry.amount : eaEntry)
          : null;
      mEntry.eaActualMeta = {
        isActual: eaAmt !== null && Number.isFinite(eaAmt),
        amount: eaAmt !== null && Number.isFinite(eaAmt) ? eaAmt : null,
        source: eaEntry && typeof eaEntry === "object" && eaEntry.source ? String(eaEntry.source) : "",
        updatedAt: eaEntry && typeof eaEntry === "object" && eaEntry.updatedAt ? String(eaEntry.updatedAt) : "",
      };

      const mCurrencySym = detectSalaryCurrencySymbol_([mEntry.summary?.totalLeavingBankPayroll, ...(mEntry.colTotals?.all || [])]);
      const statActEntry =
        mEntry?.isoMonth && Object.prototype.hasOwnProperty.call(statutoryRecoveryActualsByYm, mEntry.isoMonth)
          ? statutoryRecoveryActualsByYm[mEntry.isoMonth]
          : null;
      const statActAmt =
        statActEntry !== null && statActEntry !== undefined
          ? Number(typeof statActEntry === "object" ? statActEntry.amount : statActEntry)
          : null;
      const statRollEntry =
        mEntry?.isoMonth && Object.prototype.hasOwnProperty.call(statutoryRecoveryByYm, mEntry.isoMonth)
          ? statutoryRecoveryByYm[mEntry.isoMonth]
          : null;
      const empRecovSum = (mEntry.employeeAmounts || []).reduce(
        (acc, ea) => acc + (Number(ea?.statutoryRecoveryAmount) || 0),
        0
      );
      const modelledRecov = statRollEntry ? Number(statRollEntry.modelled) || 0 : Math.round(empRecovSum * 100) / 100;
      const isActualStatRecov = statActAmt !== null && Number.isFinite(statActAmt);
      const claimedRecov = isActualStatRecov
        ? statActAmt
        : statRollEntry
          ? Number(statRollEntry.claimed) || 0
          : modelledRecov;
      mEntry.summaryNum.statutoryRecovery = Math.round(claimedRecov * 100) / 100;
      mEntry.summary.statutoryRecovery = formatSalaryTwoDecCurrency_(mEntry.summaryNum.statutoryRecovery, mCurrencySym);
      mEntry.statutoryRecoveryMeta = {
        isActual: isActualStatRecov,
        amount: isActualStatRecov ? statActAmt : null,
        claimedAmount: mEntry.summaryNum.statutoryRecovery,
        modelledAmount: Math.round(modelledRecov * 100) / 100,
        deliveryAmount: statRollEntry ? Number(statRollEntry.delivery) || 0 : 0,
        nonDeliveryAmount: statRollEntry ? Number(statRollEntry.nonDelivery) || 0 : 0,
        source: statActEntry && typeof statActEntry === "object" && statActEntry.source ? String(statActEntry.source) : "",
        updatedAt: statActEntry && typeof statActEntry === "object" && statActEntry.updatedAt ? String(statActEntry.updatedAt) : "",
      };
    }

    const liveSalaryIncreaseRules = Array.isArray(salMetaRes?.data?.salaries_rollups?.salaryIncreaseRules)
      ? salMetaRes.data.salaries_rollups.salaryIncreaseRules
      : [];
    const payrollTaxTable = extractPayrollTaxTable(salTki?.payroll_tax_tables);
    const tkiExtra = salTki?.key_info_extra && typeof salTki.key_info_extra === "object" ? salTki.key_info_extra : {};
    const serRaw = String(tkiExtra.smallEmployersReliefEligible ?? salTki?.small_employers_relief_eligible ?? "No")
      .trim()
      .toLowerCase();

    const salBudRollups =
      salMetaRes?.data?.budget_rollups && typeof salMetaRes.data.budget_rollups === "object"
        ? salMetaRes.data.budget_rollups
        : {};
    const budLocksByFy = normalizeBudgetLocksByFy(salBudRollups.budgetLocksByFy);
    const budSyncByFy = normalizeBudgetSalarySyncByFy(salBudRollups.salarySyncByFy);
    const salBudHdrRow = salBudRollups?.rows?.["0"] || {};
    const salBudCal =
      salTki?.bridgeFyCalendar ||
      salTki?.fyCalendar ||
      (salTki?.sheet_fy_start_date || salTki?.fy_start_date
        ? computeFyCalendar(salTki.sheet_fy_start_date || salTki.fy_start_date, { fyCount: 3 })
        : null);
    const budgetSyncMeta = {
      availableFys: [0, 1, 2]
        .map((idx) => {
          const totalCol = idx === 0 ? 19 : idx === 1 ? 34 : 49;
          const m0 = salBudCal?.months?.[idx * 12];
          const endYr = salBudCal?.months?.[idx * 12 + 11]?.year ?? null;
          const ym = String(m0?.ym || "").trim();
          if (!/^\d{4}-\d{2}$/.test(ym)) return null;
          const hdrLabel = formatCleanFyLabel(salBudHdrRow[String(totalCol)] || "", "");
          const label = hdrLabel || (endYr ? `FY${String(endYr).slice(-2)}` : `FY${idx + 1}`);
          return {
            fyIdx: idx,
            fyStartYm: ym,
            label,
            locked: Boolean(budLocksByFy[ym]?.locked),
            liveSyncEnabled: Boolean(budSyncByFy[ym]?.enabled),
          };
        })
        .filter(Boolean),
    };

    let employeeTermsByEmployeeId = {};
    let directorDividendsMeta = null;
    if (sbCtx?.clientId) {
      try {
        const sbAdmin = getSupabaseAdmin();
        const [{ loadClientEmployeeTermsBundle, loadClientDirectorDividendsBundle }] = await Promise.all([
          import("./employeeTermsAndDividendsSchemaStatus.js"),
        ]);
        const [termsBundle, divsBundle] = await Promise.all([
          loadClientEmployeeTermsBundle(sbAdmin, sbCtx.clientId, { employees: relBundleEmployees }),
          loadClientDirectorDividendsBundle(sbAdmin, sbCtx.clientId, { outgoingItems: [] }),
        ]);
        for (const [eid, tList] of termsBundle.termsByEmployeeId.entries()) {
          employeeTermsByEmployeeId[eid] = tList;
        }
        const itemsBySched = {};
        for (const [sid, iList] of divsBundle.itemsByScheduleId.entries()) {
          itemsBySched[sid] = iList;
        }
        directorDividendsMeta = {
          dividendsTablesReady: divsBundle.dividendsTablesReady,
          schedules: divsBundle.schedules,
          itemsByScheduleId: itemsBySched,
        };
      } catch {
        // Pre-0077 safe fallback
      }
    }

    const result = {
      success: true,
      clientName,
      masterSheetId,
      clientSheetId,
      defaultMonthIndex,
      employees,
      employeeTermsByEmployeeId,
      directorDividends: directorDividendsMeta,
      months,
      dividends: dividendsSection,
      salaryIncreaseRules: liveSalaryIncreaseRules,
      budgetSyncMeta,
      temporaryAdjustments: liveTemporaryAdjustments,
      temporaryAdjustmentsActiveCount: liveTemporaryAdjustments.filter((a) => a && a.enabled !== false).length,
      temporaryAdjustmentsSchemaReady,
      statutoryRecoveryConfig: {
        smallEmployersReliefEligible: serRaw === "yes" || serRaw === "true" || serRaw === "1",
        defaultMaternityPolicy: normalizeMaternityPolicy(tkiExtra.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY),
      },
      payrollTaxTable,
      payrollTaxTables: salTki?.payroll_tax_tables || {},
      profitShareConfig: psContext?.config || { enabled: false, pct: 0, accrualRule: "None", paymentRule: "None" },
      employmentAllowanceConfig: {
        eligible: String(salTki?.employment_allowance_eligible || "").trim().toLowerCase() === "yes",
        annualAmount: Number(salTki?.employment_allowance_amount) || 0,
        openingBalance:
          eaOpeningVal !== null && eaOpeningVal !== undefined && eaOpeningVal !== "" && Number.isFinite(Number(eaOpeningVal))
            ? Number(eaOpeningVal)
            : null,
      },
      inputsReadMode: usedRelReads ? "relational" : "grid",
      oneOffBonusesActiveCount: months.reduce(
        (sum, m) => sum + (Number(m?.oneOffBonusSummary?.itemCount) || 0),
        0
      ),
    };

    return result;
  };

  if (_forceInputsReadMode === "grid" || _forceInputsReadMode === "relational") {
    return await fetchFreshFn();
  }

  const cachedResult = await resolvePortalCache({
    cacheKey,
    bypassCache: Boolean(bypassCache),
    minBypassAgeMs: Number(minBypassAgeMs) || 0,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (p) =>
      Boolean(
        p &&
        p.success &&
        Array.isArray(p.employees) &&
        Array.isArray(p.months) &&
        Array.isArray(p.salaryIncreaseRules) &&
        Array.isArray(p.temporaryAdjustments) &&
        Object.prototype.hasOwnProperty.call(p, "statutoryRecoveryConfig") &&
        Object.prototype.hasOwnProperty.call(p, "profitShareConfig") &&
        (p.months.length === 0 || (Boolean(p.months[0]?.netPaymentTotals) && Boolean(p.months[0]?.summaryNum)))
      ),
    fetchFreshFn,
  });

  return cachedResult.data;
}

export async function invalidateSalariesCache(
  masterSheetId,
  clientSheetId,
  { skipRecomputeFlush = false, masterSheetIdFallback = null } = {}
) {
  const cleanClientId = unwrapSheetId(
    extractSheetIdFromUrl(clientSheetId || masterSheetId) || clientSheetId || masterSheetId || ""
  );
  const cacheKey = `salaries_data:${cleanClientId}`;
  try {
    let resolvedMasterId = masterSheetId || masterSheetIdFallback || null;
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: clientSheetId || masterSheetId,
    }).catch(() => null);
    if (!skipRecomputeFlush && sbCtx?.clientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, sbCtx.clientName).catch(() => { });
    }
    if (!resolvedMasterId) resolvedMasterId = sbCtx?.masterSheetId || null;

    const candidateKeys = new Set([cacheKey]);
    if (sbCtx?.clientId) {
      candidateKeys.add(`salaries_data:${sbCtx.clientId}`);
      candidateKeys.add(`salaries_data:ws_${sbCtx.clientId}`);
    }
    if (sbCtx?.clientSheetId) candidateKeys.add(`salaries_data:${sbCtx.clientSheetId}`);

    for (const k of candidateKeys) {
      memoryCache.del(k);
    }
    if (redisClient && redisClient.isOpen) {
      await Promise.all([...candidateKeys].map((k) => redisClient.del(k).catch(() => { })));
    }
    await invalidatePmaClientCache(
      clientSheetId || sbCtx?.clientSheetId || cleanClientId,
      resolvedMasterId,
      ["salaries", "outgoings", "views", "cash"]
    );
  } catch (e) {
    console.warn("Failed to invalidate salaries cache:", e?.message);
  }
}

export async function saveEmployeeData({
  masterSheetId = undefined,
  clientSheetId = undefined,
  clientName,
  sheetRow = undefined,
  employeeUuid = null,
  employeeData,
  sessionUser,
}) {
  if ((!masterSheetId && !clientSheetId) || !employeeData) {
    throw new Error("masterSheetId or clientSheetId and employeeData are required.");
  }

  const directRes = await saveEmployeeDataDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    sheetRow,
    employeeUuid,
    employeeData,
  });
  if (directRes?.handled) {
    await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
    const effRow = directRes.sheetRow || sheetRow;
    scheduleWaitUntil_(() =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: "UPDATE_EMPLOYEE",
        summary: `Updated employee "${employeeData.name || "Unnamed"}" for ${clientName || "Client"}`,
        details: `Updated employee row ${effRow} (${employeeData.name || "Unnamed"}) for client ${clientName}`,
      })
      , 25);
    return {
      success: true,
      employeeUuid: directRes.employeeUuid || employeeUuid || null,
      sheetRow: directRes.sheetRow || sheetRow || null,
      message: directRes.message || "Employee updated successfully.",
    };
  }

  const targetSheetId = clientSheetId || masterSheetId;
  const sheets = await getSheetsClient();
  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: targetSheetId,
    clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
  sheetRow = anchor.rowNum;
  if (!sheetRow && !employeeUuid) {
    const namesResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: targetSheetId,
        range: "Salaries!A4:A53",
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const colA = namesResp.data?.values || [];
    for (let i = 0; i < 50; i++) {
      if (!String(colA[i]?.[0] || "").trim()) {
        sheetRow = 4 + i;
        break;
      }
    }
  }
  if (!sheetRow || sheetRow < 4 || sheetRow > 53) {
    throw new Error("sheetRow must be between 4 and 53.");
  }

  const vals = [
    sanitizeFormulaInput(employeeData.name || ""),
    sanitizeFormulaInput(employeeData.role || ""),
    sanitizeFormulaInput(employeeData.fteSalary || ""),
    sanitizeFormulaInput(employeeData.fte || ""),
    sanitizeFormulaInput(employeeData.startDate || ""),
    sanitizeFormulaInput(employeeData.endDate || ""),
    sanitizeFormulaInput(employeeData.deliveryPct || ""),
    sanitizeFormulaInput(employeeData.studentLoan || ""),
    sanitizeFormulaInput(employeeData.pension || ""),
  ];

  // Update single employee note attached to the Name cell (column A) and clear legacy field notes (columns B-I)
  if (employeeData.notes && typeof employeeData.notes === "object" && employeeData.notes.name !== undefined) {
    const gid = await getSheetGid(sheets, targetSheetId, "Salaries");
    const nameNote = String(employeeData.notes.name ?? "");
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId: targetSheetId,
        requestBody: {
          requests: [
            {
              updateCells: {
                range: {
                  sheetId: gid,
                  startRowIndex: sheetRow - 1,
                  endRowIndex: sheetRow,
                  startColumnIndex: 0,
                  endColumnIndex: 9,
                },
                rows: [
                  {
                    values: [
                      { note: nameNote },
                      { note: "" },
                      { note: "" },
                      { note: "" },
                      { note: "" },
                      { note: "" },
                      { note: "" },
                      { note: "" },
                      { note: "" },
                    ],
                  },
                ],
                fields: "note",
              },
            },
          ],
        },
        _skipFormulaRecompute: true,
      })
    );
  }

  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: targetSheetId,
      range: `Salaries!A${sheetRow}:I${sheetRow}`,
      valueInputOption: "USER_ENTERED",
      _deferBackgroundRecompute: Boolean(clientSheetId),
      requestBody: { values: [[formatTextForSheetUserEntered(vals[0]), formatTextForSheetUserEntered(vals[1]), ...vals.slice(2)]] },
    })
  );

  await invalidateSalariesCache(masterSheetId, clientSheetId);

  scheduleWaitUntil_(() =>
    logPmaActivity({
      clientName: clientName || "Client",
      category: "SALARIES",
      userEmail: sessionUser?.email || "unknown",
      action: "UPDATE_EMPLOYEE",
      summary: `Updated employee "${employeeData.name || "Unnamed"}" for ${clientName || "Client"}`,
      details: `Updated employee row ${sheetRow} (${employeeData.name || "Unnamed"}) for client ${clientName}`,
    })
    , 25);

  return { success: true, message: "Employee updated successfully." };
}

export async function saveSalaryAmountOverride({
  masterSheetId,
  clientSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  employeeName = "",
  colLetterStart,
  monthKey = null,
  amounts,
  sessionUser,
  confirmFormulaOverride = false,
  isSysAdmin = null,
}) {
  if ((!masterSheetId && !clientSheetId) || (!colLetterStart && !monthKey) || !Array.isArray(amounts)) {
    throw new Error("masterSheetId or clientSheetId, colLetterStart or monthKey, and amounts array are required.");
  }

  const resolvedSysAdmin =
    isSysAdmin !== null && isSysAdmin !== undefined
      ? Boolean(isSysAdmin)
      : Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const directRes = await saveSalaryAmountOverrideDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    sheetRow,
    employeeUuid,
    employeeName: employeeName || "",
    colLetterStart,
    monthKey,
    amounts,
    confirmFormulaOverride,
    isSysAdmin: resolvedSysAdmin,
  });
  if (directRes?.requiresFormulaOverride) {
    return directRes;
  }
  if (directRes?.handled) {
    await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
    const empDesc = employeeName ? `"${employeeName}"` : (sheetRow ? `row ${sheetRow}` : "employee");
    const periodDesc = monthKey || colLetterStart || "selected month";
    scheduleWaitUntil_(() =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: "UPDATE_SALARY_OVERRIDE",
        summary: `Updated salary amount override for ${employeeName || "employee"} (${clientName || "Client"})`,
        details: `Updated salary override for ${empDesc} (${periodDesc}) for client ${clientName}`,
      })
      , 25);
    return { success: true, message: "Salary amount override saved." };
  }

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
  sheetRow = anchor.rowNum;
  if (!sheetRow || sheetRow < 4 || sheetRow > 53) {
    throw new Error("sheetRow must be between 4 and 53.");
  }

  const targetSheetId = clientSheetId || masterSheetId;
  const targetRow = clientSheetId ? sheetRow : 300 + sheetRow; // Client Sheet uses rows 4..53 (imported to Master 304..353)
  const sheets = await getSheetsClient();
  let startColIdx = colLetterStart ? colLetterToIdx(String(colLetterStart).trim().toUpperCase()) : NaN;
  if ((isNaN(startColIdx) || startColIdx < 11) && monthKey && /^\d{4}-\d{2}$/.test(String(monthKey).trim())) {
    const hdrResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: targetSheetId,
        range: "Salaries!L1:JC1",
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const hdrRow = hdrResp.data?.values?.[0] || [];
    const targetIso = String(monthKey).trim();
    for (let i = 0; i < hdrRow.length; i += 7) {
      const meta = parseHeaderMonthMeta_(hdrRow[i]);
      if (meta) {
        const iso = `${meta.year}-${String(meta.monthIdx + 1).padStart(2, "0")}`;
        if (iso === targetIso) {
          startColIdx = 11 + i;
          break;
        }
      }
    }
  }
  if (isNaN(startColIdx) || startColIdx < 11 || (startColIdx - 11) % 7 !== 0 || amounts.length < 1 || amounts.length > 7 || startColIdx + amounts.length - 1 > 263) {
    throw new Error("Invalid salary override column range.");
  }
  const cleanStartLetter = colIdxToLetter(startColIdx);
  const endColLetter = colIdxToLetter(startColIdx + amounts.length - 1);

  const sanitized = amounts.map((v) => sanitizeFormulaInput(v === null || v === undefined ? "" : v));

  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: targetSheetId,
      range: `Salaries!${cleanStartLetter}${targetRow}:${endColLetter}${targetRow}`,
      valueInputOption: "USER_ENTERED",
      _deferBackgroundRecompute: Boolean(clientSheetId),
      requestBody: { values: [sanitized] },
    })
  );

  await invalidateSalariesCache(masterSheetId, clientSheetId);

  scheduleWaitUntil_(() =>
    logPmaActivity({
      clientName: clientName || "Client",
      category: "SALARIES",
      userEmail: sessionUser?.email || "unknown",
      action: "UPDATE_SALARY_OVERRIDE",
      summary: `Updated salary amount override for ${employeeName || "employee"} (${clientName || "Client"})`,
      details: `Updated salary override row ${targetRow} col ${cleanStartLetter} for client ${clientName}`,
    })
    , 25);

  return { success: true, message: "Salary amount override saved." };
}

function parseGridSalaryActualNumber_(rawVal, fieldLabel = "Amount") {
  if (rawVal === null || rawVal === undefined) return 0;
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal) || Math.abs(rawVal) > 10_000_000) {
      const err = new Error(`${fieldLabel} must be a valid number.`);
      err.statusCode = 400;
      throw err;
    }
    return Math.round(rawVal * 100) / 100;
  }
  const str = String(rawVal).trim();
  if (!str) return 0;
  if (/^\s*=/.test(str)) {
    const err = new Error("Formulas are not allowed in salary actuals. Please enter a numeric amount.");
    err.statusCode = 400;
    throw err;
  }
  const isParenNeg = str.startsWith("(") && str.endsWith(")");
  let cleaned = str.replace(/[£$€,\s()]/g, "").trim();
  if (isParenNeg && cleaned && !cleaned.startsWith("-")) {
    cleaned = `-${cleaned}`;
  }
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    const err = new Error(`${fieldLabel} must be a valid number.`);
    err.statusCode = 400;
    throw err;
  }
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > 10_000_000) {
    const err = new Error(`${fieldLabel} must be a valid number.`);
    err.statusCode = 400;
    throw err;
  }
  const rounded = Math.round(parsed * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

export async function saveSalaryActualsBatch({
  masterSheetId,
  clientSheetId,
  clientName,
  monthKey = null,
  colLetterStart = null,
  monthLabel = "",
  entries = [],
  sessionUser,
  confirmFormulaOverride = false,
  isSysAdmin = null,
}) {
  if ((!masterSheetId && !clientSheetId) || (!colLetterStart && !monthKey)) {
    const err = new Error("Client identifier and month selection are required.");
    err.statusCode = 400;
    throw err;
  }
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 500) {
    const err = new Error("Please provide between 1 and 500 employee actual entries.");
    err.statusCode = 400;
    throw err;
  }

  const resolvedSysAdmin =
    isSysAdmin !== null && isSysAdmin !== undefined
      ? Boolean(isSysAdmin)
      : Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));

  const directRes = await saveSalaryActualsBatchDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    monthKey,
    colLetterStart,
    entries,
    confirmFormulaOverride: Boolean(confirmFormulaOverride),
    isSysAdmin: resolvedSysAdmin,
  });
  if (directRes?.requiresFormulaOverride) {
    return directRes;
  }
  if (directRes?.handled) {
    await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
    const periodDesc = monthLabel || directRes.monthKey || "month";
    const totalTouched = (directRes.updatedCount || 0) + (directRes.clearedCount || 0);
    scheduleWaitUntil_(
      () =>
        logPmaActivity({
          clientName: clientName || "Client",
          category: "SALARIES",
          userEmail: sessionUser?.email || "unknown",
          action: "UPDATE_SALARY_ACTUALS",
          summary: `Updated salary actuals for ${periodDesc} (${totalTouched} employee${totalTouched === 1 ? "" : "s"}) for ${clientName || "Client"}`,
          details: `Updated ${directRes.updatedCount || 0} and cleared ${directRes.clearedCount || 0} employee actuals for ${periodDesc} (${clientName || "Client"})`,
        }).catch(() => { }),
      25
    );
    return { success: true, ...directRes };
  }

  // Grid fallback (legacy / non-relational sheet mode)
  const targetSheetId = clientSheetId || masterSheetId;
  const sheets = await getSheetsClient();
  let startColIdx = colLetterStart ? colLetterToIdx(String(colLetterStart).trim().toUpperCase()) : NaN;
  if ((isNaN(startColIdx) || startColIdx < 11) && monthKey && /^\d{4}-\d{2}$/.test(String(monthKey).trim())) {
    const hdrResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: targetSheetId,
        range: "Salaries!L1:JC1",
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const hdrRow = hdrResp.data?.values?.[0] || [];
    const targetIso = String(monthKey).trim();
    for (let i = 0; i < hdrRow.length; i += 7) {
      const meta = parseHeaderMonthMeta_(hdrRow[i]);
      if (meta) {
        const iso = `${meta.year}-${String(meta.monthIdx + 1).padStart(2, "0")}`;
        if (iso === targetIso) {
          startColIdx = 11 + i;
          break;
        }
      }
    }
  }
  if (isNaN(startColIdx) || startColIdx < 11 || (startColIdx - 11) % 7 !== 0 || startColIdx + 6 > 263) {
    const err = new Error("Invalid salary actuals column range.");
    err.statusCode = 400;
    throw err;
  }

  const cleanStartLetter = colIdxToLetter(startColIdx);
  const endColLetter = colIdxToLetter(startColIdx + 6);
  const fieldLabels = ["Salary", "Ee NICs", "Er NICs", "Student loan", "Ee pension", "Er pension", "PAYE"];

  const batchData = [];
  const seenRows = new Set();
  let updatedCount = 0;
  let clearedCount = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      const err = new Error("Invalid employee actuals entry.");
      err.statusCode = 400;
      throw err;
    }
    const anchor = await resolveAuthoritativeInputAnchor({
      spreadsheetId: targetSheetId,
      clientName,
      entityType: "employee",
      entityUuid: entry.employeeUuid || null,
      fallbackRowNum: entry.sheetRow ?? null,
    });
    const resolvedRow = anchor.rowNum;
    if (!resolvedRow || resolvedRow < 4 || resolvedRow > 53) {
      const err = new Error("Employee row reference must be between 4 and 53.");
      err.statusCode = 400;
      throw err;
    }
    if (seenRows.has(resolvedRow)) {
      const err = new Error("Duplicate employee entry in salary actuals batch.");
      err.statusCode = 400;
      throw err;
    }
    seenRows.add(resolvedRow);

    const targetRow = clientSheetId ? resolvedRow : 300 + resolvedRow;
    let rowValues;
    if (entry.clear) {
      rowValues = ["", "", "", "", "", "", ""];
      clearedCount += 1;
    } else {
      if (!Array.isArray(entry.amounts) || entry.amounts.length !== 7) {
        const err = new Error("Each employee actuals entry must include all 7 payroll fields.");
        err.statusCode = 400;
        throw err;
      }
      rowValues = entry.amounts.map((v, idx) =>
        sanitizeFormulaInput(parseGridSalaryActualNumber_(v, fieldLabels[idx] || "Amount"))
      );
      updatedCount += 1;
    }

    batchData.push({
      range: `Salaries!${cleanStartLetter}${targetRow}:${endColLetter}${targetRow}`,
      values: [rowValues],
    });
  }

  await withRetry(() =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: targetSheetId,
      _deferBackgroundRecompute: Boolean(clientSheetId),
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: batchData,
      },
    })
  );

  await invalidateSalariesCache(masterSheetId, clientSheetId);

  const periodDesc = monthLabel || monthKey || cleanStartLetter;
  const totalTouched = updatedCount + clearedCount;
  scheduleWaitUntil_(
    () =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: "UPDATE_SALARY_ACTUALS",
        summary: `Updated salary actuals for ${periodDesc} (${totalTouched} employee${totalTouched === 1 ? "" : "s"}) for ${clientName || "Client"}`,
        details: `Updated ${updatedCount} and cleared ${clearedCount} employee actuals for ${periodDesc} (${clientName || "Client"})`,
      }).catch(() => { }),
    25
  );

  return {
    success: true,
    monthKey: monthKey || null,
    updatedCount,
    clearedCount,
    message:
      clearedCount > 0 && updatedCount === 0
        ? `Cleared actuals for ${clearedCount} employee${clearedCount === 1 ? "" : "s"}.`
        : `Updated salary actuals for ${totalTouched} employee${totalTouched === 1 ? "" : "s"}.`,
  };
}

export async function copySalaryMonth({
  masterSheetId,
  clientSheetId,
  clientName,
  sourceMonthKey,
  targetMonthKey,
  sourceLabel = "",
  targetLabel = "",
  clearTargetOnlyEmployees = false,
  sessionUser,
  confirmFormulaOverride = false,
  isSysAdmin = null,
}) {
  if (!masterSheetId && !clientSheetId) {
    const err = new Error("Client identifier is required.");
    err.statusCode = 400;
    throw err;
  }
  const resolvedSysAdmin =
    isSysAdmin !== null && isSysAdmin !== undefined
      ? Boolean(isSysAdmin)
      : Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));

  const directRes = await copySalaryMonthDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    sourceMonthKey,
    targetMonthKey,
    clearTargetOnlyEmployees: Boolean(clearTargetOnlyEmployees),
    confirmFormulaOverride: Boolean(confirmFormulaOverride),
    isSysAdmin: resolvedSysAdmin,
  });

  if (directRes?.requiresFormulaOverride) {
    return directRes;
  }

  if (!directRes?.handled) {
    const err = new Error("Copy month requires relational salary mode.");
    err.statusCode = 400;
    throw err;
  }

  await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
  const srcDesc = sourceLabel || sourceMonthKey;
  const tgtDesc = targetLabel || targetMonthKey;
  scheduleWaitUntil_(
    () =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: "COPY_SALARY_MONTH",
        summary: `Copied salary actuals from ${srcDesc} to ${tgtDesc} (${directRes.copiedCount || 0} employee${directRes.copiedCount === 1 ? "" : "s"}) for ${clientName || "Client"}`,
        details: `Copied ${directRes.copiedCount || 0}, cleared ${directRes.clearedCount || 0} from ${srcDesc} to ${tgtDesc} (${clientName || "Client"})`,
      }).catch(() => { }),
    25
  );

  return { success: true, ...directRes };
}

export async function saveSalaryForecastOverride({
  masterSheetId,
  clientSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  employeeName = "",
  monthKeys = [],
  salaryAmount = null,
  clear = false,
  sessionUser,
}) {
  if ((!masterSheetId && !clientSheetId) || !Array.isArray(monthKeys) || monthKeys.length === 0) {
    const err = new Error("Client identifier and month keys are required.");
    err.statusCode = 400;
    throw err;
  }

  const directRes = await saveSalaryForecastOverrideDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    sheetRow,
    employeeUuid,
    monthKeys,
    salaryAmount,
    clear: Boolean(clear),
    sessionUserEmail: sessionUser?.email || "",
  });

  if (!directRes?.handled) {
    const err = new Error("Salary forecast overrides are only supported in relational mode.");
    err.statusCode = 400;
    throw err;
  }

  await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
  const targetLabel = employeeName || "employee";
  const monthDesc = (directRes.updatedMonths || monthKeys).join(", ");
  scheduleWaitUntil_(
    () =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: clear ? "RESET_SALARY_FORECAST_OVERRIDE" : "UPDATE_SALARY_FORECAST_OVERRIDE",
        summary: clear
          ? `Reset salary forecast for ${targetLabel} (${clientName || "Client"})`
          : `Updated salary forecast for ${targetLabel} (${clientName || "Client"})`,
        details: clear
          ? `Reset edited salary forecast for ${targetLabel} across ${monthDesc}`
          : `Updated salary forecast for ${targetLabel} to ${salaryAmount} across ${monthDesc}`,
      }).catch(() => { }),
    25
  );

  return { success: true, ...directRes };
}

export async function saveDividendsData({
  clientSheetId,
  masterSheetId,
  clientName,
  sheetRow = 118,
  outgoingItemUuid = null,
  deliveryPct,
  monthlyAmounts, // { colLetter: value }
  description,
  sessionUser,
  confirmFormulaOverride = false,
  isSysAdmin = null,
}) {
  if (!clientSheetId) {
    throw new Error("clientSheetId is required.");
  }

  const resolvedSysAdmin =
    isSysAdmin !== null && isSysAdmin !== undefined
      ? Boolean(isSysAdmin)
      : Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const directRes = await saveDividendsDataDirect({
    clientSheetId,
    clientName,
    sheetRow,
    outgoingItemUuid,
    deliveryPct,
    monthlyAmounts,
    description,
    confirmFormulaOverride,
    isSysAdmin: resolvedSysAdmin,
  });
  if (directRes?.requiresFormulaOverride) {
    return directRes;
  }
  if (directRes?.handled) {
    let dividends = null;
    const rawOutValues = Array.isArray(directRes.outgoingsGrid)
      ? directRes.outgoingsGrid
      : directRes.outgoingsGrid?.values;
    if (Array.isArray(rawOutValues) && rawOutValues.length > 0) {
      const outState = {
        valuesGrid: rawOutValues,
        notesGrid: directRes.outgoingsNotes || directRes.outgoingsGrid?.notes || {},
      };
      const outgoingsHeaders =
        sliceRelationalTabValues(outState, "Outgoings", { startRow0: 0, endRow0: 0, startCol0: 0, endCol0: 52, formatted: true })[0] || [];
      const outgoingsDividendsRaw = sliceRelationalTabValues(outState, "Outgoings", {
        startRow0: 117,
        endRow0: 120,
        startCol0: 0,
        endCol0: 52,
        formatted: true,
      });
      dividends = buildDividendsSectionFromRaw_({
        outgoingsHeaders,
        outgoingsDividendsRaw,
        row118Uuid: directRes.outgoingItemUuidsByRow?.[118] || null,
        row119Uuid: directRes.outgoingItemUuidsByRow?.[119] || null,
      });
    }
    await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
    scheduleWaitUntil_(() =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "DIVIDENDS",
        userEmail: sessionUser?.email || "unknown",
        action: "UPDATE_DIVIDENDS",
        summary: `Updated dividends for ${clientName || "Client"}`,
        details: `Updated dividends row ${sheetRow} for client ${clientName}`,
      }).catch(() => { })
      , 25);
    return {
      success: true,
      message: "Dividends updated successfully.",
      ...(dividends ? { dividends } : {}),
    };
  }

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "dividend",
    fallbackRowNum: sheetRow,
  });
  const rowNum = parseInt(String(anchor.rowNum ?? sheetRow), 10);
  if (rowNum !== 118 && rowNum !== 119) {
    throw new Error("Invalid dividends row: must be 118 or 119.");
  }
  sheetRow = rowNum;

  const sheets = await getSheetsClient();
  const data = [];

  if (deliveryPct !== undefined && deliveryPct !== null) {
    data.push({
      range: `Outgoings!E${sheetRow}`,
      values: [[sanitizeFormulaInput(deliveryPct)]],
    });
  }

  if (description !== undefined && description !== null) {
    data.push({
      range: `Outgoings!A${sheetRow}`,
      values: [[sanitizeFormulaInput(description)]],
    });
  }

  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    const hasIsoKeys = Object.keys(monthlyAmounts).some((k) => /^\d{4}-\d{2}$/.test(String(k || "").trim()));
    const isoToColLetter = new Map();
    if (hasIsoKeys) {
      const hdrResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Outgoings!A1:BA1",
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const hdrRow = hdrResp.data?.values?.[0] || [];
      for (let c = 0; c < hdrRow.length; c++) {
        const isMonthlyCol = (c >= 6 && c <= 17) || (c >= 21 && c <= 32) || (c >= 36 && c <= 47);
        if (!isMonthlyCol) continue;
        const meta = parseHeaderMonthMeta_(hdrRow[c]);
        if (meta) {
          const iso = `${meta.year}-${String(meta.monthIdx + 1).padStart(2, "0")}`;
          isoToColLetter.set(iso, colIdxToLetter(c));
        }
      }
    }
    Object.entries(monthlyAmounts).forEach(([rawKey, val]) => {
      const trimmedKey = String(rawKey || "").trim();
      const cleanCol = /^\d{4}-\d{2}$/.test(trimmedKey)
        ? (isoToColLetter.get(trimmedKey) || "")
        : trimmedKey.toUpperCase();
      if (/^[A-Z]{1,2}$/.test(cleanCol) && val !== undefined) {
        const colIdx = colLetterToIdx(cleanCol);
        const isMonthlyCol = (colIdx >= 6 && colIdx <= 17) || (colIdx >= 21 && colIdx <= 32) || (colIdx >= 36 && colIdx <= 47);
        if (!isMonthlyCol) return;
        data.push({
          range: `Outgoings!${cleanCol}${sheetRow}`,
          values: [[sanitizeFormulaInput(val)]],
        });
      }
    });
  }

  if (data.length > 0) {
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _deferBackgroundRecompute: Boolean(clientSheetId),
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data,
        },
      })
    );
  }

  await invalidateSalariesCache(masterSheetId, clientSheetId);

  let dividends = null;
  try {
    const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const divResp = await withRetry(() =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanClientId,
        ranges: ["Outgoings!A1:BA1", "Outgoings!A118:BA121"],
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const ranges = divResp.data?.valueRanges || [];
    const outgoingsHeaders = ranges[0]?.values?.[0] || [];
    const outgoingsDividendsRaw = ranges[1]?.values || [];
    dividends = buildDividendsSectionFromRaw_({
      outgoingsHeaders,
      outgoingsDividendsRaw,
      row118Uuid: sheetRow === 118 ? outgoingItemUuid || null : null,
      row119Uuid: sheetRow === 119 ? outgoingItemUuid || null : null,
    });
  } catch (readErr) {
    console.warn("Non-fatal warning refreshing dividends slice after save:", readErr?.message);
  }

  scheduleWaitUntil_(() =>
    logPmaActivity({
      clientName: clientName || "Client",
      category: "DIVIDENDS",
      userEmail: sessionUser?.email || "unknown",
      action: "UPDATE_DIVIDENDS",
      summary: `Updated dividends for ${clientName || "Client"}`,
      details: `Updated dividends row ${sheetRow} for client ${clientName}`,
    }).catch(() => { })
    , 25);

  return {
    success: true,
    message: "Dividends updated successfully.",
    ...(dividends ? { dividends } : {}),
  };
}

export function parseSalaryCellNum_(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return 0;
  const isParenNeg = s.startsWith("(") && s.endsWith(")");
  const cleaned = s.replace(/[£$€,\s()]/g, "").trim();
  if (!cleaned || cleaned === "-") return 0;
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n)) return 0;
  return isParenNeg ? -Math.abs(n) : n;
}

export function computeSalaryNetPaymentNumeric_(salary, eeNic, studentLoan, eePension, paye) {
  return (
    parseSalaryCellNum_(salary) -
    parseSalaryCellNum_(eeNic) -
    parseSalaryCellNum_(studentLoan) -
    parseSalaryCellNum_(eePension) -
    parseSalaryCellNum_(paye)
  );
}

export function formatSalaryTwoDecCurrency_(val, sym = "£") {
  const num = Number(val);
  if (!Number.isFinite(num)) return `${sym}0.00`;
  const rounded = Math.sign(num) * (Math.round(Math.abs(num) * 100 + 1e-7) / 100);
  if (rounded === 0) return `${sym}0.00`;
  const sign = rounded < 0 ? "-" : "";
  return `${sign}${sym}${Math.abs(rounded).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function detectSalaryCurrencySymbol_(samples = []) {
  for (const v of samples) {
    const s = String(v || "").trim();
    if (!s) continue;
    if (s.includes("$")) return "$";
    if (s.includes("€")) return "€";
    if (s.includes("£")) return "£";
  }
  return "£";
}

function normalizePersonName_(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDeliveryFraction_(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === "") return 1;
  if (typeof rawVal === "number") {
    return rawVal > 1 ? rawVal / 100 : Math.max(0, rawVal);
  }
  const s = String(rawVal).trim();
  const n = parseSalaryCellNum_(s.replace("%", ""));
  if (s.includes("%") || n > 1) return Math.max(0, n / 100);
  return Math.max(0, n);
}

/**
 * Finds populated employees in a Salaries month block whose actual cells (rows 4..53)
 * are completely blank while their forecast cells (rows 154..203) produce a non-zero cost.
 */
export function findForecastOnlyEmployeesInMonth_({
  employeesRows = [],
  actualsRows = [],
  forecastRows = [],
  colOffset = 0,
  monthMeta = null,
  contractorsRows = [],
  outgoingsMonthColIdx = -1,
  excludeEmployeeNames = null,
  employeeMetaBySlot = [],
}) {
  const results = [];
  let actualEmployeeCount = 0;

  let suggestedNextStartIso = "";
  if (monthMeta && typeof monthMeta.year === "number" && typeof monthMeta.monthIdx === "number") {
    const nextMonth = new Date(monthMeta.year, monthMeta.monthIdx + 1, 1);
    suggestedNextStartIso = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, "0")}-01`;
  }

  const empLimit = Math.max(50, Array.isArray(employeesRows) ? employeesRows.length : 50);
  for (let i = 0; i < empLimit; i++) {
    const empRow = employeesRows[i] || [];
    const name = String(empRow[0] || "").trim();
    if (!name || name.startsWith("Employee commissions (")) continue;

    const actRow = actualsRows[i] || [];
    const hasAnyActual = [0, 1, 2, 3, 4, 5, 6].some((k) => {
      const v = actRow[colOffset + k];
      return v !== undefined && v !== null && String(v).trim() !== "";
    });

    if (hasAnyActual) {
      actualEmployeeCount++;
      continue;
    }

    if (excludeEmployeeNames && excludeEmployeeNames.has(name)) {
      continue;
    }

    const fcRow = forecastRows[i] || [];
    const fcSalary = parseSalaryCellNum_(fcRow[colOffset + 0]);
    const fcEeNic = parseSalaryCellNum_(fcRow[colOffset + 1]);
    const fcErNic = parseSalaryCellNum_(fcRow[colOffset + 2]);
    const fcErPen = parseSalaryCellNum_(fcRow[colOffset + 5]);
    const fcPaye = parseSalaryCellNum_(fcRow[colOffset + 6]);
    const forecastEmployerCost = Math.round((fcSalary + fcErNic + fcErPen) * 100) / 100;

    if (Math.abs(forecastEmployerCost) <= 0.01 && Math.abs(fcEeNic) <= 0.01 && Math.abs(fcPaye) <= 0.01) {
      continue;
    }

    // Check whether this employee also appears under Contractors in Outgoings for the same month
    let contractorAmount = 0;
    if (outgoingsMonthColIdx >= 0 && Array.isArray(contractorsRows) && contractorsRows.length > 0) {
      const normEmp = normalizePersonName_(name);
      for (const cRow of contractorsRows) {
        const cName = normalizePersonName_(cRow?.[0]);
        if (!cName) continue;
        if (cName === normEmp) {
          contractorAmount += parseSalaryCellNum_(cRow[outgoingsMonthColIdx]);
        }
      }
      contractorAmount = Math.round(contractorAmount * 100) / 100;
    }

    const parsedStart = parseSheetDate(empRow[4]);
    const parsedEnd = parseSheetDate(empRow[5]);

    const slotMeta = Array.isArray(employeeMetaBySlot) ? employeeMetaBySlot[i] : null;
    results.push({
      sheetRow: slotMeta ? slotMeta.sheetRow : (4 + i),
      ...(slotMeta?.employeeUuid ? { employeeUuid: slotMeta.employeeUuid } : {}),
      name,
      role: String(empRow[1] || "").trim(),
      startDate: parsedStart ? toSheetDateFormat(parsedStart) : String(empRow[4] || "").trim(),
      isoStartDate: parsedStart ? toInputDateFormat(parsedStart) : "",
      endDate: parsedEnd ? toSheetDateFormat(parsedEnd) : String(empRow[5] || "").trim(),
      isoEndDate: parsedEnd ? toInputDateFormat(parsedEnd) : "",
      deliveryPct: Math.round(parseDeliveryFraction_(empRow[6]) * 100),
      forecastSalary: Math.round(fcSalary * 100) / 100,
      forecastErNic: Math.round(fcErNic * 100) / 100,
      forecastErPen: Math.round(fcErPen * 100) / 100,
      forecastEmployerCost,
      contractorAmount,
      suggestedNextStartIso,
    });
  }

  return { actualEmployeeCount, forecastOnlyEmployees: results };
}

/**
 * Applies a resolution for a forecast-only employee in an actuals month:
 * - "zero_out": writes [0, 0, 0, 0, 0, 0, 0] to the month's actual cells (suppressing forecast)
 * - "update_start_date": updates the employee's Start date (Col E) to move them out of that month's forecast
 * - "keep_forecast": records explicit confirmation without modifying the sheet
 */
export async function applySalaryForecastResolution_({
  sheets,
  clientSheetId,
  masterSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  employeeName = "",
  colStartLetter,
  monthKey = null,
  monthLabel,
  resolutionAction,
  newStartDate,
  sessionUser,
}) {
  if (!clientSheetId && !masterSheetId) {
    throw new Error("clientSheetId or masterSheetId is required.");
  }
  let rowNum = sheetRow !== undefined && sheetRow !== null && sheetRow !== "" ? parseInt(sheetRow, 10) : NaN;
  if (!Number.isNaN(rowNum) && rowNum < 4) {
    throw new Error("Invalid employee sheetRow.");
  }
  if (Number.isNaN(rowNum) && !employeeUuid) {
    throw new Error("Invalid employee reference.");
  }

  const targetSheetId = clientSheetId || masterSheetId;
  let effectiveSheets = sheets || null;

  if (resolutionAction === "zero_out") {
    if (!colStartLetter && !monthKey) throw new Error("colStartLetter or monthKey is required to zero out monthly actuals.");
    await saveSalaryAmountOverride({
      masterSheetId: masterSheetId || clientSheetId,
      clientSheetId,
      clientName: clientName || "Client",
      sheetRow: Number.isNaN(rowNum) ? null : rowNum,
      employeeUuid: employeeUuid || null,
      employeeName: employeeName || "",
      colLetterStart: colStartLetter,
      monthKey: monthKey || null,
      amounts: [0, 0, 0, 0, 0, 0, 0],
      sessionUser,
    });
    const isAdminSalZero = Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
    return {
      success: true,
      resolutionAction,
      message: `Zeroed out ${monthLabel || "month"} actuals${isAdminSalZero && !Number.isNaN(rowNum) ? ` for row ${rowNum}` : employeeName ? ` for ${employeeName}` : ""}.`,
    };
  }

  if (resolutionAction === "update_start_date") {
    if (!newStartDate) throw new Error("newStartDate is required to update employee start date.");
    const parsed = parseSheetDate(newStartDate);
    if (!parsed) throw new Error("Invalid start date provided.");
    const formattedDate = toSheetDateFormat(parsed);

    let existing = null;
    let resolvedEmployeeUuid = null;
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: targetSheetId,
      clientName: clientName || "",
    }).catch(() => null);
    if (sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational") {
      const relBundle = await preloadClientRelationalInputsBundle(sbCtx, { includeSalaries: true }).catch(() => null);
      const normEmpName = String(employeeName || "").trim().toLowerCase();
      const matchedEmp =
        (employeeUuid ? (relBundle?.employees || []).find((e) => e.id === employeeUuid) : null) ||
        (!Number.isNaN(rowNum) ? (relBundle?.employees || []).find((e) => Number(e.sheet_row_num) === rowNum) : null) ||
        (normEmpName ? (relBundle?.employees || []).find((e) => String(e.employee_name || e.raw_scalars?.["0"] || "").trim().toLowerCase() === normEmpName) : null) ||
        null;
      if (matchedEmp) {
        resolvedEmployeeUuid = matchedEmp.id;
        if (
          Number.isNaN(rowNum) &&
          matchedEmp.sheet_row_num !== null &&
          matchedEmp.sheet_row_num !== undefined &&
          matchedEmp.sheet_row_num !== "" &&
          Number.isInteger(Number(matchedEmp.sheet_row_num)) &&
          Number(matchedEmp.sheet_row_num) >= 4
        ) {
          rowNum = Number(matchedEmp.sheet_row_num);
        }
        const rs = matchedEmp.raw_scalars && typeof matchedEmp.raw_scalars === "object" ? matchedEmp.raw_scalars : {};
        existing = [
          rs["0"] ?? matchedEmp.employee_name ?? "",
          rs["1"] ?? matchedEmp.role_title ?? "",
          rs["2"] ?? matchedEmp.fte_salary ?? "",
          rs["3"] ?? matchedEmp.fte ?? "",
          rs["4"] ?? matchedEmp.start_date ?? "",
          rs["5"] ?? matchedEmp.end_date ?? "",
          rs["6"] ?? matchedEmp.delivery_pct ?? "",
          rs["7"] ?? matchedEmp.student_loan_plan ?? "",
          rs["8"] ?? matchedEmp.pension_pct ?? "",
        ];
      }
    }
    if (!existing) {
      if (!effectiveSheets) effectiveSheets = await getSheetsClient();
      const rowResp = await withRetry(() =>
        effectiveSheets.spreadsheets.values.get({
          spreadsheetId: targetSheetId,
          range: `Salaries!A${rowNum}:I${rowNum}`,
          valueRenderOption: "FORMULA",
        })
      );
      existing = rowResp.data?.values?.[0] || [];
    }
    await saveEmployeeData({
      masterSheetId: masterSheetId || clientSheetId,
      clientSheetId,
      clientName: clientName || "Client",
      employeeUuid: resolvedEmployeeUuid || undefined,
      sheetRow: Number.isNaN(rowNum) ? null : rowNum,
      employeeData: {
        name: existing[0] || "",
        role: existing[1] || "",
        fteSalary: existing[2] || "",
        fte: existing[3] || "",
        startDate: formattedDate,
        endDate: existing[5] || "",
        deliveryPct: existing[6] || "",
        studentLoan: existing[7] || "",
        pension: existing[8] || "",
      },
      sessionUser,
    });
    return {
      success: true,
      resolutionAction,
      formattedStartDate: formattedDate,
      isoStartDate: toInputDateFormat(parsed),
      message: `Updated start date to ${formattedDate}.`,
    };
  }

  if (resolutionAction === "keep_forecast") {
    await logPmaActivity(effectiveSheets, {
      userEmail: sessionUser?.email || "unknown",
      clientName: clientName || "Client",
      category: "SALARIES",
      action: "CONFIRM_SALARY_FORECAST",
      summary: `Confirmed employee stays on forecast for ${monthLabel || "month"}`,
      details: {
        employeeUuid: employeeUuid || null,
        sheetRow: Number.isNaN(rowNum) ? null : rowNum,
        monthLabel: monthLabel || null,
        text: `Confirmed employee row ${Number.isNaN(rowNum) ? (employeeUuid || "") : rowNum} should remain on forecast for ${monthLabel || "month"} (${clientName || "Client"})`,
      },
    }).catch(() => { });
    return {
      success: true,
      resolutionAction,
      message: `Confirmed employee stays on forecast for ${monthLabel || "month"}.`,
    };
  }

  throw new Error(`Unsupported resolutionAction: ${resolutionAction}`);
}

/**
 * Persists or clears a month-level Profit share accrual release (Outgoings Row 238),
 * invalidates Salaries/PMA caches, and logs activity.
 */
export async function saveProfitShareRelease({
  masterSheetId = null,
  clientSheetId,
  clientName,
  monthKey,
  amount = 0,
  clear = false,
  sessionUser = null,
}) {
  if (!clientSheetId && !masterSheetId) {
    throw new Error("clientSheetId or masterSheetId is required.");
  }

  const directRes = await saveProfitShareReleaseDirect({
    clientSheetId: clientSheetId || masterSheetId,
    masterSheetId,
    clientName: clientName || "Client",
    monthKey,
    amount,
    clear: Boolean(clear),
  });
  if (!directRes?.handled) {
    throw new Error("Profit share accrual release requires relational inputs mode.");
  }

  await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
  scheduleWaitUntil_(
    () =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: "UPDATE_PROFIT_SHARE_RELEASE",
        summary: directRes.cleared
          ? `Cleared profit share accrual release for ${directRes.monthKey}`
          : `Saved profit share accrual release (£${Number(directRes.amount || 0).toFixed(2)}) for ${directRes.monthKey}`,
        details: `${directRes.message} (${clientName || "Client"})`,
      }).catch(() => {}),
    25
  );

  return directRes;
}

/**
 * Persists or clears a month-level actual Employment Allowance claim override,
 * invalidates Salaries/PMA caches, and logs activity.
 */
export async function saveEmploymentAllowanceActual({
  masterSheetId = null,
  clientSheetId,
  clientName,
  monthKey,
  amount = 0,
  source = "manual",
  clear = false,
  sessionUser = null,
}) {
  if (!clientSheetId && !masterSheetId) {
    throw new Error("clientSheetId or masterSheetId is required.");
  }

  const directRes = await saveEmploymentAllowanceActualDirect({
    clientSheetId: clientSheetId || masterSheetId,
    masterSheetId,
    clientName: clientName || "Client",
    monthKey,
    amount,
    source,
    clear: Boolean(clear),
  });
  if (!directRes?.handled) {
    throw new Error("Actual Employment Allowance overrides require relational inputs mode.");
  }

  await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
  scheduleWaitUntil_(
    () =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: "UPDATE_EA_ACTUAL",
        summary: directRes.cleared
          ? `Reverted Employment Allowance to modelled calculation for ${directRes.monthKey}`
          : `Saved actual Employment Allowance (£${Number(directRes.amount || 0).toFixed(2)}) for ${directRes.monthKey}`,
        details: `${directRes.message} (${clientName || "Client"})`,
      }).catch(() => {}),
    25
  );

  return directRes;
}

/**
 * Persists or clears a client's opening Employment Allowance balance (non-April FY1),
 * invalidates Salaries/PMA caches, and logs activity.
 */
export async function saveEmploymentAllowanceOpeningBalance({
  masterSheetId = null,
  clientSheetId,
  clientName,
  amount = null,
  clear = false,
  sessionUser = null,
}) {
  if (!clientSheetId && !masterSheetId) {
    throw new Error("clientSheetId or masterSheetId is required.");
  }

  const directRes = await saveEmploymentAllowanceOpeningBalanceDirect({
    clientSheetId: clientSheetId || masterSheetId,
    masterSheetId,
    clientName: clientName || "Client",
    amount,
    clear: Boolean(clear),
  });
  if (!directRes?.handled) {
    throw new Error("Opening Employment Allowance balance requires relational inputs mode.");
  }

  await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
  scheduleWaitUntil_(
    () =>
      logPmaActivity({
        clientName: clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: "UPDATE_EA_OPENING_BALANCE",
        summary: directRes.cleared
          ? `Cleared opening Employment Allowance balance for ${clientName || "Client"}`
          : `Saved opening Employment Allowance balance (£${Number(directRes.amount || 0).toFixed(2)}) for ${clientName || "Client"}`,
        details: `${directRes.message} (${clientName || "Client"})`,
      }).catch(() => {}),
    25
  );

  return directRes;
}

/**
 * Deletes an employee from live Salaries (`pulse_employees`), cleans up any linked
 * live salary increase rules, invalidates caches, and logs activity.
 */
export async function deleteEmployeeData({
  masterSheetId = null,
  clientSheetId = null,
  clientName = "Client",
  sheetRow = null,
  employeeUuid = null,
  sessionUser = null,
}) {
  if (!masterSheetId && !clientSheetId) {
    throw new Error("masterSheetId or clientSheetId is required.");
  }

  const directRes = await deleteEmployeeDataDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    sheetRow,
    employeeUuid,
  });

  if (directRes?.handled) {
    await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });
    scheduleWaitUntil_(
      () =>
        logPmaActivity({
          clientName: clientName || "Client",
          category: "SALARIES",
          userEmail: sessionUser?.email || "unknown",
          action: "DELETE_EMPLOYEE",
          summary: `Removed employee "${directRes.deletedName || "Employee"}" for ${clientName || "Client"}`,
          details: `Removed employee "${directRes.deletedName || "Employee"}" (${directRes.deletedUuid || ""}) for client ${clientName}`,
        }).catch(() => {}),
      25
    );
    return directRes;
  }

  // Legacy Google Sheets fallback when relational writes are disabled
  const targetSheetId = clientSheetId || masterSheetId;
  const rn = parseInt(sheetRow, 10);
  if (!Number.isInteger(rn) || rn < 4 || rn > 53) {
    throw new Error("A valid employee reference is required for removal.");
  }
  const sheets = await getSheetsClient();
  await withRetry(() =>
    sheets.spreadsheets.values.batchClear({
      spreadsheetId: targetSheetId,
      requestBody: {
        ranges: [`Salaries!A${rn}:I${rn}`, `Salaries!L${rn}:JC${rn}`],
      },
    })
  );
  await invalidateSalariesCache(masterSheetId, clientSheetId);
  return {
    success: true,
    deletedName: "Employee",
    sheetRow: rn,
    message: "Employee removed successfully.",
  };
}

/**
 * Validates and persists live salary increase rules to `pulse_nb_to_find.salaries_rollups.salaryIncreaseRules`,
 * synchronizes rule-managed forecast override cells on `pulse_employees`, and projects to Google Sheets.
 */
export async function saveLiveSalaryIncreaseRules({
  masterSheetId = null,
  clientSheetId = null,
  clientName = "Client",
  rules = [],
  alsoApplyToBudget = false,
  alsoApplyToBudgetFyStartYms = [],
  sessionUser = null,
}) {
  if (!clientSheetId && !masterSheetId) {
    throw new Error("clientSheetId or masterSheetId is required.");
  }
  if (!Array.isArray(rules) || rules.length > 200) {
    throw new Error("Salary increase rules must be an array of at most 200 rules.");
  }

  const cleanTargetId = unwrapSheetId(
    extractSheetIdFromUrl(clientSheetId || masterSheetId) || clientSheetId || masterSheetId
  );
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanTargetId,
    clientName: clientName && clientName !== "Client" ? clientName : "",
  });
  if (!sbCtx?.clientId) {
    throw new Error("Client workspace could not be resolved.");
  }
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();

  const [empRes, nbRes, ymLookups, tki] = await Promise.all([
    supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .order("sheet_row_num", { ascending: true })
      .range(0, 999),
    supabase
      .from("pulse_nb_to_find")
      .select("id, salaries_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  if (empRes.error) throw new Error(`Failed loading employees: ${empRes.error.message}`);
  if (nbRes.error) throw new Error(`Failed loading salaries configuration: ${nbRes.error.message}`);

  const employees = empRes.data || [];
  const empById = new Map();
  const empByRow = new Map();
  for (const e of employees) {
    if (e?.raw_scalars?._isSystemCommissionRow) continue;
    if (e?.id) empById.set(String(e.id), e);
    const rn = Number(e?.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 4 && rn <= 53) empByRow.set(rn, e);
  }

  const cleanedRules = rules.map((r, idx) => {
    if (!r || typeof r !== "object") throw new Error(`Rule #${idx + 1} is invalid.`);
    const scope = String(r.scope || "employee").trim().toLowerCase() === "all" ? "all" : "employee";
    const adjustmentType = String(r.adjustmentType || "pct").trim().toLowerCase();
    if (!["pct", "fixed", "target_salary"].includes(adjustmentType)) {
      throw new Error(`Unsupported adjustment type: ${adjustmentType}`);
    }
    if (scope === "all" && adjustmentType === "target_salary") {
      throw new Error("Target salary is only supported for individual employee rules.");
    }
    const val = Number(r.value);
    if (!Number.isFinite(val)) throw new Error("Increase amount must be a valid number.");
    if (adjustmentType === "pct" && (val < -100 || val > 500)) {
      throw new Error("Percentage increase must be between -100% and 500%.");
    }
    if (adjustmentType === "target_salary" && val < 0) {
      throw new Error("Target salary cannot be negative.");
    }
    if (adjustmentType === "fixed" && (val < -1000000 || val > 1000000)) {
      throw new Error("Fixed salary increase must be between -1,000,000 and 1,000,000.");
    }
    const effSerial = parseBudgetDateToSerial(r.effectiveDate);
    if (effSerial === null) {
      throw new Error("Each salary increase rule requires a valid effective date.");
    }
    const effectiveDate = formatBudgetDateDMmmYy(effSerial);

    const rawEmpId = r.employeeId ? String(r.employeeId).trim() : "";
    const rawRow = r.sheetRow !== null && r.sheetRow !== undefined && r.sheetRow !== "" ? parseInt(r.sheetRow, 10) : null;
    let matchedEmp = null;
    if (scope === "employee") {
      if (rawEmpId && empById.has(rawEmpId)) matchedEmp = empById.get(rawEmpId);
      else if (Number.isInteger(rawRow) && empByRow.has(rawRow)) matchedEmp = empByRow.get(rawRow);
      if (!rawEmpId && !Number.isInteger(rawRow)) {
        throw new Error("Individual salary increase rules require an employee selection.");
      }
    }

    const exclIdsSet = new Set();
    const exclRowsSet = new Set();
    const exclNames = [];
    if (scope === "all") {
      for (const eid of Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : []) {
        const cleanEid = String(eid || "").trim();
        if (!cleanEid) continue;
        exclIdsSet.add(cleanEid);
        const eObj = empById.get(cleanEid);
        if (eObj) {
          const ern = Number(eObj.sheet_row_num);
          if (Number.isInteger(ern)) exclRowsSet.add(ern);
          if (eObj.employee_name) exclNames.push(String(eObj.employee_name).trim());
        }
      }
      for (const sr of Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : []) {
        const ern = parseInt(sr, 10);
        if (!Number.isInteger(ern)) continue;
        exclRowsSet.add(ern);
        const eObj = empByRow.get(ern);
        if (eObj) {
          if (eObj.id) exclIdsSet.add(String(eObj.id));
          if (eObj.employee_name) exclNames.push(String(eObj.employee_name).trim());
        }
      }
    }

    return {
      id: String(r.id || "").trim() || crypto.randomUUID(),
      scope,
      employeeId: scope === "employee" ? (matchedEmp?.id || rawEmpId || null) : null,
      sheetRow:
        scope === "employee"
          ? (matchedEmp?.sheet_row_num != null ? Number(matchedEmp.sheet_row_num) : (Number.isInteger(rawRow) ? rawRow : null))
          : null,
      employeeName:
        scope === "employee"
          ? stripSheetTextEscape(String(matchedEmp?.employee_name || r.employeeName || "").trim()).slice(0, 120)
          : "",
      excludedEmployeeIds: [...exclIdsSet].slice(0, 100),
      excludedSheetRows: [...exclRowsSet].slice(0, 100),
      excludedEmployeeNames: [...new Set(exclNames.filter(Boolean))].slice(0, 100),
      adjustmentType,
      value: Math.round(val * 100) / 100,
      effectiveDate,
      label: stripSheetTextEscape(String(r.label || "").trim()).slice(0, 120),
      enabled: r.enabled !== false,
      sortOrder: idx,
      createdAt: String(r.createdAt || new Date().toISOString()),
    };
  });

  const nbRow = nbRes.data || null;
  const prevRollups = nbRow?.salaries_rollups && typeof nbRow.salaries_rollups === "object" ? nbRow.salaries_rollups : {};
  const nextRollups = {
    ...prevRollups,
    salaryIncreaseRules: cleanedRules,
  };

  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ salaries_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", nbRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving salary increase rules: ${updErr.message}`);
  } else {
    const { error: insErr } = await supabase
      .from("pulse_nb_to_find")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || clientName || "Client",
        use_targets: "No",
        use_budget_for_targets: "No",
        direct_costs_pct: "0%",
        salaries_rollups: nextRollups,
      });
    if (insErr) throw new Error(`Failed creating salaries configuration: ${insErr.message}`);
  }

  await syncLiveSalaryIncreaseRulesToEmployees_({
    supabase,
    sbCtx,
    employees,
    rules: cleanedRules,
    ymLookups,
    tki,
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    deferComparisonRecompute: true,
  });
  await invalidateSalariesCache(masterSheetId, clientSheetId, { skipRecomputeFlush: true });

  const budgetAppliedFys = [];
  const budgetSkippedLockedFys = [];
  const budgetAutoSyncedFys = [];
  const cleanReqBudFys = Array.isArray(alsoApplyToBudgetFyStartYms)
    ? [...new Set(alsoApplyToBudgetFyStartYms.map((y) => String(y || "").trim()).filter((y) => /^\d{4}-\d{2}$/.test(y)))]
    : [];

  if (alsoApplyToBudget || cleanReqBudFys.length > 0) {
    const perFyRes = await ensurePerFyBudgetEnabledForClient(supabase, sbCtx);
    const allBudRows = perFyRes.budRows || [];
    const budLookups = perFyRes.ymLookups || ymLookups;
    const { data: budNb } = await supabase
      .from("pulse_nb_to_find")
      .select("id, budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    const prevBudRollups =
      budNb?.budget_rollups && typeof budNb.budget_rollups === "object"
        ? JSON.parse(JSON.stringify(budNb.budget_rollups))
        : { rowCount: 260, rows: {} };
    const budLocks = normalizeBudgetLocksByFy(prevBudRollups.budgetLocksByFy);
    const budSyncs = normalizeBudgetSalarySyncByFy(prevBudRollups.salarySyncByFy);
    // bridge-36m-only: default 3-FY Google Sheet Bridge Budget columns (G/V/AK); extends to horizon + existing FY4+ rows
    const bridgeBudFyYms = [6, 21, 36]
      .map((c) => String(budLookups?.Budget?.colToYm?.get(c) || "").trim())
      .filter((y) => /^\d{4}-\d{2}$/.test(y));
    const budFySet = new Set(bridgeBudFyYms);
    const horizonFyCount = Math.min(10, Math.max(3, Number(tki?.fy_count) || Number(tki?.fyCalendar?.fyCount) || 3));
    if (bridgeBudFyYms[0] && horizonFyCount > 3) {
      const [by, bm] = bridgeBudFyYms[0].split("-").map(Number);
      for (let idx = 3; idx < horizonFyCount; idx++) {
        const dt = new Date(Date.UTC(by, bm - 1 + idx * 12, 1));
        budFySet.add(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`);
      }
    }
    if (bridgeBudFyYms[0]) {
      for (const br of allBudRows) {
        const rFy = String(br?.fy_start_ym || "").trim();
        if (br?.section === "salary" && /^\d{4}-\d{2}$/.test(rFy) && rFy >= bridgeBudFyYms[0]) {
          budFySet.add(rFy);
        }
      }
    }
    const allHorizonBudFyYms = [...budFySet].sort();
    const targetFys = cleanReqBudFys.length > 0 ? cleanReqBudFys : allHorizonBudFyYms;
    const aliases =
      tki?.key_info_extra?.employeeNameAliases && typeof tki.key_info_extra.employeeNameAliases === "object"
        ? tki.key_info_extra.employeeNameAliases
        : {};

    let updatedRules = Array.isArray(prevBudRollups.salaryIncreaseRules)
      ? [...prevBudRollups.salaryIncreaseRules]
      : [];
    const prevBudRuleCells =
      prevBudRollups._salaryRuleCells && typeof prevBudRollups._salaryRuleCells === "object"
        ? { ...prevBudRollups._salaryRuleCells }
        : {};
    const prevBudPrevRuleCells =
      prevBudRollups._prevSalaryRuleCells && typeof prevBudRollups._prevSalaryRuleCells === "object"
        ? { ...prevBudRollups._prevSalaryRuleCells }
        : {};

    let budRulesMutated = false;
    for (const fyYm of targetFys) {
      if (budLocks[fyYm]?.locked) {
        budgetSkippedLockedFys.push(fyYm);
        continue;
      }
      if (budSyncs[fyYm]?.enabled) {
        budgetAutoSyncedFys.push(fyYm);
        continue;
      }
      const fyBudEmps = allBudRows.filter(
        (r) =>
          r &&
          r.section === "salary" &&
          String(r.fy_start_ym || "").trim() === fyYm &&
          (String(r.name || "").trim() || Number(r.equiv_salary) > 0)
      );
      const isTargetParityFy = isBudgetSalaryParityFy(fyYm, {
        minFyStartYm: prevBudRollups.salaryParityMinFyStartYm || DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
        parityByFy: prevBudRollups.salaryParityByFy || null,
      });
      const { mapped } = mapSalaryIncreaseRulesToEmployees({
        rules: cleanedRules,
        targetFyStartYm: fyYm,
        sourceEmployeesById: empById,
        sourceEmployeesByRow: empByRow,
        targetEmployees: fyBudEmps,
        aliases,
        convertFteToEquiv: !isTargetParityFy,
        newIds: true,
      });
      updatedRules = [
        ...updatedRules.filter((r) => String(r?.fyStartYm || "").trim() !== fyYm),
        ...mapped,
      ];
      const fyIndex = bridgeBudFyYms.indexOf(fyYm);
      if (fyIndex >= 0 && fyIndex < 3) {
        const startC = fyIndex === 0 ? 6 : fyIndex === 1 ? 21 : 36;
        const mColsSet = new Set(Array.from({ length: 12 }, (_, m) => String(startC + m)));
        for (const rk of Object.keys(prevBudRuleCells)) {
          const colStr = rk.includes(":") ? rk.split(":")[1] : "";
          if (mColsSet.has(colStr)) {
            delete prevBudRuleCells[rk];
            delete prevBudPrevRuleCells[rk];
          }
        }
      }
      budgetAppliedFys.push(fyYm);
      budRulesMutated = true;
    }

    if (budRulesMutated && budNb?.id) {
      const { error: budNbErr } = await supabase
        .from("pulse_nb_to_find")
        .update({
          budget_rollups: {
            ...prevBudRollups,
            salaryIncreaseRules: updatedRules,
            _salaryRuleCells: prevBudRuleCells,
            _prevSalaryRuleCells: prevBudPrevRuleCells,
          },
          updated_at: new Date().toISOString(),
        })
        .eq("id", budNb.id)
        .eq("client_id", sbCtx.clientId);
      if (budNbErr) throw new Error(`Failed updating Budget salary increase rules: ${budNbErr.message}`);
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
        deferComparisonRecompute: true,
      });
    }
  }

  scheduleWaitUntil_(
    () =>
      logPmaActivity({
        clientName: sbCtx.clientName || clientName || "Client",
        category: "SALARIES",
        userEmail: sessionUser?.email || "unknown",
        action: "UPDATE_LIVE_SALARY_INCREASE_RULES",
        summary: `Saved ${cleanedRules.length} planned live salary increase rule(s) for ${sbCtx.clientName || clientName || "Client"}`,
        details: `Updated live salary increase rules (${cleanedRules.length} rule(s))`,
      }).catch(() => {}),
    25
  );

  return {
    success: true,
    salaryIncreaseRules: cleanedRules,
    budgetAppliedFys,
    budgetSkippedLockedFys,
    budgetAutoSyncedFys,
  };
  });
}

/**
 * Previews pulling planned salary increase rules from Budget into live Salaries,
 * matching employees by normalized name and converting equiv-salary adjustments using live FTE.
 */
export async function previewPullBudgetSalaryIncreaseRules({
  masterSheetId = null,
  clientSheetId = null,
  clientName = "Client",
  fyStartYm = "",
  fyIdx = null,
}) {
  if (!clientSheetId && !masterSheetId) {
    throw new Error("clientSheetId or masterSheetId is required.");
  }

  const cleanTargetId = unwrapSheetId(
    extractSheetIdFromUrl(clientSheetId || masterSheetId) || clientSheetId || masterSheetId
  );
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanTargetId,
    clientName: clientName && clientName !== "Client" ? clientName : "",
  });
  if (!sbCtx?.clientId) {
    throw new Error("Client workspace could not be resolved.");
  }
  const supabase = getSupabaseAdmin();

  const [nbRes, budRes, empRes, tki] = await Promise.all([
    supabase
      .from("pulse_nb_to_find")
      .select("budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    supabase
      .from("pulse_budget_items")
      .select("id, sheet_row_num, fy_start_ym, name, equiv_salary, section")
      .eq("client_id", sbCtx.clientId)
      .eq("section", "salary")
      .range(0, 999),
    supabase
      .from("pulse_employees")
      .select("id, sheet_row_num, employee_name, fte_salary, fte, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .order("sheet_row_num", { ascending: true })
      .range(0, 999),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  if (nbRes.error) throw new Error(`Failed loading budget salary rules: ${nbRes.error.message}`);
  if (budRes.error) throw new Error(`Failed loading budget employees: ${budRes.error.message}`);
  if (empRes.error) throw new Error(`Failed loading live employees: ${empRes.error.message}`);

  const allBudSalaryItems = budRes.data || [];
  const allRawRules = Array.isArray(nbRes.data?.budget_rollups?.salaryIncreaseRules)
    ? nbRes.data.budget_rollups.salaryIncreaseRules
    : [];
  const perFyListsEnabled = isBudgetPerFyEnabled(allBudSalaryItems, nbRes.data?.budget_rollups);

  const budLookups = buildClientHeaderYmLookups({
    rollups: { _budgetRollups: nbRes.data?.budget_rollups || {} },
  });
  const cal = tki?.bridgeFyCalendar || (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: 3 }) : null);
  const budHdrRow = nbRes.data?.budget_rollups?.rows?.["0"] || {};
  const availableFys = [0, 1, 2].map((idx) => {
    const startCol = idx === 0 ? 6 : idx === 1 ? 21 : 36;
    const totalCol = idx === 0 ? 19 : idx === 1 ? 34 : 49;
    const ym =
      String(budLookups?.Budget?.colToYm?.get(startCol) || cal?.months?.[idx * 12]?.ym || "").trim();
    const hdrLabel = formatCleanFyLabel(budHdrRow[String(totalCol)] || "", "");
    const endYr = cal?.months?.[idx * 12 + 11]?.year ?? null;
    const label = hdrLabel || (endYr ? `FY${String(endYr).slice(-2)}` : `FY${idx + 1}`);
    const ruleCount = perFyListsEnabled
      ? filterSalaryIncreaseRulesForFy(allRawRules, ym, true).length
      : allRawRules.length;
    const employeeCount = allBudSalaryItems.filter((b) => {
      if (!String(b?.name || "").trim() && !(Number(b?.equiv_salary) > 0)) return false;
      if (!perFyListsEnabled) return true;
      return ym && String(b?.fy_start_ym || "").trim() === ym;
    }).length;
    return { fyIdx: idx, fyStartYm: ym, label, ruleCount, employeeCount };
  });

  const cleanRequestedYm = /^\d{4}-\d{2}$/.test(String(fyStartYm || "").trim())
    ? String(fyStartYm).trim()
    : "";
  const reqIdx = fyIdx !== null && fyIdx !== undefined && fyIdx !== "" ? parseInt(fyIdx, 10) : null;
  let selectedFyStartYm = "";
  if (perFyListsEnabled) {
    if (cleanRequestedYm && availableFys.some((f) => f.fyStartYm === cleanRequestedYm)) {
      selectedFyStartYm = cleanRequestedYm;
    } else if (Number.isInteger(reqIdx) && reqIdx >= 0 && reqIdx <= 2 && availableFys[reqIdx]?.fyStartYm) {
      selectedFyStartYm = availableFys[reqIdx].fyStartYm;
    } else {
      const firstWithRules = availableFys.find((f) => f.ruleCount > 0);
      selectedFyStartYm = firstWithRules?.fyStartYm || availableFys[0]?.fyStartYm || "";
    }
  } else {
    selectedFyStartYm = cleanRequestedYm || availableFys[0]?.fyStartYm || "";
  }

  const rawRules = perFyListsEnabled
    ? filterSalaryIncreaseRulesForFy(allRawRules, selectedFyStartYm, true)
    : allRawRules;
  const scopedBudItems = perFyListsEnabled
    ? allBudSalaryItems.filter((b) => String(b?.fy_start_ym || "").trim() === selectedFyStartYm)
    : allBudSalaryItems;

  const budById = new Map();
  const budByRow = new Map();
  for (const b of scopedBudItems) {
    if (b?.id) budById.set(String(b.id), b);
    const rn = Number(b?.sheet_row_num);
    if (Number.isInteger(rn)) budByRow.set(rn, b);
  }

  const liveByNormName = new Map();
  for (const e of empRes.data || []) {
    if (e?.raw_scalars?._isSystemCommissionRow) continue;
    const norm = normalizeBudgetCategoryName(e?.employee_name);
    if (norm && !liveByNormName.has(norm)) {
      liveByNormName.set(norm, e);
    }
  }

  const isSourceParityFy = isBudgetSalaryParityFy(selectedFyStartYm, {
    minFyStartYm: nbRes.data?.budget_rollups?.salaryParityMinFyStartYm,
    parityByFy: nbRes.data?.budget_rollups?.salaryParityByFy,
  });

  const sourceRules = rawRules.map((r, idx) => {
    const scope = String(r?.scope || "employee").trim().toLowerCase() === "all" ? "all" : "employee";
    const adjustmentType = String(r?.adjustmentType || "pct").trim().toLowerCase();
    const rawVal = Number(r?.value) || 0;
    const baseRule = {
      sourceRuleId: r?.id || `bud_rule_${idx}`,
      scope,
      adjustmentType,
      value: rawVal,
      originalValue: rawVal,
      effectiveDate: String(r?.effectiveDate || "").trim(),
      label: String(r?.label || "").trim(),
      enabled: r?.enabled !== false,
      canPull: true,
      reason: "",
      conversionNote: "",
      employeeId: null,
      sheetRow: null,
      employeeName: "",
      excludedEmployeeIds: [],
      excludedSheetRows: [],
      excludedEmployeeNames: [],
      unmatchedExclusions: [],
    };

    if (scope === "employee") {
      const budEmp =
        (r?.employeeId && budById.get(String(r.employeeId))) ||
        (Number.isInteger(Number(r?.sheetRow)) && budByRow.get(Number(r.sheetRow))) ||
        null;
      const srcName = String(budEmp?.name || r?.employeeName || "").trim();
      const liveMatch = srcName ? liveByNormName.get(normalizeBudgetCategoryName(srcName)) || null : null;
      if (!liveMatch) {
        return {
          ...baseRule,
          employeeName: srcName || "Unknown employee",
          canPull: false,
          reason: "Employee not found in live salaries",
        };
      }
      const fte = liveMatch.fte !== null && liveMatch.fte !== undefined && liveMatch.fte !== "" ? Number(liveMatch.fte) : 1;
      let convertedValue = rawVal;
      let conversionNote = "";
      if (!isSourceParityFy && (adjustmentType === "fixed" || adjustmentType === "target_salary") && Number.isFinite(fte) && fte > 0 && Math.abs(fte - 1) > 1e-6) {
        convertedValue = Math.round((rawVal / fte) * 100) / 100;
        conversionNote = `Converted from equiv salary using ${fte.toFixed(2)} FTE`;
      }
      return {
        ...baseRule,
        employeeId: liveMatch.id,
        sheetRow: liveMatch.sheet_row_num != null ? Number(liveMatch.sheet_row_num) : null,
        employeeName: String(liveMatch.employee_name || srcName).trim(),
        value: convertedValue,
        conversionNote,
      };
    }

    const exclIds = [];
    const exclRows = [];
    const exclNames = [];
    const unmatchedExcl = [];
    const seenExclNames = new Set();

    const tryMapExclusion = (budEmp, fallbackName = "") => {
      const nm = String(budEmp?.name || fallbackName || "").trim();
      if (!nm) return;
      const norm = normalizeBudgetCategoryName(nm);
      if (seenExclNames.has(norm)) return;
      seenExclNames.add(norm);
      const liveMatch = liveByNormName.get(norm) || null;
      if (liveMatch) {
        if (liveMatch.id) exclIds.push(liveMatch.id);
        if (liveMatch.sheet_row_num != null && Number.isInteger(Number(liveMatch.sheet_row_num))) {
          exclRows.push(Number(liveMatch.sheet_row_num));
        }
        exclNames.push(String(liveMatch.employee_name || nm).trim());
      } else {
        unmatchedExcl.push(nm);
      }
    };

    for (const eid of Array.isArray(r?.excludedEmployeeIds) ? r.excludedEmployeeIds : []) {
      tryMapExclusion(budById.get(String(eid)));
    }
    for (const sr of Array.isArray(r?.excludedSheetRows) ? r.excludedSheetRows : []) {
      tryMapExclusion(budByRow.get(Number(sr)));
    }
    for (const nm of Array.isArray(r?.excludedEmployeeNames) ? r.excludedEmployeeNames : []) {
      tryMapExclusion(null, nm);
    }

    return {
      ...baseRule,
      excludedEmployeeIds: [...new Set(exclIds)],
      excludedSheetRows: [...new Set(exclRows)],
      excludedEmployeeNames: exclNames,
      unmatchedExclusions: unmatchedExcl,
    };
  });

  return {
    success: true,
    perFyListsEnabled,
    availableFys,
    selectedFyStartYm,
    sourceRules,
    totalSourceCount: rawRules.length,
  };
}
