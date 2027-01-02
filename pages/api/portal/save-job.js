import { resolveZeroSafeDaysToPay, resolveZeroSafeDaysString } from "../../../utils/daysToPayHelpers.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, sanitizeFormulaInput, sanitizeJobSlice, isReadOnlySession } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { redisClient } from "../../../services/redisClient.js";
import { memoryCache, invalidatePmaClientCache } from "../../../services/cacheService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import {
  provisionRetainerChildRows_,
  createVariableRetainerSeries_,
  handleUpdateVariableRetainerBase,
  handleUpdateVariableRetainerMonth,
  handleSaveVariableRetainerSeries_,
  handleConvertJobToVariableRetainer,
  handleChangeRetainerMonthlyAmount,
  handleChangeRetainerSendDates,
  retDetectIntervalMonths,
  executeChangeRetainerEndDate,
  executeChangeRetainerStartDate,
} from "../../../services/retainers.js";
import { getToleranceValues } from "../../../services/sharedHelpers.js";
import {
  resolveMasterSheetIdForClient_,
  calculateRevenueSplit,
  generateAutoPlaceholderRef_,
  isAutoInvoicePlaceholderRef_,
  isAutoExpensePlaceholderId_,
} from "../../../services/workspaces.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { getJobExternalSheetLinks } from "../../../services/externalSheetLinksService.js";
import { resolveAuthoritativeJobAnchor, getClientRelationalJobsLookup, getRecentReconciledJobUuid } from "../../../services/relationalJobsService.js";
import { relinkNotesForJobChange } from "../../../services/pulseNotesService.js";
import { savePortalJobDirect } from "../../../services/relationalPortalJobsService.js";
import { loadTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";
import { canUserOverrideCrm } from "../../../utils/crmSyncPermissions.js";
import {
  detectJobFormulaConflicts_,
  buildFormulaOverrideWarningResponse,
} from "../../../services/formulaOverrideHelper.js";
import { buildJobNoteKey, buildJobNoteLabel } from "../../../utils/pulseNotesKeys.js";
import { normalizeEditableClientName, normalizeJobClientFieldsForSave } from "../../../utils/noClientNameHelpers.js";
import {
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  formatInvoiceRefForSheet,
  formatTextForSheetUserEntered,
  toSheetDateFormat,
  parseSheetDate,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  isJobCostingStyle,
  isJobCostingColJLikelihoodFormula,
  getJobCostingRowFormulasMap,
  buildJobRowClearAndRestorePlan,
  normalizeLikelihoodInput,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  isValidDateInputValue,
  validateDateRange,
  resolveEditableJobSheetMeta,
  isContiguousJobChildRow,
  evaluateVariableRetainerConversionEligibility,
  normalizeJobMoneyFieldsForSave,
  parseAccountingFloat,
  sanitizeInheritedPlaceholderDefaults,
  resolveDirectCostPlaceholderVat,
} from "../../../utils/helpers.js";

// Helper to convert 0-indexed column number to letters (e.g. 0 -> A, 27 -> AB)
function colToLetter(colIndex) {
  let temp, letter = "";
  let c = colIndex + 1;
  while (c > 0) {
    temp = (c - 1) % 26;
    letter = String.fromCharCode(65 + temp) + letter;
    c = Math.floor((c - temp - 1) / 26);
  }
  return letter;
}

const parseMoney = (val, thousandsSeparator = null) => {
  if (val === undefined || val === null || val === "") return "";
  const parsed = parseAccountingFloat(val, { stripPercent: false, strict: false, thousandsSeparator });
  if (parsed !== null) return parsed;
  const num = parseFloat(String(val).replace(/[£$€,\s]/g, ""));
  return isNaN(num) ? sanitizeFormulaInput(String(val), thousandsSeparator) : num;
};

const formatDate = (val) => {
  if (!val) return "";
  const formatted = toSheetDateFormat(val);
  if (formatted) return formatted;
  const str = String(val).trim();
  if (!str) return "";
  return sanitizeFormulaInput(str);
};

const parseNumber = (val, /** @type {string | number} */ defaultVal = "") => {
  if (val === undefined || val === null || val === "") return defaultVal;
  const num = parseFloat(String(val).replace(/[£$€,\s%]/g, ""));
  return isNaN(num) ? sanitizeFormulaInput(String(val)) : num;
};

const parseText = (val) => {
  if (val === undefined || val === null) return "";
  return sanitizeFormulaInput(String(val).trim());
};

const parseInvoiceStatus = (val) => {
  if (val === undefined || val === null) return "";
  const s = canonicalizeInvoiceStatus(val);
  if (s.toLowerCase() === "pending") return "";
  return sanitizeFormulaInput(s);
};

const parseExpenseStatus = (val) => {
  if (val === undefined || val === null) return "";
  const s = canonicalizeExpenseStatus(val);
  if (s.toLowerCase() === "pending") return "";
  return sanitizeFormulaInput(s);
};

/**
 * Finds the last row containing actual job data in cols 1-39 or invoice columns.
 */
async function findLastJobRow(sheets, spreadsheetId, sheetName, minRow = 1, cachedRowsRef = null) {
  const isConfirmed = sheetName === "Confirmed" || sheetName === "ConfCalcs";
  const invEndCol = isConfirmed ? "BJ" : "BH";
  const invSliceEnd = isConfirmed ? 62 : 60;
  let allRows = cachedRowsRef?.rows || null;
  if (!allRows) {
    const dataResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${sheetName}!A:${invEndCol}`,
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    allRows = dataResp.data?.values || [];
    if (cachedRowsRef) cachedRowsRef.rows = allRows;
  }
  let lastJobRow = minRow;
  for (let r = allRows.length - 1; r >= 0; r--) {
    const rowData = allRows[r] || [];
    const hasDataA = rowData.slice(0, 39).some((v) => v !== undefined && String(v).trim() !== "");
    const hasDataB = rowData.slice(41, invSliceEnd).some((v) => v !== undefined && String(v).trim() !== "");
    if (hasDataA || hasDataB) {
      lastJobRow = Math.max(lastJobRow, r + 1);
      break;
    }
  }
  return lastJobRow;
}

/**
 * Finds the second blank row after all job data and moves it directly after insertAfterRow.
 * Matches the original GAS findAndMoveBlankRow logic 1:1.
 */
async function findAndMoveBlankRow(sheets, spreadsheetId, sheetId, sheetName, insertAfterRow, cachedRowsRef = null) {
  const isConfirmed = sheetName === "Confirmed" || sheetName === "ConfCalcs";
  const invEndCol = isConfirmed ? "BJ" : "BH";
  const invSliceEnd = isConfirmed ? 62 : 60;
  let allRows = cachedRowsRef?.rows || null;
  if (!allRows) {
    const dataResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${sheetName}!A:${invEndCol}`,
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    allRows = dataResp.data?.values || [];
    if (cachedRowsRef) cachedRowsRef.rows = allRows;
  }
  let lastJobRow = insertAfterRow;
  for (let r = allRows.length - 1; r >= 0; r--) {
    const rowData = allRows[r] || [];
    const hasDataA = rowData.slice(0, 39).some((v) => v !== undefined && String(v).trim() !== "");
    const hasDataB = rowData.slice(41, invSliceEnd).some((v) => v !== undefined && String(v).trim() !== "");
    if (hasDataA || hasDataB) {
      lastJobRow = Math.max(lastJobRow, r + 1);
      break;
    }
  }

  // Find at least 2 blank rows after lastJobRow
  const blankRows = [];
  for (let r = lastJobRow + 1; r <= allRows.length + 50; r++) {
    const rowData = r <= allRows.length ? allRows[r - 1] || [] : [];
    const isBlankA = !rowData.slice(0, 39).some((v) => v !== undefined && String(v).trim() !== "");
    const isBlankB = !rowData.slice(41, invSliceEnd).some((v) => v !== undefined && String(v).trim() !== "");
    if (isBlankA && isBlankB) {
      blankRows.push(r);
      if (blankRows.length >= 2) break;
    }
  }

  if (blankRows.length < 2) {
    throw new Error(`Need at least 2 blank rows after job data. Found ${blankRows.length}`);
  }

  // Use the SECOND blank row (original GAS Step 4)
  const blankRowToMove = blankRows[1];
  const targetRow = insertAfterRow + 1;

  if (blankRowToMove === targetRow) {
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              updateDimensionProperties: {
                range: {
                  sheetId,
                  dimension: "ROWS",
                  startIndex: targetRow - 1,
                  endIndex: targetRow,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            },
          ],
        },
        _skipFormulaRecompute: true,
      })
    );
    return targetRow;
  }

  await withRetry(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            updateDimensionProperties: {
              range: {
                sheetId,
                dimension: "ROWS",
                startIndex: blankRowToMove - 1,
                endIndex: blankRowToMove,
              },
              properties: { hiddenByUser: false },
              fields: "hiddenByUser",
            },
          },
          {
            moveDimension: {
              source: {
                sheetId,
                dimension: "ROWS",
                startIndex: blankRowToMove - 1,
                endIndex: blankRowToMove,
              },
              destinationIndex: targetRow - 1,
            },
          },
        ],
      },
      _skipFormulaRecompute: true,
    })
  );

  // Update cachedRowsRef in memory to reflect moved row
  if (cachedRowsRef?.rows && Array.isArray(cachedRowsRef.rows)) {
    const movedRow = cachedRowsRef.rows.splice(blankRowToMove - 1, 1)[0] || [];
    cachedRowsRef.rows.splice(targetRow - 1, 0, movedRow);
  }

  return targetRow;
}

/**
 * Writes parent row values into rowArray preserving formulas in unmapped columns.
 */
function applyParentRowValues(rowArray, job, cols, invoiceSlots, expenseSlots, options = {}) {
  const { isJobCosting = false, sheetName = "Confirmed", rowNum = 2, canEnterFormulas = false, commissionsEnabled = false } = options;

  // Basic Info
  if (cols.client !== -1 && job.client !== undefined) rowArray[cols.client] = formatTextForSheetUserEntered(job.client);
  if (cols.jobName !== -1 && job.jobName !== undefined) rowArray[cols.jobName] = formatTextForSheetUserEntered(job.jobName);
  if (cols.projectCode !== -1 && job.projectCode !== undefined) rowArray[cols.projectCode] = formatTextForSheetUserEntered(job.projectCode);
  if (cols.lead !== -1 && job.lead !== undefined) rowArray[cols.lead] = parseText(job.lead);
  if (cols.dateConfirmed !== -1 && job.dateConfirmed !== undefined) rowArray[cols.dateConfirmed] = formatDate(job.dateConfirmed);
  if (cols.leadSource !== -1 && job.leadSource !== undefined) rowArray[cols.leadSource] = formatTextForSheetUserEntered(job.leadSource);
  if (cols.splitStr !== -1 && job.splitStr !== undefined) rowArray[cols.splitStr] = formatTextForSheetUserEntered(job.splitStr);
  if (cols.vat !== -1 && job.vat !== undefined) rowArray[cols.vat] = formatTextForSheetUserEntered(job.vat);
  if (cols.projectRetainer !== -1 && job.projectRetainer !== undefined) rowArray[cols.projectRetainer] = formatTextForSheetUserEntered(job.projectRetainer);
  if (cols.productLine !== -1 && job.productLine !== undefined) rowArray[cols.productLine] = formatTextForSheetUserEntered(job.productLine);

  const isRet = String(job.projectRetainer || "").trim().toLowerCase() === "retainer";
  const resolvedEndDate =
    job.noEndDate || isNoEndDateSentinel(job.endDate) || (isRet && !String(job.endDate || "").trim())
      ? NO_END_DATE_SHEET_VALUE
      : job.endDate !== undefined
        ? formatDate(job.endDate)
        : undefined;

  if (isJobCosting) {
    const revVal = job.revenue !== undefined ? job.revenue : job.jobRevenue;
    if (cols.revenue !== -1 && revVal !== undefined) rowArray[cols.revenue] = parseMoney(revVal);
    if (cols.startDate !== -1 && job.startDate !== undefined) rowArray[cols.startDate] = formatDate(job.startDate);
    if (cols.endDate !== -1 && resolvedEndDate !== undefined) rowArray[cols.endDate] = resolvedEndDate;
    if (cols.contractorCosts !== -1 && job.contractorCosts !== undefined) {
      const rawCc = String(job.contractorCosts ?? "").trim();
      if (rawCc === "") {
        rowArray[cols.contractorCosts] = `=M${rowNum}*KeyInfo!$D$13`;
      } else if (rawCc.startsWith("=")) {
        rowArray[cols.contractorCosts] = canEnterFormulas ? rawCc : sanitizeFormulaInput(rawCc);
      } else {
        rowArray[cols.contractorCosts] = parseMoney(rawCc);
      }
    }
    if (cols.externalCosts !== -1 && job.externalCosts !== undefined) {
      rowArray[cols.externalCosts] = parseMoney(job.externalCosts);
    }

    const fMap = getJobCostingRowFormulasMap(sheetName, rowNum, { commissionsEnabled });
    for (const [colStr, formula] of Object.entries(fMap)) {
      const c = Number(colStr);
      // Preserve custom contractorCosts value or formula in K (col 10) if one was set
      if (c === 10 && rowArray[10] !== "" && rowArray[10] !== undefined) continue;
      rowArray[c] = formula;
    }
  } else {
    if (cols.revenue !== -1 && job.revenue !== undefined) rowArray[cols.revenue] = parseMoney(job.revenue);
    if (cols.directCosts !== -1 && job.directCosts !== undefined) rowArray[cols.directCosts] = parseMoney(job.directCosts);
    if (cols.startDate !== -1 && job.startDate !== undefined) rowArray[cols.startDate] = formatDate(job.startDate);
    if (cols.endDate !== -1 && resolvedEndDate !== undefined) rowArray[cols.endDate] = resolvedEndDate;
  }

  // Recharged expenses (Confirmed only — Standard and JobCosting share Col R / idx 17)
  if (cols.rechargedExpenses !== -1 && job.rechargedExpenses !== undefined) {
    const rechVal = parseMoney(job.rechargedExpenses);
    rowArray[cols.rechargedExpenses] = rechVal === 0 ? "" : rechVal;
  }

  if (cols.likelihood !== -1 && job.likelihood !== undefined) {
    const normalizedLikel = normalizeLikelihoodInput(parseText(job.likelihood));
    if (isJobCosting && sheetName === "Pipeline" && isJobCostingColJLikelihoodFormula(rowArray[cols.likelihood])) {
      rowArray[9] = normalizedLikel;
      rowArray[cols.likelihood] = `=J${rowNum}`;
    } else if (!(typeof rowArray[cols.likelihood] === "string" && rowArray[cols.likelihood].startsWith("="))) {
      rowArray[cols.likelihood] = normalizedLikel;
    }
  }
  if (cols.prodTime !== -1 && job.prodTime !== undefined) rowArray[cols.prodTime] = parseNumber(job.prodTime);

  // Invoices (slots 1-3)
  for (let s = 1; s <= 3; s++) {
    const invMap = cols.inv[s - 1];
    const inv = invoiceSlots?.[s];
    if (inv) {
      if (invMap.amount !== -1) rowArray[invMap.amount] = parseMoney(inv.amount);
      if (invMap.ref !== -1) rowArray[invMap.ref] = formatInvoiceRefForSheet(inv.ref);
      if (invMap.sendDate !== -1) rowArray[invMap.sendDate] = formatDate(inv.sendDate);
      if (invMap.days !== -1) rowArray[invMap.days] = parseNumber(inv.days, 30);
      if (invMap.status !== -1) rowArray[invMap.status] = parseInvoiceStatus(inv.status);
      if (invMap.rechgd !== -1 && inv.ofWhichRechgd !== undefined) {
        const rv = parseMoney(inv.ofWhichRechgd);
        rowArray[invMap.rechgd] = rv === 0 ? "" : rv;
      }
      if (invMap.costMonth !== -1 && inv.costMonth !== undefined) {
        rowArray[invMap.costMonth] = parseText(inv.costMonth);
      }
      if (invMap.desc !== -1 && inv.desc !== undefined) rowArray[invMap.desc] = parseText(inv.desc);
    } else {
      if (invMap.amount !== -1) rowArray[invMap.amount] = "";
      if (invMap.ref !== -1) rowArray[invMap.ref] = "";
      if (invMap.sendDate !== -1) rowArray[invMap.sendDate] = "";
      if (invMap.days !== -1) rowArray[invMap.days] = "";
      if (invMap.status !== -1) rowArray[invMap.status] = "";
      if (invMap.rechgd !== -1) rowArray[invMap.rechgd] = "";
      if (invMap.costMonth !== -1) rowArray[invMap.costMonth] = "";
      if (invMap.desc !== -1) rowArray[invMap.desc] = "";
    }
  }

  // Direct Expenses (slots 1-3)
  for (let s = 1; s <= 3; s++) {
    const dirMap = cols.dir[s - 1];
    const exp = expenseSlots?.[s];
    if (exp) {
      if (dirMap.desc !== -1) rowArray[dirMap.desc] = formatTextForSheetUserEntered(exp.desc);
      if (dirMap.amount !== -1) rowArray[dirMap.amount] = parseMoney(exp.amount);
      if (dirMap.vat !== -1) rowArray[dirMap.vat] = formatTextForSheetUserEntered(exp.vat || "Yes");
      if (dirMap.recDate !== -1) rowArray[dirMap.recDate] = formatDate(exp.recDate);
      if (dirMap.days !== -1) rowArray[dirMap.days] = parseNumber(exp.days, 30);
      if (dirMap.status !== -1) rowArray[dirMap.status] = formatTextForSheetUserEntered(parseExpenseStatus(exp.status));
      if (dirMap.appId !== -1 && exp.appId !== undefined) rowArray[dirMap.appId] = formatTextForSheetUserEntered(exp.appId);
    } else {
      if (dirMap.desc !== -1) rowArray[dirMap.desc] = "";
      if (dirMap.amount !== -1) rowArray[dirMap.amount] = "";
      if (dirMap.vat !== -1) rowArray[dirMap.vat] = "";
      if (dirMap.recDate !== -1) rowArray[dirMap.recDate] = "";
      if (dirMap.days !== -1) rowArray[dirMap.days] = "";
      if (dirMap.status !== -1) rowArray[dirMap.status] = "";
      if (dirMap.appId !== -1) rowArray[dirMap.appId] = "";
    }
  }
}

