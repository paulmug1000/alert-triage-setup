/**
 * ============================================================================
 * RETIRED LEGACY 2D GRID AUTOMATOR EVALUATORS (TEST-ONLY ARCHIVE HELPERS)
 * ============================================================================
 * Relocated out of production `services/native*AutomatorService.js` in Phase 11
 * Stage 1 Step 1.4 so production runtime has zero `NativeGridTab` or 2D grid
 * mutation evaluators. Preserved strictly for regression unit tests (`cat*`).
 * ============================================================================
 */

import { DEFAULT_STALE_PUSH_DAYS, parseStalePushDays, DEFAULT_AUTO_MATCH_DRAFTS, parseAutoMatchDrafts } from "../../../utils/helpers.js";
import {
  buildInvoiceMetaLookupFromMasterBundle_,
  collectKnownProjectCodes_,
  buildConsolidatedClientsMap_,
} from "../../../services/invoiceMatchingHelpers.js";
import {
  buildBaseRawMasterTabsFromBundle,
  buildMasterComparisonSeedGridsFromBundle,
} from "../../../services/relationalMasterService.js";
import {
  evaluateRelationalInvDomain,
  serializeInvTab_,
} from "../../../services/relationalComparisonEngine.js";
import { NativeGridTab, parseA1RangeLocal_ } from "./nativeGridWorkspace.mjs";
import { colIdx0ToLetter } from "../../../services/masterEngineService.js";
import { sanitizeSheetCell_ } from "../../../services/nativeConnectorUtils.js";
import { formatGasDate } from "../../../services/utils/sheetValueUtils.js";
import {
  isPlaceholderInvoice_,
  isPlaceholderExpense_,
  isNonZeroRecharged_,
  isCellEmpty_,
  normalizeInvoiceRef,
  normalizeInvoiceRef_,
  safeParseDays_,
  calculateDaysBetween_,
  parseVariableRetainerTag_,
  isVariableRetainerRow_,
  parsePaymentDate_,
  parseSplitDateVal_,
  computeCalendarSpanMonths_,
  computeInclusiveRetainerMonths_,
  calculateRevenueSplit_,
  getDiscrepancySettings_,
  countRowsWithFlags_,
  getHeaderMap_,
  normalizeClientMatchText_,
  scoreClientMatch_,
  computeJobHintBonus_,
  computeSlotDateDiffDays_,
  selectBestSlotCandidate_,
  checkDateWindow_,
  parseShortDdMmmYy_,
  checkStaleNoteDateGrace_,
  checkJobDateWindow_,
  findSlotWithTolerance_,
  isSheetErrorToken_,
  computeUpdatedRollingLog_,
} from "../../../services/nativeInvoiceAutomatorService.js";
import {
  formatLogField_,
  isJobCostingSheet_,
  getSettingsToHeadersMap_,
  getCrmSourceColumnPresence_,
  resolvePipelineBlankZeroCell_,
  findColumnIndexes_,
  valuesAreDifferent_,
  buildBlankCodePipelineCandidates_,
  findClearBlankCodePipelineMatch_,
  formatDateDdMmYyOrPass_,
  getCrmColumnIndices_,
  formatNewCrmLogEntry_,
  getCrmFieldChanges_,
} from "../../../services/nativeCrmAutomatorService.js";
import {
  isPlaceholderExpenseId_,
  sanitizeOutgoingsNoteField_,
  isFuzzyMatch_,
  getSpecificAppAmount_,
  checkDateTolerance_,
  checkExpenseStaleNoteDateGrace_,
  calculateEstDates_,
  calculateProjectSplit_,
} from "../../../services/nativeExpenseAutomatorService.js";
import {
  parseDateSafe_,
  parseHeaderDate_,
  fmtDate_,
  computeQuarantineUnmappedPLCategories_,
} from "../../../services/nativeOutgoingsSyncService.js";

export { computeQuarantineUnmappedPLCategories_ };

const MONTHS_SHORT_3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();
const DEFAULT_TZ = "Europe/London";
const CRM_INVOICE_GAP_IMPACT_COLS_1BASED_ = new Set([6, 7, 9, 10, 11, 17, 20, 33, 34, 36, 38, 39, 40]);

function getKeyInfoCellValue_(keyInfoTab, a1Notation, strict = false) {
  if (!keyInfoTab) {
    if (strict) throw new Error("Configuration Error: The required sheet 'KeyInfo' could not be found.");
    return "";
  }
  const p = parseA1RangeLocal_(a1Notation, "KeyInfo");
  const val = keyInfoTab.getValue(p.startRow1, p.startCol1);
  if (strict && (val === null || val === undefined || val.toString().trim() === "")) {
    throw new Error(`Configuration Error: The required value in 'KeyInfo' sheet, cell ${a1Notation}, is empty.`);
  }
  return val ?? "";
}

function getTabCellValue_(tab, a1Notation) {
  if (!tab) return "";
  const p = parseA1RangeLocal_(a1Notation, tab.name || "DataChgAlert");
  return tab.getValue(p.startRow1, p.startCol1);
}

function safeGetKeyInfoRetainerDur_(keyInfoTab) {
  try {
    const val = getTabCellValue_(keyInfoTab, "F18");
    if (val !== null && val !== undefined && String(val).trim() !== "") {
      return String(val).trim();
    }
  } catch { }
  return "Raw date rounding";
}

function buildSectionedHeaderMap_(headers, currencyColIndex) {
  const map = Object.create(null);
  const appDataHeaders = [
    "Client",
    "Job",
    "Total excl VAT",
    "VAT included",
    "Invoice no",
    "Sent date",
    "Fully paid on",
    "Status",
    "Currency",
  ];
  const compareDataHeaders = [
    "Missing invoice?",
    "Client mismatch",
    "Inv amt mismatch?",
    "Sent date mismatch?",
    "Duplicate inv no ?",
    "Fully paid on mismatch?",
    "Status mismatch?",
    "Push?",
  ];

  for (let i = 0; i <= currencyColIndex; i++) {
    const normalizedHeader = String(headers[i] ?? "").trim().replace(/\s+/g, " ");
    if (appDataHeaders.includes(normalizedHeader) && map[normalizedHeader] === undefined) {
      map[normalizedHeader] = i;
    }
  }
  for (let i = currencyColIndex + 1; i < headers.length; i++) {
    const normalizedHeader = String(headers[i] ?? "").trim().replace(/\s+/g, " ");
    if (compareDataHeaders.includes(normalizedHeader) && map[normalizedHeader] === undefined) {
      map[normalizedHeader] = i;
    }
  }
  return map;
}

function buildInvoiceLocationMap_(data, headerMap) {
  const map = Object.create(null);
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    for (let j = 1; j <= 3; j++) {
      const statusRaw = row[headerMap[`Inv ${j} status`]];
      const statusClean = String(statusRaw || "").trim().toLowerCase();
      if (statusClean.includes("balance")) continue;
      const invRefRaw = row[headerMap[`Inv ${j} ref`]];
      const invRef = normalizeInvoiceRef(invRefRaw);
      if (invRef) {
        if (!map[invRef]) map[invRef] = [];
        map[invRef].push({ targetRowIndex: i, invSection: j });
      }
    }
  }
  return map;
}

function validatePushHeaders_(invCompMap, confirmedMap) {
  const requiredInvComp = [
    "Push?",
    "Invoice no",
    "Client",
    "Job",
    "Total excl VAT",
    "Sent date",
    "Fully paid on",
    "Status",
    "Missing invoice?",
  ];
  const requiredConfirmed = [
    "Client",
    "Job name",
    "Inv 1 ref",
    "Inv 2 ref",
    "Inv 3 ref",
    "Project invoice 1 / monthly retainer (excl VAT)",
    "Inv 1 SEND date",
    "Inv 1 days to pay",
    "Inv 1 status",
  ];
  const missingInvComp = requiredInvComp.filter((h) => invCompMap[h] === undefined);
  const missingConfirmed = requiredConfirmed.filter((h) => confirmedMap[h] === undefined);
  return missingInvComp.length === 0 && missingConfirmed.length === 0;
}

function getInvoiceDataFromRow_(sourceRow, invCompData) {
  const headers = invCompData[4];
  const currencyColIndex = headers.map((h) => String(h ?? "").trim().replace(/\s+/g, " ")).indexOf("Currency");
  const headerMap = buildSectionedHeaderMap_(headers, currencyColIndex);
  const invoiceDataRow = invCompData[sourceRow - 1];
  const parseDateSafe = (d) => {
    if (!d) return new Date("");
    if (d instanceof Date) return d;
    if (typeof d === "number" && d > 20000 && d < 70000) {
      return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
    }
    return new Date(d);
  };
  return {
    client: invoiceDataRow[headerMap["Client"]],
    job: invoiceDataRow[headerMap["Job"]],
    totalExclVat: invoiceDataRow[headerMap["Total excl VAT"]],
    vatIncluded: invoiceDataRow[headerMap["VAT included"]],
    invoiceNo: invoiceDataRow[headerMap["Invoice no"]],
    sentDate: parseDateSafe(invoiceDataRow[headerMap["Sent date"]]),
    fullyPaidOn: parseDateSafe(invoiceDataRow[headerMap["Fully paid on"]]),
    status: invoiceDataRow[headerMap["Status"]],
    sourceRow,
    currency: invoiceDataRow[headerMap["Currency"]],
  };
}

function getOutgoingsMonthCol_(headers, dateObj) {
  if (!dateObj || Number.isNaN(dateObj.getTime())) return -1;
  const targetTime = new Date(dateObj.getFullYear(), dateObj.getMonth(), 1).getTime();
  for (let i = 0; i < headers.length; i++) {
    const hDate = parseHeaderDate_(headers[i]);
    if (hDate && hDate.getTime() === targetTime) return i;
  }
  return -1;
}

function mapDirCompColumns_(dirCompTab) {
  const data = dirCompTab.getValues();
  const maxCols = Math.max(
    data[3]?.length || 0,
    data[4]?.length || 0,
    dirCompTab.getLastColumn()
  );
  const sectionHeaders = dirCompTab.getValues(4, 1, 1, maxCols)[0] || [];
  const colHeaders = dirCompTab.getValues(5, 1, 1, maxCols)[0] || [];
  const colIndexToSection = sectionHeaders.map((h) => String(h || "").trim().toLowerCase());
  for (let i = 1; i < colIndexToSection.length; i++) {
    if (!colIndexToSection[i]) colIndexToSection[i] = colIndexToSection[i - 1];
  }
  const findCol = (sec, head) => {
    const s = sec.toLowerCase();
    const h = head.toLowerCase();
    return colHeaders.findIndex((val, idx) => String(val).toLowerCase().trim() === h && colIndexToSection[idx] === s);
  };
  return { data, findCol };
}


// --- INVOICE 2D EVALUATORS ---

function stageClientNameUpdateForBlock_(
  confirmedData,
  confirmedHeaderMap,
  startRowNumber,
  oldClient,
  newClient,
  jobName,
  changeLog,
  textChanges,
  invClientByRef = null
) {
  const clientCol = confirmedHeaderMap["Client"];
  const jobCol = confirmedHeaderMap["Job name"];
  if (clientCol === undefined || jobCol === undefined) return;

  const rowsInBlock = [startRowNumber];
  const startIdx = startRowNumber - 1;
  const fuzzy = (str) => String(str || "").toLowerCase().replace(/&/g, "and").replace(/\s+/g, "");
  const normalizedOldClient = fuzzy(oldClient);
  const normalizedJob = fuzzy(jobName);

  for (let i = startIdx - 1; i >= 0; i--) {
    if (fuzzy(confirmedData[i][clientCol]) !== normalizedOldClient || fuzzy(confirmedData[i][jobCol]) !== normalizedJob) {
      break;
    }
    rowsInBlock.push(i + 1);
  }
  for (let i = startIdx + 1; i < confirmedData.length; i++) {
    if (fuzzy(confirmedData[i][clientCol]) !== normalizedOldClient || fuzzy(confirmedData[i][jobCol]) !== normalizedJob) {
      break;
    }
    rowsInBlock.push(i + 1);
  }

  if (invClientByRef && invClientByRef.size > 0) {
    const distinctInvoiceClients = new Set();
    rowsInBlock.forEach((rowNum) => {
      const rData = confirmedData[rowNum - 1];
      for (let s = 1; s <= 3; s++) {
        const refCol = confirmedHeaderMap[`Inv ${s} ref`];
        if (refCol === undefined) continue;
        const refNorm = normalizeInvoiceRef(rData[refCol]);
        if (refNorm && !isPlaceholderInvoice_(refNorm) && invClientByRef.has(refNorm)) {
          distinctInvoiceClients.add(fuzzy(invClientByRef.get(refNorm)));
        }
      }
    });
    if (distinctInvoiceClients.size > 1) return;
  }

  rowsInBlock.forEach((rowNum) => {
    changeLog.push({ row: rowNum, col: clientCol + 1, value: newClient });
    confirmedData[rowNum - 1][clientCol] = newClient;
    if (rowNum === startRowNumber && textChanges) {
      textChanges.push(`Client (Block Update): '${oldClient}' -> '${newClient}'`);
    }
  });
}

function updateInvoiceSlot_(confirmedData, changeLog, row, invSection, invoiceData, headerMap, invClientByRef = null) {
  if (isCellEmpty_(invoiceData.invoiceNo)) {
    throw new Error(`The invoice number for the entry in row ${invoiceData.sourceRow} of the 'InvComp' sheet is missing.`);
  }
  const sentDate = new Date(invoiceData.sentDate);
  const paidOnDate = new Date(invoiceData.fullyPaidOn);
  let daysToPay = 30;
  if (
    String(invoiceData.status).toUpperCase() === "PAID" &&
    !Number.isNaN(sentDate.getTime()) &&
    !Number.isNaN(paidOnDate.getTime())
  ) {
    daysToPay = calculateDaysBetween_(sentDate, paidOnDate);
  }

  const rowIndex = row - 1;
  const amountHeader =
    invSection === 1
      ? "Project invoice 1 / monthly retainer (excl VAT)"
      : `Project invoice ${invSection} (excl VAT)`;
  const refHeader = `Inv ${invSection} ref`;
  const sendDateHeader = `Inv ${invSection} SEND date`;
  const daysToPayHeader = `Inv ${invSection} days to pay`;
  const statusHeader = `Inv ${invSection} status`;

  const currentClient = confirmedData[rowIndex][headerMap["Client"]];
  const newClient = invoiceData.client;
  const jobName = confirmedData[rowIndex][headerMap["Job name"]];

  if (newClient && String(currentClient) !== String(newClient)) {
    stageClientNameUpdateForBlock_(
      confirmedData,
      headerMap,
      row,
      currentClient,
      newClient,
      jobName,
      changeLog,
      null,
      invClientByRef
    );
  }

  const currentAmountRaw = confirmedData[rowIndex][headerMap[amountHeader]];
  const currentAmount = parseFloat(currentAmountRaw) || 0;
  const newAmountRaw = String(invoiceData.totalExclVat).replace(/,/g, "");
  const newAmount = parseFloat(newAmountRaw);
  const isTargetBlank =
    currentAmountRaw === "" || currentAmountRaw === null || currentAmountRaw === undefined;
  if (Math.abs(currentAmount - newAmount) > 0.005 || (newAmount === 0 && isTargetBlank)) {
    confirmedData[rowIndex][headerMap[amountHeader]] = invoiceData.totalExclVat;
    changeLog.push({
      row,
      col: headerMap[amountHeader] + 1,
      value: invoiceData.totalExclVat,
    });
  }

  const currentRef = confirmedData[rowIndex][headerMap[refHeader]];
  const isTargetEmpty = isCellEmpty_(currentRef) || currentRef === 0;
  const isManualRef = isPlaceholderInvoice_(currentRef);
  if (isTargetEmpty || isManualRef) {
    confirmedData[rowIndex][headerMap[refHeader]] = String(invoiceData.invoiceNo);
    changeLog.push({
      row,
      col: headerMap[refHeader] + 1,
      value: String(invoiceData.invoiceNo),
      isRef: true,
    });
  }

  const currentSheetDateRaw = confirmedData[rowIndex][headerMap[sendDateHeader]];
  const formattedNewDate = formatGasDate(sentDate, "Europe/London", "dd/MM/yyyy");
  let formattedOldDate = "";
  if (currentSheetDateRaw instanceof Date) {
    formattedOldDate = formatGasDate(currentSheetDateRaw, "Europe/London", "dd/MM/yyyy");
  } else if (currentSheetDateRaw) {
    const parsedDate = new Date(currentSheetDateRaw);
    if (!Number.isNaN(parsedDate.getTime())) {
      formattedOldDate = formatGasDate(parsedDate, "Europe/London", "dd/MM/yyyy");
    }
  }
  if (formattedNewDate !== formattedOldDate) {
    confirmedData[rowIndex][headerMap[sendDateHeader]] = formattedNewDate;
    changeLog.push({
      row,
      col: headerMap[sendDateHeader] + 1,
      value: formattedNewDate,
    });
  }

  const isPaid = String(invoiceData.status).toUpperCase() === "PAID";
  const rawCurrentDays = confirmedData[rowIndex][headerMap[daysToPayHeader]];
  const currentDays = rawCurrentDays instanceof Date ? safeParseDays_(rawCurrentDays) : rawCurrentDays;
  if (isPaid || isCellEmpty_(currentDays) || currentDays === 0) {
    if (currentDays !== daysToPay) {
      confirmedData[rowIndex][headerMap[daysToPayHeader]] = daysToPay;
      changeLog.push({
        row,
        col: headerMap[daysToPayHeader] + 1,
        value: daysToPay,
      });
    }
  }

  const currentStatus = confirmedData[rowIndex][headerMap[statusHeader]];
  if (String(currentStatus) !== String(invoiceData.status)) {
    confirmedData[rowIndex][headerMap[statusHeader]] = invoiceData.status;
    changeLog.push({
      row,
      col: headerMap[statusHeader] + 1,
      value: invoiceData.status,
    });
  }
}

function appendNewJobRow_(sourceRow, sourceHeaderMap, confirmedData, confirmedHeaderMap, changeLog) {
  const client = sourceRow[sourceHeaderMap["Client"]];
  const jobName = sourceRow[sourceHeaderMap["Job"]];
  const totalExclVat = sourceRow[sourceHeaderMap["Total excl VAT"]];
  const sentDateRaw = sourceRow[sourceHeaderMap["Sent date"]];
  const vatIncluded = sourceRow[sourceHeaderMap["VAT included"]];
  const sentDate = new Date(sentDateRaw);
  let startDateStr = "";
  let endDateStr = "";
  if (!Number.isNaN(sentDate.getTime())) {
    const startDate = new Date(sentDate.getFullYear(), sentDate.getMonth(), 1);
    const endDate = new Date(sentDate.getFullYear(), sentDate.getMonth() + 1, 0);
    startDateStr = formatGasDate(startDate, "Europe/London", "dd/MM/yyyy");
    endDateStr = formatGasDate(endDate, "Europe/London", "dd/MM/yyyy");
  }

  let lastRowWithContent = 0;
  for (let i = 1; i < confirmedData.length; i++) {
    const rowSlice = confirmedData[i].slice(0, 39);
    if (!rowSlice.every(isCellEmpty_)) {
      lastRowWithContent = i;
    }
  }

  const newRowIndex = Math.max(2, lastRowWithContent + 1);
  const newRowNumber = newRowIndex + 1;
  const newRowData = new Array(confirmedData[0].length).fill("");
  if (confirmedHeaderMap["Client"] !== undefined) newRowData[confirmedHeaderMap["Client"]] = client;
  if (confirmedHeaderMap["Job name"] !== undefined) newRowData[confirmedHeaderMap["Job name"]] = jobName;
  if (confirmedHeaderMap["Revenue (Proj total / Ongoing pm) - excl VAT"] !== undefined) {
    newRowData[confirmedHeaderMap["Revenue (Proj total / Ongoing pm) - excl VAT"]] = totalExclVat;
  }
  if (confirmedHeaderMap["Direct costs (Proj total / Ongoing pm) - excl VAT"] !== undefined) {
    newRowData[confirmedHeaderMap["Direct costs (Proj total / Ongoing pm) - excl VAT"]] = 0;
  }
  const vatValue = parseFloat(vatIncluded);
  const vatStr = !Number.isNaN(vatValue) && vatValue !== 0 ? "Yes" : "No";
  if (confirmedHeaderMap["VAT?"] !== undefined) newRowData[confirmedHeaderMap["VAT?"]] = vatStr;
  if (confirmedHeaderMap["Project / retainer"] !== undefined) newRowData[confirmedHeaderMap["Project / retainer"]] = "Project";
  if (confirmedHeaderMap["Start date"] !== undefined) newRowData[confirmedHeaderMap["Start date"]] = startDateStr;
  if (confirmedHeaderMap["End date"] !== undefined) newRowData[confirmedHeaderMap["End date"]] = endDateStr;

  if (newRowIndex < confirmedData.length) confirmedData[newRowIndex] = newRowData;
  else confirmedData.push(newRowData);

  const columnsToSet = [
    "Client",
    "Job name",
    "Revenue (Proj total / Ongoing pm) - excl VAT",
    "Direct costs (Proj total / Ongoing pm) - excl VAT",
    "VAT?",
    "Project / retainer",
    "Start date",
    "End date",
  ];
  columnsToSet.forEach((header) => {
    const colIndex = confirmedHeaderMap[header];
    if (colIndex !== undefined) {
      changeLog.push({ row: newRowNumber, col: colIndex + 1, value: newRowData[colIndex] });
    }
  });

  const invoiceData = {
    invoiceNo: sourceRow[sourceHeaderMap["Invoice no"]],
    totalExclVat,
    sentDate,
    fullyPaidOn: new Date(sourceRow[sourceHeaderMap["Fully paid on"]]),
    status: sourceRow[sourceHeaderMap["Status"]],
    sourceRow: 0,
  };
  updateInvoiceSlot_(confirmedData, changeLog, newRowNumber, 1, invoiceData, confirmedHeaderMap);
  return newRowIndex;
}

function stageChangesForRow_(
  sourceRow,
  sourceHeaderMap,
  targetRowData,
  targetHeaderMap,
  targetRowNumber,
  invSection,
  changeLog,
  skipAmount = false,
  confirmedData = null,
  allowSplitDaysUpdate = false,
  invClientByRef = null
) {
  const textChanges = [];
  const newClient = sourceRow[sourceHeaderMap["Client"]];
  const oldClient = targetRowData[targetHeaderMap["Client"]];
  const jobName = targetRowData[targetHeaderMap["Job name"]];

  if (newClient && String(oldClient) !== String(newClient)) {
    if (confirmedData) {
      stageClientNameUpdateForBlock_(
        confirmedData,
        targetHeaderMap,
        targetRowNumber,
        oldClient,
        newClient,
        jobName,
        changeLog,
        textChanges,
        invClientByRef
      );
    } else {
      changeLog.push({ row: targetRowNumber, col: targetHeaderMap["Client"] + 1, value: newClient });
      textChanges.push(`Client: '${oldClient}' -> '${newClient}'`);
    }
  }

  const statusHeader = `Inv ${invSection} status`;
  const currentStatusVal = String(targetRowData[targetHeaderMap[statusHeader]] || "").trim();
  const isCurrentPartPaid = currentStatusVal.toLowerCase().includes("part-paid");

  if (!skipAmount && !isCurrentPartPaid) {
    const amountHeader =
      invSection === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${invSection} (excl VAT)`;
    const newTotal = sourceRow[sourceHeaderMap["Total excl VAT"]];
    const amountCol = targetHeaderMap[amountHeader];
    const currentTotalRaw = targetRowData[amountCol];
    const newAmt = parseFloat(String(newTotal).replace(/,/g, "")) || 0;
    const curAmt = parseFloat(String(currentTotalRaw).replace(/,/g, "")) || 0;
    const isTargetBlank = currentTotalRaw === "" || currentTotalRaw === null || currentTotalRaw === undefined;
    if (Math.abs(newAmt - curAmt) > 0.005 || (newAmt === 0 && isTargetBlank)) {
      changeLog.push({ row: targetRowNumber, col: amountCol + 1, value: newTotal });
      textChanges.push(`Amount: ${currentTotalRaw} -> ${newTotal}`);
    }
  }

  const sendDateHeader = `Inv ${invSection} SEND date`;
  const daysToPayHeader = `Inv ${invSection} days to pay`;
  const newSentDate = new Date(sourceRow[sourceHeaderMap["Sent date"]]);
  const sentDateCol = targetHeaderMap[sendDateHeader];

  let oldSentDate = null;
  const rawOldDate = targetRowData[sentDateCol];
  if (rawOldDate instanceof Date) {
    oldSentDate = rawOldDate;
  } else if (typeof rawOldDate === "number" && rawOldDate > 20000) {
    oldSentDate = new Date(EPOCH_1899_MS + Math.round(rawOldDate * 86400000));
  } else if (rawOldDate) {
    oldSentDate = new Date(rawOldDate);
  }

  if (!Number.isNaN(newSentDate.getTime()) && (!oldSentDate || newSentDate.getTime() !== oldSentDate.getTime())) {
    const newDateStr = formatGasDate(newSentDate, "Europe/London", "dd/MM/yyyy");
    const oldDateStr =
      !oldSentDate || Number.isNaN(oldSentDate.getTime())
        ? "Blank"
        : formatGasDate(oldSentDate, "Europe/London", "dd/MM/yyyy");
    if (newDateStr !== oldDateStr) {
      changeLog.push({ row: targetRowNumber, col: sentDateCol + 1, value: newDateStr });
      textChanges.push(`Send Date: ${oldDateStr} -> ${newDateStr}`);
    }
  }

  const fullyPaidOn = new Date(sourceRow[sourceHeaderMap["Fully paid on"]]);
  const daysToPayCol = targetHeaderMap[daysToPayHeader];
  const currentDaysVal = parseInt(targetRowData[daysToPayCol], 10);
  const hasExistingDays = !Number.isNaN(currentDaysVal) && currentDaysVal > 0;
  const isPrimaryPartPaidTranche = isCurrentPartPaid && !currentStatusVal.toLowerCase().includes("balance");
  const shouldSkipDaysUpdate =
    (isPrimaryPartPaidTranche && hasExistingDays) || (skipAmount && hasExistingDays && !allowSplitDaysUpdate);

  if (!shouldSkipDaysUpdate && !Number.isNaN(newSentDate.getTime()) && !Number.isNaN(fullyPaidOn.getTime())) {
    const newDaysToPay = calculateDaysBetween_(newSentDate, fullyPaidOn);
    if (newDaysToPay != targetRowData[daysToPayCol]) {
      changeLog.push({ row: targetRowNumber, col: daysToPayCol + 1, value: newDaysToPay });
      textChanges.push(`Days to Pay: ${targetRowData[daysToPayCol] || 0} -> ${newDaysToPay}`);
    }
  }

  const newStatus = sourceRow[sourceHeaderMap["Status"]];
  const statusCol = targetHeaderMap[statusHeader];
  const isNewStatusGeneric = ["sent", "draft"].includes(String(newStatus || "").trim().toLowerCase());
  if (newStatus && newStatus !== targetRowData[statusCol] && !(isCurrentPartPaid && isNewStatusGeneric)) {
    changeLog.push({ row: targetRowNumber, col: statusCol + 1, value: newStatus });
    textChanges.push(`Status: '${targetRowData[statusCol] || "Blank"}' -> '${newStatus}'`);
  }

  const invoiceNo = normalizeInvoiceRef(sourceRow[sourceHeaderMap["Invoice no"]]);
  const refHeader = `Inv ${invSection} ref`;
  const refCol = targetHeaderMap[refHeader];
  if (invoiceNo && String(invoiceNo) !== String(targetRowData[refCol])) {
    changeLog.push({ row: targetRowNumber, col: refCol + 1, value: String(invoiceNo), isRef: true });
    textChanges.push(`Ref: ${targetRowData[refCol]} -> ${invoiceNo}`);
  }

  return textChanges;
}

function applyPushChanges_(confirmedTab, changeLog, nowDate = new Date()) {
  if (!changeLog || changeLog.length === 0) return;
  const notesToSet = [];
  for (const ch of changeLog) {
    confirmedTab.setCell(ch.row, ch.col, ch.value, { isRef: Boolean(ch.isRef) });
    if (ch.note) {
      notesToSet.push({ row: ch.row, col: ch.col, note: ch.note });
    }
  }
  for (const item of notesToSet) {
    confirmedTab.prependTimestampedNote(item.row, item.col, item.note, nowDate);
  }
}

export function evaluatePushInvDetailsToConfirmed_({
  invCompTab,
  alertTab,
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  invoiceMetaLookup = null,
  invoiceMethod = "Whole",
  autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
} = {}) {
  const logs = [];
  try {
    if (!invCompTab) return { count: 0, processedInvoices: [], logs: [] };
    const invCompData = invCompTab.getValues();
    let missingJobMode = "None";
    let monthTolerance = 0;
    let allowSplitMatch = "No";
    if (alertTab) {
      missingJobMode = getTabCellValue_(alertTab, "D39") || "None";
      monthTolerance = getTabCellValue_(alertTab, "F39") || 0;
      allowSplitMatch = getTabCellValue_(alertTab, "H39") || "No";
    }
    const primaryCurrency = getKeyInfoCellValue_(keyInfoTab, "B17", true);
    getKeyInfoCellValue_(keyInfoTab, "X28", true);

    if (!confirmedTab) {
      return { count: 0, processedInvoices: [], logs: ["Error: Cannot read properties of null (reading 'getDataRange')"] };
    }
    const confirmedData = confirmedTab.getValues();

    const headerRowIndex = 5;
    const invCompHeaders = invCompData[headerRowIndex - 1] || [];
    const currencyColIndex = invCompHeaders.map((h) => String(h ?? "").trim().replace(/\s+/g, " ")).indexOf("Currency");
    if (currencyColIndex === -1) return { count: 0, processedInvoices: [], logs: ["Error: 'Currency' header missing"] };

    const invCompHeaderMap = buildSectionedHeaderMap_(invCompHeaders, currencyColIndex);
    const confirmedHeaderMap = getHeaderMap_(confirmedData[0]);

    if (!validatePushHeaders_(invCompHeaderMap, confirmedHeaderMap)) {
      return { count: 0, processedInvoices: [], logs: ["Header validation failed"] };
    }

    const pushColumn = invCompHeaderMap["Push?"];
    const missingInvoiceCol = invCompHeaderMap["Missing invoice?"];
    const dupFlagColumn = invCompHeaderMap["Duplicate inv no ?"];
    const changeLog = [];
    const checkboxesToClear = [];
    const invoiceMap = buildInvoiceLocationMap_(confirmedData, confirmedHeaderMap);
    const invClientByRef = new Map();
    const invCompInvCol = invCompHeaderMap["Invoice no"];
    const invCompClientCol = invCompHeaderMap["Client"];
    if (invCompInvCol !== undefined && invCompClientCol !== undefined) {
      for (let rIdx = headerRowIndex; rIdx < invCompData.length; rIdx++) {
        const compRow = invCompData[rIdx];
        const compRef = normalizeInvoiceRef(compRow[invCompInvCol]);
        const compClient = String(compRow[invCompClientCol] || "").trim();
        if (compRef && compClient && !isPlaceholderInvoice_(compRef) && !invClientByRef.has(compRef)) {
          invClientByRef.set(compRef, compClient);
        }
      }
    }

    const processedInvoices = new Set();
    let actualUpdatedInvoiceCount = 0;
    let knownCodesMap = collectKnownProjectCodes_(confirmedData, confirmedHeaderMap);
    let consolidatedClientsMap = buildConsolidatedClientsMap_(
      confirmedData,
      confirmedHeaderMap,
      normalizeClientMatchText_,
      isPlaceholderInvoice_,
      normalizeInvoiceRef
    );

    for (let i = headerRowIndex; i < invCompData.length; i++) {
      const row = invCompData[i];
      if (row[pushColumn] === true) {
        const rowNumber = i + 1;
        checkboxesToClear.push({ row1: rowNumber, col1: pushColumn + 1 });
        const invoiceNoRaw = row[invCompHeaderMap["Invoice no"]];
        const invoiceNo = normalizeInvoiceRef(invoiceNoRaw);
        if (!invoiceNo || processedInvoices.has(invoiceNo)) continue;
        let updateOccurred = false;

        const isMissing = missingInvoiceCol !== undefined && row[missingInvoiceCol] === 1;
        if (isMissing) {
          if (missingJobMode === "None") continue;
          let matchFound = false;

          if (missingJobMode === "Look for slot" || missingJobMode === "Look then create") {
            const invoiceData = getInvoiceDataFromRow_(i + 1, invCompData);
            const metaHit = invoiceMetaLookup?.find?.(invoiceData.invoiceNo, {
              sentDate: invoiceData.sentDate,
              subTotal: invoiceData.totalExclVat,
              client: invoiceData.client,
            });
            if (metaHit) {
              invoiceData.lineItems = metaHit.lineItems || [];
              invoiceData.rechargedAmount = metaHit.rechargedAmount || 0;
              invoiceData.rawStatus = metaHit.rawStatus || "";
            }
            const match = findSlotWithTolerance_(
              invoiceData,
              confirmedData,
              confirmedHeaderMap,
              monthTolerance,
              allowSplitMatch,
              primaryCurrency,
              confirmedTab,
              {
                invoiceMethod,
                autoMatchDrafts,
                knownCodesMap,
                consolidatedClientsMap,
              }
            );
            if (match) {
              const logStart = changeLog.length;
              const refHeader = `Inv ${match.invSection} ref`;
              const currentRef = String(confirmedData[match.row - 1][confirmedHeaderMap[refHeader]] || "")
                .trim()
                .toUpperCase();
              const targetRef = String(invoiceData.invoiceNo).trim().toUpperCase();
              const isUpdate = currentRef === targetRef;
              const actionType = isUpdate ? "Updated" : "Matched";

              updateInvoiceSlot_(
                confirmedData,
                changeLog,
                match.row,
                match.invSection,
                invoiceData,
                confirmedHeaderMap,
                invClientByRef
              );

              if (match.matchType === "VariableRetainerAuto" && match.updateRevenueTo > 0) {
                const revCol = confirmedHeaderMap["Revenue (Proj total / Ongoing pm) - excl VAT"];
                if (revCol !== undefined) {
                  const existingFormula = confirmedTab.getFormula(match.row, revCol + 1);
                  if (!existingFormula) {
                    const prevRev = parseFloat(String(confirmedData[match.row - 1][revCol] || "").replace(/,/g, "")) || 0;
                    if (Math.abs(prevRev - match.updateRevenueTo) > 0.01) {
                      changeLog.push({
                        row: match.row,
                        col: revCol + 1,
                        value: match.updateRevenueTo,
                        note: `Auto-updated Variable Retainer actual fee from invoice ${invoiceData.invoiceNo}`,
                      });
                      confirmedData[match.row - 1][revCol] = match.updateRevenueTo;
                    }
                  } else {
                    logs.push(
                      `[Confirmed] Variable Retainer Invoice ${invoiceData.invoiceNo}: Skipped updating Revenue at Row ${match.row} because Col AG contains formula ${existingFormula}`
                    );
                  }
                }
              }

              if (changeLog.length > logStart) {
                updateOccurred = true;
                const clientName = confirmedData[match.row - 1][confirmedHeaderMap["Client"]];
                const jobName = confirmedData[match.row - 1][confirmedHeaderMap["Job name"]];
                const changes = changeLog
                  .slice(logStart)
                  .map((c) => {
                    if (c.note && c.note.includes("Auto-corrected")) return c.note.split("Auto-corrected ")[1];
                    if (c.note && c.note.includes("Updated actual")) return c.note;
                    if (c.note && c.note.includes("Variable Retainer actual fee")) return c.note;
                    return null;
                  })
                  .filter(Boolean);

                const prefixLabel =
                  match.matchType === "VariableRetainerAuto"
                    ? "Auto-matched Variable Retainer Invoice"
                    : `${actionType} Invoice`;
                let logMsg = `[Confirmed] ${prefixLabel} ${invoiceData.invoiceNo}: Row ${match.row}, ${clientName} | ${jobName}, Slot ${match.invSection}`;
                if (changes.length > 0) logMsg += ` - ${changes.join(", ")}`;
                logs.push(logMsg);
              }
              matchFound = true;
            }
          }

          if (missingJobMode === "Create new job" || (missingJobMode === "Look then create" && !matchFound)) {
            try {
              const newRowIndex = appendNewJobRow_(
                row,
                invCompHeaderMap,
                confirmedData,
                confirmedHeaderMap,
                changeLog
              );
              if (newRowIndex > 0) {
                updateOccurred = true;
                knownCodesMap = collectKnownProjectCodes_(confirmedData, confirmedHeaderMap);
                consolidatedClientsMap = buildConsolidatedClientsMap_(
                  confirmedData,
                  confirmedHeaderMap,
                  normalizeClientMatchText_,
                  isPlaceholderInvoice_,
                  normalizeInvoiceRef
                );
                const invoiceData = getInvoiceDataFromRow_(i + 1, invCompData);
                logs.push(
                  `[Confirmed] Created new job for Invoice ${invoiceData.invoiceNo}: ${invoiceData.client} | ${invoiceData.job}`
                );
              }
            } catch (err) {
              logs.push(`Error creating job for Invoice ${invoiceNo}: ${err.message}`);
            }
          }

          if (updateOccurred) {
            actualUpdatedInvoiceCount++;
            processedInvoices.add(invoiceNo);
          }
          continue;
        }

        const mismatchColumns = [
          "Client mismatch",
          "Inv amt mismatch?",
          "Sent date mismatch?",
          "Duplicate inv no ?",
          "Fully paid on mismatch?",
          "Status mismatch?",
        ];
        const hasMismatch = mismatchColumns.some((header) => row[invCompHeaderMap[header]] === 1);
        if (!hasMismatch) continue;

        const locations = invoiceMap[invoiceNo];
        if (!locations || locations.length === 0) continue;

        const logStartLen = changeLog.length;
        const isMarkedDuplicate = dupFlagColumn !== undefined && row[dupFlagColumn] === 1;
        const isSplitInvoice = locations.length > 1 || isMarkedDuplicate;

        const specificChanges = [];
        if (isSplitInvoice) {
          const allowDaysUpdateSet = new Set();
          const newSentDate = new Date(row[invCompHeaderMap["Sent date"]]);
          const fullyPaidOn = new Date(row[invCompHeaderMap["Fully paid on"]]);
          if (!Number.isNaN(newSentDate.getTime()) && !Number.isNaN(fullyPaidOn.getTime())) {
            const targetDays = calculateDaysBetween_(newSentDate, fullyPaidOn);
            const anySlotMatchesPaidDate = locations.some((loc) => {
              const daysCol = confirmedHeaderMap[`Inv ${loc.invSection} days to pay`];
              const curDays = parseInt(confirmedData[loc.targetRowIndex]?.[daysCol], 10);
              return !Number.isNaN(curDays) && curDays === targetDays;
            });

            if (!anySlotMatchesPaidDate) {
              const unpaidOrBalanceLocs = locations.filter((loc) => {
                const statusCol = confirmedHeaderMap[`Inv ${loc.invSection} status`];
                const st = String(confirmedData[loc.targetRowIndex]?.[statusCol] || "").trim().toLowerCase();
                if (st.includes("balance")) return true;
                if (st.includes("part-paid")) return false;
                return st !== "paid";
              });

              if (unpaidOrBalanceLocs.length > 0) {
                unpaidOrBalanceLocs.forEach((loc) => allowDaysUpdateSet.add(`${loc.targetRowIndex}_${loc.invSection}`));
              } else if (locations.length > 1) {
                let latestLoc = locations[locations.length - 1];
                let maxDays = -Infinity;
                locations.forEach((loc) => {
                  const statusCol = confirmedHeaderMap[`Inv ${loc.invSection} status`];
                  const st = String(confirmedData[loc.targetRowIndex]?.[statusCol] || "").trim().toLowerCase();
                  if (st.includes("part-paid") && !st.includes("balance")) return;
                  const daysCol = confirmedHeaderMap[`Inv ${loc.invSection} days to pay`];
                  const curDays = parseInt(confirmedData[loc.targetRowIndex]?.[daysCol], 10);
                  const val = Number.isNaN(curDays) ? -1 : curDays;
                  if (val >= maxDays) {
                    maxDays = val;
                    latestLoc = loc;
                  }
                });
                if (latestLoc) {
                  allowDaysUpdateSet.add(`${latestLoc.targetRowIndex}_${latestLoc.invSection}`);
                }
              }
            }
          }

          locations.forEach((loc) => {
            const allowSplitDaysUpdate = allowDaysUpdateSet.has(`${loc.targetRowIndex}_${loc.invSection}`);
            const rowChanges = stageChangesForRow_(
              row,
              invCompHeaderMap,
              confirmedData[loc.targetRowIndex],
              confirmedHeaderMap,
              loc.targetRowIndex + 1,
              loc.invSection,
              changeLog,
              true,
              confirmedData,
              allowSplitDaysUpdate,
              invClientByRef
            );
            if (rowChanges.length > 0) specificChanges.push(...rowChanges);
          });
          if (changeLog.length > logStartLen) {
            actualUpdatedInvoiceCount++;
            processedInvoices.add(invoiceNo);
            const firstLoc = locations[0];
            const clientName = confirmedData[firstLoc.targetRowIndex][confirmedHeaderMap["Client"]];
            const jobName = confirmedData[firstLoc.targetRowIndex][confirmedHeaderMap["Job name"]];
            let msg = `[Confirmed] Updated Split/Part-Paid Invoice ${invoiceNo}: Row ${firstLoc.targetRowIndex + 1}, ${clientName} | ${jobName}`;
            if (specificChanges.length > 0) msg += ` - ${specificChanges.join(", ")}`;
            logs.push(msg);
          }
        } else {
          const loc = locations[locations.length - 1];
          const rowChanges = stageChangesForRow_(
            row,
            invCompHeaderMap,
            confirmedData[loc.targetRowIndex],
            confirmedHeaderMap,
            loc.targetRowIndex + 1,
            loc.invSection,
            changeLog,
            false,
            confirmedData,
            false,
            invClientByRef
          );
          if (changeLog.length > logStartLen) {
            actualUpdatedInvoiceCount++;
            processedInvoices.add(invoiceNo);
            const clientName = confirmedData[loc.targetRowIndex][confirmedHeaderMap["Client"]];
            const jobName = confirmedData[loc.targetRowIndex][confirmedHeaderMap["Job name"]];
            let msg = `[Confirmed] Updated Invoice ${invoiceNo}: Row ${loc.targetRowIndex + 1}, ${clientName} | ${jobName}, Slot ${loc.invSection}`;
            if (rowChanges.length > 0) msg += ` - ${rowChanges.join(", ")}`;
            logs.push(msg);
          }
        }
      }
    }

    if (changeLog.length > 0) applyPushChanges_(confirmedTab, changeLog, nowDate);
    for (const cb of checkboxesToClear) {
      invCompTab.setCell(cb.row1, cb.col1, false, { recordRemote: false });
    }

    return { count: actualUpdatedInvoiceCount, processedInvoices: Array.from(processedInvoices), logs };
  } catch (e) {
    return { count: 0, processedInvoices: [], logs: [`Error: ${e.message}`] };
  }
}

// ============================================================================
// 3. OVERDUE & STALE UNSENT SWEEPS (`2_Internal_Sheet_Logic.gs:2870-3225`)
// ============================================================================

export function evaluateUpdateOverdueInvoicesInConfirmed_({
  alertTab,
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  if (!alertTab) return { count: 0, logs: [] };
  const runConfig = getTabCellValue_(alertTab, "B47");
  if (String(runConfig).trim().toLowerCase() !== "yes") return { count: 0, logs: [] };

  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  const defaultDays = parseInt(getTabCellValue_(alertTab, "B52"), 10) || 30;
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Overdue Invoices - " + e.message], hasError: true, error: e.message };
  }
  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Overdue Invoices - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }

  const data = confirmedTab.getValues();
  const headers = (data[0] || []).map((h) => String(h).trim().toLowerCase());
  const validFixDaysStatuses = ["", "sent", "draft", "part-paid (balance)"];
  const overdueStatuses = ["sent", "draft", "part-paid (balance)"];
  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const targetDate = new Date(today);
  if (effectivePushDays > 0) targetDate.setDate(today.getDate() + effectivePushDays);
  const updates = [];
  const logDetails = [];
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM-yy HH:mm");

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    for (let slot = 1; slot <= 3; slot++) {
      const statusColIdx = headers.indexOf(`inv ${slot} status`);
      const sendDateColIdx = headers.indexOf(`inv ${slot} send date`);
      const daysColIdx = headers.indexOf(`inv ${slot} days to pay`);
      if (statusColIdx === -1 || daysColIdx === -1) continue;

      const statusVal = String(row[statusColIdx]).trim().toLowerCase();
      const sendDateVal = row[sendDateColIdx];
      const daysVal = row[daysColIdx];

      if (validFixDaysStatuses.includes(statusVal)) {
        let currentDaysToPay = parseInt(daysVal, 10);
        const hasSendDate = sendDateVal instanceof Date || (sendDateVal && String(sendDateVal).trim() !== "");

        if (hasSendDate && (Number.isNaN(currentDaysToPay) || currentDaysToPay === 0)) {
          const client = row[headers.indexOf("client")] || "Unknown";
          const job = row[headers.indexOf("job name")] || "Unknown";
          const prevVal = daysVal === "" || daysVal === null ? "Blank" : daysVal;

          let daysToApply = defaultDays;
          if (statusVal === "part-paid (balance)" && effectivePushDays > 0) {
            const sendDate = sendDateVal instanceof Date ? new Date(sendDateVal) : new Date(sendDateVal);
            if (!Number.isNaN(sendDate.getTime())) {
              sendDate.setHours(0, 0, 0, 0);
              daysToApply = Math.max(0, Math.round((targetDate.getTime() - sendDate.getTime()) / 86400000));
            }
          }

          const auditMsg = `${timestamp}: 'Days to Pay' was ${prevVal} but Send Date exists. Auto-set to ${daysToApply}.`;
          updates.push({ row: i + 1, col: daysColIdx + 1, value: daysToApply, note: auditMsg });
          logDetails.push(`[Confirmed] Fixed Days - Row ${i + 1}, ${client} | ${job}, Slot ${slot}: ${prevVal} -> ${daysToApply}`);
          currentDaysToPay = daysToApply;
        }

        if (
          effectivePushDays > 0 &&
          overdueStatuses.includes(statusVal) &&
          hasSendDate &&
          !Number.isNaN(currentDaysToPay) &&
          currentDaysToPay > 0
        ) {
          const sendDate = sendDateVal instanceof Date ? new Date(sendDateVal) : new Date(sendDateVal);
          if (!Number.isNaN(sendDate.getTime())) {
            sendDate.setHours(0, 0, 0, 0);
            const expectedPaymentDate = new Date(sendDate);
            expectedPaymentDate.setDate(sendDate.getDate() + currentDaysToPay);
            expectedPaymentDate.setHours(0, 0, 0, 0);
            if (expectedPaymentDate < today) {
              const newDaysToPay = Math.max(1, Math.round((targetDate.getTime() - sendDate.getTime()) / 86400000));
              if (newDaysToPay !== currentDaysToPay) {
                const client = row[headers.indexOf("client")] || "Unknown";
                const job = row[headers.indexOf("job name")] || "Unknown";
                const newPayStr = formatGasDate(targetDate, "Europe/London", "dd-MMM-yy");
                const auditMsg = `${timestamp}: Auto-extended 'Days to Pay' from ${currentDaysToPay} to ${newDaysToPay} (Overdue, expected pay -> ${newPayStr}). Client: ${client}, Job: ${job}`;
                updates.push({ row: i + 1, col: daysColIdx + 1, value: newDaysToPay, note: auditMsg });
                logDetails.push(
                  `[Confirmed] Overdue Update - Row ${i + 1}, ${client} | ${job}, Slot ${slot}: Extended days ${currentDaysToPay} -> ${newDaysToPay}`
                );
              }
            }
          }
        }
      }
    }
  }

  if (updates.length > 0) {
    if (updates.length <= 15) {
      updates.forEach((u) => {
        confirmedTab.setCell(u.row, u.col, u.value);
        if (u.note) {
          const old = confirmedTab.getNote(u.row, u.col);
          confirmedTab.setNote(u.row, u.col, old ? `${u.note}\n\n${old}` : u.note);
        }
      });
    } else {
      let minRow = Infinity;
      let maxRow = 0;
      let minCol = Infinity;
      let maxCol = 0;
      updates.forEach((u) => {
        if (u.row < minRow) minRow = u.row;
        if (u.row > maxRow) maxRow = u.row;
        if (u.col < minCol) minCol = u.col;
        if (u.col > maxCol) maxCol = u.col;
      });
      const numRows = maxRow - minRow + 1;
      const numCols = maxCol - minCol + 1;
      const values = confirmedTab.getValues(minRow, minCol, numRows, numCols);
      const notes = confirmedTab.getNotes(minRow, minCol, numRows, numCols);
      const formulas = confirmedTab.getFormulas(minRow, minCol, numRows, numCols);

      for (let r = 0; r < values.length; r++) {
        for (let c = 0; c < values[r].length; c++) {
          if (formulas[r][c]) values[r][c] = formulas[r][c];
          else if (typeof values[r][c] === "string") values[r][c] = sanitizeSheetCell_(values[r][c]);
        }
      }
      updates.forEach((u) => {
        const rIdx = u.row - minRow;
        const cIdx = u.col - minCol;
        values[rIdx][cIdx] = typeof u.value === "string" ? sanitizeSheetCell_(u.value) : u.value;
        const oldNote = notes[rIdx][cIdx];
        notes[rIdx][cIdx] = oldNote ? `${u.note}\n\n${oldNote}` : u.note;
      });
      confirmedTab.setRangeValues(minRow, minCol, values);
      confirmedTab.setNotes(minRow, minCol, notes);
    }
  }

  return { count: updates.length, logs: logDetails };
}

export function evaluateUpdateStaleUnsentInvoices_({
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Stale Invoices - " + e.message], hasError: true, error: e.message };
  }
  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Stale Invoices - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }

  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  if (effectivePushDays <= 0) {
    return { count: 0, logs: [] };
  }

  const data = confirmedTab.getValues();
  const headers = (data[0] || []).map((h) => String(h).trim().toLowerCase().replace(/\s+/g, " "));
  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const targetDate = new Date(today);
  targetDate.setDate(today.getDate() + effectivePushDays);
  const logDetails = [];
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM-yy HH:mm");

  let updatesCount = 0;
  const columnUpdates = new Map();
  const noteUpdates = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    for (let slot = 1; slot <= 3; slot++) {
      const statusColIdx = headers.indexOf(`inv ${slot} status`);
      const sendDateColIdx = headers.indexOf(`inv ${slot} send date`);
      let refColIdx = headers.indexOf(`inv ${slot} ref`);
      if (refColIdx === -1) refColIdx = headers.indexOf(`inv ${slot} no`);
      if (refColIdx === -1) refColIdx = headers.indexOf(`invoice ${slot} ref`);
      if (refColIdx === -1) refColIdx = headers.indexOf(`invoice ${slot} no`);
      if (statusColIdx === -1 || sendDateColIdx === -1) continue;

      const statusVal = String(row[statusColIdx]).trim();
      const sendDateVal = row[sendDateColIdx];

      if (statusVal === "" && sendDateVal instanceof Date && !Number.isNaN(sendDateVal.getTime())) {
        const sendDate = new Date(sendDateVal);
        sendDate.setHours(0, 0, 0, 0);
        if (sendDate < today) {
          const newTargetDate = new Date(targetDate);
          const oldDateStr = formatGasDate(sendDate, "Europe/London", "dd-MMM-yy");
          const newDateStr = formatGasDate(newTargetDate, "Europe/London", "dd-MMM-yy");

          if (!columnUpdates.has(sendDateColIdx)) columnUpdates.set(sendDateColIdx, []);
          columnUpdates.get(sendDateColIdx).push({ row: i + 1, val: newTargetDate });

          const clientColIdx = headers.indexOf("client");
          const jobColIdx = headers.indexOf("job name");
          const retColIdx = headers.indexOf("retainer?");
          const primaryAmtHeader =
            slot === 1 ? "project invoice 1 / monthly retainer (excl vat)" : `project invoice ${slot} (excl vat)`;
          let amtColIdx = headers.indexOf(primaryAmtHeader);
          if (amtColIdx === -1) amtColIdx = headers.indexOf(`inv ${slot} amt`);
          let client = (clientColIdx !== -1 ? row[clientColIdx] : "") || "";
          let job = (jobColIdx !== -1 ? row[jobColIdx] : "") || "";
          let rawRet = retColIdx !== -1 ? String(row[retColIdx] || "").trim().toLowerCase() : "";
          if ((!client || !job || !rawRet) && i > 1) {
            for (let p = i - 1; p >= 1; p--) {
              const pClient = clientColIdx !== -1 ? String(data[p][clientColIdx] || "").trim() : "";
              const pJob = jobColIdx !== -1 ? String(data[p][jobColIdx] || "").trim() : "";
              if (pClient || pJob) {
                if (!client) client = pClient;
                if (!job) job = pJob;
                if (!rawRet && retColIdx !== -1) rawRet = String(data[p][retColIdx] || "").trim().toLowerCase();
                break;
              }
            }
          }
          client = client || "Unknown";
          job = job || "Unknown";
          const jobType =
            rawRet === "yes" || rawRet === "true" || (jobColIdx !== -1 && !String(row[jobColIdx] || "").trim())
              ? "Retainer"
              : "Project";
          const rawAmt = amtColIdx !== -1 ? parseFloat(String(row[amtColIdx] || "").replace(/[£$,\s]/g, "")) : NaN;
          const amtPrefix =
            !Number.isNaN(rawAmt) && rawAmt > 0
              ? `£${rawAmt.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, `
              : "";
          const noteMsg = `${timestamp}: Send date of stale unsent invoice changed from ${oldDateStr} to ${newDateStr}. Client: ${client}, Job: ${job}`;
          noteUpdates.push({ row: i + 1, col: sendDateColIdx + 1, msg: noteMsg });

          const refVal = refColIdx !== -1 ? row[refColIdx] : "";
          const isAutoPlaceholder = isPlaceholderInvoice_(refVal);
          logDetails.push(
            isAutoPlaceholder
              ? `[Confirmed] Auto-Placeholder Invoice - Row ${i + 1}, ${client} | ${job} (${jobType}), Slot ${slot}: ${amtPrefix}Date moved ${oldDateStr} -> ${newDateStr}`
              : `[Confirmed] Stale Invoice - Row ${i + 1}, ${client} | ${job} (${jobType}), Slot ${slot}: ${amtPrefix}Date moved ${oldDateStr} -> ${newDateStr}`
          );
          updatesCount++;
        }
      }
    }
  }

  columnUpdates.forEach((updates, colIndex) => {
    if (updates.length <= 25) {
      updates.forEach((u) => {
        const safeVal = typeof u.val === "string" ? sanitizeSheetCell_(u.val) : u.val;
        confirmedTab.setCell(u.row, colIndex + 1, safeVal);
      });
      return;
    }

    const numRows = confirmedTab.getLastRow();
    const colValues = confirmedTab.getValues(1, colIndex + 1, numRows, 1);
    const colFormulas = confirmedTab.getFormulas(1, colIndex + 1, numRows, 1);
    const updatedRows = new Set();

    updates.forEach((u) => {
      updatedRows.add(u.row - 1);
      colValues[u.row - 1][0] = typeof u.val === "string" ? sanitizeSheetCell_(u.val) : u.val;
    });

    for (let rIdx = 0; rIdx < numRows; rIdx++) {
      if (updatedRows.has(rIdx)) continue;
      const f = colFormulas[rIdx][0];
      if (f && String(f).startsWith("=")) colValues[rIdx][0] = f;
      else if (typeof colValues[rIdx][0] === "string") colValues[rIdx][0] = sanitizeSheetCell_(colValues[rIdx][0]);
    }
    confirmedTab.setRangeValues(1, colIndex + 1, colValues);
  });

  if (noteUpdates.length > 0) {
    if (noteUpdates.length <= 15) {
      noteUpdates.forEach((n) => {
        const oldNote = confirmedTab.getNote(n.row, n.col);
        confirmedTab.setNote(n.row, n.col, oldNote ? `${n.msg}\n\n${oldNote}` : n.msg);
      });
    } else {
      const lr = confirmedTab.getLastRow();
      const lc = confirmedTab.getLastColumn();
      const notes = confirmedTab.getNotes(1, 1, lr, lc);
      noteUpdates.forEach((n) => {
        const oldNote = notes[n.row - 1][n.col - 1];
        notes[n.row - 1][n.col - 1] = oldNote ? `${n.msg}\n\n${oldNote}` : n.msg;
      });
      confirmedTab.setNotes(1, 1, notes);
    }
  }

  return { count: updatesCount, logs: logDetails };
}


function rollVariableRetainerRunways_(confirmedTab, targetDay, defaultDays, logs, nowDate = new Date()) {
  if (!confirmedTab || confirmedTab.name !== "Confirmed") return 0;
  const freshData = confirmedTab.getValues();
  if (freshData.length < 2) return 0;

  const headers = (freshData[0] || []).map((h) => String(h || "").trim().toLowerCase());
  const normHeaders = headers.map((h) => h.replace(/[^a-z0-9]/g, ""));
  const getIdx = (name) => {
    const idx = headers.indexOf(name.toLowerCase());
    if (idx !== -1) return idx;
    return normHeaders.indexOf(name.toLowerCase().replace(/[^a-z0-9]/g, ""));
  };

  const colClient = getIdx("Client");
  const colJob = getIdx("Job name");
  const colCode = getIdx("Project code");
  const colConfDate = getIdx("Date conf");
  const colLead = getIdx("Lead src");
  const colVAT = getIdx("VAT?");
  const colType = getIdx("Project / retainer");
  const colStart = getIdx("Start date");
  const colEnd = getIdx("End date");
  const colRevenue = getIdx("Revenue (Proj total / Ongoing pm) - excl VAT");
  let colDirectCost = getIdx("Direct costs (Proj total / Ongoing pm) - excl VAT");
  if (colDirectCost === -1) colDirectCost = getIdx("Direct costs - excl VAT");
  if (colDirectCost === -1 && headers.length > 33) colDirectCost = 33;
  const colInv1Amt = getIdx("Project invoice 1 / monthly retainer (excl VAT)");
  const colInv1SendDate = getIdx("Inv 1 SEND date");
  const colInv1Days = getIdx("Inv 1 days to pay");
  const colInv1Ref = getIdx("Inv 1 ref");
  const colRech = getIdx("Recharged expenses (excl VAT)");
  if (colClient === -1 || colJob === -1 || colType === -1 || colStart === -1 || colEnd === -1) return 0;

  const parseMoney = (v) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : 0;
    const n = parseFloat(String(v || "").replace(/[^0-9.-]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  const parseDateSafe = (d) => {
    if (!d) return null;
    if (d instanceof Date) return Number.isNaN(d.getTime()) ? null : d;
    if (typeof d === "number" && d > 20000 && d < 70000) {
      return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
    }
    const dt = new Date(d);
    return Number.isNaN(dt.getTime()) ? null : dt;
  };
  const isRowPopulatedInZones_ = (row) => {
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (colRech !== -1 && isNonZeroRecharged_(row[colRech]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, 62).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    return z1 || z2 || z3 || z4;
  };

  const seriesMap = Object.create(null);
  let trueLastRow = 1;
  for (let r = freshData.length - 1; r >= 1; r--) {
    if (isRowPopulatedInZones_(freshData[r])) {
      trueLastRow = r + 1;
      break;
    }
  }

  for (let i = 1; i < freshData.length; i++) {
    const row = freshData[i];
    if (!isVariableRetainerRow_(row)) continue;
    const rawRev = parseMoney(row[colRevenue]);
    const rawStart = parseDateSafe(row[colStart]);
    if (!rawStart) continue;
    const tag = parseVariableRetainerTag_(row[30]);
    const client = String(row[colClient] || "").trim();
    const jobNameRaw = String(row[colJob] || "").trim();
    const derivedSeries = tag && tag.series ? tag.series : jobNameRaw.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
    if (!client || !derivedSeries) continue;

    const key = `${client.toLowerCase()}||${derivedSeries.toLowerCase()}`;
    if (!seriesMap[key]) {
      seriesMap[key] = {
        client,
        series: derivedSeries,
        tag,
        baseRev: tag && tag.baseRev > 0 ? tag.baseRev : rawRev,
        baseDc: tag && tag.baseDc > 0 ? tag.baseDc : parseMoney(colDirectCost !== -1 ? row[colDirectCost] : 0),
        sendDay: tag && tag.sendDay ? tag.sendDay : targetDay || 28,
        endStr: tag && tag.end ? tag.end : "",
        latestMonthYm: -1,
        latestRowIdx: i,
        monthSet: new Set(),
      };
    }
    const ym = rawStart.getFullYear() * 12 + rawStart.getMonth();
    seriesMap[key].monthSet.add(ym);
    if (ym >= seriesMap[key].latestMonthYm) {
      seriesMap[key].latestMonthYm = ym;
      seriesMap[key].latestRowIdx = i;
      if (tag && tag.series) seriesMap[key].tag = tag;
      if (tag && tag.baseRev > 0) seriesMap[key].baseRev = tag.baseRev;
      if (tag && tag.baseDc > 0) seriesMap[key].baseDc = tag.baseDc;
      if (tag && tag.end) seriesMap[key].endStr = tag.end;
    }
  }

  const now = new Date(nowDate);
  const currentYm = now.getFullYear() * 12 + now.getMonth();
  const maxRunwayYm = currentYm + 18;
  const seriesGroupsToCreate = [];
  let totalRowsToCreate = 0;

  Object.keys(seriesMap).forEach((k) => {
    const entry = seriesMap[k];
    if (entry.latestMonthYm < 0 || entry.baseRev <= 0) return;

    let endYm = maxRunwayYm;
    if (entry.endStr && entry.endStr !== "31-Dec-2050") {
      const parsedEnd = parseDateSafe(entry.endStr);
      if (parsedEnd) endYm = Math.min(maxRunwayYm, parsedEnd.getFullYear() * 12 + parsedEnd.getMonth());
    }
    if (endYm <= entry.latestMonthYm) return;

    const monthsToAdd = [];
    const startBuildYm = Math.max(entry.latestMonthYm + 1, currentYm);
    for (let ym = startBuildYm; ym <= endYm; ym++) {
      if (entry.monthSet.has(ym)) continue;
      monthsToAdd.push(ym);
    }
    if (monthsToAdd.length === 0) return;

    // Advance past any contiguous overflow/child rows belonging to the latest month row
    let insertAfterIdx = entry.latestRowIdx;
    const anchorClient = String(freshData[insertAfterIdx]?.[colClient] || "").trim().toLowerCase();
    const anchorJob = String(freshData[insertAfterIdx]?.[colJob] || "").trim().toLowerCase();
    while (insertAfterIdx + 1 < freshData.length) {
      const nextR = freshData[insertAfterIdx + 1] || [];
      const nClient = String(nextR[colClient] || "").trim().toLowerCase();
      const nJob = String(nextR[colJob] || "").trim().toLowerCase();
      const nType = String(nextR[colType] || "").trim();
      const nStart = nextR[colStart];
      const nVarTag = String(nextR[30] || "").trim();
      if (
        nClient === anchorClient &&
        nJob === anchorJob &&
        !nType &&
        (nStart === "" || nStart === null || nStart === undefined) &&
        nVarTag.indexOf("[VarRetainer]") !== 0
      ) {
        insertAfterIdx++;
      } else {
        break;
      }
    }

    seriesGroupsToCreate.push({
      entry,
      templateRow: freshData[entry.latestRowIdx],
      latestRowNum: entry.latestRowIdx + 1,
      insertAfterRow1: insertAfterIdx + 1,
      months: monthsToAdd,
    });
    totalRowsToCreate += monthsToAdd.length;
  });

  if (totalRowsToCreate === 0) return 0;

  // Insert bottom-most series first so row movements do not shift earlier insertAfterRow1 targets
  seriesGroupsToCreate.sort((a, b) => b.insertAfterRow1 - a.insertAfterRow1);

  const currentMax = confirmedTab.getMaxRows();
  const availableEmpty = currentMax - (trueLastRow + 1);
  if (availableEmpty < totalRowsToCreate) {
    confirmedTab.insertRowsAfter(currentMax, totalRowsToCreate - availableEmpty + 5);
  }

  const lastColCount = confirmedTab.getLastColumn();
  const zoneScanCols = Math.min(96, lastColCount);
  const formulaCache = Object.create(null);
  const getTemplateFormulas = (rowNum) => {
    if (!formulaCache[rowNum]) {
      formulaCache[rowNum] = confirmedTab.getFormulas(rowNum, 1, 1, lastColCount)[0];
    }
    return formulaCache[rowNum];
  };

  let created = 0;
  for (const group of seriesGroupsToCreate) {
    const { entry, templateRow, latestRowNum, insertAfterRow1, months } = group;
    const count = months.length;
    const tFormulas = getTemplateFormulas(latestRowNum);
    const revHasFormula = colRevenue !== -1 && Boolean(tFormulas[colRevenue]);
    const dcHasFormula = colDirectCost !== -1 && Boolean(tFormulas[colDirectCost]);
    const invAmtHasFormula = colInv1Amt !== -1 && Boolean(tFormulas[colInv1Amt]);

    let destStartRow1 = insertAfterRow1 + 1;
    if (destStartRow1 <= trueLastRow) {
      let sourceStartRow = trueLastRow + 2;
      while (sourceStartRow + count - 1 <= confirmedTab.getMaxRows()) {
        const blockVals = confirmedTab.getValues(sourceStartRow, 1, count, zoneScanCols);
        if (!blockVals.some((r) => isRowPopulatedInZones_(r))) break;
        sourceStartRow++;
      }
      if (sourceStartRow + count - 1 > confirmedTab.getMaxRows()) {
        confirmedTab.insertRowsAfter(confirmedTab.getMaxRows(), count + 5);
      }
      confirmedTab.moveRows(sourceStartRow, count, destStartRow1);
      confirmedTab.unhideRow(destStartRow1, count);
      trueLastRow += count;
    } else {
      while (destStartRow1 <= confirmedTab.getMaxRows()) {
        const destVals = confirmedTab.getValues(destStartRow1, 1, count, zoneScanCols);
        if (!destVals.some((r) => isRowPopulatedInZones_(r))) break;
        destStartRow1++;
      }
      if (destStartRow1 + count - 1 > confirmedTab.getMaxRows()) {
        confirmedTab.insertRowsAfter(confirmedTab.getMaxRows(), count + 5);
      }
    }

    for (let mIdx = 0; mIdx < count; mIdx++) {
      const ym = months[mIdx];
      const writeRow = destStartRow1 + mIdx;
      const y = Math.floor(ym / 12);
      const m = ym % 12;
      const maxDay = new Date(y, m + 1, 0).getDate();
      const startDate = new Date(y, m, 1);
      const endDate = new Date(y, m + 1, 0);
      const sendDate = new Date(y, m, Math.min(entry.sendDay || 28, maxDay));
      const mName = `${MONTHS_SHORT_3[m]} ${y}`;
      const jobTitle = `${entry.series} - ${mName}`;
      const endTag = entry.endStr || "31-Dec-2050";
      const cleanTagSeries = String(entry.series || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
      const aeTag = `[VarRetainer] ${cleanTagSeries} | baseRev:${entry.baseRev} | baseDC:${entry.baseDc} | end:${endTag} | day:${entry.sendDay}`;

      const setSafe = (colIdx0, val, isText = false) => {
        if (colIdx0 === -1) return;
        const safe = sanitizeSheetCell_(val);
        confirmedTab.setCell(writeRow, colIdx0 + 1, safe, { isRef: isText });
      };

      setSafe(colClient, entry.client);
      setSafe(colJob, jobTitle);
      if (colCode !== -1 && templateRow[colCode]) setSafe(colCode, templateRow[colCode]);
      if (colConfDate !== -1) setSafe(colConfDate, "");
      if (colLead !== -1 && templateRow[colLead]) setSafe(colLead, templateRow[colLead]);
      if (colVAT !== -1 && templateRow[colVAT]) setSafe(colVAT, templateRow[colVAT]);
      setSafe(30, aeTag, true);
      setSafe(colType, "Retainer");
      setSafe(colStart, startDate);
      setSafe(colEnd, endDate);

      if (revHasFormula && colRevenue === 32) {
        if (!confirmedTab.getFormula(writeRow, 9)) setSafe(8, entry.baseRev);
      } else if (colRevenue !== -1 && !confirmedTab.getFormula(writeRow, colRevenue + 1)) {
        setSafe(colRevenue, entry.baseRev);
      }

      if (dcHasFormula && colDirectCost === 33) {
        if (!confirmedTab.getFormula(writeRow, 11)) setSafe(10, entry.baseDc);
      } else if (colDirectCost !== -1 && !confirmedTab.getFormula(writeRow, colDirectCost + 1)) {
        setSafe(colDirectCost, entry.baseDc);
      }

      if (colInv1Amt !== -1 && !invAmtHasFormula && !confirmedTab.getFormula(writeRow, colInv1Amt + 1)) {
        setSafe(colInv1Amt, entry.baseRev);
      }
      if (colInv1SendDate !== -1) setSafe(colInv1SendDate, sendDate);
      if (colInv1Days !== -1) setSafe(colInv1Days, defaultDays || 30);
      if (colInv1Ref !== -1) {
        const rand = Math.floor(1000 + Math.random() * 9000);
        setSafe(colInv1Ref, `PLACE-INV-${MONTHS_SHORT_3[m]}-${String(y).slice(-2)}-${rand}`, true);
      }

      if (writeRow > trueLastRow) trueLastRow = writeRow;
      created++;
      logs.push(`[Variable Retainers - Confirmed] Rolled runway row ${writeRow}: ${entry.client} | ${jobTitle}`);
    }
  }

  return created;
}

export function runRetainerSheetAudit_({
  confirmedTab,
  alertTab,
  targetDay = 28,
  defaultDays = 30,
  retainerDurMode = "Raw date rounding",
  nowDate = new Date(),
} = {}) {
  const sheetName = confirmedTab.name;
  const data = confirmedTab.getValues();
  const headers = (data[0] || []).map((h) => String(h || "").trim().toLowerCase());
  const normHeaders = headers.map((h) => h.replace(/[^a-z0-9]/g, ""));
  const getIdx = (name) => {
    const idx = headers.indexOf(name.toLowerCase());
    if (idx !== -1) return idx;
    return normHeaders.indexOf(name.toLowerCase().replace(/[^a-z0-9]/g, ""));
  };

  const isConfTab = sheetName === "Confirmed";
  const colClient = getIdx("Client");
  const colJob = getIdx("Job name");
  const colRevenue = getIdx("Revenue (Proj total / Ongoing pm) - excl VAT");
  const colRech = isConfTab ? getIdx("Recharged expenses (excl VAT)") : -1;
  const colVAT = getIdx("VAT?");
  const colType = getIdx("Project / retainer");
  const colStart = getIdx("Start date");
  const colEnd = getIdx("End date");
  const colInv1Amt = getIdx("Project invoice 1 / monthly retainer (excl VAT)");
  const colInv1Rech = isConfTab ? getIdx("Inv 1 of which rechgd") : -1;
  const colInv1Date = getIdx("Inv 1 SEND date");

  const parseMoney = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const clean = String(val).replace(/[^0-9.-]/g, "");
    return parseFloat(clean) || 0;
  };

  if (colType === -1 || colRevenue === -1 || colStart === -1 || colEnd === -1) {
    return { count: 0, logs: ["Error: Missing critical columns in " + sheetName], flagAlertSheet: false };
  }

  let trueLastRow = 0;
  const z3EndCol = isConfTab ? 62 : 60;
  for (let r = data.length - 1; r >= 0; r--) {
    const row = data[r];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (colRech !== -1 && isNonZeroRecharged_(row[colRech]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, z3EndCol).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = r + 1;
      break;
    }
  }

  let fixesApplied = 0;
  const jobsToExpand = [];
  const logs = [];
  const rangesToClear = [];
  let flagAlertSheet = false;

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (!row[colClient] && !row[colJob]) continue;
    const rawType = String(row[colType]);
    if (isVariableRetainerRow_(row)) continue;

    if (rawType.trim().toLowerCase().includes("retainer")) {
      const parseDateSafe = (d, fallback) => {
        if (d === null || d === undefined || d === "") return fallback;
        if (d instanceof Date) return Number.isNaN(d.getTime()) ? fallback : d;
        if (typeof d === "number" && d > 20000 && d < 90000) {
          return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
        }
        const s = String(d).trim();
        if (/^\d{5}(?:\.\d+)?$/.test(s)) {
          const n = parseFloat(s);
          if (n > 20000 && n < 90000) return new Date(EPOCH_1899_MS + Math.round(n * 86400000));
        }
        const parsed = new Date(d);
        return Number.isNaN(parsed.getTime()) ? fallback : parsed;
      };

      const monthlyFee = parseMoney(row[colRevenue]);
      const start = parseDateSafe(row[colStart], null);
      const end = parseDateSafe(row[colEnd], new Date(2050, 11, 31));
      if (monthlyFee <= 0 || !start || Number.isNaN(start.getTime())) continue;
      if (end && !Number.isNaN(end.getTime()) && end.getFullYear() < 2035 && end.getTime() < start.getTime()) continue;

      const parentRechAmt = colInv1Rech !== -1 ? parseMoney(row[colInv1Rech]) : 0;
      const parentInvAmt = Math.max(0, parseMoney(row[colInv1Amt]) - parentRechAmt);
      if (parentInvAmt > 0) continue;

      const fuzzy = (str) => String(str || "").toLowerCase().replace(/&/g, "and").replace(/\s+/g, "");
      const parentJobFuzzy = fuzzy(row[colJob]);

      let childCount = 0;
      let lastDate = new Date(start);
      let maxChildDate = null;
      const childEntries = [];

      for (let j = i + 1; j < data.length; j++) {
        const nextRow = data[j];
        if (nextRow[colStart] || parseMoney(nextRow[colRevenue]) > 0 || (colRech !== -1 && parseMoney(nextRow[colRech]) > 0)) {
          break;
        }
        if (fuzzy(nextRow[colJob]) === parentJobFuzzy) {
          childCount++;
          const childRechAmt = colInv1Rech !== -1 ? parseMoney(nextRow[colInv1Rech]) : 0;
          const amt = Math.max(0, parseMoney(nextRow[colInv1Amt]) - childRechAmt);
          const rowDate = parseDateSafe(nextRow[colInv1Date], null);
          if (rowDate) {
            if (!maxChildDate || rowDate.getTime() > maxChildDate.getTime()) maxChildDate = rowDate;
            lastDate = maxChildDate;
          }
          childEntries.push({ rowIdx: j, date: rowDate, amt });
        } else {
          break;
        }
      }

      let childDates = childEntries.map((e) => e.date).filter(Boolean);
      const childAmts = childEntries.map((e) => e.amt).filter((a) => a > 0);

      let intervalMonths = 1;
      const rawTypeLower = rawType.trim().toLowerCase();
      if (rawTypeLower.includes("quarter")) intervalMonths = 3;
      else if (rawTypeLower.includes("semi-annual") || rawTypeLower.includes("semiannual") || rawTypeLower.includes("half"))
        intervalMonths = 6;
      else if (rawTypeLower.includes("annual") || rawTypeLower.includes("year")) intervalMonths = 12;
      else if (rawTypeLower.includes("bi-month") || rawTypeLower.includes("bimonth")) intervalMonths = 2;
      else if (rawTypeLower.includes("month")) intervalMonths = 1;
      else {
        let inferredFromAmount = 0;
        if (monthlyFee > 0 && childAmts.length > 0) {
          const candidateMultiples = [2, 3, 6, 12];
          for (let mi = 0; mi < candidateMultiples.length; mi++) {
            const m = candidateMultiples[mi];
            if (childAmts.every((a) => Math.abs(a / monthlyFee - m) <= 0.15)) {
              inferredFromAmount = m;
              break;
            }
          }
        }
        if (inferredFromAmount > 0 && (childDates.length < 2 || inferredFromAmount >= 3)) {
          intervalMonths = inferredFromAmount;
        } else if (childDates.length >= 2) {
          const sortedDates = childDates.slice().sort((a, b) => a.getTime() - b.getTime());
          const diffs = [];
          for (let k = 0; k < sortedDates.length - 1; k++) {
            const cd1 = sortedDates[k];
            const cd2 = sortedDates[k + 1];
            const calDiff = cd2.getFullYear() * 12 + cd2.getMonth() - (cd1.getFullYear() * 12 + cd1.getMonth());
            if (calDiff > 0) diffs.push(calDiff);
          }
          if (diffs.length > 0) {
            const counts = Object.create(null);
            let maxC = 0;
            let modeInt = 1;
            for (const val of diffs) {
              counts[val] = (counts[val] || 0) + 1;
              if (counts[val] > maxC) {
                maxC = counts[val];
                modeInt = val;
              }
            }
            intervalMonths = modeInt;
          }
        }
      }

      if (childCount === 0) {
        const prevMonth = new Date(start.getFullYear(), start.getMonth() - intervalMonths, 1);
        const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
        lastDate = new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(targetDay, maxDayPrev));
      }

      const isFiniteEnd = end && !Number.isNaN(end.getTime()) && end.getFullYear() < 2035;
      const safeDuration = isFiniteEnd ? computeInclusiveRetainerMonths_(start, end, retainerDurMode) : 999;
      const effectiveEndVal = isFiniteEnd
        ? start.getFullYear() * 12 + start.getMonth() + safeDuration - 1
        : 2050 * 12 + 11;

      let timingMonthAdjust = 0;
      if (childDates.length > 0 && !Number.isNaN(start.getTime())) {
        const firstSent = childDates[0];
        const firstWindowStart = new Date(start.getFullYear(), start.getMonth() - intervalMonths, 1);
        const firstWindowEnd = new Date(start.getFullYear(), start.getMonth() + 2 * intervalMonths, 0, 23, 59, 59);
        if (firstSent.getTime() >= firstWindowStart.getTime() && firstSent.getTime() <= firstWindowEnd.getTime()) {
          let beforeVotes = 0;
          let duringVotes = 0;
          let afterVotes = 0;
          for (let di = 0; di < childDates.length; di++) {
            const sent = childDates[di];
            const prevStart = new Date(start.getFullYear(), start.getMonth() + (di - 1) * intervalMonths, 1);
            const prevEnd = new Date(start.getFullYear(), start.getMonth() + di * intervalMonths, 0, 23, 59, 59);
            const pStart = new Date(start.getFullYear(), start.getMonth() + di * intervalMonths, 1);
            const pEnd = new Date(start.getFullYear(), start.getMonth() + (di + 1) * intervalMonths, 0, 23, 59, 59);
            const nextStart = new Date(start.getFullYear(), start.getMonth() + (di + 1) * intervalMonths, 1);
            const nextEnd = new Date(start.getFullYear(), start.getMonth() + (di + 2) * intervalMonths, 0, 23, 59, 59);
            if (sent.getTime() >= prevStart.getTime() && sent.getTime() <= prevEnd.getTime()) beforeVotes++;
            else if (sent.getTime() >= nextStart.getTime() && sent.getTime() <= nextEnd.getTime()) afterVotes++;
            else if (sent.getTime() >= pStart.getTime() && sent.getTime() <= pEnd.getTime()) duringVotes++;
          }
          const totalVotes = beforeVotes + duringVotes + afterVotes;
          if (totalVotes > 0) {
            if (beforeVotes / totalVotes >= 2 / 3) timingMonthAdjust = 1;
            else if (afterVotes / totalVotes >= 2 / 3) timingMonthAdjust = -1;
          }
        }
      }

      if (childCount > 0) {
        let stopTrimming = false;
        let trimCount = 0;
        for (let c = childCount - 1; c >= 0; c--) {
          if (stopTrimming) break;
          const childDataIdx = i + 1 + c;
          let childMonthVal = 0;
          const rowDateRaw = data[childDataIdx][colInv1Date];
          const parsedRowDate = parseDateSafe(rowDateRaw, null);
          if (parsedRowDate) {
            childMonthVal = parsedRowDate.getFullYear() * 12 + parsedRowDate.getMonth();
          } else {
            const childStart = new Date(start);
            childStart.setMonth(childStart.getMonth() + c * intervalMonths);
            childMonthVal = childStart.getFullYear() * 12 + childStart.getMonth();
          }

          if (childMonthVal + timingMonthAdjust > effectiveEndVal) {
            let hasActual = false;
            for (let s = 1; s <= 3; s++) {
              const possibleInvRefs = [`Inv ${s} no`, `Invoice ${s} number`, `Inv ${s} id`, `Inv ${s} ref`];
              let invRefCol = -1;
              for (const pr of possibleInvRefs) {
                const idx = getIdx(pr);
                if (idx !== -1) {
                  invRefCol = idx;
                  break;
                }
              }
              const invRef = invRefCol !== -1 ? String(data[childDataIdx][invRefCol] || "").toUpperCase() : "";
              if (invRef && invRef !== "0" && !isPlaceholderInvoice_(invRef)) hasActual = true;

              const possibleExpRefs = [`Direct inv ${s} app id`, `Dir inv ${s} app id`];
              let expRefCol = -1;
              for (const pr of possibleExpRefs) {
                const idx = getIdx(pr);
                if (idx !== -1) {
                  expRefCol = idx;
                  break;
                }
              }
              const expRef = expRefCol !== -1 ? String(data[childDataIdx][expRefCol] || "").toUpperCase() : "";
              if (expRef && expRef !== "0" && !isPlaceholderExpense_(expRef)) hasActual = true;
            }

            if (hasActual) {
              stopTrimming = true;
              logs.push(
                `⚠️ WARNING: Retainer shrunk, but unable to trim excess child row ${childDataIdx + 1} for ${row[colClient]} | ${row[colJob]} due to actuals in row.`
              );
              flagAlertSheet = true;
            } else {
              const rowNum = childDataIdx + 1;
              rangesToClear.push(`A${rowNum}:AN${rowNum}`);
              rangesToClear.push(isConfTab ? `AP${rowNum}:BJ${rowNum}` : `AP${rowNum}:BH${rowNum}`);
              rangesToClear.push(`BX${rowNum}:CR${rowNum}`);
              confirmedTab.shiftRowGroupDepth(rowNum, 1, -1);
              confirmedTab.unhideRow(rowNum, 1);
              trimCount++;
              flagAlertSheet = true;
            }
          } else {
            stopTrimming = true;
          }
        }

        if (trimCount > 0) {
          logs.push(
            `[Retainers - ${sheetName}] Trimmed ${trimCount} excess child row(s) (Parent Row: ${i + 1}) for ${row[colClient]} | ${row[colJob]}`
          );
          fixesApplied++;
          childEntries.splice(Math.max(0, childEntries.length - trimCount), trimCount);
          childCount = childEntries.length;
          childDates = childEntries.map((e) => e.date).filter(Boolean);
          if (childDates.length > 0) {
            lastDate = childDates.reduce((m, d) => (d.getTime() > m.getTime() ? d : m), childDates[0]);
          } else {
            const prevMonthT = new Date(start.getFullYear(), start.getMonth() - intervalMonths, 1);
            const maxDayPrevT = new Date(prevMonthT.getFullYear(), prevMonthT.getMonth() + 1, 0).getDate();
            lastDate = new Date(prevMonthT.getFullYear(), prevMonthT.getMonth(), Math.min(targetDay, maxDayPrevT));
          }
        }
      }

      const today = new Date(nowDate);
      const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
      const endVal = effectiveEndVal;
      if (isFiniteEnd && effectiveEndVal < currentMonthVal) continue;

      let pastCount = 0;
      childDates.forEach((d) => {
        if (d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust <= currentMonthVal) pastCount++;
      });
      if (childDates.length === 0) {
        let probeIdx = 1;
        while (true) {
          const probeDate = new Date(lastDate.getFullYear(), lastDate.getMonth() + probeIdx * intervalMonths, 1);
          const probeVal = probeDate.getFullYear() * 12 + probeDate.getMonth();
          if (probeVal > currentMonthVal || probeVal > endVal) break;
          pastCount++;
          probeIdx++;
        }
      }

      const targetCount = pastCount + Math.ceil(18 / intervalMonths);
      const perInvoiceFee = Math.round(monthlyFee * intervalMonths * 100) / 100;

      if (childCount < targetCount) {
        let maxToAdd = targetCount - childCount;
        if (isFiniteEnd) {
          const maxTotalRows = Math.max(1, Math.ceil(safeDuration / intervalMonths));
          const maxByRowCount = Math.max(0, maxTotalRows - childCount);
          let coveredMonths = 0;
          for (let ce = 0; ce < childEntries.length; ce++) {
            const cAmt = childEntries[ce].amt;
            coveredMonths +=
              cAmt > 0 && monthlyFee > 0 ? Math.max(1, Math.round(cAmt / monthlyFee)) : intervalMonths;
          }
          const maxByCovered = Math.ceil(Math.max(0, safeDuration - coveredMonths) / intervalMonths);
          maxToAdd = Math.min(maxToAdd, maxByRowCount, maxByCovered);
        }
        let rowsToAdd = 0;
        for (let k = 0; k < maxToAdd; k++) {
          const nextTestDate = new Date(lastDate.getFullYear(), lastDate.getMonth() + (k + 1) * intervalMonths, 1);
          const testVal = nextTestDate.getFullYear() * 12 + nextTestDate.getMonth();
          if (testVal + timingMonthAdjust > endVal) break;
          rowsToAdd++;
        }
        if (rowsToAdd > 0) {
          jobsToExpand.push({
            parentRow: i + 1,
            insertAfter: i + 1 + childCount,
            count: rowsToAdd,
            baseDate: lastDate,
            sendDay: childDates.length > 0 ? lastDate.getDate() : targetDay,
            client: row[colClient],
            job: row[colJob],
            fee: perInvoiceFee,
            vat: colVAT !== -1 ? row[colVAT] : "",
            interval: intervalMonths,
          });
          logs.push(
            `[Retainers - ${sheetName}] Added ${rowsToAdd} child row(s) (Parent Row: ${i + 1}) for ${row[colClient]} | ${row[colJob]}`
          );
        }
      }
    }
  }

  const hasVarRetainers = isConfTab && data.some((r, idx) => idx > 0 && isVariableRetainerRow_(r));
  if (jobsToExpand.length === 0 && fixesApplied === 0 && !hasVarRetainers) {
    return { count: 0, logs: [], flagAlertSheet: false };
  }

  for (const a1 of rangesToClear) {
    confirmedTab.clearA1Range(a1);
  }

  if (jobsToExpand.length > 0) {
    jobsToExpand.sort((a, b) => b.insertAfter - a.insertAfter);
  }

  const isRowPopulatedInZones_ = (row) => {
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (colRech !== -1 && isNonZeroRecharged_(row[colRech]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, z3EndCol).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    return z1 || z2 || z3 || z4;
  };

  const colInv1SendDate = getIdx("Inv 1 SEND date");
  const colInv1Days = getIdx("Inv 1 days to pay");
  const zoneScanCols = Math.min(96, confirmedTab.getLastColumn());

  jobsToExpand.forEach((job) => {
    const rowsToCreate = job.count;
    let currentMax = confirmedTab.getMaxRows();
    let availableEmpty = currentMax - (trueLastRow + 1);
    if (availableEmpty < rowsToCreate) {
      confirmedTab.insertRowsAfter(currentMax, rowsToCreate - availableEmpty + 5);
      currentMax = confirmedTab.getMaxRows();
    }

    let sourceStartRow = trueLastRow + 2;
    const checkVals = confirmedTab.getValues(sourceStartRow, 1, rowsToCreate, zoneScanCols);
    if (checkVals.some(isRowPopulatedInZones_)) {
      const freshData = confirmedTab.getValues(1, 1, currentMax, zoneScanCols);
      for (let r = freshData.length - 1; r >= 0; r--) {
        if (isRowPopulatedInZones_(freshData[r])) {
          trueLastRow = r + 1;
          break;
        }
      }
      availableEmpty = currentMax - (trueLastRow + 1);
      if (availableEmpty < rowsToCreate) {
        confirmedTab.insertRowsAfter(currentMax, rowsToCreate - availableEmpty + 5);
      }
      sourceStartRow = trueLastRow + 2;
    }

    confirmedTab.moveRows(sourceStartRow, rowsToCreate, job.insertAfter + 1);
    trueLastRow += rowsToCreate;

    const startWriteRow = job.insertAfter + 1;
    const cleanClient = sanitizeSheetCell_(job.client);
    const cleanJob = sanitizeSheetCell_(job.job);
    const cleanVat = colVAT !== -1 ? sanitizeSheetCell_(job.vat) : "";

    const clientVals = [];
    const jobVals = [];
    const clientJobVals = [];
    const vatVals = [];
    const feeVals = [];
    const dateVals = [];
    const daysVals = [];
    const dateDaysVals = [];

    for (let m = 0; m < rowsToCreate; m++) {
      const monthOffset = (m + 1) * job.interval;
      const desiredDay = job.sendDay || targetDay;
      const targetMonthFirst = new Date(job.baseDate.getFullYear(), job.baseDate.getMonth() + monthOffset, 1);
      const maxDaysInMonth = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth() + 1, 0).getDate();
      const invDate = new Date(
        targetMonthFirst.getFullYear(),
        targetMonthFirst.getMonth(),
        Math.min(desiredDay, maxDaysInMonth)
      );
      clientVals.push([cleanClient]);
      jobVals.push([cleanJob]);
      clientJobVals.push([cleanClient, cleanJob]);
      vatVals.push([cleanVat]);
      feeVals.push([job.fee]);
      dateVals.push([invDate]);
      daysVals.push([defaultDays]);
      dateDaysVals.push([invDate, defaultDays]);
    }

    if (colClient !== -1 && colJob === colClient + 1) {
      confirmedTab.setRangeValues(startWriteRow, colClient + 1, clientJobVals);
    } else {
      if (colClient !== -1) confirmedTab.setRangeValues(startWriteRow, colClient + 1, clientVals);
      if (colJob !== -1) confirmedTab.setRangeValues(startWriteRow, colJob + 1, jobVals);
    }
    if (colVAT !== -1) confirmedTab.setRangeValues(startWriteRow, colVAT + 1, vatVals);
    if (colInv1Amt !== -1) confirmedTab.setRangeValues(startWriteRow, colInv1Amt + 1, feeVals);
    if (colInv1SendDate !== -1 && colInv1Days === colInv1SendDate + 1) {
      confirmedTab.setRangeValues(startWriteRow, colInv1SendDate + 1, dateDaysVals);
    } else {
      if (colInv1SendDate !== -1) confirmedTab.setRangeValues(startWriteRow, colInv1SendDate + 1, dateVals);
      if (colInv1Days !== -1) confirmedTab.setRangeValues(startWriteRow, colInv1Days + 1, daysVals);
    }

    if (confirmedTab.getRowGroupDepth(startWriteRow) === 0) {
      confirmedTab.shiftRowGroupDepth(startWriteRow, rowsToCreate, 1);
    }
    fixesApplied++;
  });

  if (hasVarRetainers) {
    const varFixes = rollVariableRetainerRunways_(confirmedTab, targetDay, defaultDays, logs, nowDate);
    if (varFixes > 0) {
      fixesApplied += varFixes;
      flagAlertSheet = true;
    }
  }
  if (flagAlertSheet && alertTab) {
    alertTab.setCell(2, 44, true, { recordRemote: false }); // DataChgAlert!AR2
  }

  return { count: fixesApplied, logs, flagAlertSheet };
}

export function evaluateProcessRetainerAudit_({
  keyInfoTab,
  alertTab,
  confirmedTab,
  nowDate = new Date(),
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Retainer Audit - " + e.message], hasError: true, error: e.message };
  }
  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Retainer Audit - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }
  const retainerDayVal = alertTab ? getTabCellValue_(alertTab, "B51") : "";
  const targetDay = parseInt(retainerDayVal, 10) > 0 ? parseInt(retainerDayVal, 10) : 28;
  const defaultDays = parseInt(alertTab ? getTabCellValue_(alertTab, "B52") : "", 10) || 30;
  const retainerDurMode = safeGetKeyInfoRetainerDur_(keyInfoTab);

  const res = runRetainerSheetAudit_({
    confirmedTab,
    alertTab,
    targetDay,
    defaultDays,
    retainerDurMode,
    nowDate,
  });
  return { count: res.count, logs: res.logs, flagAlertSheet: Boolean(res.flagAlertSheet) };
}

// ============================================================================
// 6. INVOICE GAP AUDIT (`5_Agent_Receiver.gs:2487-3792`)
// ============================================================================

function writeInvoiceManualEntry_(
  tab,
  row,
  slot,
  amount,
  dateObj,
  descType,
  defaultDays,
  rangesToFormatArray,
  existingRow,
  rechAmount = 0
) {
  const dateStr =
    dateObj instanceof Date
      ? `${MONTHS_SHORT_3[dateObj.getMonth()]}-${String(dateObj.getFullYear()).slice(-2)}`
      : "UNK";
  const rand = Math.floor(1000 + Math.random() * 9000);
  const manualID = `PLACE-INV-${dateStr}-${rand}`;

  const writeAndTrack = (colIdx, value, isText = false) => {
    if (colIdx !== -1) {
      if (existingRow && existingRow[colIdx] !== undefined) {
        const existingVal = existingRow[colIdx];
        if (existingVal === value || (typeof value === "number" && Math.abs(existingVal - value) < 0.001)) {
          return;
        }
      }
      const sanitized = sanitizeSheetCell_(value);
      tab.setCell(row, colIdx + 1, sanitized, { isRef: isText });
      if (existingRow) existingRow[colIdx] = sanitized;
      if (rangesToFormatArray) rangesToFormatArray.push(`${colIdx0ToLetter(colIdx)}${row}`);
    }
  };

  if (slot.desc !== -1) writeAndTrack(slot.desc, `Placeholder - ${descType}`);
  if (slot.amt !== -1) writeAndTrack(slot.amt, amount);
  if (slot.date !== -1 && dateObj instanceof Date) writeAndTrack(slot.date, dateObj);
  if (slot.id !== -1) {
    const currentId = existingRow && existingRow[slot.id] !== undefined ? String(existingRow[slot.id] || "") : "";
    if (!isPlaceholderInvoice_(currentId)) {
      writeAndTrack(slot.id, String(manualID), true);
    }
  }
  if (slot.status !== -1) {
    const currentStatus =
      existingRow && existingRow[slot.status] !== undefined ? String(existingRow[slot.status] || "") : "";
    if (currentStatus !== "") {
      tab.setCell(row, slot.status + 1, "");
      if (existingRow) existingRow[slot.status] = "";
    }
  }
  if (slot.days !== -1) {
    const daysToUse = defaultDays && defaultDays > 0 ? defaultDays : 30;
    writeAndTrack(slot.days, daysToUse);
  }
  if (slot.dueDate !== -1 && dateObj instanceof Date) {
    const dueObj = new Date(dateObj);
    const daysToUse = defaultDays && defaultDays > 0 ? defaultDays : 30;
    dueObj.setDate(dateObj.getDate() + daysToUse);
    writeAndTrack(slot.dueDate, dueObj);
  }
  if (slot.rech !== undefined && slot.rech !== -1) {
    const desiredRech = rechAmount && rechAmount > 0.005 ? Math.round(rechAmount * 100) / 100 : "";
    const existingRechRaw = existingRow ? existingRow[slot.rech] : undefined;
    const hasExistingRech =
      existingRow && existingRechRaw !== undefined && String(existingRechRaw ?? "").trim() !== "";
    const existingRechNum = parseFloat(String(existingRechRaw ?? "").replace(/[^0-9.-]/g, "")) || 0;
    if (desiredRech === "") {
      if (hasExistingRech || !existingRow) {
        tab.setCell(row, slot.rech + 1, "");
        if (existingRow) existingRow[slot.rech] = "";
      }
      if (slot.cm !== undefined && slot.cm !== -1 && (!existingRow || String(existingRow[slot.cm] ?? "").trim() !== "")) {
        tab.setCell(row, slot.cm + 1, "");
        if (existingRow) existingRow[slot.cm] = "";
      }
    } else if (!existingRow || !hasExistingRech || Math.abs(existingRechNum - desiredRech) >= 0.01) {
      tab.setCell(row, slot.rech + 1, desiredRech);
      if (existingRow) existingRow[slot.rech] = desiredRech;
    }
  }
}

function clearInvoiceSlot_(row, slot, rangesToClearArray, rowArr) {
  const add = (colIdx) => {
    if (colIdx !== undefined && colIdx !== -1) {
      if (rangesToClearArray) rangesToClearArray.push(`${colIdx0ToLetter(colIdx)}${row}`);
      if (rowArr) rowArr[colIdx] = "";
    }
  };
  add(slot.desc);
  add(slot.amt);
  add(slot.date);
  add(slot.id);
  add(slot.status);
  add(slot.days);
  add(slot.dueDate);
  add(slot.rech);
  add(slot.cm);
}

export function cleanupEmptyTrailingProjectChildRows_(
  tab,
  sheetName,
  data,
  parentIdx,
  childCount,
  cols,
  rangesToClearArray,
  logs
) {
  if (!tab || !Array.isArray(data) || parentIdx < 1 || childCount <= 0) return 0;
  const parentRow = data[parentIdx];
  if (!parentRow) return 0;

  const { colClient, colJobName, colVAT, colType, colStart, colRevenue, colRech } = cols || {};
  const rawType =
    colType !== undefined && colType !== -1
      ? String(parentRow[colType] || "").toLowerCase()
      : String(parentRow[35] || "").toLowerCase();
  if (rawType.includes("retainer") && !isVariableRetainerRow_(parentRow)) return 0;

  const isConfTab = sheetName === "Confirmed";
  const invStarts = [41, 48, 55];
  const invWidth = isConfTab ? 7 : 5;
  const expStarts = [75, 82, 89];

  const hasMoney = (v) => {
    if (typeof v === "number") return Math.abs(v) > 0.005;
    if (v === undefined || v === null || v === "") return false;
    const n = parseFloat(String(v).replace(/[^0-9.-]/g, ""));
    return !Number.isNaN(n) && Math.abs(n) > 0.005;
  };
  const isRowSlotsEmpty = (rArr) => {
    for (const base of invStarts) {
      if (hasMoney(rArr[base])) return false;
      for (let k = 1; k < invWidth; k++) {
        if (k === 5 && hasMoney(rArr[base + k])) return false;
        if (k !== 5 && String(rArr[base + k] ?? "").trim() !== "") return false;
      }
    }
    for (const base of expStarts) {
      if (String(rArr[base] ?? "").trim() !== "") return false;
      if (hasMoney(rArr[base + 1])) return false;
      if (String(rArr[base + 3] ?? "").trim() !== "") return false;
      if (String(rArr[base + 5] ?? "").trim() !== "") return false;
      if (String(rArr[base + 6] ?? "").trim() !== "") return false;
    }
    return true;
  };

  let cleaned = 0;
  for (let c = childCount; c >= 1; c--) {
    const dataIdx = parentIdx + c;
    const rArr = data[dataIdx];
    if (!rArr) break;

    const hasParentMarker =
      String(rArr[2] ?? "").trim() !== "" ||
      String(rArr[35] ?? "").trim() !== "" ||
      String(rArr[37] ?? "").trim() !== "" ||
      String(rArr[38] ?? "").trim() !== "" ||
      (colType !== undefined && colType !== -1 && String(rArr[colType] ?? "").trim() !== "") ||
      (colStart !== undefined && colStart !== -1 && String(rArr[colStart] ?? "").trim() !== "") ||
      hasMoney(rArr[32]) ||
      hasMoney(rArr[33]) ||
      (colRevenue !== undefined && colRevenue !== -1 && hasMoney(rArr[colRevenue])) ||
      (isConfTab && (hasMoney(rArr[17]) || (colRech !== undefined && colRech !== -1 && hasMoney(rArr[colRech]))));
    if (hasParentMarker) break;
    if (!isRowSlotsEmpty(rArr)) break;

    const rowNum = dataIdx + 1;
    const effClientCol = colClient !== undefined && colClient !== -1 ? colClient : 0;
    const effJobCol = colJobName !== undefined && colJobName !== -1 ? colJobName : 1;
    const effVatCol = colVAT !== undefined && colVAT !== -1 ? colVAT : 34;
    const jobLabel = `${rArr[effClientCol] || parentRow[effClientCol] || "Unknown"} | ${rArr[effJobCol] || parentRow[effJobCol] || ""}`;

    if (Array.isArray(rangesToClearArray)) {
      rangesToClearArray.push(
        `${colIdx0ToLetter(effClientCol)}${rowNum}`,
        `${colIdx0ToLetter(effJobCol)}${rowNum}`,
        `${colIdx0ToLetter(effVatCol)}${rowNum}`
      );
    } else {
      tab.clearRange(rowNum, effClientCol + 1, 1, 1);
      tab.clearRange(rowNum, effJobCol + 1, 1, 1);
      tab.clearRange(rowNum, effVatCol + 1, 1, 1);
    }
    rArr[effClientCol] = "";
    rArr[0] = "";
    rArr[effJobCol] = "";
    rArr[1] = "";
    rArr[effVatCol] = "";
    rArr[34] = "";

    // Clear invoice & expense slot columns so stray blank-evaluating formulas (e.g. =AG46) are wiped
    for (const base of invStarts) {
      const startCol = colIdx0ToLetter(base);
      const endCol = colIdx0ToLetter(base + invWidth - 1);
      if (Array.isArray(rangesToClearArray)) {
        rangesToClearArray.push(`${startCol}${rowNum}:${endCol}${rowNum}`);
      } else {
        tab.clearRange(rowNum, base + 1, 1, invWidth);
      }
      for (let k = 0; k < invWidth; k++) rArr[base + k] = "";
    }
    for (const base of expStarts) {
      const startCol = colIdx0ToLetter(base);
      const endCol = colIdx0ToLetter(base + 6);
      if (Array.isArray(rangesToClearArray)) {
        rangesToClearArray.push(`${startCol}${rowNum}:${endCol}${rowNum}`);
      } else {
        tab.clearRange(rowNum, base + 1, 1, 7);
      }
      for (let k = 0; k < 7; k++) rArr[base + k] = "";
    }

    tab.shiftRowGroupDepth(rowNum, 1, -1);
    tab.unhideRow(rowNum, 1);
    cleaned++;
    if (Array.isArray(logs)) {
      logs.push(`[${sheetName}] Removed Empty Project Child Row: Row ${rowNum}, ${jobLabel}`);
    }
  }
  return cleaned;
}

export function runInvoiceSheetAudit_({
  sheetTab,
  calcsTab,
  logicMode = "50-50",
  retainerDay = 28,
  defaultDays = 30,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  const sheetName = sheetTab.name;
  const data = sheetTab.getValues();
  if (data.length < 1) return { count: 0, logs: [], overflowRowsCreated: 0 };
  const headers = (data[0] || []).map((h) => String(h || "").trim().toLowerCase());
  if (calcsTab != null) {
    const calcsCheck = detectCollapsedCalcsTab_(calcsTab, sheetTab);
    if (calcsCheck.collapsed) {
      return { count: 0, logs: [calcsCheck.reason], overflowRowsCreated: 0 };
    }
  }
  const calcData = calcsTab ? calcsTab.getValues() : [];
  const calcHeaders = calcData.length > 0 ? (calcData[0] || []).map((h) => String(h || "").trim().toLowerCase()) : [];
  const rawCalcStartCol = calcHeaders.indexOf("start month");
  const rawCalcEndCol = calcHeaders.indexOf("end month");
  const maxCalcCols = Math.max(calcHeaders.length, calcData[1]?.length || 0, calcData[2]?.length || 0);
  const calcStartCol = rawCalcStartCol !== -1 ? rawCalcStartCol : (maxCalcCols > 147 ? 146 : -1);
  const calcEndCol = rawCalcEndCol !== -1 ? rawCalcEndCol : (maxCalcCols > 147 ? 147 : -1);

  let updates = 0;
  const logs = [];
  const rangesToClear = [];
  const rangesToFormat = [];
  const daysVal = defaultDays && defaultDays > 0 ? defaultDays : 30;

  const parseMoney_ = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const clean = String(val).replace(/[^0-9.-]/g, "");
    return parseFloat(clean) || 0;
  };
  const normHeaders = headers.map((h) => h.replace(/[^a-z0-9]/g, ""));
  const getIdx = (input) => {
    const names = Array.isArray(input) ? input : [input];
    for (const name of names) {
      const lower = name.toLowerCase();
      let idx = headers.indexOf(lower);
      if (idx !== -1) return idx;
      idx = normHeaders.indexOf(lower.replace(/[^a-z0-9]/g, ""));
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const isConfTab = sheetName === "Confirmed";
  const colType = getIdx(["Project / retainer", "Type"]);
  const colRevenue = getIdx(["Revenue (Proj total / Ongoing pm) - excl VAT", "Revenue", "Est. Revenue", "Fee"]);
  const colRech = isConfTab ? getIdx(["Recharged expenses (excl VAT)"]) : -1;
  const colStart = getIdx("Start date");
  const colEnd = getIdx("End date");
  const colJobName = getIdx(["Job name", "Job", "Project name"]);
  const colClient = getIdx(["Client"]);
  const colInvSend = getIdx(["Inv 1 SEND date", "Inv 1 date", "Est. inv 1 date"]);
  const colVAT = getIdx(["VAT?"]);
  const colLikelihood = getIdx(["% likel.", "Likelihood", "Probability"]);
  const colCopied = getIdx(["Copied to confirmed tab?", "Copied to conf. tab?", "Copied to conf tab?"]);

  const slots = [1, 2, 3].map((i) => ({
    index: i - 1,
    amt: getIdx([
      `Inv ${i} amt`,
      `Invoice ${i} amount`,
      `Inv ${i} amount`,
      `Project invoice ${i} (excl VAT)`,
      `Project invoice ${i} / monthly retainer (excl VAT)`,
    ]),
    date: getIdx([`Inv ${i} SEND date`, `Inv ${i} date`, `Invoice ${i} date`]),
    desc: getIdx([`Inv ${i} descr.`, `Invoice ${i} description`, `Inv ${i} details`]),
    id: getIdx([`Inv ${i} no`, `Invoice ${i} number`, `Inv ${i} id`, `Inv ${i} ref`]),
    status: getIdx([`Inv ${i} status`, `Invoice ${i} status`]),
    days: getIdx([`Inv ${i} days to pay`, `Invoice ${i} days to pay`, `Project invoice ${i} days to pay`]),
    dueDate: getIdx([`Inv ${i} due date`, `Invoice ${i} due date`]),
    rech: isConfTab ? getIdx([`Inv ${i} of which rechgd`]) : -1,
    cm: isConfTab ? getIdx([`Inv ${i} cost month`]) : -1,
  }));

  if (colRevenue === -1) return { count: 0, logs: [] };

  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  const targetSeedDate = new Date(today);
  if (effectivePushDays > 0) targetSeedDate.setDate(today.getDate() + effectivePushDays);
  const fuzzy = (str) => String(str || "").toLowerCase().replace(/&/g, "and").replace(/\s+/g, "");

  const isParentWithChildren_ = (dataIdx) => {
    const row = data[dataIdx];
    const jn = String(row[colJobName] || "");
    const cn = String(row[colClient] || "");
    const rawRev = parseMoney_(row[colRevenue]);
    const rawRech = colRech !== -1 ? parseMoney_(row[colRech]) : 0;
    if (!jn || rawRev + rawRech <= 0) return false;
    if (dataIdx + 1 >= data.length) return false;
    const nextRow = data[dataIdx + 1];
    const nextJob = String(nextRow[colJobName] || "");
    const nextClient = String(nextRow[colClient] || "");
    const nextRev = parseMoney_(nextRow[colRevenue]);
    const nextRech = colRech !== -1 ? parseMoney_(nextRow[colRech]) : 0;
    const nextStart = nextRow[colStart];
    return (
      fuzzy(nextClient) === fuzzy(cn) &&
      fuzzy(nextJob) === fuzzy(jn) &&
      (Number.isNaN(nextRev) || nextRev === 0) &&
      (Number.isNaN(nextRech) || nextRech === 0) &&
      (!nextStart || String(nextStart).trim() === "")
    );
  };

  const countChildRows_ = (parentIdx) => {
    const parentJob = fuzzy(data[parentIdx][colJobName]);
    const parentClient = fuzzy(data[parentIdx][colClient]);
    let count = 0;
    for (let j = parentIdx + 1; j < data.length; j++) {
      const childJob = fuzzy(data[j][colJobName]);
      const childClient = fuzzy(data[j][colClient]);
      const childRev = parseMoney_(data[j][colRevenue]);
      const childRech = colRech !== -1 ? parseMoney_(data[j][colRech]) : 0;
      const childStart = data[j][colStart];
      if (childClient !== parentClient || childJob !== parentJob) break;
      if (childRev > 0 || childRech > 0 || (childStart && String(childStart).trim() !== "")) break;
      count++;
    }
    return count;
  };

  const analyseRowSlots_ = (row) => {
    let realFilled = 0;
    let realRechFilled = 0;
    let realCount = 0;
    let latestRealDate = null;
    const autoSlots = [];
    const emptySlots = [];
    slots.forEach((s) => {
      if (s.amt === -1) return;
      const val = parseMoney_(row[s.amt]);
      const rechVal = isConfTab && s.rech !== -1 ? parseMoney_(row[s.rech]) : 0;
      const idVal = String(row[s.id] || "").trim();
      const isAutoPlaceholder = isPlaceholderInvoice_(idVal);
      const isRealApp = idVal !== "" && !isAutoPlaceholder;
      const hasVal = (!Number.isNaN(val) && val > 0.01) || (!Number.isNaN(rechVal) && rechVal > 0.01);

      if (isAutoPlaceholder) {
        autoSlots.push(s);
      } else if (hasVal || isRealApp) {
        realFilled += val;
        realRechFilled += rechVal;
        realCount++;
        const slotDate = s.date !== -1 ? parseSplitDateVal_(row[s.date]) : null;
        if (slotDate && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
          latestRealDate = slotDate;
        }
      } else {
        emptySlots.push(s);
      }
    });
    const availableSlots = [...autoSlots, ...emptySlots].sort((a, b) => a.index - b.index);
    return { realFilled, realRechFilled, realCount, latestRealDate, autoSlots, emptySlots, availableSlots };
  };

  const compactInvoiceJobGroup_ = (rowIndices, isRetainer) => {
    if (!rowIndices || rowIndices.length === 0) return;
    const buckets = isRetainer && rowIndices.length > 1 ? rowIndices.map((idx) => [idx]) : [rowIndices];
    const fieldKeys = ["amt", "id", "date", "days", "status", "desc", "dueDate", "rech", "cm"];
    const activeKeys = fieldKeys.filter((k) => slots[0][k] !== undefined && slots[0][k] !== -1);

    for (const bucket of buckets) {
      const entries = [];
      for (const dataIdx of bucket) {
        const row = data[dataIdx];
        if (!row) continue;
        for (let sIdx = 0; sIdx < slots.length; sIdx++) {
          const s = slots[sIdx];
          if (s.amt === -1) continue;
          const idVal = String(row[s.id] || "").trim();
          const amtVal = parseMoney_(row[s.amt]);
          const rechVal = isConfTab && s.rech !== -1 ? parseMoney_(row[s.rech]) : 0;
          const dateVal = s.date !== -1 ? row[s.date] : "";
          const stVal = s.status !== -1 ? String(row[s.status] || "").trim() : "";
          const isEmpty = !idVal && Math.abs(amtVal) < 0.005 && Math.abs(rechVal) < 0.005 && !dateVal && !stVal;
          const isAuto = isPlaceholderInvoice_(idVal);
          const isReal = idVal !== "" && !isAuto;
          const tier = isReal ? 0 : !isEmpty && !isAuto ? 1 : isAuto ? 2 : 3;
          const vals = {};
          activeKeys.forEach((k) => {
            vals[k] = row[s[k]];
          });
          entries.push({ origDataIdx: dataIdx, origSlotIdx: sIdx, origOrder: entries.length, tier, isEmpty, vals });
        }
      }

      const sorted = [...entries].sort((a, b) => a.tier - b.tier || a.origOrder - b.origOrder);
      const needsCompaction = sorted.some((src, idx) => {
        const dest = entries[idx];
        if (src.origDataIdx === dest.origDataIdx && src.origSlotIdx === dest.origSlotIdx) return false;
        if (src.isEmpty && dest.isEmpty) return false;
        return true;
      });
      if (!needsCompaction) continue;

      const notesByOrigin = Object.create(null);
      const anchorCols = slots.map((s) => s.amt).filter((c) => c !== -1);
      if (anchorCols.length > 0 && bucket.length > 0) {
        const minDataIdx = Math.min(...bucket);
        const maxDataIdx = Math.max(...bucket);
        const minAnchorCol = Math.min(...anchorCols);
        const maxAnchorCol = Math.max(...anchorCols);
        const notesGrid = sheetTab.getNotes(
          minDataIdx + 1,
          minAnchorCol + 1,
          maxDataIdx - minDataIdx + 1,
          maxAnchorCol - minAnchorCol + 1
        );
        for (const e of entries) {
          const anchorCol = slots[e.origSlotIdx].amt;
          if (anchorCol !== -1) {
            notesByOrigin[`${e.origDataIdx}:${e.origSlotIdx}`] =
              (notesGrid[e.origDataIdx - minDataIdx] || [])[anchorCol - minAnchorCol] || "";
          }
        }
      }

      const dirtyCellsByDataIdx = Object.create(null);
      const noteUpdates = [];

      for (let idx = 0; idx < entries.length; idx++) {
        const dest = entries[idx];
        const src = sorted[idx];
        if (src.origDataIdx === dest.origDataIdx && src.origSlotIdx === dest.origSlotIdx) continue;
        if (src.isEmpty && dest.isEmpty) continue;

        const destSlot = slots[dest.origSlotIdx];
        const destRowArr = data[dest.origDataIdx];
        if (!dirtyCellsByDataIdx[dest.origDataIdx]) dirtyCellsByDataIdx[dest.origDataIdx] = Object.create(null);

        activeKeys.forEach((k) => {
          const colIdx = destSlot[k];
          if (colIdx === -1) return;
          if (src.isEmpty) {
            destRowArr[colIdx] = "";
            dirtyCellsByDataIdx[dest.origDataIdx][colIdx] = { val: "", tier: 3, isEmpty: true, isId: false, isDate: false };
          } else {
            const rawVal = src.vals[k];
            destRowArr[colIdx] = rawVal;
            const isDateVal = rawVal instanceof Date;
            const cleanVal =
              k === "id" ? sanitizeSheetCell_(String(rawVal ?? "")) : isDateVal ? rawVal : sanitizeSheetCell_(rawVal);
            dirtyCellsByDataIdx[dest.origDataIdx][colIdx] = {
              val: cleanVal,
              tier: src.tier,
              isEmpty: false,
              isId: k === "id",
              isDate: isDateVal,
            };
          }
        });

        if (destSlot.amt !== -1) {
          const oldNote = notesByOrigin[`${dest.origDataIdx}:${dest.origSlotIdx}`] || "";
          const newNote = src.isEmpty ? "" : notesByOrigin[`${src.origDataIdx}:${src.origSlotIdx}`] || "";
          if (newNote !== oldNote) {
            noteUpdates.push({ row: dest.origDataIdx + 1, col: destSlot.amt + 1, note: newNote });
          }
        }
        updates++;
      }

      Object.keys(dirtyCellsByDataIdx).forEach((dataIdxKey) => {
        const dataIdx = Number(dataIdxKey);
        const sheetRow = dataIdx + 1;
        const rowDirtyMap = dirtyCellsByDataIdx[dataIdx];
        const colsSorted = Object.keys(rowDirtyMap).map(Number).sort((a, b) => a - b);
        let runStart = 0;
        while (runStart < colsSorted.length) {
          let runEnd = runStart;
          while (runEnd + 1 < colsSorted.length && colsSorted[runEnd + 1] === colsSorted[runEnd] + 1) runEnd++;
          const startCol = colsSorted[runStart];
          const valsRow = [];
          for (let p = runStart; p <= runEnd; p++) {
            const colIdx = colsSorted[p];
            const spec = rowDirtyMap[colIdx];
            valsRow.push(spec.val);
          }
          // Preserve text ID prefixes if any in run; VirtualRange handles @ via textCols/isRef
          const anyId = colsSorted.slice(runStart, runEnd + 1).some((ci) => !rowDirtyMap[ci].isEmpty && rowDirtyMap[ci].isId);
          sheetTab.setRangeValues(sheetRow, startCol + 1, [valsRow], { isRef: false });
          if (anyId) {
            for (let p = runStart; p <= runEnd; p++) {
              const colIdx = colsSorted[p];
              const spec = rowDirtyMap[colIdx];
              if (!spec.isEmpty && spec.isId && typeof spec.val === "string" && spec.val !== "") {
                sheetTab.setCell(sheetRow, colIdx + 1, spec.val, { isRef: true });
              }
            }
          }
          runStart = runEnd + 1;
        }
      });

      noteUpdates.forEach((n) => sheetTab.setNote(n.row, n.col, n.note));
      const parentRow = data[rowIndices[0]] || [];
      logs.push(
        `[${sheetName}] Tidied Invoice Slots: Row ${rowIndices[0] + 1}, ${parentRow[colClient] || "Unknown"} | ${parentRow[colJobName] || ""}`
      );
    }
  };

  const applyGapAllocation_ = (dataIdx, s, amountToWrite, dateToWrite, descType, rechToWrite = 0) => {
    const sheetRow = dataIdx + 1;
    const rowData = data[dataIdx];
    const jn = String(rowData[colJobName] || "");
    const idVal = String(rowData[s.id] || "").trim();
    const isManualSlot = isPlaceholderInvoice_(idVal);
    const isRealApp = idVal !== "" && !isManualSlot;
    if (isRealApp) return false;

    const rawPlannedDate = dateToWrite instanceof Date ? new Date(dateToWrite) : null;
    if (dateToWrite instanceof Date && dateToWrite < today) dateToWrite = new Date(targetSeedDate);

    const currentVal = parseMoney_(rowData[s.amt]);
    const amtHasFormula =
      isConfTab && isVariableRetainerRow_(rowData) && s.amt !== -1 && Boolean(sheetTab.getFormula(sheetRow, s.amt + 1));
    const effectiveAmountToWrite = amtHasFormula ? currentVal : amountToWrite;
    const currentRech = isConfTab && s.rech !== -1 ? parseMoney_(rowData[s.rech]) : 0;
    const desiredRech = isConfTab && rechToWrite > 0.005 ? Math.round(rechToWrite * 100) / 100 : 0;
    const currentDateVal = rowData[s.date];
    const hasValidCurrentDate = currentDateVal instanceof Date && !Number.isNaN(currentDateVal.getTime());
    let dateChanged = false;
    if (dateToWrite instanceof Date) {
      if (hasValidCurrentDate) {
        if (isConfTab && isManualSlot && rawPlannedDate && rawPlannedDate < today) {
          dateToWrite = currentDateVal;
          dateChanged = false;
        } else if (!isConfTab && rawPlannedDate && rawPlannedDate < today && dateToWrite < currentDateVal) {
          dateToWrite = currentDateVal;
          dateChanged = false;
        } else if (Math.abs(dateToWrite.getTime() - currentDateVal.getTime()) > 172800000) {
          dateChanged = true;
        }
      } else {
        dateChanged = true;
      }
    }

    const isNewCreation = !isManualSlot && currentVal === 0 && currentRech === 0;
    const rechChanged =
      isConfTab &&
      s.rech !== -1 &&
      (Math.abs(currentRech - desiredRech) > 0.01 ||
        (desiredRech === 0 && String(rowData[s.rech] ?? "").trim() !== ""));

    if (
      (!amtHasFormula && Math.abs(currentVal - effectiveAmountToWrite) > 0.01) ||
      (isManualSlot && dateChanged) ||
      isNewCreation ||
      rechChanged
    ) {
      writeInvoiceManualEntry_(
        sheetTab,
        sheetRow,
        s,
        effectiveAmountToWrite,
        dateToWrite,
        descType,
        daysVal,
        rangesToFormat,
        rowData,
        desiredRech
      );
      const client = rowData[colClient] || "Unknown";
      const isRetainer = descType.includes("Retainer");
      const createTxt = isRetainer ? "Created Retainer Invoice" : "Created Placeholder Invoice";
      const adjustTxt = isRetainer ? "Adjusted Retainer Invoice" : "Adjusted Placeholder Invoice";

      if (isNewCreation) {
        logs.push(
          `[${sheetName}] ${createTxt}: Row ${sheetRow}, ${client}, ${jn}, £${amountToWrite.toFixed(2)}, Slot ${s.index + 1}`
        );
      } else {
        const changes = [];
        if (Math.abs(currentVal - amountToWrite) > 0.01) {
          changes.push(`Amt: £${currentVal.toFixed(2)} -> £${amountToWrite.toFixed(2)}`);
        }
        if (rechChanged) changes.push(`Rechgd: £${currentRech.toFixed(2)} -> £${desiredRech.toFixed(2)}`);
        if (dateChanged) {
          const d1 = currentDateVal instanceof Date ? formatGasDate(currentDateVal, "Europe/London", "dd-MMM") : "Blank";
          const d2 = formatGasDate(dateToWrite, "Europe/London", "dd-MMM");
          changes.push(`Date: ${d1} -> ${d2}`);
        }
        logs.push(`[${sheetName}] ${adjustTxt}: Row ${sheetRow}, ${client} - ${changes.join(", ")}`);
      }
      return true;
    }
    return false;
  };

  const projectGroupsNeedingRows = [];

  const processRowGap_ = (i, targetRevenue, isParentRow, isRetainerRow = false) => {
    const row = data[i];
    const rawRowType = String(row[colType] || "").toLowerCase();
    const isVarRet = isVariableRetainerRow_(row);
    const isRetainer = !isVarRet && (isRetainerRow || rawRowType.includes("retainer"));
    const jobName = String(row[colJobName] || "");
    const { realFilled, realRechFilled, realCount, availableSlots } = analyseRowSlots_(row);
    const parentRech = !isRetainer && isConfTab && colRech !== -1 ? parseMoney_(row[colRech]) : 0;
    const effectiveTargetRevenue = isRetainer ? targetRevenue : Math.round((targetRevenue + parentRech) * 100) / 100;

    const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
    const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];
    const hasDates = rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";
    const gapNeeded =
      isParentRow || !hasDates || (isRetainer && realCount > 0)
        ? 0
        : Math.max(0, Math.round((effectiveTargetRevenue - realFilled) * 100) / 100);

    const sheetRow = i + 1;
    let rowUpdated = false;
    const startDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
    const endDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);

    let anchorDate;
    const slot1Id = slots[0] && slots[0].id !== -1 ? String(row[slots[0].id] || "").trim() : "";
    const isPlaceholderSlot1 = isPlaceholderInvoice_(slot1Id);
    const invSendVal = row[colInvSend];
    const hasInvSend = invSendVal && (invSendVal instanceof Date || String(invSendVal).trim() !== "");
    const parsedInvSend = hasInvSend ? new Date(invSendVal) : null;
    const isValidInvSend = parsedInvSend && !Number.isNaN(parsedInvSend.getTime());
    const startMonthVal =
      startDate instanceof Date && !Number.isNaN(startDate.getTime())
        ? startDate.getFullYear() * 12 + startDate.getMonth()
        : -1;
    const sendMonthVal = isValidInvSend ? parsedInvSend.getFullYear() * 12 + parsedInvSend.getMonth() : -1;

    if (isValidInvSend && (!isPlaceholderSlot1 || (startMonthVal !== -1 && sendMonthVal === startMonthVal))) {
      anchorDate = parsedInvSend;
    } else {
      const baseDate = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : today;
      const maxDaysInMonth = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 0).getDate();
      const safeDay = Math.min(retainerDay || 28, maxDaysInMonth);
      anchorDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), safeDay);
    }

    if (gapNeeded > 0.05 && !isParentRow) {
      const allocations = [];
      if (isRetainer) {
        if (sheetName === "Confirmed") return false;
        if (slots[0] && slots[0].amt !== -1) {
          allocations.push({ amt: gapNeeded, rech: 0, date: anchorDate, targetSlotIndex: 0 });
        }
      } else {
        const isReal_ = (s) =>
          (parseMoney_(row[s.amt]) > 0 ||
            (isConfTab && s.rech !== -1 && parseMoney_(row[s.rech]) > 0) ||
            String(row[s.id] || "").trim() !== "") &&
          !isPlaceholderInvoice_(row[s.id]);
        const realSlotsList = [slots[0], slots[1], slots[2]].filter(isReal_);
        const xeroCount = realSlotsList.length;
        let latestRealDate = null;
        realSlotsList.forEach((s) => {
          const slotDate = s && s.date !== -1 ? parseSplitDateVal_(row[s.date]) : null;
          if (slotDate && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
            latestRealDate = slotDate;
          }
        });

        const remainingRechgdToAllocate = isConfTab
          ? Math.max(0, Math.min(gapNeeded, Math.round((parentRech - realRechFilled) * 100) / 100))
          : 0;
        const remainingNonRechgd = Math.max(0, Math.round((gapNeeded - remainingRechgdToAllocate) * 100) / 100);
        const splitRules =
          remainingNonRechgd > 0
            ? calculateRevenueSplit_(remainingNonRechgd, logicMode, startDate, endDate, retainerDay, xeroCount, latestRealDate)
            : [{ date: endDate, amt: 0 }];
        if (remainingRechgdToAllocate > 0 && splitRules.length > 0) {
          splitRules[splitRules.length - 1].amt =
            Math.round(((splitRules[splitRules.length - 1].amt || 0) + remainingRechgdToAllocate) * 100) / 100;
          splitRules[splitRules.length - 1].rech = remainingRechgdToAllocate;
        }

        const maxSlotsOnThisRow = Math.max(0, 3 - xeroCount);
        const currentInvRules = splitRules.slice(0, maxSlotsOnThisRow);
        let remainingRulesAmt = splitRules.slice(maxSlotsOnThisRow).reduce((sum, r) => sum + r.amt, 0);
        let remainingRulesRech = splitRules.slice(maxSlotsOnThisRow).reduce((sum, r) => sum + (r.rech || 0), 0);

        currentInvRules.forEach((rule, rIdx) => {
          if (rIdx < availableSlots.length) {
            allocations.push({ amt: rule.amt, rech: rule.rech || 0, date: rule.date, targetSlotIndex: availableSlots[rIdx].index });
          } else {
            remainingRulesAmt += rule.amt;
            remainingRulesRech += rule.rech || 0;
          }
        });

        if (remainingRulesAmt > 0.05) {
          const overflowRules = availableSlots.length >= currentInvRules.length ? splitRules.slice(maxSlotsOnThisRow) : null;
          projectGroupsNeedingRows.push({
            insertAfter: i,
            client: row[colClient],
            job: jobName,
            vat: colVAT !== -1 ? row[colVAT] : "",
            gapAmount: remainingRulesAmt,
            gapRech: Math.round(remainingRulesRech * 100) / 100,
            date: endDate,
            startDate,
            latestRealDate,
            overflowRules,
          });
        }
      }

      allocations.forEach((alloc) => {
        const s = slots[alloc.targetSlotIndex];
        if (!s) return;
        if (applyGapAllocation_(i, s, alloc.amt, alloc.date, isRetainer ? "Retainer Invoice" : "Project Invoice", alloc.rech || 0)) {
          rowUpdated = true;
        }
      });

      if (availableSlots.length > allocations.length) {
        const allocatedIndices = allocations.map((a) => a.targetSlotIndex);
        availableSlots.forEach((s) => {
          if (!allocatedIndices.includes(s.index) && isPlaceholderInvoice_(row[s.id])) {
            clearInvoiceSlot_(sheetRow, s, rangesToClear);
            rowUpdated = true;
            const client = row[colClient] || "Unknown";
            const logAction = isRetainer ? "Removed Retainer Invoice" : "Removed Placeholder Invoice";
            logs.push(`[${sheetName}] ${logAction}: Row ${sheetRow}, ${client} | ${jobName}, Slot ${s.index + 1}`);
          }
        });
      }
    } else {
      slots.forEach((s) => {
        if (isPlaceholderInvoice_(row[s.id])) {
          clearInvoiceSlot_(sheetRow, s, rangesToClear);
          rowUpdated = true;
          const client = row[colClient] || "Unknown";
          const logAction = isRetainer ? "Removed Retainer Invoice" : "Removed Placeholder Invoice";
          logs.push(`[${sheetName}] ${logAction}: Row ${sheetRow}, ${client} | ${jobName}, Slot ${s.index + 1}`);
        }
      });
    }
    if (rowUpdated) updates++;
  };

  let i = 1;
  while (i < data.length) {
    const row = data[i];
    const rowType = String(row[colType] || "").toLowerCase();
    const jobName = String(row[colJobName] || "");
    const clientName = String(row[colClient] || "");
    const rawRevenue = parseMoney_(row[colRevenue]);

    if (sheetName === "Pipeline") {
      const likelihood = parseFloat(String(row[colLikelihood]).replace(/[^0-9.-]/g, ""));
      const isZeroLikelihood =
        colLikelihood !== -1 && likelihood === 0 && String(row[colLikelihood]).trim() !== "";
      const isCopied = colCopied !== -1 && String(row[colCopied]).trim().toLowerCase() === "yes";
      if (isZeroLikelihood || isCopied) {
        const childCount = isParentWithChildren_(i) ? countChildRows_(i) : 0;
        i += 1 + childCount;
        continue;
      }
    }

    const isVarRet = isVariableRetainerRow_(row);
    if (rowType.includes("retainer") && !isVarRet) {
      if (isParentWithChildren_(i)) {
        const childCount = countChildRows_(i);
        slots.forEach((s) => {
          if (isPlaceholderInvoice_(row[s.id])) {
            clearInvoiceSlot_(i + 1, s, rangesToClear);
            updates++;
            logs.push(`[${sheetName}] Removed Retainer Invoice: Row ${i + 1}, ${row[colClient] || "Unknown"} | ${jobName}, Slot ${s.index + 1}`);
          }
        });
        for (let c = 1; c <= childCount; c++) {
          const childRow = data[i + c];
          slots.forEach((s) => {
            if (isPlaceholderInvoice_(childRow[s.id])) {
              clearInvoiceSlot_(i + c + 1, s, rangesToClear);
              updates++;
              logs.push(
                `[${sheetName}] Removed Placeholder Invoice (Retainer Child): Row ${i + c + 1}, ${childRow[colClient] || "Unknown"} | ${jobName}, Slot ${s.index + 1}`
              );
            }
          });
        }
        i += 1 + childCount;
        continue;
      } else {
        const targetRevenue = !Number.isNaN(rawRevenue) ? rawRevenue : 0;
        processRowGap_(i, targetRevenue, false, true);
        i++;
        continue;
      }
    }

    if (isParentWithChildren_(i)) {
      const childCount = countChildRows_(i);
      const groupIndices = [];
      for (let gIdx = 0; gIdx <= childCount; gIdx++) groupIndices.push(i + gIdx);
      compactInvoiceJobGroup_(groupIndices, false);

      const parentRech = isConfTab && colRech !== -1 ? parseMoney_(row[colRech]) : 0;
      const parentRevenue = Math.round((rawRevenue + parentRech) * 100) / 100;
      const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
      const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];
      const parentStartDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
      const parentEndDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);
      const hasDates = rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";

      const parentSlotAnalysis = analyseRowSlots_(row);
      const parentHasInvoices = parentSlotAnalysis.realCount > 0;
      let totalInvoiced = parentSlotAnalysis.realFilled;
      let totalRechInvoiced = parentSlotAnalysis.realRechFilled;
      for (let c = 1; c <= childCount; c++) {
        const childAnalysis = analyseRowSlots_(data[i + c]);
        totalInvoiced += childAnalysis.realFilled;
        totalRechInvoiced += childAnalysis.realRechFilled;
      }

      const groupGap = hasDates ? Math.max(0, Math.round((parentRevenue - totalInvoiced) * 100) / 100) : 0;
      if (groupGap > 0.05) {
        let groupXeroCount = parentHasInvoices ? parentSlotAnalysis.realCount : 0;
        let groupLatestRealDate = parentSlotAnalysis.latestRealDate || null;
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseRowSlots_(data[i + c]);
          groupXeroCount += childAnalysis.realCount;
          if (
            childAnalysis.latestRealDate &&
            (!groupLatestRealDate || childAnalysis.latestRealDate.getTime() > groupLatestRealDate.getTime())
          ) {
            groupLatestRealDate = childAnalysis.latestRealDate;
          }
        }

        const remainingRechgdToAllocate = isConfTab
          ? Math.max(0, Math.min(groupGap, Math.round((parentRech - totalRechInvoiced) * 100) / 100))
          : 0;
        const remainingNonRechgd = Math.max(0, Math.round((groupGap - remainingRechgdToAllocate) * 100) / 100);
        const allocations =
          remainingNonRechgd > 0
            ? calculateRevenueSplit_(
              remainingNonRechgd,
              logicMode,
              parentStartDate,
              parentEndDate,
              retainerDay,
              groupXeroCount,
              groupLatestRealDate
            )
            : [{ date: parentEndDate, amt: 0 }];
        if (remainingRechgdToAllocate > 0 && allocations.length > 0) {
          allocations[allocations.length - 1].amt =
            Math.round(((allocations[allocations.length - 1].amt || 0) + remainingRechgdToAllocate) * 100) / 100;
          allocations[allocations.length - 1].rech = remainingRechgdToAllocate;
        }

        const groupAutoSlots = [];
        const groupEmptySlots = [];
        parentSlotAnalysis.autoSlots.forEach((s) => groupAutoSlots.push({ dataIdx: i, slot: s }));
        parentSlotAnalysis.emptySlots.forEach((s) => groupEmptySlots.push({ dataIdx: i, slot: s }));
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseRowSlots_(data[i + c]);
          childAnalysis.autoSlots.forEach((s) => groupAutoSlots.push({ dataIdx: i + c, slot: s }));
          childAnalysis.emptySlots.forEach((s) => groupEmptySlots.push({ dataIdx: i + c, slot: s }));
        }
        const groupAvailableSlots = [...groupAutoSlots, ...groupEmptySlots].sort(
          (a, b) => a.dataIdx - b.dataIdx || a.slot.index - b.slot.index
        );

        if (groupAvailableSlots.length >= allocations.length) {
          allocations.forEach((alloc, idx) => {
            const entry = groupAvailableSlots[idx];
            if (applyGapAllocation_(entry.dataIdx, entry.slot, alloc.amt, alloc.date, "Project Invoice", alloc.rech || 0)) {
              updates++;
            }
          });
          for (let g = allocations.length; g < groupAvailableSlots.length; g++) {
            const ge = groupAvailableSlots[g];
            if (isPlaceholderInvoice_(data[ge.dataIdx][ge.slot.id])) {
              clearInvoiceSlot_(ge.dataIdx + 1, ge.slot, rangesToClear, data[ge.dataIdx]);
              updates++;
              logs.push(
                `[${sheetName}] Removed Placeholder Invoice (Project Group): Row ${ge.dataIdx + 1}, ${data[ge.dataIdx][colClient] || "Unknown"} | ${jobName}, Slot ${ge.slot.index + 1}`
              );
            }
          }
        } else {
          projectGroupsNeedingRows.push({
            insertAfter: i + childCount,
            client: clientName,
            job: jobName,
            vat: colVAT !== -1 ? row[colVAT] : "",
            gapAmount: groupGap,
            gapRech: remainingRechgdToAllocate,
            date: parentEndDate,
            startDate: parentStartDate,
            latestRealDate: groupLatestRealDate,
          });
        }
      } else {
        parentSlotAnalysis.availableSlots.forEach((s) => {
          const idVal = String(row[s.id] || "");
          if (isPlaceholderInvoice_(idVal)) {
            clearInvoiceSlot_(i + 1, s, rangesToClear, row);
            updates++;
            logs.push(`[${sheetName}] Removed Placeholder Invoice: Row ${i + 1}, ${row[colClient] || "Unknown"} | ${jobName}, Slot ${s.index + 1}`);
          }
        });
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseRowSlots_(data[i + c]);
          childAnalysis.availableSlots.forEach((s) => {
            const idVal = String(data[i + c][s.id] || "");
            if (isPlaceholderInvoice_(idVal)) {
              clearInvoiceSlot_(i + c + 1, s, rangesToClear, data[i + c]);
              updates++;
              logs.push(
                `[${sheetName}] Removed Placeholder Invoice: Row ${i + c + 1}, ${data[i + c][colClient] || "Unknown"} | ${jobName}, Slot ${s.index + 1}`
              );
            }
          });
        }
      }

      updates += cleanupEmptyTrailingProjectChildRows_(
        sheetTab,
        sheetName,
        data,
        i,
        childCount,
        { colClient, colJobName, colVAT, colType, colStart, colRevenue, colRech },
        rangesToClear,
        logs
      );
      i += 1 + childCount;
      continue;
    }

    const targetRevenue = !Number.isNaN(rawRevenue) ? rawRevenue : 0;
    compactInvoiceJobGroup_([i], false);
    processRowGap_(i, targetRevenue, false);
    i++;
  }

  if (projectGroupsNeedingRows.length > 0) {
    let trueLastRow = 0;
    const z3PostEnd = isConfTab ? 62 : 60;
    for (let r = data.length - 1; r >= 0; r--) {
      const row = data[r];
      const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (colRech !== -1 && isNonZeroRecharged_(row[colRech]));
      const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
      const z3 = row.slice(41, z3PostEnd).some((c) => c !== "" && c !== null);
      const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
      if (z1 || z2 || z3 || z4) {
        trueLastRow = r + 1;
        break;
      }
    }

    projectGroupsNeedingRows.sort((a, b) => b.insertAfter - a.insertAfter);
    projectGroupsNeedingRows.forEach((job) => {
      const currentMax = sheetTab.getMaxRows();
      const availableEmpty = currentMax - (trueLastRow + 1);
      if (availableEmpty < 1) {
        sheetTab.insertRowsAfter(currentMax, 5);
      }

      const sourceStartRow = trueLastRow + 2;
      sheetTab.moveRows(sourceStartRow, 1, job.insertAfter + 2);
      trueLastRow += 1;

      const newChildRow = job.insertAfter + 2;
      const pStart = job.startDate || today;
      const maxDaysFourth = new Date(pStart.getFullYear(), pStart.getMonth() + 4, 0).getDate();
      const fourthMonthStart = new Date(
        pStart.getFullYear(),
        pStart.getMonth() + 3,
        Math.min(retainerDay || 28, maxDaysFourth)
      );

      sheetTab.setCell(newChildRow, colClient + 1, sanitizeSheetCell_(job.client));
      sheetTab.setCell(newChildRow, colJobName + 1, sanitizeSheetCell_(job.job));
      if (colVAT !== -1) sheetTab.setCell(newChildRow, colVAT + 1, sanitizeSheetCell_(job.vat));

      const overflowRech = job.gapRech || 0;
      const overflowNonRech = Math.max(0, Math.round((job.gapAmount - overflowRech) * 100) / 100);
      let overflowRules;
      if (Array.isArray(job.overflowRules) && job.overflowRules.length > 0) {
        overflowRules = job.overflowRules;
      } else {
        overflowRules =
          overflowNonRech > 0
            ? calculateRevenueSplit_(overflowNonRech, logicMode, fourthMonthStart, job.date, retainerDay, 0, job.latestRealDate || null)
            : [{ date: job.date, amt: 0 }];
        if (overflowRech > 0 && overflowRules.length > 0) {
          overflowRules[overflowRules.length - 1].amt =
            Math.round(((overflowRules[overflowRules.length - 1].amt || 0) + overflowRech) * 100) / 100;
          overflowRules[overflowRules.length - 1].rech = overflowRech;
        }
      }
      overflowRules.forEach((rule, idx) => {
        if (idx < 3) {
          const safeRuleDate = rule.date instanceof Date && rule.date < today ? new Date(targetSeedDate) : rule.date;
          writeInvoiceManualEntry_(
            sheetTab,
            newChildRow,
            slots[idx],
            rule.amt,
            safeRuleDate,
            "Project Invoice",
            daysVal,
            rangesToFormat,
            null,
            rule.rech || 0
          );
        }
      });

      updates++;
      logs.push(
        `[${sheetName}] MOVING ROW: Source [${sourceStartRow}] -> Destination [${newChildRow}] for ${job.client} | ${job.job}. (Overflow handling)`
      );
      sheetTab.shiftRowGroupDepth(newChildRow, 1, 1);
      sheetTab.unhideRow(newChildRow, 1);
    });
  }

  for (const a1 of rangesToClear) {
    sheetTab.clearA1Range(a1);
  }

  return { count: updates, logs, overflowRowsCreated: projectGroupsNeedingRows.length };
}


function hasAnyActiveJobRow_(jobTab) {
  const vGrid = Array.isArray(jobTab?.valuesGrid) ? jobTab.valuesGrid : (typeof jobTab?.getValues === "function" ? jobTab.getValues() : []);
  for (let r = 1; r < vGrid.length; r++) {
    const row = vGrid[r];
    if (!Array.isArray(row)) continue;
    if (String(row[0] ?? "").trim() !== "" || String(row[1] ?? "").trim() !== "") return true;
  }
  return false;
}

export function detectCollapsedCalcsTab_(calcsTab, jobTab = null) {
  const tabLabel = calcsTab?.name || "Calcs";
  if (!calcsTab) {
    if (jobTab && hasAnyActiveJobRow_(jobTab)) {
      return { collapsed: true, reason: `Error: ${tabLabel} tab is missing while active jobs exist.` };
    }
    return { collapsed: false, reason: "" };
  }
  const vGrid = Array.isArray(calcsTab.valuesGrid) ? calcsTab.valuesGrid : (typeof calcsTab.getValues === "function" ? calcsTab.getValues() : []);
  const notesGrid = calcsTab.notesGrid || {};
  if (notesGrid.__derived_values_stripped && !notesGrid._derivedHydrated) {
    return { collapsed: true, reason: `Error: ${tabLabel} derived values are stripped and unhydrated.` };
  }
  const hasJobs = jobTab ? hasAnyActiveJobRow_(jobTab) : true;
  if (vGrid.length === 0) {
    return hasJobs
      ? { collapsed: true, reason: `Error: ${tabLabel} values grid is empty while active jobs exist.` }
      : { collapsed: false, reason: "" };
  }
  if (isSheetErrorToken_(vGrid[0]?.[0])) {
    return { collapsed: true, reason: `Error: ${tabLabel}!A1 has spreadsheet error token (${String(vGrid[0][0]).slice(0, 40)}).` };
  }
  const hdrs = (vGrid[0] || []).map((h) => String(h || "").trim().toLowerCase());
  if (hasJobs && (hdrs.indexOf("start month") === -1 || hdrs.indexOf("end month") === -1)) {
    return { collapsed: true, reason: `Error: ${tabLabel} missing required 'Start Month'/'End Month' headers.` };
  }
  return { collapsed: false, reason: "" };
}

export function detectCollapsedConfirmedInvoiceFormulas_(confirmedTab, opts = {}) {
  if (!confirmedTab) return { collapsed: false, count: 0, sampleRows: [] };
  const minCollapsedRows = Number.isFinite(opts?.minCollapsedRows) ? Math.max(1, opts.minCollapsedRows) : 1;
  const slotCols = Array.isArray(opts?.slotCols) && opts.slotCols.length > 0 ? opts.slotCols : [41, 48, 55];
  const vGrid = Array.isArray(confirmedTab.valuesGrid) ? confirmedTab.valuesGrid : [];
  const fGrid = Array.isArray(confirmedTab.formulasGrid) ? confirmedTab.formulasGrid : [];
  const parseMoneyLocal = (v) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
    if (v === "" || v === null || v === undefined) return NaN;
    const cleaned = String(v).replace(/[£$€,\s]/g, "").trim();
    if (!cleaned) return NaN;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : NaN;
  };
  const maxR = Math.max(vGrid.length, fGrid.length);
  const sampleRows = [];
  for (let r = 1; r < maxR; r++) {
    const agForm = String(fGrid[r]?.[32] ?? "").trim();
    const agVal = vGrid[r]?.[32];
    const hasIdentity = String(vGrid[r]?.[0] ?? "").trim() !== "" || String(vGrid[r]?.[1] ?? "").trim() !== "";
    const isExpectedBlankJobCostingAg = (() => {
      if (!agForm.startsWith("=") || isSheetErrorToken_(agVal)) return false;
      const rowNum1 = r + 1;
      const ifZeroMatch = /^=\s*IF\s*\(\s*\$?I\$?(\d+)\s*=\s*(?:0|""|'')\s*,\s*""\s*,/i.exec(agForm);
      const directIMatch = /^=\s*\$?I\$?(\d+)\s*$/i.exec(agForm);
      const refRow = ifZeroMatch ? Number(ifZeroMatch[1]) : directIMatch ? Number(directIMatch[1]) : 0;
      if (refRow !== rowNum1) return false;
      const colIVal = vGrid[r]?.[8];
      if (isSheetErrorToken_(colIVal)) return false;
      if (colIVal === "" || colIVal === null || colIVal === undefined) return true;
      const colINum = parseMoneyLocal(colIVal);
      return Number.isFinite(colINum) && Math.abs(colINum) <= 0.01;
    })();
    if (
      hasIdentity &&
      (isSheetErrorToken_(agVal) ||
        (agForm.startsWith("=") &&
          (agVal === "" || agVal === null || agVal === undefined) &&
          !isExpectedBlankJobCostingAg))
    ) {
      sampleRows.push(r + 1);
      continue;
    }
    const agNum = parseMoneyLocal(agVal);
    if (!Number.isFinite(agNum) || agNum <= 0.05) continue;
    for (const colIdx of slotCols) {
      const slotForm = String(fGrid[r]?.[colIdx] ?? "").trim();
      // Intentional manual static overrides do NOT start with "=" in formulasGrid
      if (!slotForm.startsWith("=") || slotForm.includes("!") || !/\$?AG\$?\d+/i.test(slotForm)) continue;
      const slotVal = vGrid[r]?.[colIdx];
      const slotNum = parseMoneyLocal(slotVal);
      if (
        slotVal === "" ||
        slotVal === null ||
        slotVal === undefined ||
        isSheetErrorToken_(slotVal) ||
        !Number.isFinite(slotNum) ||
        Math.abs(slotNum) <= 0.01
      ) {
        sampleRows.push(r + 1);
        break;
      }
    }
  }
  return {
    collapsed: sampleRows.length >= minCollapsedRows,
    count: sampleRows.length,
    sampleRows: sampleRows.slice(0, 15),
  };
}

export function detectCollapsedInvoiceInputs_({
  confirmedTab = null,
  pipelineTab = null,
  confCalcsTab = null,
  pipeCalcsTab = null,
  clientName = "",
} = {}) {
  const reportCollapse = (tabName, reason) => {
    import("../../../services/systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName,
          subsystem: "invoice_inputs",
          tabName,
          reason,
        })
      )
      .catch(() => {});
    return { collapsed: true, reason };
  };
  if (confirmedTab) {
    const fConf = detectCollapsedConfirmedInvoiceFormulas_(confirmedTab, { minCollapsedRows: 1 });
    if (fConf.collapsed) {
      return reportCollapse(
        "Confirmed",
        `Error: Confirmed invoice formula/AG cell(s) collapsed to blank/0/error (rows: ${fConf.sampleRows.join(", ")}).`
      );
    }
    if (confCalcsTab !== undefined) {
      const cConf = detectCollapsedCalcsTab_(confCalcsTab, confirmedTab);
      if (cConf.collapsed) return reportCollapse("ConfCalcs", cConf.reason);
    }
  }
  if (pipelineTab) {
    const fPipe = detectCollapsedConfirmedInvoiceFormulas_(pipelineTab, { minCollapsedRows: 1 });
    if (fPipe.collapsed) {
      return reportCollapse(
        "Pipeline",
        `Error: Pipeline invoice formula/AG cell(s) collapsed to blank/0/error (rows: ${fPipe.sampleRows.join(", ")}).`
      );
    }
    if (pipeCalcsTab !== undefined) {
      const cPipe = detectCollapsedCalcsTab_(pipeCalcsTab, pipelineTab);
      if (cPipe.collapsed) return reportCollapse("PipeCalcs", cPipe.reason);
    }
  }
  return { collapsed: false, reason: "" };
}

export function evaluateAuditInvoiceGaps_({
  keyInfoTab,
  alertTab,
  confirmedTab,
  pipelineTab,
  confCalcsTab,
  pipeCalcsTab,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  const projLogicMode = (alertTab ? getTabCellValue_(alertTab, "B50") : "") || "50-50";
  const retainerDayVal = parseInt(alertTab ? getTabCellValue_(alertTab, "B51") : "", 10) || 28;
  const defaultDays = parseInt(alertTab ? getTabCellValue_(alertTab, "B52") : "", 10) || 30;

  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return {
      count: 0,
      logs: ["Error: Audit Invoice Gaps - " + e.message],
      hasError: true,
      error: e.message,
      confirmedOverflowRowsCreated: 0,
      pipelineOverflowRowsCreated: 0,
    };
  }

  if (!confirmedTab && !pipelineTab) {
    return {
      count: 0,
      logs: ["Error: Audit Invoice Gaps - Neither 'Confirmed' nor 'Pipeline' sheet found in Client Spreadsheet."],
      hasError: true,
      error: "Neither 'Confirmed' nor 'Pipeline' sheet found in Client Spreadsheet.",
      confirmedOverflowRowsCreated: 0,
      pipelineOverflowRowsCreated: 0,
    };
  }

  const inputGuard = detectCollapsedInvoiceInputs_({
    confirmedTab,
    pipelineTab,
    confCalcsTab,
    pipeCalcsTab,
  });
  if (inputGuard.collapsed) {
    return {
      count: 0,
      logs: [inputGuard.reason],
      hasError: true,
      error: inputGuard.reason,
      confirmedOverflowRowsCreated: 0,
      pipelineOverflowRowsCreated: 0,
    };
  }

  let totalUpdateCount = 0;
  let confirmedOverflowRowsCreated = 0;
  let pipelineOverflowRowsCreated = 0;
  const allLogs = [];
  if (confirmedTab) {
    const res = runInvoiceSheetAudit_({
      sheetTab: confirmedTab,
      calcsTab: confCalcsTab,
      logicMode: projLogicMode,
      retainerDay: retainerDayVal,
      defaultDays,
      nowDate,
      pushDays,
    });
    totalUpdateCount += res.count;
    confirmedOverflowRowsCreated += res.overflowRowsCreated || 0;
    if (res.logs.length > 0) allLogs.push(...res.logs);
  }
  if (pipelineTab) {
    const res = runInvoiceSheetAudit_({
      sheetTab: pipelineTab,
      calcsTab: pipeCalcsTab,
      logicMode: projLogicMode,
      retainerDay: retainerDayVal,
      defaultDays,
      nowDate,
      pushDays,
    });
    totalUpdateCount += res.count;
    pipelineOverflowRowsCreated += res.overflowRowsCreated || 0;
    if (res.logs.length > 0) allLogs.push(...res.logs);
  }

  return {
    count: totalUpdateCount,
    logs: allLogs,
    confirmedOverflowRowsCreated,
    pipelineOverflowRowsCreated,
  };
}


function makeMasterNativeTab_(name, valuesGrid) {
  return new NativeGridTab({
    sheetRole: "master",
    name,
    valuesGrid,
    isRemote: false,
  });
}

function buildInvCompGridWithControls_(masterBundle, confCalcsValues, lookbackA2, e2Value) {
  const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["InvFromApp"]));
  const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);
  const invCompGrid = (seedTabs.InvComp || []).map((r) => (Array.isArray(r) ? [...r] : []));
  while (invCompGrid.length <= 1) invCompGrid.push([]);
  while (invCompGrid[1].length <= 4) invCompGrid[1].push("");
  invCompGrid[1][0] = lookbackA2;
  invCompGrid[1][4] = e2Value;

  const keyInfoGrid = masterBundle?.config?.master_key_info_grid || [];
  const confCalcsGrid = (confCalcsValues || []).slice(0, 5001).map((r) => (Array.isArray(r) ? r.slice(0, 267) : []));
  const invRes = evaluateRelationalInvDomain({
    clientId: masterBundle?.config?.client_id || "",
    clientName: masterBundle?.config?.client_name || "",
    masterBundle,
    confCalcsGrid,
    keyInfoGrid,
    invAppListSeed: seedTabs.InvAppList || [],
    invDashListSeed: seedTabs.InvDashList || [],
    invCompSeed: invCompGrid,
  });

  return {
    InvFromApp: rawTabs.InvFromApp || [],
    InvAppList: serializeInvTab_(invRes, "InvAppList", seedTabs),
    InvDashList: serializeInvTab_(invRes, "InvDashList", seedTabs),
    InvComp: serializeInvTab_(invRes, "InvComp", { ...seedTabs, InvComp: invCompGrid }),
    KeyInfo: keyInfoGrid,
    ConfCalcs: confCalcsGrid,
  };
}

function resolveInvCompRightHeaderMap_(invCompData) {
  const headers = invCompData[4] || [];
  const currencyIndex = headers.map((hh) => String(hh ?? "").trim().replace(/\s+/g, " ")).indexOf("Currency");
  if (currencyIndex === -1) throw new Error('InvComp: "Currency" column not found.');

  const h = Object.create(null);
  for (let ci = currencyIndex + 1; ci < headers.length; ci++) {
    const normalizedHeader = String(headers[ci] ?? "").trim().replace(/\s+/g, " ");
    if (h[normalizedHeader] === undefined) h[normalizedHeader] = ci;
  }
  return h;
}

function runInvCompMatchPass_({
  masterBundle,
  confCalcsValues,
  alertTab,
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  missingOnly = false,
  invoiceMethod = null,
  autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
  invoiceMetaLookup = null,
} = {}) {
  const valB32 = getTabCellValue_(alertTab, "B32");
  const allowDupOverride = String(getTabCellValue_(alertTab, "B46")) === "Yes";

  const settings = getDiscrepancySettings_(alertTab, "A40:B45");
  const missingInvoiceAction = String(getTabCellValue_(alertTab, "B39")).trim().toLowerCase();
  if (missingInvoiceAction === "include") settings.include.push("Missing invoice?");
  else if (missingInvoiceAction === "exclude") settings.exclude.push("Missing invoice?");

  const evalB32 = buildInvCompGridWithControls_(masterBundle, confCalcsValues, valB32, true);
  const invCompTab = makeMasterNativeTab_("InvComp", evalB32.InvComp);
  const invCompData = invCompTab.getValues();
  const h = resolveInvCompRightHeaderMap_(invCompData);

  const colPush = h["Push?"] !== undefined ? h["Push?"] : h["Push inv?"];
  if (colPush === undefined) throw new Error("Agent: Could not find 'Push?' column.");

  const getIndices = (headerList) => headerList.map((name) => h[name]).filter((idx) => idx !== undefined);
  const includeIndices = getIndices(settings.include);
  const excludeIndices = getIndices(settings.exclude);
  const colMissing = h["Missing invoice?"];
  const colAmtMismatch = h["Inv amt mismatch?"];
  const colDuplicate = h["Duplicate inv no ?"];
  const colDBAmt = h["DB Inv Amt"];
  const colXeroAmt = h["Xero Inv Amt"];

  let tickedCount = 0;
  for (let ri = 5; ri < invCompData.length; ri++) {
    const row = invCompData[ri];
    let isExcluded = false;
    for (const idx of excludeIndices) {
      if (row[idx] === 1) {
        if (allowDupOverride && idx === colAmtMismatch && colDuplicate !== undefined && row[colDuplicate] === 1) {
          continue;
        }
        isExcluded = true;
        break;
      }
    }
    if (isExcluded) continue;

    let shouldUpdate = false;
    if (missingOnly) {
      shouldUpdate =
        settings.include.includes("Missing invoice?") && colMissing !== undefined && row[colMissing] === 1;
    } else {
      shouldUpdate = includeIndices.some((idx) => row[idx] === 1);
      if (settings.include.includes("Inv amt mismatch?") && colAmtMismatch !== undefined && row[colAmtMismatch] === 1) {
        const otherFlags = includeIndices.filter((idx) => idx !== colAmtMismatch).some((idx) => row[idx] === 1);
        if (colDBAmt !== undefined && colXeroAmt !== undefined) {
          const diff = Math.abs(row[colDBAmt] - row[colXeroAmt]);
          if (diff >= 0.05 && !otherFlags) shouldUpdate = false;
        }
      }
    }

    if (shouldUpdate) {
      invCompTab.setCell(ri + 1, colPush + 1, true, { recordRemote: false });
      tickedCount++;
    }
  }

  let pushRes = { count: 0, processedInvoices: [], logs: [] };
  if (tickedCount > 0) {
    const resolvedMethod =
      String(invoiceMethod || (keyInfoTab ? getTabCellValue_(keyInfoTab, "F8") : "") || "Whole").trim() || "Whole";
    const formatRule = String(
      masterBundle?.config?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
        evalB32?.InvAppList?.[0]?.[5] ||
        "Full"
    ).trim();
    const metaLookup =
      invoiceMetaLookup || buildInvoiceMetaLookupFromMasterBundle_(masterBundle, formatRule, resolvedMethod);

    pushRes = evaluatePushInvDetailsToConfirmed_({
      invCompTab,
      alertTab,
      keyInfoTab,
      confirmedTab,
      nowDate,
      invoiceMetaLookup: metaLookup,
      invoiceMethod: resolvedMethod,
      autoMatchDrafts: parseAutoMatchDrafts(autoMatchDrafts, DEFAULT_AUTO_MATCH_DRAFTS),
    });
  }

  return {
    count: pushRes.count || 0,
    processedInvoices: pushRes.processedInvoices || [],
    logs: pushRes.logs || [],
    tickedCount,
    headerIndices: h,
  };
}

/**
 * Re-runs missing-invoice matching in-memory when Step 7b creates Confirmed overflow child rows,
 * placing remaining invoices (e.g., 4th+ project instalments) in the same automation run.
 */
export async function runOverflowInvoiceRematchLoop_({
  ctx,
  masterBundle,
  clientTabs,
  alertTab,
  keyInfoTab,
  invFromAppGrid,
  invAppListGrid,
  nowDate = new Date(),
  staleInvoicePushDays = DEFAULT_STALE_PUSH_DAYS,
  invoiceMethod = null,
  autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
  invoiceMetaLookup = null,
  initialOverflowRows = 0,
  maxPasses = 3,
  refreshConfCalcs = null,
} = {}) {
  const emptyResult = {
    matchedCount: 0,
    extraUpdateCount: 0,
    processedInvoices: [],
    logs: [],
    passesRun: 0,
    hasError: false,
    error: "",
  };

  if ((initialOverflowRows || 0) <= 0) return emptyResult;
  const missingAction = String(getTabCellValue_(alertTab, "B39")).trim().toLowerCase();
  const handlingMethod = String(getTabCellValue_(alertTab, "D39")).trim();
  if (missingAction !== "include" || handlingMethod !== "Look for slot") return emptyResult;

  const refreshCalcsFn =
    typeof refreshConfCalcs === "function"
      ? refreshConfCalcs
      : async () => {
          if (clientTabs?.Confirmed && clientTabs?.ConfCalcs) {
            const { synthesizeJobCalcsGrid } = await import("./calcEngine/jobCalcsGridSynthesizer.js");
            clientTabs.ConfCalcs.valuesGrid = synthesizeJobCalcsGrid({
              tabName: "ConfCalcs",
              sourceValuesGrid: clientTabs.Confirmed.valuesGrid || [],
              tenantKeyInfo: {},
            });
          }
        };

  let pendingOverflow = initialOverflowRows;
  let matchedCount = 0;
  let extraUpdateCount = 0;
  const processedInvoices = [];
  const logs = [];
  let passesRun = 0;
  let hasError = false;
  let error = "";

  for (let pass = 1; pass <= maxPasses && pendingOverflow > 0; pass++) {
    await refreshCalcsFn();
    const confCalcsValues = clientTabs.ConfCalcs?.valuesGrid || [];
    const matchRes = runInvCompMatchPass_({
      masterBundle,
      confCalcsValues,
      alertTab,
      keyInfoTab,
      confirmedTab: clientTabs.Confirmed,
      nowDate,
      missingOnly: true,
      invoiceMethod,
      autoMatchDrafts,
      invoiceMetaLookup,
    });

    if ((matchRes.count || 0) === 0) break;

    passesRun++;
    matchedCount += matchRes.count;
    extraUpdateCount += matchRes.count;
    if (Array.isArray(matchRes.processedInvoices)) {
      processedInvoices.push(...matchRes.processedInvoices);
    }
    logs.push(
      `Matched/Updated ${matchRes.count} Invoices from Xero (Overflow Pass ${pass}):\n` +
        (matchRes.logs || []).join("\n")
    );

    const overdueRes = evaluateUpdateOverdueInvoicesInConfirmed_({
      alertTab,
      keyInfoTab,
      confirmedTab: clientTabs.Confirmed,
      nowDate,
      pushDays: staleInvoicePushDays,
    });
    if (overdueRes.hasError || overdueRes.error) {
      const errMsg = `Error: Overdue Invoices (Overflow Pass ${pass}) - ${overdueRes.error}`;
      logs.push(errMsg);
      hasError = true;
      if (!error) error = errMsg;
      break;
    }
    if ((overdueRes.count || 0) > 0) {
      extraUpdateCount += overdueRes.count;
      logs.push(`Updated ${overdueRes.count} Overdue Invoices (Overflow Pass ${pass}):\n` + overdueRes.logs.join("\n"));
    }

    await refreshCalcsFn();
    const gapFormulaCheck = detectCollapsedInvoiceInputs_({
      confirmedTab: clientTabs.Confirmed,
      confCalcsTab: clientTabs.ConfCalcs,
      clientName: ctx?.clientName || "",
    });
    if (gapFormulaCheck.collapsed) {
      logs.push(gapFormulaCheck.reason);
      hasError = true;
      if (!error) error = gapFormulaCheck.reason;
      break;
    }

    const reGapRes = evaluateAuditInvoiceGaps_({
      keyInfoTab,
      alertTab,
      confirmedTab: clientTabs.Confirmed,
      pipelineTab: null,
      confCalcsTab: clientTabs.ConfCalcs,
      pipeCalcsTab: null,
      nowDate,
      pushDays: staleInvoicePushDays,
    });
    if (reGapRes.hasError || reGapRes.error) {
      const errMsg = `Error: Post-Match Invoice Gaps (Overflow Pass ${pass}) - ${reGapRes.error}`;
      logs.push(errMsg);
      hasError = true;
      if (!error) error = errMsg;
      break;
    }
    if ((reGapRes.count || 0) > 0) {
      extraUpdateCount += reGapRes.count;
      logs.push(`Post-Match Re-Audited ${reGapRes.count} Invoice Gaps (Overflow Pass ${pass}):\n` + reGapRes.logs.join("\n"));
    }

    pendingOverflow = reGapRes.confirmedOverflowRowsCreated || 0;
  }

  return {
    matchedCount,
    extraUpdateCount,
    processedInvoices,
    logs,
    passesRun,
    hasError,
    error,
  };
}

// --- CRM 2D EVALUATORS ---

export function hasRealLinkedInvoiceOnConfirmedBlock_(confirmedTab, targetRow, oldClientLower, oldJobLower) {
  if (!confirmedTab || !targetRow || targetRow < 2) return false;
  const lastRow = confirmedTab.getLastRow();
  const lastCol = confirmedTab.getLastColumn();
  if (lastRow < targetRow || lastCol < 1) return false;

  const headers = confirmedTab.getValues(1, 1, 1, lastCol)[0] || [];
  const normHeaders = headers.map((h) => String(h || "").replace(/\s+/g, " ").trim().toLowerCase());
  const findCol = (candidates) => {
    for (let i = 0; i < candidates.length; i++) {
      const idx = normHeaders.indexOf(candidates[i]);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const clientCol = findCol(["client"]);
  const jobCol = findCol(["job name", "job"]);
  const revCol = findCol(["revenue (proj total / ongoing pm) - excl vat", "job revenue", "revenue"]);
  const startCol = findCol(["start date", "date job will start"]);
  const invRefCols = [
    findCol(["inv 1 ref"]),
    findCol(["inv 2 ref"]),
    findCol(["inv 3 ref"]),
  ].filter((idx) => idx >= 0);

  if (invRefCols.length === 0) return false;

  const sliceRows = Math.min(25, Math.max(1, lastRow - targetRow + 1));
  const blockRows = confirmedTab.getValues(targetRow, 1, sliceRows, lastCol);

  for (let i = 0; i < blockRows.length; i++) {
    const row = blockRows[i];
    if (i > 0) {
      const cClient = clientCol >= 0 ? String(row[clientCol] || "").trim().toLowerCase() : "";
      const cJob = jobCol >= 0 ? String(row[jobCol] || "").trim().toLowerCase() : "";
      if (cClient !== oldClientLower || cJob !== oldJobLower) break;

      const cRevRaw = revCol >= 0 ? row[revCol] : "";
      const cRev = parseFloat(String(cRevRaw || "").replace(/[^0-9.-]/g, "")) || 0;
      const cStart = startCol >= 0 ? row[startCol] : "";
      if (cRev > 0 || (cStart && String(cStart).trim() !== "")) break;
    }

    for (let k = 0; k < invRefCols.length; k++) {
      const ref = String(row[invRefCols[k]] ?? "").trim();
      if (!ref || ref === "0") continue;
      if (!isPlaceholderInvoice_(ref)) return true;
    }
  }
  return false;
}

export function ensureJobCostingRowFormulas_(
  sheetTab,
  rowNum,
  isConfirmed,
  headers,
  keyInfoTab,
  forceResetFormulas
) {
  if (!sheetTab || !rowNum || rowNum < 2 || !isJobCostingSheet_(headers, keyInfoTab)) return;
  const formulaMap = isConfirmed
    ? {
      11: `=M${rowNum}*KeyInfo!$D$13`,
      13: `=I${rowNum}/KeyInfo!$D$12`,
      14: `=M${rowNum}*KeyInfo!$D$13`,
      15: `=N${rowNum}-K${rowNum}`,
      21: `=(I${rowNum}-Q${rowNum})*T${rowNum}`,
      33: `=if(I${rowNum}=0,"",I${rowNum})`,
      34: `=if(K${rowNum}+Q${rowNum}+U${rowNum}=0,"",K${rowNum}+Q${rowNum}+U${rowNum})`,
      38: `=F${rowNum}`,
      39: `=G${rowNum}`,
      41: `=if(AL${rowNum}>AM${rowNum},"Err","")`,
    }
    : {
      33: `=I${rowNum}`,
      34: `=if(AG${rowNum}="","",((AG${rowNum}/KeyInfo!$D$12)*KeyInfo!$D$13)+(AG${rowNum}*0.1))`,
      38: `=F${rowNum}`,
      39: `=G${rowNum}`,
      41: `=if(AL${rowNum}>AM${rowNum},"Err","")`,
    };

  let existingFormulas = null;
  let existingValues = null;
  if (!forceResetFormulas) {
    try {
      existingFormulas = sheetTab.getFormulas(rowNum, 1, 1, 41)[0];
      existingValues = sheetTab.getValues(rowNum, 1, 1, 41)[0];
    } catch { }
  }

  for (const colStr of Object.keys(formulaMap)) {
    const col1 = Number(colStr);
    const formula = formulaMap[colStr];
    if (!forceResetFormulas && existingFormulas && existingValues) {
      const curF = String(existingFormulas[col1 - 1] || "");
      const curV = existingValues[col1 - 1];
      if (curF.startsWith("=") || (curV !== "" && curV !== null && curV !== undefined)) {
        continue;
      }
    }
    sheetTab.setCell(rowNum, col1, formula, { isFormula: true });
  }
}

export function restoreJobCostingDerivedFormulasForEditedCol_(sheetTab, rowNum, col1, isConfirmed) {
  if (!sheetTab || !rowNum || rowNum < 2 || !col1) return;
  let targets = null;
  if (isConfirmed) {
    if (col1 === 6) {
      targets = { 38: `=F${rowNum}`, 41: `=if(AL${rowNum}>AM${rowNum},"Err","")` };
    } else if (col1 === 7) {
      targets = { 39: `=G${rowNum}`, 41: `=if(AL${rowNum}>AM${rowNum},"Err","")` };
    } else if (col1 === 9) {
      targets = {
        13: `=I${rowNum}/KeyInfo!$D$12`,
        11: `=M${rowNum}*KeyInfo!$D$13`,
        14: `=M${rowNum}*KeyInfo!$D$13`,
        15: `=N${rowNum}-K${rowNum}`,
        21: `=(I${rowNum}-Q${rowNum})*T${rowNum}`,
        33: `=if(I${rowNum}=0,"",I${rowNum})`,
        34: `=if(K${rowNum}+Q${rowNum}+U${rowNum}=0,"",K${rowNum}+Q${rowNum}+U${rowNum})`,
      };
    } else if (col1 === 11 || col1 === 17 || col1 === 20) {
      targets = {
        15: `=N${rowNum}-K${rowNum}`,
        21: `=(I${rowNum}-Q${rowNum})*T${rowNum}`,
        34: `=if(K${rowNum}+Q${rowNum}+U${rowNum}=0,"",K${rowNum}+Q${rowNum}+U${rowNum})`,
      };
    }
  } else {
    if (col1 === 6) {
      targets = { 38: `=F${rowNum}`, 41: `=if(AL${rowNum}>AM${rowNum},"Err","")` };
    } else if (col1 === 7) {
      targets = { 39: `=G${rowNum}`, 41: `=if(AL${rowNum}>AM${rowNum},"Err","")` };
    } else if (col1 === 9) {
      targets = {
        33: `=I${rowNum}`,
        34: `=if(AG${rowNum}="","",((AG${rowNum}/KeyInfo!$D$12)*KeyInfo!$D$13)+(AG${rowNum}*0.1))`,
      };
    }
  }
  if (!targets) return;
  for (const [targetColStr, formula] of Object.entries(targets)) {
    const targetCol1 = Number(targetColStr);
    const curF = typeof sheetTab.getFormula === "function" ? sheetTab.getFormula(rowNum, targetCol1) : "";
    if (!curF) {
      sheetTab.setCell(rowNum, targetCol1, formula, { isFormula: true });
    }
  }
}

export function clearJobRowPreservingFormulas_(sheetTab, targetRow, isConfirmed, headers, keyInfoTab = null) {
  const invClearCols = isConfirmed ? 21 : 19;
  if (!isJobCostingSheet_(headers, keyInfoTab)) {
    sheetTab.clearRange(targetRow, 1, 1, 40);
    sheetTab.clearRange(targetRow, 42, 1, invClearCols);
    sheetTab.clearRange(targetRow, 76, 1, 20);
    if (!isConfirmed && sheetTab.getLastColumn() >= 108) {
      sheetTab.clearRange(targetRow, 108, 1, 1); // DD
    }
    return;
  }
  if (isConfirmed) {
    sheetTab.clearRange(targetRow, 1, 1, 10);  // A..J
    sheetTab.clearRange(targetRow, 12, 1, 1);  // L
    sheetTab.clearRange(targetRow, 16, 1, 5);  // P..T
    sheetTab.clearRange(targetRow, 22, 1, 11); // V..AF
  } else {
    sheetTab.clearRange(targetRow, 1, 1, 32);  // A..AF
  }
  sheetTab.clearRange(targetRow, 35, 1, 3); // AI..AK
  sheetTab.clearRange(targetRow, 40, 1, 1); // AN
  sheetTab.clearRange(targetRow, 42, 1, invClearCols); // AP..BJ (Confirmed) / AP..BH (Pipeline)
  sheetTab.clearRange(targetRow, 76, 1, 20); // BX..CR
  if (!isConfirmed && sheetTab.getLastColumn() >= 108) {
    sheetTab.clearRange(targetRow, 108, 1, 1); // DD
  }
  ensureJobCostingRowFormulas_(sheetTab, targetRow, isConfirmed, headers, keyInfoTab, true);
}


function isJobInConfirmed_(confirmedTab, jobId) {
  if (!confirmedTab || !jobId) return false;
  try {
    const confHeaders = confirmedTab.getValues(1, 1, 1, Math.max(1, confirmedTab.getLastColumn()))[0] || [];
    const pCol = confHeaders.findIndex((h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "projectcode") + 1;
    const idCol = pCol > 0 ? pCol : 3;
    const lastRow = confirmedTab.getLastRow();
    if (lastRow < 2) return false;
    const ids = confirmedTab.getValues(2, idCol, lastRow - 1, 1).flat();
    const cleanTarget = String(jobId).trim().toUpperCase();
    return ids.some((id) => String(id || "").trim().toUpperCase() === cleanTarget);
  } catch {
    return false;
  }
}


export function getProjectChildRows_(pipelineTab, sourceHeaders, parentRowIndex, clientName, jobName) {
  const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const map = Object.create(null);
  sourceHeaders.forEach((h, idx) => {
    map[normalize(h)] = idx;
  });

  const getVal = (rowValues, key) => (map[key] !== undefined ? rowValues[map[key]] : "");
  const colClient = map[normalize("Client")];
  const colJob = map[normalize("Job name")] !== undefined ? map[normalize("Job name")] : map[normalize("Job")];
  const colRevenue =
    map[normalize("Revenue (Proj total / Ongoing pm) - excl VAT")] !== undefined
      ? map[normalize("Revenue (Proj total / Ongoing pm) - excl VAT")]
      : map[normalize("Revenue")];
  const colStart = map[normalize("Start date")];

  const children = [];
  const lastRow = pipelineTab.getLastRow();
  const lastCol = pipelineTab.getLastColumn();

  for (let r = parentRowIndex + 1; r <= lastRow; r++) {
    const rowValues = pipelineTab.getValues(r, 1, 1, lastCol)[0] || [];
    const childClient = String(rowValues[colClient] || "").trim().toLowerCase();
    const childJob = String(rowValues[colJob] || "").trim().toLowerCase();
    const parentClient = String(clientName).trim().toLowerCase();
    const parentJob = String(jobName).trim().toLowerCase();

    if (childClient !== parentClient || childJob !== parentJob) break;

    const childRevenue = parseFloat(String(rowValues[colRevenue] || "").replace(/[^0-9.-]/g, "")) || 0;
    const childStart = rowValues[colStart];
    if (childRevenue > 0 || (childStart && String(childStart).trim() !== "")) break;

    children.push({
      revUnevenSplit: getVal(rowValues, "revunevensplit"),
      invoices: {
        inv1: {
          amt: getVal(rowValues, "projectinvoice1monthlyretainerexclvat"),
          date: getVal(rowValues, "inv1senddate"),
          status: getVal(rowValues, "inv1status"),
          ref: getVal(rowValues, "inv1ref"),
          days: getVal(rowValues, "inv1daystopay"),
        },
        inv2: {
          amt: getVal(rowValues, "projectinvoice2exclvat"),
          date: getVal(rowValues, "inv2senddate"),
          status: getVal(rowValues, "inv2status"),
          ref: getVal(rowValues, "inv2ref"),
          days: getVal(rowValues, "inv2daystopay"),
        },
        inv3: {
          amt: getVal(rowValues, "projectinvoice3exclvat"),
          date: getVal(rowValues, "inv3senddate"),
          status: getVal(rowValues, "inv3status"),
          ref: getVal(rowValues, "inv3ref"),
          days: getVal(rowValues, "inv3daystopay"),
        },
      },
      expenses: {
        exp1: {
          amt: getVal(rowValues, "directinv1amt"),
          date: getVal(rowValues, "directinv1recdate"),
          desc: getVal(rowValues, "directinv1descr"),
          id: getVal(rowValues, "dirinv1appid") || getVal(rowValues, "directinv1appid"),
          status: getVal(rowValues, "dirinv1status"),
          days: getVal(rowValues, "dirinv1daystopay"),
          vat: getVal(rowValues, "dirinv1vat"),
        },
        exp2: {
          amt: getVal(rowValues, "directinv2amt"),
          date: getVal(rowValues, "directinv2recdate"),
          desc: getVal(rowValues, "directinv2descr"),
          id: getVal(rowValues, "dirinv2appid") || getVal(rowValues, "directinv2appid"),
          status: getVal(rowValues, "dirinv2status"),
          days: getVal(rowValues, "dirinv2daystopay"),
          vat: getVal(rowValues, "dirinv2vat"),
        },
        exp3: {
          amt: getVal(rowValues, "directinv3amt"),
          date: getVal(rowValues, "directinv3recdate"),
          desc: getVal(rowValues, "directinv3descr"),
          id: getVal(rowValues, "dirinv3appid") || getVal(rowValues, "directinv3appid"),
          status: getVal(rowValues, "dirinv3status"),
          days: getVal(rowValues, "dirinv3daystopay"),
          vat: getVal(rowValues, "dirinv3vat"),
        },
      },
    });
  }

  return children;
}

export function copyPipelineJobToConfirmed_({
  confirmedTab,
  keyInfoTab = null,
  details,
  pipelineInvoices = null,
  pipelineExpenses = null,
  genMode = "None",
  retainerDay = 0,
  defaultDays = 30,
  pipelineChildRows = null,
  nowDate = new Date(),
} = {}) {
  if (!confirmedTab) return "Error: Confirmed sheet not found";

  const daysVal = defaultDays && defaultDays > 0 ? defaultDays : 30;
  const headers = confirmedTab.getValues(1, 1, 1, confirmedTab.getLastColumn())[0] || [];
  const map = Object.create(null);
  headers.forEach((h, i) => {
    map[String(h || "").trim().toLowerCase()] = i + 1;
  });

  const codeCol = map["project code"];
  if (codeCol && details.projCode) {
    const lastRow = confirmedTab.getLastRow();
    if (lastRow > 0) {
      const existingCodes = confirmedTab.getValues(1, codeCol, lastRow, 1).flat();
      const targetCode = String(details.projCode).trim().toUpperCase();
      if (existingCodes.some((c) => String(c).trim().toUpperCase() === targetCode)) {
        return `Skipped Copy: Job with Project Code "${details.projCode}" already exists in Confirmed.`;
      }
    }
  }

  const rowsToRead = Math.min(Math.max(1, confirmedTab.getLastRow() + 1), confirmedTab.getMaxRows());
  const allData = confirmedTab.getValues(1, 1, rowsToRead, 96);
  let lastRowWithContent = 0;
  for (let i = allData.length - 1; i >= 0; i--) {
    const row = allData[i] || [];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || isNonZeroRecharged_(row[17]);
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, 62).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      lastRowWithContent = i + 1;
      break;
    }
  }
  const newRow = lastRowWithContent + 1;

  const vrTagPreview_ = parseVariableRetainerTag_(details.revUnevenSplit);
  const isVarRetPreview_ = Boolean(String(details.jobType).trim().toLowerCase() === "retainer" && vrTagPreview_);
  const varRowsNeeded_ = isVarRetPreview_ ? 19 : 1;

  const rowsNeeded = isVarRetPreview_
    ? varRowsNeeded_
    : 1 + (String(details.jobType).trim().toLowerCase() === "retainer" ? 18 : pipelineChildRows ? pipelineChildRows.length : 0);
  if (newRow + rowsNeeded > confirmedTab.getMaxRows()) {
    confirmedTab.insertRowsAfter(confirmedTab.getMaxRows(), rowsNeeded + 5);
  }

  const setVal = (row, header, val) => {
    if (val === "_SKIP_THIS_CELL_") return;

    let col = map[header.toLowerCase()];
    if (!col && header === "Job name") col = map["job"];
    if (!col && header === "Revenue") col = map["revenue (proj total / ongoing pm) - excl vat"];
    if (!col && header === "Direct costs") col = map["direct costs (proj total / ongoing pm) - excl vat"];

    if (!col && (header.toLowerCase() === "vat" || header.toLowerCase() === "vat?")) col = map["vat?"];

    if (!col && header === "Date conf") {
      const foundKey = Object.keys(map).find((k) => {
        const clean = k.replace(/[^a-z]/g, "");
        return clean.includes("dateconf") || clean.includes("confdate") || (clean.includes("date") && clean.includes("conf"));
      });
      if (foundKey) col = map[foundKey];
    }

    if (!col) {
      const hLower = String(header).toLowerCase();
      if (hLower.startsWith("direct inv")) {
        col = map[hLower.replace(/^direct inv/, "dir inv")];
      } else if (hLower.startsWith("dir inv")) {
        col = map[hLower.replace(/^dir inv/, "direct inv")];
      }
    }

    if (!col) {
      const cleanHeader = String(header).toLowerCase().replace(/[^a-z0-9]/g, "");
      const foundIdx = headers.findIndex((h) => {
        const cleanH = String(h).toLowerCase().replace(/[^a-z0-9]/g, "");
        if (cleanH === cleanHeader) return true;
        const normH = cleanH.replace(/^directinv/, "dirinv");
        const normHeader = cleanHeader.replace(/^directinv/, "dirinv");
        return normH === normHeader;
      });
      if (foundIdx !== -1) col = foundIdx + 1;
    }

    if (col) {
      const hStr = String(header).toLowerCase();
      let finalVal = val;
      if (typeof val === "string") {
        if (val.includes("GMT") && val.match(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{2}/)) {
          const parsed = new Date(val);
          if (!Number.isNaN(parsed.getTime())) finalVal = parsed;
        } else if (hStr.includes("date") || hStr.includes("conf") || (map["date conf"] && col === map["date conf"])) {
          const parsed = new Date(val);
          if (!Number.isNaN(parsed.getTime())) finalVal = parsed;
        }
      } else if (
        typeof val === "number" &&
        val > 20000 &&
        val < 70000 &&
        (hStr.includes("date") || hStr.includes("conf") || (map["date conf"] && col === map["date conf"]))
      ) {
        finalVal = new Date(EPOCH_1899_MS + Math.round(val * 86400000));
      }

      const isTextField = /\b(code|ref|id|no\b|client|job)\b/i.test(hStr) || hStr === "invoice no";

      if (finalVal instanceof Date) {
        confirmedTab.setCell(row, col, finalVal);
      } else if (isTextField && finalVal !== "" && finalVal != null) {
        confirmedTab.textCols.add(col - 1);
        confirmedTab.setCell(row, col, sanitizeSheetCell_(String(finalVal)), { isRef: true });
      } else {
        confirmedTab.setCell(row, col, sanitizeSheetCell_(finalVal));
      }
    }
  };

  try {
    confirmedTab.unhideRow(newRow, 1);
  } catch { }

  const isTargetJobCosting = isJobCostingSheet_(headers, keyInfoTab);
  if (isTargetJobCosting) {
    ensureJobCostingRowFormulas_(confirmedTab, newRow, true, headers, keyInfoTab, false);
  }
  const isRetainer = String(details.jobType).trim().toLowerCase() === "retainer";
  const vrTag = parseVariableRetainerTag_(details.revUnevenSplit);
  const isVarRetainer = Boolean(isRetainer && vrTag);
  const isFixedRetainer = isRetainer && !isVarRetainer;

  if (details.dynamicPayload) {
    for (const header of Object.keys(details.dynamicPayload)) {
      const hNorm = String(header || "").trim().toLowerCase();
      const cleanH = hNorm.replace(/[^a-z0-9]/g, "");

      if (isFixedRetainer && (cleanH.includes("inv") || cleanH.includes("invoice"))) {
        if (cleanH.includes("projectinvoice") || cleanH.includes("inv1") || cleanH.includes("inv2") || cleanH.includes("inv3")) {
          continue;
        }
      }

      if (cleanH.includes("inv") && (cleanH.includes("ref") || cleanH.includes("id") || cleanH.includes("no"))) {
        const refVal = String(details.dynamicPayload[header] || "").trim();
        if (isPlaceholderInvoice_(refVal)) continue;
      }

      if (isTargetJobCosting) {
        if (
          hNorm === "revenue" ||
          hNorm === "revenue (proj total / ongoing pm) - excl vat" ||
          hNorm === "direct costs" ||
          hNorm === "direct costs (proj total / ongoing pm) - excl vat" ||
          hNorm === "start date" ||
          hNorm === "end date" ||
          hNorm === "gross profit" ||
          hNorm === "gross profit (excl. direct costs)" ||
          hNorm === "% margin" ||
          hNorm === "billable total" ||
          hNorm === "variance"
        ) {
          continue;
        }
        const mappedCol = map[hNorm];
        if (mappedCol && [11, 13, 14, 15, 21, 33, 34, 38, 39, 41].includes(mappedCol)) {
          continue;
        }
      }
      setVal(newRow, header, details.dynamicPayload[header]);
    }
  }

  const getDynamicVal_ = (keys) => {
    if (!details.dynamicPayload) return undefined;
    for (const k of keys) {
      if (details.dynamicPayload[k] !== undefined && details.dynamicPayload[k] !== "_SKIP_THIS_CELL_") {
        return details.dynamicPayload[k];
      }
      const match = Object.keys(details.dynamicPayload).find(
        (dk) => dk.trim().toLowerCase() === k.trim().toLowerCase()
      );
      if (match && details.dynamicPayload[match] !== undefined && details.dynamicPayload[match] !== "_SKIP_THIS_CELL_") {
        return details.dynamicPayload[match];
      }
    }
    return undefined;
  };

  const dynamicJobRev = getDynamicVal_(["Job revenue", "Job Revenue"]);
  const dynamicRev = getDynamicVal_(["Revenue", "Revenue (Proj total / Ongoing pm) - excl VAT"]);
  const effectiveRevenue =
    details.revenue && details.revenue !== "_SKIP_THIS_CELL_"
      ? details.revenue
      : dynamicJobRev !== undefined
        ? dynamicJobRev
        : dynamicRev !== undefined
          ? dynamicRev
          : details.revenue;

  const dynamicJobStart = getDynamicVal_(["Date job will start"]);
  const dynamicStart = getDynamicVal_(["Start date", "Start Date"]);
  const effectiveStartDate =
    details.startDate && details.startDate !== "_SKIP_THIS_CELL_"
      ? details.startDate
      : dynamicJobStart !== undefined
        ? dynamicJobStart
        : dynamicStart !== undefined
          ? dynamicStart
          : details.startDate;

  const dynamicJobEnd = getDynamicVal_(["Date job will end"]);
  const dynamicEnd = getDynamicVal_(["End date", "End Date"]);
  const effectiveEndDate =
    details.endDate && details.endDate !== "_SKIP_THIS_CELL_"
      ? details.endDate
      : dynamicJobEnd !== undefined
        ? dynamicJobEnd
        : dynamicEnd !== undefined
          ? dynamicEnd
          : details.endDate;

  setVal(newRow, "Client", details.client);
  setVal(newRow, "Job name", details.jobName);
  setVal(newRow, "Project code", details.projCode);
  setVal(newRow, "Date conf", details.dateConf);
  setVal(newRow, "Project / retainer", details.jobType);
  if (isTargetJobCosting) {
    const finalJobRev =
      effectiveRevenue !== "_SKIP_THIS_CELL_" ? effectiveRevenue : dynamicJobRev || dynamicRev || "";
    setVal(newRow, "Job revenue", finalJobRev);
    setVal(newRow, "Date job will start", effectiveStartDate !== "_SKIP_THIS_CELL_" ? effectiveStartDate : "");
    setVal(newRow, "Date job will end", effectiveEndDate !== "_SKIP_THIS_CELL_" ? effectiveEndDate : "");
  } else {
    setVal(newRow, "Revenue", effectiveRevenue !== "_SKIP_THIS_CELL_" ? effectiveRevenue : "");
    setVal(newRow, "Start date", effectiveStartDate !== "_SKIP_THIS_CELL_" ? effectiveStartDate : "");
    setVal(newRow, "End date", effectiveEndDate !== "_SKIP_THIS_CELL_" ? effectiveEndDate : "");
  }

  if (details.revUnevenSplit) setVal(newRow, "RevUnevenSplit", details.revUnevenSplit);

  if (pipelineExpenses) {
    ["exp1", "exp2", "exp3"].forEach((k, idx) => {
      const i = idx + 1;
      if ((parseFloat(pipelineExpenses[k].amt) || 0) > 0 || pipelineExpenses[k].desc) {
        setVal(newRow, `Direct inv ${i} amt`, pipelineExpenses[k].amt);
        setVal(newRow, `Direct inv ${i} descr.`, pipelineExpenses[k].desc);
        setVal(newRow, `Direct inv ${i} rec date`, pipelineExpenses[k].date);
        setVal(newRow, `Dir inv ${i} app id`, pipelineExpenses[k].id);
        setVal(newRow, `Dir inv ${i} status`, pipelineExpenses[k].status);
        setVal(newRow, `Dir inv ${i} VAT?`, pipelineExpenses[k].vat);

        const expDays = safeParseDays_(pipelineExpenses[k].days, `Parent Exp ${i}`);
        setVal(newRow, `Dir inv ${i} days to pay`, expDays || daysVal);
      }
    });
  }

  const targetDayVal = retainerDay && retainerDay > 0 ? retainerDay : 28;
  const parseDateSafe_ = (d) => {
    if (d instanceof Date) return d;
    if (typeof d === "number" && d > 20000 && d < 70000) {
      return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
    }
    return new Date(d);
  };

  if (isVarRetainer && effectiveStartDate && effectiveStartDate !== "_SKIP_THIS_CELL_") {
    const startDateVR = parseDateSafe_(effectiveStartDate);
    const isOngoingVR =
      !effectiveEndDate ||
      effectiveEndDate === "_SKIP_THIS_CELL_" ||
      String(effectiveEndDate).indexOf("2050") !== -1 ||
      Boolean(vrTag.noEndDate);
    const endDateVR = isOngoingVR ? new Date(2050, 11, 31) : parseDateSafe_(effectiveEndDate);
    if (startDateVR && !Number.isNaN(startDateVR.getTime())) {
      const startYm = startDateVR.getFullYear() * 12 + startDateVR.getMonth();
      const nowVR = new Date(nowDate);
      const capYm = nowVR.getFullYear() * 12 + nowVR.getMonth() + 18;
      const rawEndYm =
        endDateVR && !Number.isNaN(endDateVR.getTime())
          ? endDateVR.getFullYear() * 12 + endDateVR.getMonth()
          : capYm;
      const targetEndYm = Math.max(startYm, Math.min(rawEndYm, capYm));
      const vrMonthsCount = targetEndYm - startYm + 1;

      if (newRow + vrMonthsCount - 1 > confirmedTab.getMaxRows()) {
        confirmedTab.insertRowsAfter(
          confirmedTab.getMaxRows(),
          newRow + vrMonthsCount - 1 - confirmedTab.getMaxRows() + 5
        );
      }

      const rawBaseRev =
        vrTag.baseRev > 0
          ? vrTag.baseRev
          : parseFloat(String(effectiveRevenue || "0").replace(/[^0-9.-]/g, "")) || 0;
      const dynamicDCVal = getDynamicVal_(["Direct costs", "Direct Costs", "Direct costs (Proj total / Ongoing pm) - excl VAT"]);
      const rawBaseDC =
        vrTag.baseDC >= 0 && vrTag.baseDC !== undefined
          ? vrTag.baseDC
          : parseFloat(String(dynamicDCVal || "0").replace(/[^0-9.-]/g, "")) || 0;
      const sendDayVR = Math.min(28, Math.max(1, vrTag.sendDay || targetDayVal));
      const cleanSeriesName = String(vrTag.seriesName || details.jobName || "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\|/g, "-")
        .trim();
      const vrEndTagStr =
        vrTag.endDate ||
        (isOngoingVR ? "31-Dec-2050" : formatGasDate(endDateVR, DEFAULT_TZ, "dd-MMM-yyyy"));
      const aeTagStr = `[VarRetainer] ${cleanSeriesName} | baseRev:${rawBaseRev} | baseDC:${rawBaseDC} | end:${vrEndTagStr} | day:${sendDayVR}`;
      const mShortNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const leadSrcVal = getDynamicVal_(["Lead src", "Lead source", "Lead Source"]);
      const vatVal = getDynamicVal_(["VAT?", "VAT"]) || "Yes";
      const prodLineVal = getDynamicVal_(["Product line", "Product Line", "Prod. line"]);
      const pipeInv1Ref = pipelineInvoices && pipelineInvoices.inv1 ? String(pipelineInvoices.inv1.ref || "").trim() : "";
      const pipeInv1HasReal = Boolean(pipeInv1Ref && !isPlaceholderInvoice_(pipeInv1Ref));
      const expDayVR = 28;
      const pipeHasExp1 = Boolean(
        pipelineExpenses && ((parseFloat(pipelineExpenses.exp1.amt) || 0) > 0 || pipelineExpenses.exp1.desc)
      );

      for (let m = 0; m < vrMonthsCount; m++) {
        const ymVal = startYm + m;
        const yr = Math.floor(ymVal / 12);
        const mo = ((ymVal % 12) + 12) % 12;
        const mStart = new Date(yr, mo, 1);
        const mEnd = new Date(yr, mo + 1, 0);
        const targetRowN = newRow + m;
        const mJobName = `${cleanSeriesName} - ${mShortNames[mo]} ${yr}`;
        const maxDim = mEnd.getDate();
        const invDate = new Date(yr, mo, Math.min(sendDayVR, maxDim));
        const expDate = new Date(yr, mo, Math.min(expDayVR, maxDim));

        if (m > 0) {
          try {
            confirmedTab.unhideRow(targetRowN, 1);
          } catch { }
          if (isTargetJobCosting) {
            ensureJobCostingRowFormulas_(confirmedTab, targetRowN, true, headers, keyInfoTab, false);
          }
          setVal(targetRowN, "Client", details.client);
          setVal(targetRowN, "Project code", details.projCode);
          setVal(targetRowN, "Project / retainer", "Retainer");
          if (leadSrcVal !== undefined && leadSrcVal !== "") setVal(targetRowN, "Lead src", leadSrcVal);
          setVal(targetRowN, "VAT?", vatVal);
          if (prodLineVal !== undefined && prodLineVal !== "") setVal(targetRowN, "Product line", prodLineVal);
        }

        setVal(targetRowN, "Job name", mJobName);
        setVal(targetRowN, "RevUnevenSplit", aeTagStr);
        if (isTargetJobCosting) {
          setVal(targetRowN, "Date job will start", mStart);
          setVal(targetRowN, "Date job will end", mEnd);
          setVal(targetRowN, "Job revenue", rawBaseRev);
        } else {
          setVal(targetRowN, "Start date", mStart);
          setVal(targetRowN, "End date", mEnd);
          setVal(targetRowN, "Revenue", rawBaseRev);
          setVal(targetRowN, "Direct costs", rawBaseDC);
        }

        if (m > 0 || !pipeInv1HasReal) {
          if (rawBaseRev > 0) {
            setVal(targetRowN, "Project invoice 1 / monthly retainer (excl VAT)", rawBaseRev);
            setVal(targetRowN, "Inv 1 SEND date", invDate);
            setVal(
              targetRowN,
              "Inv 1 days to pay",
              (pipelineInvoices && pipelineInvoices.inv1 && pipelineInvoices.inv1.days) || daysVal
            );
          }
        }
        if ((m > 0 || !pipeHasExp1) && rawBaseDC > 0) {
          const rand4 = Math.floor(1000 + Math.random() * 9000);
          setVal(targetRowN, "Direct inv 1 descr.", "Placeholder - Direct cost");
          setVal(targetRowN, "Direct inv 1 amt", rawBaseDC);
          setVal(targetRowN, "Dir inv 1 VAT?", vatVal);
          setVal(targetRowN, "Direct inv 1 rec date", expDate);
          setVal(targetRowN, "Dir inv 1 days to pay", daysVal);
          setVal(targetRowN, "Dir inv 1 app id", `PLACE-EXP-${mShortNames[mo]}-${String(yr).slice(-2)}-${rand4}`);
        }
      }

      const logClientVR = formatLogField_(details.client);
      const logJobNameVR = formatLogField_(cleanSeriesName);
      const logCodeVR = formatLogField_(details.projCode);
      const codeSuffixVR = logCodeVR ? ` [${logCodeVR}]` : "";
      return `Converted Pipeline Variable Retainer (${vrMonthsCount} months) to Confirmed: ${logClientVR} | ${logJobNameVR}${codeSuffixVR}`;
    }
  }

  // Fixed Retainer (only if no child rows in Pipeline)
  if (
    isFixedRetainer &&
    (!pipelineChildRows || pipelineChildRows.length === 0) &&
    effectiveStartDate &&
    effectiveStartDate !== "_SKIP_THIS_CELL_" &&
    effectiveEndDate &&
    effectiveEndDate !== "_SKIP_THIS_CELL_" &&
    effectiveRevenue &&
    effectiveRevenue !== "_SKIP_THIS_CELL_"
  ) {
    const startDate = parseDateSafe_(effectiveStartDate);
    const endDate = parseDateSafe_(effectiveEndDate);

    let recurringAmt = parseFloat(String(effectiveRevenue).replace(/[^0-9.-]/g, "")) || 0;
    let recurringDaysRaw = daysVal;
    if (pipelineInvoices && pipelineInvoices.inv1.days) {
      recurringDaysRaw = pipelineInvoices.inv1.days;
    }
    if (recurringAmt === 0 && pipelineInvoices && (parseFloat(pipelineInvoices.inv1.amt) || 0) > 0) {
      recurringAmt = parseFloat(pipelineInvoices.inv1.amt);
    }

    const recurringDays = safeParseDays_(recurringDaysRaw, "Retainer Template");
    const retainerDurMode = safeGetKeyInfoRetainerDur_(keyInfoTab);
    const totalMonthsActual = computeInclusiveRetainerMonths_(startDate, endDate, retainerDurMode);
    const rowsToCreate = Math.min(totalMonthsActual, 18);

    if (totalMonthsActual >= 1) {
      for (let m = 0; m < rowsToCreate; m++) {
        const childRow = newRow + 1 + m;
        const maxDaysInMonth = new Date(startDate.getFullYear(), startDate.getMonth() + m + 1, 0).getDate();
        const invDate = new Date(
          startDate.getFullYear(),
          startDate.getMonth() + m,
          Math.min(targetDayVal, maxDaysInMonth)
        );
        setVal(childRow, "Client", details.client);
        setVal(childRow, "Job name", details.jobName);
        if (recurringAmt > 0) {
          setVal(childRow, "VAT?", "Yes");
          setVal(childRow, "Project invoice 1 / monthly retainer (excl VAT)", recurringAmt);
          setVal(childRow, "Inv 1 SEND date", invDate);
          setVal(childRow, "Inv 1 days to pay", recurringDays || daysVal);
        } else {
          setVal(childRow, "VAT?", "No");
        }
      }
      try {
        confirmedTab.shiftRowGroupDepth(newRow + 1, rowsToCreate, 1);
        confirmedTab.collapseRowGroup(newRow + 1, 1);
      } catch { }
      const logClient = formatLogField_(details.client);
      const logJobName = formatLogField_(details.jobName);
      const logCode = formatLogField_(details.projCode);
      const codeSuffix = logCode ? ` [${logCode}]` : "";
      return `Converted Pipeline Job to Confirmed Retainer: ${logClient} | ${logJobName}${codeSuffix}`;
    }
  }

  // Project Child Row Copy
  const isProject = !isRetainer;
  if (isProject && pipelineChildRows && pipelineChildRows.length > 0) {
    if (pipelineInvoices) {
      [1, 2, 3].forEach((slot) => {
        const k = `inv${slot}`;
        const refVal = String(pipelineInvoices[k].ref || "").trim();
        const isAutoPlaceholder = isPlaceholderInvoice_(refVal);
        if (!isAutoPlaceholder && (parseFloat(pipelineInvoices[k].amt) || 0) > 0) {
          setVal(
            newRow,
            slot === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${slot} (excl VAT)`,
            pipelineInvoices[k].amt
          );
          setVal(newRow, `Inv ${slot} SEND date`, pipelineInvoices[k].date);
          setVal(newRow, `Inv ${slot} status`, pipelineInvoices[k].status);
          setVal(newRow, `Inv ${slot} ref`, pipelineInvoices[k].ref);

          const invDays = safeParseDays_(pipelineInvoices[k].days, `Parent Inv ${slot}`);
          setVal(newRow, `Inv ${slot} days to pay`, invDays || daysVal);
        }
      });
    }

    for (let c = 0; c < pipelineChildRows.length; c++) {
      const childRow = newRow + 1 + c;
      const child = pipelineChildRows[c];
      setVal(childRow, "Client", details.client);
      setVal(childRow, "Job name", details.jobName);
      if (child.revUnevenSplit) setVal(childRow, "RevUnevenSplit", child.revUnevenSplit);

      if (child.invoices) {
        [1, 2, 3].forEach((slot) => {
          const ck = `inv${slot}`;
          const cRefVal = String(child.invoices[ck].ref || "").trim();
          const cIsAutoPlaceholder = isPlaceholderInvoice_(cRefVal);
          if (!cIsAutoPlaceholder && (parseFloat(child.invoices[ck].amt) || 0) > 0) {
            setVal(childRow, "VAT?", "Yes");
            setVal(
              childRow,
              slot === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${slot} (excl VAT)`,
              child.invoices[ck].amt
            );
            setVal(childRow, `Inv ${slot} SEND date`, child.invoices[ck].date);
            setVal(childRow, `Inv ${slot} status`, child.invoices[ck].status);
            setVal(childRow, `Inv ${slot} ref`, child.invoices[ck].ref);

            const cInvDays = safeParseDays_(child.invoices[ck].days, `Child ${c + 1} Inv ${slot}`);
            setVal(childRow, `Inv ${slot} days to pay`, cInvDays || daysVal);
          }
        });
      }

      if (child.expenses) {
        ["exp1", "exp2", "exp3"].forEach((k, idx) => {
          const ei = idx + 1;
          if ((parseFloat(child.expenses[k].amt) || 0) > 0 || child.expenses[k].desc) {
            setVal(childRow, `Direct inv ${ei} amt`, child.expenses[k].amt);
            setVal(childRow, `Direct inv ${ei} descr.`, child.expenses[k].desc);
            setVal(childRow, `Direct inv ${ei} rec date`, child.expenses[k].date);
            setVal(childRow, `Dir inv ${ei} app id`, child.expenses[k].id);
            setVal(childRow, `Dir inv ${ei} status`, child.expenses[k].status);
            setVal(childRow, `Dir inv ${ei} VAT?`, child.expenses[k].vat);

            const cExpDays = safeParseDays_(child.expenses[k].days, `Child ${c + 1} Exp ${ei}`);
            setVal(childRow, `Dir inv ${ei} days to pay`, cExpDays || daysVal);
          }
        });
      }
    }
    if (pipelineChildRows.length > 0) {
      try {
        confirmedTab.shiftRowGroupDepth(newRow + 1, pipelineChildRows.length, 1);
        confirmedTab.collapseRowGroup(newRow + 1, 1);
      } catch { }
    }
    const logClient = formatLogField_(details.client);
    const logJobName = formatLogField_(details.jobName);
    const logCode = formatLogField_(details.projCode);
    const codeSuffix = logCode ? ` [${logCode}]` : "";
    return `Copied Pipeline Project (with ${pipelineChildRows.length} child rows) to Confirmed: ${logClient} | ${logJobName}${codeSuffix}`;
  }

  // Manual Invoice Copy (Fallback)
  if (!isRetainer && pipelineInvoices) {
    [1, 2, 3].forEach((slot) => {
      const k = `inv${slot}`;
      const refVal = String(pipelineInvoices[k].ref || "").trim();
      const isAutoPlaceholder = isPlaceholderInvoice_(refVal);
      if (!isAutoPlaceholder && (parseFloat(pipelineInvoices[k].amt) || 0) > 0) {
        setVal(
          newRow,
          slot === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${slot} (excl VAT)`,
          pipelineInvoices[k].amt
        );
        setVal(newRow, `Inv ${slot} SEND date`, pipelineInvoices[k].date);
        setVal(newRow, `Inv ${slot} status`, pipelineInvoices[k].status);
        setVal(newRow, `Inv ${slot} ref`, pipelineInvoices[k].ref);

        const fInvDays = safeParseDays_(pipelineInvoices[k].days, `Fallback Inv ${slot}`);
        setVal(newRow, `Inv ${slot} days to pay`, fInvDays || daysVal);
      }
    });
  }

  const logClient = formatLogField_(details.client);
  const logJobName = formatLogField_(details.jobName);
  const logCode = formatLogField_(details.projCode);
  const codeSuffix = logCode ? ` [${logCode}]` : "";
  return `Copied Pipeline Project to Confirmed: ${logClient} | ${logJobName}${codeSuffix}`;
}

// ============================================================================
// 4. UPDATE CHECKED ROWS — LEFT & RIGHT (`4_CRM_Tasks.gs:684-1759`)
// ============================================================================

export function evaluateUpdateCheckedRows_({
  crmCompTab,
  alertTab,
  keyInfoTab,
  confirmedTab,
  pipelineTab,
  expectedStageName = null,
  nowDate = new Date(),
  allowMassDelete = false,
  pausedConfirmedCodes = null,
} = {}) {
  const invoiceGenMode = alertTab ? getTabCellValue_(alertTab, "B50") : "None";
  const retainerDay = alertTab ? parseInt(getTabCellValue_(alertTab, "B51"), 10) || 0 : 0;
  const defaultDays = alertTab ? parseInt(getTabCellValue_(alertTab, "B52"), 10) || 30 : 30;
  const pipelineMode = keyInfoTab ? getTabCellValue_(keyInfoTab, "Q9") : "";
  const copyToConfFlag = alertTab ? getTabCellValue_(alertTab, "B82") : "No";

  const COLUMN_CONFIG = {
    checkboxCol: { section: "Dashboard compare", header: "Update?" },
    dataStartCol: { section: "Actions required", header: "Client" },
    idCol: { section: "Actions required", header: "Project code" },
    copiedStatusColSrc: { section: "Actions required", header: "Copied to confirmed tab?" },
    jobCol: { section: "Actions required", header: ["Job name", "Job"] },
    revenueCol: { section: "Actions required", header: "Revenue" },
    startDateCol: { section: "Actions required", header: "Start date" },
    endDateCol: { section: "Actions required", header: "End date" },
    jobTypeCol: { section: "Actions required", header: ["Project / retainer", "Type"] },
    dateConfCol: { section: "Actions required", header: "Date conf" },
    leadSrcCol: { section: "Actions required", header: "Lead src" },
    directCostsCol: { section: "Actions required", header: "Direct costs" },
    prodLineCol: { section: "Actions required", header: "Prod. line" },
  };

  const sourceSpreadsheetId = keyInfoTab ? getTabCellValue_(keyInfoTab, "X28") : "";
  const sourceIdCol = 3;
  const sourceDataStartCol = 1;
  const discrepancyDataNumCols = 40;
  const result = { count: 0, jobsToCheck: [], revertedJobs: [], deletedJobs: [], logs: [], needsInvoiceGapAudit: false };

  if (!sourceSpreadsheetId || !crmCompTab) return result;

  const sectionHeaders = crmCompTab.getValues(4, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const columnHeaders = crmCompTab.getValues(5, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const foundColumns = findColumnIndexes_(sectionHeaders, columnHeaders, COLUMN_CONFIG);

  const {
    checkboxCol,
    dataStartCol,
    idCol,
    copiedStatusColSrc,
    revenueCol,
    startDateCol,
    endDateCol,
    jobCol,
    jobTypeCol,
  } = foundColumns;
  const sourceSheetName = String(getTabCellValue_(crmCompTab, "B2") || "").trim();
  const modeCleanGuard = String(pipelineMode || "").trim().toLowerCase();

  if (expectedStageName && sourceSheetName !== expectedStageName) {
    if (checkboxCol > 0) {
      const blanks = Array.from({ length: 1001 }, () => [false]);
      crmCompTab.setRangeValues(6, checkboxCol, blanks, { recordRemote: false });
    }
    return result;
  }
  if (sourceSheetName === "Confirmed" && modeCleanGuard !== "pipeandconf" && modeCleanGuard !== "confirmed") {
    if (checkboxCol > 0) {
      const blanks = Array.from({ length: 1001 }, () => [false]);
      crmCompTab.setRangeValues(6, checkboxCol, blanks, { recordRemote: false });
    }
    return result;
  }

  const dashRange = sourceSheetName === "Pipeline" ? "A59:B66" : "D59:E66";
  const dashSettings = getDiscrepancySettings_(alertTab, dashRange);
  const normalizeHdr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  const sourceTab = sourceSheetName === "Confirmed" ? confirmedTab : sourceSheetName === "Pipeline" ? pipelineTab : null;
  if (!sourceTab) {
    result.logs.push(`Error: CRM Workflow - Sheet '${sourceSheetName}' not found in Client Spreadsheet.`);
    result.hasError = true;
    result.error = `Sheet '${sourceSheetName}' not found in Client Spreadsheet.`;
    return result;
  }

  let copiedStatusColDest = -1;
  const sourceHeaders = sourceTab.getValues(1, 1, 1, sourceTab.getLastColumn())[0] || [];
  const isJobCosting = isJobCostingSheet_(sourceHeaders, keyInfoTab);
  const settingsToHeadersMap = getSettingsToHeadersMap_(isJobCosting);

  const excludedDataHeaders = [];
  const itemsToStrip = [...(dashSettings.exclude || []), ...(dashSettings.ignore || [])];
  itemsToStrip.forEach((setting) => {
    const cleanSetting = String(setting).trim();
    if (settingsToHeadersMap[cleanSetting]) {
      settingsToHeadersMap[cleanSetting].forEach((h) => {
        excludedDataHeaders.push(normalizeHdr(h));
      });
    }
  });

  if (sourceSheetName === "Pipeline") {
    const destIdx = sourceHeaders.findIndex(
      (h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "copiedtoconfirmedtab"
    );
    copiedStatusColDest = destIdx !== -1 ? destIdx + 1 : -1;
  }

  let actualSourceIdCol =
    sourceHeaders.findIndex((h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "projectcode") + 1;
  if (actualSourceIdCol === 0) actualSourceIdCol = 3;

  const discrepancyData = crmCompTab.getValues(6, 1, 1001, crmCompTab.getLastColumn());
  const crmColPresence =
    sourceSheetName === "Pipeline"
      ? getCrmSourceColumnPresence_(discrepancyData, columnHeaders)
      : { hasAnyRevenue: false, hasAnyLikelihood: false };
  const sourceIds = sourceTab
    .getValues(2, actualSourceIdCol, Math.max(1, sourceTab.getMaxRows() - 1), 1)
    .flat()
    .map((id) => String(id || "").trim().toUpperCase());

  let trueLastRow = 0;
  const isConfSource = sourceSheetName === "Confirmed";
  const rowsToRead = Math.min(Math.max(1, sourceTab.getLastRow() + 1), sourceTab.getMaxRows());
  const allSourceData = sourceTab.getValues(1, 1, rowsToRead, 96);
  for (let i = allSourceData.length - 1; i >= 0; i--) {
    const row = allSourceData[i] || [];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (isConfSource && isNonZeroRecharged_(row[17]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, isConfSource ? 62 : 60).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = i + 1;
      break;
    }
  }
  let nextAvailableRow = Math.max(3, trueLastRow + 1);

  const blankCodeCandidates =
    sourceSheetName === "Pipeline"
      ? buildBlankCodePipelineCandidates_(sourceHeaders, allSourceData, actualSourceIdCol)
      : [];
  const likelColSrc =
    sectionHeaders.length > 0
      ? findColumnIndexes_(sectionHeaders, columnHeaders, {
        likelCol: { section: "Actions required", header: ["% likel.", "Likelihood"] },
      }).likelCol
      : -1;
  const pendingCrmDeals = [];
  if (sourceSheetName === "Pipeline" && blankCodeCandidates.length > 0) {
    for (let k = 0; k < discrepancyData.length; k++) {
      if (discrepancyData[k][checkboxCol - 1] !== true) continue;
      const pCode = String(discrepancyData[k][idCol - 1] || "").trim().toUpperCase();
      if (!pCode || sourceIds.indexOf(pCode) !== -1) continue;
      pendingCrmDeals.push({
        code: pCode,
        client: dataStartCol > 0 ? discrepancyData[k][dataStartCol - 1] : "",
        job: jobCol > 0 ? discrepancyData[k][jobCol - 1] : "",
        revenue: revenueCol > 0 ? discrepancyData[k][revenueCol - 1] : "",
        startDate: startDateCol > 0 ? discrepancyData[k][startDateCol - 1] : "",
        endDate: endDateCol > 0 ? discrepancyData[k][endDateCol - 1] : "",
        likelihood: likelColSrc > 0 ? discrepancyData[k][likelColSrc - 1] : "",
      });
    }
  }

  if (sourceSheetName === "Confirmed") {
    let checkedDeleteCount = 0;
    for (let k = 0; k < discrepancyData.length; k++) {
      if (discrepancyData[k][checkboxCol - 1] === true && String(discrepancyData[k][copiedStatusColSrc - 1]) === "DELETE") {
        checkedDeleteCount++;
      }
    }
    const activeSourceCount = sourceIds.filter(Boolean).length;
    if (
      !allowMassDelete &&
      (checkedDeleteCount >= 10 || (checkedDeleteCount >= 5 && checkedDeleteCount / Math.max(1, activeSourceCount) >= 0.5))
    ) {
      return {
        ...result,
        hasError: true,
        massDeleteBlocked: true,
        error: `CRM mass-DELETE circuit breaker tripped: ${checkedDeleteCount} DELETE rows out of ${activeSourceCount} active Confirmed jobs.`,
      };
    }
  }

  for (let i = 0; i < discrepancyData.length; i++) {
    const isChecked = discrepancyData[i][checkboxCol - 1];
    if (isChecked === true) {
      const rawUniqueId = discrepancyData[i][idCol - 1];
      if (!rawUniqueId || String(rawUniqueId).trim() === "") {
        crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
        continue;
      }
      const uniqueIdToFind = String(rawUniqueId).trim().toUpperCase();
      const clientName = dataStartCol > 0 ? discrepancyData[i][dataStartCol - 1] : "Unknown";
      const jobName = jobCol > 0 ? discrepancyData[i][jobCol - 1] : "Unknown";
      const dataToCopy = discrepancyData[i].slice(dataStartCol - 1, dataStartCol - 1 + discrepancyDataNumCols);
      const sourceValue = String(discrepancyData[i][copiedStatusColSrc - 1]);
      let isDeletion = false;
      let wasUpdated = false;
      let datesChanged = false;

      if (sourceSheetName === "Confirmed" && sourceValue === "DELETE") {
        const searchId = String(uniqueIdToFind || "").trim().toUpperCase();
        const targetRowIndex = sourceIds.indexOf(searchId);
        if (targetRowIndex !== -1) {
          const targetRow = targetRowIndex + 2;
          clearJobRowPreservingFormulas_(sourceTab, targetRow, true, sourceHeaders, keyInfoTab);
          result.deletedJobs.push(uniqueIdToFind);
          result.logs.push(`Deleted Confirmed Job: Row ${targetRow}, ${clientName} (ID: ${uniqueIdToFind})`);
          isDeletion = true;
          wasUpdated = true;
        }
      }

      if (!isDeletion) {
        const searchId = String(uniqueIdToFind || "").trim().toUpperCase();
        let targetRowIndex = sourceIds.indexOf(searchId);
        let autoLinkedNote = "";
        if (targetRowIndex === -1 && sourceSheetName === "Pipeline" && blankCodeCandidates.length > 0) {
          const matchedCand = findClearBlankCodePipelineMatch_(
            blankCodeCandidates,
            {
              code: searchId,
              client: clientName,
              job: jobName,
              revenue: revenueCol > 0 ? discrepancyData[i][revenueCol - 1] : "",
              startDate: startDateCol > 0 ? discrepancyData[i][startDateCol - 1] : "",
              endDate: endDateCol > 0 ? discrepancyData[i][endDateCol - 1] : "",
              likelihood: likelColSrc > 0 ? discrepancyData[i][likelColSrc - 1] : "",
            },
            pendingCrmDeals
          );
          if (matchedCand) {
            matchedCand.claimed = true;
            const safeAutoCode = sanitizeSheetCell_(uniqueIdToFind);
            sourceTab.textCols.add(actualSourceIdCol - 1);
            sourceTab.setCell(matchedCand.rowNum, actualSourceIdCol, safeAutoCode, { isRef: true });
            sourceIds[matchedCand.rowNum - 2] = searchId;
            targetRowIndex = matchedCand.rowNum - 2;
            autoLinkedNote = `Auto-linked blank-code Row ${matchedCand.rowNum} -> ${uniqueIdToFind}`;
            wasUpdated = true;
          }
        }

        if (targetRowIndex !== -1) {
          const targetRow = targetRowIndex + 2;
          const existingValues = sourceTab.getValues(targetRow, sourceDataStartCol, 1, discrepancyDataNumCols)[0] || [];
          const rowChanges = autoLinkedNote ? [autoLinkedNote] : [];

          const jobIndexOffset = jobCol > 0 ? jobCol - dataStartCol : -1;
          const revIndexOffset = revenueCol > 0 ? revenueCol - dataStartCol : -1;
          const startIndexOffset = startDateCol > 0 ? startDateCol - dataStartCol : -1;
          const endDateIndexOffset = endDateCol > 0 ? endDateCol - dataStartCol : -1;

          const oldClient = String(existingValues[0] || "").trim().toLowerCase();
          const oldJob = jobIndexOffset >= 0 ? String(existingValues[jobIndexOffset] || "").trim().toLowerCase() : "";
          const newClient = String(dataToCopy[0] || "").trim();
          const newJob = jobIndexOffset >= 0 ? String(dataToCopy[jobIndexOffset] || "").trim() : "";

          const clientChanged =
            valuesAreDifferent_(existingValues[0], dataToCopy[0]) &&
            newClient.toUpperCase() !== "IGNORE" &&
            newClient.toUpperCase() !== "<IGNORE>";
          const jobChanged =
            jobIndexOffset >= 0 &&
            valuesAreDifferent_(existingValues[jobIndexOffset], dataToCopy[jobIndexOffset]) &&
            newJob.toUpperCase() !== "IGNORE" &&
            newJob.toUpperCase() !== "<IGNORE>";
          const protectConfirmedClient =
            sourceSheetName === "Confirmed" && clientChanged
              ? hasRealLinkedInvoiceOnConfirmedBlock_(sourceTab, targetRow, oldClient, oldJob)
              : false;
          const effectiveClientChanged = clientChanged && !protectConfirmedClient;

          const newStart = startIndexOffset >= 0 ? String(dataToCopy[startIndexOffset]).toUpperCase() : "IGNORE";
          const newEnd = endDateIndexOffset >= 0 ? String(dataToCopy[endDateIndexOffset]).toUpperCase() : "IGNORE";
          const jcStartStr = String(dataToCopy[5] ?? "").toUpperCase();
          const jcEndStr = String(dataToCopy[6] ?? "").toUpperCase();
          const startDateChanged =
            (startIndexOffset >= 0 &&
              valuesAreDifferent_(existingValues[startIndexOffset], dataToCopy[startIndexOffset]) &&
              newStart !== "IGNORE" &&
              newStart !== "<IGNORE>") ||
            (isJobCostingSheet_(sourceHeaders, keyInfoTab) &&
              valuesAreDifferent_(existingValues[5], dataToCopy[5]) &&
              jcStartStr !== "IGNORE" &&
              jcStartStr !== "<IGNORE>" &&
              jcStartStr !== "");
          const endDateChanged =
            (endDateIndexOffset >= 0 &&
              valuesAreDifferent_(existingValues[endDateIndexOffset], dataToCopy[endDateIndexOffset]) &&
              newEnd !== "IGNORE" &&
              newEnd !== "<IGNORE>") ||
            (isJobCostingSheet_(sourceHeaders, keyInfoTab) &&
              valuesAreDifferent_(existingValues[6], dataToCopy[6]) &&
              jcEndStr !== "IGNORE" &&
              jcEndStr !== "<IGNORE>" &&
              jcEndStr !== "");
          datesChanged = startDateChanged || endDateChanged;

          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeader = normalizeHdr(columnHeaders[headerIndex]);
            const destHeader = normalizeHdr(sourceHeaders[j]);
            const shouldExclude = excludedDataHeaders.includes(crmHeader) || excludedDataHeaders.includes(destHeader);
            if (shouldExclude) continue;
            if (protectConfirmedClient && (destHeader === "client" || j === 0)) continue;

            const cNameStr = String(dataToCopy[0] === null || dataToCopy[0] === undefined ? "" : dataToCopy[0]).trim();
            const jNameStr =
              jobIndexOffset >= 0 && dataToCopy[jobIndexOffset] !== null && dataToCopy[jobIndexOffset] !== undefined
                ? String(dataToCopy[jobIndexOffset]).trim()
                : "";
            const hasMatchedCrmIdentity = Boolean(
              uniqueIdToFind &&
              ((cNameStr && cNameStr.toUpperCase() !== "IGNORE" && cNameStr.toUpperCase() !== "<IGNORE>") ||
                (jNameStr && jNameStr.toUpperCase() !== "IGNORE" && jNameStr.toUpperCase() !== "<IGNORE>"))
            );
            const blankZeroRes = resolvePipelineBlankZeroCell_({
              sourceSheetName,
              rawIncoming: dataToCopy[j],
              crmHeader,
              destHeader,
              isJobCosting,
              hasMatchedCrmIdentity,
              crmColPresence,
              existingVal: existingValues[j],
              uniqueIdToFind,
            });
            const effectiveVal = blankZeroRes.effectiveVal;
            const effectiveIncomingStr = blankZeroRes.effectiveIncomingStr;

            if (
              valuesAreDifferent_(existingValues[j], effectiveVal) &&
              effectiveIncomingStr !== "IGNORE" &&
              effectiveIncomingStr !== "<IGNORE>" &&
              effectiveIncomingStr !== ""
            ) {
              const colToUpdate = sourceDataStartCol + j;
              if (isJobCosting && [11, 13, 14, 15, 21, 33, 34, 38, 39, 41].includes(colToUpdate)) continue;
              const isCrmTextCol = [1, 2, 3, 5, 37].includes(colToUpdate) || colToUpdate === actualSourceIdCol;
              const valToWrite = isCrmTextCol && typeof effectiveVal === "number" ? String(effectiveVal) : effectiveVal;
              sourceTab.setCell(targetRow, colToUpdate, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
              if (CRM_INVOICE_GAP_IMPACT_COLS_1BASED_.has(colToUpdate)) {
                result.needsInvoiceGapAudit = true;
              }
              if (isJobCosting) {
                restoreJobCostingDerivedFormulasForEditedCol_(
                  sourceTab,
                  targetRow,
                  colToUpdate,
                  sourceSheetName === "Confirmed"
                );
              }
              wasUpdated = true;

              const oldVal =
                existingValues[j] instanceof Date
                  ? formatGasDate(existingValues[j], DEFAULT_TZ, "dd/MM/yy")
                  : existingValues[j];
              const newVal = formatDateDdMmYyOrPass_(effectiveVal, existingValues[j], DEFAULT_TZ);

              const headerName = destHeader;
              let logString = blankZeroRes.canCoerceBlankToZero
                ? `${headerName}: '${oldVal}' -> '0' (CRM blank)`
                : `${headerName}: '${oldVal}' -> '${newVal}'`;
              if (!blankZeroRes.canCoerceBlankToZero && String(oldVal).trim() !== "" && String(newVal).trim() === "") {
                logString = `⚠️ WARNING: CRM wiped data blank! ${logString}`;
              }
              rowChanges.push(logString);
            }
          }

          if (effectiveClientChanged || jobChanged) {
            let cascadeCount = 0;
            let r = targetRow + 1;
            const lastRow = sourceTab.getLastRow();
            while (r <= lastRow) {
              const childVals = sourceTab.getValues(r, sourceDataStartCol, 1, discrepancyDataNumCols)[0] || [];
              const childClient = String(childVals[0] || "").trim().toLowerCase();
              const childJob = jobIndexOffset >= 0 ? String(childVals[jobIndexOffset] || "").trim().toLowerCase() : "";
              if (childClient !== oldClient || childJob !== oldJob) break;

              const childRevRaw = revIndexOffset >= 0 ? childVals[revIndexOffset] : "";
              const childRev = parseFloat(String(childRevRaw).replace(/[^0-9.-]/g, "")) || 0;
              const childStart = startIndexOffset >= 0 ? childVals[startIndexOffset] : "";
              if (childRev > 0 || (childStart && String(childStart).trim() !== "")) break;

              if (effectiveClientChanged) sourceTab.setCell(r, sourceDataStartCol, sanitizeSheetCell_(newClient), { isRef: true });
              if (jobChanged && jobIndexOffset >= 0) {
                sourceTab.setCell(r, sourceDataStartCol + jobIndexOffset, sanitizeSheetCell_(newJob), { isRef: true });
              }
              cascadeCount++;
              r++;
            }
            if (cascadeCount > 0) rowChanges.push(`Cascaded name updates to ${cascadeCount} child row(s)`);
          }

          if (sourceSheetName === "Pipeline" && copiedStatusColDest > 0 && copiedStatusColSrc > 0) {
            const destValue = String(sourceTab.getValue(targetRow, copiedStatusColDest));
            if (valuesAreDifferent_(sourceValue, destValue)) {
              if (destValue === "Yes" && sourceValue === "No" && isJobInConfirmed_(confirmedTab, uniqueIdToFind)) {
                // Keep 'Yes' in Pipeline when job is active on Confirmed tab
              } else {
                sourceTab.setCell(targetRow, copiedStatusColDest, sourceValue);
                wasUpdated = true;
                const changeReason = destValue === "Yes" && sourceValue === "No" ? " (Reverted by Source)" : "";
                rowChanges.push(`Copied Status: '${destValue}' -> '${sourceValue}'${changeReason}`);
                if (sourceValue === "Yes") result.jobsToCheck.push(uniqueIdToFind);
                if (destValue === "Yes" && sourceValue === "No") result.revertedJobs.push(uniqueIdToFind);
              }
            }
          }
          if (wasUpdated) {
            result.logs.push(
              `Updated ${sourceSheetName}: Row ${targetRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)} - ${rowChanges.join(", ")}`
            );
          }
        } else {
          if (
            sourceSheetName === "Confirmed" &&
            pausedConfirmedCodes instanceof Set &&
            pausedConfirmedCodes.has(uniqueIdToFind)
          ) {
            result.logs.push(
              `[CRM Closed-Month Guard] Paused creating Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
            );
            crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
            continue;
          }
          if (nextAvailableRow > sourceTab.getMaxRows()) sourceTab.insertRowsAfter(sourceTab.getMaxRows(), 5);
          ensureJobCostingRowFormulas_(sourceTab, nextAvailableRow, sourceSheetName === "Confirmed", sourceHeaders, keyInfoTab, false);

          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            const destColAbs = sourceDataStartCol + j;
            if (str !== "IGNORE" && str !== "<IGNORE>" && str !== "") {
              const isCrmTextCol = [1, 2, 3, 5, 37].includes(destColAbs) || destColAbs === actualSourceIdCol;
              const valToWrite = isCrmTextCol && typeof val === "number" ? String(val) : val;
              sourceTab.setCell(nextAvailableRow, destColAbs, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
            }
          }

          wasUpdated = true;
          result.needsInvoiceGapAudit = true;
          try {
            sourceTab.unhideRow(nextAvailableRow, 1);
          } catch { }

          if (sourceSheetName === "Confirmed") {
            const destDateConfCol = sourceHeaders.findIndex((h) => String(h || "").trim().toLowerCase() === "date conf");
            if (destDateConfCol !== -1) {
              sourceTab.setCell(nextAvailableRow, destDateConfCol + 1, new Date(nowDate));
            }
          }

          result.logs.push(
            `Created New ${sourceSheetName} Job: Row ${nextAvailableRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)}`
          );
          sourceIds.push(uniqueIdToFind);
          nextAvailableRow++;
        }

        // Copy to Confirmed logic
        const isPipeline = sourceSheetName === "Pipeline";
        const modeClean = String(pipelineMode).trim().toLowerCase();
        const isPipelineMode = modeClean === "pipeline" || modeClean === "pipeandconf";
        const isCopyEnabled = String(copyToConfFlag).trim().toLowerCase() === "yes";
        const isReadyToCopy = String(sourceValue).trim().toLowerCase() === "yes";
        let alreadyMarkedCopiedAndInConfirmed = false;
        if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && targetRowIndex !== -1 && copiedStatusColDest > 0) {
          const existingCopiedVal = String(
            sourceTab.getValues(targetRowIndex + 2, copiedStatusColDest, 1, 1)?.[0]?.[0] || ""
          ).trim().toLowerCase();
          if (existingCopiedVal === "yes" && confirmedTab && isJobInConfirmed_(confirmedTab, uniqueIdToFind)) {
            alreadyMarkedCopiedAndInConfirmed = true;
          }
        }
        if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && !alreadyMarkedCopiedAndInConfirmed) {
          if (pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(uniqueIdToFind)) {
            result.logs.push(
              `[CRM Closed-Month Guard] Paused copying Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
            );
          } else {
          const dynamicData = {};
          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeaderRaw = String(columnHeaders[headerIndex] || "").trim();
            if (!crmHeaderRaw) continue;
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            if (str !== "IGNORE" && str !== "<IGNORE>") {
              dynamicData[crmHeaderRaw] = val;
            }
          }

          const sanitizeIgnore = (val) => {
            const str = String(val).trim().toUpperCase();
            return str === "IGNORE" || str === "<IGNORE>" ? "_SKIP_THIS_CELL_" : val;
          };

          const jobDetails = {
            client: sanitizeIgnore(clientName),
            jobName: sanitizeIgnore(jobName),
            projCode: uniqueIdToFind,
            revenue: revenueCol > 0 ? sanitizeIgnore(discrepancyData[i][revenueCol - 1]) : "",
            startDate: startDateCol > 0 ? sanitizeIgnore(discrepancyData[i][startDateCol - 1]) : "",
            endDate: endDateCol > 0 ? sanitizeIgnore(discrepancyData[i][endDateCol - 1]) : "",
            jobType: jobTypeCol > 0 ? sanitizeIgnore(String(discrepancyData[i][jobTypeCol - 1])) : "Project",
            dateConf: new Date(nowDate),
            dynamicPayload: dynamicData,
          };
          let pipelineInvoiceData = null;
          let pipelineExpenseData = null;

          if (targetRowIndex !== -1) {
            const pipeRow = targetRowIndex + 2;
            const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            const map = Object.create(null);
            sourceHeaders.forEach((h, idx) => {
              map[normalize(h)] = idx;
            });
            const rowValues = sourceTab.getValues(pipeRow, 1, 1, sourceTab.getLastColumn())[0] || [];
            const getVal = (key) => (map[key] !== undefined ? rowValues[map[key]] : "");

            jobDetails.revUnevenSplit = getVal("revunevensplit");
            pipelineInvoiceData = {
              inv1: { amt: getVal("projectinvoice1monthlyretainerexclvat"), date: getVal("inv1senddate"), status: getVal("inv1status"), ref: getVal("inv1ref"), days: getVal("inv1daystopay") },
              inv2: { amt: getVal("projectinvoice2exclvat"), date: getVal("inv2senddate"), status: getVal("inv2status"), ref: getVal("inv2ref"), days: getVal("inv2daystopay") },
              inv3: { amt: getVal("projectinvoice3exclvat"), date: getVal("inv3senddate"), status: getVal("inv3status"), ref: getVal("inv3ref"), days: getVal("inv3daystopay") },
            };
            pipelineExpenseData = {
              exp1: { amt: getVal("directinv1amt"), date: getVal("directinv1recdate"), desc: getVal("directinv1descr"), id: getVal("dirinv1appid") || getVal("directinv1appid"), status: getVal("dirinv1status"), days: getVal("dirinv1daystopay"), vat: getVal("dirinv1vat") },
              exp2: { amt: getVal("directinv2amt"), date: getVal("directinv2recdate"), desc: getVal("directinv2descr"), id: getVal("dirinv2appid") || getVal("directinv2appid"), status: getVal("dirinv2status"), days: getVal("dirinv2daystopay"), vat: getVal("dirinv2vat") },
              exp3: { amt: getVal("directinv3amt"), date: getVal("directinv3recdate"), desc: getVal("directinv3descr"), id: getVal("dirinv3appid") || getVal("directinv3appid"), status: getVal("dirinv3status"), days: getVal("dirinv3daystopay"), vat: getVal("dirinv3vat") },
            };
            void datesChanged;
          }

          let pipelineChildRows = null;
          if (targetRowIndex !== -1) {
            pipelineChildRows = getProjectChildRows_(sourceTab, sourceHeaders, targetRowIndex + 2, clientName, jobName);
          }
          const copyLog = copyPipelineJobToConfirmed_({
            confirmedTab,
            keyInfoTab,
            details: jobDetails,
            pipelineInvoices: pipelineInvoiceData,
            pipelineExpenses: pipelineExpenseData,
            genMode: invoiceGenMode,
            retainerDay,
            defaultDays,
            pipelineChildRows,
            nowDate,
          });

          if (!copyLog.includes("Error") && !copyLog.includes("Skipped")) {
            if (!pipelineInvoiceData) {
              result.needsGapAudit = true;
            }
            if (copiedStatusColDest > 0) {
              const freshIdsRows = Math.min(sourceTab.getLastRow(), sourceTab.getMaxRows() - 1);
              const freshIds =
                freshIdsRows > 0
                  ? sourceTab
                    .getValues(2, sourceIdCol, freshIdsRows, 1)
                    .flat()
                    .map((id) => String(id || "").trim().toUpperCase())
                  : [];
              const actualRowIndex = freshIds.indexOf(String(uniqueIdToFind).trim().toUpperCase());
              if (actualRowIndex !== -1) {
                sourceTab.setCell(actualRowIndex + 2, copiedStatusColDest, "Yes");
                result.jobsToCheck.push(uniqueIdToFind);
              }
            }
            wasUpdated = true;
          }
          result.logs.push(copyLog);
          }
        }
      }

      if (wasUpdated) result.count++;
      crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
    }
  }

  return result;
}

export function evaluateUpdateCheckedRowsRight_({
  crmCompTab,
  alertTab,
  keyInfoTab,
  confirmedTab,
  pipelineTab,
  expectedStageName = null,
  nowDate = new Date(),
  allowMassDelete = false,
  pausedConfirmedCodes = null,
} = {}) {
  const invoiceGenMode = alertTab ? getTabCellValue_(alertTab, "B50") : "None";
  const retainerDay = alertTab ? parseInt(getTabCellValue_(alertTab, "B51"), 10) || 0 : 0;
  const defaultDays = alertTab ? parseInt(getTabCellValue_(alertTab, "B52"), 10) || 30 : 30;
  const pipelineMode = keyInfoTab ? getTabCellValue_(keyInfoTab, "Q9") : "";
  const copyToConfFlag = alertTab ? getTabCellValue_(alertTab, "B82") : "No";

  const COLUMN_CONFIG = {
    checkboxCol: { section: "CRM compare", header: "Push?" },
    dataStartCol: { section: "Actions required 2", header: "Client" },
    idCol: { section: "Actions required 2", header: "Project code" },
    copiedStatusColSrc: { section: "Actions required 2", header: "Copied to confirmed tab?" },
    jobCol: { section: "Actions required 2", header: ["Job name", "Job"] },
    revenueCol: { section: "Actions required 2", header: "Revenue" },
    startDateCol: { section: "Actions required 2", header: "Start date" },
    endDateCol: { section: "Actions required 2", header: "End date" },
    jobTypeCol: { section: "Actions required 2", header: ["Project / retainer", "Type"] },
    dateConfCol: { section: "Actions required 2", header: "Date conf" },
    leadSrcCol: { section: "Actions required 2", header: "Lead src" },
    directCostsCol: { section: "Actions required 2", header: "Direct costs" },
    prodLineCol: { section: "Actions required 2", header: "Prod. line" },
  };

  const sourceSpreadsheetId = keyInfoTab ? getTabCellValue_(keyInfoTab, "X28") : "";
  const sourceIdCol = 3;
  const sourceDataStartCol = 1;
  const discrepancyDataNumCols = 40;
  const result = { count: 0, jobsToCheck: [], revertedJobs: [], deletedJobs: [], logs: [], needsInvoiceGapAudit: false };

  if (!sourceSpreadsheetId || !crmCompTab) return result;

  const sectionHeaders = crmCompTab.getValues(4, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const columnHeaders = crmCompTab.getValues(5, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const foundColumns = findColumnIndexes_(sectionHeaders, columnHeaders, COLUMN_CONFIG);

  // Verbatim divergence: Right returns early on missing required columns (`4_CRM_Tasks.gs:1295-1298`)
  if (foundColumns.errorList.length > 0) {
    return result;
  }

  const {
    checkboxCol,
    dataStartCol,
    idCol,
    copiedStatusColSrc,
    revenueCol,
    startDateCol,
    endDateCol,
    jobCol,
    jobTypeCol,
  } = foundColumns;
  const sourceSheetName = String(getTabCellValue_(crmCompTab, "B2") || "").trim();
  const modeCleanGuard = String(pipelineMode || "").trim().toLowerCase();

  if (expectedStageName && sourceSheetName !== expectedStageName) {
    if (checkboxCol > 0) {
      const blanks = Array.from({ length: 1001 }, () => [false]);
      crmCompTab.setRangeValues(6, checkboxCol, blanks, { recordRemote: false });
    }
    return result;
  }
  if (sourceSheetName === "Confirmed" && modeCleanGuard !== "pipeandconf" && modeCleanGuard !== "confirmed") {
    if (checkboxCol > 0) {
      const blanks = Array.from({ length: 1001 }, () => [false]);
      crmCompTab.setRangeValues(6, checkboxCol, blanks, { recordRemote: false });
    }
    return result;
  }

  const appRange = sourceSheetName === "Pipeline" ? "A72:B79" : "D72:E79";
  const appSettings = getDiscrepancySettings_(alertTab, appRange);
  const normalizeHdr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  const sourceTab = sourceSheetName === "Confirmed" ? confirmedTab : sourceSheetName === "Pipeline" ? pipelineTab : null;
  if (!sourceTab) {
    result.logs.push(`Error: CRM Workflow - Sheet '${sourceSheetName}' not found in Client Spreadsheet.`);
    result.hasError = true;
    result.error = `Sheet '${sourceSheetName}' not found in Client Spreadsheet.`;
    return result;
  }

  const discrepancyData = crmCompTab.getValues(6, 1, 1001, crmCompTab.getLastColumn());
  const crmColPresence =
    sourceSheetName === "Pipeline"
      ? getCrmSourceColumnPresence_(discrepancyData, columnHeaders)
      : { hasAnyRevenue: false, hasAnyLikelihood: false };

  let copiedStatusColDest = -1;
  const sourceHeaders = sourceTab.getValues(1, 1, 1, sourceTab.getLastColumn())[0] || [];
  const isJobCosting = isJobCostingSheet_(sourceHeaders, keyInfoTab);
  const settingsToHeadersMap = getSettingsToHeadersMap_(isJobCosting);

  const excludedDataHeaders = [];
  const itemsToStrip = [...(appSettings.exclude || []), ...(appSettings.ignore || [])];
  itemsToStrip.forEach((setting) => {
    const cleanSetting = String(setting).trim();
    if (settingsToHeadersMap[cleanSetting]) {
      settingsToHeadersMap[cleanSetting].forEach((h) => {
        excludedDataHeaders.push(normalizeHdr(h));
      });
    }
  });
  if (sourceSheetName === "Pipeline") {
    const destIdx = sourceHeaders.findIndex(
      (h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "copiedtoconfirmedtab"
    );
    copiedStatusColDest = destIdx !== -1 ? destIdx + 1 : -1;
  }

  let actualSourceIdCol =
    sourceHeaders.findIndex((h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "projectcode") + 1;
  if (actualSourceIdCol === 0) actualSourceIdCol = 3;

  const sourceIds = sourceTab
    .getValues(2, actualSourceIdCol, Math.max(1, sourceTab.getMaxRows() - 1), 1)
    .flat()
    .map((id) => String(id || "").trim().toUpperCase());

  let trueLastRow = 0;
  const isConfSource = sourceSheetName === "Confirmed";
  const rowsToRead = Math.min(Math.max(1, sourceTab.getLastRow() + 1), sourceTab.getMaxRows());
  const allSourceData = sourceTab.getValues(1, 1, rowsToRead, 96);
  for (let i = allSourceData.length - 1; i >= 0; i--) {
    const row = allSourceData[i] || [];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (isConfSource && isNonZeroRecharged_(row[17]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, isConfSource ? 62 : 60).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = i + 1;
      break;
    }
  }
  // Verbatim divergence: Right uses `trueLastRow + 1` (not Math.max(3, ...)) (`4_CRM_Tasks.gs:1397`)
  let nextAvailableRow = trueLastRow + 1;

  if (sourceSheetName === "Confirmed") {
    let checkedDeleteCount = 0;
    for (let k = 0; k < discrepancyData.length; k++) {
      if (discrepancyData[k][checkboxCol - 1] === true && String(discrepancyData[k][copiedStatusColSrc - 1]) === "DELETE") {
        checkedDeleteCount++;
      }
    }
    const activeSourceCount = sourceIds.filter(Boolean).length;
    if (
      !allowMassDelete &&
      (checkedDeleteCount >= 10 || (checkedDeleteCount >= 5 && checkedDeleteCount / Math.max(1, activeSourceCount) >= 0.5))
    ) {
      return {
        ...result,
        hasError: true,
        massDeleteBlocked: true,
        error: `CRM mass-DELETE circuit breaker tripped: ${checkedDeleteCount} DELETE rows out of ${activeSourceCount} active Confirmed jobs.`,
      };
    }
  }

  for (let i = 0; i < discrepancyData.length; i++) {
    const isChecked = discrepancyData[i][checkboxCol - 1];
    if (isChecked === true) {
      const rawUniqueId = discrepancyData[i][idCol - 1];
      if (!rawUniqueId || String(rawUniqueId).trim() === "") {
        crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
        continue;
      }
      const uniqueIdToFind = String(rawUniqueId).trim().toUpperCase();
      const clientName = dataStartCol > 0 ? discrepancyData[i][dataStartCol - 1] : "Unknown";
      const jobName = jobCol > 0 ? discrepancyData[i][jobCol - 1] : "Unknown";
      const dataToCopy = discrepancyData[i].slice(dataStartCol - 1, dataStartCol - 1 + discrepancyDataNumCols);
      const sourceValue = String(discrepancyData[i][copiedStatusColSrc - 1]);
      let isDeletion = false;
      let wasUpdated = false;
      let targetRowIndex = -1;

      if (sourceSheetName === "Confirmed" && sourceValue === "DELETE") {
        targetRowIndex = sourceIds.indexOf(uniqueIdToFind);
        if (targetRowIndex !== -1) {
          const targetRow = targetRowIndex + 2;
          clearJobRowPreservingFormulas_(sourceTab, targetRow, true, sourceHeaders, keyInfoTab);
          result.deletedJobs.push(uniqueIdToFind);
          result.logs.push(`[${sourceSheetName}] Deleted Job: Row ${targetRow}, ${clientName} | ${jobName} (ID: ${uniqueIdToFind})`);
          isDeletion = true;
          wasUpdated = true;
        }
      }

      if (!isDeletion) {
        targetRowIndex = sourceIds.indexOf(uniqueIdToFind);
        if (targetRowIndex !== -1) {
          const targetRow = targetRowIndex + 2;
          const existingValues = sourceTab.getValues(targetRow, sourceDataStartCol, 1, discrepancyDataNumCols)[0] || [];
          const rowChanges = [];

          const jobIndexOffset = jobCol > 0 ? jobCol - dataStartCol : -1;
          const revIndexOffset = revenueCol > 0 ? revenueCol - dataStartCol : -1;
          const startIndexOffset = startDateCol > 0 ? startDateCol - dataStartCol : -1;

          const oldClient = String(existingValues[0] || "").trim().toLowerCase();
          const oldJob = jobIndexOffset >= 0 ? String(existingValues[jobIndexOffset] || "").trim().toLowerCase() : "";
          const newClient = String(dataToCopy[0] || "").trim();
          const newJob = jobIndexOffset >= 0 ? String(dataToCopy[jobIndexOffset] || "").trim() : "";

          const clientChanged =
            valuesAreDifferent_(existingValues[0], dataToCopy[0]) &&
            newClient.toUpperCase() !== "IGNORE" &&
            newClient.toUpperCase() !== "<IGNORE>";
          const jobChanged =
            jobIndexOffset >= 0 &&
            valuesAreDifferent_(existingValues[jobIndexOffset], dataToCopy[jobIndexOffset]) &&
            newJob.toUpperCase() !== "IGNORE" &&
            newJob.toUpperCase() !== "<IGNORE>";
          const protectConfirmedClient =
            sourceSheetName === "Confirmed" && clientChanged
              ? hasRealLinkedInvoiceOnConfirmedBlock_(sourceTab, targetRow, oldClient, oldJob)
              : false;
          const effectiveClientChanged = clientChanged && !protectConfirmedClient;

          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeader = normalizeHdr(columnHeaders[headerIndex]);
            const destHeader = normalizeHdr(sourceHeaders[j]);
            if (excludedDataHeaders.includes(crmHeader) || excludedDataHeaders.includes(destHeader)) continue;
            if (protectConfirmedClient && (destHeader === "client" || j === 0)) continue;

            const cNameStr = String(dataToCopy[0] === null || dataToCopy[0] === undefined ? "" : dataToCopy[0]).trim();
            const jNameStr =
              jobIndexOffset >= 0 && dataToCopy[jobIndexOffset] !== null && dataToCopy[jobIndexOffset] !== undefined
                ? String(dataToCopy[jobIndexOffset]).trim()
                : "";
            const hasMatchedCrmIdentity = Boolean(
              uniqueIdToFind &&
              ((cNameStr && cNameStr.toUpperCase() !== "IGNORE" && cNameStr.toUpperCase() !== "<IGNORE>") ||
                (jNameStr && jNameStr.toUpperCase() !== "IGNORE" && jNameStr.toUpperCase() !== "<IGNORE>"))
            );
            const blankZeroRes = resolvePipelineBlankZeroCell_({
              sourceSheetName,
              rawIncoming: dataToCopy[j],
              crmHeader,
              destHeader,
              isJobCosting,
              hasMatchedCrmIdentity,
              crmColPresence,
              existingVal: existingValues[j],
              uniqueIdToFind,
            });
            const effectiveVal = blankZeroRes.effectiveVal;
            const effectiveIncomingStr = blankZeroRes.effectiveIncomingStr;

            if (
              valuesAreDifferent_(existingValues[j], effectiveVal) &&
              effectiveIncomingStr !== "IGNORE" &&
              effectiveIncomingStr !== "<IGNORE>" &&
              effectiveIncomingStr !== ""
            ) {
              const colToUpdate = sourceDataStartCol + j;
              if (isJobCosting && [11, 13, 14, 15, 21, 33, 34, 38, 39, 41].includes(colToUpdate)) continue;
              const isCrmTextCol = [1, 2, 3, 5, 37].includes(colToUpdate) || colToUpdate === actualSourceIdCol;
              const valToWrite = isCrmTextCol && typeof effectiveVal === "number" ? String(effectiveVal) : effectiveVal;
              sourceTab.setCell(targetRow, colToUpdate, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
              if (CRM_INVOICE_GAP_IMPACT_COLS_1BASED_.has(colToUpdate)) {
                result.needsInvoiceGapAudit = true;
              }
              if (isJobCosting) {
                restoreJobCostingDerivedFormulasForEditedCol_(
                  sourceTab,
                  targetRow,
                  colToUpdate,
                  sourceSheetName === "Confirmed"
                );
              }
              wasUpdated = true;

              const oldVal =
                existingValues[j] instanceof Date
                  ? formatGasDate(existingValues[j], DEFAULT_TZ, "dd/MM/yy")
                  : existingValues[j];
              const newVal = formatDateDdMmYyOrPass_(effectiveVal, existingValues[j], DEFAULT_TZ);

              const headerName = destHeader;
              let logString = blankZeroRes.canCoerceBlankToZero
                ? `${headerName}: '${oldVal}' -> '0' (CRM blank)`
                : `${headerName}: '${oldVal}' -> '${newVal}'`;
              if (!blankZeroRes.canCoerceBlankToZero && String(oldVal).trim() !== "" && String(newVal).trim() === "") {
                logString = `⚠️ WARNING: CRM wiped data blank! ${logString}`;
              }
              rowChanges.push(logString);
            }
          }

          if (effectiveClientChanged || jobChanged) {
            let cascadeCount = 0;
            let r = targetRow + 1;
            const lastRow = sourceTab.getLastRow();
            while (r <= lastRow) {
              const childVals = sourceTab.getValues(r, sourceDataStartCol, 1, discrepancyDataNumCols)[0] || [];
              const childClient = String(childVals[0] || "").trim().toLowerCase();
              const childJob = jobIndexOffset >= 0 ? String(childVals[jobIndexOffset] || "").trim().toLowerCase() : "";
              if (childClient !== oldClient || childJob !== oldJob) break;

              const childRevRaw = revIndexOffset >= 0 ? childVals[revIndexOffset] : "";
              const childRev = parseFloat(String(childRevRaw).replace(/[^0-9.-]/g, "")) || 0;
              const childStart = startIndexOffset >= 0 ? childVals[startIndexOffset] : "";
              if (childRev > 0 || (childStart && String(childStart).trim() !== "")) break;

              if (effectiveClientChanged) sourceTab.setCell(r, sourceDataStartCol, sanitizeSheetCell_(newClient), { isRef: true });
              if (jobChanged && jobIndexOffset >= 0) {
                sourceTab.setCell(r, sourceDataStartCol + jobIndexOffset, sanitizeSheetCell_(newJob), { isRef: true });
              }
              cascadeCount++;
              r++;
            }
            if (cascadeCount > 0) rowChanges.push(`Cascaded name updates to ${cascadeCount} child row(s)`);
          }

          if (sourceSheetName === "Pipeline" && copiedStatusColDest > 0 && copiedStatusColSrc > 0) {
            const destValue = String(sourceTab.getValue(targetRow, copiedStatusColDest));
            if (valuesAreDifferent_(sourceValue, destValue)) {
              if (destValue === "Yes" && sourceValue === "No" && isJobInConfirmed_(confirmedTab, uniqueIdToFind)) {
                // Keep 'Yes' in Pipeline when job is active on Confirmed tab
              } else {
                sourceTab.setCell(targetRow, copiedStatusColDest, sourceValue);
                wasUpdated = true;
                const changeReason = destValue === "Yes" && sourceValue === "No" ? " (Reverted by Source)" : "";
                rowChanges.push(`Copied Status: '${destValue}' -> '${sourceValue}'${changeReason}`);
                if (sourceValue === "Yes") result.jobsToCheck.push(uniqueIdToFind);
                if (destValue === "Yes" && sourceValue === "No") result.revertedJobs.push(uniqueIdToFind);
              }
            }
          }

          if (wasUpdated) {
            result.logs.push(
              `[${sourceSheetName}] Updated: Row ${targetRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)} - ${rowChanges.join(", ")}`
            );
          }
        } else {
          if (
            sourceSheetName === "Confirmed" &&
            pausedConfirmedCodes instanceof Set &&
            pausedConfirmedCodes.has(uniqueIdToFind)
          ) {
            result.logs.push(
              `[CRM Closed-Month Guard] Paused creating Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
            );
            crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
            continue;
          }
          if (nextAvailableRow > sourceTab.getMaxRows()) sourceTab.insertRowsAfter(sourceTab.getMaxRows(), 5);
          ensureJobCostingRowFormulas_(sourceTab, nextAvailableRow, sourceSheetName === "Confirmed", sourceHeaders, keyInfoTab, false);

          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            const destColAbs = sourceDataStartCol + j;
            if (str !== "IGNORE" && str !== "<IGNORE>" && str !== "") {
              const isCrmTextCol = [1, 2, 3, 5, 37].includes(destColAbs) || destColAbs === actualSourceIdCol;
              const valToWrite = isCrmTextCol && typeof val === "number" ? String(val) : val;
              sourceTab.setCell(nextAvailableRow, destColAbs, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
            }
          }

          wasUpdated = true;
          result.needsInvoiceGapAudit = true;
          try {
            sourceTab.unhideRow(nextAvailableRow, 1);
          } catch { }

          if (sourceSheetName === "Confirmed") {
            const destDateConfCol = sourceHeaders.findIndex((h) => String(h || "").trim().toLowerCase() === "date conf");
            if (destDateConfCol !== -1) {
              sourceTab.setCell(nextAvailableRow, destDateConfCol + 1, new Date(nowDate));
            }
          }

          result.logs.push(
            `[${sourceSheetName}] Created New Job: Row ${nextAvailableRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)}`
          );
          sourceIds.push(uniqueIdToFind);
          nextAvailableRow++;
        }

        // Copy to Confirmed logic
        const isPipeline = sourceSheetName === "Pipeline";
        const modeClean = String(pipelineMode).trim().toLowerCase();
        const isPipelineMode = modeClean === "pipeline" || modeClean === "pipeandconf";
        const isCopyEnabled = String(copyToConfFlag).trim().toLowerCase() === "yes";
        const isReadyToCopy = String(sourceValue).trim().toLowerCase() === "yes";
        let alreadyMarkedCopiedAndInConfirmed = false;
        if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && targetRowIndex !== -1 && copiedStatusColDest > 0) {
          const existingCopiedVal = String(
            sourceTab.getValues(targetRowIndex + 2, copiedStatusColDest, 1, 1)?.[0]?.[0] || ""
          ).trim().toLowerCase();
          if (existingCopiedVal === "yes" && confirmedTab && isJobInConfirmed_(confirmedTab, uniqueIdToFind)) {
            alreadyMarkedCopiedAndInConfirmed = true;
          }
        }
        if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && !alreadyMarkedCopiedAndInConfirmed) {
          if (pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(uniqueIdToFind)) {
            result.logs.push(
              `[CRM Closed-Month Guard] Paused copying Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
            );
          } else {
          const dynamicData = {};
          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeaderRaw = String(columnHeaders[headerIndex] || "").trim();
            if (!crmHeaderRaw) continue;
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            if (str !== "IGNORE" && str !== "<IGNORE>") {
              dynamicData[crmHeaderRaw] = val;
            }
          }

          const sanitizeIgnore = (val) => {
            const str = String(val).trim().toUpperCase();
            return str === "IGNORE" || str === "<IGNORE>" ? "_SKIP_THIS_CELL_" : val;
          };

          const jobDetails = {
            client: sanitizeIgnore(clientName),
            jobName: sanitizeIgnore(jobName),
            projCode: uniqueIdToFind,
            revenue: revenueCol > 0 ? sanitizeIgnore(discrepancyData[i][revenueCol - 1]) : "",
            startDate: startDateCol > 0 ? sanitizeIgnore(discrepancyData[i][startDateCol - 1]) : "",
            endDate: endDateCol > 0 ? sanitizeIgnore(discrepancyData[i][endDateCol - 1]) : "",
            jobType: jobTypeCol > 0 ? sanitizeIgnore(String(discrepancyData[i][jobTypeCol - 1])) : "Project",
            dateConf: new Date(nowDate),
            dynamicPayload: dynamicData,
          };
          let pipelineInvoiceData = null;
          let pipelineExpenseData = null;

          if (targetRowIndex !== -1) {
            const pipeRow = targetRowIndex + 2;
            const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            const map = Object.create(null);
            sourceHeaders.forEach((h, idx) => {
              map[normalize(h)] = idx;
            });
            const rowValues = sourceTab.getValues(pipeRow, 1, 1, sourceTab.getLastColumn())[0] || [];
            const getVal = (key) => (map[key] !== undefined ? rowValues[map[key]] : "");

            jobDetails.revUnevenSplit = getVal("revunevensplit");
            pipelineInvoiceData = {
              inv1: { amt: getVal("projectinvoice1monthlyretainerexclvat"), date: getVal("inv1senddate"), status: getVal("inv1status"), ref: getVal("inv1ref"), days: getVal("inv1daystopay") },
              inv2: { amt: getVal("projectinvoice2exclvat"), date: getVal("inv2senddate"), status: getVal("inv2status"), ref: getVal("inv2ref"), days: getVal("inv2daystopay") },
              inv3: { amt: getVal("projectinvoice3exclvat"), date: getVal("inv3senddate"), status: getVal("inv3status"), ref: getVal("inv3ref"), days: getVal("inv3daystopay") },
            };
            pipelineExpenseData = {
              exp1: { amt: getVal("directinv1amt"), date: getVal("directinv1recdate"), desc: getVal("directinv1descr"), id: getVal("dirinv1appid") || getVal("directinv1appid"), status: getVal("dirinv1status"), days: getVal("dirinv1daystopay"), vat: getVal("dirinv1vat") },
              exp2: { amt: getVal("directinv2amt"), date: getVal("directinv2recdate"), desc: getVal("directinv2descr"), id: getVal("dirinv2appid") || getVal("directinv2appid"), status: getVal("dirinv2status"), days: getVal("dirinv2daystopay"), vat: getVal("dirinv2vat") },
              exp3: { amt: getVal("directinv3amt"), date: getVal("directinv3recdate"), desc: getVal("directinv3descr"), id: getVal("dirinv3appid") || getVal("directinv3appid"), status: getVal("dirinv3status"), days: getVal("dirinv3daystopay"), vat: getVal("dirinv3vat") },
            };
          }

          let pipelineChildRows = null;
          if (targetRowIndex !== -1) {
            pipelineChildRows = getProjectChildRows_(sourceTab, sourceHeaders, targetRowIndex + 2, clientName, jobName);
          }
          const copyLog = copyPipelineJobToConfirmed_({
            confirmedTab,
            keyInfoTab,
            details: jobDetails,
            pipelineInvoices: pipelineInvoiceData,
            pipelineExpenses: pipelineExpenseData,
            genMode: invoiceGenMode,
            retainerDay,
            defaultDays,
            pipelineChildRows,
            nowDate,
          });

          if (!copyLog.includes("Error") && !copyLog.includes("Skipped")) {
            if (!pipelineInvoiceData) {
              result.needsGapAudit = true;
            }
            if (copiedStatusColDest > 0) {
              const freshIdsRows = Math.min(sourceTab.getLastRow(), sourceTab.getMaxRows() - 1);
              const freshIds =
                freshIdsRows > 0
                  ? sourceTab
                    .getValues(2, sourceIdCol, freshIdsRows, 1)
                    .flat()
                    .map((id) => String(id || "").trim().toUpperCase())
                  : [];
              const actualRowIndex = freshIds.indexOf(String(uniqueIdToFind).trim().toUpperCase());
              if (actualRowIndex !== -1) {
                sourceTab.setCell(actualRowIndex + 2, copiedStatusColDest, "Yes");
                result.jobsToCheck.push(uniqueIdToFind);
              }
            }
            wasUpdated = true;
          }
          result.logs.push(copyLog);
          }
        }
      }

      if (wasUpdated) result.count++;
      crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
    }
  }

  return result;
}

// ============================================================================
// 5. INSTANT CONFIRMED JOBS (`4_CRM_Tasks.gs:2380-2780`)
// ============================================================================

export function evaluateProcessInstantConfirmedJobs_({
  crmCompTab,
  crmListTab,
  keyInfoTab,
  alertTab,
  pipelineTab,
  confirmedTab,
  nowDate = new Date(),
  pausedConfirmedCodes = null,
} = {}) {
  const instantLogs = [];
  const monthsBack = alertTab ? parseInt(getTabCellValue_(alertTab, "B55"), 10) || 0 : 0;
  const retainerDay = alertTab ? parseInt(getTabCellValue_(alertTab, "B51"), 10) || 0 : 0;
  const defaultDays = alertTab ? parseInt(getTabCellValue_(alertTab, "B52"), 10) || 30 : 30;
  let cutoffDate = null;
  if (monthsBack > 0) {
    cutoffDate = new Date(nowDate);
    cutoffDate.setMonth(cutoffDate.getMonth() - monthsBack);
    cutoffDate.setHours(0, 0, 0, 0);
  }

  const clientSheetId = keyInfoTab ? getTabCellValue_(keyInfoTab, "X28") : "";
  if (!clientSheetId || !crmCompTab || !pipelineTab || !confirmedTab || !crmListTab) {
    return { needsGapAudit: false, logs: instantLogs };
  }

  const rawLike = String(getTabCellValue_(crmListTab, "DD2")).trim();
  const rawIncl = String(getTabCellValue_(crmListTab, "DF2")).trim();
  const logicType = String(getTabCellValue_(crmListTab, "DH2")).trim().toLowerCase();

  let op = "=";
  const opMatch = rawLike.match(/^[<>=]+/);
  if (opMatch) op = opMatch[0];

  let val = 0;
  const valMatch = rawLike.match(/[\d.]+/);
  if (valMatch) {
    val = parseFloat(valMatch[0]);
    if (rawLike.includes("%")) val = val / 100;
  }

  const inclStatuses = rawIncl ? rawIncl.toLowerCase().split(",").map((s) => s.trim()).filter(String) : [];
  const hasStatusRule = rawIncl !== "";

  const lastRow = crmCompTab.getLastRow();
  if (lastRow < 2) return { needsGapAudit: false, logs: instantLogs };

  const rawData = crmCompTab.getValues(2, 1, lastRow - 1, 13);

  const getCodes = (tab) => {
    const lr = tab.getLastRow();
    const lc = tab.getLastColumn();
    if (lr < 2 || lc < 1) return [];
    const data = tab.getValues(1, 1, lr, lc);
    const headers = data[0].map((h) => String(h).trim().toLowerCase());
    let codeColIdx = headers.findIndex((h) => h === "project code");
    if (codeColIdx === -1) codeColIdx = headers.findIndex((h) => h.includes("code") || h.includes("id"));
    if (codeColIdx === -1) return [];
    return data.map((r, i) => (i === 0 ? null : String(r[codeColIdx]).trim())).filter(String);
  };

  const pipeCodes = getCodes(pipelineTab);
  const confCodes = getCodes(confirmedTab);

  const pipeHeadersRow = pipelineTab.getValues(1, 1, 1, pipelineTab.getLastColumn())[0] || [];
  const normalizeHdr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const pipeHeadersNorm = pipeHeadersRow.map(normalizeHdr);

  let trueLastRow = 0;
  const rowsToRead = Math.min(Math.max(1, pipelineTab.getLastRow() + 1), pipelineTab.getMaxRows());
  const allPipeData = pipelineTab.getValues(1, 1, rowsToRead, 96);
  for (let i = allPipeData.length - 1; i >= 0; i--) {
    const row = allPipeData[i] || [];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null);
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, 60).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = i + 1;
      break;
    }
  }
  let nextAvailableRow = Math.max(3, trueLastRow + 1);

  let createdJobsCount = 0;
  const instantCodeColIdx =
    pipeHeadersNorm.indexOf("projectcode") !== -1
      ? pipeHeadersNorm.indexOf("projectcode")
      : pipeHeadersNorm.findIndex((h) => h.includes("code") || h.includes("id"));
  const instantBlankCodeCandidates = buildBlankCodePipelineCandidates_(
    pipeHeadersRow,
    allPipeData,
    instantCodeColIdx >= 0 ? instantCodeColIdx + 1 : 3
  );

  rawData.forEach((row) => {
    const [client, job, projCode, revenue, directCosts, startDate, endDate, likelihood, status, jobType, leadSrc, dateAdded, prodLine] = row;
    const codeStr = String(projCode).trim();
    if (!codeStr) return;

    if (cutoffDate && startDate) {
      const parseDateSafe = (d) => {
        if (d instanceof Date) return d;
        if (typeof d === "number" && d > 20000 && d < 70000) {
          return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
        }
        const parsed = new Date(d);
        return Number.isNaN(parsed.getTime()) ? null : parsed;
      };
      const startObj = parseDateSafe(startDate);
      if (startObj && startObj < cutoffDate) return;
    }

    const hasLikeRule = Boolean(rawLike && valMatch);
    let fb = parseFloat(likelihood) || 0;
    if (String(likelihood).includes("%")) fb = fb / 100;

    let likeCond = false;
    if (hasLikeRule) {
      if (op === "<") likeCond = fb < val;
      else if (op === "<=") likeCond = fb <= val;
      else if (op === ">") likeCond = fb > val;
      else if (op === ">=") likeCond = fb >= val;
      else likeCond = fb === val;
    } else if (logicType === "and" && hasStatusRule) {
      likeCond = true;
    }

    const statStr = String(status).trim().toLowerCase();
    let statCond = logicType === "and" && hasLikeRule;
    if (hasStatusRule) {
      statCond = inclStatuses.some((s) => statStr.includes(s));
    }

    const isConfirmed =
      hasLikeRule || hasStatusRule ? (logicType === "or" ? likeCond || statCond : likeCond && statCond) : false;

    if (isConfirmed) {
      let inPipe = pipeCodes.includes(codeStr);
      const inConf = confCodes.includes(codeStr);
      if (!inPipe && !inConf && instantCodeColIdx !== -1 && instantBlankCodeCandidates.length > 0) {
        const matchedPipeCand = findClearBlankCodePipelineMatch_(
          instantBlankCodeCandidates,
          { code: codeStr, client, job, revenue, startDate, endDate, likelihood },
          null
        );
        if (matchedPipeCand) {
          matchedPipeCand.claimed = true;
          const safeInstantCode = sanitizeSheetCell_(codeStr);
          pipelineTab.textCols.add(instantCodeColIdx);
          pipelineTab.setCell(matchedPipeCand.rowNum, instantCodeColIdx + 1, safeInstantCode, { isRef: true });
          pipeCodes.push(codeStr);
          inPipe = true;
          instantLogs.push(`[CRM Pipeline] Auto-linked existing Row ${matchedPipeCand.rowNum} (${client} | ${job}) -> ${codeStr}`);
        }
      }

      if (!inPipe && !inConf) {
        const newRowArr = new Array(pipeHeadersRow.length).fill("");
        const setPipeVal = (possibleHeaders, insertVal) => {
          for (const ph of possibleHeaders) {
            const colIdx = pipeHeadersNorm.indexOf(normalizeHdr(ph));
            if (colIdx !== -1) {
              newRowArr[colIdx] = insertVal;
              break;
            }
          }
        };

        const cleanRevenue = parseFloat(String(revenue).replace(/[^0-9.-]/g, "")) || 0;
        const vatStatus = cleanRevenue > 0 ? "Yes" : "No";

        const isPipeJobCosting = isJobCostingSheet_(pipeHeadersRow, keyInfoTab);
        setPipeVal(["Client"], client);
        setPipeVal(["Job name", "Job"], job);
        setPipeVal(["Project code", "Code", "Job ID"], projCode);
        if (isPipeJobCosting) {
          setPipeVal(["Job revenue"], revenue);
          setPipeVal(["Date job will start"], startDate);
          setPipeVal(["Date job will end"], endDate);
        } else {
          setPipeVal(["Revenue", "Revenue (Proj total / Ongoing pm) - excl VAT"], revenue);
          setPipeVal(["Direct costs", "Direct costs (proj total / ongoing pm) - excl vat"], directCosts);
          setPipeVal(["Start date"], startDate);
          setPipeVal(["End date"], endDate);
        }
        setPipeVal(["% likel.", "Likelihood", "Probability"], 1);
        setPipeVal(["Status"], status);
        setPipeVal(["Project / retainer", "Job Type", "Type"], jobType);
        setPipeVal(["Lead src", "Lead source"], leadSrc);
        setPipeVal(["Date added", "Date added to pipeline", "Date originally added to pipeline"], dateAdded);
        setPipeVal(["Prod. line", "Product line"], prodLine);
        setPipeVal(["VAT", "VAT?"], vatStatus);

        if (nextAvailableRow > pipelineTab.getMaxRows()) {
          pipelineTab.insertRowsAfter(pipelineTab.getMaxRows(), 5);
        }
        if (isPipeJobCosting) {
          ensureJobCostingRowFormulas_(pipelineTab, nextAvailableRow, false, pipeHeadersRow, keyInfoTab, false);
        }

        newRowArr.forEach((v, colIndex) => {
          const str = String(v).trim().toUpperCase();
          if (v !== "" && str !== "IGNORE" && str !== "<IGNORE>") {
            const col1 = colIndex + 1;
            const isCrmTextCol = [1, 2, 3, 5, 37].includes(col1);
            const valToWrite = isCrmTextCol && typeof v === "number" ? String(v) : v;
            pipelineTab.setCell(nextAvailableRow, col1, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
          }
        });
        try {
          pipelineTab.unhideRow(nextAvailableRow, 1);
        } catch { }

        const insertedPipelineRow = nextAvailableRow;
        const dynamicPayload = {};
        pipeHeadersRow.forEach((h, i) => {
          if (h && newRowArr[i] !== "") dynamicPayload[h] = newRowArr[i];
        });

        const jobDetails = {
          client,
          jobName: job,
          projCode: codeStr,
          revenue,
          startDate,
          endDate,
          jobType: jobType || "Project",
          dateConf: new Date(nowDate),
          dynamicPayload,
        };

        const isPausedConfirmed =
          pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(codeStr.toUpperCase());
        let copyLog = "";
        let copySuccess = false;
        if (isPausedConfirmed) {
          instantLogs.push(
            `[CRM Closed-Month Guard] Added Pipeline Job ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr}) but paused copying to Confirmed because dates fall in an already-closed month.`
          );
        } else {
          try {
            copyLog = copyPipelineJobToConfirmed_({
              confirmedTab,
              keyInfoTab,
              details: jobDetails,
              pipelineInvoices: null,
              pipelineExpenses: null,
              genMode: null,
              retainerDay,
              defaultDays,
              pipelineChildRows: null,
              nowDate,
            });
            if (copyLog && !copyLog.toLowerCase().includes("error")) {
              copySuccess = true;
            }
          } catch (copyErr) {
            copyLog = `Error copying to Confirmed: ${copyErr.message}`;
          }

          if (copySuccess) {
            let copiedCol = pipeHeadersNorm.findIndex((h) => h.includes("copiedtoconf"));
            if (copiedCol === -1) copiedCol = 15;
            pipelineTab.setCell(insertedPipelineRow, copiedCol + 1, "Yes");
            instantLogs.push(`[CRM Pipeline -> Confirmed] Auto-copied 100% Won Job: ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr})`);
            confCodes.push(codeStr);
            createdJobsCount++;
          } else {
            instantLogs.push(`[CRM Error] Added Pipeline Job ${codeStr} but failed to copy to Confirmed: ${copyLog}`);
          }
        }

        pipeCodes.push(codeStr);
        nextAvailableRow++;
      } else if (inPipe && !inConf) {
        if (pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(codeStr.toUpperCase())) {
          instantLogs.push(
            `[CRM Closed-Month Guard] Paused copying 100% Won Job ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr}) to Confirmed because dates fall in an already-closed month.`
          );
          return;
        }
        let codeColIdx = pipeHeadersNorm.findIndex((h) => h === "projectcode");
        if (codeColIdx === -1) codeColIdx = pipeHeadersNorm.findIndex((h) => h.includes("code") || h.includes("id"));
        if (codeColIdx !== -1) {
          const pipeRowsCount = Math.min(pipelineTab.getLastRow(), pipelineTab.getMaxRows());
          const existingPipeCodes = pipelineTab.getValues(1, codeColIdx + 1, pipeRowsCount, 1).flat();
          const targetPipeRow = existingPipeCodes.findIndex((c) => String(c || "").trim().toUpperCase() === codeStr) + 1;
          if (targetPipeRow > 1) {
            const pipeRowVals = pipelineTab.getValues(targetPipeRow, 1, 1, pipelineTab.getLastColumn())[0] || [];
            const copiedColIdx = pipeHeadersNorm.findIndex((h) => h.includes("copiedtoconf"));
            const currentCopiedVal = copiedColIdx !== -1 ? String(pipeRowVals[copiedColIdx] || "").trim().toLowerCase() : "";
            if (currentCopiedVal === "yes") return;

            const dynamicPayload = {};
            pipeHeadersRow.forEach((h, i) => {
              if (h && pipeRowVals[i] !== "") dynamicPayload[h] = pipeRowVals[i];
            });

            const getPipeVal = (possibleHeaders) => {
              for (const ph of possibleHeaders) {
                const idx = pipeHeadersNorm.indexOf(normalizeHdr(ph));
                if (idx !== -1 && pipeRowVals[idx] !== "") return pipeRowVals[idx];
              }
              return "";
            };

            const jobDetails = {
              client: getPipeVal(["Client"]) || client,
              jobName: getPipeVal(["Job name", "Job"]) || job,
              projCode: codeStr,
              revenue: getPipeVal(["Job revenue", "Revenue", "Revenue (Proj total / Ongoing pm) - excl VAT"]) || revenue,
              startDate: getPipeVal(["Date job will start", "Start date"]) || startDate,
              endDate: getPipeVal(["Date job will end", "End date"]) || endDate,
              jobType: getPipeVal(["Project / retainer", "Job Type", "Type"]) || jobType || "Project",
              dateConf: new Date(nowDate),
              dynamicPayload,
            };

            let copyLog = "";
            let copySuccess = false;
            try {
              copyLog = copyPipelineJobToConfirmed_({
                confirmedTab,
                keyInfoTab,
                details: jobDetails,
                pipelineInvoices: null,
                pipelineExpenses: null,
                genMode: null,
                retainerDay,
                defaultDays,
                pipelineChildRows: null,
                nowDate,
              });
              if (copyLog && !copyLog.toLowerCase().includes("error")) {
                copySuccess = true;
              }
            } catch (copyErr) {
              copyLog = `Error copying to Confirmed: ${copyErr.message}`;
            }

            if (copySuccess) {
              let copiedCol = pipeHeadersNorm.findIndex((h) => h.includes("copiedtoconf"));
              if (copiedCol === -1) copiedCol = 15;
              pipelineTab.setCell(targetPipeRow, copiedCol + 1, "Yes");
              confCodes.push(codeStr);
              createdJobsCount++;
              instantLogs.push(
                `[CRM Pipeline -> Confirmed] Auto-copied missing 100% Won Job: ${formatLogField_(jobDetails.client)} | ${formatLogField_(jobDetails.jobName)} (${codeStr})`
              );
            } else {
              instantLogs.push(`[CRM Error] Recovery copy to Confirmed failed for ${codeStr}: ${copyLog}`);
            }
          }
        }
      }
    }
  });

  return { needsGapAudit: createdJobsCount > 0, logs: instantLogs };
}


// --- EXPENSE 2D EVALUATORS ---

export function getCellCurrentSum_(note) {
  if (!note || !note.includes("{Amt:")) return 0;
  let sumRealApps = 0;
  const amtRegex = /\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}.*?\{Amt:\s*(.*?)\}/g;
  let match;
  while ((match = amtRegex.exec(note)) !== null) {
    const val = parseFloat(match[1]);
    if (!Number.isNaN(val)) sumRealApps += val;
  }
  return sumRealApps;
}


function findOutgoingsMatch_(data, headers, notes, appData, tolerance, searchStart, searchEnd, mode) {
  const appAmt = Math.round(appData.amt * 100);
  const appDate = new Date(appData.date);
  const modeStr = String(mode || "").toLowerCase();

  const startRowIndex = searchStart > 0 ? searchStart - 1 : 2;
  const endRowIndex = searchEnd > 0 && searchEnd <= data.length ? searchEnd - 1 : data.length - 1;

  for (let r = startRowIndex; r <= endRowIndex; r++) {
    const rowDesc = String(data[r][0]).trim().toLowerCase();
    if (
      !rowDesc ||
      r + 1 === 225 ||
      r + 1 === 226 ||
      rowDesc === "recharged expenses (forecast)" ||
      rowDesc === "recharged expenses recovery"
    ) {
      continue;
    }

    if (isFuzzyMatch_(appData.desc, rowDesc)) {
      const recTiming = String(data[r][2] || "curr").toLowerCase();
      const targetMonthOffset = recTiming.includes("next") ? -1 : 0;
      let pDate = new Date(appDate.getFullYear(), appDate.getMonth() + targetMonthOffset, 1);

      let exactMatchSlot = null;
      let primaryTargetSlot = null;

      let earliestMonthDate = null;
      for (let c = 0; c < headers.length; c++) {
        const hDate = parseHeaderDate_(headers[c]);
        if (hDate) {
          earliestMonthDate = hDate;
          break;
        }
      }

      if (earliestMonthDate && pDate.getTime() < earliestMonthDate.getTime()) {
        pDate = earliestMonthDate;
      }

      for (let c = 0; c < headers.length; c++) {
        const hDate = parseHeaderDate_(headers[c]);
        if (!hDate) continue;

        const isPrimaryTarget = hDate.getFullYear() === pDate.getFullYear() && hDate.getMonth() === pDate.getMonth();
        if (isPrimaryTarget) {
          primaryTargetSlot = { row: r + 1, col: c + 1 };
        }

        if (!checkDateTolerance_(pDate, hDate, tolerance)) continue;

        const monthDiff = Math.abs(
          hDate.getFullYear() * 12 + hDate.getMonth() - (pDate.getFullYear() * 12 + pDate.getMonth())
        );

        const note = (notes[r] && notes[r][c]) || "";
        if (note.includes(`{App ID: ${appData.id}}`)) continue;

        let candidateAmtDiff = null;
        const manualMatches = note.match(
          /\{App ID: (?:PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY|PLACE-GAP|MANUAL-GAP|UNRECON-GAP).*?\}.*?\{Amt:\s*(.*?)\}/gs
        );
        if (manualMatches) {
          for (const block of manualMatches) {
            const m = block.match(/\{Amt:\s*(.*?)\}/);
            if (m && m[1]) {
              const blockAmt = Math.round(parseFloat(m[1]) * 100);
              const diff = Math.abs(blockAmt - appAmt);
              if (diff <= 500 && (candidateAmtDiff === null || diff < candidateAmtDiff)) {
                candidateAmtDiff = diff;
              }
            }
          }
        }

        let sheetAmt = data[r][c];
        if (typeof sheetAmt !== "number") sheetAmt = 0;
        const sheetAmtCent = Math.round(sheetAmt * 100);
        const hasRealApps = note.match(/\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}/);
        const rawDiff = Math.abs(sheetAmtCent - appAmt);
        const isExactRawValue = !hasRealApps && sheetAmtCent !== 0 && rawDiff <= 500;

        if (isExactRawValue && (candidateAmtDiff === null || rawDiff < candidateAmtDiff)) {
          candidateAmtDiff = rawDiff;
        }

        if (candidateAmtDiff !== null) {
          const candidateScore = (isPrimaryTarget ? 0 : 100000) + monthDiff * 1000 + candidateAmtDiff;
          if (!exactMatchSlot || candidateScore < exactMatchSlot.score) {
            exactMatchSlot = { row: r + 1, col: c + 1, score: candidateScore };
          }
        }
      }

      if (exactMatchSlot) return { row: exactMatchSlot.row, col: exactMatchSlot.col };
      if (primaryTargetSlot && modeStr.includes("create")) return primaryTargetSlot;
    }
  }

  return null;
}

function findConfirmedMatch_(data, headers, appData, tolerance, outData, contrStart, contrEnd, confirmedTab = null) {
  const appAmt = Math.round(appData.amt * 100);
  const appDate = new Date(appData.date);
  const appDesc = String(appData.desc || "");
  const appIdStr = String(appData.id || "").trim();
  const EXPENSE_TOLERANCE_PENCE = 500;

  const colClient = headers.indexOf("client");
  const colJobName = headers.indexOf("job name") !== -1 ? headers.indexOf("job name") : headers.indexOf("job");
  const colStartDate = headers.indexOf("start date");
  const colEndDate = headers.indexOf("end date");
  const colRev = headers.indexOf("revenue");
  const colDirCost = headers.indexOf("direct costs");

  const checkJobWindow = (dTarget, jobStartRaw, jobEndRaw, tolMonths) => {
    if (!(dTarget instanceof Date) || Number.isNaN(dTarget.getTime())) return false;
    const sDate = parseDateSafe_(jobStartRaw);
    const eDate = parseDateSafe_(jobEndRaw);
    if (!sDate && !eDate) return false;
    const targetM = dTarget.getFullYear() * 12 + dTarget.getMonth();
    const startM = sDate ? sDate.getFullYear() * 12 + sDate.getMonth() - (tolMonths || 0) : targetM;
    const endM = eDate ? eDate.getFullYear() * 12 + eDate.getMonth() + (tolMonths || 0) : targetM;
    return targetM >= Math.min(startM, endM) && targetM <= Math.max(startM, endM);
  };

  let matchesOutgoingsContractor = false;
  if (Array.isArray(outData) && outData.length > 2) {
    const sIdx = contrStart > 0 ? contrStart - 1 : 2;
    const eIdx = contrEnd > 0 && contrEnd <= outData.length ? contrEnd - 1 : outData.length - 1;
    for (let r = sIdx; r <= eIdx; r++) {
      const cName = String(outData[r]?.[0] || "").trim().toLowerCase();
      if (cName && isFuzzyMatch_(appDesc, cName)) {
        matchesOutgoingsContractor = true;
        break;
      }
    }
  }

  const bracketMatches = appDesc.match(/\(([^)]+)\)/g) || [];
  const bracketHints = bracketMatches.map((b) => b.replace(/[()]/g, "").trim()).filter(Boolean);

  const rowContext = [];
  let currentParent = null;
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const clientVal = colClient !== -1 ? String(row[colClient] || "").trim() : "";
    const jobVal = colJobName !== -1 ? String(row[colJobName] || "").trim() : "";
    const hasRev = colRev !== -1 && row[colRev] !== "" && row[colRev] !== null;
    const hasDir = colDirCost !== -1 && row[colDirCost] !== "" && row[colDirCost] !== null;
    const hasStart = colStartDate !== -1 && row[colStartDate] !== "" && row[colStartDate] !== null;

    if (hasRev || hasDir || hasStart || !currentParent) {
      currentParent = {
        parentRowIdx: i,
        client: clientVal,
        jobName: jobVal,
        startDate: colStartDate !== -1 ? row[colStartDate] : null,
        endDate: colEndDate !== -1 ? row[colEndDate] : null,
      };
    }
    rowContext[i] = {
      groupId: currentParent.parentRowIdx,
      client: clientVal || currentParent.client,
      jobName: jobVal || currentParent.jobName,
      startDate: colStartDate !== -1 && row[colStartDate] ? row[colStartDate] : currentParent.startDate,
      endDate: colEndDate !== -1 && row[colEndDate] ? row[colEndDate] : currentParent.endDate,
    };
  }

  const namedManualMatches = [];
  const bufferOrNamelessMatches = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const ctx = rowContext[i];
    for (let slot = 1; slot <= 3; slot++) {
      const colAmt = headers.indexOf(`direct inv ${slot} amt`);
      const colDesc = headers.indexOf(`direct inv ${slot} descr.`);
      const colDate = headers.indexOf(`direct inv ${slot} rec date`);
      let colId = headers.indexOf(`dir inv ${slot} app id`);
      if (colId === -1) colId = headers.indexOf(`direct inv ${slot} app id`);

      if (colAmt === -1 || colDesc === -1) continue;

      const existingId = colId !== -1 ? String(row[colId] || "").trim() : "";
      if (appIdStr && existingId === appIdStr) {
        return { row: i + 1, slot };
      }

      let rawSheetAmt = row[colAmt];
      if (typeof rawSheetAmt === "string") rawSheetAmt = rawSheetAmt.replace(/[^0-9.-]/g, "");
      const sheetAmt = Math.round(parseFloat(rawSheetAmt) * 100);
      if (Number.isNaN(sheetAmt) || sheetAmt === 0) continue;

      if ((sheetAmt > 0 && appAmt < 0) || (sheetAmt < 0 && appAmt > 0)) continue;
      const amtDiff = Math.abs(sheetAmt - appAmt);
      if (amtDiff > EXPENSE_TOLERANCE_PENCE) continue;

      const isAutoPlaceholder = isPlaceholderExpenseId_(existingId);
      const isManualPlaceholder = existingId === "";
      const isOccupiedByOther = existingId !== "" && !isAutoPlaceholder && existingId !== appIdStr;
      if (isOccupiedByOther) continue;

      const sheetDesc = String(row[colDesc] || "").trim();
      const sheetDate = new Date(row[colDate]);
      const isPlaceholderDesc = !sheetDesc || /^placeholder/i.test(sheetDesc);
      const getRecDateNote = () =>
        confirmedTab && colDate !== -1 ? confirmedTab.getNote(i + 1, colDate + 1) || "" : "";

      if (isManualPlaceholder && !isPlaceholderDesc) {
        if (
          !checkDateTolerance_(appDate, sheetDate, tolerance) &&
          !checkExpenseStaleNoteDateGrace_(appDate, sheetDate, getRecDateNote(), tolerance)
        ) {
          continue;
        }
        if (!isFuzzyMatch_(appDesc, sheetDesc)) continue;

        const hasBracketClientMatch = bracketHints.some(
          (h) => (ctx.client && isFuzzyMatch_(h, ctx.client)) || (ctx.jobName && isFuzzyMatch_(h, ctx.jobName))
        );
        namedManualMatches.push({
          row: i + 1,
          slot,
          groupId: ctx.groupId,
          amtDiff,
          hasBracketClientMatch,
        });
      } else if (isAutoPlaceholder || (isManualPlaceholder && isPlaceholderDesc)) {
        const dateOk =
          checkDateTolerance_(appDate, sheetDate, tolerance) ||
          checkExpenseStaleNoteDateGrace_(appDate, sheetDate, getRecDateNote(), tolerance) ||
          checkJobWindow(appDate, ctx.startDate, ctx.endDate, tolerance);
        if (!dateOk) continue;

        if (matchesOutgoingsContractor) continue;
        const clientMatchesDesc =
          Boolean(ctx.client) &&
          (isFuzzyMatch_(appDesc, ctx.client) || bracketHints.some((h) => isFuzzyMatch_(h, ctx.client)));
        if (!clientMatchesDesc) continue;

        const jobMatchesDesc =
          Boolean(ctx.jobName) &&
          (isFuzzyMatch_(appDesc, ctx.jobName) || bracketHints.some((h) => isFuzzyMatch_(h, ctx.jobName)));
        bufferOrNamelessMatches.push({
          row: i + 1,
          slot,
          groupId: ctx.groupId,
          amtDiff,
          isAutoPlaceholder,
          jobMatchesDesc,
        });
      }
    }
  }

  if (namedManualMatches.length === 1) {
    return { row: namedManualMatches[0].row, slot: namedManualMatches[0].slot };
  }
  if (namedManualMatches.length > 1) {
    const bracketFiltered = namedManualMatches.filter((m) => m.hasBracketClientMatch);
    if (bracketFiltered.length === 1) {
      return { row: bracketFiltered[0].row, slot: bracketFiltered[0].slot };
    }
    const uniqueGroups = [...new Set(namedManualMatches.map((m) => m.groupId))];
    if (uniqueGroups.length === 1) {
      namedManualMatches.sort((a, b) => a.amtDiff - b.amtDiff || a.row - b.row || a.slot - b.slot);
      return { row: namedManualMatches[0].row, slot: namedManualMatches[0].slot };
    }
    return null;
  }

  if (bufferOrNamelessMatches.length > 0) {
    const uniqueGroups = [...new Set(bufferOrNamelessMatches.map((m) => m.groupId))];
    let candidatePool = bufferOrNamelessMatches;
    if (uniqueGroups.length > 1) {
      const jobFiltered = bufferOrNamelessMatches.filter((m) => m.jobMatchesDesc);
      const jobFilteredGroups = [...new Set(jobFiltered.map((m) => m.groupId))];
      if (jobFilteredGroups.length === 1) {
        candidatePool = jobFiltered;
      } else {
        return null;
      }
    }
    candidatePool.sort((a, b) => {
      if (a.isAutoPlaceholder !== b.isAutoPlaceholder) return a.isAutoPlaceholder ? -1 : 1;
      return a.amtDiff - b.amtDiff || a.row - b.row || a.slot - b.slot;
    });
    return { row: candidatePool[0].row, slot: candidatePool[0].slot };
  }

  return null;
}

function findAllConfirmedByAppId_(data, headers, appId) {
  const matches = [];
  for (let i = 1; i < data.length; i++) {
    for (let slot = 1; slot <= 3; slot++) {
      let colId = headers.indexOf(`dir inv ${slot} app id`);
      if (colId === -1) colId = headers.indexOf(`direct inv ${slot} app id`);
      if (colId !== -1 && String(data[i][colId]).trim() === appId) {
        matches.push({ row: i + 1, slot });
      }
    }
  }
  return matches;
}

function findAllOutgoingsByAppId_(data, headers, notes, appId) {
  const matches = [];
  const allMonthCols = [];
  for (let i = 0; i < headers.length; i++) {
    if (parseHeaderDate_(headers[i])) {
      allMonthCols.push(i);
    }
  }
  for (let i = 1; i < notes.length; i++) {
    for (const c of allMonthCols) {
      const note = notes[i]?.[c];
      if (note && note.includes(`{App ID: ${appId}}`)) {
        matches.push({ row: i + 1, col: c + 1 });
      }
    }
  }
  return matches;
}

function updateConfirmedExpense_(
  confirmedTab,
  row,
  slot,
  appData,
  headers,
  skipAmtDesc,
  skipAmountUpdate,
  allowSplitDaysUpdate = false
) {
  const lastCol = Math.max(1, confirmedTab.getLastColumn());
  const headRow =
    Array.isArray(headers) && headers.length > 0
      ? headers
      : (confirmedTab.getValues(1, 1, 1, lastCol)[0] || []);
  const currentRowValues = confirmedTab.getValues(row, 1, 1, lastCol)[0] || [];

  const getCol = (name) => headRow.findIndex((h) => String(h).toLowerCase().trim() === name.toLowerCase()) + 1;

  const setValWithNote = (name, val) => {
    const c = getCol(name);
    if (c > 0) {
      const existingVal = currentRowValues[c - 1];
      let isDiff = false;

      if (val instanceof Date) {
        if (String(existingVal) === "") {
          isDiff = true;
        } else {
          let existingDate = existingVal;
          if (!(existingVal instanceof Date)) {
            if (typeof existingVal === "number" && existingVal > 20000) {
              existingDate = new Date(EPOCH_1899_MS + Math.round(existingVal * 86400000));
            } else {
              existingDate = new Date(existingVal);
            }
          }
          isDiff = Number.isNaN(existingDate.getTime())
            ? true
            : val.getFullYear() !== existingDate.getFullYear() ||
            val.getMonth() !== existingDate.getMonth() ||
            val.getDate() !== existingDate.getDate();
        }
      } else {
        isDiff = String(val) != String(existingVal);
      }

      if (isDiff) {
        confirmedTab.setCell(row, c, sanitizeSheetCell_(val));
      }
    }
  };

  if (!skipAmtDesc) {
    setValWithNote(`Direct inv ${slot} descr.`, appData.desc);
    if (!skipAmountUpdate) {
      setValWithNote(`Direct inv ${slot} amt`, Number(appData.amt));
    }
    const vatStatus = appData.vat !== 0 ? "Yes" : "No";
    const vatCol = getCol(`Dir inv ${slot} VAT?`) || getCol(`Dir inv. ${slot} VAT?`);
    if (vatCol > 0 && String(currentRowValues[vatCol - 1]).toLowerCase() !== vatStatus.toLowerCase()) {
      confirmedTab.setCell(row, vatCol, vatStatus);
    }
  }

  const parsedRecDateForSlot = parseDateSafe_(appData.date);
  if (parsedRecDateForSlot) {
    setValWithNote(`Direct inv ${slot} rec date`, parsedRecDateForSlot);
  }

  const statusVal = appData.status;
  let statusCol = getCol(`Dir inv ${slot} status`);
  if (!statusCol || statusCol === -1) statusCol = getCol(`Direct inv ${slot} status`);
  const currentStatusBeforeUpdate = statusCol > 0 ? String(currentRowValues[statusCol - 1] || "") : "";

  if (statusCol > 0) {
    const currentStatus = currentStatusBeforeUpdate;
    const isCurrentPartPaid = currentStatus.toLowerCase().includes("part-paid");
    const isGenericAccounting =
      statusVal.toLowerCase() === "received" || statusVal.toLowerCase() === "authorised";
    if (currentStatus !== statusVal && !(isCurrentPartPaid && isGenericAccounting)) {
      confirmedTab.setCell(row, statusCol, sanitizeSheetCell_(statusVal));
    }
  }

  let idCol = getCol(`Dir inv ${slot} app id`);
  if (!idCol || idCol === -1) idCol = getCol(`Direct inv ${slot} app id`);
  if (idCol > 0) {
    confirmedTab.setCell(row, idCol, sanitizeSheetCell_(String(appData.id)), { isRef: true });
  }

  if (String(appData.status || "").toUpperCase() === "PAID" && appData.datePaid) {
    const daysCol = getCol(`Dir inv ${slot} days to pay`);
    const existingDays = daysCol > 0 ? parseInt(currentRowValues[daysCol - 1], 10) : NaN;
    const hasExistingDays = !Number.isNaN(existingDays) && existingDays > 0;

    const isPrimaryPartPaid =
      currentStatusBeforeUpdate.toLowerCase().includes("part-paid") &&
      !currentStatusBeforeUpdate.toLowerCase().includes("balance");
    const isBalancePartPaid = currentStatusBeforeUpdate.toLowerCase().includes("balance");
    const shouldSkipDays =
      (isPrimaryPartPaid && hasExistingDays) ||
      (skipAmountUpdate && hasExistingDays && !isBalancePartPaid && !allowSplitDaysUpdate);

    if (!shouldSkipDays) {
      const rec = parseDateSafe_(appData.date);
      const pay = parseDateSafe_(appData.datePaid);
      if (rec && pay && !Number.isNaN(rec.getTime()) && !Number.isNaN(pay.getTime())) {
        const diff = Math.max(0, Math.round((pay.getTime() - rec.getTime()) / (1000 * 60 * 60 * 24)));
        if (!Number.isNaN(diff)) {
          setValWithNote(`Dir inv ${slot} days to pay`, diff);
        }
      }
    }
  }
}

function updateOutgoingsExpense_(
  outgoingsTab,
  row,
  col,
  appData,
  updateValue,
  skipAmtDesc,
  forceDescUpdate,
  headerDate,
  recTiming,
  payTiming,
  nowDate = new Date()
) {
  const currentVal = parseFloat(outgoingsTab.getValue(row, col)) || 0;
  const originalNote = outgoingsTab.getNote(row, col) || "";
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM HH:mm");

  const firstDataIdx = originalNote.indexOf("{App ID:");
  let topAuditText = "";
  let bottomDataText = "";

  if (firstDataIdx !== -1) {
    topAuditText = originalNote.substring(0, firstDataIdx).trim();
    bottomDataText = originalNote.substring(firstDataIdx).trim();
  } else {
    if (originalNote.includes("{") && originalNote.includes("}")) {
      bottomDataText = originalNote.trim();
    } else {
      topAuditText = originalNote.trim();
    }
  }

  let targetTotal = currentVal;
  let replacingManualAmount = 0;
  if (
    bottomDataText.includes("{App ID: PLACE-EXP") ||
    bottomDataText.includes("{App ID: MANUAL-EXP") ||
    bottomDataText.includes("{App ID: MANUAL-ENTRY") ||
    bottomDataText.includes("{App ID: UNRECON-GAP") ||
    bottomDataText.includes("{App ID: PLACE-GAP") ||
    bottomDataText.includes("{App ID: MANUAL-GAP")
  ) {
    const manualMatches = bottomDataText.match(
      /\{App ID: (?:PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY|PLACE-GAP|MANUAL-GAP|UNRECON-GAP).*?\}.*?\{Amt:\s*(.*?)\}/gs
    );
    if (manualMatches) {
      manualMatches.forEach((block) => {
        const m = block.match(/\{Amt:\s*(.*?)\}/);
        if (m && m[1]) replacingManualAmount += parseFloat(m[1]) || 0;
      });
    }
  }

  let existingRealAmount = 0;
  if (appData.id && bottomDataText.includes(`{App ID: ${appData.id}`)) {
    existingRealAmount = getSpecificAppAmount_(bottomDataText, appData.id);
  }

  if (updateValue && !skipAmtDesc) {
    const incomingAmt = parseFloat(appData.amt) || 0;
    const amtDiff = incomingAmt - existingRealAmount;

    if (amtDiff > 0) {
      const absorbed = Math.min(amtDiff, replacingManualAmount);
      targetTotal = currentVal + (amtDiff - absorbed);
    } else {
      targetTotal = currentVal + amtDiff;
    }
    targetTotal = Math.round(targetTotal * 100) / 100;
  }

  let rawBlocks = bottomDataText
    .split(/(?=\{App ID:)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const existingGapBlockBeforeFilter =
    rawBlocks.find(
      (b) =>
        b.includes("{App ID: UNRECON-GAP") ||
        b.includes("{App ID: PLACE-GAP") ||
        b.includes("{App ID: MANUAL-GAP")
    ) || null;

  if (appData.id) {
    rawBlocks = rawBlocks.filter(
      (b) =>
        !b.includes("{App ID: PLACE-EXP") &&
        !b.includes("{App ID: MANUAL-EXP") &&
        !b.includes("{App ID: MANUAL-ENTRY") &&
        !b.includes("{App ID: UNRECON-GAP") &&
        !b.includes("{App ID: PLACE-GAP") &&
        !b.includes("{App ID: MANUAL-GAP")
    );
  }

  const matchingIndices = [];
  rawBlocks.forEach((b, idx) => {
    if (
      b.includes(`{App ID: ${appData.id}}`) ||
      b.includes(`{App ID: ${appData.id}-P1}`) ||
      b.includes(`{App ID: ${appData.id}-bal}`)
    ) {
      matchingIndices.push(idx);
    }
  });
  const appIdx = matchingIndices.length > 0 ? matchingIndices[0] : -1;
  const amtToStore = appData.amt;
  let descToUse = appData.desc;

  if (appIdx !== -1) {
    const existingBlock = rawBlocks[appIdx];
    const statusMatch = existingBlock.match(/\{Status:\s*(.*?)\}/i);
    const existingStatus = statusMatch ? statusMatch[1].trim() : "";
    const isCurrentPartPaid =
      existingStatus.toLowerCase().includes("part-paid") ||
      matchingIndices.some((i) => /part-paid/i.test(rawBlocks[i]));
    const hasBalanceBlock = rawBlocks.some(
      (b) =>
        (b.includes(`{App ID: ${appData.id}}`) || b.includes(`{App ID: ${appData.id}-bal}`)) &&
        b.includes("Part-paid (balance)")
    );
    const incomingStatus = String(appData.status || "").toLowerCase();
    const isGenericAccounting = incomingStatus === "received" || incomingStatus === "authorised";

    if ((isCurrentPartPaid || hasBalanceBlock || matchingIndices.length > 1) && isGenericAccounting) {
      return { note: originalNote, updated: false };
    }

    if (!forceDescUpdate) {
      const descMatch = existingBlock.match(/\{Description: (.*?)\}/s);
      if (descMatch && descMatch[1]) {
        let extracted = descMatch[1];
        if (extracted.endsWith("}")) extracted = extracted.slice(0, -1);
        descToUse = extracted.trim();
      }
    }
  }

  let recDateStr = fmtDate_(appData.date);
  let payDateStr = fmtDate_(appData.datePaid);
  if (!recDateStr || !payDateStr) {
    let anchorDate = headerDate;
    if (appData.date) {
      const parsedRecDate = parseDateSafe_(appData.date);
      if (parsedRecDate && !Number.isNaN(parsedRecDate.getTime())) {
        anchorDate = parsedRecDate;
      }
    }

    const est = calculateEstDates_(anchorDate, recTiming, payTiming);
    if (!recDateStr) recDateStr = est.rec;
    if (!payDateStr) payDateStr = est.pay;
  }

  if (matchingIndices.length > 1) {
    const anyMatchesFinalPayDate = matchingIndices.some((idx) => {
      const pm = rawBlocks[idx].match(/\{Pay date:\s*([^}]+)\}/i);
      return pm && pm[1].trim() === payDateStr;
    });
    let targetPayIdx = -1;
    if (!anyMatchesFinalPayDate) {
      const balIdx = matchingIndices.find((idx) => /balance|-bal\}/i.test(rawBlocks[idx]));
      targetPayIdx = balIdx !== undefined ? balIdx : matchingIndices[matchingIndices.length - 1];
    }
    const safeIdField = sanitizeOutgoingsNoteField_(appData.id);
    const safeStatusField = sanitizeOutgoingsNoteField_(appData.status);
    const safeRecField = sanitizeOutgoingsNoteField_(recDateStr);
    const safePayField = sanitizeOutgoingsNoteField_(payDateStr);
    const safeDescField = sanitizeOutgoingsNoteField_(descToUse);
    matchingIndices.forEach((idx) => {
      let b = rawBlocks[idx];
      b = b.replace(/\{App ID:\s*[^}]+\}/, `{App ID: ${safeIdField}}`);
      if (safeStatusField) {
        b = b.replace(/\{Status:\s*[^}]+\}/, `{Status: ${safeStatusField}}`);
      }
      if (safeRecField) {
        b = b.replace(/\{Rec date:\s*[^}]+\}/, `{Rec date: ${safeRecField}}`);
      }
      if (idx === targetPayIdx && safePayField) {
        b = b.replace(/\{Pay date:\s*[^}]+\}/, `{Pay date: ${safePayField}}`);
      }
      if (forceDescUpdate && safeDescField) {
        b = b.replace(/\{Description:\s*[^}]+\}/, `{Description: ${safeDescField}}`);
      }
      rawBlocks[idx] = b;
    });
  } else {
    const newAppBlock = `{App ID: ${sanitizeOutgoingsNoteField_(appData.id)}}{Amt: ${sanitizeOutgoingsNoteField_(amtToStore)}}{Status: ${sanitizeOutgoingsNoteField_(appData.status)}}{Rec date: ${sanitizeOutgoingsNoteField_(recDateStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(payDateStr)}}{Description: ${sanitizeOutgoingsNoteField_(descToUse)}}`;
    if (appIdx !== -1) {
      const existingBlock = rawBlocks[appIdx];
      const descMatch = existingBlock.match(/\{Description:.*?\}/s);
      let appendedText = "";
      if (descMatch) {
        const endOfDesc = existingBlock.indexOf(descMatch[0]) + descMatch[0].length;
        appendedText = existingBlock.substring(endOfDesc).trim();
      }
      rawBlocks[appIdx] = appendedText ? `${newAppBlock}\n\n${appendedText}` : newAppBlock;
    } else {
      rawBlocks.push(newAppBlock);
    }
  }

  let sumRealApps = 0;
  rawBlocks.forEach((block) => {
    if (
      block.includes("UNRECON-GAP") ||
      block.includes("PLACE-GAP") ||
      block.includes("MANUAL-GAP") ||
      block.includes("PLACE-EXP") ||
      block.includes("MANUAL-EXP") ||
      block.includes("MANUAL-ENTRY")
    ) {
      return;
    }
    const match = block.match(/\{Amt:\s*(.*?)\}/);
    if (match && match[1]) sumRealApps += parseFloat(match[1]) || 0;
  });
  const gap = targetTotal - sumRealApps;

  const gapIdx = rawBlocks.findIndex(
    (b) =>
      b.includes("{App ID: UNRECON-GAP") ||
      b.includes("{App ID: PLACE-GAP") ||
      b.includes("{App ID: MANUAL-GAP") ||
      b.includes("{App ID: PLACE-EXP") ||
      b.includes("{App ID: MANUAL-EXP") ||
      b.includes("{App ID: MANUAL-ENTRY")
  );
  if (Math.abs(gap) > 0.05) {
    const today = new Date(nowDate);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const currentPayCutoff = 20;
    const currentPayDay = 28;
    const currentPayDateObj =
      today.getDate() > currentPayCutoff
        ? new Date(today.getFullYear(), today.getMonth() + 1, currentPayDay)
        : new Date(today.getFullYear(), today.getMonth(), currentPayDay);
    const currentPayDateStr = fmtDate_(currentPayDateObj);

    const priorGapBlock = gapIdx !== -1 ? rawBlocks[gapIdx] : existingGapBlockBeforeFilter;
    let gapID = "";
    let gapStatus = "";
    const estDates = calculateEstDates_(headerDate, recTiming, payTiming);

    if (priorGapBlock) {
      const idMatch = priorGapBlock.match(/\{App ID:\s*(.*?)\}/i);
      gapID = idMatch && idMatch[1] ? idMatch[1].trim() : "UNRECON-GAP";
      const oldRecMatch = priorGapBlock.match(/\{Rec date:\s*(.*?)\}/i);
      if (oldRecMatch && oldRecMatch[1] && oldRecMatch[1].trim()) {
        estDates.rec = oldRecMatch[1].trim();
      }
      const oldPayMatch = priorGapBlock.match(/\{Pay date:\s*(.*?)\}/i);
      const oldPayStr = oldPayMatch && oldPayMatch[1] ? oldPayMatch[1].trim() : "";
      const oldPayDate = oldPayStr ? parseDateSafe_(oldPayStr) || new Date(oldPayStr) : null;
      if (oldPayDate && !Number.isNaN(oldPayDate.getTime()) && oldPayDate >= currentMonthStart) {
        estDates.pay = oldPayStr;
      } else {
        const estPayDate = estDates.pay ? parseDateSafe_(estDates.pay) || new Date(estDates.pay) : null;
        if (!estPayDate || Number.isNaN(estPayDate.getTime()) || estPayDate < currentMonthStart) {
          estDates.pay = currentPayDateStr;
        }
      }
      const oldStatusMatch = priorGapBlock.match(/\{Status:\s*(.*?)\}/i);
      if (oldStatusMatch && oldStatusMatch[1]) {
        gapStatus = oldStatusMatch[1].trim();
      }
    } else {
      let dateStr = "UNK";
      if (headerDate instanceof Date) {
        dateStr = `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}`;
      }
      const rowName = String(outgoingsTab.getValue(row, 1)).slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
      const rand = Math.floor(1000 + Math.random() * 9000);
      gapID = `UNRECON-GAP-${dateStr}-${rowName}-${rand}`;
      const estPayDate = estDates.pay ? parseDateSafe_(estDates.pay) || new Date(estDates.pay) : null;
      if (estPayDate && !Number.isNaN(estPayDate.getTime()) && estPayDate < currentMonthStart) {
        estDates.pay = currentPayDateStr;
      }
    }
    const gapBlock = `{App ID: ${sanitizeOutgoingsNoteField_(gapID)}}{Amt: ${gap.toFixed(2)}}{Status: ${sanitizeOutgoingsNoteField_(gapStatus)}}{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Manual/Unaccounted balance (Gap)}`;
    if (gapIdx !== -1) rawBlocks[gapIdx] = gapBlock;
    else rawBlocks.push(gapBlock);
  } else if (gapIdx !== -1) {
    const existingGapBlock = rawBlocks[gapIdx];
    const descMatch = existingGapBlock.match(/\{Description:.*?\}/s);
    let appendedText = "";
    if (descMatch) {
      const endOfDesc = existingGapBlock.indexOf(descMatch[0]) + descMatch[0].length;
      appendedText = existingGapBlock.substring(endOfDesc).trim();
    }
    if (appendedText) {
      rawBlocks[gapIdx] = appendedText;
    } else {
      rawBlocks.splice(gapIdx, 1);
    }
  }

  const newBottomText = rawBlocks.join("\n\n");

  let newTopText = topAuditText;
  if (updateValue && Math.abs(currentVal - targetTotal) > 0.001) {
    const auditMsg = `${timestamp}: Value updated from ${currentVal} to ${targetTotal}`;
    newTopText = newTopText ? `${auditMsg}\n${newTopText}` : auditMsg;
  }

  const finalNote = newTopText && newBottomText ? `${newTopText}\n\n${newBottomText}` : newTopText || newBottomText;

  let dataChanged = false;
  if (finalNote !== originalNote) {
    outgoingsTab.setNote(row, col, finalNote);
    dataChanged = true;
  }

  if (updateValue && Math.abs(currentVal - targetTotal) > 0.001) {
    outgoingsTab.setCell(row, col, targetTotal);
    dataChanged = true;
  }

  return { note: finalNote, updated: dataChanged };
}

function createOutgoingsExpense_(outgoingsTab, data, headers, appData, nowDate = new Date()) {
  const colA = data.map((r) => String(r[0]).trim().toLowerCase());
  const startRowIdx = colA.findIndex((v) => v === "contractors" || v.includes("contractors"));
  const endRowIdx = colA.findIndex(
    (v) => v.includes("total contractor cost") || v.includes("total contr. cost - delivery")
  );

  if (startRowIdx === -1 || endRowIdx === -1) return;

  const searchStart = startRowIdx + 2;
  const searchEnd = endRowIdx - 3;
  let lastRowWithData = searchStart - 1;

  for (let i = searchStart; i <= searchEnd; i++) {
    const colA_val = String(data[i][0]).trim();
    const colB_val = String(data[i][1]).trim();
    const colC_val = String(data[i][2]).trim();
    const colD_val = String(data[i][3]).trim();

    const hasData = colA_val !== "" || colB_val !== "" || colC_val !== "" || colD_val !== "";
    if (hasData) {
      lastRowWithData = i;
    }
  }

  const targetRowIdx = lastRowWithData + 1;
  if (targetRowIdx > searchEnd) {
    return;
  }

  if (data[targetRowIdx]) {
    data[targetRowIdx][0] = appData.desc;
    data[targetRowIdx][1] = "Occupied";
  }

  const targetRow = targetRowIdx + 1;
  const vatStatus = parseFloat(appData.vat) > 0 ? "Yes" : "No";
  const defaults = [[vatStatus, "Next", "Next", 1, 1]];

  outgoingsTab.setCell(targetRow, 1, sanitizeSheetCell_(appData.desc));
  outgoingsTab.setRangeValues(targetRow, 2, defaults);
  outgoingsTab.setBackground(targetRow, 1, 1, 6, "#ff9900");

  const monthCol = getOutgoingsMonthCol_(headers, new Date(appData.date));
  if (monthCol !== -1) {
    const headerDate = headers[monthCol];
    updateOutgoingsExpense_(
      outgoingsTab,
      targetRow,
      monthCol + 1,
      appData,
      true,
      false,
      false,
      headerDate,
      "Next",
      "Next",
      nowDate
    );
    outgoingsTab.setBackground(targetRow, monthCol + 1, 1, 1, "#ff9900");
  }
}

export function evaluatePushExpDetails_({
  dirCompTab,
  alertTab,
  keyInfoTab,
  confirmedTab,
  outgoingsTab,
  nowDate = new Date(),
} = {}) {
  const logs = [];
  if (!dirCompTab || !alertTab) {
    return {
      count: 0,
      createdCount: 0,
      processedExpenseIds: [],
      logs: ["Error: Expense Matching - 'DirComp' or 'DataChgAlert' sheet not found."],
      hasError: true,
      error: "'DirComp' or 'DataChgAlert' sheet not found.",
    };
  }

  const missingCostMode = getTabCellValue_(alertTab, "H111") || "None";
  const monthTolerance = parseInt(getTabCellValue_(alertTab, "J111"), 10) || 0;

  const { data, findCol } = mapDirCompColumns_(dirCompTab);

  const headerMap = {
    "Missing cost?": findCol("Dashboard compare", "Missing cost?"),
    "Duplicate app ID?": findCol("Dashboard compare", "Duplicate app ID?"),
    "Descr. mismatch?": findCol("Dashboard compare", "Descr. Mismatch?"),
  };
  const colPush = findCol("Dashboard compare", "Push?");
  const colAppId = findCol("App", "Transaction ID");
  let colAppAmt = findCol("App", "Amount");
  if (colAppAmt === -1) colAppAmt = findCol("App", "Net (Excl VAT)");

  const colAppDate = findCol("App", "Date");
  const colAppDesc = findCol("App", "Description");
  const colAppVat = findCol("App", "VAT");
  const colAppStatus = findCol("App", "Status");
  const colAppDatePaid = findCol("App", "Date Paid");

  const mismatchCols = [
    findCol("Dashboard compare", "Descr. Mismatch?"),
    findCol("Dashboard compare", "Amount mismatch?"),
    findCol("Dashboard compare", "Rec date mismatch?"),
    findCol("Dashboard compare", "Pay date mismatch?"),
    findCol("Dashboard compare", "Status mismatch?"),
  ];

  if (colPush === -1 || colAppId === -1 || colAppAmt === -1) {
    return {
      count: 0,
      createdCount: 0,
      processedExpenseIds: [],
      logs: ["Error: Expense Matching - Missing required push columns in DirComp."],
      hasError: true,
      error: "Missing required push columns in DirComp.",
    };
  }

  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, createdCount: 0, processedExpenseIds: [], logs: ["Error: Expense Matching - " + e.message], hasError: true, error: e.message };
  }

  if (!confirmedTab || !outgoingsTab) {
    return {
      count: 0,
      createdCount: 0,
      processedExpenseIds: [],
      logs: ["Error: Expense Matching - 'Confirmed' or 'Outgoings' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' or 'Outgoings' sheet not found in Client Spreadsheet.",
    };
  }

  const confData = confirmedTab.getValues();
  const confHeaders = (confData[0] || []).map((h) => String(h).toLowerCase().trim());
  const outData = outgoingsTab.getValues();
  const outHeaders = outData[0] || [];
  const outNotes = outgoingsTab.getNotes(1, 1, outData.length, outData[0]?.length || 1);

  const colA = outData.map((r) => String(r[0]).trim().toLowerCase());
  const headerIndex = colA.findIndex((v) => v === "contractors" || v.includes("contractors"));
  const footerIndex = colA.findIndex((v) => v.includes("total contractor cost") || v.includes("total contr. cost"));
  const contrStart = headerIndex !== -1 ? headerIndex + 1 + 2 : 1;
  const contrEnd = footerIndex !== -1 ? footerIndex + 1 - 3 : outData.length;

  const processUpdatesForMatches = (matches, appData, isGlobal, forceDescUpdate) => {
    let updatesPerformed = 0;
    let currentTotalOnSheet = 0;
    matches.forEach((m) => {
      const note = outNotes[m.row - 1]?.[m.col - 1] || "";
      currentTotalOnSheet += getSpecificAppAmount_(note, appData.id);
    });
    const isTotalCorrect = Math.abs(currentTotalOnSheet - appData.amt) < 0.05;
    const isSplit = matches.length > 1;
    matches.forEach((m) => {
      const rs = {
        rec: outData[m.row - 1][2],
        pay: outData[m.row - 1][3],
      };
      const hDate = outHeaders[m.col - 1];
      const currentNote = outNotes[m.row - 1]?.[m.col - 1] || "";
      const existingSlotAmt = getSpecificAppAmount_(currentNote, appData.id);
      const localAppData = { ...appData };

      if (isTotalCorrect) {
        if (existingSlotAmt !== 0) localAppData.amt = existingSlotAmt;
      } else if (!isSplit) {
        // Update amount
      } else {
        if (existingSlotAmt !== 0) localAppData.amt = existingSlotAmt;
      }

      const res = updateOutgoingsExpense_(
        outgoingsTab,
        m.row,
        m.col,
        localAppData,
        true,
        false,
        forceDescUpdate,
        hDate,
        rs.rec,
        rs.pay,
        nowDate
      );
      if (outNotes[m.row - 1]) outNotes[m.row - 1][m.col - 1] = res.note;
      if (res.updated) updatesPerformed++;
    });
    return updatesPerformed > 0;
  };

  let updateCount = 0;
  let createdCount = 0;
  const processedExpenseIds = new Set();
  const checkboxesToClear = [];
  const processingQueue = [];
  for (let i = 5; i < data.length; i++) {
    if (data[i][colPush] === true) {
      let rawAmt = data[i][colAppAmt];
      if (typeof rawAmt === "string") rawAmt = rawAmt.replace(/[^0-9.-]/g, "");
      processingQueue.push({ index: i, row: data[i], amount: Math.abs(parseFloat(rawAmt) || 0) });
    }
  }
  processingQueue.sort((a, b) => b.amount - a.amount);

  for (const item of processingQueue) {
    const row = item.row;
    checkboxesToClear.push({ row1: item.index + 1, col1: colPush + 1 });

    const appId = String(row[colAppId]).trim();
    let rawAmt = row[colAppAmt];
    if (typeof rawAmt === "string") rawAmt = rawAmt.replace(/[^0-9.-]/g, "");
    const amtVal = parseFloat(rawAmt);
    if (Number.isNaN(amtVal)) continue;

    const appData = {
      id: appId,
      date: row[colAppDate],
      desc: String(row[colAppDesc]),
      amt: amtVal,
      vat: parseFloat(row[colAppVat]) || 0,
      status: String(row[colAppStatus]),
      datePaid: row[colAppDatePaid],
    };
    const colMissing = headerMap["Missing cost?"];
    const colDupAppId = headerMap["Duplicate app ID?"];
    const isDup = colDupAppId !== -1 && row[colDupAppId] === 1;
    const descMismatchIdx = headerMap["Descr. mismatch?"];
    const isDescMismatch = descMismatchIdx !== -1 && row[descMismatchIdx] === 1;

    if (!isDup && colMissing !== -1 && row[colMissing] === 1) {
      if (missingCostMode === "None") continue;

      const globalMatches = findAllOutgoingsByAppId_(outData, outHeaders, outNotes, appId);
      if (globalMatches.length > 0) {
        const didUpdate = processUpdatesForMatches(globalMatches, appData, true, false);
        if (didUpdate) {
          updateCount++;
          if (appId) processedExpenseIds.add(appId);
          logs.push(`[Outgoings] Updated existing entry for ${appData.desc} (£${appData.amt})`);
        }
        continue;
      }

      let matched = false;
      const confMatch = findConfirmedMatch_(
        confData,
        confHeaders,
        appData,
        monthTolerance,
        outData,
        contrStart,
        contrEnd,
        confirmedTab
      );
      if (confMatch) {
        updateConfirmedExpense_(confirmedTab, confMatch.row, confMatch.slot, appData, confHeaders, false);
        matched = true;
        logs.push(
          `[Confirmed] Matched Row ${confMatch.row}: ${appData.desc} (£${appData.amt}) - Slot ${confMatch.slot} updated.`
        );
      } else {
        const outMatch = findOutgoingsMatch_(
          outData,
          outHeaders,
          outNotes,
          appData,
          monthTolerance,
          contrStart,
          contrEnd,
          missingCostMode
        );
        if (outMatch) {
          const rs = {
            rec: outData[outMatch.row - 1][2],
            pay: outData[outMatch.row - 1][3],
          };
          const hDate = outHeaders[outMatch.col - 1];
          const res = updateOutgoingsExpense_(
            outgoingsTab,
            outMatch.row,
            outMatch.col,
            appData,
            true,
            false,
            false,
            hDate,
            rs.rec,
            rs.pay,
            nowDate
          );
          if (outNotes[outMatch.row - 1]) outNotes[outMatch.row - 1][outMatch.col - 1] = res.note;
          matched = true;
          const contractor = outData[outMatch.row - 1][0];
          logs.push(`[Outgoings] Matched Row ${outMatch.row}: ${contractor} - ${appData.desc} (£${appData.amt})`);
        }
      }

      if (!matched) {
        if (String(missingCostMode).toLowerCase().includes("create")) {
          createOutgoingsExpense_(outgoingsTab, outData, outHeaders, appData, nowDate);
          updateCount++;
          createdCount++;
          if (appId) processedExpenseIds.add(appId);
          logs.push(`[Outgoings] Created New Row: ${appData.desc} (£${appData.amt})`);
        }
      } else {
        updateCount++;
        if (appId) processedExpenseIds.add(appId);
      }
    } else if (mismatchCols.some((idx) => idx !== -1 && row[idx] === 1) || true) {
      if (!appId) continue;
      let didUpdate = false;
      const confMatches = findAllConfirmedByAppId_(confData, confHeaders, appId);
      const isSplit = confMatches.length > 1;
      const allowSplitDaysSet = new Set();
      if (isSplit && String(appData.status || "").toUpperCase() === "PAID" && appData.datePaid && appData.date) {
        const recD = parseDateSafe_(appData.date);
        const payD = parseDateSafe_(appData.datePaid);
        if (recD && payD && !Number.isNaN(recD.getTime()) && !Number.isNaN(payD.getTime())) {
          const targetDays = Math.max(0, Math.round((payD.getTime() - recD.getTime()) / (1000 * 60 * 60 * 24)));
          const getSlotColIdx = (s, suffix) =>
            confHeaders.findIndex((h) => {
              const norm = String(h || "").trim().toLowerCase();
              return norm === `dir inv ${s} ${suffix}` || norm === `direct inv ${s} ${suffix}`;
            });
          const anySlotMatchesPaidDate = confMatches.some((m) => {
            const dIdx = getSlotColIdx(m.slot, "days to pay");
            const curDays = dIdx !== -1 ? parseInt(confData[m.row - 1]?.[dIdx], 10) : NaN;
            return !Number.isNaN(curDays) && curDays === targetDays;
          });
          if (!anySlotMatchesPaidDate) {
            const unpaidOrBal = confMatches.filter((m) => {
              const stIdx = getSlotColIdx(m.slot, "status");
              const st = stIdx !== -1 ? String(confData[m.row - 1]?.[stIdx] || "").trim().toLowerCase() : "";
              if (st.includes("balance")) return true;
              if (st.includes("part-paid")) return false;
              return st !== "paid";
            });
            if (unpaidOrBal.length > 0) {
              unpaidOrBal.forEach((m) => allowSplitDaysSet.add(`${m.row}_${m.slot}`));
            } else {
              let latestMatch = confMatches[confMatches.length - 1];
              let maxDays = -Infinity;
              confMatches.forEach((m) => {
                const stIdx = getSlotColIdx(m.slot, "status");
                const st = stIdx !== -1 ? String(confData[m.row - 1]?.[stIdx] || "").trim().toLowerCase() : "";
                if (st.includes("part-paid") && !st.includes("balance")) return;
                const dIdx = getSlotColIdx(m.slot, "days to pay");
                const curDays = dIdx !== -1 ? parseInt(confData[m.row - 1]?.[dIdx], 10) : NaN;
                const val = Number.isNaN(curDays) ? -1 : curDays;
                if (val >= maxDays) {
                  maxDays = val;
                  latestMatch = m;
                }
              });
              if (latestMatch) allowSplitDaysSet.add(`${latestMatch.row}_${latestMatch.slot}`);
            }
          }
        }
      }
      confMatches.forEach((m) => {
        const allowSplitDaysUpdate = allowSplitDaysSet.has(`${m.row}_${m.slot}`);
        updateConfirmedExpense_(confirmedTab, m.row, m.slot, appData, confHeaders, false, isSplit, allowSplitDaysUpdate);
        didUpdate = true;
        const logMsgAmt = isSplit ? "Amount Ignored (Split)" : `£${appData.amt}`;
        logs.push(`[Confirmed] Updated Row ${m.row}: ${appData.desc} (${logMsgAmt})`);
      });
      const outMatches = findAllOutgoingsByAppId_(outData, outHeaders, outNotes, appId);
      if (outMatches.length > 0) {
        const outUpdated = processUpdatesForMatches(outMatches, appData, false, isDescMismatch);
        if (outUpdated) {
          didUpdate = true;
          logs.push(`[Outgoings] Updated Row: ${appData.desc} (£${appData.amt})`);
        }
      }
      if (didUpdate) {
        updateCount++;
        if (appId) processedExpenseIds.add(appId);
      }
    }
  }

  for (const cb of checkboxesToClear) {
    dirCompTab.setCell(cb.row1, cb.col1, false, { recordRemote: false });
  }
  alertTab.setCell(2, 55, createdCount, { recordRemote: false }); // BC2

  return { count: updateCount, createdCount, processedExpenseIds: Array.from(processedExpenseIds), logs };
}


function writeConfirmedManualEntry_(targetTab, row, slotCols, amount, dateObj, descType, existingRow) {
  const dateStr =
    dateObj instanceof Date
      ? `${MONTHS_SHORT_3[dateObj.getMonth()]}-${String(dateObj.getFullYear()).slice(-2)}`
      : "UNK";
  const rand = Math.floor(1000 + Math.random() * 9000);
  const manualID = `PLACE-EXP-${dateStr}-${rand}`;

  if (slotCols.desc !== -1) {
    const descVal = `Placeholder Entry - ${descType}`;
    targetTab.setCell(row, slotCols.desc + 1, descVal);
    if (existingRow) existingRow[slotCols.desc] = descVal;
  }
  if (slotCols.amt !== -1) {
    const oldVal =
      existingRow && existingRow[slotCols.amt] !== undefined
        ? parseFloat(existingRow[slotCols.amt]) || 0
        : parseFloat(targetTab.getValue(row, slotCols.amt + 1)) || 0;
    if (Math.abs(oldVal - amount) > 0.01) {
      targetTab.setCell(row, slotCols.amt + 1, amount);
      if (existingRow) existingRow[slotCols.amt] = amount;
    }
  }
  if (slotCols.date !== -1 && dateObj instanceof Date) {
    targetTab.setCell(row, slotCols.date + 1, dateObj);
    if (existingRow) existingRow[slotCols.date] = dateObj;
  }
  if (slotCols.id !== -1) {
    const currentId =
      existingRow && existingRow[slotCols.id] !== undefined
        ? String(existingRow[slotCols.id] || "")
        : String(targetTab.getValue(row, slotCols.id + 1) || "");
    if (!isPlaceholderExpenseId_(currentId)) {
      targetTab.setCell(row, slotCols.id + 1, manualID, { isRef: true });
      if (existingRow) existingRow[slotCols.id] = manualID;
    }
  }
  if (slotCols.status !== -1) {
    const existingStatus =
      existingRow && existingRow[slotCols.status] !== undefined
        ? String(existingRow[slotCols.status] || "").trim().toLowerCase()
        : "";
    if (existingStatus !== "paid" && existingStatus !== "complete" && existingStatus !== "part-paid (paid)") {
      targetTab.setCell(row, slotCols.status + 1, "");
      if (existingRow) existingRow[slotCols.status] = "";
    }
  }

  if (slotCols.days !== -1) {
    const rawDays =
      existingRow && existingRow[slotCols.days] !== undefined
        ? existingRow[slotCols.days]
        : targetTab.getValue(row, slotCols.days + 1);
    const parsedDays = rawDays instanceof Date ? safeParseDays_(rawDays) : parseInt(rawDays, 10) || 0;
    if (parsedDays === 0 || Number.isNaN(parsedDays)) {
      targetTab.setCell(row, slotCols.days + 1, 30);
      if (existingRow) existingRow[slotCols.days] = 30;
    }
  }
  if (slotCols.vat !== -1) {
    const rawVat =
      existingRow && existingRow[slotCols.vat] !== undefined
        ? existingRow[slotCols.vat]
        : targetTab.getValue(row, slotCols.vat + 1);
    if (!rawVat) {
      targetTab.setCell(row, slotCols.vat + 1, "No");
      if (existingRow) existingRow[slotCols.vat] = "No";
    }
  }
}

function clearConfirmedSlot_(targetTab, row, slotCols, rowArr) {
  for (const colIdx of [slotCols.desc, slotCols.amt, slotCols.date, slotCols.id, slotCols.status, slotCols.days, slotCols.vat]) {
    if (colIdx !== -1) {
      targetTab.clearRange(row, colIdx + 1, 1, 1);
      if (rowArr) rowArr[colIdx] = "";
    }
  }
}

function isCollapsedFormulaCellLocal_(tab, r1, c1, rawVal) {
  if (isSheetErrorToken_(rawVal)) return true;
  const f = typeof tab?.getFormula === "function" ? String(tab.getFormula(r1, c1) || "").trim() : "";
  if (f.startsWith("=") && (rawVal === "" || rawVal === null || rawVal === undefined)) return true;
  return false;
}

export function runExpenseSheetAudit_({ targetTab, calcsTab, alertTab, sheetName, nowDate = new Date(), pushDays = DEFAULT_STALE_PUSH_DAYS } = {}) {
  const expenseLogicMode = (alertTab ? getTabCellValue_(alertTab, "B105") : "") || "100 at start";
  const retainerDayVal = parseInt(alertTab ? getTabCellValue_(alertTab, "B106") : "", 10) || 28;
  const todayMidnight = new Date(nowDate);
  todayMidnight.setHours(0, 0, 0, 0);
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  const targetSeedDate = new Date(todayMidnight);
  if (effectivePushDays > 0) targetSeedDate.setDate(todayMidnight.getDate() + effectivePushDays);
  const isConfTab = sheetName === "Confirmed";

  const data = targetTab.getValues();
  if (data.length < 1) return { totalUpdates: 0, newGaps: 0, logs: [] };
  if (calcsTab != null) {
    const calcsCheck = detectCollapsedCalcsTab_(calcsTab, targetTab);
    if (calcsCheck.collapsed) {
      return { totalUpdates: 0, newGaps: 0, logs: [calcsCheck.reason], hasError: true, error: calcsCheck.reason };
    }
  }
  const headers = (data[0] || []).map((h) => String(h || "").trim().toLowerCase());

  const calcData = calcsTab ? calcsTab.getValues() : [];
  const calcHeaders = calcData.length > 0 ? (calcData[0] || []).map((h) => String(h || "").trim().toLowerCase()) : [];

  const rawCalcStartCol = calcHeaders.indexOf("start month");
  const rawCalcEndCol = calcHeaders.indexOf("end month");
  const maxCalcCols = Math.max(calcHeaders.length, calcData[1]?.length || 0, calcData[2]?.length || 0);
  const calcStartCol = rawCalcStartCol !== -1 ? rawCalcStartCol : (maxCalcCols > 147 ? 146 : -1);
  const calcEndCol = rawCalcEndCol !== -1 ? rawCalcEndCol : (maxCalcCols > 147 ? 147 : -1);
  const localLogs = [];

  const getIdx = (input) => {
    const names = Array.isArray(input) ? input : [input];
    for (const name of names) {
      const lower = name.toLowerCase();
      let idx = headers.indexOf(lower);
      if (idx !== -1) return idx;
      const clean = lower.replace(/[^a-z0-9]/g, "");
      idx = headers.findIndex((h) => h.replace(/[^a-z0-9]/g, "") === clean);
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const colType = getIdx(["Project / retainer", "Type"]);
  const colDirectCostBudget = getIdx([
    "Direct costs (Proj total / Ongoing pm) - excl VAT",
    "Direct costs",
    "Est. direct costs",
  ]);
  const colRechargedBudget = sheetName === "Confirmed" ? getIdx(["Recharged expenses (excl VAT)"]) : -1;
  const colStart = getIdx("Start date");
  const colEnd = getIdx("End date");
  const colInv1Send = getIdx(["Inv 1 SEND date", "Inv 1 date", "Est. inv 1 date"]);
  const colJobName = getIdx(["Job name", "Job", "Project name"]);
  const colClient = getIdx(["Client"]);
  const colProjInvAmt = getIdx(["Project invoice 1 / monthly retainer (excl VAT)", "Project invoice 1", "Fee"]);
  const colVAT = getIdx(["VAT?"]);
  const colLikelihood = getIdx(["% likel.", "Likelihood", "Probability"]);
  const colCopied = getIdx(["Copied to confirmed tab?", "Copied to conf. tab?", "Copied to conf tab?"]);

  const slots = [1, 2, 3].map((i) => ({
    amt: getIdx([`Direct inv ${i} amt`, `Dir inv ${i} amt`]),
    date: getIdx([`Direct inv ${i} rec date`, `Dir inv ${i} rec date`]),
    desc: getIdx([`Direct inv ${i} descr.`, `Dir inv ${i} descr`]),
    id: getIdx([`Direct inv ${i} app id`, `Dir inv ${i} app id`]),
    status: getIdx([`Direct inv ${i} status`, `Dir inv ${i} status`]),
    days: getIdx([`Direct inv ${i} days to pay`, `Dir inv ${i} days to pay`]),
    vat: getIdx([`Direct inv ${i} VAT?`, `Dir inv ${i} VAT?`, `Direct inv. ${i} VAT?`, `Dir inv. ${i} VAT?`]),
  }));

  if (colDirectCostBudget === -1) {
    localLogs.push(`[${sheetName}] CRITICAL: 'Direct costs' column not found. Skipping audit.`);
    return { totalUpdates: 0, newGaps: 0, logs: localLogs };
  }

  if (slots.some((s) => s.days === -1)) {
    localLogs.push(`[${sheetName}] WARNING: 'Days to pay' column(s) missing. Days will not be adjusted.`);
  }

  const parseMoney = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const clean = String(val).replace(/[^0-9.-]/g, "");
    return parseFloat(clean) || 0;
  };

  let totalUpdates = 0;
  let newGaps = 0;

  const isParentWithChildren_ = (dataIdx) => {
    const row = data[dataIdx];
    const jn = String(row[colJobName] || "");
    const cn = String(row[colClient] || "");
    const rawBudget = parseMoney(row[colDirectCostBudget]);
    if (!jn || rawBudget <= 0) return false;
    if (dataIdx + 1 >= data.length) return false;
    const nextRow = data[dataIdx + 1];
    const nextJob = String(nextRow[colJobName] || "");
    const nextClient = String(nextRow[colClient] || "");
    const nextBudget = parseMoney(nextRow[colDirectCostBudget]);
    const nextStart = nextRow[colStart];
    return (
      nextClient === cn &&
      nextJob === jn &&
      (Number.isNaN(nextBudget) || nextBudget === 0) &&
      (!nextStart || String(nextStart).trim() === "")
    );
  };

  const countChildRows_ = (parentIdx) => {
    const parentJob = String(data[parentIdx][colJobName] || "");
    const parentClient = String(data[parentIdx][colClient] || "");
    let count = 0;
    for (let j = parentIdx + 1; j < data.length; j++) {
      const childJob = String(data[j][colJobName] || "");
      const childClient = String(data[j][colClient] || "");
      const childBudget = parseMoney(data[j][colDirectCostBudget]);
      const childStart = data[j][colStart];
      if (childClient !== parentClient || childJob !== parentJob) break;
      if (childBudget > 0 || (childStart && String(childStart).trim() !== "")) break;
      count++;
    }
    return count;
  };

  const isPaidSlot_ = (row, s) => {
    if (!s || s.status === -1) return false;
    const st = String(row[s.status] || "").trim().toLowerCase();
    return st === "paid" || st === "complete" || st === "part-paid (paid)";
  };

  const analyseExpenseSlots_ = (row) => {
    let realFilled = 0;
    let latestRealDate = null;
    const manualIndices = [];
    const emptyIndices = [];
    slots.forEach((s, idx) => {
      const val = parseFloat(row[s.amt]);
      const idVal = String(row[s.id] || "");
      const isManual = !isPaidSlot_(row, s) && isPlaceholderExpenseId_(idVal);
      const hasVal = !Number.isNaN(val) && val > 0;
      if (isManual) manualIndices.push(idx);
      else if (hasVal) {
        realFilled += val;
        const slotDate = s.date !== -1 ? parseSplitDateVal_(row[s.date]) : null;
        if (slotDate && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
          latestRealDate = slotDate;
        }
      } else {
        emptyIndices.push(idx);
      }
    });
    return { realFilled, latestRealDate, manualIndices, emptyIndices };
  };

  const compactExpenseJobGroup_ = (rowIndices, isRetainer) => {
    if (!rowIndices || rowIndices.length === 0) return;
    const buckets = isRetainer && rowIndices.length > 1 ? rowIndices.map((idx) => [idx]) : [rowIndices];

    const fieldKeys = ["desc", "amt", "vat", "date", "days", "status", "id"];
    const activeKeys = fieldKeys.filter((k) => slots[0][k] !== undefined && slots[0][k] !== -1);

    for (const bucket of buckets) {
      const entries = [];
      for (const dataIdx of bucket) {
        const row = data[dataIdx];
        if (!row) continue;
        for (let sIdx = 0; sIdx < slots.length; sIdx++) {
          const s = slots[sIdx];
          const descVal = s.desc !== -1 ? String(row[s.desc] || "").trim() : "";
          const amtVal = parseMoney(row[s.amt]);
          const dateVal = s.date !== -1 ? row[s.date] : "";
          const stVal = s.status !== -1 ? String(row[s.status] || "").trim() : "";
          const idVal = s.id !== -1 ? String(row[s.id] || "").trim() : "";
          const isPaid = isPaidSlot_(row, s);
          const isEmpty = !descVal && !idVal && Math.abs(amtVal) < 0.005 && !dateVal && !stVal;
          const isAuto = !isPaid && (isPlaceholderExpenseId_(idVal) || (!idVal && /^placeholder/i.test(descVal)));
          const isReal = (idVal !== "" && !isAuto) || isPaid;
          const tier = isReal ? 0 : !isEmpty && !isAuto ? 1 : isAuto ? 2 : 3;
          const vals = Object.create(null);
          activeKeys.forEach((k) => {
            vals[k] = row[s[k]];
          });
          entries.push({
            origDataIdx: dataIdx,
            origSlotIdx: sIdx,
            origOrder: entries.length,
            tier,
            isEmpty,
            vals,
          });
        }
      }

      const sorted = [...entries].sort((a, b) => a.tier - b.tier || a.origOrder - b.origOrder);
      const needsCompaction = sorted.some((src, idx) => {
        const dest = entries[idx];
        if (src.origDataIdx === dest.origDataIdx && src.origSlotIdx === dest.origSlotIdx) return false;
        if (src.isEmpty && dest.isEmpty) return false;
        return true;
      });
      if (!needsCompaction) continue;

      const notesByOrigin = Object.create(null);
      const anchorCols = slots.map((s) => s.desc).filter((c) => c !== -1);
      if (anchorCols.length > 0 && bucket.length > 0) {
        const minDataIdx = Math.min(...bucket);
        const maxDataIdx = Math.max(...bucket);
        const minAnchorCol = Math.min(...anchorCols);
        const maxAnchorCol = Math.max(...anchorCols);
        const notesGrid = targetTab.getNotes(
          minDataIdx + 1,
          minAnchorCol + 1,
          maxDataIdx - minDataIdx + 1,
          maxAnchorCol - minAnchorCol + 1
        );
        for (const e of entries) {
          const anchorCol = slots[e.origSlotIdx].desc;
          if (anchorCol !== -1) {
            notesByOrigin[`${e.origDataIdx}:${e.origSlotIdx}`] =
              (notesGrid[e.origDataIdx - minDataIdx] || [])[anchorCol - minAnchorCol] || "";
          }
        }
      }

      const dirtyCellsByDataIdx = Object.create(null);
      const noteUpdates = [];

      for (let idx = 0; idx < entries.length; idx++) {
        const dest = entries[idx];
        const src = sorted[idx];
        if (src.origDataIdx === dest.origDataIdx && src.origSlotIdx === dest.origSlotIdx) continue;
        if (src.isEmpty && dest.isEmpty) continue;

        const destSlot = slots[dest.origSlotIdx];
        const destRowArr = data[dest.origDataIdx];
        if (!dirtyCellsByDataIdx[dest.origDataIdx]) dirtyCellsByDataIdx[dest.origDataIdx] = Object.create(null);

        activeKeys.forEach((k) => {
          const colIdx = destSlot[k];
          if (colIdx === -1) return;
          if (src.isEmpty) {
            destRowArr[colIdx] = "";
            dirtyCellsByDataIdx[dest.origDataIdx][colIdx] = { val: "", isId: false, isDate: false };
          } else {
            const rawVal = src.vals[k];
            destRowArr[colIdx] = rawVal;
            const isDateVal = rawVal instanceof Date;
            const cleanVal =
              k === "id" ? sanitizeSheetCell_(String(rawVal ?? "")) : isDateVal ? rawVal : sanitizeSheetCell_(rawVal);
            dirtyCellsByDataIdx[dest.origDataIdx][colIdx] = {
              val: cleanVal,
              isId: k === "id",
              isDate: isDateVal,
            };
          }
        });

        if (destSlot.desc !== -1) {
          const oldNote = notesByOrigin[`${dest.origDataIdx}:${dest.origSlotIdx}`] || "";
          const newNote = src.isEmpty ? "" : notesByOrigin[`${src.origDataIdx}:${src.origSlotIdx}`] || "";
          if (newNote !== oldNote) {
            noteUpdates.push({ row: dest.origDataIdx + 1, col: destSlot.desc + 1, note: newNote });
          }
        }
        totalUpdates++;
      }

      Object.keys(dirtyCellsByDataIdx).forEach((dataIdxKey) => {
        const dataIdx = Number(dataIdxKey);
        const sheetRow = dataIdx + 1;
        const rowDirtyMap = dirtyCellsByDataIdx[dataIdx];
        const colsSorted = Object.keys(rowDirtyMap).map(Number).sort((a, b) => a - b);
        let runStart = 0;
        while (runStart < colsSorted.length) {
          let runEnd = runStart;
          while (runEnd + 1 < colsSorted.length && colsSorted[runEnd + 1] === colsSorted[runEnd] + 1) {
            runEnd++;
          }
          const startCol = colsSorted[runStart];
          const len = runEnd - runStart + 1;
          const valsRow = [];
          let hasIdInRun = false;
          for (let p = runStart; p <= runEnd; p++) {
            const colIdx = colsSorted[p];
            const spec = rowDirtyMap[colIdx];
            if (spec.isId) hasIdInRun = true;
            valsRow.push(spec.val);
          }
          if (len === 1 && hasIdInRun) {
            targetTab.setCell(sheetRow, startCol + 1, valsRow[0], { isRef: true });
          } else if (hasIdInRun) {
            for (let p = 0; p < len; p++) {
              const colIdx = colsSorted[runStart + p];
              const spec = rowDirtyMap[colIdx];
              targetTab.setCell(sheetRow, colIdx + 1, spec.val, { isRef: Boolean(spec.isId) });
            }
          } else {
            targetTab.setRangeValues(sheetRow, startCol + 1, [valsRow]);
          }
          runStart = runEnd + 1;
        }
      });

      noteUpdates.forEach((n) => {
        targetTab.setNote(n.row, n.col, n.note);
      });
      const parentRow = data[rowIndices[0]] || [];
      localLogs.push(
        `[${sheetName}] Tidied Expense Slots: Row ${rowIndices[0] + 1}, ${parentRow[colClient] || "Unknown"} | ${parentRow[colJobName] || ""}`
      );
    }
  };

  let lastParentDirectCost = 0;
  let lastParentJobName = "";
  let lastParentWasRetainer = false;
  const projectGroupsNeedingRows = [];

  let i = 1;
  while (i < data.length) {
    const row = data[i];
    const rawType = String(row[colType] || "").toLowerCase();
    const jobName = String(row[colJobName] || "");
    const clientName = String(row[colClient] || "");
    const rawBudgetCell = row[colDirectCostBudget];
    if (isCollapsedFormulaCellLocal_(targetTab, i + 1, colDirectCostBudget + 1, rawBudgetCell)) {
      localLogs.push(`[${sheetName}] Skipped row ${i + 1}: collapsed/error Direct costs cell.`);
      const childCount = isParentWithChildren_(i) ? countChildRows_(i) : 0;
      i += 1 + childCount;
      continue;
    }
    const rawBudget = parseMoney(rawBudgetCell);

    if (sheetName === "Pipeline") {
      const likelihood = parseFloat(String(row[colLikelihood]).replace(/[^0-9.-]/g, ""));
      const isZeroLikelihood = colLikelihood !== -1 && likelihood === 0 && String(row[colLikelihood]).trim() !== "";
      const isCopied = colCopied !== -1 && String(row[colCopied]).trim().toLowerCase() === "yes";

      if (isZeroLikelihood || isCopied) {
        const childCount = isParentWithChildren_(i) ? countChildRows_(i) : 0;
        i += 1 + childCount;
        continue;
      }
    }

    const isVarRet = isVariableRetainerRow_(row);
    const isRetainerChild = !isVarRet && jobName !== "" && jobName === lastParentJobName && lastParentWasRetainer;
    const effectiveType = isRetainerChild ? "retainer" : rawType;

    // 1. RETAINER LOGIC
    if (effectiveType.includes("retainer") && !isVarRet) {
      let targetCost = 0;
      let isParentRow = false;
      let interval = 1;

      if (jobName !== lastParentJobName) {
        lastParentJobName = jobName;
        lastParentDirectCost = 0;
        lastParentWasRetainer = true;
      }

      if (!Number.isNaN(rawBudget) && rawBudget > 0) {
        lastParentDirectCost = rawBudget;
        isParentRow = isParentWithChildren_(i);
        targetCost = rawBudget;
      } else {
        const invAmt = colProjInvAmt !== -1 ? parseMoney(row[colProjInvAmt]) : 0;
        targetCost = invAmt > 0 ? lastParentDirectCost : 0;
      }

      if (i + 1 < data.length) {
        const nextRow = data[i + 1];
        if (String(nextRow[colJobName]) === jobName) {
          const d1 = row[colInv1Send] ? new Date(row[colInv1Send]) : null;
          const d2 = nextRow[colInv1Send] ? new Date(nextRow[colInv1Send]) : null;
          if (d1 && d2 && !Number.isNaN(d1.getTime()) && !Number.isNaN(d2.getTime())) {
            const diffMonths = (d2.getFullYear() - d1.getFullYear()) * 12 + (d2.getMonth() - d1.getMonth());
            if (diffMonths > 0) interval = diffMonths;
          }
        }
      }

      if (targetCost > 0 && interval > 1) {
        targetCost = targetCost * interval;
      }

      if (!isParentRow) {
        compactExpenseJobGroup_([i], true);
      }

      const { realFilled, manualIndices, emptyIndices } = analyseExpenseSlots_(row);

      const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
      const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];

      const hasDates =
        rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";
      const gapNeeded = isParentRow || !hasDates ? 0 : targetCost - realFilled;
      const sheetRow = i + 1;
      let rowWasUpdated = false;
      let rowCreatedNewGap = false;

      const startDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
      const endDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);
      let invDateSource;
      const rawInv1Send = row[colInv1Send];
      const hasInv1Send = rawInv1Send && (rawInv1Send instanceof Date || String(rawInv1Send).trim() !== "");
      const parsedInv1Send = hasInv1Send ? new Date(rawInv1Send) : null;
      const isValidInv1Send = parsedInv1Send && !Number.isNaN(parsedInv1Send.getTime());

      const startMonthVal =
        startDate instanceof Date && !Number.isNaN(startDate.getTime())
          ? startDate.getFullYear() * 12 + startDate.getMonth()
          : -1;
      const sendMonthVal = isValidInv1Send ? parsedInv1Send.getFullYear() * 12 + parsedInv1Send.getMonth() : -1;

      if (isValidInv1Send && (startMonthVal === -1 || sendMonthVal >= startMonthVal)) {
        invDateSource = new Date(parsedInv1Send);
      } else {
        const baseDate = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : new Date(nowDate);
        const maxDaysInMonth = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 0).getDate();
        const safeDay = Math.min(retainerDayVal || 1, maxDaysInMonth);
        invDateSource = new Date(baseDate.getFullYear(), baseDate.getMonth(), safeDay);
      }
      invDateSource.setDate(
        Math.min(retainerDayVal, new Date(invDateSource.getFullYear(), invDateSource.getMonth() + 1, 0).getDate())
      );
      const retainerInvDate = invDateSource;

      if (gapNeeded > 0.05 && !isParentRow) {
        const allocations = [];
        const amountPerMonth = gapNeeded / interval;
        for (let m = 0; m < interval; m++) {
          const allocDate = new Date(retainerInvDate);
          allocDate.setMonth(allocDate.getMonth() + m);
          allocations.push({ amt: amountPerMonth, date: allocDate });
        }

        const rawAllocDates = allocations.map((alloc) =>
          alloc.date instanceof Date ? new Date(alloc.date) : null
        );
        allocations.forEach((alloc) => {
          if (alloc.date instanceof Date && alloc.date < todayMidnight) alloc.date = new Date(targetSeedDate);
        });

        const availableTargetSlots = [...manualIndices, ...emptyIndices].sort((a, b) => a - b);
        if (availableTargetSlots.length > 0) {
          const steps = Math.min(allocations.length, availableTargetSlots.length);
          for (let k = 0; k < steps; k++) {
            const slotIdx = availableTargetSlots[k];
            let amountToWrite = allocations[k].amt;
            let dateToWrite = allocations[k].date;
            const rawPlannedDate = rawAllocDates[k];
            if (k === steps - 1 && allocations.length > steps) {
              for (let j = k + 1; j < allocations.length; j++) amountToWrite += allocations[j].amt;
            }
            const currentVal = parseFloat(row[slots[slotIdx].amt]) || 0;
            const s = slots[slotIdx];
            const currentDateVal = row[s.date];
            const isExistingAuto = manualIndices.includes(slotIdx);
            const hasValidCurrentDate = currentDateVal instanceof Date && !Number.isNaN(currentDateVal.getTime());
            let dateChanged = false;
            if (dateToWrite instanceof Date) {
              if (hasValidCurrentDate) {
                if (isConfTab && isExistingAuto && rawPlannedDate && rawPlannedDate < todayMidnight) {
                  dateToWrite = currentDateVal;
                  dateChanged = false;
                } else if (!isConfTab && dateToWrite < currentDateVal) {
                  dateChanged = false;
                } else if (Math.abs(dateToWrite.getTime() - currentDateVal.getTime()) > 172800000) {
                  dateChanged = true;
                }
              } else {
                dateChanged = true;
              }
            }
            const currentDays = safeParseDays_(row[slots[slotIdx].days]);
            const daysMissing =
              manualIndices.includes(slotIdx) &&
              slots[slotIdx].days !== -1 &&
              (Number.isNaN(currentDays) || currentDays === 0);
            const isNewCreation = !manualIndices.includes(slotIdx) && currentVal === 0;
            if (
              Math.abs(currentVal - amountToWrite) > 0.01 ||
              (manualIndices.includes(slotIdx) && dateChanged) ||
              isNewCreation ||
              daysMissing
            ) {
              writeConfirmedManualEntry_(targetTab, sheetRow, slots[slotIdx], amountToWrite, dateToWrite, "Retainer Direct Cost", row);
              rowWasUpdated = true;
              const client = colClient !== -1 ? row[colClient] : "Unknown";
              const changes = [];
              if (Math.abs(currentVal - amountToWrite) > 0.01) {
                changes.push(`Amt: £${currentVal.toFixed(2)} -> £${amountToWrite.toFixed(2)}`);
              }
              if (dateChanged) {
                const oldD =
                  currentDateVal instanceof Date ? formatGasDate(currentDateVal, "Europe/London", "dd-MMM") : "Blank";
                const newD = formatGasDate(dateToWrite, "Europe/London", "dd-MMM");
                changes.push(`Date: ${oldD} -> ${newD}`);
              }
              if (daysMissing) changes.push(`Days: ${currentDays || 0} -> 30`);
              if (isNewCreation && changes.length === 0) changes.push(`Amt: £${amountToWrite.toFixed(2)}`);
              const slotNum = slotIdx + 1;
              if (isNewCreation) {
                rowCreatedNewGap = true;
                localLogs.push(
                  `[${sheetName}] Created Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${slotNum}) - ${changes.join(", ")}`
                );
              } else if (changes.length > 0) {
                localLogs.push(
                  `[${sheetName}] Changed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${slotNum}) - ${changes.join(", ")}`
                );
              }
            }
          }
        }
        if (manualIndices.length > allocations.length) {
          const slotsUsed = Math.min(allocations.length, [...manualIndices, ...emptyIndices].length);
          if (manualIndices.length > slotsUsed) {
            for (let k = slotsUsed; k < manualIndices.length; k++) {
              clearConfirmedSlot_(targetTab, sheetRow, slots[manualIndices[k]]);
              rowWasUpdated = true;
              const client = colClient !== -1 ? row[colClient] : "Unknown";
              localLogs.push(
                `[${sheetName}] Removed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${manualIndices[k] + 1})`
              );
            }
          }
        }
      } else if (manualIndices.length > 0) {
        const client = colClient !== -1 ? row[colClient] : "Unknown";
        manualIndices.forEach((idx) => {
          clearConfirmedSlot_(targetTab, sheetRow, slots[idx]);
          rowWasUpdated = true;
          localLogs.push(
            `[${sheetName}] Removed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${idx + 1}) - Balanced`
          );
        });
      }

      if (rowWasUpdated) totalUpdates++;
      if (rowCreatedNewGap) newGaps++;
      i++;
      continue;
    }

    // 2. PROJECT LOGIC (Parent/Child support)
    lastParentDirectCost = 0;
    lastParentJobName = "";
    lastParentWasRetainer = false;

    if (isParentWithChildren_(i)) {
      const childCount = countChildRows_(i);
      const groupIndices = [];
      for (let gIdx = 0; gIdx <= childCount; gIdx++) groupIndices.push(i + gIdx);
      compactExpenseJobGroup_(groupIndices, false);

      let parentDirectCost = !Number.isNaN(rawBudget) ? rawBudget : 0;
      const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
      const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];

      const parentStartDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
      const parentEndDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);
      const hasDates =
        rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";

      const parentSlotAnalysis = analyseExpenseSlots_(row);

      let totalExpensed = parentSlotAnalysis.realFilled;
      for (let c = 1; c <= childCount; c++) {
        const childAnalysis = analyseExpenseSlots_(data[i + c]);
        totalExpensed += childAnalysis.realFilled;
      }

      if (isVarRet && sheetName === "Confirmed" && colDirectCostBudget !== -1 && totalExpensed > parentDirectCost + 0.01) {
        const bumpedCost = Math.round(totalExpensed * 100) / 100;
        const existingFormula = targetTab.getFormula(i + 1, colDirectCostBudget + 1);
        if (!existingFormula) {
          const prevCost = parentDirectCost;
          targetTab.setCell(i + 1, colDirectCostBudget + 1, bumpedCost);
          data[i][colDirectCostBudget] = bumpedCost;
          row[colDirectCostBudget] = bumpedCost;
          parentDirectCost = bumpedCost;
          totalUpdates++;
          localLogs.push(
            `[${sheetName}] Auto-bumped Variable Retainer Direct Costs: Row ${i + 1}, ${clientName} | ${jobName} (£${prevCost.toFixed(2)} -> £${bumpedCost.toFixed(2)})`
          );
        } else {
          localLogs.push(
            `[${sheetName}] Variable Retainer Direct Costs exceeded forecast on Row ${i + 1} (${clientName} | ${jobName}) but Col AH contains formula ${existingFormula} — left unchanged.`
          );
        }
      }

      const groupGap = hasDates ? parentDirectCost - totalExpensed : 0;
      if (groupGap > 0.05) {
        let groupXeroCount = 3 - (parentSlotAnalysis.manualIndices.length + parentSlotAnalysis.emptyIndices.length);
        let groupLatestRealDate = parentSlotAnalysis.latestRealDate || null;
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseExpenseSlots_(data[i + c]);
          groupXeroCount += 3 - (childAnalysis.manualIndices.length + childAnalysis.emptyIndices.length);
          if (
            childAnalysis.latestRealDate &&
            (!groupLatestRealDate || childAnalysis.latestRealDate.getTime() > groupLatestRealDate.getTime())
          ) {
            groupLatestRealDate = childAnalysis.latestRealDate;
          }
        }

        const allocations = calculateProjectSplit_(
          groupGap,
          expenseLogicMode,
          parentStartDate,
          parentEndDate,
          retainerDayVal,
          groupXeroCount,
          groupLatestRealDate
        );

        const rawAllocDates = allocations.map((alloc) =>
          alloc.date instanceof Date ? new Date(alloc.date) : null
        );
        allocations.forEach((alloc) => {
          if (alloc.date instanceof Date && alloc.date < todayMidnight) alloc.date = new Date(targetSeedDate);
        });

        const allGroupAutoSlots = [];
        const allGroupEmptySlots = [];
        parentSlotAnalysis.manualIndices.forEach((slotIdx) => {
          allGroupAutoSlots.push({ dataIdx: i, slotIdx });
        });
        parentSlotAnalysis.emptyIndices.forEach((slotIdx) => {
          allGroupEmptySlots.push({ dataIdx: i, slotIdx });
        });
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseExpenseSlots_(data[i + c]);
          childAnalysis.manualIndices.forEach((slotIdx) => {
            allGroupAutoSlots.push({ dataIdx: i + c, slotIdx });
          });
          childAnalysis.emptyIndices.forEach((slotIdx) => {
            allGroupEmptySlots.push({ dataIdx: i + c, slotIdx });
          });
        }
        const groupAvailableSlots = [...allGroupAutoSlots, ...allGroupEmptySlots].sort(
          (a, b) => a.dataIdx - b.dataIdx || a.slotIdx - b.slotIdx
        );

        if (groupAvailableSlots.length >= allocations.length) {
          allocations.forEach((alloc, idx) => {
            const entry = groupAvailableSlots[idx];
            if (!entry) return;
            const rowData = data[entry.dataIdx];
            const currentVal = parseFloat(rowData[slots[entry.slotIdx].amt]) || 0;
            const s = slots[entry.slotIdx];
            const currentDateVal = rowData[s.date];
            let dateToWrite = alloc.date;
            const rawPlannedDate = rawAllocDates[idx];
            const isManual = !isPaidSlot_(rowData, s) && isPlaceholderExpenseId_(rowData[s.id]);
            const hasValidCurrentDate = currentDateVal instanceof Date && !Number.isNaN(currentDateVal.getTime());
            let dateChanged = false;
            if (dateToWrite instanceof Date) {
              if (hasValidCurrentDate) {
                if (isConfTab && isManual && rawPlannedDate && rawPlannedDate < todayMidnight) {
                  dateToWrite = currentDateVal;
                  dateChanged = false;
                } else if (!isConfTab && dateToWrite < currentDateVal) {
                  dateChanged = false;
                } else if (Math.abs(dateToWrite.getTime() - currentDateVal.getTime()) > 172800000) {
                  dateChanged = true;
                }
              } else {
                dateChanged = true;
              }
            }
            const isNewCreation = !isManual && currentVal === 0;

            if (Math.abs(currentVal - alloc.amt) > 0.01 || dateChanged || isNewCreation) {
              writeConfirmedManualEntry_(
                targetTab,
                entry.dataIdx + 1,
                slots[entry.slotIdx],
                alloc.amt,
                dateToWrite,
                "Project Direct Cost",
                rowData
              );
              totalUpdates++;
              const client = colClient !== -1 ? rowData[colClient] : clientName || "Unknown";
              const jName = colJobName !== -1 ? rowData[colJobName] : jobName || "Unknown";
              const changes = [];
              if (Math.abs(currentVal - alloc.amt) > 0.01) {
                changes.push(`Amt: £${currentVal.toFixed(2)} -> £${alloc.amt.toFixed(2)}`);
              }
              if (dateChanged) {
                const oldD =
                  currentDateVal instanceof Date ? formatGasDate(currentDateVal, "Europe/London", "dd-MMM") : "Blank";
                const newD = formatGasDate(dateToWrite, "Europe/London", "dd-MMM");
                changes.push(`Date: ${oldD} -> ${newD}`);
              }
              if (isNewCreation && changes.length === 0) changes.push(`Amt: £${alloc.amt.toFixed(2)}`);
              const slotNum = entry.slotIdx + 1;
              if (isNewCreation) {
                localLogs.push(
                  `[${sheetName}] Created Placeholder Gap: Row ${entry.dataIdx + 1}, ${client} | ${jName} (Slot ${slotNum}) - ${changes.join(", ")}`
                );
              } else if (changes.length > 0) {
                localLogs.push(
                  `[${sheetName}] Changed Placeholder Gap: Row ${entry.dataIdx + 1}, ${client} | ${jName} (Slot ${slotNum}) - ${changes.join(", ")}`
                );
              }
            }
          });

          for (let g = allocations.length; g < groupAvailableSlots.length; g++) {
            const ge = groupAvailableSlots[g];
            if (!isPaidSlot_(data[ge.dataIdx], slots[ge.slotIdx]) && isPlaceholderExpenseId_(data[ge.dataIdx][slots[ge.slotIdx].id])) {
              clearConfirmedSlot_(targetTab, ge.dataIdx + 1, slots[ge.slotIdx], data[ge.dataIdx]);
              totalUpdates++;
              const client = colClient !== -1 ? data[ge.dataIdx][colClient] : clientName || "Unknown";
              const jName = colJobName !== -1 ? data[ge.dataIdx][colJobName] : jobName || "Unknown";
              localLogs.push(
                `[${sheetName}] Removed Placeholder Gap: Row ${ge.dataIdx + 1}, ${client} | ${jName} (Slot ${ge.slotIdx + 1}) - Balanced`
              );
            }
          }
        } else {
          projectGroupsNeedingRows.push({
            insertAfter: i + childCount,
            sheetRow: i + 1,
            client: clientName,
            job: jobName,
            vat: colVAT !== -1 ? row[colVAT] : "",
            gapAmount: groupGap,
            date: parentEndDate,
            startDate: parentStartDate,
            latestRealDate: groupLatestRealDate,
          });
        }
      } else {
        parentSlotAnalysis.manualIndices.forEach((idx) => {
          clearConfirmedSlot_(targetTab, i + 1, slots[idx], row);
          totalUpdates++;
          localLogs.push(
            `[${sheetName}] Removed Placeholder Gap: Row ${i + 1}, ${clientName} | ${jobName} (Slot ${idx + 1}) - Balanced`
          );
        });
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseExpenseSlots_(data[i + c]);
          const childClient = colClient !== -1 ? data[i + c][colClient] : clientName;
          const childJob = colJobName !== -1 ? data[i + c][colJobName] : jobName;
          childAnalysis.manualIndices.forEach((idx) => {
            clearConfirmedSlot_(targetTab, i + c + 1, slots[idx], data[i + c]);
            totalUpdates++;
            localLogs.push(
              `[${sheetName}] Removed Placeholder Gap: Row ${i + c + 1}, ${childClient} | ${childJob} (Slot ${idx + 1}) - Balanced`
            );
          });
        }
      }

      totalUpdates += cleanupEmptyTrailingProjectChildRows_(
        targetTab,
        sheetName,
        data,
        i,
        childCount,
        { colClient, colJobName, colVAT, colType, colStart, colRevenue: colDirectCostBudget, colRech: colRechargedBudget },
        null,
        localLogs
      );

      i += 1 + childCount;
      continue;
    }

    // 3. STANDALONE PROJECT
    compactExpenseJobGroup_([i], false);
    let targetCost = !Number.isNaN(rawBudget) ? rawBudget : 0;
    const { realFilled, manualIndices, emptyIndices } = analyseExpenseSlots_(row);
    const sheetRow = i + 1;

    if (isVarRet && sheetName === "Confirmed" && colDirectCostBudget !== -1 && realFilled > targetCost + 0.01) {
      const bumpedCost = Math.round(realFilled * 100) / 100;
      const existingFormula = targetTab.getFormula(sheetRow, colDirectCostBudget + 1);
      if (!existingFormula) {
        const prevCost = targetCost;
        targetTab.setCell(sheetRow, colDirectCostBudget + 1, bumpedCost);
        data[i][colDirectCostBudget] = bumpedCost;
        row[colDirectCostBudget] = bumpedCost;
        targetCost = bumpedCost;
        totalUpdates++;
        localLogs.push(
          `[${sheetName}] Auto-bumped Variable Retainer Direct Costs: Row ${sheetRow}, ${clientName} | ${jobName} (£${prevCost.toFixed(2)} -> £${bumpedCost.toFixed(2)})`
        );
      } else {
        localLogs.push(
          `[${sheetName}] Variable Retainer Direct Costs exceeded forecast on Row ${sheetRow} (${clientName} | ${jobName}) but Col AH contains formula ${existingFormula} — left unchanged.`
        );
      }
    }

    const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
    const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];

    const hasDates =
      rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";
    const gapNeeded = hasDates ? targetCost - realFilled : 0;

    let rowWasUpdated = false;
    let rowCreatedNewGap = false;

    const startDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
    const endDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);

    if (gapNeeded > 0.05) {
      const s1_real = parseMoney(row[slots[0].amt]) > 0 && (isPaidSlot_(row, slots[0]) || !isPlaceholderExpenseId_(row[slots[0].id]));
      const s2_real = parseMoney(row[slots[1].amt]) > 0 && (isPaidSlot_(row, slots[1]) || !isPlaceholderExpenseId_(row[slots[1].id]));
      const s3_real = parseMoney(row[slots[2].amt]) > 0 && (isPaidSlot_(row, slots[2]) || !isPlaceholderExpenseId_(row[slots[2].id]));
      const realExpSlots = [s1_real ? slots[0] : null, s2_real ? slots[1] : null, s3_real ? slots[2] : null].filter(Boolean);
      const xeroCount = realExpSlots.length;
      let latestRealDate = null;
      realExpSlots.forEach((s) => {
        const slotDate = s.date !== -1 ? parseSplitDateVal_(row[s.date]) : null;
        if (slotDate && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
          latestRealDate = slotDate;
        }
      });

      const splitRules = calculateProjectSplit_(
        gapNeeded,
        expenseLogicMode,
        startDate,
        endDate,
        retainerDayVal,
        xeroCount,
        latestRealDate
      );

      const availableSlotsHere = Math.max(0, 3 - xeroCount);
      const currentRules = splitRules.slice(0, availableSlotsHere);
      let overflowAmt = splitRules.slice(availableSlotsHere).reduce((sum, r) => sum + r.amt, 0);
      const rawRuleDates = currentRules.map((rule) =>
        rule.date instanceof Date ? new Date(rule.date) : null
      );
      currentRules.forEach((rule) => {
        if (rule.date instanceof Date && rule.date < todayMidnight) rule.date = new Date(targetSeedDate);
      });

      const availableTargetSlots = [...manualIndices, ...emptyIndices].sort((a, b) => a - b);

      currentRules.forEach((rule, rIdx) => {
        if (rIdx < availableTargetSlots.length) {
          const slotIdx = availableTargetSlots[rIdx];
          const s = slots[slotIdx];
          const currentAmt = parseFloat(row[s.amt]) || 0;
          const currentDate = row[s.date];
          let dateToWrite = rule.date;
          const rawPlannedDate = rawRuleDates[rIdx];
          const isManual = !isPaidSlot_(row, s) && isPlaceholderExpenseId_(row[s.id]);
          const hasValidCurrentDate = currentDate instanceof Date && !Number.isNaN(currentDate.getTime());
          let dateChanged = false;

          if (dateToWrite instanceof Date) {
            if (hasValidCurrentDate) {
              if (isConfTab && isManual && rawPlannedDate && rawPlannedDate < todayMidnight) {
                dateToWrite = currentDate;
                dateChanged = false;
              } else if (!isConfTab && dateToWrite < currentDate) {
                dateChanged = false;
              } else if (Math.abs(dateToWrite.getTime() - currentDate.getTime()) > 172800000) {
                dateChanged = true;
              }
            } else {
              dateChanged = true;
            }
          }

          const isNewCreation = !isManual && currentAmt === 0;

          if (Math.abs(currentAmt - rule.amt) > 0.01 || dateChanged || isNewCreation) {
            writeConfirmedManualEntry_(targetTab, sheetRow, s, rule.amt, dateToWrite, "Project Direct Cost", row);
            rowWasUpdated = true;
            const client = colClient !== -1 ? row[colClient] : "Unknown";
            const changes = [];
            if (Math.abs(currentAmt - rule.amt) > 0.01) {
              changes.push(`Amt: £${currentAmt.toFixed(2)} -> £${rule.amt.toFixed(2)}`);
            }
            if (dateChanged) {
              const oldD =
                currentDate instanceof Date ? formatGasDate(currentDate, "Europe/London", "dd-MMM") : "Blank";
              const newD = formatGasDate(dateToWrite, "Europe/London", "dd-MMM");
              changes.push(`Date: ${oldD} -> ${newD}`);
            }
            if (isNewCreation && changes.length === 0) changes.push(`Amt: £${rule.amt.toFixed(2)}`);
            const slotNum = slotIdx + 1;
            if (isNewCreation) {
              rowCreatedNewGap = true;
              localLogs.push(
                `[${sheetName}] Created Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${slotNum}) - ${changes.join(", ")}`
              );
            } else if (changes.length > 0) {
              localLogs.push(
                `[${sheetName}] Changed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${slotNum}) - ${changes.join(", ")}`
              );
            }
          }
        } else {
          overflowAmt += rule.amt;
        }
      });

      if (overflowAmt > 0.05) {
        const overflowRules = availableTargetSlots.length >= currentRules.length ? splitRules.slice(availableSlotsHere) : null;
        projectGroupsNeedingRows.push({
          insertAfter: i,
          client: clientName,
          job: jobName,
          vat: colVAT !== -1 ? row[colVAT] : "",
          gapAmount: overflowAmt,
          date: endDate,
          startDate,
          latestRealDate,
          overflowRules,
        });
      }

      if (manualIndices.length > currentRules.length) {
        const slotsUsed = Math.min(currentRules.length, availableTargetSlots.length);
        for (let k = slotsUsed; k < manualIndices.length; k++) {
          clearConfirmedSlot_(targetTab, sheetRow, slots[manualIndices[k]]);
          rowWasUpdated = true;
          const client = colClient !== -1 ? row[colClient] : "Unknown";
          localLogs.push(
            `[${sheetName}] Removed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${manualIndices[k] + 1}) - Balanced`
          );
        }
      }
    } else if (manualIndices.length > 0) {
      const client = colClient !== -1 ? row[colClient] : "Unknown";
      manualIndices.forEach((idx) => {
        clearConfirmedSlot_(targetTab, sheetRow, slots[idx]);
        rowWasUpdated = true;
        localLogs.push(
          `[${sheetName}] Removed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${idx + 1}) - Balanced`
        );
      });
    }

    if (rowWasUpdated) totalUpdates++;
    if (rowCreatedNewGap) newGaps++;
    i++;
  }

  // POST-LOOP: Create overflow child rows (Bottom-Up)
  if (projectGroupsNeedingRows.length > 0) {
    projectGroupsNeedingRows.sort((a, b) => b.insertAfter - a.insertAfter);
    projectGroupsNeedingRows.forEach((job) => {
      const liveData = targetTab.getValues();
      let liveLastRow = 0;
      for (let r = liveData.length - 1; r >= 0; r--) {
        if (liveData[r].slice(0, 39).some((c) => c !== "" && c !== null)) {
          liveLastRow = r + 1;
          break;
        }
      }

      const currentMax = targetTab.getMaxRows();
      if (currentMax - (liveLastRow + 1) < 1) targetTab.insertRowsAfter(currentMax, 5);

      const sourceStartRow = liveLastRow + 2;
      targetTab.moveRows(sourceStartRow, 1, job.insertAfter + 2);

      const newChildRow = job.insertAfter + 2;
      const pStart = job.startDate || new Date(nowDate);
      const fourthMonthStart = new Date(pStart.getFullYear(), pStart.getMonth() + 3, retainerDayVal);

      if (colClient !== -1) targetTab.setCell(newChildRow, colClient + 1, sanitizeSheetCell_(job.client));
      if (colJobName !== -1) targetTab.setCell(newChildRow, colJobName + 1, sanitizeSheetCell_(job.job));
      if (colVAT !== -1) targetTab.setCell(newChildRow, colVAT + 1, sanitizeSheetCell_(job.vat));

      const overflowRules =
        Array.isArray(job.overflowRules) && job.overflowRules.length > 0
          ? job.overflowRules
          : calculateProjectSplit_(
            job.gapAmount,
            expenseLogicMode,
            fourthMonthStart,
            job.date,
            retainerDayVal,
            0,
            job.latestRealDate || null
          );
      overflowRules.forEach((rule, idx) => {
        if (idx < 3) {
          const safeRuleDate =
            rule.date instanceof Date && rule.date < todayMidnight ? new Date(targetSeedDate) : rule.date;
          writeConfirmedManualEntry_(targetTab, newChildRow, slots[idx], rule.amt, safeRuleDate, "Project Direct Cost");
        }
      });

      totalUpdates++;
      newGaps++;
      localLogs.push(
        `[${sheetName}] MOVING ROW: Source [${sourceStartRow}] -> Destination [${newChildRow}] for ${job.client} | ${job.job}. (Overflow handling)`
      );
      try {
        targetTab.shiftRowGroupDepth(newChildRow, 1, 1);
        targetTab.unhideRow(newChildRow, 1);
      } catch { }
    });
  }

  return { totalUpdates, newGaps, logs: localLogs };
}

export function evaluateAuditAllOutgoingsGaps_({
  keyInfoTab,
  alertTab,
  outgoingsTab,
  confirmedTab,
  pipelineTab,
  confCalcsTab,
  pipeCalcsTab,
  writeToSheet = false,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return {
      count: 0,
      strictCount: 0,
      logs: ["Error: Audit Expense Gaps - " + e.message],
      hasError: true,
      error: e.message,
    };
  }

  let totalFixesCount = 0;
  let strictGapCount = 0;
  const logDetails = [];

  if (!outgoingsTab) {
    return {
      count: 0,
      strictCount: 0,
      logs: ["Error: Audit Expense Gaps - 'Outgoings' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Outgoings' sheet not found in Client Spreadsheet.",
    };
  }

  // PART 1: OUTGOINGS AUDIT
  {
    const maxRow = outgoingsTab.getLastRow();
    const maxCol = outgoingsTab.getLastColumn();
    const values = maxRow > 0 && maxCol > 0 ? outgoingsTab.getValues(1, 1, maxRow, maxCol) : [];
    const notes = maxRow > 0 && maxCol > 0 ? outgoingsTab.getNotes(1, 1, maxRow, maxCol) : [];
    const headers = values[0] || [];
    let updatesMade = false;
    const changedRowIndices = new Set();

    const today = new Date(nowDate);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const currentPayDateObj = new Date(today.getFullYear(), today.getMonth(), 28);
    const currentPayDateStr = fmtDate_(currentPayDateObj);
    const adjustEstDates = (estDates) => {
      const payDateCheck = new Date(estDates.pay);
      if (!Number.isNaN(payDateCheck.getTime()) && payDateCheck < currentMonthStart) {
        estDates.pay = currentPayDateStr;
      }
      return estDates;
    };

    const colA = values.map((r) => String(r[0]).trim().toLowerCase());
    const startRowIdx = colA.findIndex((v) => v === "contractors" || v.includes("contractors"));
    const endRowIdx = colA.findIndex((v) => v.includes("total contractor cost") || v.includes("total contr. cost"));
    const hasContractorSection = startRowIdx !== -1 && endRowIdx !== -1;
    const isTargetColumn = (c) => (c >= 6 && c <= 17) || (c >= 21 && c <= 32) || (c >= 36 && c <= 47);
    const a112Val = parseFloat(values[111]?.[0]);
    const makingUpCosDisabled = !Number.isFinite(a112Val) || a112Val === 0;

    for (let r = 0; r < maxRow; r++) {
      const rowNameLower = String(values[r]?.[0] || "").trim().toLowerCase();
      const rowMarkerD = String(values[r]?.[3] || "").trim().toUpperCase();
      if (
        r + 1 === 112 ||
        rowMarkerD === "ZERO? -->" ||
        r + 1 === 225 ||
        r + 1 === 226 ||
        rowNameLower === "recharged expenses (forecast)" ||
        rowNameLower === "recharged expenses recovery"
      ) {
        continue;
      }
      const recTiming = String(values[r]?.[2] || "Curr");
      const payTiming = String(values[r]?.[3] || "Curr");
      const inContractorZone = hasContractorSection && r > startRowIdx && r < endRowIdx;

      for (let c = 0; c < maxCol; c++) {
        let note = notes[r]?.[c] || "";
        if (!note && !(inContractorZone && isTargetColumn(c))) continue;

        const rawCellVal = values[r]?.[c];
        const rawStr = String(rawCellVal ?? "").trim();
        const isMakingUpCosRow = r + 1 === 111 || (colA[r] || "").startsWith("making up cos");
        if (makingUpCosDisabled && isMakingUpCosRow && !note && rawStr === "") {
          continue;
        }
        const cellVal = parseFloat(rawCellVal);
        if (
          isCollapsedFormulaCellLocal_(outgoingsTab, r + 1, c + 1, rawCellVal) ||
          (Number.isNaN(cellVal) && rawStr !== "")
        ) {
          logDetails.push(`[Outgoings] Skipped collapsed/error cell at row ${r + 1}, col ${c + 1}`);
          continue;
        }
        const isZero = Number.isNaN(cellVal) || Math.abs(cellVal) < 0.001;
        const contractor = values[r]?.[0] || "Row " + (r + 1);
        const monthStr =
          headers[c] instanceof Date ? formatGasDate(headers[c], "Europe/London", "MMM yyyy") : "Col " + (c + 1);

        // Step 1: Cleanup Zero Values with App ID
        if (isZero && note && note.includes("{App ID:")) {
          const firstDataIdx = note.indexOf("{App ID:");
          notes[r][c] = firstDataIdx > 0 ? note.substring(0, firstDataIdx).trim() : "";
          totalFixesCount++;
          updatesMade = true;
          changedRowIndices.add(r);
          logDetails.push(`[Outgoings] Cleared Zero Value - ${monthStr}, ${contractor}`);
          continue;
        }

        // Step 2: Single Manual Gap Adjuster
        if (
          note &&
          !note.includes("{App ID: UNRECON-GAP") &&
          !note.includes("{App ID: PLACE-GAP") &&
          !note.includes("{App ID: MANUAL-GAP")
        ) {
          const manualMatches = note.match(/\{App ID: (?:PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}/g);
          const realMatches = note.match(/\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}/g);

          if (manualMatches && manualMatches.length === 1 && (!realMatches || realMatches.length === 0)) {
            const amtMatch = note.match(/\{Amt:\s*(.*?)\}/);
            if (amtMatch && amtMatch[1]) {
              const manualAmt = parseFloat(amtMatch[1]) || 0;
              if (Math.abs(cellVal - manualAmt) > 0.01) {
                note = note.replace(/\{Amt:\s*(.*?)\}/, `{Amt: ${cellVal.toFixed(2)}}`);
                notes[r][c] = note;
                totalFixesCount++;
                updatesMade = true;
                changedRowIndices.add(r);
                logDetails.push(
                  `[Outgoings] Adjusted Manual Entry - ${monthStr} row ${r + 1}, ${contractor}: £${manualAmt} -> £${cellVal.toFixed(2)}`
                );
                continue;
              }
            }
          }
        }

        // Step 3: Date & Status Refresh
        if (note && note.includes("{App ID:")) {
          const headerDate = headers[c];
          if (headerDate instanceof Date) {
            let estDates = calculateEstDates_(headerDate, recTiming, payTiming);
            estDates = adjustEstDates(estDates);

            const blockRegex = /(\{App ID: [^}]+\}.*?)(\{Description:)/g;
            const originalNote = note;
            note = note.replace(blockRegex, (match, content, descTag) => {
              const statusMatch = content.match(/\{Status:\s*(.*?)\}/);
              if (statusMatch) {
                const status = statusMatch[1].trim().toLowerCase();
                if (status === "paid" || status === "complete") {
                  return match;
                }
              }

              let newContent = content;
              if (!newContent.includes("{Status:")) {
                newContent = newContent.replace(/(\{Amt:.*?\})/, "$1{Status: }");
              }

              newContent = newContent.replace(/\{Rec date:\s*\}/g, `{Rec date: ${estDates.rec}}`);
              newContent = newContent.replace(/\{Pay date:\s*\}/g, `{Pay date: ${estDates.pay}}`);

              if (!newContent.includes("{Rec date:")) newContent += `{Rec date: ${estDates.rec}}`;
              if (!newContent.includes("{Pay date:")) newContent += `{Pay date: ${estDates.pay}}`;

              return newContent + descTag;
            });
            if (note !== originalNote) {
              notes[r][c] = note;
              totalFixesCount++;
              updatesMade = true;
              changedRowIndices.add(r);
              logDetails.push(`[Outgoings] Refreshed Date/Status - ${monthStr}, ${contractor}`);
            }
          }
        }

        // Step 4: Manual Entry Creation (Contractor)
        if (hasContractorSection && r > startRowIdx && r < endRowIdx && isTargetColumn(c)) {
          if (!isZero && (!note || !note.includes("{App ID:"))) {
            const headerDate = headers[c];
            let dateStr = "UNK";
            let estDates = { rec: "", pay: "" };
            if (headerDate instanceof Date) {
              dateStr = `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}`;
              estDates = calculateEstDates_(headerDate, recTiming, payTiming);
              estDates = adjustEstDates(estDates);
            }
            const fullName = String(values[r]?.[0] || "Row").trim();
            const shortCode = fullName.slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
            const rand = Math.floor(1000 + Math.random() * 9000);
            const manualID = `PLACE-EXP-${dateStr}-${shortCode}-${rand}`;
            note = `{App ID: ${sanitizeOutgoingsNoteField_(manualID)}}{Amt: ${cellVal.toFixed(2)}}{Status: }{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Placeholder Entry - ${sanitizeOutgoingsNoteField_(fullName)}}`;
            notes[r][c] = note;

            totalFixesCount++;
            updatesMade = true;
            changedRowIndices.add(r);
            logDetails.push(`[Outgoings] Created Manual Entry - ${monthStr}, ${fullName}: £${cellVal.toFixed(2)}`);
          }
        }

        // Step 5: Gap Calculation (UNRECON-GAP)
        if (!note || !note.includes("{App ID:")) continue;
        let sumRealApps = 0;
        const amtRegex = /\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}.*?\{Amt:\s*(.*?)\}/g;
        let match;
        while ((match = amtRegex.exec(note)) !== null) {
          const val = parseFloat(match[1]);
          if (!Number.isNaN(val)) sumRealApps += val;
        }
        const manRegex = /\{App ID: (?:PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}.*?\{Amt:\s*(.*?)\}/g;
        while ((match = manRegex.exec(note)) !== null) {
          const val = parseFloat(match[1]);
          if (!Number.isNaN(val)) sumRealApps += val;
        }

        const neededGap = cellVal - sumRealApps;
        const gapIDRegex = /\{App ID: (?:UNRECON-GAP|PLACE-GAP|MANUAL-GAP).*?\}[^\n]*/i;
        const existingGapMatch = note.match(gapIDRegex);
        let existingGapAmt = 0;
        if (existingGapMatch) {
          const amtMatch = existingGapMatch[0].match(/\{Amt:\s*(.*?)\}/);
          if (amtMatch) existingGapAmt = parseFloat(amtMatch[1]) || 0;
        }

        let newNote = note;
        if (Math.abs(neededGap) > 0.01) {
          let gapID = "";
          let estDates = { rec: "", pay: "" };
          let currentMonthStr = "Unknown";
          if (headers[c] instanceof Date) {
            currentMonthStr = formatGasDate(headers[c], "Europe/London", "MMM yyyy");
          }

          if (existingGapMatch) {
            const idMatch = existingGapMatch[0].match(/\{App ID: (.*?)\}/);
            gapID = idMatch ? idMatch[1] : "UNRECON-GAP";
            const headerDate = headers[c];
            if (headerDate instanceof Date) {
              estDates = calculateEstDates_(headerDate, recTiming, payTiming);
              estDates = adjustEstDates(estDates);
            }
            if (Math.abs(neededGap - existingGapAmt) > 0.01) {
              logDetails.push(
                `[Outgoings] Adjusted Gap - ${currentMonthStr} Row ${r + 1}, ${contractor}: £${existingGapAmt.toFixed(2)} -> £${neededGap.toFixed(2)}`
              );
            }
          } else {
            const headerDate = headers[c];
            let dateStr = "UNK";
            if (headerDate instanceof Date) {
              dateStr = `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}`;
              estDates = calculateEstDates_(headerDate, recTiming, payTiming);
              estDates = adjustEstDates(estDates);
            }
            const rowName = String(values[r]?.[0] || "Row").slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
            const rand = Math.floor(1000 + Math.random() * 9000);
            gapID = `UNRECON-GAP-${dateStr}-${rowName}-${rand}`;

            strictGapCount++;
            logDetails.push(
              `[Outgoings] Created Gap - ${currentMonthStr} Row ${r + 1}, ${contractor}: £${neededGap.toFixed(2)} added`
            );
          }

          const gapBlock = `{App ID: ${sanitizeOutgoingsNoteField_(gapID)}}{Amt: ${neededGap.toFixed(2)}}{Status: }{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Manual/Unaccounted balance (Gap)}`;
          if (existingGapMatch) {
            if (Math.abs(neededGap - existingGapAmt) > 0.01) newNote = newNote.replace(gapIDRegex, gapBlock);
          } else {
            newNote += "\n" + gapBlock;
          }
        } else if (Math.abs(neededGap) < 0.01 && existingGapMatch) {
          newNote = newNote.replace(gapIDRegex, "").trim();
          logDetails.push(`[Outgoings] Removed Gap - ${monthStr}, ${contractor}: Balanced`);
          // Verbatim double-increment on balanced gap deletion
          totalFixesCount++;
          updatesMade = true;
          changedRowIndices.add(r);
        }

        if (newNote !== notes[r][c]) {
          notes[r][c] = newNote;
          totalFixesCount++;
          updatesMade = true;
          changedRowIndices.add(r);
        }
      }
    }

    if (updatesMade) {
      if (changedRowIndices.size > 0 && changedRowIndices.size <= 15) {
        for (const r of changedRowIndices) {
          outgoingsTab.setNotes(r + 1, 1, [notes[r]]);
        }
      } else if (maxRow > 0 && maxCol > 0) {
        outgoingsTab.setNotes(1, 1, notes);
      }
    }
  }

  // PART 2 & 3: CONFIRMED & PIPELINE AUDIT
  if (confirmedTab) {
    const result = runExpenseSheetAudit_({
      targetTab: confirmedTab,
      calcsTab: confCalcsTab,
      alertTab,
      sheetName: "Confirmed",
      nowDate,
      pushDays,
    });
    totalFixesCount += result.totalUpdates;
    if (result.logs && result.logs.length > 0) logDetails.push(...result.logs);
  }

  if (pipelineTab) {
    const result = runExpenseSheetAudit_({
      targetTab: pipelineTab,
      calcsTab: pipeCalcsTab,
      alertTab,
      sheetName: "Pipeline",
      nowDate,
      pushDays,
    });
    totalFixesCount += result.totalUpdates;
    if (result.logs && result.logs.length > 0) logDetails.push(...result.logs);
  }

  if (alertTab && writeToSheet) {
    alertTab.setCell(2, 56, strictGapCount, { recordRemote: false }); // BD2
  }

  return { count: totalFixesCount, strictCount: strictGapCount, logs: logDetails };
}

// ============================================================================
// 5. STALE CONFIRMED & OVERDUE OUTGOINGS SWEEPS (`7_Cost_Sync.gs:3963-4276`)
// ============================================================================

export function evaluateUpdateStaleExpensesInConfirmed_({
  alertTab,
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  if (effectivePushDays <= 0) {
    return { count: 0, logs: [] };
  }
  const updateOverdueDaysEnabled =
    String(alertTab ? getTabCellValue_(alertTab, "B47") : "").trim().toLowerCase() === "yes";

  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Overdue Expenses - " + e.message], hasError: true, error: e.message };
  }

  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Overdue Expenses - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }

  const data = confirmedTab.getValues();
  if (data.length < 2) return { count: 0, logs: [] };

  const headers = (data[0] || []).map((h) => String(h).trim().toLowerCase().replace(/\s+/g, " "));
  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const targetDate = new Date(today);
  targetDate.setDate(today.getDate() + effectivePushDays);
  const fmt = (d) => formatGasDate(d, "Europe/London", "dd-MMM-yy");
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM-yy HHmm");

  let updates = 0;
  const logs = [];

  const findCol = (variations) => {
    for (const v of variations) {
      const idx = headers.indexOf(v);
      if (idx !== -1) return idx;
    }
    return -1;
  };

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    for (let slot = 1; slot <= 3; slot++) {
      const statusColIdx = findCol([`dir inv ${slot} status`, `direct inv ${slot} status`]);
      const recDateColIdx = findCol([`direct inv ${slot} rec date`, `dir inv ${slot} rec date`]);
      const daysColIdx = findCol([`dir inv ${slot} days to pay`, `direct inv ${slot} days to pay`]);
      const idColIdx = findCol([`dir inv ${slot} app id`, `direct inv ${slot} app id`]);
      if (statusColIdx === -1 || recDateColIdx === -1 || daysColIdx === -1) continue;

      const statusVal = String(row[statusColIdx]).trim();
      const recDateVal = row[recDateColIdx];
      const daysVal = safeParseDays_(row[daysColIdx]) || 0;

      if (recDateVal instanceof Date && !Number.isNaN(recDateVal.getTime())) {
        const recDate = new Date(recDateVal);
        recDate.setHours(0, 0, 0, 0);

        if (statusVal === "") {
          if (recDate < today) {
            const newRecDate = new Date(targetDate);
            confirmedTab.setCell(i + 1, recDateColIdx + 1, newRecDate);
            const oldNote = confirmedTab.getNote(i + 1, recDateColIdx + 1);
            const noteText = `${timestamp}: Receive date changed from ${fmt(recDate)} to ${fmt(newRecDate)}`;
            confirmedTab.setNote(i + 1, recDateColIdx + 1, oldNote ? `${noteText}\n\n${oldNote}` : noteText);

            const amtColIdx = findCol([
              `direct inv ${slot} amt`,
              `dir inv ${slot} amt`,
              `direct inv ${slot} amount`,
              `dir inv ${slot} amount`,
            ]);
            let amtStr = "";
            if (amtColIdx !== -1) {
              const rawAmt = row[amtColIdx];
              const numAmt =
                typeof rawAmt === "number" ? rawAmt : parseFloat(String(rawAmt || "").replace(/[^0-9.-]+/g, "")) || 0;
              if (numAmt > 0) {
                amtStr = `£${numAmt.toLocaleString("en-GB", {
                  minimumFractionDigits: numAmt % 1 === 0 ? 0 : 2,
                  maximumFractionDigits: 2,
                })} - `;
              }
            }

            const client = row[headers.indexOf("client")] || "Unknown";
            const job = row[headers.indexOf("job name")] || "Unknown";
            const appIdVal = idColIdx !== -1 ? row[idColIdx] : "";
            const isAutoPlaceholder = isPlaceholderExpenseId_(appIdVal);

            logs.push(
              isAutoPlaceholder
                ? `[Confirmed] Auto-Placeholder Expense - Row ${i + 1}, ${client} | ${job}, Slot ${slot}: ${amtStr}Date moved ${fmt(recDate)} -> ${fmt(newRecDate)}`
                : `[Confirmed] Row ${i + 1}, ${client} | ${job}, Slot ${slot}: ${amtStr}Rec Date updated ${fmt(recDate)} -> ${fmt(newRecDate)}`
            );
            updates++;
          }
        } else if (
          updateOverdueDaysEnabled &&
          (statusVal === "Received" || statusVal.toLowerCase() === "part-paid (balance)")
        ) {
          const payDate = new Date(recDate);
          payDate.setDate(recDate.getDate() + daysVal);
          payDate.setHours(0, 0, 0, 0);

          if (payDate < today) {
            const newDays = Math.max(1, Math.round((targetDate.getTime() - recDate.getTime()) / 86400000));
            if (newDays !== daysVal) {
              confirmedTab.setCell(i + 1, daysColIdx + 1, newDays);
              const oldNote = confirmedTab.getNote(i + 1, daysColIdx + 1);
              const noteText = `${timestamp}: Days to pay updated to ${newDays} (Pay date moved from ${fmt(payDate)} to ${fmt(targetDate)})`;
              confirmedTab.setNote(i + 1, daysColIdx + 1, oldNote ? `${noteText}\n\n${oldNote}` : noteText);

              const client = row[headers.indexOf("client")] || "Unknown";
              const job = row[headers.indexOf("job name")] || "Unknown";

              logs.push(`[Confirmed] Row ${i + 1}, ${client} | ${job}, Slot ${slot}: Days updated ${daysVal} -> ${newDays}`);
              updates++;
            }
          }
        }
      }
    }
  }

  return { count: updates, logs };
}

export function evaluateUpdateOverdueExpensesInOutgoings_({
  keyInfoTab,
  outgoingsTab,
  nowDate = new Date(),
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Overdue Expenses - " + e.message], hasError: true, error: e.message };
  }

  if (!outgoingsTab) {
    return {
      count: 0,
      logs: ["Error: Overdue Expenses - 'Outgoings' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Outgoings' sheet not found in Client Spreadsheet.",
    };
  }

  const today = new Date(nowDate);
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const currentPayCutoff = 20;
  const currentPayDay = 28;
  const currentPayDateObj =
    today.getDate() > currentPayCutoff
      ? new Date(today.getFullYear(), today.getMonth() + 1, currentPayDay)
      : new Date(today.getFullYear(), today.getMonth(), currentPayDay);
  const currentPayDateStr = fmtDate_(currentPayDateObj);

  const values = outgoingsTab.getValues();
  const maxRows = values.length;
  const maxCols = values.reduce((m, r) => Math.max(m, r?.length || 0), 0);
  const notes = maxRows > 0 && maxCols > 0 ? outgoingsTab.getNotes(1, 1, maxRows, maxCols) : [];
  const headers = values[0] || [];
  let updates = 0;
  const logs = [];

  for (let r = 0; r < notes.length; r++) {
    const rowNameLower = String(values[r]?.[0] || "").trim().toLowerCase();
    if (
      r + 1 === 225 ||
      r + 1 === 226 ||
      rowNameLower === "recharged expenses (forecast)" ||
      rowNameLower === "recharged expenses recovery"
    ) {
      continue;
    }
    const recTiming = String(values[r]?.[2] || "Curr");
    const payTiming = String(values[r]?.[3] || "Curr");

    for (let c = 0; c < notes[r].length; c++) {
      const note = notes[r][c];
      if (
        note &&
        (note.includes("{App ID:") ||
          note.includes("PLACE-EXP") ||
          note.includes("MANUAL-EXP") ||
          note.includes("MANUAL-ENTRY") ||
          note.includes("UNRECON-GAP") ||
          note.includes("PLACE-GAP") ||
          note.includes("MANUAL-GAP") ||
          note.includes("Part-paid (balance)"))
      ) {
        const headerDate = headers[c];
        if (headerDate instanceof Date) {
          const firstDataIdx = note.indexOf("{App ID:");
          let topAuditText = "";
          let bottomDataText = note;
          if (firstDataIdx !== -1) {
            topAuditText = note.substring(0, firstDataIdx).trim();
            bottomDataText = note.substring(firstDataIdx).trim();
          }

          const rawBlocks = bottomDataText
            .split(/(?=\{App ID:)/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          let cellChanged = false;
          const cellLogs = [];

          const rawCellVal = values[r]?.[c];
          const cellVal = parseFloat(rawCellVal);
          if (
            isCollapsedFormulaCellLocal_(outgoingsTab, r + 1, c + 1, rawCellVal) ||
            (Number.isNaN(cellVal) && String(rawCellVal ?? "").trim() !== "")
          ) {
            continue;
          }
          const isZeroCell = Number.isNaN(cellVal) || Math.abs(cellVal) < 0.001;
          if (isZeroCell) {
            const hasNonPlaceholderOrPaid = rawBlocks.some((blk) => {
              const isPl =
                blk.includes("PLACE-EXP") ||
                blk.includes("MANUAL-EXP") ||
                blk.includes("MANUAL-ENTRY") ||
                blk.includes("UNRECON-GAP") ||
                blk.includes("PLACE-GAP") ||
                blk.includes("MANUAL-GAP");
              if (!isPl) return true;
              const stM = blk.match(/\{Status:\s*(.*?)\}/i);
              const st = stM ? stM[1].trim().toLowerCase() : "";
              return st === "paid" || st === "complete";
            });
            if (!hasNonPlaceholderOrPaid) {
              notes[r][c] = topAuditText || "";
              updates++;
            }
            continue;
          }

          const contractor = values[r]?.[0] || "Unknown";
          const monthStr = formatGasDate(headerDate, "Europe/London", "MMM yy");

          for (let b = 0; b < rawBlocks.length; b++) {
            let block = rawBlocks[b];
            const isPlaceholder =
              block.includes("PLACE-EXP") ||
              block.includes("MANUAL-EXP") ||
              block.includes("MANUAL-ENTRY") ||
              block.includes("UNRECON-GAP") ||
              block.includes("PLACE-GAP") ||
              block.includes("MANUAL-GAP");

            const statusMatch = block.match(/\{Status:\s*(.*?)\}/i);
            if (statusMatch) {
              const status = statusMatch[1].trim().toLowerCase();
              if (
                status === "paid" ||
                status === "complete" ||
                status === "part-paid (paid)" ||
                status === "void" ||
                status === "deleted" ||
                status === "cancelled"
              ) {
                continue;
              }
            }

            let oldRec = "UNK";
            let oldPay = "UNK";
            const recMatch = block.match(/\{Rec date:\s*(.*?)\}/i);
            if (recMatch) oldRec = recMatch[1].trim();
            const payMatch = block.match(/\{Pay date:\s*(.*?)\}/i);
            if (payMatch) oldPay = payMatch[1].trim();

            let blockAmt = 0;
            const amtMatch = block.match(/\{Amt:\s*(.*?)\}/i);
            if (amtMatch && amtMatch[1]) {
              blockAmt = parseFloat(amtMatch[1].replace(/[^0-9.-]+/g, "")) || 0;
            }
            if (!blockAmt && typeof values[r]?.[c] === "number") {
              blockAmt = values[r][c];
            }

            const est = calculateEstDates_(headerDate, recTiming, payTiming);

            const existingPayDate = parseDateSafe_(oldPay) || new Date(oldPay);
            if (!Number.isNaN(existingPayDate.getTime()) && existingPayDate < currentMonthStart) {
              est.pay = currentPayDateStr;
            } else if (oldPay !== "UNK" && oldPay !== "") {
              est.pay = oldPay;
            }

            if (!isPlaceholder) {
              if (oldRec !== "UNK" && oldRec !== "") {
                est.rec = oldRec;
              }
            } else {
              const existingRecDate = parseDateSafe_(oldRec) || new Date(oldRec);
              if (!Number.isNaN(existingRecDate.getTime()) && existingRecDate >= currentMonthStart) {
                est.rec = oldRec;
              }
            }

            let blockModified = false;
            const changes = [];

            if (est.rec && est.rec !== oldRec) {
              if (oldRec !== "UNK" && oldRec !== "") changes.push(`Rec: ${oldRec}->${est.rec}`);
              block = block.replace(/\{Rec date:.*?\}/i, `{Rec date: ${est.rec}}`);
              blockModified = true;
            }
            if (est.pay && est.pay !== oldPay) {
              if (oldPay !== "UNK" && oldPay !== "") changes.push(`Pay: ${oldPay}->${est.pay}`);
              block = block.replace(/\{Pay date:.*?\}/i, `{Pay date: ${est.pay}}`);
              blockModified = true;
            }

            if (blockModified) {
              rawBlocks[b] = block;
              cellChanged = true;

              if (changes.length > 0) {
                let amtStr = "";
                if (blockAmt > 0) {
                  amtStr = `£${blockAmt.toLocaleString("en-GB", {
                    minimumFractionDigits: blockAmt % 1 === 0 ? 0 : 2,
                    maximumFractionDigits: 2,
                  })} - `;
                }
                const changeStr = changes.join(", ");
                const changePart = changeStr ? ` - ${changeStr}` : "";
                cellLogs.push(
                  `[Outgoings] ${monthStr} - ${contractor} (Row ${r + 1}): ${amtStr}Updated stale placeholder date${changePart}`
                );
              }
            }
          }

          if (cellChanged) {
            const newBottomText = rawBlocks.join("\n\n");
            const finalNote =
              topAuditText && newBottomText ? `${topAuditText}\n\n${newBottomText}` : topAuditText || newBottomText;
            notes[r][c] = finalNote;
            updates++;
            cellLogs.forEach((l) => logs.push(l));
          }
        }
      }
    }
  }

  if (updates > 0 && maxRows > 0 && maxCols > 0) {
    outgoingsTab.setNotes(1, 1, notes);
  }
  return { count: updates, logs };
}

// ============================================================================
// 6. PROCESS PART-PAID EXPENSES (`7_Cost_Sync.gs:6375-6968`)
// ============================================================================