/**
 * Writes child row values into rowArray.
 * Child rows inherit Client, Job Name, and VAT? from parent.
 * Revenue, Direct Costs, Dates, etc. are cleared.
 */
function applyChildRowValues(rowArray, job, cols, invoiceSlots, expenseSlots, options = {}) {
  const { isJobCosting = false, sheetName = "Confirmed", rowNum = 3, commissionsEnabled = false } = options;

  // Inherit Client, Job name, and VAT status from parent (critical for VAT & calculation formulas)
  if (cols.client !== -1 && job.client !== undefined) rowArray[cols.client] = formatTextForSheetUserEntered(job.client);
  if (cols.jobName !== -1 && job.jobName !== undefined) rowArray[cols.jobName] = formatTextForSheetUserEntered(job.jobName);
  if (cols.vat !== -1 && job.vat !== undefined) rowArray[cols.vat] = formatTextForSheetUserEntered(job.vat);

  // Clear non-inherited fields so child rows never have duplicate revenue, costs, dates, etc.
  if (cols.dateConfirmed !== -1) rowArray[cols.dateConfirmed] = "";
  if (cols.projectCode !== -1) rowArray[cols.projectCode] = "";
  if (cols.productLine !== -1) rowArray[cols.productLine] = "";
  if (cols.leadSource !== -1) rowArray[cols.leadSource] = "";
  if (cols.splitStr !== -1) rowArray[cols.splitStr] = "";
  if (cols.likelihood !== -1) rowArray[cols.likelihood] = "";

  if (cols.rechargedExpenses !== -1) rowArray[cols.rechargedExpenses] = "";

  if (isJobCosting) {
    for (const c of [5, 6, 7, 8, 9, 11, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 31, 32, 37, 38]) {
      rowArray[c] = "";
    }
    const fMap = getJobCostingRowFormulasMap(sheetName, rowNum, { commissionsEnabled });
    for (const [colStr, formula] of Object.entries(fMap)) {
      rowArray[Number(colStr)] = formula;
    }
  } else {
    if (cols.revenue !== -1) rowArray[cols.revenue] = "";
    if (cols.directCosts !== -1) rowArray[cols.directCosts] = "";
    if (cols.startDate !== -1) rowArray[cols.startDate] = "";
    if (cols.endDate !== -1) rowArray[cols.endDate] = "";
  }

  // Invoices (slots 1-3)
  for (let s = 1; s <= 3; s++) {
    const invMap = cols.inv[s - 1];
    const inv = invoiceSlots?.[s];
    if (inv) {
      if (invMap.amount !== -1) rowArray[invMap.amount] = parseMoney(inv.amount);
      if (invMap.ref !== -1) rowArray[invMap.ref] = formatInvoiceRefForSheet(inv.ref);
      if (invMap.sendDate !== -1) rowArray[invMap.sendDate] = formatDate(inv.sendDate);
      if (invMap.days !== -1) rowArray[invMap.days] = parseNumber(inv.days, 30);
      if (invMap.status !== -1) rowArray[invMap.status] = parseInvoiceStatus(inv.status);
      if (invMap.rechgd !== -1 && inv.ofWhichRechgd !== undefined) {
        const rv = parseMoney(inv.ofWhichRechgd);
        rowArray[invMap.rechgd] = rv === 0 ? "" : rv;
      }
      if (invMap.costMonth !== -1 && inv.costMonth !== undefined) {
        rowArray[invMap.costMonth] = parseText(inv.costMonth);
      }
      if (invMap.desc !== -1 && inv.desc !== undefined) rowArray[invMap.desc] = parseText(inv.desc);
    } else {
      if (invMap.amount !== -1) rowArray[invMap.amount] = "";
      if (invMap.ref !== -1) rowArray[invMap.ref] = "";
      if (invMap.sendDate !== -1) rowArray[invMap.sendDate] = "";
      if (invMap.days !== -1) rowArray[invMap.days] = "";
      if (invMap.status !== -1) rowArray[invMap.status] = "";
      if (invMap.rechgd !== -1) rowArray[invMap.rechgd] = "";
      if (invMap.costMonth !== -1) rowArray[invMap.costMonth] = "";
      if (invMap.desc !== -1) rowArray[invMap.desc] = "";
    }
  }

  // Direct Expenses (slots 1-3)
  for (let s = 1; s <= 3; s++) {
    const dirMap = cols.dir[s - 1];
    const exp = expenseSlots?.[s];
    if (exp) {
      if (dirMap.desc !== -1) rowArray[dirMap.desc] = formatTextForSheetUserEntered(exp.desc);
      if (dirMap.amount !== -1) rowArray[dirMap.amount] = parseMoney(exp.amount);
      if (dirMap.vat !== -1) rowArray[dirMap.vat] = formatTextForSheetUserEntered(exp.vat || "Yes");
      if (dirMap.recDate !== -1) rowArray[dirMap.recDate] = formatDate(exp.recDate);
      if (dirMap.days !== -1) rowArray[dirMap.days] = parseNumber(exp.days, 30);
      if (dirMap.status !== -1) rowArray[dirMap.status] = formatTextForSheetUserEntered(parseExpenseStatus(exp.status));
      if (dirMap.appId !== -1 && exp.appId !== undefined) rowArray[dirMap.appId] = formatTextForSheetUserEntered(exp.appId);
    } else {
      if (dirMap.desc !== -1) rowArray[dirMap.desc] = "";
      if (dirMap.amount !== -1) rowArray[dirMap.amount] = "";
      if (dirMap.vat !== -1) rowArray[dirMap.vat] = "";
      if (dirMap.recDate !== -1) rowArray[dirMap.recDate] = "";
      if (dirMap.days !== -1) rowArray[dirMap.days] = "";
      if (dirMap.status !== -1) rowArray[dirMap.status] = "";
      if (dirMap.appId !== -1) rowArray[dirMap.appId] = "";
    }
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  const rl = await checkRateLimit("portal-save-job", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  let {
    action: bodyAction,
    clientId: reqClientId = "",
    clientSheetId: rawClientSheetId = "",
    clientName,
    job,
    crmOverride = false,
    crmOverrideNote = "",
    confirmFormulaOverride = false,
  } = req.body || {};

  const isVarRetainerAction =
    bodyAction === "update_variable_retainer_base" ||
    bodyAction === "update_variable_retainer_month" ||
    bodyAction === "convert_job_to_variable_retainer";
  const isFixedRetainerModalAction =
    bodyAction === "change_retainer_monthly_amount" ||
    bodyAction === "change_retainer_send_dates" ||
    bodyAction === "update_fixed_retainer_period_direct_cost" ||
    bodyAction === "update_fixed_retainer_period_revenue";
  const isDelegatedRetainerAction = isVarRetainerAction || isFixedRetainerModalAction;

  if ((!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim()) || (!job && !isDelegatedRetainerAction)) {
    return res.status(400).json({ success: false, error: "clientId and job object are required" });
  }

  let didFlushImmediate = false;
  let flushClientName = "";
  try {
    const sheets = await getSheetsClient();

    const isPortalAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));

    // Universal Fail-Closed Authorization Guard: binds workspace identifier to tenant identity
    const auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets,
    });
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isPortalAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }
    const clientSheetId = auth.clientSheetId;
    const verifiedClientName = auth.clientName;
    flushClientName = verifiedClientName || "";
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const makeSafeVarRes_ = () =>
      isPortalAdmin
        ? res
        : {
          ...res,
          status(code) {
            res.status(code);
            return this;
          },
          json(payload) {
            if (payload && typeof payload === "object") {
              const sanitized = { ...payload };
              if (typeof sanitized.error === "string") sanitized.error = sanitizeSpreadsheetTerms(sanitized.error);
              if (typeof sanitized.message === "string") sanitized.message = sanitizeSpreadsheetTerms(sanitized.message);
              delete sanitized.newParentRowNum;
              delete sanitized.relabelledRows;
              delete sanitized.slotUpdates;
              return res.json(sanitized);
            }
            return res.json(payload);
          },
        };

    if (isDelegatedRetainerAction) {
      const bodyPayload = req.body || {};
      const mappedParentRowNum =
        bodyPayload.parentRowNum !== undefined && bodyPayload.parentRowNum !== null && bodyPayload.parentRowNum !== ""
          ? bodyPayload.parentRowNum
          : bodyPayload.rowNumber !== undefined && bodyPayload.rowNumber !== null && bodyPayload.rowNumber !== ""
            ? bodyPayload.rowNumber
            : undefined;
      const delegatedReq = {
        ...req,
        _liveSessionUser: sessionUser,
        sessionUser,
        body: {
          ...bodyPayload,
          ...(bodyPayload.client !== undefined ? { client: normalizeEditableClientName(bodyPayload.client) } : {}),
          ...(bodyPayload.expectedClient !== undefined ? { expectedClient: normalizeEditableClientName(bodyPayload.expectedClient) } : {}),
          ...(bodyPayload.originalClient !== undefined ? { originalClient: normalizeEditableClientName(bodyPayload.originalClient) } : {}),
          ...(mappedParentRowNum !== undefined ? { parentRowNum: mappedParentRowNum } : {}),
          clientSheetId,
          clientName: verifiedClientName || clientName || "",
          isAdmin: isPortalAdmin,
          ...(bodyAction === "convert_job_to_variable_retainer" ? { isPortal: true } : {}),
        },
      };
      const safeRes = makeSafeVarRes_();
      if (bodyAction === "change_retainer_send_dates") {
        return await handleChangeRetainerSendDates(delegatedReq, safeRes, sheets);
      }
      if (bodyAction === "update_fixed_retainer_period_direct_cost") {
        const {
          jobUuid: pJobUuid = null,
          retainerSeriesId: pSeriesId = null,
          retainerPeriodId: pPeriodId = null,
          periodIndex: pPeriodIdx = null,
          rowOffset: pRowOffset = null,
          periodYm: pPeriodYm = "",
          newPeriodDirectCosts: pNewDc,
          resetToBase: pResetToBase = false,
        } = bodyPayload;
        const { updateFixedRetainerPeriodDirectCostDirect } = await import("../../../services/relationalRetainersService.js");
        const directRes = await updateFixedRetainerPeriodDirectCostDirect({
          clientId: auth.clientId || null,
          clientSheetId,
          clientName: verifiedClientName || clientName || "",
          tabName: "Confirmed",
          jobUuid: pJobUuid || null,
          retainerSeriesId: pSeriesId || null,
          retainerPeriodId: pPeriodId || null,
          periodIndex: pPeriodIdx,
          rowOffset: pRowOffset,
          rowNum: mappedParentRowNum,
          periodYm: pPeriodYm,
          newPeriodDirectCosts: pNewDc,
          resetToBase: Boolean(pResetToBase),
          isSysAdmin: isPortalAdmin,
          userEmail: sessionUser?.email || "",
          sessionUser,
          bookingOptions: bodyPayload?.bookingOptions || req.body?.bookingOptions || null,
        });
        if (!directRes?.handled || !directRes?.success) {
          const rawErr = directRes?.error || "Failed to update period direct cost budget.";
          return res.status(directRes?.statusCode || 400).json({
            success: false,
            error: isPortalAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
          });
        }
        const logP1 = logPulseActivity(sheets, {
          clientName: verifiedClientName || directRes.clientName || "",
          category: "JOB",
          action: pResetToBase ? "RETAINER_PERIOD_DC_RESET" : "RETAINER_PERIOD_DC_UPDATED",
          summary: pResetToBase
            ? `Reset period direct cost budget (${directRes.periodYm || "period"}) to retainer monthly default`
            : `Updated period direct cost budget (${directRes.periodYm || "period"}) to £${Number(directRes.periodDirectCosts || 0).toFixed(2)}`,
          details: {
            jobUuid: directRes.jobUuid,
            retainerPeriodId: directRes.retainerPeriodId,
            periodYm: directRes.periodYm,
            periodDirectCosts: directRes.periodDirectCosts,
            resetToBase: Boolean(pResetToBase),
          },
          user: sessionUser?.name || sessionUser?.email || "",
        }).catch(() => {});
        if (process.env.VERCEL && typeof waitUntil === "function") {
          try { waitUntil(logP1); } catch {}
        } else {
          await logP1;
        }
        const { handled: _h, statusCode: _s, ...payload } = directRes;
        return res.status(200).json(isPortalAdmin ? payload : { ...payload, rowOffset: undefined });
      }
      if (bodyAction === "update_fixed_retainer_period_revenue") {
        const {
          jobUuid: pJobUuid = null,
          retainerSeriesId: pSeriesId = null,
          retainerPeriodId: pPeriodId = null,
          periodIndex: pPeriodIdx = null,
          rowOffset: pRowOffset = null,
          periodYm: pPeriodYm = "",
          newPeriodRevenue: pNewRev,
          resetToBase: pResetToBase = false,
        } = bodyPayload;
        const { updateFixedRetainerPeriodRevenueDirect } = await import("../../../services/relationalRetainersService.js");
        const directRes = await updateFixedRetainerPeriodRevenueDirect({
          clientId: auth.clientId || null,
          clientSheetId,
          clientName: verifiedClientName || clientName || "",
          tabName: "Confirmed",
          jobUuid: pJobUuid || null,
          retainerSeriesId: pSeriesId || null,
          retainerPeriodId: pPeriodId || null,
          periodIndex: pPeriodIdx,
          rowOffset: pRowOffset,
          rowNum: mappedParentRowNum,
          periodYm: pPeriodYm,
          newPeriodRevenue: pNewRev,
          resetToBase: Boolean(pResetToBase),
          isSysAdmin: isPortalAdmin,
          userEmail: sessionUser?.email || "",
          sessionUser,
          bookingOptions: bodyPayload?.bookingOptions || req.body?.bookingOptions || null,
        });
        if (!directRes?.handled || !directRes?.success) {
          const rawErr = directRes?.error || "Failed to update period retainer fee.";
          return res.status(directRes?.statusCode || 400).json({
            success: false,
            error: isPortalAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
          });
        }
        const logP2 = logPulseActivity(sheets, {
          clientName: verifiedClientName || directRes.clientName || "",
          category: "JOB",
          action: pResetToBase ? "RETAINER_PERIOD_REV_RESET" : "RETAINER_PERIOD_REV_UPDATED",
          summary: pResetToBase
            ? `Reset period retainer fee (${directRes.periodYm || "period"}) to monthly default`
            : `Updated period retainer fee (${directRes.periodYm || "period"}) to £${Number(directRes.periodRevenue || 0).toFixed(2)}`,
          details: {
            jobUuid: directRes.jobUuid,
            retainerPeriodId: directRes.retainerPeriodId,
            periodYm: directRes.periodYm,
            periodRevenue: directRes.periodRevenue,
            mode: directRes.mode || "in_place",
            resetToBase: Boolean(pResetToBase),
          },
          user: sessionUser?.name || sessionUser?.email || "",
        }).catch(() => {});
        if (process.env.VERCEL && typeof waitUntil === "function") {
          try { waitUntil(logP2); } catch {}
        } else {
          await logP2;
        }
        const { handled: _h, statusCode: _s, ...payload } = directRes;
        return res.status(200).json(isPortalAdmin ? payload : { ...payload, rowOffset: undefined });
      }
      if (bodyAction === "change_retainer_monthly_amount") {
        const canOverrideForAmt = canUserOverrideCrm(sessionUser) || isPortalAdmin;
        const allowCrmOverride = Boolean(canOverrideForAmt && crmOverride === true);
        const hasCrmCode = Boolean(String(bodyPayload.code || bodyPayload.projectCode || "").trim());
        if (hasCrmCode && !allowCrmOverride) {
          let crmTool = "None";
          let crmDrives = "NA";
          const tki = auth?.clientId ? await loadTenantKeyInfo(auth.clientId).catch(() => null) : null;
          if (tki) {
            crmTool = String(tki.crm_tool || "None").trim();
            crmDrives = String(tki.crm_drives || "NA").trim();
          } else {
            try {
              const kiResp = await withRetry(() =>
                sheets.spreadsheets.values.get({
                  spreadsheetId: clientSheetId,
                  range: "KeyInfo!Q8:Q9",
                  valueRenderOption: "FORMATTED_VALUE",
                })
              );
              const kiRows = kiResp.data?.values || [];
              if (kiRows[0]?.[0]) crmTool = String(kiRows[0][0]).trim();
              if (kiRows[1]?.[0]) crmDrives = String(kiRows[1][0]).trim();
            } catch (_) {
              if (redisClient?.isOpen && verifiedClientName) {
                try {
                  const normKey = String(verifiedClientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
                  const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
                  if (rawCfg) {
                    const parsed = JSON.parse(rawCfg);
                    if (parsed.crmTool) crmTool = parsed.crmTool;
                    if (parsed.crmDrives) crmDrives = parsed.crmDrives;
                  }
                } catch (_) {}
              }
            }
          }
          if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("confirmed", crmDrives)) {
            return res.status(400).json({
              success: false,
              error: `Cannot manually change the monthly fee on a CRM-driven retainer. Please update it directly in ${getCrmDisplayName(crmTool)} or use an authorized override.`,
            });
          }
        }
        return await handleChangeRetainerMonthlyAmount(delegatedReq, safeRes, sheets);
      }
      if (bodyAction === "convert_job_to_variable_retainer") {
        return await handleConvertJobToVariableRetainer(delegatedReq, safeRes, sheets);
      }
      if (bodyAction === "update_variable_retainer_base") {
        return await handleUpdateVariableRetainerBase(delegatedReq, safeRes, sheets);
      }
      return await handleUpdateVariableRetainerMonth(delegatedReq, safeRes, sheets);
    }

    // Server-side date validation across job dates, invoice sent dates, and expense received dates
    const isRetainerPayload = String(job?.projectRetainer || "").trim().toLowerCase() === "retainer";
    const allowNoEnd = Boolean(isRetainerPayload && (job?.noEndDate || isNoEndDateSentinel(job?.endDate)));
    if (job?.dateConfirmed !== undefined && String(job.dateConfirmed).trim() !== "" && !isValidDateInputValue(job.dateConfirmed, { allowEmpty: false })) {
      return res.status(400).json({ success: false, error: "Please enter a valid confirmation date." });
    }
    const rangeCheck = validateDateRange(job?.startDate, job?.endDate, {
      allowNoEndDate: allowNoEnd,
      requireStart: false,
      requireEnd: false,
    });
    if (!rangeCheck.valid) {
      return res.status(400).json({ success: false, error: rangeCheck.error || "Please enter valid start and end dates." });
    }
    if (Array.isArray(job?.invoices)) {
      if (job.invoices.length > 500) {
        return res.status(400).json({ success: false, error: "Too many invoice lines in a single job save (max 500)." });
      }
      for (let i = 0; i < job.invoices.length; i++) {
        const sd = job.invoices[i]?.sendDate;
        if (sd !== undefined && String(sd).trim() !== "" && !isValidDateInputValue(sd, { allowEmpty: false })) {
          return res.status(400).json({ success: false, error: `Please enter a valid sent date for invoice ${i + 1}.` });
        }
      }
    }
    if (Array.isArray(job?.directExpenses)) {
      if (job.directExpenses.length > 500) {
        return res.status(400).json({ success: false, error: "Too many direct expense lines in a single job save (max 500)." });
      }
      for (let i = 0; i < job.directExpenses.length; i++) {
        const rd = job.directExpenses[i]?.recDate;
        if (rd !== undefined && String(rd).trim() !== "" && !isValidDateInputValue(rd, { allowEmpty: false })) {
          return res.status(400).json({ success: false, error: `Please enter a valid received date for direct expense ${i + 1}.` });
        }
      }
    }
    if (job?.phasingSchedule !== undefined && job?.phasingSchedule !== null) {
      if (typeof job.phasingSchedule !== "object" || Array.isArray(job.phasingSchedule)) {
        return res.status(400).json({ success: false, error: "Invalid phasing schedule payload." });
      }
      if (Array.isArray(job.phasingSchedule.rows) && job.phasingSchedule.rows.length > 240) {
        return res.status(400).json({ success: false, error: "Schedule exceeds maximum of 240 months." });
      }
    }

    if (Boolean(job?.isVariableRetainerSeries)) {
      const delegatedVarReq = {
        ...req,
        body: {
          ...(req.body || {}),
          job: normalizeJobClientFieldsForSave(job),
          clientSheetId,
          clientName: verifiedClientName || clientName || "",
        },
      };
      return await handleSaveVariableRetainerSeries_(delegatedVarReq, makeSafeVarRes_(), sheets, {
        verifiedClientName,
        sessionUser,
      });
    }

    let tenantThousandsSeparator = null;
    if (auth?.clientId) {
      const tkiPortal = await loadTenantKeyInfo(auth.clientId).catch(() => null);
      if (tkiPortal?.thousands_separator) {
        tenantThousandsSeparator = tkiPortal.thousands_separator;
      } else if (String(tkiPortal?.currency_symbol || "").trim() === "€") {
        tenantThousandsSeparator = ".";
      }
    }
    const normalizedJob = normalizeJobClientFieldsForSave(normalizeJobMoneyFieldsForSave(job, tenantThousandsSeparator));
    if (normalizedJob && typeof normalizedJob === "object") {
      job = normalizedJob;
      if (req.body) req.body.job = normalizedJob;
    }

    const canEnterFormulasDirect = isPortalAdmin;
    const canOverrideCrm = canUserOverrideCrm(sessionUser);
    const crmOverrideDirect = Boolean((canOverrideCrm || isPortalAdmin) && crmOverride === true);
    const crmOverrideNoteDirect = String(crmOverrideNote || "").slice(0, 300);
    const confirmFormulaOverrideFlag = Boolean(confirmFormulaOverride);
    const closedMonthSpreadMode = String(req.body?.closedMonthSpreadMode || normalizedJob?.closedMonthSpreadMode || "").trim().toLowerCase();
    const directSaveRes = await savePortalJobDirect({
      clientSheetId,
      clientName: verifiedClientName || clientName || "",
      job: normalizedJob,
      canEnterFormulas: canEnterFormulasDirect,
      isAdmin: isPortalAdmin,
      canOverrideCrm,
      crmOverride: crmOverrideDirect,
      crmOverrideNote: crmOverrideNoteDirect,
      confirmFormulaOverride: confirmFormulaOverrideFlag,
      closedMonthSpreadMode,
      userEmail: sessionUser.email || "",
      userRole: sessionUser.role || (isPortalAdmin ? "Admin" : ""),
      sessionUser,
      bookingOptions: req.body?.bookingOptions || normalizedJob?.bookingOptions || null,
      deferComparisonRecompute: true,
    });
    if (directSaveRes?.handled) {
      const saveRes = /** @type {any} */ (directSaveRes);
      if (!saveRes.success) {
        const rawErr = saveRes.error || "Failed to save job";
        return res.status(saveRes.statusCode || 400).json({
          success: false,
          error: isPortalAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
          ...(saveRes.requiresFormulaOverride
            ? {
                requiresFormulaOverride: true,
                formulaConflicts: saveRes.formulaConflicts || [],
              }
            : {}),
          ...(saveRes.requiresClosedMonthChoice
            ? {
                requiresClosedMonthChoice: true,
                closedMonthImpact: saveRes.closedMonthImpact || null,
              }
            : {}),
        });
      }
      didFlushImmediate = true;
      if (!saveRes.didInvalidateCache) {
        await invalidatePmaClientCache(
          clientSheetId,
          saveRes.masterSheetId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });
      }
      const jobNameLog = job.jobName || "Untitled Job";
      logPulseActivity(sheets, {
        clientName: saveRes.clientName || verifiedClientName || clientName || "Client",
        category: "JOB",
        action: saveRes.isNewJob ? "JOB_CREATED" : "JOB_MODIFIED",
        summary: saveRes.isNewJob
          ? `Created new job: "${jobNameLog}" (${saveRes.sheetName})`
          : `Updated job: "${jobNameLog}" (${saveRes.sheetName})`,
        details: {
          jobName: jobNameLog,
          client: job.client,
          sheetName: saveRes.sheetName,
          revenue: job.revenue,
          isNewJob: saveRes.isNewJob,
          rowNumber: saveRes.rowNumber,
          childRows: (saveRes.childRowNumbers || []).length,
        },
        user: sessionUser.name || sessionUser.email,
      }).catch((logErr) => console.warn("⚠️ Failed to log job activity:", logErr.message));
      const { handled: _h, statusCode: _s, clientName: _cn, masterSheetId: _m, isNewJob: _inj, didInvalidateCache: _dic, ...savePayload } = saveRes;
      if (!isPortalAdmin) {
        const { rowNumber: _rn, childRowNumbers: _crn, createdRowNums: _cr, sheetName: _sn, ...safePayload } = savePayload;
        return res.status(200).json(safePayload);
      }
      return res.status(200).json(savePayload);
    }

    const incomingSplitStr = String(job.splitStr ?? job.unevenSplit ?? "").trim();
    if (incomingSplitStr.toLowerCase().startsWith("[split]")) {
      let splitAllowed = false;
      try {
        const kiSplitResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: clientSheetId,
            range: "KeyInfo!D16",
            valueRenderOption: "FORMATTED_VALUE",
          })
        );
        splitAllowed = String(kiSplitResp.data?.values?.[0]?.[0] || "").trim().toLowerCase() === "yes";
      } catch {
        splitAllowed = false;
      }
      if (!splitAllowed) {
        return res.status(400).json({
          success: false,
          error: "Uneven revenue splits are not enabled for this client.",
        });
      }
    }

    // 1. Determine target sheet name and sheet metadata (including rowGroups to avoid a second metadata fetch later)
    const rawLikelihoodStr = String(job.likelihood || "").trim();
    const parsedLikelihoodNum = parseFloat(rawLikelihoodStr.replace(/[%,\s]/g, ""));
    const isLikelihood100 = !isNaN(parsedLikelihoodNum) && (parsedLikelihoodNum >= 100 || (!rawLikelihoodStr.includes("%") && rawLikelihoodStr === "1"));
    const isTargetConfirmed = String(job.type || "").toLowerCase() === "confirmed" || isLikelihood100;

    let origId = String(job.id || "");
    const wasPipeline = origId.startsWith("pipeline");
    const wasConfirmed = origId.startsWith("confirmed");
    const isSheetChange = (wasPipeline && isTargetConfirmed) || (wasConfirmed && !isTargetConfirmed);
    const requestedStatus = isTargetConfirmed ? "confirmed" : "pipeline";
    const fallbackSheetName = isTargetConfirmed ? "Confirmed" : "Pipeline";
    const expectedSourceTab = isSheetChange ? (wasPipeline ? "Pipeline" : "Confirmed") : fallbackSheetName;

    const [metaResp, fallbackHeaderResp, initialRelationalAnchor] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: clientSheetId,
          fields: "sheets(properties.sheetId,properties.title,rowGroups)",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: `${fallbackSheetName}!1:1`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
      job.jobUuid && origId !== "new"
        ? resolveAuthoritativeJobAnchor({
          spreadsheetId: clientSheetId,
          clientName: verifiedClientName,
          jobUuid: job.jobUuid,
          expectedTabName: expectedSourceTab,
          fallbackRowNum: job.rowNumber,
        })
        : Promise.resolve(null),
    ]);

    const sheetMetaList = metaResp.data?.sheets || [];
    const targetSheetObj = resolveEditableJobSheetMeta(sheetMetaList, requestedStatus);
    if (!targetSheetObj) {
      throw new Error(`Sheet "${fallbackSheetName}" not found in spreadsheet.`);
    }
    const sheetName = targetSheetObj.properties.title;
    const sheetId = targetSheetObj.properties.sheetId;

    // 2. Read headers of target sheet (reuse prefetched Row 1 when tab name matches)
    const headerResp = sheetName === fallbackSheetName
      ? fallbackHeaderResp
      : await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: `${sheetName}!1:1`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      );

    const headers = (headerResp.data?.values?.[0] || []).map((h) =>
      String(h || "").toLowerCase().trim().replace(/\s+/g, " ")
    );

    const colMap = {};
    const cleanStr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const cleanColMap = {};
    headers.forEach((h, idx) => {
      if (h) {
        colMap[h] = idx;
        const c = cleanStr(h);
        if (c && cleanColMap[c] === undefined) cleanColMap[c] = idx;
      }
    });

    const getColIdx = (aliases, fallbackIdx = -1) => {
      const list = Array.isArray(aliases) ? aliases : [aliases];
      for (const alias of list) {
        const norm = alias.toLowerCase().trim().replace(/\s+/g, " ");
        if (colMap[norm] !== undefined) return colMap[norm];
        const cl = cleanStr(alias);
        if (cleanColMap[cl] !== undefined) return cleanColMap[cl];
      }
      return fallbackIdx;
    };

    const isJcCols = isJobCostingStyle({ headers: headerResp.data?.values?.[0] || [] });

    // Exact dictionary column mapping with standard schema fallback offsets
    const cols = {
      client: getColIdx(["client"], 0),
      jobName: getColIdx(["job name"], 1),
      projectCode: getColIdx(["project code"], 2),
      lead: getColIdx(["lead"], -1),
      dateConfirmed: getColIdx(["date conf", "date originally added to pipeline", "date confirmed", "date added"], 3),
      leadSource: getColIdx(["lead src", "lead source"], 4),
      contractorCosts: getColIdx(["contractor costs"], isJcCols ? 10 : -1),
      externalCosts: getColIdx(["external costs"], isJcCols ? 16 : -1),
      rechargedExpenses: isTargetConfirmed ? getColIdx(["recharged expenses (excl vat)", "rechgd exp", "recharged expenses"], 17) : -1,
      splitStr: getColIdx(["revunevensplit", "rev uneven split", "rev_uneven_split", "uneven split"], 30),
      revenue: getColIdx(["revenue (proj total / ongoing pm) - excl vat", "revenue"], 32),
      directCosts: getColIdx(["direct costs (proj total / ongoing pm) - excl vat", "direct costs"], 33),
      vat: getColIdx(["vat?"], 34),
      projectRetainer: getColIdx(["project / retainer", "project/retainer"], 35),
      productLine: getColIdx(["prod. line", "product line"], 36),
      startDate: getColIdx(["start date"], 37),
      endDate: getColIdx(["end date"], 38),
      likelihood: getColIdx(["% likel.", "% likelihood", "% likely", "likelihood"], 39),
      prodTime: getColIdx(["prod. time", "production time"], -1),

      inv: [
        {
          amount: getColIdx(["project invoice 1 / monthly retainer (excl vat)", "project invoice 1 / monthly retainer (excl. vat)", "project invoice 1", "inv 1 amount"], 41),
          ref: getColIdx(["inv 1 ref"], 42),
          sendDate: getColIdx(["inv 1 send date", "inv 1 date"], 43),
          days: getColIdx(["inv 1 days to pay", "inv 1 days"], 44),
          status: getColIdx(["inv 1 status"], 45),
          rechgd: isTargetConfirmed ? getColIdx(["inv 1 of which rechgd", "inv. 1 of which rechgd", "inv 1 recharged", "inv 1 rechgd"], 46) : -1,
          costMonth: isTargetConfirmed ? getColIdx(["inv 1 cost month", "inv. 1 cost month"], 47) : -1,
          desc: !isTargetConfirmed ? getColIdx(["inv 1 descr.", "inv 1 desc"], -1) : -1,
        },
        {
          amount: getColIdx(["project invoice 2 (excl vat)", "project invoice 2 (excl. vat)", "project invoice 2", "inv 2 amount"], 48),
          ref: getColIdx(["inv 2 ref"], 49),
          sendDate: getColIdx(["inv 2 send date", "inv 2 date"], 50),
          days: getColIdx(["inv 2 days to pay", "inv 2 days"], 51),
          status: getColIdx(["inv 2 status"], 52),
          rechgd: isTargetConfirmed ? getColIdx(["inv 2 of which rechgd", "inv. 2 of which rechgd", "inv 2 recharged", "inv 2 rechgd"], 53) : -1,
          costMonth: isTargetConfirmed ? getColIdx(["inv 2 cost month", "inv. 2 cost month"], 54) : -1,
          desc: !isTargetConfirmed ? getColIdx(["inv 2 descr.", "inv 2 desc"], -1) : -1,
        },
        {
          amount: getColIdx(["project invoice 3 (excl vat)", "project invoice 3 (excl. vat)", "project invoice 3", "inv 3 amount"], 55),
          ref: getColIdx(["inv 3 ref"], 56),
          sendDate: getColIdx(["inv 3 send date", "inv 3 date"], 57),
          days: getColIdx(["inv 3 days to pay", "inv 3 days"], 58),
          status: getColIdx(["inv 3 status"], 59),
          rechgd: isTargetConfirmed ? getColIdx(["inv 3 of which rechgd", "inv. 3 of which rechgd", "inv 3 recharged", "inv 3 rechgd"], 60) : -1,
          costMonth: isTargetConfirmed ? getColIdx(["inv 3 cost month", "inv. 3 cost month"], 61) : -1,
          desc: !isTargetConfirmed ? getColIdx(["inv 3 descr.", "inv 3 desc"], -1) : -1,
        },
      ],

      dir: [
        {
          desc: getColIdx(["direct inv 1 descr.", "direct inv 1 desc"], 75),
          amount: getColIdx(["direct inv 1 amt", "direct inv 1 amount"], 76),
          vat: getColIdx(["dir inv. 1 vat?", "dir inv 1 vat?", "direct inv 1 vat?"], 77),
          recDate: getColIdx(["direct inv 1 rec date", "dir inv. 1 rec date", "dir inv 1 rec date"], 78),
          days: getColIdx(["dir inv 1 days to pay", "dir inv. 1 days to pay", "dir inv 1 days"], 79),
          status: getColIdx(["dir inv 1 status"], 80),
          appId: getColIdx(["dir inv 1 app id", "dir inv. 1 app id"], 81),
        },
        {
          desc: getColIdx(["direct inv 2 descr.", "direct inv 2 desc"], 83),
          amount: getColIdx(["direct inv 2 amt", "direct inv 2 amount"], 84),
          vat: getColIdx(["dir inv. 2 vat?", "dir inv 2 vat?", "direct inv 2 vat?"], 85),
          recDate: getColIdx(["direct inv 2 rec date", "dir inv. 2 rec date", "dir inv 2 rec date"], 86),
          days: getColIdx(["dir inv 2 days to pay", "dir inv. 2 days to pay", "dir inv 2 days"], 87),
          status: getColIdx(["dir inv 2 status"], 88),
          appId: getColIdx(["dir inv 2 app id", "dir inv. 2 app id"], 89),
        },
        {
          desc: getColIdx(["direct inv 3 descr.", "direct inv 3 desc"], 91),
          amount: getColIdx(["direct inv 3 amt", "direct inv 3 amount"], 92),
          vat: getColIdx(["dir inv. 3 vat?", "dir inv 3 vat?", "direct inv 3 vat?"], 93),
          recDate: getColIdx(["direct inv 3 rec date", "dir inv. 3 rec date", "dir inv 3 rec date"], 94),
          days: getColIdx(["dir inv 3 days to pay", "dir inv. 3 days to pay", "dir inv 3 days"], 95),
          status: getColIdx(["dir inv 3 status"], 96),
          appId: getColIdx(["dir inv 3 app id", "dir inv. 3 app id"], 97),
        },
      ],
    };

    // 3. Determine if moving between sheets or if new job
    let relationalAnchor = initialRelationalAnchor;
    if (job.jobUuid && origId !== "new") {
      const actualExpectedSourceTab = isSheetChange ? (wasPipeline ? "Pipeline" : "Confirmed") : sheetName;
      if (!relationalAnchor || actualExpectedSourceTab !== expectedSourceTab) {
        relationalAnchor = await resolveAuthoritativeJobAnchor({
          spreadsheetId: clientSheetId,
          clientName: verifiedClientName,
          jobUuid: job.jobUuid,
          expectedTabName: actualExpectedSourceTab,
          fallbackRowNum: job.rowNumber,
        });
      }
      if (relationalAnchor?.resolved && relationalAnchor.rowNum) {
        job.rowNumber = relationalAnchor.rowNum;
        job.childRowNumbers = relationalAnchor.rowNums?.slice(1) || job.childRowNumbers;
        origId = `${actualExpectedSourceTab.toLowerCase()}-${relationalAnchor.rowNum}`;
      }
    }

    const isNewJob = origId === "new" || !job.rowNumber || isSheetChange;

    if (wasPipeline && isTargetConfirmed) {
      let code = String(job.projectCode || "").trim();
      const oldRow = parseInt(job.rowNumber, 10);
      if (!code && !isNaN(oldRow) && oldRow >= 2) {
        try {
          const pRowResp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: clientSheetId,
              range: `Pipeline!C${oldRow}`,
              valueRenderOption: "FORMATTED_VALUE",
            })
          );
          code = (pRowResp.data?.values?.[0]?.[0] || "").trim();
        } catch (e) { }
      }

      if (code) {
        let crmTool = "None";
        let crmDrives = "NA";
        try {
          const kiResp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: clientSheetId,
              range: "KeyInfo!Q8:Q9",
              valueRenderOption: "FORMATTED_VALUE",
            })
          );
          const kiRows = kiResp.data?.values || [];
          if (kiRows[0]?.[0]) crmTool = String(kiRows[0][0]).trim();
          if (kiRows[1]?.[0]) crmDrives = String(kiRows[1][0]).trim();
        } catch (kiErr) {
          if (redisClient?.isOpen && verifiedClientName) {
            try {
              const normKey = String(verifiedClientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
              const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
              if (rawCfg) {
                const parsed = JSON.parse(rawCfg);
                if (parsed.crmTool) crmTool = parsed.crmTool;
                if (parsed.crmDrives) crmDrives = parsed.crmDrives;
              }
            } catch (e) { }
          }
        }

        if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives) && !crmOverrideDirect) {
          return res.status(400).json({
            success: false,
            error: `Cannot manually promote a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
          });
        }
      }
    }

    let parentRow = parseInt(job.rowNumber, 10);
    const sanitizeContiguousChildren = (baseRow, rawChildren) => {
      if (isNaN(baseRow) || !Array.isArray(rawChildren)) return [];
      const sorted = rawChildren
        .map((n) => parseInt(n, 10))
        .filter((n) => !isNaN(n) && n > baseRow && n <= baseRow + 120)
        .sort((a, b) => a - b);
      const valid = [];
      for (let i = 0; i < sorted.length; i++) {
        if (sorted[i] === baseRow + 1 + i) valid.push(sorted[i]);
        else break;
      }
      return valid;
    };
    let existingChildRows = sanitizeContiguousChildren(parentRow, job.childRowNumbers);

    const isJobCosting = isJobCostingStyle({ headers });
    const deferredClearRanges = [];
    const deferredRestoreData = [];
    if (isSheetChange) {
      // Defer clearing old rows on the previous sheet until after all structural operations complete
      const oldSheetName = wasPipeline ? "Pipeline" : "Confirmed";
      const minOldRow = 2;
      const oldRow = parseInt(job.rowNumber, 10);
      if (!isNaN(oldRow) && oldRow >= minOldRow) {
        const verifiedOldChildren = [];
        if (existingChildRows.length > 0) {
          try {
            const oldEndCol = oldSheetName === "Confirmed" ? "BJ" : "BH";
            const oldInspectResp = await withRetry(() =>
              sheets.spreadsheets.values.get({
                spreadsheetId: clientSheetId,
                range: `${oldSheetName}!A${oldRow + 1}:${oldEndCol}${oldRow + existingChildRows.length}`,
                valueRenderOption: "FORMATTED_VALUE",
              })
            );
            const oldNextRows = oldInspectResp.data?.values || [];
            for (let i = 0; i < existingChildRows.length; i++) {
              const r = oldNextRows[i] || [];
              const rRev = (r[cols.revenue] || "").trim();
              const rDc = (r[cols.directCosts] || "").trim();
              const rRechRaw = oldSheetName === "Confirmed" ? String(r[17] || "").trim() : "";
              const rRech = (rRechRaw && Math.abs(parseFloat(rRechRaw.replace(/[£$€,\s]/g, "")) || 0) > 0.001) ? rRechRaw : "";
              if (rRev === "" && rDc === "" && rRech === "") verifiedOldChildren.push(oldRow + 1 + i);
              else break;
            }
          } catch (_) { }
        }
        const rowsToClear = [oldRow, ...verifiedOldChildren].filter((r) => r >= minOldRow);
        const clearPlan = buildJobRowClearAndRestorePlan({
          sheetName: oldSheetName,
          rowNums: rowsToClear,
          isJobCosting,
          includeCopiedCol: true,
        });
        deferredClearRanges.push(...clearPlan.clearRanges);
        deferredRestoreData.push(...clearPlan.restoreData);
      }
      // Target sheet will place this as a new job at first blank row
      existingChildRows = [];
    }

    const minTargetRow = 2;
    const cachedRowsRef = { rows: null };
    const preloadedFormulaRowsByRowNum = new Map();
    const maxCols = 96;
    let existingParentRow = [];

    if (isNewJob || isNaN(parentRow) || parentRow < minTargetRow) {
      const lastJobRow = await findLastJobRow(sheets, clientSheetId, sheetName, 1, cachedRowsRef);
      parentRow = Math.max(minTargetRow, lastJobRow + 1);
      existingChildRows = [];
      const parentRowResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: `${sheetName}!A${parentRow}:CR${parentRow}`,
          valueRenderOption: "FORMULA",
        })
      );
      existingParentRow = parentRowResp.data?.values?.[0] || [];
    } else {
      // Single combined read for existing parent row (FORMULA) + child row inspection window directly below parentRow
      try {
        const checkCount = Math.max(30, existingChildRows.length);
        const inspectResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: clientSheetId,
            range: `${sheetName}!A${parentRow}:CR${parentRow + checkCount}`,
            valueRenderOption: "FORMULA",
          })
        );
        const windowRows = inspectResp.data?.values || [];
        existingParentRow = windowRows[0] || [];
        for (let idx = 0; idx < windowRows.length; idx++) {
          preloadedFormulaRowsByRowNum.set(parentRow + idx, windowRows[idx] || []);
        }
        const nextRows = windowRows.slice(1);
        const explicitChildSet = new Set(existingChildRows);
        const verifiedChildren = [];
        for (let i = 0; i < nextRows.length; i++) {
          const r = nextRows[i] || [];
          const candidateRowNum = parentRow + 1 + i;
          const rRev = String(r[cols.revenue] ?? "").trim();
          const rDc = String(r[cols.directCosts] ?? "").trim();
          const isChildEmptyRevDc =
            isJobCosting
              ? (rRev === "" || rRev.startsWith("=")) && (rDc === "" || rDc.startsWith("="))
              : rRev === "" && rDc === "";
          const isMatched =
            (explicitChildSet.has(candidateRowNum) && isChildEmptyRevDc) ||
            isContiguousJobChildRow({
              row: r,
              candidateRowNum,
              parentClient: existingParentRow?.[cols.client] ?? job.client ?? "",
              parentJobName: existingParentRow?.[cols.jobName] ?? job.jobName ?? "",
              altParentClient: job.client ?? "",
              altParentJobName: job.jobName ?? "",
              isConfirmedTab: isTargetConfirmed,
              isJobCosting,
              anchorRowSet: explicitChildSet,
              cols,
            });
          if (isMatched) {
            verifiedChildren.push(candidateRowNum);
          } else {
            break;
          }
        }
        existingChildRows = verifiedChildren;
      } catch (e) {
        console.warn("Child row auto-detection warning:", e.message);
      }
    }

    // 4. INVOICE AND EXPENSE PACKING LOGIC (1:1 with Original App)
    const parseMoneyVal = (val) => parseFloat(String(val ?? "").replace(/[£$€,\s]/g, "")) || 0;
    const validInvoices = (job.invoices || []).filter(
      (inv) =>
        (inv.amount !== undefined && String(inv.amount).trim() !== "") ||
        (inv.ref !== undefined && String(inv.ref).trim() !== "") ||
        (inv.sendDate !== undefined && String(inv.sendDate).trim() !== "") ||
        (isTargetConfirmed && inv.ofWhichRechgd !== undefined && parseMoneyVal(inv.ofWhichRechgd) > 0)
    );

    const validExpenses = (job.directExpenses || []).filter(
      (exp) =>
        (exp.amount !== undefined && String(exp.amount).trim() !== "") ||
        (exp.desc !== undefined && String(exp.desc).trim() !== "") ||
        (exp.recDate !== undefined && String(exp.recDate).trim() !== "")
    );

    const isRetainer = String(job.projectRetainer || "").toLowerCase() === "retainer";
    const existingAeTag = !isNewJob && cols.splitStr !== -1 ? parseVariableRetainerTag(existingParentRow?.[cols.splitStr]) : null;
    const incomingAeTag = parseVariableRetainerTag(job.splitStr ?? job.unevenSplit);
    const isVarRetainer = Boolean(
      isRetainer &&
      (job.isVariableRetainer || String(job.retainerMode || "").toLowerCase() === "variable" || incomingAeTag || existingAeTag)
    );
    const isFixedRetainer = isRetainer && !isVarRetainer;

    // Creating a new Confirmed Variable Retainer (or promoting Pipeline -> Confirmed) provisions monthly series rows
    if (isTargetConfirmed && isVarRetainer && isNewJob) {
      if (isSheetChange) {
        const promoElig = evaluateVariableRetainerConversionEligibility({
          isPipeline: false,
          invoices: validInvoices,
          expenses: validExpenses,
          isAdmin: Boolean(sessionUser?.isAdmin),
        });
        if (!promoElig.eligible) {
          return res.status(400).json({
            success: false,
            error: sessionUser?.isAdmin ? promoElig.reason : sanitizeSpreadsheetTerms(promoElig.reason),
          });
        }
      }
      const promoEligForVals = isSheetChange
        ? evaluateVariableRetainerConversionEligibility({
            isPipeline: false,
            invoices: validInvoices,
            expenses: validExpenses,
            isAdmin: Boolean(sessionUser?.isAdmin),
          })
        : null;
      const seriesTag = incomingAeTag || existingAeTag;
      const baseRevVal = seriesTag?.baseRev ?? (parseMoneyVal(job.revenue) || 0);
      const baseDcVal = seriesTag?.baseDC ?? (parseMoneyVal(job.directCosts) || 0);
      const varRes = await createVariableRetainerSeries_(sheets, {
        clientSheetId,
        clientName: verifiedClientName || clientName || "",
        client: job.client || "",
        jobName: seriesTag?.seriesName || job.jobName || "",
        projectCode: job.projectCode || "",
        leadSource: job.leadSource || "",
        productLine: job.productLine || "",
        baseRevenue: baseRevVal,
        baseDirectCosts: baseDcVal,
        vat: job.vat || "Yes",
        startDate: formatDate(job.startDate),
        endDate: job.noEndDate ? NO_END_DATE_SHEET_VALUE : formatDate(job.endDate),
        noEndDate: Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate)),
        invoiceSendDay: job.invoiceSendDay ?? seriesTag?.sendDay ?? null,
        initialInvoices: isSheetChange ? promoEligForVals.realInvoices : validInvoices,
        initialExpenses: isSheetChange ? promoEligForVals.realExpenses : validExpenses,
        ...(isSheetChange && promoEligForVals?.actualMonthYm ? { initialActualsMonthYm: promoEligForVals.actualMonthYm } : {}),
        setDateConf: true,
      });
      if (!varRes.success) {
        const rawErr = varRes.error || "Failed to create variable retainer";
        return res.status(400).json({
          success: false,
          error: sessionUser.isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      if (deferredClearRanges.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.values.batchClear({ spreadsheetId: clientSheetId, _skipFormulaRecompute: true, requestBody: { ranges: deferredClearRanges } })
        );
        if (deferredRestoreData.length > 0) {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: clientSheetId,
              _skipFormulaRecompute: true,
              requestBody: { valueInputOption: "USER_ENTERED", data: deferredRestoreData },
            })
          );
        }
      }
      const saveVarMasterId = await resolveMasterSheetIdForClient_(sheets, clientSheetId, verifiedClientName || clientName || "").catch(() => null);
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName || clientName || "");
      didFlushImmediate = true;
      await invalidatePmaClientCache(clientSheetId, saveVarMasterId || null, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]).catch(() => { });
      return res.status(200).json({
        success: true,
        ...(isPortalAdmin ? { rowNumber: varRes.firstRowNum, sheetName, childRowNumbers: [], createdRowNums: varRes.createdRowNums } : {}),
        isVariableRetainer: true,
        backgroundProvisioning: false,
      });
    }

    // Pipeline Variable Retainer: ensure [VarRetainer] tag is written to Col AE
    if (!isTargetConfirmed && isVarRetainer && !incomingAeTag) {
      job.splitStr = formatVariableRetainerTag({
        seriesName: job.jobName || "",
        baseRev: parseMoneyVal(job.revenue) || 0,
        baseDC: parseMoneyVal(job.directCosts) || 0,
        endDate: formatDate(job.endDate) || NO_END_DATE_SHEET_VALUE,
        noEndDate: Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate)),
        sendDay: job.invoiceSendDay || 28,
      });
    } else if (isTargetConfirmed && isVarRetainer && existingAeTag) {
      // Preserve tag & update override flags if user edited revenue or directCosts on this month
      const editedRev = parseMoneyVal(job.revenue);
      const editedDc = parseMoneyVal(job.directCosts);
      job.splitStr = formatVariableRetainerTag({
        ...existingAeTag,
        overrideRev: existingAeTag.overrideRev || Math.abs(editedRev - existingAeTag.baseRev) > 0.005,
        overrideDc: existingAeTag.overrideDc || Math.abs(editedDc - existingAeTag.baseDC) > 0.005,
      });
    }

    // Automatic placeholder generation & adjustment (100% verbatim with services/workspaces.js)
    const isAutoInvItem = (inv) => isAutoInvoicePlaceholderRef_(inv?.ref);
    const isAutoExpItem = (exp) => {
      const id = String(exp?.appId || exp?.transactionId || "").trim();
      const desc = String(exp?.desc || "").trim();
      const st = String(exp?.status || "").trim().toLowerCase();
      const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st);
      return !isPaid && (isAutoExpensePlaceholderId_(id) || (!id && /^placeholder/i.test(desc)));
    };
    let cachedTols = null;
    const loadJobTolerances_ = async () => {
      if (cachedTols) return cachedTols;
      const masterId = await resolveMasterSheetIdForClient_(sheets, clientSheetId, verifiedClientName || clientName || "");
      cachedTols = masterId
        ? await getToleranceValues(sheets, masterId)
        : {
          invoiceLogicMode: "50-50",
          expenseLogicMode: "100 at start",
          retainerInvoiceDay: 28,
          retainerExpenseDay: 28,
          defaultDaysToPay: 30,
        };
      return cachedTols;
    };

    const inherited = sanitizeInheritedPlaceholderDefaults(job?.inheritedPlaceholderDefaults);
    const rawInvoiceFrequency = String(job?.invoiceFrequency || "").trim().toLowerCase();
    const hasQuarterlyPlaceholder = (Array.isArray(validInvoices) ? validInvoices : []).some((inv) =>
      /^PLACE-INV-QTR/i.test(String(inv?.ref || "").trim())
    );
    const resolvedInvoiceFrequency =
      rawInvoiceFrequency === "quarterly"
        ? "quarterly"
        : rawInvoiceFrequency === "monthly"
          ? "monthly"
          : hasQuarterlyPlaceholder
            ? "quarterly"
            : "monthly";

    if (!isRetainer) {
      const nonAutoInvoices = validInvoices.filter((inv) => !isAutoInvItem(inv));
      const existingAutoInvoices = validInvoices.filter((inv) => isAutoInvItem(inv));
      const nonAutoInvoicesTotal = nonAutoInvoices.reduce((sum, inv) => sum + Math.max(0, parseMoneyVal(inv.amount)), 0);
      const allocatedRechgdOnNonAuto = isTargetConfirmed
        ? nonAutoInvoices.reduce((sum, inv) => sum + Math.max(0, parseMoneyVal(inv.ofWhichRechgd)), 0)
        : 0;
      const jobRevNum = Math.max(0, parseMoneyVal(job.revenue ?? job.jobRevenue));
      const jobRechNum = isTargetConfirmed ? Math.max(0, parseMoneyVal(job.rechargedExpenses)) : 0;
      const effectiveBillable = Math.round((jobRevNum + jobRechNum) * 100) / 100;
      const remainingToInvoice = Math.max(0, Math.round((effectiveBillable - nonAutoInvoicesTotal) * 100) / 100);

      if (remainingToInvoice > 0.01) {
        const tols = await loadJobTolerances_();
        const startDate = (job.startDate && parseSheetDate(job.startDate)) || new Date();
        const endDate = (job.endDate && !isNoEndDateSentinel(job.endDate) && parseSheetDate(job.endDate)) || startDate;
        const remainingRechgdToAllocate = isTargetConfirmed
          ? Math.max(0, Math.min(remainingToInvoice, Math.round((jobRechNum - allocatedRechgdOnNonAuto) * 100) / 100))
          : 0;
        const remainingNonRechgd = Math.max(0, Math.round((remainingToInvoice - remainingRechgdToAllocate) * 100) / 100);
        const latestRealInvDate = nonAutoInvoices.reduce((maxDate, inv) => {
          const d = inv?.sendDate ? parseSheetDate(inv.sendDate) : null;
          return (d instanceof Date && !isNaN(d.getTime()) && (!maxDate || d.getTime() > maxDate.getTime())) ? d : maxDate;
        }, null);
        const allocations = remainingNonRechgd > 0
          ? calculateRevenueSplit(
            remainingNonRechgd,
            tols?.invoiceLogicMode || "50-50",
            startDate,
            endDate,
            tols?.retainerInvoiceDay || 28,
            nonAutoInvoices.length,
            latestRealInvDate
          )
          : [{ date: endDate || startDate, amt: 0 }];

        if (remainingRechgdToAllocate > 0 && allocations.length > 0) {
          allocations[allocations.length - 1].amt =
            Math.round(((allocations[allocations.length - 1].amt || 0) + remainingRechgdToAllocate) * 100) / 100;
        }

        const now = new Date();
        const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const targetFifth = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations.forEach((alloc) => {
          if (alloc.date instanceof Date && !isNaN(alloc.date.getTime()) && alloc.date < currentMonthStart) {
            alloc.date = targetFifth;
          }
        });

        const generatedAutoInvoices = allocations.map((alloc, k) => {
          const prevAuto = existingAutoInvoices[k] || null;
          const autoRef = prevAuto?.ref ? String(prevAuto.ref).trim() : generateAutoPlaceholderRef_("PLACE-INV");
          const parsedDays = parseInt(String(prevAuto?.days ?? "").replace(/[^\d-]/g, ""), 10);
          const effectiveDays = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365
            ? parsedDays
            : (inherited?.invoiceDaysToPay ?? resolveZeroSafeDaysToPay(tols?.defaultDaysToPay, 30));
          const isFinal = k === allocations.length - 1;
          const rechVal = isTargetConfirmed && isFinal && remainingRechgdToAllocate > 0
            ? String(remainingRechgdToAllocate)
            : "";
          const cmVal = isTargetConfirmed && isFinal && remainingRechgdToAllocate > 0 && prevAuto?.costMonth
            ? String(prevAuto.costMonth)
            : "";
          return {
            amount: String(alloc.amt),
            ref: autoRef,
            sendDate: toSheetDateFormat(alloc.date),
            days: String(effectiveDays),
            status: "",
            ...(isTargetConfirmed ? { ofWhichRechgd: rechVal, costMonth: cmVal } : {}),
          };
        });
        validInvoices.splice(0, validInvoices.length, ...nonAutoInvoices, ...generatedAutoInvoices);
      } else {
        validInvoices.splice(0, validInvoices.length, ...nonAutoInvoices);
      }

      const nonAutoExpenses = validExpenses.filter((exp) => !isAutoExpItem(exp));
      const existingAutoExpenses = validExpenses.filter((exp) => isAutoExpItem(exp));
      const nonAutoExpensesTotal = nonAutoExpenses.reduce((sum, exp) => sum + Math.max(0, parseMoneyVal(exp.amount)), 0);
      const effectiveBudget = Math.max(0, parseMoneyVal(job.directCosts));
      const remainingDC = Math.max(0, Math.round((effectiveBudget - nonAutoExpensesTotal) * 100) / 100);

      if (remainingDC > 0.01) {
        const tols = await loadJobTolerances_();
        const startDate = (job.startDate && parseSheetDate(job.startDate)) || new Date();
        const endDate = (job.endDate && !isNoEndDateSentinel(job.endDate) && parseSheetDate(job.endDate)) || startDate;
        const latestRealExpDate = nonAutoExpenses.reduce((maxDate, exp) => {
          const d = exp?.recDate ? parseSheetDate(exp.recDate) : null;
          return (d instanceof Date && !isNaN(d.getTime()) && (!maxDate || d.getTime() > maxDate.getTime())) ? d : maxDate;
        }, null);
        const allocations = calculateRevenueSplit(
          remainingDC,
          tols?.expenseLogicMode || "100 at start",
          startDate,
          endDate,
          tols?.retainerExpenseDay || 28,
          nonAutoExpenses.length,
          latestRealExpDate
        );

        const now = new Date();
        const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const targetFifth = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations.forEach((alloc) => {
          if (alloc.date instanceof Date && !isNaN(alloc.date.getTime()) && alloc.date < currentMonthStart) {
            alloc.date = targetFifth;
          }
        });

        const generatedAutoExpenses = allocations.map((alloc, k) => {
          const prevAuto = existingAutoExpenses[k] || null;
          const prevAutoId = String(prevAuto?.appId || prevAuto?.transactionId || "").trim();
          const autoId = prevAutoId && isAutoExpensePlaceholderId_(prevAutoId)
            ? prevAutoId
            : generateAutoPlaceholderRef_("PLACE-EXP");
          const parsedDays = parseInt(String(prevAuto?.days ?? "").replace(/[^\d-]/g, ""), 10);
          const effectiveDays = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365
            ? parsedDays
            : (inherited?.expenseDaysToPay ?? resolveZeroSafeDaysToPay(tols?.defaultDaysToPay, 30));
          const prevVat = prevAuto?.vat === "Yes" || prevAuto?.vat === "No" ? prevAuto.vat : "";
          const effectiveVat = resolveDirectCostPlaceholderVat({
            directCostVatOverride: prevVat || inherited?.directCostVat || "",
            defaultDirectCostVat: tols?.defaultDirectCostVat,
            jobVat: job.vat,
          });
          return {
            desc: prevAuto?.desc || "Placeholder Entry - Project Direct Cost",
            amount: String(alloc.amt),
            vat: effectiveVat,
            recDate: toSheetDateFormat(alloc.date),
            days: String(effectiveDays),
            status: "",
            appId: autoId,
          };
        });
        validExpenses.splice(0, validExpenses.length, ...nonAutoExpenses, ...generatedAutoExpenses);
      } else {
        validExpenses.splice(0, validExpenses.length, ...nonAutoExpenses);
      }
    } else if (!isTargetConfirmed) {
      // Pipeline Retainer: keep single monthly fee placeholder on parent slot 1 when no non-auto invoices exist
      const nonAutoInvoices = validInvoices.filter((inv) => !isAutoInvItem(inv));
      const existingAutoInvoices = validInvoices.filter((inv) => isAutoInvItem(inv));
      const nonAutoInvoicesTotal = nonAutoInvoices.reduce((sum, inv) => sum + Math.max(0, parseMoneyVal(inv.amount)), 0);
      const remainingToInvoice = Math.max(0, Math.round((Math.max(0, parseMoneyVal(job.revenue)) - nonAutoInvoicesTotal) * 100) / 100);

      if (nonAutoInvoices.length === 0 && remainingToInvoice > 0.01) {
        const tols = await loadJobTolerances_();
        const startDate = (job.startDate && parseSheetDate(job.startDate)) || new Date();
        const startMonthStart = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
        const now = new Date();
        const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const prevAuto = existingAutoInvoices[0] || null;
        const prevInvDate = prevAuto?.sendDate ? parseSheetDate(prevAuto.sendDate) : null;
        let propDate;
        if (inherited?.invoiceSendDay) {
          const maxDays = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate();
          propDate = new Date(startDate.getFullYear(), startDate.getMonth(), Math.min(inherited.invoiceSendDay, maxDays));
        } else if (
          prevInvDate instanceof Date &&
          !isNaN(prevInvDate.getTime()) &&
          prevInvDate >= startMonthStart &&
          prevInvDate >= currentMonthStart
        ) {
          propDate = prevInvDate;
        } else if (isNewJob) {
          const defaultInvDay = parseInt(tols?.retainerInvoiceDay, 10) > 0 ? parseInt(tols.retainerInvoiceDay, 10) : 28;
          const maxDays = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate();
          propDate = new Date(startDate.getFullYear(), startDate.getMonth(), Math.min(defaultInvDay, maxDays));
        } else {
          propDate = new Date(startDate.getTime());
        }
        if (propDate < currentMonthStart) {
          propDate = new Date(now.getFullYear(), now.getMonth(), 5);
        }
        const prevAutoRef = prevAuto?.ref ? String(prevAuto.ref).trim() : "";
        const isPrevAutoQtr = /^PLACE-INV-QTR/i.test(prevAutoRef);
        const autoRef =
          resolvedInvoiceFrequency === "quarterly"
            ? (isPrevAutoQtr ? prevAutoRef : generateAutoPlaceholderRef_("PLACE-INV-QTR"))
            : (prevAutoRef && !isPrevAutoQtr ? prevAutoRef : generateAutoPlaceholderRef_("PLACE-INV"));
        const parsedDays = parseInt(String(prevAuto?.days ?? "").replace(/[^\d-]/g, ""), 10);
        const effectiveDays = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365
          ? parsedDays
          : (inherited?.invoiceDaysToPay ?? resolveZeroSafeDaysToPay(tols?.defaultDaysToPay, 30));
        validInvoices.splice(0, validInvoices.length, {
          amount: String(remainingToInvoice),
          ref: autoRef,
          sendDate: toSheetDateFormat(propDate),
          days: String(effectiveDays),
          status: "",
        });
      } else if (remainingToInvoice <= 0.01 && existingAutoInvoices.length > 0) {
        validInvoices.splice(0, validInvoices.length, ...nonAutoInvoices);
      }

      // Pipeline Fixed Retainer direct costs: keep single recurring monthly placeholder when no non-auto expenses exist
      const nonAutoExpenses = validExpenses.filter((exp) => !isAutoExpItem(exp));
      const existingAutoExpenses = validExpenses.filter((exp) => isAutoExpItem(exp));
      const nonAutoExpensesTotal = nonAutoExpenses.reduce((sum, exp) => sum + Math.max(0, parseMoneyVal(exp.amount)), 0);
      const effectiveBudget = Math.max(0, parseMoneyVal(job.directCosts));
      const remainingDC = Math.max(0, Math.round((effectiveBudget - nonAutoExpensesTotal) * 100) / 100);
      if (nonAutoExpenses.length === 0 && remainingDC > 0.01) {
        const tols = await loadJobTolerances_();
        const startDate = (job.startDate && parseSheetDate(job.startDate)) || new Date();
        const startMonthStart = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
        const now = new Date();
        const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const prevAuto = existingAutoExpenses[0] || null;
        const prevExpDate = prevAuto?.recDate ? parseSheetDate(prevAuto.recDate) : null;
        let expDate;
        if (inherited?.expenseRecDay) {
          const maxDays = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate();
          expDate = new Date(startDate.getFullYear(), startDate.getMonth(), Math.min(inherited.expenseRecDay, maxDays));
        } else if (
          prevExpDate instanceof Date &&
          !isNaN(prevExpDate.getTime()) &&
          prevExpDate >= startMonthStart &&
          prevExpDate >= currentMonthStart
        ) {
          expDate = prevExpDate;
        } else {
          const defaultExpDay = parseInt(tols?.retainerExpenseDay, 10) > 0 ? parseInt(tols.retainerExpenseDay, 10) : 28;
          const maxDays = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate();
          expDate = new Date(startDate.getFullYear(), startDate.getMonth(), Math.min(defaultExpDay, maxDays));
        }
        if (expDate < currentMonthStart) {
          expDate = new Date(now.getFullYear(), now.getMonth(), 5);
        }
        const prevAutoId = String(prevAuto?.appId || prevAuto?.transactionId || "").trim();
        const autoId = prevAutoId && isAutoExpensePlaceholderId_(prevAutoId)
          ? prevAutoId
          : generateAutoPlaceholderRef_("PLACE-EXP");
        const parsedDays = parseInt(String(prevAuto?.days ?? "").replace(/[^\d-]/g, ""), 10);
        const effectiveDays = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365
          ? parsedDays
          : (inherited?.expenseDaysToPay ?? resolveZeroSafeDaysToPay(tols?.defaultDaysToPay, 30));
        const prevVat = prevAuto?.vat === "Yes" || prevAuto?.vat === "No" ? prevAuto.vat : "";
        const effectiveVat = resolveDirectCostPlaceholderVat({
          directCostVatOverride: (isNewJob ? inherited?.directCostVat : "") || prevVat || inherited?.directCostVat || "",
          defaultDirectCostVat: tols?.defaultDirectCostVat,
          jobVat: job.vat,
        });
        validExpenses.splice(0, validExpenses.length, {
          desc: prevAuto?.desc || "Placeholder Entry - Retainer Direct Cost",
          amount: String(remainingDC),
          vat: effectiveVat,
          recDate: toSheetDateFormat(expDate),
          days: String(effectiveDays),
          status: "",
          appId: autoId,
        });
      } else if (remainingDC <= 0.01 && existingAutoExpenses.length > 0) {
        validExpenses.splice(0, validExpenses.length, ...nonAutoExpenses);
      }
    }

    // Canonical slot ordering for non-fixed-retainer jobs: [Real -> Manual placeholder -> Auto placeholder]
    if (!isFixedRetainer) {
      const invTier = (inv) => {
        const ref = String(inv?.ref || "").trim();
        const isAuto = ref !== "" && /^(PLACE|MANUAL-INV|UNRECON-GAP)/i.test(ref);
        if (ref && !isAuto && !isPlaceholderInvoice(ref, inv?.status)) return 0;
        if (!isAuto) return 1;
        return 2;
      };
      const expTier = (exp) => {
        const id = String(exp?.appId || exp?.transactionId || "").trim();
        const st = String(exp?.status || "").trim().toLowerCase();
        const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st);
        const isAuto = !isPaid && (/^(PLACE-EXP|PLACE-GAP|MANUAL-ENTRY|MANUAL-GAP|UNRECON-GAP)/i.test(id) || (!id && /^placeholder/i.test(String(exp?.desc || "").trim())));
        if ((id && !isAuto && !isPlaceholderExpense(id, exp?.desc, exp?.status)) || isPaid) return 0;
        if (!isAuto) return 1;
        return 2;
      };
      validInvoices.sort((a, b) => invTier(a) - invTier(b));
      validExpenses.sort((a, b) => expTier(a) - expTier(b));
    }
    const wasPreviouslyFixedRetainer =
      !isNewJob &&
      cols.projectRetainer !== -1 &&
      String(existingParentRow[cols.projectRetainer] || "")
        .trim()
        .toLowerCase()
        .includes("retainer") &&
      !existingAeTag;
    const hasExplicitInvFreq = rawInvoiceFrequency === "quarterly" || rawInvoiceFrequency === "monthly";
    let didFixedRetainerCadenceChange = false;
    if (
      isTargetConfirmed &&
      isFixedRetainer &&
      !isNewJob &&
      wasPreviouslyFixedRetainer &&
      existingChildRows.length > 0 &&
      hasExplicitInvFreq
    ) {
      const existingRetDates = validInvoices
        .map((inv) => (inv?.sendDate ? parseSheetDate(inv.sendDate) : null))
        .filter(Boolean);
      const currentRetInterval = retDetectIntervalMonths(existingRetDates, "") || 1;
      const targetRetInterval = resolvedInvoiceFrequency === "quarterly" ? 3 : 1;
      if (currentRetInterval !== targetRetInterval) {
        const hasRealRetInv = validInvoices.some((inv) => {
          const r = String(inv?.ref || "").trim();
          const st = String(inv?.status || "").trim().toLowerCase();
          return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
        });
        if (hasRealRetInv) {
          return res.status(400).json({
            success: false,
            error: "Cannot change invoicing frequency after real invoices have been recorded on this retainer.",
          });
        }
        didFixedRetainerCadenceChange = true;
      }
    }
    const shouldProvisionRetainerSchedule =
      isTargetConfirmed &&
      isFixedRetainer &&
      (isNewJob || !wasPreviouslyFixedRetainer || existingChildRows.length === 0 || didFixedRetainerCadenceChange);

    if (isTargetConfirmed && !shouldProvisionRetainerSchedule && validInvoices.length > 0) {
      const totalJobRechgd = parseMoneyVal(job.rechargedExpenses);
      const sumInvRechgd = validInvoices.reduce((sum, inv) => sum + parseMoneyVal(inv.ofWhichRechgd), 0);
      if ((totalJobRechgd > 0.005 || sumInvRechgd > 0.005) && Math.abs(sumInvRechgd - totalJobRechgd) > 0.01) {
        return res.status(400).json({
          success: false,
          error: `Recharged expenses attached to invoices (£${sumInvRechgd.toFixed(2)}) must equal the job's recharged expenses total (£${totalJobRechgd.toFixed(2)}).`,
        });
      }
    }

    const parentInvoices = {};
    const childInvoices = [];

    const prevStartStr =
      existingParentRow.length > 0 && cols.startDate !== -1
        ? toSheetDateFormat(existingParentRow[cols.startDate])
        : "";
    const prevEndRaw = existingParentRow.length > 0 && cols.endDate !== -1 ? existingParentRow[cols.endDate] : "";
    const prevEndStr = isNoEndDateSentinel(prevEndRaw) ? NO_END_DATE_SHEET_VALUE : toSheetDateFormat(prevEndRaw);
    const prevRevNum =
      existingParentRow.length > 0 && cols.revenue !== -1
        ? parseMoneyVal(existingParentRow[cols.revenue])
        : 0;
    const nextStartStr = toSheetDateFormat(job.startDate);
    const nextEndStr =
      job.noEndDate || isNoEndDateSentinel(job.endDate)
        ? NO_END_DATE_SHEET_VALUE
        : toSheetDateFormat(job.endDate);
    const nextRevNum = parseMoneyVal(job.revenue);
    const isEditingExistingConfirmedRetainer =
      isTargetConfirmed && isFixedRetainer && !isNewJob && wasPreviouslyFixedRetainer && existingChildRows.length > 0;
    const didPortalRetainerStartChange =
      isEditingExistingConfirmedRetainer && Boolean(nextStartStr && prevStartStr && nextStartStr !== prevStartStr);
    const didPortalRetainerEndChange =
      isEditingExistingConfirmedRetainer && Boolean(nextEndStr && prevEndStr && nextEndStr !== prevEndStr);
    const didPortalRetainerRevChange =
      isEditingExistingConfirmedRetainer && nextRevNum > 0 && Math.abs(nextRevNum - prevRevNum) > 0.005;
    const willSyncPortalRetainerSchedule = didPortalRetainerStartChange || didPortalRetainerEndChange;

    if (shouldProvisionRetainerSchedule) {
      // Confirmed Retainers being created, promoted, or converted from Project have their
      // child rows and scheduled monthly invoices provisioned in the background.
      // Parent row invoice slots remain empty.
    } else if (isFixedRetainer) {
      if (didPortalRetainerRevChange && !didPortalRetainerStartChange && validInvoices.length > 0) {
        const portalRetDates = validInvoices
          .map((inv) => (inv?.sendDate ? parseSheetDate(inv.sendDate) : null))
          .filter(Boolean);
        const portalInterval = retDetectIntervalMonths(portalRetDates, job.projectRetainer) || 1;
        const oldExpectedPerInv = prevRevNum * portalInterval;
        const newPerInv = nextRevNum * portalInterval;
        validInvoices.forEach((inv) => {
          const ref = String(inv?.ref || "").trim();
          const st = String(inv?.status || "").trim().toLowerCase();
          if ((!ref || isPlaceholderInvoice(ref, st)) && !st.includes("sent") && !st.includes("paid")) {
            const curAmt = parseMoneyVal(inv?.amount);
            const rechAmt = parseMoneyVal(inv?.ofWhichRechgd);
            if (curAmt > 0 && Math.abs(curAmt - (oldExpectedPerInv + rechAmt)) <= 0.02) {
              inv.amount = String(Math.round((newPerInv + rechAmt) * 100) / 100);
            }
          }
        });
      }
      if (validInvoices.length === 1) {
        // Retainer with 1 invoice (e.g. Pipeline retainer): sits on parent row slot 1; slots 2 & 3 empty
        parentInvoices[1] = validInvoices[0];
      } else if (validInvoices.length > 1) {
        // Retainer with 2+ invoices: parent row slots 1, 2, 3 cleared; each invoice on its own child row slot 1
        validInvoices.forEach((inv, i) => {
          childInvoices[i] = { 1: inv };
        });
      }
    } else {
      // Project invoices: 1-3 on parent row, 4+ on child rows cycling slots 1-3
      validInvoices.forEach((inv, i) => {
        if (i < 3) {
          parentInvoices[i + 1] = inv;
        } else {
          const childIdx = Math.floor((i - 3) / 3);
          const slot = ((i - 3) % 3) + 1;
          if (!childInvoices[childIdx]) childInvoices[childIdx] = {};
          childInvoices[childIdx][slot] = inv;
        }
      });
    }

    // If a Confirmed/Fixed retainer has >3 expenses, it must use child rows; keep parent row empty
    if (isFixedRetainer && !shouldProvisionRetainerSchedule && childInvoices.length === 0 && validExpenses.length > 3 && parentInvoices[1]) {
      childInvoices[0] = { 1: parentInvoices[1] };
      delete parentInvoices[1];
    }

    // Direct Expenses:
    // - Multi-row Fixed Retainers NEVER store expenses on the parent row; match each expense
    //   to its monthly child row (by recDate month vs child row invoice month), cycling slots 1-3.
    // - Projects, Variable Retainers, and single-row retainers: 1-3 on parent row, 4+ on child rows.
    const parentExpenses = {};
    const childExpenses = [];
    const isMultiRowFixedRetainer =
      isFixedRetainer &&
      (childInvoices.length > 0 || (isTargetConfirmed && existingChildRows.length > 0) || validExpenses.length > 3);

    if (shouldProvisionRetainerSchedule) {
      // Expenses will be migrated onto provisioned child rows by provisionRetainerChildRows_
    } else if (isMultiRowFixedRetainer) {
      const baseChildCount = Math.max(childInvoices.length, existingChildRows.length, 1);
      const childMonthYms = [];
      const childSlotCounts = [];
      const inv1SendCol = cols.inv?.[0]?.sendDate ?? 43;

      for (let k = 0; k < baseChildCount; k++) {
        let rawInvDate = childInvoices[k]?.[1]?.sendDate || "";
        if (!rawInvDate && existingChildRows[k]) {
          rawInvDate = preloadedFormulaRowsByRowNum.get(existingChildRows[k])?.[inv1SendCol] || "";
        }
        const parsedInvDate = rawInvDate ? parseSheetDate(rawInvDate) : null;
        childMonthYms.push(parsedInvDate ? parsedInvDate.getFullYear() * 12 + parsedInvDate.getMonth() : null);
        childSlotCounts.push(0);
        childExpenses[k] = {};
      }

      for (const exp of validExpenses) {
        const parsedExpDate = exp.recDate ? parseSheetDate(exp.recDate) : null;
        const expYm = parsedExpDate ? parsedExpDate.getFullYear() * 12 + parsedExpDate.getMonth() : null;

        let targetChildIdx = -1;
        // Priority 0: honor explicit billing period offset so rolled-forward placeholder dates stay on their own period
        const explicitOff = Number(exp?.rowOffset);
        if (Number.isInteger(explicitOff) && explicitOff >= 1 && explicitOff <= childExpenses.length && childSlotCounts[explicitOff - 1] < 3) {
          targetChildIdx = explicitOff - 1;
        }
        // Priority 1: exact month match with open slot (< 3)
        if (targetChildIdx === -1 && expYm !== null) {
          targetChildIdx = childMonthYms.findIndex((ym, idx) => ym === expYm && childSlotCounts[idx] < 3);
        }
        // Priority 2: nearest month child row with open slot (< 3)
        if (targetChildIdx === -1 && expYm !== null) {
          let bestDist = Infinity;
          for (let idx = 0; idx < childMonthYms.length; idx++) {
            if (childSlotCounts[idx] >= 3 || childMonthYms[idx] === null) continue;
            const dist = Math.abs(childMonthYms[idx] - expYm);
            if (dist < bestDist) {
              bestDist = dist;
              targetChildIdx = idx;
            }
          }
        }
        // Priority 3: first existing child row with an open slot (< 3)
        if (targetChildIdx === -1) {
          targetChildIdx = childSlotCounts.findIndex((cnt) => cnt < 3);
        }
        // Priority 4: overflow to a new child row if all existing child rows are full
        if (targetChildIdx === -1) {
          targetChildIdx = childExpenses.length;
          childMonthYms.push(expYm);
          childSlotCounts.push(0);
          childExpenses[targetChildIdx] = {};
        }

        const slotNum = childSlotCounts[targetChildIdx] + 1;
        childExpenses[targetChildIdx][slotNum] = exp;
        childSlotCounts[targetChildIdx] = slotNum;
      }
    } else {
      validExpenses.forEach((exp, i) => {
        if (i < 3) {
          parentExpenses[i + 1] = exp;
        } else {
          const childIdx = Math.floor((i - 3) / 3);
          const slot = ((i - 3) % 3) + 1;
          if (!childExpenses[childIdx]) childExpenses[childIdx] = {};
          childExpenses[childIdx][slot] = exp;
        }
      });
    }

    const childRowsForInvoices = childInvoices.length;
    const childRowsForExpenses = childExpenses.length;
    const totalChildRowsNeeded = Math.max(childRowsForInvoices, childRowsForExpenses);

    // 5. MANAGE CHILD ROWS (reuse existing, create new via moveDimension, or clear unused)
    let actualChildRows = [];
    let didMoveRows = false;

    for (let idx = 0; idx < totalChildRowsNeeded; idx++) {
      if (existingChildRows[idx]) {
        actualChildRows.push(existingChildRows[idx]);
      } else {
        const insertAfterRow =
          actualChildRows.length > 0 ? actualChildRows[actualChildRows.length - 1] : parentRow;
        const newChildRow = await findAndMoveBlankRow(
          sheets,
          clientSheetId,
          sheetId,
          sheetName,
          insertAfterRow,
          cachedRowsRef
        );
        didMoveRows = true;
        actualChildRows.push(newChildRow);
      }
    }

    // Helper to slice and pad row array to exact column width
    const slicePad = (arr, start, end) => {
      const s = arr.slice(start, end);
      while (s.length < end - start) s.push("");
      return s;
    };

    // Defer clearing any excess child rows that are no longer needed until after all structural operations complete
    if (existingChildRows.length > totalChildRowsNeeded) {
      const excessChildRowNums = existingChildRows.slice(totalChildRowsNeeded);
      const excessPlan = buildJobRowClearAndRestorePlan({
        sheetName,
        rowNums: excessChildRowNums,
        isJobCosting,
        includeCopiedCol: false,
      });
      deferredClearRanges.push(...excessPlan.clearRanges);
      deferredRestoreData.push(...excessPlan.restoreData);
    }

    const invBandEndCol = isTargetConfirmed ? "BJ" : "BH";
    const invBandEndIdx = isTargetConfirmed ? 62 : 60;

    // 6. PREPARE PARENT ROW (segmented into safe bands: A:AM, AN, AP:BJ/BH, BX:CR)
    // Preserves column AO (col 41) and calculation formulas in BK/BI:BW, CS:DC, and DD
    const updatedParentRow = new Array(maxCols).fill("");
    for (let c = 0; c < maxCols; c++) {
      if (existingParentRow[c] !== undefined) {
        updatedParentRow[c] = existingParentRow[c];
      }
    }

    if (!isNewJob && !isSheetChange && !confirmFormulaOverrideFlag && Array.isArray(existingParentRow) && existingParentRow.length > 0) {
      const legacyFormulasMap = {};
      for (let cIdx = 0; cIdx < existingParentRow.length; cIdx++) {
        const v = existingParentRow[cIdx];
        if (typeof v === "string" && v.trim().startsWith("=")) {
          legacyFormulasMap[`0:${cIdx}`] = v.trim();
        }
      }
      if (Object.keys(legacyFormulasMap).length > 0) {
        const legacyJobForConflict = {
          raw_formulas: Object.fromEntries(
            Object.entries(legacyFormulasMap).map(([k, v]) => [k.slice(2), v])
          ),
          field_formulas: legacyFormulasMap,
          sheet_row_num: parentRow,
        };
        const legacyUpdates = [];
        if (job.revenue !== undefined || job.jobRevenue !== undefined) {
          legacyUpdates.push({ colLetters: isJobCosting ? "I" : "AG", rowNum: parentRow, rowOffset: 0, value: job.revenue ?? job.jobRevenue });
        }
        if (isJobCosting) {
          if (job.contractorCosts !== undefined) legacyUpdates.push({ colLetters: "K", rowNum: parentRow, rowOffset: 0, value: job.contractorCosts });
          if (job.externalCosts !== undefined) legacyUpdates.push({ colLetters: "Q", rowNum: parentRow, rowOffset: 0, value: job.externalCosts });
        } else if (job.directCosts !== undefined) {
          legacyUpdates.push({ colLetters: "AH", rowNum: parentRow, rowOffset: 0, value: job.directCosts });
        }
        if (isTargetConfirmed && job.rechargedExpenses !== undefined) {
          legacyUpdates.push({ colLetters: "R", rowNum: parentRow, rowOffset: 0, value: job.rechargedExpenses });
        }
        if (job.startDate !== undefined) legacyUpdates.push({ colLetters: isJobCosting ? "F" : "AL", rowNum: parentRow, rowOffset: 0, value: job.startDate });
        if (job.endDate !== undefined || job.noEndDate !== undefined) {
          legacyUpdates.push({ colLetters: isJobCosting ? "G" : "AM", rowNum: parentRow, rowOffset: 0, value: job.noEndDate ? NO_END_DATE_SHEET_VALUE : job.endDate });
        }
        const { conflicts: legacyConflicts } = detectJobFormulaConflicts_({
          job: legacyJobForConflict,
          tabName: sheetName,
          updates: legacyUpdates,
          isJobCosting,
        });
        if (legacyConflicts.length > 0) {
          return res.status(409).json({
            success: false,
            ...buildFormulaOverrideWarningResponse({ conflicts: legacyConflicts, isSysAdmin: isPortalAdmin }),
          });
        }
      }
    }

    const canEnterFormulas = Boolean(
      !sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")
    );
    let legacyCommissionsEnabled = false;
    try {
      const legacySbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: clientSheetId,
        clientName: verifiedClientName || clientName || "",
      }).catch(() => null);
      if (legacySbCtx?.clientId) {
        const legacyTki = await loadTenantKeyInfo(legacySbCtx.clientId).catch(() => null);
        legacyCommissionsEnabled = Boolean(legacyTki?.key_info_extra?.commissions?.enabled);
      }
    } catch { }
    if (
      ((origId === "new" || !job.rowNumber) || (wasPipeline && isTargetConfirmed)) &&
      !String(job.dateConfirmed || "").trim()
    ) {
      job.dateConfirmed = toSheetDateFormat(new Date());
    }
    applyParentRowValues(updatedParentRow, job, cols, parentInvoices, parentExpenses, {
      isJobCosting,
      sheetName,
      rowNum: parentRow,
      canEnterFormulas,
      commissionsEnabled: legacyCommissionsEnabled,
    });
    if (!isNewJob) {
      const sbCtxForLinks = await resolveSupabaseSheetContext({
        spreadsheetId: clientSheetId,
        clientName: verifiedClientName || clientName || "",
      }).catch(() => null);
      if (sbCtxForLinks?.clientId) {
        const extLinks = await getJobExternalSheetLinks({
          clientId: sbCtxForLinks.clientId,
          jobUuid: job.jobUuid || initialRelationalAnchor?.jobUuid || null,
          tabName: sheetName,
          rowNum: parentRow,
        }).catch(() => null);
        if (extLinks) {
          if (
            (extLinks.revenue || extLinks.directCosts) &&
            String(job.unevenSplit || job.splitStr || "").trim().toLowerCase().startsWith("[split]")
          ) {
            return res.status(400).json({
              success: false,
              error: "Remove external Google Sheet links before enabling an uneven revenue split.",
            });
          }
          if (extLinks.revenue && cols.revenue !== -1 && existingParentRow[cols.revenue] !== undefined) {
            updatedParentRow[cols.revenue] = existingParentRow[cols.revenue];
          }
          if (extLinks.directCosts && cols.directCosts !== -1 && existingParentRow[cols.directCosts] !== undefined) {
            updatedParentRow[cols.directCosts] = existingParentRow[cols.directCosts];
          }
        }
      }
    }
    if (didPortalRetainerStartChange && cols.startDate !== -1 && existingParentRow[cols.startDate] !== undefined) {
      updatedParentRow[cols.startDate] = existingParentRow[cols.startDate];
    }
    if (didPortalRetainerEndChange && cols.endDate !== -1 && existingParentRow[cols.endDate] !== undefined) {
      updatedParentRow[cols.endDate] = existingParentRow[cols.endDate];
    }

    const isDangerousFormulaStr_ = (val) =>
      typeof val === "string" &&
      /=\s*[\s\S]*\b(IMPORT(?:XML|DATA|HTML|FEED|RANGE)|IMAGE|HYPERLINK|QUERY|WEBSERVICE|GOOGLEFINANCE|FILTERXML)\s*\(/i.test(val);

    const batchUpdateData = [
      {
        range: `${sheetName}!A${parentRow}:AM${parentRow}`,
        values: [sanitizeJobSlice(slicePad(updatedParentRow, 0, 39), { isJobCosting, isPrimaryRange: true, canEnterFormulas })],
      },
      {
        range: `${sheetName}!AN${parentRow}`,
        values: [[
          ((canEnterFormulas || (isJobCosting && sheetName === "Pipeline" && isJobCostingColJLikelihoodFormula(updatedParentRow[39]))) &&
            typeof updatedParentRow[39] === "string" &&
            /^\s*=/.test(updatedParentRow[39]) &&
            !isDangerousFormulaStr_(updatedParentRow[39]))
            ? updatedParentRow[39]
            : sanitizeFormulaInput(updatedParentRow[39] !== undefined ? updatedParentRow[39] : ""),
        ]],
      },
      {
        range: `${sheetName}!AP${parentRow}:${invBandEndCol}${parentRow}`,
        values: [sanitizeJobSlice(slicePad(updatedParentRow, 41, invBandEndIdx), { canEnterFormulas, rangeKind: "invoices" })],
      },
      {
        range: `${sheetName}!BX${parentRow}:CR${parentRow}`,
        values: [sanitizeJobSlice(slicePad(updatedParentRow, 75, 96), { canEnterFormulas, rangeKind: "expenses" })],
      },
    ];

    // 7. PREPARE CHILD ROWS (segmented into identical safe bands)
    const missingChildRows = [];
    for (let k = 0; k < totalChildRowsNeeded; k++) {
      const childRowNum = actualChildRows[k];
      if (didMoveRows || !preloadedFormulaRowsByRowNum.has(childRowNum)) {
        missingChildRows.push(childRowNum);
      }
    }
    if (missingChildRows.length > 0) {
      const childBatchResp = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetId,
          ranges: missingChildRows.map((rNum) => `${sheetName}!A${rNum}:CR${rNum}`),
          valueRenderOption: "FORMULA",
        })
      );
      const valueRanges = childBatchResp.data?.valueRanges || [];
      missingChildRows.forEach((rNum, idx) => {
        preloadedFormulaRowsByRowNum.set(rNum, valueRanges[idx]?.values?.[0] || []);
      });
    }

    for (let k = 0; k < totalChildRowsNeeded; k++) {
      const childRowNum = actualChildRows[k];
      const existingChildRow = preloadedFormulaRowsByRowNum.get(childRowNum) || [];
      const updatedChildRow = new Array(maxCols).fill("");
      for (let c = 0; c < maxCols; c++) {
        if (existingChildRow[c] !== undefined) {
          updatedChildRow[c] = existingChildRow[c];
        }
      }

      applyChildRowValues(
        updatedChildRow,
        job,
        cols,
        childInvoices[k] || {},
        childExpenses[k] || {},
        {
          isJobCosting,
          sheetName,
          rowNum: childRowNum,
          commissionsEnabled: legacyCommissionsEnabled,
        }
      );

      batchUpdateData.push(
        {
          range: `${sheetName}!A${childRowNum}:AM${childRowNum}`,
          values: [sanitizeJobSlice(slicePad(updatedChildRow, 0, 39), { isJobCosting, isPrimaryRange: true, canEnterFormulas })],
        },
        {
          range: `${sheetName}!AN${childRowNum}`,
          values: [[""]],
        },
        {
          range: `${sheetName}!AP${childRowNum}:${invBandEndCol}${childRowNum}`,
          values: [sanitizeJobSlice(slicePad(updatedChildRow, 41, invBandEndIdx), { canEnterFormulas, rangeKind: "invoices" })],
        },
        {
          range: `${sheetName}!BX${childRowNum}:CR${childRowNum}`,
          values: [sanitizeJobSlice(slicePad(updatedChildRow, 75, 96), { canEnterFormulas, rangeKind: "expenses" })],
        }
      );
    }

    // 7.1. GROUP CHILD ROWS FIRST (while sheet is idle so structural batchUpdate completes in <1s)
    try {
      let currentSheetObj = targetSheetObj;
      if (didMoveRows) {
        const metaWithGroups = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: clientSheetId,
            fields: "sheets(properties.sheetId,properties.title,rowGroups)",
          })
        );
        currentSheetObj = (metaWithGroups.data?.sheets || []).find(
          (s) => s.properties?.sheetId === sheetId
        );
      }
      const existingRowGroups = currentSheetObj?.rowGroups || [];
      const groupRequests = [];

      // Ensure parent row and any cleared excess child rows are unhidden
      if (parentRow >= 3) {
        groupRequests.push({
          updateDimensionProperties: {
            range: {
              sheetId,
              dimension: "ROWS",
              startIndex: parentRow - 1,
              endIndex: parentRow,
            },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        });
      }
      if (existingChildRows.length > totalChildRowsNeeded) {
        for (let i = totalChildRowsNeeded; i < existingChildRows.length; i++) {
          const clearedRowNum = existingChildRows[i];
          groupRequests.push({
            updateDimensionProperties: {
              range: {
                sheetId,
                dimension: "ROWS",
                startIndex: clearedRowNum - 1,
                endIndex: clearedRowNum,
              },
              properties: { hiddenByUser: false },
              fields: "hiddenByUser",
            },
          });
        }
      }

      if (actualChildRows.length > 0) {
        const childStartIndex = actualChildRows[0] - 1; // 0-based inclusive
        const childEndIndex = actualChildRows[actualChildRows.length - 1]; // 0-based exclusive

        const overlappingGroups = existingRowGroups.filter(
          (g) => g.range && g.range.startIndex < childEndIndex && g.range.endIndex > childStartIndex
        );

        const exactMatch = overlappingGroups.find(
          (g) => g.range.startIndex === childStartIndex && g.range.endIndex === childEndIndex
        );

        if (!exactMatch) {
          const wasCollapsed = overlappingGroups.some((g) => g.collapsed);
          for (const g of overlappingGroups) {
            groupRequests.push({
              deleteDimensionGroup: {
                range: {
                  sheetId,
                  dimension: "ROWS",
                  startIndex: g.range.startIndex,
                  endIndex: g.range.endIndex,
                },
              },
            });
          }

          groupRequests.push({
            addDimensionGroup: {
              range: {
                sheetId,
                dimension: "ROWS",
                startIndex: childStartIndex,
                endIndex: childEndIndex,
              },
            },
          });

          if (wasCollapsed) {
            groupRequests.push(
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: {
                      sheetId,
                      dimension: "ROWS",
                      startIndex: childStartIndex,
                      endIndex: childEndIndex,
                    },
                    depth: 1,
                    collapsed: true,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: {
                    sheetId,
                    dimension: "ROWS",
                    startIndex: childStartIndex,
                    endIndex: childEndIndex,
                  },
                  properties: { hiddenByUser: true },
                  fields: "hiddenByUser",
                },
              }
            );
          } else {
            groupRequests.push({
              updateDimensionProperties: {
                range: {
                  sheetId,
                  dimension: "ROWS",
                  startIndex: childStartIndex,
                  endIndex: childEndIndex,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
        }
      } else {
        // If 0 child rows, remove any old dimension group covering rows immediately below parentRow
        const parentIndex0 = parentRow; // 0-based index of row right below parent
        const coveringGroup = existingRowGroups.find(
          (g) => g.range?.startIndex === parentIndex0
        );
        if (coveringGroup) {
          groupRequests.push(
            {
              deleteDimensionGroup: {
                range: {
                  sheetId,
                  dimension: "ROWS",
                  startIndex: coveringGroup.range.startIndex,
                  endIndex: coveringGroup.range.endIndex,
                },
              },
            },
            {
              updateDimensionProperties: {
                range: {
                  sheetId,
                  dimension: "ROWS",
                  startIndex: coveringGroup.range.startIndex,
                  endIndex: coveringGroup.range.endIndex,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            }
          );
        }
      }

      if (groupRequests.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: clientSheetId,
            requestBody: {
              requests: groupRequests,
            },
            _skipFormulaRecompute: true,
          })
        );
      }
    } catch (groupErr) {
      console.warn("⚠️ Row grouping warning (non-fatal):", groupErr.message);
    }

    // 7.5. EXECUTE VALUE WRITES & DEFERRED CLEARS SECOND (atomic, preserves Column AO and BI:BW untouched)
    const deferRecomputeForRetainerSync = shouldProvisionRetainerSchedule || willSyncPortalRetainerSchedule;
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _skipFormulaRecompute: deferredClearRanges.length > 0 || deferRecomputeForRetainerSync,
        _deferBackgroundRecompute: !(deferredClearRanges.length > 0 || deferRecomputeForRetainerSync),
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: batchUpdateData,
        },
      })
    );

    if (deferredClearRanges.length > 0) {
      try {
        await withRetry(() =>
          sheets.spreadsheets.values.batchClear({
            spreadsheetId: clientSheetId,
            _skipFormulaRecompute: deferredRestoreData.length > 0 || deferRecomputeForRetainerSync,
            _deferBackgroundRecompute: !(deferredRestoreData.length > 0 || deferRecomputeForRetainerSync),
            requestBody: { ranges: deferredClearRanges },
          })
        );
        if (deferredRestoreData.length > 0) {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: clientSheetId,
              _skipFormulaRecompute: deferRecomputeForRetainerSync,
              _deferBackgroundRecompute: !deferRecomputeForRetainerSync,
              requestBody: {
                valueInputOption: "USER_ENTERED",
                data: deferredRestoreData,
              },
            })
          );
        }
      } catch (clearErr) {
        console.warn("Warning clearing unused/old rows:", clearErr.message);
      }
    }

    // 8. LOG ACTIVITY (NON-BLOCKING)
    const jobName = job.jobName || "Untitled Job";
    const action = isNewJob ? "JOB_CREATED" : "JOB_MODIFIED";
    const summary = isNewJob
      ? `Created new job: "${jobName}" (${sheetName})`
      : `Updated job: "${jobName}" (${sheetName})`;

    logPulseActivity(sheets, {
      clientName: verifiedClientName || clientName || "Client",
      category: "JOB",
      action,
      summary,
      details: {
        jobName,
        client: job.client,
        sheetName,
        revenue: job.revenue,
        isNewJob,
        rowNumber: parentRow,
        childRows: actualChildRows.length
      },
      user: sessionUser.name || sessionUser.email
    }).catch((logErr) => console.warn("⚠️ Failed to log job activity:", logErr.message));

    let responseInvoices = shouldProvisionRetainerSchedule ? null : validInvoices;
    if (shouldProvisionRetainerSchedule) {
      await provisionRetainerChildRows_(sheets, {
        clientSheetId,
        clientName: verifiedClientName || clientName || "",
        parentRowNum: parentRow,
        client: job.client || "",
        jobName: job.jobName || "",
        monthlyRevenue: parseMoney(job.revenue) || 0,
        vat: job.vat || "Yes",
        startDate: formatDate(job.startDate),
        endDate: (cols.endDate !== -1 ? updatedParentRow[cols.endDate] : formatDate(job.endDate)) || NO_END_DATE_SHEET_VALUE,
        invoiceFrequency: resolvedInvoiceFrequency,
        ...(job.invoiceSendDay ? { invoiceSendDay: job.invoiceSendDay } : {}),
        initialInvoices: validInvoices,
        initialExpenses: validExpenses,
      });
    } else if (willSyncPortalRetainerSchedule) {
      let portalScheduleRes = null;
      const isPortalSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
      if (didPortalRetainerStartChange) {
        portalScheduleRes = await executeChangeRetainerStartDate(sheets, {
          clientSheetId,
          masterSheetId: null,
          client: job.client || "",
          jobName: job.jobName || "",
          parentRowNum: parentRow,
          newStartDate: nextStartStr,
          newEndDate: nextEndStr,
          noEndDate: Boolean(job.noEndDate || isNoEndDateSentinel(nextEndStr)),
          newMonthlyAmount: nextRevNum > 0 ? nextRevNum : undefined,
          clientName: verifiedClientName || clientName || "",
          isAdmin: isPortalSysAdmin,
        });
      } else if (didPortalRetainerEndChange) {
        portalScheduleRes = await executeChangeRetainerEndDate(sheets, {
          clientSheetId,
          masterSheetId: null,
          client: job.client || "",
          jobName: job.jobName || "",
          parentRowNum: parentRow,
          newEndDate: nextEndStr,
          noEndDate: Boolean(job.noEndDate || isNoEndDateSentinel(nextEndStr)),
          previousEndDate: prevEndStr,
          clientName: verifiedClientName || clientName || "",
          isAdmin: isPortalSysAdmin,
        });
      }
      if (portalScheduleRes && !portalScheduleRes.success) {
        const rawErr = /** @type {any} */ (portalScheduleRes).error || "Failed to update retainer schedule.";
        return res.status(400).json({
          success: false,
          error: sessionUser?.isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      if (Array.isArray(portalScheduleRes?.trimmedRowNums) && portalScheduleRes.trimmedRowNums.length > 0) {
        const trimSet = new Set(portalScheduleRes.trimmedRowNums);
        actualChildRows = actualChildRows.filter((rn) => !trimSet.has(rn));
        if (Array.isArray(responseInvoices)) {
          responseInvoices = responseInvoices.filter((inv) => !trimSet.has(Number(inv?.childRowNum)));
        }
      }
      if (Array.isArray(portalScheduleRes?.addedChildRows) && portalScheduleRes.addedChildRows.length > 0) {
        actualChildRows = [
          ...actualChildRows,
          ...portalScheduleRes.addedChildRows.map((cr) => cr.rowNum).filter(Boolean),
        ];
        if (didPortalRetainerEndChange && Array.isArray(responseInvoices)) {
          let nextNum = responseInvoices.length + 1;
          for (const cr of portalScheduleRes.addedChildRows) {
            const slot = cr?.invoiceSlots?.[0];
            if (!slot) continue;
            const parsedDt = slot.sentDate ? parseSheetDate(slot.sentDate) : null;
            const sendYmd =
              parsedDt && !isNaN(parsedDt.getTime())
                ? `${parsedDt.getFullYear()}-${String(parsedDt.getMonth() + 1).padStart(2, "0")}-${String(parsedDt.getDate()).padStart(2, "0")}`
                : String(slot.sentDate || "").trim();
            responseInvoices = [
              ...responseInvoices,
              {
                num: nextNum++,
                ref: "",
                amount: String(slot.amount ?? ""),
                sendDate: sendYmd,
                days: resolveZeroSafeDaysString(slot.daysToPay, "30"),
                status: "",
                isChild: true,
                childRowNum: cr.rowNum,
              },
            ];
          }
        }
      }
      if (didPortalRetainerStartChange) {
        responseInvoices = null;
      }
    }

    // 9. FLUSH RELATIONAL / FORMULA RECOMPUTES FIRST, THEN INVALIDATE CACHES
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName || clientName || "");
    didFlushImmediate = true;

    try {
      const saveMasterId = await resolveMasterSheetIdForClient_(sheets, clientSheetId, verifiedClientName || clientName || "").catch(() => null);
      await invalidatePmaClientCache(clientSheetId, saveMasterId || null, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]);
    } catch (cacheErr) {
      console.warn("⚠️ Cache invalidation warning:", cacheErr.message);
    }

    // 10. Relink any existing Pulse notes if job name/code changed or manual invoice/expense slots shifted
    const oldJobKey = !isNewJob && existingParentRow.length > 0
      ? buildJobNoteKey({
        client: existingParentRow[cols.client] || job.client,
        jobName: existingParentRow[cols.jobName] || job.jobName,
        projectCode: existingParentRow[cols.projectCode] || "",
        rowNumber: parentRow,
      })
      : "";
    const newJobKey = buildJobNoteKey({
      client: job.client,
      jobName: job.jobName,
      projectCode: job.projectCode,
      rowNumber: parentRow,
    });
    relinkNotesForJobChange({
      clientName: verifiedClientName || clientName || job.client || "",
      oldJobKey,
      newJobKey,
      newJobLabel: buildJobNoteLabel(job),
      invoices: validInvoices,
      directExpenses: validExpenses,
    }).catch(() => { });

    let savedJobUuid =
      getRecentReconciledJobUuid(verifiedClientName || clientName || "", sheetName, parentRow) ||
      (relationalAnchor?.resolved && !isSheetChange ? relationalAnchor.jobUuid : null);
    if (!savedJobUuid) {
      try {
        const relLookup = await getClientRelationalJobsLookup(verifiedClientName || clientName || "");
        const matched = relLookup?.jobsByTabAndRow?.get(`${sheetName.toLowerCase()}:${parentRow}`);
        if (matched?.id) savedJobUuid = matched.id;
      } catch (_) { }
    }

    return res.status(200).json({
      success: true,
      ...(isPortalAdmin ? { rowNumber: parentRow, sheetName, childRowNumbers: actualChildRows } : {}),
      ...(savedJobUuid ? { jobUuid: savedJobUuid } : {}),
      ...(Array.isArray(responseInvoices) ? { invoices: responseInvoices } : {}),
      directExpenses: validExpenses,
      backgroundProvisioning: false,
    });
  } catch (err) {
    console.error("❌ /api/portal/save-job error:", err);
    const status = err?.statusCode || 500;
    return res.status(status).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.") });
  } finally {
    if (!didFlushImmediate && flushClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, flushClientName).catch(() => { });
    }
  }
}
