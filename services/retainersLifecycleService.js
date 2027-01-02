import { withRetry, extractSheetIdFromUrl, sanitizeFormulaInput } from "./sheetsClient.js";
import { resolveZeroSafeDaysToPay, resolveZeroSafeDaysString } from "../utils/daysToPayHelpers.js";
import { normalizeEditableClientName } from "../utils/noClientNameHelpers.js";
import { getToleranceValues, checkAllGASLocks } from "./sharedHelpers.js";
import { logPmaActivity } from "./pmaLogger.js";
import { resolveClientNameBySheetId, getAllClients, resolveMasterSheetIdForClient_ } from "./workspaces.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  formatInvoiceRefForSheet,
  formatTextForSheetUserEntered,
  stripSheetTextEscape,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  formatJobEndDateDisplay,
  isJobCostingStyle,
  getJobCostingRowFormulasLetterMap,
  buildJobRowClearAndRestorePlan,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  formatVarRetainerMonthJobName,
  evaluateVariableRetainerConversionEligibility,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  isContiguousJobChildRow,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers.js";
import { getSessionUser } from "./authService.js";
import { memoryCache } from "./cacheService.js";
import { resolveAssignedAlertsInMemoryAndCache } from "./alertState.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { buildBlankPoolRowMoveRequest } from "./sheetBridge/sheetBridgeStructuralRowPool.js";
import { resolveAuthoritativeJobAnchor } from "./relationalJobsService.js";
import { getExternalSheetLinksMapForClient, getJobExternalSheetLinks } from "./externalSheetLinksService.js";
import {
  formulaRefsExternalOrCustomTab_,
  isOverridableJobCostingDefaultFormula_,
  buildFormulaOverrideWarningResponse,
} from "./formulaOverrideHelper.js";
import { deleteJobDirect, deleteVariableRetainerSeriesDirect } from "./relationalWorkspaceService.js";
import {
  createFixedRetainerJobDirect,
  computeRetainerAlertResolutionDirect,
  computeRetainerSplitInvoicePreviewDirect,
  applyRetainerSplitInvoiceDirect,
  createVariableRetainerSeriesDirect,
  updateVariableRetainerBaseDirect,
  updateVariableRetainerMonthDirect,
  saveVariableRetainerSeriesDirect,
  convertJobToVariableRetainerDirect,
} from "./relationalRetainersService.js";
import {
  flushAndInvalidateRetainerCache_,
  resolveRetainerAnchor_,
  resolveRetainerParentRow_,
  retDetectIntervalMonths,
  retDetectInvoiceTimingOffset_,
  retFindTrueLastRow,
  retFindVariableRetainerSeries,
  retFmtDate,
  retParseMoney,
  retParseSheetDate,
  retRowHasRealData,
} from "./retainersCore.js";
import { buildRetainerChildRowsWritePlan, groupAndCollapseRetainerChildRows_ } from "./retainersFixedService.js";

export async function createVariableRetainerSeries_(sheets, params = {}) {
  const {
    clientSheetId,
    masterSheetId,
    clientName = "",
    client = "",
    jobName = "",
    projectCode = "",
    leadSource = "",
    productLine = "",
    baseRevenue = 0,
    baseDirectCosts = 0,
    vat = "Yes",
    startDate,
    endDate,
    noEndDate = false,
    invoiceSendDay = null,
    initialInvoices = [],
    initialExpenses = [],
    setDateConf = true,
    initialActualsMonthYm = null,
    dateConfirmedOverride = "",
    initialRechargedExpenses = 0,
  } = params;

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const start = retParseSheetDate(startDate);
  const hasExplicitEnd = Boolean(endDate && !noEndDate && !isNoEndDateSentinel(endDate));
  const end = hasExplicitEnd ? retParseSheetDate(endDate) : new Date(2050, 11, 31);
  if (!sheetIdClean || !client || !jobName || !start || (hasExplicitEnd && !end) || end < start) {
    return { success: false, error: "Invalid variable retainer parameters or date range" };
  }
  const formattedEnd = retFmtDate(end);
  const revNum = Math.round((parseFloat(String(baseRevenue ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const dcNum = Math.round((parseFloat(String(baseDirectCosts ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  if (revNum <= 0) {
    return { success: false, error: "Base monthly revenue must be greater than zero" };
  }

  const directVar = await createVariableRetainerSeriesDirect(params);
  if (directVar?.handled) {
    if (directVar.success) {
      memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
      await flushAndInvalidateRetainerCache_(
        sheets,
        sheetIdClean,
        masterSheetId || directVar.masterSheetId,
        ["retainers", "jobs", "invoices", "outgoings", "cash", "views"],
        directVar.clientName || clientName || ""
      ).catch(() => { });
    }
    const { handled: _h, ...varPayload } = directVar;
    return varPayload;
  }

  const resolvedMasterId =
    (masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null) ||
    (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, clientName));

  const [metaResp, freshResp, tolerance] = await Promise.all([
    withRetry(() =>
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
      })
    ),
    withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "FORMULA",
      })
    ),
    getToleranceValues(sheets, resolvedMasterId || sheetIdClean),
  ]);

  const rows = freshResp.data?.values || [];
  const confirmedSheet = (metaResp.data?.sheets || []).find(s => s.properties?.title === "Confirmed");
  if (!confirmedSheet) return { success: false, error: "Confirmed tab not found" };
  const gridSheetId = confirmedSheet.properties.sheetId;
  const currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
  const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });

  const b51Day = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
  const parsedDay = parseInt(invoiceSendDay, 10);
  const sendDay = !isNaN(parsedDay) && parsedDay >= 1 && parsedDay <= 31 ? parsedDay : b51Day;
  const parsedDefDays = parseInt(String(tolerance?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
  const defaultDaysToPay = !isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;
  const expDay = parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? parseInt(tolerance.retainerExpenseDay, 10) : 28;

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
  const endMonthVal = end.getFullYear() * 12 + end.getMonth();
  const startMonthVal = start.getFullYear() * 12 + start.getMonth();

  let actualMonthVal = null;
  if (initialActualsMonthYm && /^\d{4}-\d{2}$/.test(String(initialActualsMonthYm).trim())) {
    const [ay, am] = String(initialActualsMonthYm).trim().split("-").map(Number);
    if (ay >= 1900 && am >= 1 && am <= 12) {
      actualMonthVal = ay * 12 + (am - 1);
    }
  }
  if (actualMonthVal !== null && hasExplicitEnd && actualMonthVal > endMonthVal) {
    return {
      success: false,
      error: "End date cannot be earlier than the month with existing assigned invoices or expenses.",
    };
  }

  let pastCount = 0;
  for (let mVal = startMonthVal; mVal <= Math.min(currentMonthVal, endMonthVal); mVal++) {
    pastCount++;
  }
  let targetCount = pastCount + 18;
  if (actualMonthVal !== null && actualMonthVal > startMonthVal + targetCount - 1 && actualMonthVal <= endMonthVal) {
    targetCount = Math.max(targetCount, Math.min(60, actualMonthVal - startMonthVal + 1));
  }
  const monthEntries = [];
  for (let idx = 0; idx < targetCount; idx++) {
    const mVal = startMonthVal + idx;
    if (mVal > endMonthVal) break;
    const yr = Math.floor(mVal / 12);
    const mo = ((mVal % 12) + 12) % 12;
    monthEntries.push({
      mStart: new Date(yr, mo, 1),
      mEnd: new Date(yr, mo + 1, 0),
    });
  }

  if (monthEntries.length === 0) {
    return { success: false, error: "No months generated in variable retainer date range" };
  }

  let targetActualIdx = 0;
  if (actualMonthVal !== null) {
    const foundIdx = monthEntries.findIndex(
      (me) => me.mStart.getFullYear() * 12 + me.mStart.getMonth() === actualMonthVal
    );
    targetActualIdx = foundIdx >= 0 ? foundIdx : 0;
  }

  const cleanSeries = String(jobName || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
  const aeTag = formatVariableRetainerTag({
    seriesName: cleanSeries,
    baseRev: revNum,
    baseDC: dcNum,
    endDate: formattedEnd,
    noEndDate: Boolean(noEndDate || isNoEndDateSentinel(formattedEnd)),
    sendDay,
  });
  const todayStr = retFmtDate(today);
  const effectiveDateConf =
    dateConfirmedOverride && String(dateConfirmedOverride).trim()
      ? String(dateConfirmedOverride).trim()
      : (setDateConf ? todayStr : "");
  const vatClean = sanitizeFormulaInput(vat || "Yes");

  const initInvs = Array.isArray(initialInvoices) ? initialInvoices.slice(0, 150) : [];
  const initExps = Array.isArray(initialExpenses) ? initialExpenses.slice(0, 150) : [];

  let targetRowRev = revNum;
  let targetOverrideRev = false;
  if (initInvs.length > 0) {
    const realFee = initInvs.reduce((acc, inv) => {
      const ref = String(inv.ref || inv.invoiceNo || "").trim();
      const st = String(inv.status || "").trim().toLowerCase();
      if ((ref && !isPlaceholderInvoice(ref, st)) || st.includes("sent") || st.includes("paid")) {
        const amt = parseFloat(String(inv.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
        const rech = parseFloat(String(inv.ofWhichRechgd || "0").replace(/[£$€,\s]/g, "")) || 0;
        return acc + Math.max(0, amt - rech);
      }
      return acc;
    }, 0);
    if (realFee > 0) {
      targetRowRev = Math.round(realFee * 100) / 100;
      targetOverrideRev = Math.abs(targetRowRev - revNum) > 0.005;
    }
  }

  let targetRowDc = dcNum;
  let targetOverrideDc = false;
  const targetExpWriteList = [...initExps];
  if (initExps.length > 0) {
    const realBillsTotal =
      Math.round(
        initExps.reduce((acc, exp) => {
          const id = String(exp.appId || exp.transactionId || "").trim();
          const desc = String(exp.desc || exp.description || "").trim();
          const st = String(exp.status || "").trim().toLowerCase();
          const amt = parseFloat(String(exp.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (
            amt > 0 &&
            ((id && !isPlaceholderExpense(id, desc, st)) || st === "paid" || st === "received" || st.includes("part-paid"))
          ) {
            return acc + amt;
          }
          return acc;
        }, 0) * 100
      ) / 100;
    targetRowDc = realBillsTotal > dcNum + 0.01 ? realBillsTotal : dcNum;
    targetOverrideDc = Math.abs(targetRowDc - dcNum) > 0.005;
    if (targetRowDc - realBillsTotal > 0.05) {
      const tmStart = monthEntries[targetActualIdx].mStart;
      const tmEnd = monthEntries[targetActualIdx].mEnd;
      const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][tmStart.getMonth()];
      const yShort = String(tmStart.getFullYear()).slice(-2);
      const rand4 = Math.floor(1000 + Math.random() * 9000);
      const expD = retFmtDate(new Date(tmStart.getFullYear(), tmStart.getMonth(), Math.min(expDay, tmEnd.getDate())));
      targetExpWriteList.push({
        desc: "Placeholder - Direct cost",
        description: "Placeholder - Direct cost",
        amount: Math.round((targetRowDc - realBillsTotal) * 100) / 100,
        vat: vatClean,
        recDate: expD,
        date: expD,
        days: defaultDaysToPay,
        daysToPay: defaultDaysToPay,
        status: "",
        appId: `PLACE-EXP-${mShort}-${yShort}-${rand4}`,
        transactionId: `PLACE-EXP-${mShort}-${yShort}-${rand4}`,
      });
    }
  }

  const overflowCount = Math.max(
    0,
    Math.ceil(initInvs.length / 3) - 1,
    Math.ceil(targetExpWriteList.length / 3) - 1
  );
  const totalPhysicalRowsNeeded = monthEntries.length + overflowCount;

  const trueLastRow = await retFindTrueLastRow(sheets, sheetIdClean, rows);
  if (currentMaxRows - (trueLastRow + 1) < totalPhysicalRowsNeeded) {
    const toAdd = totalPhysicalRowsNeeded - (currentMaxRows - (trueLastRow + 1)) + 5;
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          requests: [{
            insertDimension: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + toAdd },
              inheritFromBefore: true,
            },
          }],
        },
        _skipFormulaRecompute: true,
      })
    );
  }

  const rechValNum = Math.max(0, Math.round((parseFloat(String(initialRechargedExpenses ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
  const createdRowNums = [];
  const allWriteData = [];
  const createdRowsForUi = [];
  let nextRowNum = trueLastRow + 1;

  for (let idx = 0; idx < monthEntries.length; idx++) {
    const isTargetActualMonth = idx === targetActualIdx;
    const monthOverflow = isTargetActualMonth ? overflowCount : 0;
    const rowNum = nextRowNum;
    nextRowNum += 1 + monthOverflow;
    createdRowNums.push(rowNum);
    const { mStart, mEnd } = monthEntries[idx];
    const mJobName = formatVarRetainerMonthJobName(cleanSeries, mStart);
    const mStartStr = retFmtDate(mStart);
    const mEndStr = retFmtDate(mEnd);
    const maxDim = mEnd.getDate();
    const invDateStr = retFmtDate(new Date(mStart.getFullYear(), mStart.getMonth(), Math.min(sendDay, maxDim)));
    const expDateStr = retFmtDate(new Date(mStart.getFullYear(), mStart.getMonth(), Math.min(expDay, maxDim)));

    const rowRev = isTargetActualMonth ? targetRowRev : revNum;
    const rowDc = isTargetActualMonth ? targetRowDc : dcNum;
    const invWriteList = isTargetActualMonth && initInvs.length > 0 ? initInvs : [];
    const rowRech = isTargetActualMonth && rechValNum > 0 ? rechValNum : 0;
    const rowAeTag =
      isTargetActualMonth && (targetOverrideRev || targetOverrideDc)
        ? formatVariableRetainerTag({
            seriesName: cleanSeries,
            baseRev: revNum,
            baseDC: dcNum,
            endDate: formattedEnd,
            noEndDate: Boolean(noEndDate || isNoEndDateSentinel(formattedEnd)),
            sendDay,
            overrideRev: targetOverrideRev,
            overrideDc: targetOverrideDc,
          })
        : aeTag;

    allWriteData.push(
      { range: `Confirmed!A${rowNum}`, values: [[sanitizeFormulaInput(client)]] },
      { range: `Confirmed!B${rowNum}`, values: [[sanitizeFormulaInput(mJobName)]] },
      ...(projectCode ? [{ range: `Confirmed!C${rowNum}`, values: [[sanitizeFormulaInput(projectCode)]] }] : []),
      ...(effectiveDateConf ? [{ range: `Confirmed!D${rowNum}`, values: [[effectiveDateConf]] }] : []),
      ...(leadSource ? [{ range: `Confirmed!E${rowNum}`, values: [[sanitizeFormulaInput(leadSource)]] }] : []),
      ...(rowRech > 0 ? [{ range: `Confirmed!R${rowNum}`, values: [[rowRech]] }] : []),
      { range: `Confirmed!AE${rowNum}`, values: [[rowAeTag]] },
      { range: `Confirmed!AI${rowNum}`, values: [[vatClean]] },
      { range: `Confirmed!AJ${rowNum}`, values: [["Retainer"]] },
      ...(productLine ? [{ range: `Confirmed!AK${rowNum}`, values: [[sanitizeFormulaInput(productLine)]] }] : []),
    );

    if (isJobCosting) {
      allWriteData.push(
        { range: `Confirmed!AG${rowNum}`, values: [[rowRev]] },
        { range: `Confirmed!AL${rowNum}`, values: [[mStartStr]] },
        { range: `Confirmed!AM${rowNum}`, values: [[mEndStr]] },
        ...(rowDc > 0 ? [{ range: `Confirmed!K${rowNum}`, values: [[rowDc]] }] : []),
      );
      const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rowNum, { hasExplicitContractorCosts: rowDc > 0 });
      for (const [fCol, fStr] of Object.entries(jcMap)) {
        allWriteData.push({ range: `Confirmed!${fCol}${rowNum}`, values: [[fStr]] });
      }
    } else {
      allWriteData.push(
        { range: `Confirmed!AG${rowNum}`, values: [[rowRev]] },
        { range: `Confirmed!AH${rowNum}`, values: [[rowDc]] },
        { range: `Confirmed!AL${rowNum}`, values: [[mStartStr]] },
        { range: `Confirmed!AM${rowNum}`, values: [[mEndStr]] },
      );
    }

    for (let off = 1; off <= monthOverflow; off++) {
      const ovRow = rowNum + off;
      allWriteData.push(
        { range: `Confirmed!A${ovRow}:B${ovRow}`, values: [[sanitizeFormulaInput(client), sanitizeFormulaInput(mJobName)]] },
        { range: `Confirmed!AI${ovRow}`, values: [[vatClean]] },
      );
    }

    const rowInvoiceSlotsUi = [];
    if (invWriteList.length > 0) {
      invWriteList.forEach((inv, sIdx) => {
        const sNum = sIdx + 1;
        const targetRow = rowNum + Math.floor(sIdx / 3);
        const modSlot = (sIdx % 3) + 1;
        const startCol = modSlot === 1 ? "AP" : modSlot === 2 ? "AW" : "BD";
        const endCol = modSlot === 1 ? "AV" : modSlot === 2 ? "BC" : "BJ";
        const amt = parseFloat(String(inv.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
        const ref = formatInvoiceRefForSheet(inv.ref || inv.invoiceNo || "");
        const sDate = inv.sentDate || inv.sendDate || invDateStr;
        const dPay = inv.daysToPay ?? inv.days ?? defaultDaysToPay;
        const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status || "") || "");
        const rech = parseFloat(String(inv.ofWhichRechgd || "0").replace(/[£$€,\s]/g, "")) || 0;
        const cm = rech > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
        allWriteData.push({
          range: `Confirmed!${startCol}${targetRow}:${endCol}${targetRow}`,
          values: [[amt, ref, sDate, dPay, st, rech > 0 ? rech : "", cm]],
        });
        rowInvoiceSlotsUi.push({ slotNum: sNum, amount: String(amt), ref: stripSheetTextEscape(ref), sentDate: String(sDate), daysToPay: String(dPay), status: st, highlighted: false, note: "" });
      });
    } else {
      allWriteData.push({
        range: `Confirmed!AP${rowNum}:AT${rowNum}`,
        values: [[rowRev, "", invDateStr, defaultDaysToPay, ""]],
      });
      rowInvoiceSlotsUi.push({ slotNum: 1, amount: String(rowRev), ref: "", sentDate: invDateStr, daysToPay: String(defaultDaysToPay), status: "", highlighted: false, note: "" });
    }
    while (rowInvoiceSlotsUi.length < 3) {
      rowInvoiceSlotsUi.push({ slotNum: rowInvoiceSlotsUi.length + 1, amount: "", ref: "", sentDate: "", daysToPay: "", status: "", highlighted: false, note: "" });
    }

    const rowExpenseSlotsUi = [];
    if (isTargetActualMonth && targetExpWriteList.length > 0) {
      targetExpWriteList.forEach((exp, sIdx) => {
        const sNum = sIdx + 1;
        const targetRow = rowNum + Math.floor(sIdx / 3);
        const modSlot = (sIdx % 3) + 1;
        const sCol = modSlot === 1 ? "BX" : modSlot === 2 ? "CE" : "CL";
        const eCol = modSlot === 1 ? "CD" : modSlot === 2 ? "CK" : "CR";
        const amt = parseFloat(String(exp.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
        const desc = sanitizeFormulaInput(exp.desc || exp.description || "");
        const eVat = sanitizeFormulaInput(exp.vat || vatClean);
        const eDate = exp.recDate || exp.date || expDateStr;
        const eDays = exp.days ?? exp.daysToPay ?? defaultDaysToPay;
        const eSt = sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status || "") || "");
        const eId = sanitizeFormulaInput(exp.appId || exp.transactionId || "");
        allWriteData.push({
          range: `Confirmed!${sCol}${targetRow}:${eCol}${targetRow}`,
          values: [[formatTextForSheetUserEntered(desc), amt, formatTextForSheetUserEntered(eVat), eDate, eDays, formatTextForSheetUserEntered(eSt), formatTextForSheetUserEntered(eId)]],
        });
        rowExpenseSlotsUi.push({ slotNum: sNum, description: desc, amount: String(amt), vat: eVat, date: String(eDate), daysToPay: String(eDays), status: eSt, transactionId: eId, highlighted: false, note: "" });
      });
    } else if (rowDc > 0) {
      const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mStart.getMonth()];
      const yShort = String(mStart.getFullYear()).slice(-2);
      const rand4 = Math.floor(1000 + Math.random() * 9000);
      const phId = `PLACE-EXP-${mShort}-${yShort}-${rand4}`;
      allWriteData.push({
        range: `Confirmed!BX${rowNum}:CD${rowNum}`,
        values: [["Placeholder - Direct cost", rowDc, vatClean, expDateStr, defaultDaysToPay, "", phId]],
      });
      rowExpenseSlotsUi.push({ slotNum: 1, description: "Placeholder - Direct cost", amount: String(rowDc), vat: vatClean, date: expDateStr, daysToPay: String(defaultDaysToPay), status: "", transactionId: phId, highlighted: false, note: "" });
    }
    while (rowExpenseSlotsUi.length < 3) {
      rowExpenseSlotsUi.push({ slotNum: rowExpenseSlotsUi.length + 1, description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: "", highlighted: false, note: "" });
    }

    createdRowsForUi.push({
      rowNum,
      isParent: true,
      tabName: "Confirmed",
      isJobCosting,
      note: "",
      client: String(client),
      jobName: mJobName,
      projectCode: String(projectCode || ""),
      dateConf: effectiveDateConf,
      leadSrc: String(leadSource || ""),
      unevenSplit: rowAeTag,
      revenue: `£${rowRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      directCosts: `£${rowDc.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      vat: String(vat || "Yes"),
      projectRetainer: "Retainer",
      prodLine: String(productLine || ""),
      startDate: mStartStr,
      endDate: mEndStr,
      likelihood: "100%",
      copiedToConf: null,
      invoiceSlots: rowInvoiceSlotsUi,
      expenseSlots: rowExpenseSlotsUi,
    });
  }

  await withRetry(() =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      _skipFormulaRecompute: true,
      requestBody: { valueInputOption: "USER_ENTERED", data: allWriteData },
    })
  );

  memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
  await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, resolvedMasterId, ["retainers", "jobs", "invoices", "outgoings", "cash", "views"]).catch(() => { });

  return {
    success: true,
    isVariableRetainer: true,
    seriesName: cleanSeries,
    firstRowNum: createdRowNums[0],
    lastRowNum: createdRowNums[createdRowNums.length - 1],
    targetActualRowNum: createdRowNums[targetActualIdx] || createdRowNums[0],
    createdRowNums,
    monthCount: createdRowNums.length,
    createdRowsForUi,
    formattedEnd,
  };
}

export async function handleCreateRetainerJob(req, res, sheets) {
  const {
    clientSheetId, masterSheetId, client, jobName, monthlyRevenue, monthlyDirectCosts,
    vat, startDate, endDate, noEndDate, invoiceFrequency = "monthly", invoiceSendDay,
    retainerMode = "fixed",
  } = req.body;
  if (!clientSheetId || !client || !jobName || !monthlyRevenue || !startDate) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;

    if (String(retainerMode || "").toLowerCase() === "variable") {
      let sendDay = null;
      if (invoiceSendDay !== undefined && invoiceSendDay !== null && String(invoiceSendDay).trim() !== "") {
        sendDay = parseInt(invoiceSendDay, 10);
        if (isNaN(sendDay) || sendDay < 1 || sendDay > 31) {
          return res.status(400).json({ success: false, error: "Invalid invoice send day" });
        }
      }
      const varRes = await createVariableRetainerSeries_(sheets, {
        clientSheetId: sheetIdClean,
        masterSheetId,
        clientName: req.body.clientName || "",
        client,
        jobName,
        baseRevenue: monthlyRevenue,
        baseDirectCosts: monthlyDirectCosts || 0,
        vat: vat || "No",
        startDate,
        endDate,
        noEndDate: Boolean(noEndDate),
        invoiceSendDay: sendDay,
        setDateConf: true,
      });
      if (!varRes.success) {
        return res.status(400).json({ success: false, error: varRes.error || "Failed to create variable retainer" });
      }
      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
      }
      const jobIdentifier = client ? `"${client} - ${varRes.seriesName}"` : `"${varRes.seriesName}"`;
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Variable Retainer Created",
        summary: `Created variable retainer ${jobIdentifier} (base £${monthlyRevenue}/month, ${varRes.monthCount} months)`,
        details: {
          jobName: varRes.seriesName,
          endClient: client,
          clientName: tenantClient,
          monthlyRevenue,
          monthlyDirectCosts,
          startDate,
          endDate: formatJobEndDateDisplay(varRes.formattedEnd),
          monthCount: varRes.monthCount,
        },
      }).catch(e => console.error("PMA log failed:", e));

      const sessionUser = getSessionUser(req);
      const isAdminUser = !sessionUser?.isReadOnly && Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
      return res.status(200).json({
        success: true,
        isVariableRetainer: true,
        ...(isAdminUser ? { parentRowNum: varRes.firstRowNum } : {}),
        childRowCount: varRes.monthCount,
        backgroundProvisioning: false,
      });
    }
    const start = retParseSheetDate(startDate);
    const hasExplicitEnd = Boolean(endDate && !noEndDate && !isNoEndDateSentinel(endDate));
    const end = hasExplicitEnd ? retParseSheetDate(endDate) : new Date(2050, 11, 31);
    if (!start || (hasExplicitEnd && !end)) return res.status(400).json({ success: false, error: "Invalid start or end date" });
    if (end && end < start) return res.status(400).json({ success: false, error: "End date can't be before start date" });
    const formattedEnd = retFmtDate(end);

    let sendDay = null;
    if (invoiceSendDay !== undefined && invoiceSendDay !== null && String(invoiceSendDay).trim() !== "") {
      sendDay = parseInt(invoiceSendDay, 10);
      if (isNaN(sendDay) || sendDay < 1 || sendDay > 31) {
        return res.status(400).json({ success: false, error: "Invalid invoice send day" });
      }
    }

    const revenue = parseFloat(monthlyRevenue) || 0;
    const directCosts = parseFloat(monthlyDirectCosts) || 0;

    const directFixed = await createFixedRetainerJobDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: masterSheetId || "",
      clientName: req.body.clientName || "",
      client,
      jobName,
      monthlyRevenue: revenue,
      monthlyDirectCosts: directCosts,
      vat: vat || "No",
      startDate: retFmtDate(start),
      endDate: formattedEnd,
      noEndDate: Boolean(noEndDate),
      invoiceFrequency,
      invoiceSendDay: sendDay,
      useJobCostingCols: Boolean(req.body.useJobCostingCols),
    });
    if (directFixed?.handled) {
      if (!directFixed.success) {
        const sessionUserErr = req._liveSessionUser || req.sessionUser || getSessionUser(req);
        const isAdminErr = !sessionUserErr?.isReadOnly && Boolean(sessionUserErr?.isAdmin || sessionUserErr?.role === "Admin");
        const rawErr = directFixed.error || "Failed to create retainer job";
        return res.status(directFixed.statusCode || 400).json({ success: false, error: isAdminErr ? rawErr : sanitizeSpreadsheetTerms(rawErr) });
      }
      const tenantClient = directFixed.clientName || req.body.clientName || "";
      memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId || directFixed.masterSheetId, ["retainers", "jobs", "invoices", "cash"], tenantClient);
      const endClient = client || "";
      const jobIdentifier = endClient ? `"${endClient} - ${jobName}"` : `"${jobName}"`;
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Created",
        summary: `Created new retainer ${jobIdentifier} at £${monthlyRevenue}/month (${directFixed.childRowCount} child rows)`,
        details: { jobName, endClient, clientName: tenantClient, monthlyRevenue, monthlyDirectCosts, startDate, endDate: formatJobEndDateDisplay(formattedEnd), invoiceFrequency, childRowCount: directFixed.childRowCount },
      }).catch(e => console.error("PMA log failed:", e));
      const sessionUser = getSessionUser(req);
      const isAdminUser = !sessionUser?.isReadOnly && Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
      return res.status(200).json({
        success: true,
        ...(isAdminUser ? { parentRowNum: directFixed.parentRowNum } : {}),
        childRowCount: directFixed.childRowCount,
        backgroundProvisioning: false,
      });
    }

    const resolvedMasterId =
      (masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null) ||
      (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName || ""));

    const [metaResp, freshResp, tolerance] = await Promise.all([
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
      }),
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "FORMULA",
      }),
      getToleranceValues(sheets, resolvedMasterId || sheetIdClean),
    ]);
    const confirmedSheet = (metaResp.data?.sheets || []).find(s => s.properties?.title === "Confirmed");
    if (!confirmedSheet) return res.status(400).json({ success: false, error: "Confirmed tab not found" });

    const trueLastRow = await retFindTrueLastRow(sheets, sheetIdClean, freshResp.data?.values || []);
    const newParentRowNum = trueLastRow + 1;

    const retainerPlan = buildRetainerChildRowsWritePlan({
      parentRowNum: newParentRowNum,
      client,
      jobName,
      monthlyRevenue: revenue,
      vat: vat || "No",
      startDate: retFmtDate(start),
      endDate: formattedEnd,
      invoiceFrequency,
      invoiceSendDay: sendDay,
      b51TargetDay: tolerance?.retainerInvoiceDay || 28,
      defaultDaysToPay: resolveZeroSafeDaysToPay(tolerance?.defaultDaysToPay, 30),
      retainerDurationMode: tolerance?.retainerDurationMode || "Raw date rounding",
    });

    const allWriteData = [
      { range: `Confirmed!A${newParentRowNum}`, values: [[sanitizeFormulaInput(client)]] },
      { range: `Confirmed!B${newParentRowNum}`, values: [[sanitizeFormulaInput(jobName)]] },
      { range: `Confirmed!D${newParentRowNum}`, values: [[retFmtDate(new Date())]] },
      { range: `Confirmed!AG${newParentRowNum}`, values: [[revenue]] },
      { range: `Confirmed!AH${newParentRowNum}`, values: [[directCosts]] },
      { range: `Confirmed!AI${newParentRowNum}`, values: [[sanitizeFormulaInput(vat || "No")]] },
      { range: `Confirmed!AJ${newParentRowNum}`, values: [["Retainer"]] },
      { range: `Confirmed!AL${newParentRowNum}`, values: [[retFmtDate(start)]] },
      { range: `Confirmed!AM${newParentRowNum}`, values: [[formattedEnd]] },
      ...retainerPlan.writeData,
    ];

    if (retainerPlan.rowsToCreate > 0) {
      await groupAndCollapseRetainerChildRows_(
        sheets,
        sheetIdClean,
        retainerPlan.startWriteRow,
        retainerPlan.endWriteRow,
        confirmedSheet
      );
    }
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: allWriteData },
      })
    );

    memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, resolvedMasterId, ["retainers", "jobs", "invoices", "cash"]);

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }
    const endClient = client || "";
    const jobIdentifier = endClient ? `"${endClient} - ${jobName}"` : `"${jobName}"`;

    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "RETAINER",
      action: "Retainer Created",
      summary: `Created new retainer ${jobIdentifier} at £${monthlyRevenue}/month (${retainerPlan.rowsToCreate} child rows)`,
      details: { jobName, endClient, clientName: tenantClient, monthlyRevenue, monthlyDirectCosts, startDate, endDate: formatJobEndDateDisplay(formattedEnd), invoiceFrequency, childRowCount: retainerPlan.rowsToCreate }
    }).catch(e => console.error("PMA log failed:", e));

    const sessionUser = getSessionUser(req);
    const isAdminUser = !sessionUser?.isReadOnly && Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
    return res.status(200).json({
      success: true,
      ...(isAdminUser ? { parentRowNum: newParentRowNum } : {}),
      childRowCount: retainerPlan.rowsToCreate,
      backgroundProvisioning: false,
    });
  } catch (err) {
    console.error("❌ create_retainer_job error:", err);
    const sessionUserErr = req._liveSessionUser || req.sessionUser || getSessionUser(req);
    const isAdminErr = !sessionUserErr?.isReadOnly && Boolean(sessionUserErr?.isAdmin || sessionUserErr?.role === "Admin");
    return res.status(500).json({ success: false, error: isAdminErr ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to create retainer job") });
  }
}

export async function handleTidyUpRetainers(req, res, sheets) {
  const sessionUser = req._liveSessionUser || req.sessionUser || getSessionUser(req);
  const isAdmin = !sessionUser?.isReadOnly && !!(sessionUser?.isAdmin || sessionUser?.role === "Admin");
  if (!isAdmin) {
    return res.status(403).json({ success: false, error: "Forbidden: Tidy up retainers is an Admin-only function" });
  }

  const { clientSheetId, masterSheetId } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const tidySbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: sheetIdClean,
      clientName: req.body.clientName || "",
    }).catch(() => null);
    if (tidySbCtx?.clientId && tidySbCtx?.clientMode === "supabase" && tidySbCtx?.jobsMode === "relational") {
      const { tidyUpRetainersDirect } = await import("./relationalRetainersService.js");
      const directTidy = await tidyUpRetainersDirect({
        clientSheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        masterSheetId: masterSheetId || "",
      });
      if (directTidy?.handled) {
        await flushAndInvalidateRetainerCache_(
          sheets,
          sheetIdClean,
          masterSheetId || directTidy.masterSheetId,
          ["retainers", "jobs", "invoices", "outgoings", "cash", "views"],
          directTidy.clientName || req.body.clientName || ""
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          message: directTidy.message,
          skippedBridgeOff: Boolean(directTidy.skippedBridgeOff),
          updatedCount: directTidy.updatedCount || 0,
        });
      }
    }
    if (
      tidySbCtx?.phase8Mode === "pure_relational" ||
      tidySbCtx?.phase9CalcMode === "pure_relational" ||
      tidySbCtx?.gridStorageRetired ||
      (tidySbCtx?.clientMode === "supabase" && tidySbCtx?.sheetBridgeMode === "off")
    ) {
      return res.status(200).json({
        success: true,
        message: "No spreadsheet tidy required when sheet bridge is off.",
        skippedBridgeOff: true,
      });
    }

    if (!masterSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId or masterSheetId" });
    const masterIdClean = extractSheetIdFromUrl(masterSheetId) || masterSheetId;

    const allLocks = await checkAllGASLocks(sheets, masterIdClean);
    if (allLocks.invoice.locked) return res.status(400).json({ success: false, error: allLocks.invoice.message });
    if (allLocks.expense.locked) return res.status(400).json({ success: false, error: allLocks.expense.message });
    if (allLocks.crm.locked) return res.status(400).json({ success: false, error: allLocks.crm.message });

    const metaResp = await sheets.spreadsheets.get({
      spreadsheetId: sheetIdClean,
      ranges: ["Confirmed!A1:A5000"],
      fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,data.rowMetadata.hiddenByUser)",
    });
    const confirmedSheet = metaResp.data.sheets.find(s => s.properties.title === "Confirmed");
    if (!confirmedSheet) return res.status(400).json({ success: false, error: "Confirmed tab not found" });
    const gridSheetId = confirmedSheet.properties.sheetId;
    let currentMaxRows = confirmedSheet.properties.gridProperties.rowCount;
    const rowMeta = confirmedSheet.data?.[0]?.rowMetadata || [];

    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Confirmed!A1:CR" + currentMaxRows,
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const allRows = resp.data.values || [];

    let trueLastRow = 0;
    for (let r = allRows.length - 1; r >= 0; r--) {
      const row = allRows[r] || [];
      const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
      const hasRech = Math.abs(retParseMoney(row[17])) > 0.001;
      const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
      const z3 = row.slice(41, 62).some(c => c !== "" && c != null);
      const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
      if (z1 || z2 || z3 || z4 || hasRech) { trueLastRow = r + 1; break; }
    }

    if (currentMaxRows - trueLastRow < 4) {
      const toAdd = 4 - (currentMaxRows - trueLastRow) + 5;
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          requests: [{
            insertDimension: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + toAdd }, inheritFromBefore: true }
          }]
        },
        _skipFormulaRecompute: true,
      });
      currentMaxRows += toAdd;
    }

    // Skip Row 1 (headers), Row 2 (hidden template row), and any deliberate contiguous block
    // of hidden historical rows at the very top of Confirmed (Rows 3..N) so they are never moved or disturbed.
    let startScanIdx = 2;
    while (startScanIdx < trueLastRow && rowMeta[startScanIdx]?.hiddenByUser) {
      startScanIdx++;
    }
    if (startScanIdx > 2 && startScanIdx < trueLastRow) {
      const prevRow = allRows[startScanIdx - 1] || [];
      const prevClient = String(prevRow[0] || "").trim();
      const prevJob = String(prevRow[1] || "").trim();
      while (startScanIdx < trueLastRow) {
        const curRow = allRows[startScanIdx] || [];
        const curClient = String(curRow[0] || "").trim();
        const curJob = String(curRow[1] || "").trim();
        if (prevClient && curClient === prevClient && curJob === prevJob && !curRow[32] && !curRow[37]) {
          startScanIdx++;
        } else {
          break;
        }
      }
    }

    const blocks = [];
    let r = startScanIdx;
    let blockId = 0;
    const today = new Date(); today.setHours(0, 0, 0, 0);

    const parseDateLocal = (val) => {
      if (!val) return null;
      if (typeof val === "number") return new Date((val - 25569) * 86400 * 1000);
      const s = String(val).trim();
      const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
      if (m) {
        const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
        return new Date(yr, months[m[2].toLowerCase()], parseInt(m[1], 10));
      }
      const d = new Date(s);
      return isNaN(d.getTime()) ? null : d;
    };

    while (r < trueLastRow) {
      const row = allRows[r] || [];
      const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
      const hasRech = Math.abs(retParseMoney(row[17])) > 0.001;
      const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
      const z3 = row.slice(41, 62).some(c => c !== "" && c != null);
      const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
      const hasData = z1 || z2 || z3 || z4 || hasRech;

      if (!hasData) {
        blocks.push({ id: `b_${blockId++}`, type: "Blank", size: 1, originalStartIdx: r });
        r++;
        continue;
      }

      const client = String(row[0] || "").trim();
      const jobName = String(row[1] || "").trim();
      const revenue = row[32];
      const projType = String(row[35] || "").toLowerCase();
      const startVal = row[37];

      if (revenue || startVal) {
        const isRetainer = projType.includes("retainer");
        const vrMeta = isRetainer ? parseVariableRetainerTag(row[30]) : null;
        const seriesEndDt = vrMeta && !vrMeta.noEndDate ? parseDateLocal(vrMeta.endDate) : null;
        const endDate = parseDateLocal(row[38]);
        const isFinished = vrMeta
          ? Boolean(!vrMeta.noEndDate && seriesEndDt && seriesEndDt < today)
          : Boolean(endDate && endDate < today);
        const startDt = parseDateLocal(row[37]);

        let cj = r + 1;
        while (cj < trueLastRow) {
          const next = allRows[cj] || [];
          const nc = String(next[0] || "").trim();
          const nj = String(next[1] || "").trim();
          if (nc === client && nj === jobName && !next[32] && !next[37]) {
            cj++;
          } else break;
        }

        blocks.push({
          id: `b_${blockId++}`,
          type: isRetainer ? "Retainer" : "Project",
          isFinished,
          client,
          jobName,
          varSeriesKey: vrMeta ? vrMeta.seriesName.toLowerCase() : "",
          sortStartMs: startDt ? startDt.getTime() : 0,
          size: cj - r,
          originalStartIdx: r
        });
        r = cj;
      } else {
        blocks.push({ id: `b_${blockId++}`, type: "Project", size: 1, originalStartIdx: r, client, jobName });
        r++;
      }
    }

    const clusters = [];
    let currentCluster = null;

    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.type === "Project") {
        if (currentCluster) { clusters.push(currentCluster); currentCluster = null; }
      } else if (b.type === "Retainer" || b.type === "Blank") {
        if (!currentCluster) currentCluster = { startIdx: i, active: 0, finished: 0 };
        if (b.type === "Retainer") {
          if (b.isFinished) currentCluster.finished++;
          else currentCluster.active++;
        }
      }
    }
    if (currentCluster) clusters.push(currentCluster);

    let maxFin = 0, finCluster = null;
    let maxAct = 0, actCluster = null;

    for (const c of clusters) {
      if (c.finished > maxFin) { maxFin = c.finished; finCluster = c; }
      if (c.active > maxAct) { maxAct = c.active; actCluster = c; }
    }

    const baseBlocks = blocks.filter(b => b.type !== "Retainer");

    const getAnchorBlock = (cluster) => {
      if (!cluster) return null;
      for (let i = cluster.startIdx - 1; i >= 0; i--) {
        if (blocks[i].type === "Project") return blocks[i];
      }
      return null;
    };

    const getInsertIndex = (cluster) => {
      const anchor = getAnchorBlock(cluster);
      if (!anchor) return 0;
      const idx = baseBlocks.findIndex(b => b.id === anchor.id);
      return idx === -1 ? 0 : idx + 1;
    };

    const spacers = [
      { id: `b_${blockId++}`, type: "Blank", size: 1, originalStartIdx: trueLastRow },
      { id: `b_${blockId++}`, type: "Blank", size: 1, originalStartIdx: trueLastRow + 1 },
      { id: `b_${blockId++}`, type: "Blank", size: 1, originalStartIdx: trueLastRow + 2 },
      { id: `b_${blockId++}`, type: "Blank", size: 1, originalStartIdx: trueLastRow + 3 }
    ];

    const initialSheetState = [...blocks, ...spacers];

    const finishedRetainers = blocks.filter(b => b.type === "Retainer" && b.isFinished);
    const activeRetainers = blocks.filter(b => b.type === "Retainer" && !b.isFinished);

    const sortRetainers = (a, b) => {
      const cA = a.client.toLowerCase();
      const cB = b.client.toLowerCase();
      if (cA < cB) return -1;
      if (cA > cB) return 1;
      if (a.varSeriesKey && b.varSeriesKey && a.varSeriesKey === b.varSeriesKey) {
        return (a.sortStartMs || 0) - (b.sortStartMs || 0);
      }
      const keyA = (a.varSeriesKey || a.jobName).toLowerCase();
      const keyB = (b.varSeriesKey || b.jobName).toLowerCase();
      if (keyA < keyB) return -1;
      if (keyA > keyB) return 1;
      const jA = a.jobName.toLowerCase();
      const jB = b.jobName.toLowerCase();
      if (jA < jB) return -1;
      if (jA > jB) return 1;
      return 0;
    };
    finishedRetainers.sort(sortRetainers);
    activeRetainers.sort(sortRetainers);

    const filteredBaseBlocks = [];
    const extraneousBlanks = [];
    const nonRetainers = blocks.filter(b => b.type !== "Retainer");
    let consecutiveBlanks = 0;

    for (const b of nonRetainers) {
      if (b.type === "Blank") {
        consecutiveBlanks++;
        if (consecutiveBlanks > 2) {
          extraneousBlanks.push(b);
        } else {
          filteredBaseBlocks.push(b);
        }
      } else {
        consecutiveBlanks = 0;
        filteredBaseBlocks.push(b);
      }
    }

    let currentState = [...initialSheetState];
    const blockSizes = {};
    for (const b of currentState) blockSizes[b.id] = b.size;

    const getAbsoluteIndex = (state, index) => {
      let sum = startScanIdx;
      for (let i = 0; i < index; i++) sum += blockSizes[state[i].id];
      return sum;
    };

    const moveRequests = [];

    // Phase 1: Move contiguous runs of extraneous blanks (> 2 consecutive) to the end of the sheet.
    // Moving from bottom-to-top ensures that moving lower rows does not alter row coordinates of runs above them.
    const extraneousSet = new Set(extraneousBlanks.map(b => b.id));
    const runs = [];
    let currentRun = null;
    for (let i = 0; i < currentState.length; i++) {
      if (extraneousSet.has(currentState[i].id)) {
        if (!currentRun) currentRun = { startIdx: i, count: 1 };
        else currentRun.count++;
      } else {
        if (currentRun) { runs.push(currentRun); currentRun = null; }
      }
    }
    if (currentRun) runs.push(currentRun);

    for (let r = runs.length - 1; r >= 0; r--) {
      const run = runs[r];
      let runSize = 0;
      for (let k = 0; k < run.count; k++) runSize += blockSizes[currentState[run.startIdx + k].id];
      const startIndex = getAbsoluteIndex(currentState, run.startIdx);
      const endIndex = startIndex + runSize;
      const destinationIndex = getAbsoluteIndex(currentState, currentState.length);

      moveRequests.push({
        moveDimension: {
          source: { sheetId: gridSheetId, dimension: "ROWS", startIndex, endIndex },
          destinationIndex
        }
      });

      const removed = currentState.splice(run.startIdx, run.count);
      currentState.push(...removed);
    }

    // Helper: Relocates a specific block in Google Sheets and currentState to sit immediately after prevBlockId
    const placeBlockAfter = (item, prevBlockId) => {
      const currIdx = currentState.findIndex(b => b.id === item.id);
      if (currIdx === -1) return;

      if (!prevBlockId) {
        if (currIdx === 0) return;
        const startIndex = getAbsoluteIndex(currentState, currIdx);
        const endIndex = startIndex + blockSizes[item.id];
        const destinationIndex = getAbsoluteIndex(currentState, 0);

        moveRequests.push({
          moveDimension: {
            source: { sheetId: gridSheetId, dimension: "ROWS", startIndex, endIndex },
            destinationIndex
          }
        });

        const [moved] = currentState.splice(currIdx, 1);
        currentState.unshift(moved);
        return;
      }

      const prevIdx = currentState.findIndex(b => b.id === prevBlockId);
      if (prevIdx === -1 || currIdx === prevIdx + 1) return; // already in place

      const startIndex = getAbsoluteIndex(currentState, currIdx);
      const endIndex = startIndex + blockSizes[item.id];

      let destinationIndex;
      let insertAt;

      if (currIdx > prevIdx) {
        // Moving upward: target is prevIdx + 1
        const targetIdx = prevIdx + 1;
        destinationIndex = getAbsoluteIndex(currentState, targetIdx);
        insertAt = targetIdx;
      } else {
        // Moving downward: insert after prevIdx
        const targetIdx = prevIdx + 1;
        destinationIndex = targetIdx < currentState.length
          ? getAbsoluteIndex(currentState, targetIdx)
          : getAbsoluteIndex(currentState, currentState.length);
        insertAt = prevIdx; // removing item at currIdx < prevIdx shifts prevIdx left by 1
      }

      moveRequests.push({
        moveDimension: {
          source: { sheetId: gridSheetId, dimension: "ROWS", startIndex, endIndex },
          destinationIndex
        }
      });

      const [moved] = currentState.splice(currIdx, 1);
      currentState.splice(insertAt, 0, moved);
    };

    // Phase 2: Relocate finished retainers cluster (bracketed by spacers[0] and spacers[1])
    if (finishedRetainers.length > 0) {
      const finAnchor = getAnchorBlock(finCluster);
      let lastFinId = finAnchor ? finAnchor.id : null;
      const finishedClusterItems = [spacers[0], ...finishedRetainers, spacers[1]];
      for (const item of finishedClusterItems) {
        placeBlockAfter(item, lastFinId);
        lastFinId = item.id;
      }
    }

    // Phase 3: Relocate active retainers cluster (bracketed by spacers[2] and spacers[3])
    if (activeRetainers.length > 0) {
      let actAnchor;
      if (actCluster && actCluster !== finCluster) {
        actAnchor = getAnchorBlock(actCluster);
      } else {
        actAnchor = finishedRetainers.length > 0 ? spacers[1] : (getAnchorBlock(finCluster) || null);
      }

      let lastActId = actAnchor ? actAnchor.id : null;
      const activeClusterItems = [spacers[2], ...activeRetainers, spacers[3]];
      for (const item of activeClusterItems) {
        placeBlockAfter(item, lastActId);
        lastActId = item.id;
      }
    }

    if (moveRequests.length > 0) {
      const CHUNK_SIZE = 10;
      console.log(`  🚀 tidy_up_retainers: executing ${moveRequests.length} targeted block moves in chunks of ${CHUNK_SIZE}...`);
      for (let i = 0; i < moveRequests.length; i += CHUNK_SIZE) {
        const chunk = moveRequests.slice(i, i + CHUNK_SIZE);
        console.log(`    📦 batchUpdate chunk ${Math.floor(i / CHUNK_SIZE) + 1}/${Math.ceil(moveRequests.length / CHUNK_SIZE)} (${chunk.length} moves)...`);
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests: chunk },
          _skipFormulaRecompute: i + CHUNK_SIZE < moveRequests.length,
        });
      }
    }

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, null, ["jobs", "invoices", "retainers", "cash"]);

    (async () => {
      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
      }

      await logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainers Tidied",
        summary: `Completed retainer tidy-up routine for ${tenantClient || "Client"} (${moveRequests.length} blocks relocated)`,
        details: { clientName: tenantClient, movesCount: moveRequests.length }
      });
    })().catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, moves: moveRequests.length });

  } catch (err) {
    console.error("❌ tidy_up_retainers error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleComputeRetainerAlertResolution(req, res, sheets) {
  let { clientSheetId, masterSheetId, client, clientName, jobName, parentRowNum, resolutionType,
    lastInvoiceDate, possibleMatchSentDate, possibleMatchAmount, possibleMatchInvoiceNo, possibleMatchConfirmedRow,
    jobUuid, retainerSeriesId, retainerPeriodId } = req.body;

  if (resolutionType && (clientSheetId || clientName)) {
    try {
      const sheetPre = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
      const directAlertRes = await computeRetainerAlertResolutionDirect({
        clientSheetId: sheetPre,
        client: client || "",
        clientName: clientName || "",
        jobName: jobName || "",
        parentRowNum,
        resolutionType,
        lastInvoiceDate,
        possibleMatchSentDate,
        possibleMatchAmount,
        possibleMatchInvoiceNo,
        possibleMatchConfirmedRow,
        jobUuid: jobUuid || null,
        retainerSeriesId: retainerSeriesId || null,
        retainerPeriodId: retainerPeriodId || null,
      });
      if (directAlertRes?.handled) {
        if (!directAlertRes.success) {
          return res.status(directAlertRes.statusCode || 400).json({ success: false, error: directAlertRes.error || "Failed computing retainer resolution" });
        }
        const { handled: _h, statusCode: _s, ...payload } = directAlertRes;
        return res.status(200).json(payload);
      }
    } catch (directErr) {
      console.error("❌ compute_retainer_alert_resolution direct error:", directErr);
      return res.status(500).json({ success: false, error: directErr.message });
    }
  }

  if (!clientSheetId && clientName) {
    try {
      const { clientsArray } = await getAllClients(sheets, { isAdmin: true }, false);
      const found = clientsArray?.find(c => c.clientName?.toLowerCase() === clientName.toLowerCase());
      if (found?.clientSheetId) clientSheetId = found.clientSheetId;
      if (found?.masterSheetId && !masterSheetId) masterSheetId = found.masterSheetId;
    } catch (lookupErr) {
      console.warn("Could not resolve clientSheetId from clientName in compute resolution:", lookupErr.message);
    }
  }

  const sheetIdCleanPre = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : null;
  if (sheetIdCleanPre && (jobUuid || retainerSeriesId || retainerPeriodId)) {
    const anchor = await resolveRetainerAnchor_(sheetIdCleanPre, {
      clientName: clientName || "",
      jobUuid,
      retainerSeriesId,
      retainerPeriodId,
      fallbackParentRowNum: parentRowNum,
      fallbackClient: client || "",
      fallbackJobName: jobName || "",
    });
    if (!parentRowNum && anchor.parentRowNum) parentRowNum = anchor.parentRowNum;
    if (!client && anchor.client) client = anchor.client;
    if (!jobName && anchor.jobName) jobName = anchor.jobName;
  }

  const missing = [];
  if (!clientSheetId) missing.push("clientSheetId");
  if (!jobName) missing.push("jobName");
  if (!parentRowNum) missing.push("parentRowNum");
  if (!resolutionType) missing.push("resolutionType");
  if (missing.length > 0) {
    return res.status(400).json({ success: false, error: `Missing required fields: ${missing.join(", ")}` });
  }
  try {
    const sheetIdClean = sheetIdCleanPre || extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Confirmed!A1:CR5000",
      valueRenderOption: "FORMATTED_VALUE",
    });
    const rows = resp.data.values || [];
    const resolvedParent = resolveRetainerParentRow_(rows, parentRowNum, client, jobName);
    if (!resolvedParent) {
      return res.status(400).json({ success: false, error: "Row mismatch" });
    }
    parentRowNum = resolvedParent.rowNum;
    client = resolvedParent.resolvedClient;
    jobName = resolvedParent.resolvedJobName;
    const parentRow = resolvedParent.row;

    const jobStartDate = retParseSheetDate(parentRow[37]);

    const childRows = [];
    let cj = parentRowNum;
    while (cj < rows.length) {
      const next = rows[cj] || [];
      if (String(next[0] || "").trim() === client && String(next[1] || "").trim() === jobName &&
        !String(next[32] || "").trim() && !String(next[37] || "").trim()) {
        childRows.push({ rowNum: cj + 1, row: next });
        cj++;
      } else break;
    }
    const parentInvDate = retParseSheetDate(parentRow[43]);
    const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(
      childRows.map(cr => retParseSheetDate(cr.row[43])).filter(Boolean)
    );
    const childAmounts = childRows
      .map(cr => Math.max(0, retParseMoney(cr.row[41]) - retParseMoney(cr.row[46])))
      .filter(a => a > 0);
    const intervalMonths = retDetectIntervalMonths(allInvoiceDates, parentRow[35], {
      monthlyFee: retParseMoney(parentRow[32]),
      childAmounts,
    });
    const invoiceTimingOffset = retDetectInvoiceTimingOffset_(allInvoiceDates, jobStartDate, intervalMonths);
    const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : (invoiceTimingOffset === "after" ? -1 : 0);

    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

    const slotDefs = [
      { amt: 41, ref: 42, sent: 43, days: 44, status: 45 },
      { amt: 48, ref: 49, sent: 50, days: 51, status: 52 },
      { amt: 55, ref: 56, sent: 57, days: 58, status: 59 },
    ];
    const realSentDates = [];
    const allRetRows = [parentRow, ...childRows.map(cr => cr.row)];
    for (const r of allRetRows) {
      for (const slot of slotDefs) {
        const status = String(r[slot.status] || "").trim().toLowerCase();
        const isSentOrPaid = status === "sent" || status === "paid" || status.includes("paid") || status.includes("sent");
        const ref = String(r[slot.ref] || "").trim();
        const sentVal = r[slot.sent];
        if (isSentOrPaid && ref && !isPlaceholderInvoice(ref) && sentVal) {
          const d = retParseSheetDate(sentVal);
          if (d) realSentDates.push(d);
        }
      }
    }
    realSentDates.sort((a, b) => a.getTime() - b.getTime());
    const sheetLastSent = realSentDates.length > 0 ? realSentDates[realSentDates.length - 1] : null;

    if (resolutionType === "end") {
      const lastSent = sheetLastSent || retParseSheetDate(lastInvoiceDate);
      if (!lastSent) {
        return res.status(400).json({ success: false, error: "Could not determine last invoice sent date." });
      }
      const coveredPeriodStartVal = lastSent.getFullYear() * 12 + lastSent.getMonth() + timingMonthAdjust;
      const coveredPeriodEndVal = coveredPeriodStartVal + intervalMonths - 1;
      const endYear = Math.floor(coveredPeriodEndVal / 12);
      const endMonth0 = coveredPeriodEndVal % 12;
      const lastDayOfMonth = new Date(endYear, endMonth0 + 1, 0).getDate();
      const computedEndDate = new Date(endYear, endMonth0, lastDayOfMonth);

      return res.status(200).json({
        success: true,
        resolutionType: "end",
        computedEndDate: retFmtDate(computedEndDate),
        computedEndDateLabel: `${lastDayOfMonth}-${months[endMonth0]}-${endYear}`,
        coveredPeriodLabel: intervalMonths > 1
          ? `${months[coveredPeriodStartVal % 12]} ${Math.floor(coveredPeriodStartVal / 12)} to ${months[coveredPeriodEndVal % 12]} ${endYear}`
          : `${months[coveredPeriodStartVal % 12]} ${Math.floor(coveredPeriodStartVal / 12)}`,
        lastInvoiceSentDate: retFmtDate(lastSent),
      });

    } else if (resolutionType === "changeAmount") {
      const altSent = retParseSheetDate(possibleMatchSentDate);
      const altAmount = parseFloat(possibleMatchAmount);
      if (!altSent || isNaN(altAmount)) {
        return res.status(400).json({ success: false, error: "Could not determine alternative invoice date/amount." });
      }
      const coveredPeriodStartVal = altSent.getFullYear() * 12 + altSent.getMonth() + timingMonthAdjust;
      const endYear = Math.floor(coveredPeriodStartVal / 12);
      const endMonth0 = coveredPeriodStartVal % 12;
      const newMonthlyAmount = altAmount / (intervalMonths || 1);

      let sourceRowInfo = null;
      if (possibleMatchConfirmedRow) {
        const srcRowNum = parseInt(possibleMatchConfirmedRow, 10);
        const srcRow = rows[srcRowNum - 1];
        if (srcRow) {
          const slotDefs = [
            { amt: 41, ref: 42, sent: 43, days: 44, status: 45 },
            { amt: 48, ref: 49, sent: 50, days: 51, status: 52 },
            { amt: 55, ref: 56, sent: 57, days: 58, status: 59 },
          ];
          const matchedSlot = slotDefs.find(s => String(srcRow[s.ref] || "").trim() === String(possibleMatchInvoiceNo || "").trim());
          if (matchedSlot) {
            let srcChildCount = 0;
            let srcChildIdx = srcRowNum;
            while (srcChildIdx < rows.length) {
              const next = rows[srcChildIdx] || [];
              if (String(next[0] || "").trim() === String(srcRow[0] || "").trim() && String(next[1] || "").trim() === String(srcRow[1] || "").trim() &&
                !String(next[32] || "").trim() && !String(next[37] || "").trim()) {
                srcChildCount++; srcChildIdx++;
              } else break;
            }
            sourceRowInfo = {
              confirmedRow: srcRowNum,
              client: String(srcRow[0] || "").trim(),
              jobName: String(srcRow[1] || "").trim(),
              ref: String(srcRow[matchedSlot.ref] || "").trim(),
              sentDate: String(srcRow[matchedSlot.sent] || "").trim(),
              daysToPay: String(srcRow[matchedSlot.days] || "").trim(),
              status: String(srcRow[matchedSlot.status] || "").trim(),
              totalRowsToClear: 1 + srcChildCount,
            };
          }
        }
      }

      return res.status(200).json({
        success: true,
        resolutionType: "changeAmount",
        changeMonth: endMonth0,
        changeYear: endYear,
        changeMonthLabel: `${months[endMonth0]} ${endYear}`,
        newMonthlyAmount: Math.round(newMonthlyAmount * 100) / 100,
        newPerInvoiceAmount: altAmount,
        intervalMonths,
        sourceInvoiceRef: possibleMatchInvoiceNo || "",
        sourceInvoiceSentDate: possibleMatchSentDate || "",
        sourceRowInfo,
      });
    }

    return res.status(400).json({ success: false, error: "Unknown resolutionType" });
  } catch (err) {
    console.error("❌ compute_retainer_alert_resolution error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleComputeRetainerSplitInvoicePreview(req, res, sheets) {
  let { clientSheetId, masterSheetId, client, clientName, jobName, parentRowNum,
    lastInvoiceDate, possibleMatchSentDate, possibleMatchAmount, possibleMatchInvoiceNo,
    possibleMatchVatAmount, possibleMatchStatus, possibleMatchConfirmedRow,
    jobUuid, retainerSeriesId, retainerPeriodId } = req.body;

  if ((clientSheetId || clientName) && lastInvoiceDate && possibleMatchSentDate && possibleMatchAmount !== undefined && possibleMatchAmount !== null && possibleMatchAmount !== "") {
    try {
      const sheetPre = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
      const directPreview = await computeRetainerSplitInvoicePreviewDirect({
        clientSheetId: sheetPre,
        client: client || "",
        clientName: clientName || "",
        jobName: jobName || "",
        parentRowNum,
        lastInvoiceDate,
        possibleMatchSentDate,
        possibleMatchAmount,
        possibleMatchInvoiceNo,
        possibleMatchVatAmount,
        possibleMatchStatus,
        possibleMatchConfirmedRow,
        jobUuid: jobUuid || null,
        retainerSeriesId: retainerSeriesId || null,
        retainerPeriodId: retainerPeriodId || null,
      });
      if (directPreview?.handled) {
        if (!directPreview.success) {
          return res.status(directPreview.statusCode || 400).json({ success: false, error: directPreview.error || "Failed computing retainer split preview" });
        }
        const { handled: _h, statusCode: _s, ...payload } = directPreview;
        return res.status(200).json(payload);
      }
    } catch (directErr) {
      console.error("❌ compute_retainer_split_invoice_preview direct error:", directErr);
      return res.status(500).json({ success: false, error: directErr.message });
    }
  }

  if (!clientSheetId && clientName) {
    try {
      const { clientsArray } = await getAllClients(sheets, { isAdmin: true }, false);
      const found = clientsArray?.find(c => c.clientName?.toLowerCase() === clientName.toLowerCase());
      if (found?.clientSheetId) clientSheetId = found.clientSheetId;
      if (found?.masterSheetId && !masterSheetId) masterSheetId = found.masterSheetId;
    } catch (lookupErr) {
      console.warn("Could not resolve clientSheetId from clientName in split preview:", lookupErr.message);
    }
  }

  const sheetIdCleanPre = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : null;
  if (sheetIdCleanPre && (jobUuid || retainerSeriesId || retainerPeriodId)) {
    const anchor = await resolveRetainerAnchor_(sheetIdCleanPre, {
      clientName: clientName || "",
      jobUuid,
      retainerSeriesId,
      retainerPeriodId,
      fallbackParentRowNum: parentRowNum,
      fallbackClient: client || "",
      fallbackJobName: jobName || "",
    });
    if (!parentRowNum && anchor.parentRowNum) parentRowNum = anchor.parentRowNum;
    if (!client && anchor.client) client = anchor.client;
    if (!jobName && anchor.jobName) jobName = anchor.jobName;
  }

  const missing = [];
  if (!clientSheetId) missing.push("clientSheetId");
  if (!jobName) missing.push("jobName");
  if (!parentRowNum) missing.push("parentRowNum");
  if (!lastInvoiceDate) missing.push("lastInvoiceDate");
  if (!possibleMatchSentDate) missing.push("possibleMatchSentDate");
  if (possibleMatchAmount === undefined || possibleMatchAmount === null || possibleMatchAmount === "") missing.push("possibleMatchAmount");
  if (missing.length > 0) {
    return res.status(400).json({ success: false, error: `Missing required fields: ${missing.join(", ")}` });
  }
  try {
    const sheetIdClean = sheetIdCleanPre || extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Confirmed!A1:CR5000",
      valueRenderOption: "FORMATTED_VALUE",
    });
    const rows = resp.data.values || [];
    const resolvedParent = resolveRetainerParentRow_(rows, parentRowNum, client, jobName);
    if (!resolvedParent) {
      return res.status(400).json({ success: false, error: "Row mismatch" });
    }
    parentRowNum = resolvedParent.rowNum;
    client = resolvedParent.resolvedClient;
    jobName = resolvedParent.resolvedJobName;
    const parentRow = resolvedParent.row;

    const standardMonthlyAmount = retParseMoney(parentRow[32]);
    const altAmount = parseFloat(possibleMatchAmount) || 0;
    const altSentDate = retParseSheetDate(possibleMatchSentDate);

    const childRows = [];
    let cj = parentRowNum;
    while (cj < rows.length) {
      const next = rows[cj] || [];
      if (String(next[0] || "").trim() === client && String(next[1] || "").trim() === jobName &&
        !String(next[32] || "").trim() && !String(next[17] || "").trim() && !String(next[37] || "").trim()) {
        childRows.push({ rowNum: cj + 1, row: next });
        cj++;
      } else break;
    }

    const slotDefs = [
      { amt: 41, ref: 42, sent: 43, days: 44, status: 45, rech: 46 },
      { amt: 48, ref: 49, sent: 50, days: 51, status: 52, rech: 53 },
      { amt: 55, ref: 56, sent: 57, days: 58, status: 59, rech: 60 },
    ];
    const realSentDates = [];
    const allRetRows = [parentRow, ...childRows.map(cr => cr.row)];
    for (const r of allRetRows) {
      for (const slot of slotDefs) {
        const status = String(r[slot.status] || "").trim().toLowerCase();
        const isSentOrPaid = status === "sent" || status === "paid" || status.includes("paid") || status.includes("sent");
        const ref = String(r[slot.ref] || "").trim();
        const sentVal = r[slot.sent];
        if (isSentOrPaid && ref && !isPlaceholderInvoice(ref) && sentVal) {
          const d = retParseSheetDate(sentVal);
          if (d) realSentDates.push(d);
        }
      }
    }
    realSentDates.sort((a, b) => a.getTime() - b.getTime());
    const sheetLastSent = realSentDates.length > 0 ? realSentDates[realSentDates.length - 1] : null;

    const lastSent = sheetLastSent || retParseSheetDate(lastInvoiceDate);
    if (!altSentDate || !lastSent) return res.status(400).json({ success: false, error: "Could not parse invoice dates." });
    const missingRow = childRows
      .map(cr => ({ ...cr, invDate: retParseSheetDate(cr.row[43]) }))
      .filter(cr => cr.invDate && cr.invDate.getTime() > lastSent.getTime())
      .sort((a, b) => a.invDate.getTime() - b.invDate.getTime())[0];

    if (!missingRow) return res.status(400).json({ success: false, error: "Could not find the missing invoice's row." });

    const difference = altAmount - standardMonthlyAmount;
    const vatAmount = parseFloat(possibleMatchVatAmount) || 0;

    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const extraJobName = `${months[altSentDate.getMonth()]} ${String(altSentDate.getFullYear()).slice(-2)} retainer extra revenue`;

    let existingJobInfo = null;
    if (possibleMatchConfirmedRow) {
      const srcRowNum = parseInt(possibleMatchConfirmedRow, 10);
      const srcRow = rows[srcRowNum - 1];
      if (srcRow) {
        existingJobInfo = {
          confirmedRow: srcRowNum,
          client: String(srcRow[0] || "").trim(),
          jobName: String(srcRow[1] || "").trim(),
          currentRevenue: String(srcRow[32] || "").trim(),
        };
      }
    }

    return res.status(200).json({
      success: true,
      missingRowNum: missingRow.rowNum,
      missingRowPeriodLabel: `${months[missingRow.invDate.getMonth()]} ${missingRow.invDate.getFullYear()}`,
      standardMonthlyAmount,
      altAmount,
      altSentDate: possibleMatchSentDate,
      altInvoiceNo: possibleMatchInvoiceNo || "",
      altStatus: possibleMatchStatus || "",
      vatAmount,
      difference: Math.round(difference * 100) / 100,
      extraJobName,
      extraJobMonth: altSentDate.getMonth(),
      extraJobYear: altSentDate.getFullYear(),
      existingJobInfo,
      currentParentRecharged: retParseMoney(parentRow[17]),
      defaultCostMonth: `${months[altSentDate.getMonth()]}-${String(altSentDate.getFullYear()).slice(-2)}`,
    });
  } catch (err) {
    console.error("❌ compute_retainer_split_invoice_preview error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleApplyRetainerSplitInvoice(req, res, sheets) {
  const sessionUser = req._liveSessionUser || req.sessionUser || getSessionUser(req);
  const isAdminUser = !sessionUser?.isReadOnly && Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
  let {
    clientSheetId, masterSheetId, client, clientName, jobName, parentRowNum, missingRowNum,
    standardMonthlyAmount, altAmount, altSentDate, altInvoiceNo, altStatus, vatAmount, difference,
    extraJobName, extraJobMonth, extraJobYear, existingConfirmedRow,
    splitMode = "extra_revenue", costMonth = "",
    jobUuid, retainerSeriesId, retainerPeriodId,
  } = req.body;

  if (existingConfirmedRow !== undefined && existingConfirmedRow !== null && existingConfirmedRow !== "") {
    existingConfirmedRow = parseInt(existingConfirmedRow, 10);
    if (!Number.isInteger(existingConfirmedRow) || existingConfirmedRow < 2 || existingConfirmedRow > 5000) {
      return res.status(400).json({ success: false, error: "Invalid existingConfirmedRow parameter." });
    }
  } else {
    existingConfirmedRow = null;
  }

  try {
    const sheetPre = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
    if ((sheetPre || clientName) && difference !== undefined && difference !== null && difference !== "") {
      const directSplit = await applyRetainerSplitInvoiceDirect({
        clientSheetId: sheetPre,
        masterSheetId: masterSheetId || "",
        client: client || "",
        clientName: clientName || "",
        jobName: jobName || "",
        parentRowNum,
        missingRowNum,
        standardMonthlyAmount,
        altAmount,
        altSentDate,
        altInvoiceNo,
        altStatus,
        vatAmount,
        difference,
        extraJobName,
        extraJobMonth,
        extraJobYear,
        existingConfirmedRow,
        splitMode,
        costMonth,
        jobUuid: jobUuid || null,
        retainerSeriesId: retainerSeriesId || null,
        retainerPeriodId: retainerPeriodId || null,
      });
      if (directSplit?.handled) {
        if (!directSplit.success) {
          return res.status(directSplit.statusCode || 400).json({ success: false, error: directSplit.error || "Failed applying retainer split invoice" });
        }
        const tenantClient = directSplit.clientName || clientName || "";
        await flushAndInvalidateRetainerCache_(sheets, sheetPre, masterSheetId || directSplit.masterSheetId, ["jobs", "invoices", "retainers", "cash"], tenantClient);
        if (altInvoiceNo && !isPlaceholderInvoice(altInvoiceNo, altStatus)) {
          await resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            invoiceNos: [altInvoiceNo],
            sessionId: req.body.sessionId || null,
          }).catch(() => { });
        }
        const endClient = directSplit.effClient || client || "";
        const effJobName = directSplit.effJobName || jobName || extraJobName || "Retainer";
        const jobIdentifier = endClient ? `"${endClient} - ${effJobName}"` : `"${effJobName}"`;
        if (directSplit.mode === "recharged_expense") {
          const diffNumLog = Math.round((parseFloat(String(difference ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
          logPmaActivity(sheets, {
            automationCommanderSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            category: "RETAINER",
            action: "Retainer Recharged Expenses Recorded",
            summary: `Recorded #${altInvoiceNo || "Invoice"} on ${jobIdentifier} with £${diffNumLog.toFixed(2)} as recharged expenses`,
            details: { clientName: tenantClient, endClient, altInvoiceNo, difference: diffNumLog, fullInvoiceAmt: altAmount, costMonth },
          }).catch(e => console.error("PMA log failed:", e));
          return res.status(200).json({
            success: true,
            mode: "recharged_expense",
            ...(isAdminUser ? { parentRowNum: directSplit.parentRowNum, missingRowNum: directSplit.missingRowNum } : {}),
          });
        }
        if (directSplit.mode === "created") {
          const diffNumLog = Math.round((parseFloat(String(difference ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
          logPmaActivity(sheets, {
            automationCommanderSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            category: "RETAINER",
            action: "Retainer Split Invoice Applied",
            summary: `Applied retainer invoice split for #${altInvoiceNo || "Invoice"} on ${jobIdentifier}`,
            details: { clientName: tenantClient, endClient, altInvoiceNo, difference: diffNumLog, extraJobName },
          }).catch(e => console.error("PMA log failed:", e));
        }
        return res.status(200).json({
          success: true,
          mode: directSplit.mode,
          ...(isAdminUser ? { extraJobRow: directSplit.extraJobRow } : {}),
        });
      }
    }

    if (!clientSheetId && clientName) {
      try {
        const { clientsArray } = await getAllClients(sheets, { isAdmin: true }, false);
        const found = clientsArray?.find(c => c.clientName?.toLowerCase() === clientName.toLowerCase());
        if (found?.clientSheetId) clientSheetId = found.clientSheetId;
        if (found?.masterSheetId && !masterSheetId) masterSheetId = found.masterSheetId;
      } catch (lookupErr) {
        console.warn("Could not resolve clientSheetId from clientName in apply split:", lookupErr.message);
      }
    }

    const sheetIdCleanPre = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : null;
    if (sheetIdCleanPre && (jobUuid || retainerSeriesId || retainerPeriodId)) {
      const anchor = await resolveRetainerAnchor_(sheetIdCleanPre, {
        clientName: clientName || "",
        jobUuid,
        retainerSeriesId,
        retainerPeriodId,
        fallbackParentRowNum: parentRowNum,
        fallbackRowNum: missingRowNum || parentRowNum,
        fallbackClient: client || "",
        fallbackJobName: jobName || "",
      });
      if (!parentRowNum && anchor.parentRowNum) parentRowNum = anchor.parentRowNum;
      if (!missingRowNum && retainerPeriodId && anchor.rowNum) missingRowNum = anchor.rowNum;
      if (!client && anchor.client) client = anchor.client;
      if (!jobName && anchor.jobName) jobName = anchor.jobName;
    }

    const missing = [];
    if (!clientSheetId) missing.push("clientSheetId");
    if (!jobName) missing.push("jobName");
    if (!parentRowNum) missing.push("parentRowNum");
    if (!missingRowNum) missing.push("missingRowNum");
    if (difference === undefined || difference === null || difference === "") missing.push("difference");
    if (missing.length > 0) {
      return res.status(400).json({ success: false, error: `Missing required fields: ${missing.join(", ")}` });
    }

    missingRowNum = parseInt(missingRowNum, 10);
    if (!Number.isInteger(missingRowNum) || missingRowNum < 2 || missingRowNum > 5000) {
      return res.status(400).json({ success: false, error: "Invalid missingRowNum parameter." });
    }

    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Confirmed!A1:CR5000",
      valueRenderOption: "FORMATTED_VALUE",
    });
    const rows = resp.data.values || [];
    const resolvedParent = resolveRetainerParentRow_(rows, parentRowNum, client, jobName);
    if (!resolvedParent) {
      return res.status(400).json({ success: false, error: "Row mismatch" });
    }
    parentRowNum = resolvedParent.rowNum;
    if (missingRowNum <= parentRowNum) {
      return res.status(400).json({ success: false, error: "Invalid missingRowNum for target retainer." });
    }
    client = resolvedParent.resolvedClient;
    jobName = resolvedParent.resolvedJobName;
    const parentRow = resolvedParent.row;

    const { defaultDaysToPay: rawDefaultDaysToPay } = await getToleranceValues(sheets, masterSheetId || sheetIdClean);
    const parsedDefaultDays = parseInt(String(rawDefaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
    const defaultDaysToPay = !Number.isNaN(parsedDefaultDays) && parsedDefaultDays >= 0 && parsedDefaultDays <= 365 ? parsedDefaultDays : 30;
    const parsedAltSentDate = retParseSheetDate(altSentDate);
    const diffNum = Math.round((parseFloat(String(difference ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
    const standardMonthlyNum = Math.round((parseFloat(String(standardMonthlyAmount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;

    if (splitMode === "recharged_expense" && diffNum > 0) {
      const fullInvoiceAmt = Math.round((parseFloat(altAmount) || ((parseFloat(standardMonthlyAmount) || 0) + diffNum)) * 100) / 100;
      const updatedParentRech = Math.round((retParseMoney(parentRow[17]) + diffNum) * 100) / 100;
      const cleanCostMonth = sanitizeFormulaInput(String(costMonth || "").trim());

      const rechWriteData = [
        { range: `Confirmed!AP${missingRowNum}`, values: [[fullInvoiceAmt]] },
        { range: `Confirmed!AQ${missingRowNum}`, values: [[formatInvoiceRefForSheet(altInvoiceNo || "")]] },
        { range: `Confirmed!AS${missingRowNum}`, values: [[defaultDaysToPay]] },
        { range: `Confirmed!AT${missingRowNum}`, values: [[formatTextForSheetUserEntered(altStatus || "")]] },
        { range: `Confirmed!AU${missingRowNum}`, values: [[diffNum]] },
        { range: `Confirmed!R${parentRowNum}`, values: [[updatedParentRech]] },
      ];
      if (parsedAltSentDate) {
        rechWriteData.push({ range: `Confirmed!AR${missingRowNum}`, values: [[retFmtDate(parsedAltSentDate)]] });
      }
      if (cleanCostMonth) {
        rechWriteData.push({ range: `Confirmed!AV${missingRowNum}`, values: [[cleanCostMonth]] });
      }

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean, _skipFormulaRecompute: true, requestBody: { valueInputOption: "USER_ENTERED", data: rechWriteData },
      });

      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);

      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
      }
      if (altInvoiceNo && !isPlaceholderInvoice(altInvoiceNo, altStatus)) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          invoiceNos: [altInvoiceNo],
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }

      (async () => {
        const endClient = client || "";
        const jobIdentifier = endClient ? `"${endClient} - ${jobName || "Retainer"}"` : `"${jobName || "Retainer"}"`;

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "RETAINER",
          action: "Retainer Recharged Expenses Recorded",
          summary: `Recorded #${altInvoiceNo || "Invoice"} on ${jobIdentifier} with £${diffNum.toFixed(2)} as recharged expenses`,
          details: { clientName: tenantClient, endClient, altInvoiceNo, difference: diffNum, fullInvoiceAmt, costMonth: cleanCostMonth }
        });
      })().catch(e => console.error("PMA log failed:", e));

      return res.status(200).json({
        success: true,
        mode: "recharged_expense",
        ...(isAdminUser ? { parentRowNum, missingRowNum } : {}),
      });
    }

    const writeData = [
      { range: `Confirmed!AP${missingRowNum}`, values: [[standardMonthlyNum]] },
      { range: `Confirmed!AQ${missingRowNum}`, values: [[formatInvoiceRefForSheet(altInvoiceNo || "")]] },
      { range: `Confirmed!AS${missingRowNum}`, values: [[defaultDaysToPay]] },
      { range: `Confirmed!AT${missingRowNum}`, values: [[formatTextForSheetUserEntered(altStatus || "")]] },
    ];
    if (parsedAltSentDate) writeData.push({ range: `Confirmed!AR${missingRowNum}`, values: [[retFmtDate(parsedAltSentDate)]] });

    const monthStart = new Date(extraJobYear, extraJobMonth, 1);
    const monthEnd = new Date(extraJobYear, extraJobMonth + 1, 0);
    const vatYesNo = (parseFloat(vatAmount) || 0) > 0 ? "Yes" : "No";

    if (existingConfirmedRow) {
      writeData.push(
        { range: `Confirmed!B${existingConfirmedRow}`, values: [[formatTextForSheetUserEntered(extraJobName)]] },
        { range: `Confirmed!D${existingConfirmedRow}`, values: [[sanitizeFormulaInput(parentRow[3] || "")]] },
        { range: `Confirmed!E${existingConfirmedRow}`, values: [[formatTextForSheetUserEntered(parentRow[4] || "")]] },
        { range: `Confirmed!AG${existingConfirmedRow}`, values: [[diffNum]] },
        { range: `Confirmed!AJ${existingConfirmedRow}`, values: [["Retainer"]] },
        { range: `Confirmed!AK${existingConfirmedRow}`, values: [[formatTextForSheetUserEntered(parentRow[36] || "")]] },
        { range: `Confirmed!AP${existingConfirmedRow}`, values: [[diffNum]] },
      );
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean, _skipFormulaRecompute: true, requestBody: { valueInputOption: "USER_ENTERED", data: writeData },
      });
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);
      if (altInvoiceNo && !isPlaceholderInvoice(altInvoiceNo, altStatus)) {
        let tenantClient = req.body.clientName || "";
        if (!tenantClient) {
          tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
        }
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          invoiceNos: [altInvoiceNo],
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }
      return res.status(200).json({
        success: true,
        mode: "converted",
        ...(isAdminUser ? { extraJobRow: existingConfirmedRow } : {}),
      });
    } else {
      const metaResp = await sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean, fields: "sheets(properties.sheetId,properties.title,properties.gridProperties)",
      });
      const confirmedSheet = metaResp.data.sheets.find(s => s.properties.title === "Confirmed");
      const gridSheetId = confirmedSheet.properties.sheetId;
      let currentMaxRows = confirmedSheet.properties.gridProperties.rowCount;

      const trueLastRow = await retFindTrueLastRow(sheets, sheetIdClean, rows);
      const newRowNum = trueLastRow + 1;

      // 1. Structural insertDimension FIRST while sheet is idle (<1s)
      if ((currentMaxRows - (trueLastRow + 1)) < 1) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            requests: [{
              insertDimension: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + 5 }, inheritFromBefore: true },
            }]
          },
          _skipFormulaRecompute: true,
        });
      }

      // 2. Write all cell values SECOND in a single batchUpdate
      writeData.push(
        { range: `Confirmed!A${newRowNum}`, values: [[formatTextForSheetUserEntered(client)]] },
        { range: `Confirmed!B${newRowNum}`, values: [[formatTextForSheetUserEntered(extraJobName)]] },
        { range: `Confirmed!D${newRowNum}`, values: [[sanitizeFormulaInput(parentRow[3] || "")]] },
        { range: `Confirmed!E${newRowNum}`, values: [[formatTextForSheetUserEntered(parentRow[4] || "")]] },
        { range: `Confirmed!AG${newRowNum}`, values: [[diffNum]] },
        { range: `Confirmed!AI${newRowNum}`, values: [[vatYesNo]] },
        { range: `Confirmed!AJ${newRowNum}`, values: [["Retainer"]] },
        { range: `Confirmed!AK${newRowNum}`, values: [[formatTextForSheetUserEntered(parentRow[36] || "")]] },
        { range: `Confirmed!AL${newRowNum}`, values: [[retFmtDate(monthStart)]] },
        { range: `Confirmed!AM${newRowNum}`, values: [[retFmtDate(monthEnd)]] },
        { range: `Confirmed!AP${newRowNum}`, values: [[diffNum]] },
        { range: `Confirmed!AQ${newRowNum}`, values: [[formatInvoiceRefForSheet(altInvoiceNo || "")]] },
        { range: `Confirmed!AS${newRowNum}`, values: [[defaultDaysToPay]] },
        { range: `Confirmed!AT${newRowNum}`, values: [[formatTextForSheetUserEntered(altStatus || "")]] },
      );
      if (parsedAltSentDate) writeData.push({ range: `Confirmed!AR${newRowNum}`, values: [[retFmtDate(parsedAltSentDate)]] });

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean, _skipFormulaRecompute: true, requestBody: { valueInputOption: "USER_ENTERED", data: writeData },
      });

      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);

      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
      }
      if (altInvoiceNo && !isPlaceholderInvoice(altInvoiceNo, altStatus)) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          invoiceNos: [altInvoiceNo],
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }

      (async () => {
        const endClient = client || "";
        const jobIdentifier = endClient ? `"${endClient} - ${jobName || extraJobName || "Retainer"}"` : `"${jobName || extraJobName || "Retainer"}"`;

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "RETAINER",
          action: "Retainer Split Invoice Applied",
          summary: `Applied retainer invoice split for #${altInvoiceNo || "Invoice"} on ${jobIdentifier}`,
          details: { clientName: tenantClient, endClient, altInvoiceNo, difference: diffNum, extraJobName }
        });
      })().catch(e => console.error("PMA log failed:", e));

      return res.status(200).json({
        success: true,
        mode: "created",
        ...(isAdminUser ? { extraJobRow: newRowNum } : {}),
      });
    }
  } catch (err) {
    console.error("❌ apply_retainer_split_invoice error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleDeleteRetainer(req, res, sheets) {
  let { clientSheetId, masterSheetId, parentRowNum, jobName, clientName, jobUuid, retainerSeriesId } = req.body;
  if (!clientSheetId || (!parentRowNum && !jobUuid && !retainerSeriesId)) {
    return res.status(400).json({ success: false, error: "Missing required parameters: clientSheetId or job identifier" });
  }

  const sessionUser = req._liveSessionUser || req.sessionUser || getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  const isAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const masterIdClean = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
    let resolvedJobUuid = jobUuid || null;
    let resolvedSeriesId = retainerSeriesId || null;
    if (jobUuid || retainerSeriesId) {
      const anchor = await resolveRetainerAnchor_(sheetIdClean, {
        clientName: clientName || "",
        jobUuid,
        retainerSeriesId,
        fallbackParentRowNum: parentRowNum,
        fallbackJobName: jobName || "",
      });
      if (!parentRowNum && anchor.parentRowNum) parentRowNum = anchor.parentRowNum;
      if (!jobName && anchor.jobName) jobName = anchor.jobName;
      if (!resolvedJobUuid && anchor.jobUuid) resolvedJobUuid = anchor.jobUuid;
      if (!resolvedSeriesId && anchor.retainerSeriesId) resolvedSeriesId = anchor.retainerSeriesId;
    }
    if (!parentRowNum && !resolvedJobUuid && !resolvedSeriesId) {
      return res.status(400).json({ success: false, error: "Missing required parameters: clientSheetId or job identifier" });
    }

    try {
      const directVarRes = await deleteVariableRetainerSeriesDirect({
        clientSheetId: sheetIdClean,
        clientName: clientName || "",
        jobUuid: resolvedJobUuid,
        retainerSeriesId: resolvedSeriesId,
        rowNum: parentRowNum || null,
        seriesName: jobName || "",
      });
      if (directVarRes?.handled && !directVarRes.notFound && !directVarRes.invalidSeries) {
        await flushAndInvalidateRetainerCache_(
          sheets,
          sheetIdClean,
          masterIdClean || directVarRes.masterSheetId || null,
          ["jobs", "invoices", "retainers", "cash", "views"],
          directVarRes.clientName || clientName || ""
        );
        logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: directVarRes.clientName || clientName || "",
          category: "RETAINER",
          action: "Retainer Deleted",
          summary: `Deleted variable retainer "${directVarRes.seriesName || jobName}" (${directVarRes.clearedRowsCount} rows cleared) for ${directVarRes.endClient || directVarRes.clientName || clientName || ""}`,
          details: {
            clientName: directVarRes.clientName || clientName || "",
            seriesName: directVarRes.seriesName || jobName,
            clearedRowsCount: directVarRes.clearedRowsCount,
            isVariableRetainer: true,
          },
        }).catch((e) => console.error("PMA log failed:", e));
        return res.status(200).json({ success: true, clearedRows: directVarRes.clearedRowsCount, isVariableRetainer: true });
      }
      const directFixedRes = await deleteJobDirect({
        clientSheetId: sheetIdClean,
        clientName: clientName || "",
        targetTab: "Confirmed",
        jobUuid: resolvedJobUuid,
        rowNum: parentRowNum || null,
        expectedJobName: jobName || "",
        allowFixedRetainerWithGuard: true,
      });
      if (directFixedRes?.statusCode && !directFixedRes?.success) {
        return res.status(directFixedRes.statusCode).json({
          success: false,
          error: directFixedRes.error || "Could not delete retainer.",
        });
      }
      if (directFixedRes?.handled) {
        await flushAndInvalidateRetainerCache_(
          sheets,
          sheetIdClean,
          masterIdClean || directFixedRes.masterSheetId || null,
          ["jobs", "invoices", "retainers", "cash", "views"],
          directFixedRes.clientName || clientName || ""
        );
        logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: directFixedRes.clientName || clientName || "",
          category: "RETAINER",
          action: "Retainer Deleted",
          summary: `Deleted retainer "${directFixedRes.jobName || jobName}" (${directFixedRes.clearedRowsCount} rows cleared) for ${directFixedRes.endClient || directFixedRes.clientName || clientName || ""}`,
          details: {
            clientName: directFixedRes.clientName || clientName || "",
            endClient: directFixedRes.endClient || "",
            jobName: directFixedRes.jobName || jobName,
            rowsToClear: directFixedRes.rowsToClear || [],
          },
        }).catch((e) => console.error("PMA log failed:", e));
        return res.status(200).json({ success: true, clearedRows: directFixedRes.clearedRowsCount });
      }
    } catch (directErr) {
      if (directErr?.statusCode === 400) {
        return res.status(400).json({
          success: false,
          error: isAdmin
            ? (directErr.detailError || directErr.message)
            : sanitizeSpreadsheetTerms(directErr.message || "Cannot delete this retainer."),
        });
      }
      if (directErr?.statusCode === 409) {
        return res.status(400).json({
          success: false,
          error: isAdmin ? directErr.message : sanitizeSpreadsheetTerms(directErr.message || "Request conflict."),
        });
      }
      throw directErr;
    }

    if (!masterIdClean) {
      return res.status(400).json({ success: false, error: "Missing required parameters: masterSheetId" });
    }

    const [allLocks, metaResp, resp] = await Promise.all([
      checkAllGASLocks(sheets, masterIdClean),
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)"
      }),
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      }),
    ]);

    if (allLocks.invoice.locked) return res.status(400).json({ success: false, error: allLocks.invoice.message });
    if (allLocks.expense.locked) return res.status(400).json({ success: false, error: allLocks.expense.message });
    if (allLocks.crm.locked) return res.status(400).json({ success: false, error: allLocks.crm.message });

    const confirmedSheet = metaResp.data.sheets.find(s => s.properties.title === "Confirmed");
    if (!confirmedSheet) return res.status(400).json({ success: false, error: "Confirmed tab not found" });
    const confirmedSheetId = confirmedSheet.properties.sheetId;

    const allRows = resp.data.values || [];

    const pIdx = parentRowNum - 1;
    if (pIdx < 0 || pIdx >= allRows.length) {
      return res.status(404).json({ success: false, error: `Parent row ${parentRowNum} not found in Confirmed sheet` });
    }

    const pRow = allRows[pIdx] || [];
    const pClient = String(pRow[0] || "").trim();
    const pJob = String(pRow[1] || "").trim();

    if (jobName && pJob && pJob.toLowerCase() !== String(jobName).trim().toLowerCase()) {
      return res.status(400).json({
        success: false,
        error: `Job name mismatch at row ${parentRowNum}: expected "${jobName}", found "${pJob}"`
      });
    }

    // Check if this is a Variable Retainer series
    const vrMeta = parseVariableRetainerTag(pRow[30]);
    if (vrMeta) {
      const targetSeriesLower = (vrMeta.seriesName || "").toLowerCase();
      const targetClientLower = pClient.toLowerCase();
      const allSeriesRowsToClear = [];
      let ri = 1;
      while (ri < allRows.length) {
        const r = allRows[ri] || [];
        const rc = String(r[0] || "").trim();
        const rj = String(r[1] || "").trim();
        const rMeta = parseVariableRetainerTag(r[30]);
        if (rc.toLowerCase() === targetClientLower && rMeta && (rMeta.seriesName || "").toLowerCase() === targetSeriesLower) {
          allSeriesRowsToClear.push(ri + 1);
          let cj = ri + 1;
          while (cj < allRows.length) {
            const nx = allRows[cj] || [];
            if (String(nx[0] || "").trim() === rc && String(nx[1] || "").trim() === rj &&
              !String(nx[32] || "").trim() && !String(nx[37] || "").trim() && !String(nx[35] || "").trim()) {
              allSeriesRowsToClear.push(cj + 1);
              cj++;
            } else break;
          }
          ri = cj;
        } else {
          ri++;
        }
      }

      for (const rNum of allSeriesRowsToClear) {
        const rData = allRows[rNum - 1] || [];
        const invSlots = [
          { ref: rData[42], status: rData[45] },
          { ref: rData[49], status: rData[52] },
          { ref: rData[56], status: rData[59] },
        ];
        for (const s of invSlots) {
          const ref = String(s.ref || "").trim();
          const st = String(s.status || "").trim().toLowerCase();
          if ((ref && !isPlaceholderInvoice(ref)) || st.includes("sent") || st.includes("paid")) {
            return res.status(400).json({
              success: false,
              error: `Cannot delete variable retainer: Found real invoice "${ref || st}" on row ${rNum}`,
            });
          }
        }
        const expSlots = [
          { desc: rData[75], status: rData[80], id: rData[81] },
          { desc: rData[82], status: rData[87], id: rData[88] },
          { desc: rData[89], status: rData[94], id: rData[95] },
        ];
        for (const s of expSlots) {
          const id = String(s.id || "").trim();
          const desc = String(s.desc || "").trim();
          const st = String(s.status || "").trim().toLowerCase();
          if ((id && !isPlaceholderExpense(id, desc, st)) || st === "paid" || st === "received") {
            return res.status(400).json({
              success: false,
              error: `Cannot delete variable retainer: Found real expense "${desc || id}" on row ${rNum}`,
            });
          }
        }
      }

      const isJobCosting = isJobCostingStyle({ headers: allRows[0] || [] });
      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: "Confirmed",
        rowNums: allSeriesRowsToClear,
        isJobCosting,
        includeCopiedCol: false,
      });

      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { ranges: clearRanges },
        })
      );
      if (restoreData.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: sheetIdClean,
            _skipFormulaRecompute: true,
            requestBody: { valueInputOption: "USER_ENTERED", data: restoreData },
          })
        );
      }

      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterIdClean, ["jobs", "invoices", "retainers", "cash", "views"]);
      return res.status(200).json({ success: true, clearedRows: allSeriesRowsToClear.length, isVariableRetainer: true });
    }

    // Collect parent and child rows
    const rowsToClear = [parentRowNum];
    let ci = pIdx + 1;
    while (ci < allRows.length) {
      const next = allRows[ci] || [];
      const nc = String(next[0] || "").trim();
      const nj = String(next[1] || "").trim();
      const nRevenue = String(next[32] || "").trim();
      const nStart = String(next[37] || "").trim();
      const nEnd = String(next[38] || "").trim();

      const hasParentIndicators = (nStart !== "" || nEnd !== "") || (nRevenue !== "" && parseFloat(String(nRevenue).replace(/[^0-9.-]/g, "")) > 0);
      if (hasParentIndicators) break;

      const clientMatches = !nc || nc.toLowerCase() === pClient.toLowerCase();
      const jobMatches = (nj && nj.toLowerCase() === pJob.toLowerCase()) || (!nj && (next[41] || next[42] || next[75] || next[76]));

      if (clientMatches && jobMatches) {
        rowsToClear.push(ci + 1);
        ci++;
      } else {
        break;
      }
    }

    // Verify on server that NO real invoices exist on ANY of these rows
    for (const rNum of rowsToClear) {
      const rData = allRows[rNum - 1] || [];
      // Slots: AP:AT (41..45), AW:BA (48..52), BD:BH (55..59)
      const slots = [
        { ref: rData[42], status: rData[45] },
        { ref: rData[49], status: rData[52] },
        { ref: rData[56], status: rData[59] },
      ];
      for (const s of slots) {
        const ref = String(s.ref || "").trim();
        const status = String(s.status || "").trim().toLowerCase();
        if ((ref && !isPlaceholderInvoice(ref)) || status.includes("sent") || status.includes("paid")) {
          return res.status(400).json({
            success: false,
            error: `Cannot delete retainer: Found real invoice "${ref || status}" on row ${rNum}`
          });
        }
      }
      // Also check direct-cost expense slots: BX:CD (75..81), CE:CK (82..88), CL:CR (89..95)
      const expSlots = [
        { desc: rData[75], status: rData[80], appId: rData[81] },
        { desc: rData[82], status: rData[87], appId: rData[88] },
        { desc: rData[89], status: rData[94], appId: rData[95] },
      ];
      for (const es of expSlots) {
        const appId = String(es.appId || "").trim();
        const desc = String(es.desc || "").trim();
        const status = String(es.status || "").trim().toLowerCase();
        if ((appId && !isPlaceholderExpense(appId, desc, status)) || status.includes("received") || status.includes("paid")) {
          return res.status(400).json({
            success: false,
            error: `Cannot delete retainer: Found real expense "${appId || desc || status}" on row ${rNum}`
          });
        }
      }
    }

    // Clear safe data ranges from Confirmed sheet (and restore JobCosting row formulas when applicable)
    const isJobCosting = isJobCostingStyle({ headers: allRows[0] || [] });
    const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
      sheetName: "Confirmed",
      rowNums: rowsToClear,
      isJobCosting,
      includeCopiedCol: false,
    });

    const cleanupRequests = [];
    if (rowsToClear.length > 1) {
      const childStart = rowsToClear[1] - 1;
      const childEnd = rowsToClear[rowsToClear.length - 1];
      const existingGroups = confirmedSheet.rowGroups || [];
      const matchGroup = existingGroups.find(
        g => g.range?.startIndex <= childStart && g.range?.endIndex >= childEnd
      );
      if (matchGroup) {
        cleanupRequests.push({
          deleteDimensionGroup: {
            range: {
              sheetId: confirmedSheetId,
              dimension: "ROWS",
              startIndex: matchGroup.range.startIndex,
              endIndex: matchGroup.range.endIndex,
            }
          }
        });
        cleanupRequests.push({
          updateDimensionProperties: {
            range: {
              sheetId: confirmedSheetId,
              dimension: "ROWS",
              startIndex: matchGroup.range.startIndex,
              endIndex: matchGroup.range.endIndex,
            },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        });
      }
    }
    if (rowsToClear.length > 0) {
      cleanupRequests.push({
        updateDimensionProperties: {
          range: {
            sheetId: confirmedSheetId,
            dimension: "ROWS",
            startIndex: rowsToClear[0] - 1,
            endIndex: rowsToClear[rowsToClear.length - 1],
          },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
    }

    // Execute structural group deletion / row unhiding FIRST while the sheet is idle (<1s),
    // then clear cell values SECOND so structural batchUpdate never blocks behind formula recalculation.
    if (cleanupRequests.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests: cleanupRequests },
          _skipFormulaRecompute: true,
        })
      ).catch(groupErr => console.warn("⚠️ Delete dimension group / unhide warning (non-fatal):", groupErr.message));
    }

    await withRetry(() =>
      sheets.spreadsheets.values.batchClear({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { ranges: clearRanges },
      })
    );
    if (restoreData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { valueInputOption: "USER_ENTERED", data: restoreData },
        })
      );
    }

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterIdClean, ["jobs", "invoices", "retainers", "cash"]);

    (async () => {
      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
      }

      await logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Deleted",
        summary: `Deleted retainer "${pJob || jobName}" (${rowsToClear.length} rows cleared) for ${pClient || tenantClient}`,
        details: { clientName: tenantClient, endClient: pClient, jobName: pJob || jobName, rowsToClear }
      });
    })().catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, clearedRows: rowsToClear.length });
  } catch (err) {
    console.error("❌ delete_retainer error:", err);
    return res.status(500).json({
      success: false,
      error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed deleting retainer."),
    });
  }
}

export async function handleUpdateVariableRetainerBase(req, res, sheets) {
  let {
    clientSheetId, masterSheetId, client, seriesName,
    effectiveMonth, effectiveYear, baseRevenue, baseDirectCosts,
    sendDay: rawSendDay, endDate: rawEndDate, noEndDate,
    jobUuid, retainerSeriesId,
  } = req.body;
  if (!clientSheetId || (!jobUuid && !retainerSeriesId && (!client || !seriesName)) || baseRevenue === undefined) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const newBaseRev = Math.round((parseFloat(String(baseRevenue ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const newBaseDC = Math.round((parseFloat(String(baseDirectCosts ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  if (newBaseRev <= 0 || newBaseDC < 0) {
    return res.status(400).json({ success: false, error: "Base revenue must be greater than zero and direct costs cannot be negative." });
  }

  const callerSession = req._liveSessionUser || req.sessionUser || getSessionUser(req);
  const callerIsAdmin = Boolean(!callerSession?.isReadOnly && (callerSession?.isAdmin || callerSession?.role === "Admin"));
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directBase = await updateVariableRetainerBaseDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: masterSheetId || "",
      client: client || "",
      clientName: req.body.clientName || "",
      seriesName: seriesName || "",
      effectiveMonth,
      effectiveYear,
      baseRevenue,
      baseDirectCosts,
      sendDay: rawSendDay,
      endDate: rawEndDate,
      noEndDate: Boolean(noEndDate),
      jobUuid: jobUuid || null,
      retainerSeriesId: retainerSeriesId || null,
      isAdmin: callerIsAdmin,
      sessionUser: callerSession || null,
      bookingOptions: req.body?.bookingOptions || null,
    });
    if (directBase?.handled) {
      if (!directBase.success) {
        const rawErr = directBase.error || "Failed updating variable retainer base";
        return res.status(directBase.statusCode || 400).json({
          success: false,
          ...(directBase.blocked ? { blocked: true } : {}),
          error: callerIsAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      await flushAndInvalidateRetainerCache_(
        sheets,
        sheetIdClean,
        masterSheetId || directBase.masterSheetId,
        ["retainers", "jobs", "invoices", "outgoings", "cash", "views"],
        directBase.clientName || req.body.clientName || ""
      );
      return res.status(200).json({
        success: true,
        updatedCount: directBase.updatedCount,
        trimmedCount: directBase.trimmedCount,
        grownCount: directBase.grownCount,
      });
    }
    let anchorRowNum = null;
    if (jobUuid || retainerSeriesId) {
      const anchor = await resolveRetainerAnchor_(sheetIdClean, {
        clientName: req.body.clientName || "",
        jobUuid,
        retainerSeriesId,
        fallbackClient: client || "",
        fallbackJobName: seriesName || "",
      });
      if (anchor?.parentRowNum) anchorRowNum = anchor.parentRowNum;
      if (!client && anchor?.client) client = anchor.client;
      if (!seriesName && anchor?.jobName) seriesName = anchor.jobName;
    }
    const resolvedMasterId =
      (masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null) ||
      (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName || ""));

    const [valResp, formResp, metaResp, tolerance] = await Promise.all([
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      }),
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:BJ5000",
        valueRenderOption: "FORMULA",
      }),
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        fields: "sheets(properties.sheetId,properties.title,properties.gridProperties)",
      }),
      getToleranceValues(sheets, resolvedMasterId || sheetIdClean),
    ]);

    const rows = valResp.data?.values || [];
    const formRows = formResp.data?.values || [];
    const confirmedSheet = (metaResp.data?.sheets || []).find(s => s.properties?.title === "Confirmed");
    if (!confirmedSheet) return res.status(400).json({ success: false, error: "Confirmed tab not found" });

    const allSeries = retFindVariableRetainerSeries(rows);
    const targetSeries = allSeries.find(
      s => (anchorRowNum && s.months.some(m => m.rowNum === anchorRowNum)) ||
        (s.client.toLowerCase() === String(client || "").trim().toLowerCase() &&
          s.seriesName.toLowerCase() === String(seriesName || "").trim().toLowerCase())
    );
    if (!targetSeries || targetSeries.months.length === 0) {
      return res.status(404).json({ success: false, error: "Variable retainer series not found." });
    }

    const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
    const parsedEnd = (noEndDate || isNoEndDateSentinel(rawEndDate))
      ? new Date(2050, 11, 31)
      : (rawEndDate ? retParseSheetDate(rawEndDate) : targetSeries.endDateObj);
    if (!parsedEnd) return res.status(400).json({ success: false, error: "Invalid end date" });
    const formattedEnd = retFmtDate(parsedEnd);
    const isNoEnd = Boolean(noEndDate || isNoEndDateSentinel(formattedEnd) || parsedEnd.getFullYear() >= 2050);
    const firstMonthStart =
      /** @type {any} */ (targetSeries).startDateObj ||
      targetSeries.months[0]?.startDate ||
      retParseSheetDate(targetSeries.months[0]?.row?.[37]);
    if (!isNoEnd && firstMonthStart && parsedEnd.getTime() < firstMonthStart.getTime()) {
      return res.status(400).json({ success: false, error: "End date cannot be earlier than start date." });
    }
    const newEndMonthVal = parsedEnd.getFullYear() * 12 + parsedEnd.getMonth();

    const parsedSendDay = parseInt(rawSendDay, 10);
    const newSendDay = (!isNaN(parsedSendDay) && parsedSendDay >= 1 && parsedSendDay <= 31)
      ? parsedSendDay
      : (targetSeries.sendDay || 28);
    const parsedDefDays = parseInt(String(tolerance?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
    const defaultDaysToPay = !isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;
    const expDay = parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? parseInt(tolerance.retainerExpenseDay, 10) : 28;

    const effMonthVal = (effectiveYear !== undefined && effectiveMonth !== undefined && effectiveYear !== "" && effectiveMonth !== "")
      ? (parseInt(effectiveYear, 10) * 12 + parseInt(effectiveMonth, 10))
      : null;

    const rowsToTrim = [];
    const batchData = [];
    let updatedCount = 0;

    for (const m of targetSeries.months) {
      const mStart = m.startDate || retParseSheetDate(m.row[37]);
      if (!mStart) continue;
      const mMonthVal = mStart.getFullYear() * 12 + mStart.getMonth();
      if (mMonthVal > newEndMonthVal) {
        rowsToTrim.push(m);
        continue;
      }

      const isEffective = effMonthVal === null || mMonthVal >= effMonthVal;
      const fRow = formRows[m.rowNum - 1] || [];
      const newTag = formatVariableRetainerTag({
        seriesName: targetSeries.seriesName,
        baseRev: isEffective ? newBaseRev : (m.vrMeta?.baseRev ?? newBaseRev),
        baseDC: isEffective ? newBaseDC : (m.vrMeta?.baseDC ?? newBaseDC),
        endDate: formattedEnd,
        noEndDate: isNoEnd,
        sendDay: newSendDay,
        overrideRev: Boolean(m.vrMeta?.overrideRev),
        overrideDc: Boolean(m.vrMeta?.overrideDc),
      });
      batchData.push({ range: `Confirmed!AE${m.rowNum}`, values: [[newTag]] });

      if (isEffective) {
        updatedCount++;
        const hasRealInv = [42, 49, 56].some((idx, sIdx) => {
          const r = String(m.row[idx] ?? "").trim();
          const st = String(m.row[idx + 3] ?? "").trim().toLowerCase();
          return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
        });
        const revFormula = String(fRow[32] ?? "").trim();
        const dcFormula = String(fRow[isJobCosting ? 10 : 33] ?? "").trim();
        const apFormula = String(fRow[41] ?? "").trim();

        if (!hasRealInv && !m.vrMeta?.overrideRev && !revFormula.startsWith("=")) {
          batchData.push({ range: `Confirmed!AG${m.rowNum}`, values: [[newBaseRev]] });
          const s1Ref = String(m.row[42] ?? "").trim();
          if ((!s1Ref || isPlaceholderInvoice(s1Ref)) && !apFormula.startsWith("=")) {
            const maxDim = new Date(mStart.getFullYear(), mStart.getMonth() + 1, 0).getDate();
            const sendDateStr = retFmtDate(new Date(mStart.getFullYear(), mStart.getMonth(), Math.min(newSendDay, maxDim)));
            batchData.push({ range: `Confirmed!AP${m.rowNum}`, values: [[newBaseRev]] });
            batchData.push({ range: `Confirmed!AR${m.rowNum}`, values: [[sendDateStr]] });
          }
        }

        // Check real bills on this month (parent + overflow) before modifying AH
        let realBillsTotal = 0;
        const monthGroupRows = [m.row, ...m.overflowRows.map(o => o.row)];
        for (const rArr of monthGroupRows) {
          for (const b of [75, 82, 89]) {
            const desc = String(rArr[b] ?? "").trim();
            const amt = retParseMoney(rArr[b + 1]);
            const st = String(rArr[b + 5] ?? "").trim().toLowerCase();
            const id = String(rArr[b + 6] ?? "").trim();
            if (amt > 0 && ((!isPlaceholderExpense(id, desc, st)) || st === "paid" || st === "received")) {
              realBillsTotal += amt;
            }
          }
        }
        if (!m.vrMeta?.overrideDc && !dcFormula.startsWith("=") && realBillsTotal <= newBaseDC + 0.01) {
          const dcColLetter = isJobCosting ? "K" : "AH";
          batchData.push({ range: `Confirmed!${dcColLetter}${m.rowNum}`, values: [[newBaseDC]] });
        }
      }
    }

    // Validate trimming
    for (const m of rowsToTrim) {
      const checkRows = [{ rowNum: m.rowNum, row: m.row }, ...m.overflowRows];
      const blocked = checkRows.find(cr => retRowHasRealData(cr.row));
      if (blocked) {
        return res.status(400).json({
          success: false,
          blocked: true,
          error: `Cannot shorten this variable retainer - row ${blocked.rowNum} already has a real invoice or expense recorded.`,
        });
      }
    }

    const clearRowNums = [];
    for (const m of rowsToTrim) {
      clearRowNums.push(m.rowNum, ...m.overflowRows.map(o => o.rowNum));
    }
    if (clearRowNums.length > 0) {
      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: "Confirmed",
        rowNums: clearRowNums,
        isJobCosting,
        includeCopiedCol: false,
      });
      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { ranges: clearRanges },
        })
      );
      if (restoreData.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: sheetIdClean,
            _skipFormulaRecompute: true,
            requestBody: { valueInputOption: "USER_ENTERED", data: restoreData },
          })
        );
      }
    }

    // Grow future runway if newEndMonthVal > last kept month
    const keptMonths = targetSeries.months.filter(m => {
      const d = m.startDate || retParseSheetDate(m.row[37]);
      return d && (d.getFullYear() * 12 + d.getMonth()) <= newEndMonthVal;
    });
    const lastKept = keptMonths[keptMonths.length - 1];
    const lastKeptDate = lastKept ? (lastKept.startDate || retParseSheetDate(lastKept.row[37])) : null;
    let grownCount = 0;
    if (lastKeptDate) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const maxFutureMonthVal = today.getFullYear() * 12 + today.getMonth() + 18;
      const targetLastVal = Math.min(newEndMonthVal, maxFutureMonthVal);
      const lastKeptVal = lastKeptDate.getFullYear() * 12 + lastKeptDate.getMonth();

      if (targetLastVal > lastKeptVal) {
        const freshAfterClear = clearRowNums.length > 0
          ? (await sheets.spreadsheets.values.get({ spreadsheetId: sheetIdClean, range: "Confirmed!A1:CR5000", valueRenderOption: "UNFORMATTED_VALUE" })).data?.values || rows
          : rows;
        const trueLastRow = await retFindTrueLastRow(sheets, sheetIdClean, freshAfterClear);
        const gridSheetId = confirmedSheet.properties.sheetId;
        const currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
        const toGrow = targetLastVal - lastKeptVal;
        if (currentMaxRows - (trueLastRow + 1) < toGrow) {
          await withRetry(() =>
            sheets.spreadsheets.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: {
                requests: [{
                  insertDimension: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + (toGrow - (currentMaxRows - (trueLastRow + 1)) + 5) },
                    inheritFromBefore: true,
                  },
                }],
              },
              _skipFormulaRecompute: true,
            })
          );
        }

        const aeTagNew = formatVariableRetainerTag({
          seriesName: targetSeries.seriesName,
          baseRev: newBaseRev,
          baseDC: newBaseDC,
          endDate: formattedEnd,
          noEndDate: isNoEnd,
          sendDay: newSendDay,
        });
        const vatClean = sanitizeFormulaInput(targetSeries.vat || "Yes");
        for (let k = 1; k <= toGrow; k++) {
          const mVal = lastKeptVal + k;
          const yr = Math.floor(mVal / 12);
          const mo = ((mVal % 12) + 12) % 12;
          const mStart = new Date(yr, mo, 1);
          const mEnd = new Date(yr, mo + 1, 0);
          const rNum = trueLastRow + k;
          const mJobName = formatVarRetainerMonthJobName(targetSeries.seriesName, mStart);
          const maxDim = mEnd.getDate();
          const invDateStr = retFmtDate(new Date(yr, mo, Math.min(newSendDay, maxDim)));
          const expDateStr = retFmtDate(new Date(yr, mo, Math.min(expDay, maxDim)));
          grownCount++;

          batchData.push(
            { range: `Confirmed!A${rNum}`, values: [[sanitizeFormulaInput(targetSeries.client)]] },
            { range: `Confirmed!B${rNum}`, values: [[sanitizeFormulaInput(mJobName)]] },
            ...(targetSeries.projectCode ? [{ range: `Confirmed!C${rNum}`, values: [[sanitizeFormulaInput(targetSeries.projectCode)]] }] : []),
            { range: `Confirmed!AE${rNum}`, values: [[aeTagNew]] },
            { range: `Confirmed!AI${rNum}`, values: [[vatClean]] },
            { range: `Confirmed!AJ${rNum}`, values: [["Retainer"]] },
            { range: `Confirmed!AP${rNum}:AT${rNum}`, values: [[newBaseRev, "", invDateStr, defaultDaysToPay, ""]] },
          );
          if (isJobCosting) {
            batchData.push(
              { range: `Confirmed!AG${rNum}`, values: [[newBaseRev]] },
              { range: `Confirmed!AL${rNum}`, values: [[retFmtDate(mStart)]] },
              { range: `Confirmed!AM${rNum}`, values: [[retFmtDate(mEnd)]] },
              ...(newBaseDC > 0 ? [{ range: `Confirmed!K${rNum}`, values: [[newBaseDC]] }] : []),
            );
            const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rNum, { hasExplicitContractorCosts: newBaseDC > 0 });
            for (const [fCol, fStr] of Object.entries(jcMap)) {
              batchData.push({ range: `Confirmed!${fCol}${rNum}`, values: [[fStr]] });
            }
          } else {
            batchData.push(
              { range: `Confirmed!AG${rNum}`, values: [[newBaseRev]] },
              { range: `Confirmed!AH${rNum}`, values: [[newBaseDC]] },
              { range: `Confirmed!AL${rNum}`, values: [[retFmtDate(mStart)]] },
              { range: `Confirmed!AM${rNum}`, values: [[retFmtDate(mEnd)]] },
            );
          }
          if (newBaseDC > 0) {
            const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mo];
            const yShort = String(yr).slice(-2);
            const rand4 = Math.floor(1000 + Math.random() * 9000);
            batchData.push({
              range: `Confirmed!BX${rNum}:CD${rNum}`,
              values: [["Placeholder - Direct cost", newBaseDC, vatClean, expDateStr, defaultDaysToPay, "", `PLACE-EXP-${mShort}-${yShort}-${rand4}`]],
            });
          }
        }
      }
    }

    if (batchData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { valueInputOption: "USER_ENTERED", data: batchData },
        })
      );
    }

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, resolvedMasterId, ["retainers", "jobs", "invoices", "outgoings", "cash", "views"]);
    return res.status(200).json({
      success: true,
      updatedCount,
      trimmedCount: clearRowNums.length,
      grownCount,
    });
  } catch (err) {
    console.error("❌ update_variable_retainer_base error:", err);
    return res.status(500).json({ success: false, error: callerIsAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed updating variable retainer") });
  }
}

export async function handleUpdateVariableRetainerMonth(req, res, sheets) {
  const { clientSheetId, masterSheetId, rowNum, revenue, directCosts, resetToBase = false, jobUuid, retainerSeriesId, retainerPeriodId } = req.body;
  let rNum = parseInt(rowNum, 10);
  const callerVarMo = req._liveSessionUser || req.sessionUser || getSessionUser(req);
  const isSysAdminMsg = Boolean(
    !callerVarMo?.isReadOnly && (callerVarMo?.isAdmin || callerVarMo?.role === "Admin")
  );
  if (!clientSheetId || (!jobUuid && !retainerSeriesId && !retainerPeriodId && (!rNum || rNum < 2))) {
    return res.status(400).json({
      success: false,
      error: isSysAdminMsg ? "Missing or invalid clientSheetId / rowNum" : "Missing or invalid job details",
    });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const isSysAdmin = isSysAdminMsg;
    const confirmFormulaOverride = req.body?.confirmFormulaOverride === true;
    const directMonth = await updateVariableRetainerMonthDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: masterSheetId || "",
      clientName: req.body?.clientName || "",
      rowNum: rNum,
      revenue,
      directCosts,
      resetToBase: Boolean(resetToBase),
      jobUuid: jobUuid || null,
      retainerSeriesId: retainerSeriesId || null,
      retainerPeriodId: retainerPeriodId || null,
      confirmFormulaOverride,
      isSysAdmin,
    });
    if (directMonth?.handled) {
      if (!directMonth.success) {
        const rawErr = directMonth.error || "Failed updating variable retainer month";
        return res.status(directMonth.statusCode || 400).json({
          success: false,
          ...(directMonth.requiresFormulaOverride
            ? {
              requiresFormulaOverride: true,
              formulaConflicts: directMonth.formulaConflicts || [],
            }
            : {}),
          error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId || directMonth.masterSheetId, ["retainers", "jobs", "invoices", "outgoings", "cash", "views"], directMonth.clientName || req.body?.clientName || "").catch(() => { });
      return res.status(200).json({
        success: true,
        rowNum: directMonth.rowNum,
        revenue: directMonth.revenue,
        directCosts: directMonth.directCosts,
        overrideRev: directMonth.overrideRev,
        overrideDc: directMonth.overrideDc,
      });
    }
    if (jobUuid || retainerSeriesId || retainerPeriodId) {
      const anchor = await resolveRetainerAnchor_(sheetIdClean, {
        clientName: req.body?.clientName || "",
        jobUuid,
        retainerSeriesId,
        retainerPeriodId,
        fallbackRowNum: rNum,
        fallbackParentRowNum: rNum,
      });
      if ((!rNum || rNum < 2) && (anchor.rowNum || anchor.parentRowNum)) {
        rNum = anchor.rowNum || anchor.parentRowNum;
      }
    }
    if (!rNum || rNum < 2) {
      return res.status(400).json({ success: false, error: "Missing or invalid clientSheetId / rowNum" });
    }
    const [valResp, formResp] = await Promise.all([
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: `Confirmed!A${rNum}:BJ${rNum}`,
        valueRenderOption: "UNFORMATTED_VALUE",
      }),
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: `Confirmed!A${rNum}:BJ${rNum}`,
        valueRenderOption: "FORMULA",
      }),
    ]);

    const row = valResp.data?.values?.[0] || [];
    const fRow = formResp.data?.values?.[0] || [];
    const headerResp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Confirmed!A1:AM1",
      valueRenderOption: "FORMATTED_VALUE",
    });
    const isJobCosting = isJobCostingStyle({ headers: headerResp.data?.values?.[0] || [] });

    const vrMeta = parseVariableRetainerTag(row[30]);
    if (!vrMeta || !String(row[35] || "").toLowerCase().includes("retainer")) {
      return res.status(400).json({ success: false, error: "Target row is not a variable retainer month." });
    }

    const sbCtxForExt = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean, clientName: req.body?.clientName || "" }).catch(() => null);
    const extLinksForRow = sbCtxForExt?.clientId
      ? await getJobExternalSheetLinks({ clientId: sbCtxForExt.clientId, tabName: "Confirmed", rowNum: rNum }).catch(() => null)
      : null;

    const curRevNum = Math.round(retParseMoney(row[32]) * 100) / 100;
    const curDCNum = Math.round(retParseMoney(row[33]) * 100) / 100;
    const targetRev = extLinksForRow?.revenue
      ? curRevNum
      : (resetToBase
        ? vrMeta.baseRev
        : Math.round((parseFloat(String(revenue ?? row[32] ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
    const targetDC = extLinksForRow?.directCosts
      ? curDCNum
      : (resetToBase
        ? vrMeta.baseDC
        : Math.round((parseFloat(String(directCosts ?? row[33] ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);

    if (targetRev < 0 || targetDC < 0) {
      return res.status(400).json({ success: false, error: "Revenue and direct costs cannot be negative." });
    }

    const revColIdx0 = 32;
    const dcColIdx0 = isJobCosting ? 10 : 33;
    const revFormula = String(fRow[revColIdx0] ?? "").trim();
    const dcFormula = String(fRow[dcColIdx0] ?? "").trim();
    const revHasFormula = revFormula.startsWith("=");
    const dcHasFormula = dcFormula.startsWith("=");
    const dcIsDefaultJcFormula = isOverridableJobCostingDefaultFormula_("Confirmed", dcColIdx0, dcFormula, isJobCosting);
    const revChanged = !extLinksForRow?.revenue && Math.abs(targetRev - curRevNum) > 0.005;
    const dcChanged = !extLinksForRow?.directCosts && Math.abs(targetDC - curDCNum) > 0.005;

    const formulaConflicts = [];
    if (revChanged && revHasFormula) {
      formulaConflicts.push({
        fieldName: "Revenue",
        colLetter: "AG",
        rowNum: rNum,
        formula: revFormula,
        isExternalOrCustomTab: formulaRefsExternalOrCustomTab_(revFormula),
      });
    }
    if (dcChanged && dcHasFormula && !dcIsDefaultJcFormula) {
      formulaConflicts.push({
        fieldName: "Direct costs",
        colLetter: isJobCosting ? "K" : "AH",
        rowNum: rNum,
        formula: dcFormula,
        isExternalOrCustomTab: formulaRefsExternalOrCustomTab_(dcFormula),
      });
    }
    if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
      const warn = buildFormulaOverrideWarningResponse({
        conflicts: formulaConflicts,
        isSysAdmin,
      });
      return res.status(warn.statusCode || 409).json({
        success: false,
        requiresFormulaOverride: true,
        formulaConflicts: warn.formulaConflicts || [],
        error: warn.error,
      });
    }

    const hasExplicitRev = revenue !== undefined && revenue !== null && String(revenue).trim() !== "";
    const hasExplicitDc = directCosts !== undefined && directCosts !== null && String(directCosts).trim() !== "";
    const newOverrideRev = extLinksForRow?.revenue
      ? Boolean(vrMeta.overrideRev)
      : resetToBase
        ? false
        : hasExplicitRev
          ? Math.abs(targetRev - vrMeta.baseRev) > 0.005
          : Boolean(vrMeta.overrideRev);
    const newOverrideDc = extLinksForRow?.directCosts
      ? Boolean(vrMeta.overrideDc)
      : resetToBase
        ? false
        : hasExplicitDc
          ? Math.abs(targetDC - vrMeta.baseDC) > 0.005
          : Boolean(vrMeta.overrideDc);
    const newTag = formatVariableRetainerTag({
      ...vrMeta,
      overrideRev: newOverrideRev,
      overrideDc: newOverrideDc,
    });

    const batchData = [
      { range: `Confirmed!AE${rNum}`, values: [[newTag]] },
    ];

    if (!extLinksForRow?.revenue && (!revHasFormula || (revChanged && confirmFormulaOverride))) {
      batchData.push({ range: `Confirmed!AG${rNum}`, values: [[targetRev]] });
    }
    if (!extLinksForRow?.directCosts && (!dcHasFormula || (dcChanged && confirmFormulaOverride && !dcIsDefaultJcFormula))) {
      batchData.push({ range: `Confirmed!${isJobCosting ? "K" : "AH"}${rNum}`, values: [[targetDC]] });
    }

    const s1Ref = String(row[42] ?? "").trim();
    const s1Status = String(row[45] ?? "").trim().toLowerCase();
    const apFormula = String(fRow[41] ?? "").trim();
    if ((!s1Ref || isPlaceholderInvoice(s1Ref, s1Status)) && !s1Status.includes("sent") && !s1Status.includes("paid") && !apFormula.startsWith("=")) {
      batchData.push({ range: `Confirmed!AP${rNum}`, values: [[targetRev]] });
    }

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: batchData },
      })
    );

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["retainers", "jobs", "invoices", "outgoings", "cash", "views"]).catch(() => { });
    return res.status(200).json({
      success: true,
      rowNum: rNum,
      revenue: targetRev,
      directCosts: targetDC,
      overrideRev: newOverrideRev,
      overrideDc: newOverrideDc,
    });
  } catch (err) {
    console.error("❌ update_variable_retainer_month error:", err);
    const isSysAdminErr = Boolean(
      !req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin")
    );
    return res.status(500).json({
      success: false,
      error: isSysAdminErr ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed updating variable retainer month"),
    });
  }
}

/**
 * Unified single-job save for a Variable Retainer series from Pulse Portal / PMA:
 * saves shared job metadata (Client, Job name, Project code, VAT, Date confirmed,
 * Product line, Lead source, End date / No end date), base forecast updates from an
 * effective month onward, per-month forecast overrides, and per-month invoice &
 * direct-cost changes (inserting overflow child rows when needed and keeping formula cells intact).
 */
export async function handleSaveVariableRetainerSeries_(req, res, sheets, { verifiedClientName = undefined, sessionUser = undefined } = {}) {
  const { clientSheetId, masterSheetId, clientName, job } = req.body || {};
  if (!clientSheetId || !job) {
    return res.status(400).json({ success: false, error: "clientSheetId and job object are required" });
  }

  const newClient = normalizeEditableClientName(job.client);
  const newSeriesName = String(job.jobName || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
  const allowBlank = Boolean(job.retainerSeriesId || job.jobUuid || (!normalizeEditableClientName(job.originalClient) && (job.originalJobName || job.sheetRow || job.varSeriesMonths?.some((m) => m?.jobUuid || m?.sheetRow))));
  if ((!newClient && !allowBlank) || !newSeriesName) {
    return res.status(400).json({ success: false, error: "Client name and job name are required." });
  }

  const newBaseRev = Math.round(retParseMoney(job.revenue) * 100) / 100;
  const newBaseDC = Math.round(retParseMoney(job.directCosts) * 100) / 100;
  if (!(newBaseRev > 0) || newBaseDC < 0) {
    return res.status(400).json({ success: false, error: "Base monthly revenue must be greater than zero and direct costs cannot be negative." });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directSave = await saveVariableRetainerSeriesDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: masterSheetId || "",
      clientName: verifiedClientName || clientName || "",
      job,
      sessionUser: sessionUser || null,
      bookingOptions: req.body?.bookingOptions || job?.bookingOptions || null,
    });
    if (directSave?.handled) {
      if (!directSave.success) {
        return res.status(directSave.statusCode || 400).json({
          success: false,
          ...(directSave.blocked ? { blocked: true } : {}),
          error: directSave.error || "Failed saving variable retainer series",
        });
      }
      const tenantClient = directSave.clientName || verifiedClientName || clientName || "Client";
      await flushAndInvalidateRetainerCache_(
        sheets,
        sheetIdClean,
        masterSheetId || directSave.masterSheetId,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"],
        tenantClient
      );
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "JOB",
        action: "JOB_MODIFIED",
        summary: `Updated variable retainer series "${newSeriesName}" for ${newClient}`,
        details: { client: newClient, jobName: newSeriesName, baseRevenue: newBaseRev, baseDirectCosts: newBaseDC },
        user: sessionUser?.name || sessionUser?.email || "",
      }).catch(() => { });
      return res.status(200).json({ success: true, sheetName: "Confirmed", childRowNumbers: [] });
    }
    const resolvedMasterId =
      (masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null) ||
      (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, verifiedClientName || clientName || ""));

    const [valResp, formResp, metaResp, tolerance] = await Promise.all([
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      }),
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:BJ5000",
        valueRenderOption: "FORMULA",
      }),
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        fields: "sheets(properties.sheetId,properties.title,properties.gridProperties)",
      }),
      getToleranceValues(sheets, resolvedMasterId || sheetIdClean),
    ]);

    const rows = valResp.data?.values || [];
    let formRows = formResp.data?.values || [];
    const confirmedSheet = (metaResp.data?.sheets || []).find(s => s.properties?.title === "Confirmed");
    if (!confirmedSheet) return res.status(400).json({ success: false, error: "Confirmed tab not found" });
    const gridSheetId = confirmedSheet.properties.sheetId;

    const searchClient = String(job.originalClient || newClient).trim().toLowerCase();
    const searchSeries = String(job.originalSeriesName || newSeriesName).trim().toLowerCase();
    const allSeries = retFindVariableRetainerSeries(rows);
    const targetSeries = allSeries.find(
      s => s.client.toLowerCase() === searchClient && s.seriesName.toLowerCase() === searchSeries
    );
    if (!targetSeries || targetSeries.months.length === 0) {
      return res.status(404).json({ success: false, error: "Variable retainer series not found." });
    }

    const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
    const isNoEnd = Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate));
    const parsedEnd = isNoEnd ? new Date(2050, 11, 31) : retParseSheetDate(job.endDate);
    if (!parsedEnd) return res.status(400).json({ success: false, error: "Invalid end date" });
    const firstMonthStart =
      /** @type {any} */ (targetSeries).startDateObj ||
      targetSeries.months[0]?.startDate ||
      retParseSheetDate(targetSeries.months[0]?.row?.[37]);
    if (!isNoEnd && firstMonthStart && parsedEnd.getTime() < firstMonthStart.getTime()) {
      return res.status(400).json({ success: false, error: "End date cannot be earlier than start date." });
    }
    const formattedEnd = retFmtDate(parsedEnd);
    const newEndMonthVal = parsedEnd.getFullYear() * 12 + parsedEnd.getMonth();

    const parsedSendDay = parseInt(job.sendDay, 10);
    const newSendDay = (!isNaN(parsedSendDay) && parsedSendDay >= 1 && parsedSendDay <= 31)
      ? Math.min(31, parsedSendDay)
      : (targetSeries.sendDay || 28);
    const parsedDefDays = parseInt(String(tolerance?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
    const defaultDaysToPay = !isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;
    const expDay = parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? Math.min(28, parseInt(tolerance.retainerExpenseDay, 10)) : 28;

    let effMonthVal = null;
    if (job.effectiveMonth && /^\d{4}-\d{2}$/.test(String(job.effectiveMonth).trim())) {
      const [ey, em] = String(job.effectiveMonth).trim().split("-").map(Number);
      effMonthVal = ey * 12 + (em - 1);
    }

    const rowsToTrim = [];
    const keptMonthsRaw = [];
    for (const m of targetSeries.months) {
      const mStart = m.startDate || retParseSheetDate(m.row[37]);
      if (!mStart) continue;
      const mMonthVal = mStart.getFullYear() * 12 + mStart.getMonth();
      if (mMonthVal > newEndMonthVal) rowsToTrim.push(m);
      else keptMonthsRaw.push({ ...m, mStart, mMonthVal });
    }

    for (const m of rowsToTrim) {
      const checkRows = [{ rowNum: m.rowNum, row: m.row }, ...m.overflowRows];
      const blocked = checkRows.find(cr => retRowHasRealData(cr.row));
      if (blocked) {
        return res.status(400).json({
          success: false,
          blocked: true,
          error: `Cannot shorten this variable retainer - month ending ${retFmtDate(m.startDate || new Date())} already has a real invoice or expense recorded.`,
        });
      }
    }

    // Group incoming invoices & expenses onto keptMonths
    const monthByRow = new Map();
    const monthByYm = new Map();
    for (const m of keptMonthsRaw) {
      monthByRow.set(m.rowNum, m);
      monthByYm.set(m.mMonthVal, m);
    }
    const nowDt = new Date();
    const curYm = nowDt.getFullYear() * 12 + nowDt.getMonth();
    const fallbackMonth = monthByYm.get(curYm) || keptMonthsRaw[0];

    const incomingInvsByRow = new Map();
    for (const inv of (Array.isArray(job.invoices) ? job.invoices : [])) {
      const amtNum = Math.round(retParseMoney(inv.amount) * 100) / 100;
      const refStr = String(inv.ref || "").trim();
      const dtStr = String(inv.sendDate || "").trim();
      const rechNum = Math.round(retParseMoney(inv.ofWhichRechgd) * 100) / 100;
      if (!refStr && amtNum === 0 && !dtStr && rechNum === 0) continue;

      let targetM = inv.monthRowNumber ? monthByRow.get(Number(inv.monthRowNumber)) : null;
      if (!targetM && dtStr) {
        const pd = retParseSheetDate(dtStr);
        if (pd) targetM = monthByYm.get(pd.getFullYear() * 12 + pd.getMonth()) || null;
      }
      if (!targetM) targetM = fallbackMonth;
      if (!targetM) continue;
      if (!incomingInvsByRow.has(targetM.rowNum)) incomingInvsByRow.set(targetM.rowNum, []);
      incomingInvsByRow.get(targetM.rowNum).push({
        amount: amtNum,
        ref: refStr,
        sendDate: dtStr ? (retFmtDate(retParseSheetDate(dtStr)) || dtStr) : "",
        days: resolveZeroSafeDaysString(inv.days, String(defaultDaysToPay ?? "30")),
        status: canonicalizeInvoiceStatus(String(inv.status || "").trim()),
        ofWhichRechgd: rechNum,
        costMonth: String(inv.costMonth || "").trim(),
      });
    }

    const incomingExpsByRow = new Map();
    for (const exp of (Array.isArray(job.directExpenses) ? job.directExpenses : [])) {
      const amtNum = Math.round(retParseMoney(exp.amount) * 100) / 100;
      const descStr = String(exp.desc || "").trim();
      const dtStr = String(exp.recDate || "").trim();
      const appIdStr = String(exp.appId || "").trim();
      if (!descStr && amtNum === 0 && !dtStr && !appIdStr) continue;

      let targetM = exp.monthRowNumber ? monthByRow.get(Number(exp.monthRowNumber)) : null;
      if (!targetM && dtStr) {
        const pd = retParseSheetDate(dtStr);
        if (pd) targetM = monthByYm.get(pd.getFullYear() * 12 + pd.getMonth()) || null;
      }
      if (!targetM) targetM = fallbackMonth;
      if (!targetM) continue;
      if (!incomingExpsByRow.has(targetM.rowNum)) incomingExpsByRow.set(targetM.rowNum, []);
      incomingExpsByRow.get(targetM.rowNum).push({
        desc: descStr,
        amount: amtNum,
        vat: String(exp.vat || "Yes").trim() || "Yes",
        recDate: dtStr ? (retFmtDate(retParseSheetDate(dtStr)) || dtStr) : "",
        days: resolveZeroSafeDaysString(exp.days, String(defaultDaysToPay ?? "30")),
        status: canonicalizeExpenseStatus(String(exp.status || "").trim()),
        appId: appIdStr,
      });
    }

    const readExistingInvsForMonth_ = (m) => {
      const out = [];
      for (const rArr of [m.row, ...m.overflowRows.map(o => o.row)]) {
        for (const base of [41, 48, 55]) {
          const amt = Math.round(retParseMoney(rArr[base]) * 100) / 100;
          const ref = String(rArr[base + 1] ?? "").trim();
          const sd = rArr[base + 2] ? (retFmtDate(retParseSheetDate(rArr[base + 2])) || String(rArr[base + 2]).trim()) : "";
          const days = String(rArr[base + 3] ?? "").trim();
          const st = canonicalizeInvoiceStatus(String(rArr[base + 4] ?? "").trim());
          const rech = Math.round(retParseMoney(rArr[base + 5]) * 100) / 100;
          const cm = String(rArr[base + 6] ?? "").trim();
          if (ref || amt !== 0 || sd || rech !== 0) {
            out.push({ amount: amt, ref, sendDate: sd, days, status: st, ofWhichRechgd: rech, costMonth: cm });
          }
        }
      }
      return out;
    };

    const readExistingExpsForMonth_ = (m) => {
      const out = [];
      for (const rArr of [m.row, ...m.overflowRows.map(o => o.row)]) {
        for (const base of [75, 82, 89]) {
          const desc = String(rArr[base] ?? "").trim();
          const amt = Math.round(retParseMoney(rArr[base + 1]) * 100) / 100;
          const vatV = String(rArr[base + 2] ?? "").trim();
          const rd = rArr[base + 3] ? (retFmtDate(retParseSheetDate(rArr[base + 3])) || String(rArr[base + 3]).trim()) : "";
          const days = String(rArr[base + 4] ?? "").trim();
          const st = canonicalizeExpenseStatus(String(rArr[base + 5] ?? "").trim());
          const appId = String(rArr[base + 6] ?? "").trim();
          if (desc || amt !== 0 || rd || appId) {
            out.push({ desc, amount: amt, vat: vatV, recDate: rd, days, status: st, appId });
          }
        }
      }
      return out;
    };

    const invListChanged_ = (a, b) => {
      if (a.length !== b.length) return true;
      for (let idx = 0; idx < a.length; idx++) {
        if (
          Math.abs((a[idx].amount || 0) - (b[idx].amount || 0)) > 0.01 ||
          a[idx].ref !== b[idx].ref ||
          a[idx].sendDate !== b[idx].sendDate ||
          String(a[idx].days || "30") !== String(b[idx].days || "30") ||
          a[idx].status !== b[idx].status ||
          Math.abs((a[idx].ofWhichRechgd || 0) - (b[idx].ofWhichRechgd || 0)) > 0.01 ||
          a[idx].costMonth !== b[idx].costMonth
        ) return true;
      }
      return false;
    };

    const expListChanged_ = (a, b) => {
      if (a.length !== b.length) return true;
      for (let idx = 0; idx < a.length; idx++) {
        if (
          a[idx].desc !== b[idx].desc ||
          Math.abs((a[idx].amount || 0) - (b[idx].amount || 0)) > 0.01 ||
          String(a[idx].vat || "Yes") !== String(b[idx].vat || "Yes") ||
          a[idx].recDate !== b[idx].recDate ||
          String(a[idx].days || "30") !== String(b[idx].days || "30") ||
          a[idx].status !== b[idx].status ||
          a[idx].appId !== b[idx].appId
        ) return true;
      }
      return false;
    };

    // Determine per-month change flags & required extra overflow child rows
    const monthPlan = keptMonthsRaw.map((m) => {
      const nextInvs = incomingInvsByRow.get(m.rowNum) || [];
      const curInvs = readExistingInvsForMonth_(m);
      const nextExps = incomingExpsByRow.get(m.rowNum) || [];
      const curExps = readExistingExpsForMonth_(m);
      const invsChanged = invListChanged_(curInvs, nextInvs);
      const expsChanged = expListChanged_(curExps, nextExps);
      const rowsNeededForInvs = invsChanged ? Math.max(1, Math.ceil(nextInvs.length / 3)) : 1;
      const rowsNeededForExps = expsChanged ? Math.max(1, Math.ceil(nextExps.length / 3)) : 1;
      const totalRowsNeeded = Math.max(1 + m.overflowRows.length, rowsNeededForInvs, rowsNeededForExps);
      const extraRowsToInsert = Math.max(0, totalRowsNeeded - (1 + m.overflowRows.length));
      return {
        origRowNum: m.rowNum,
        m,
        nextInvs,
        nextExps,
        invsChanged,
        expsChanged,
        extraRowsToInsert,
      };
    });

    // If any month needs additional overflow child rows, pull blank rows up bottom-up via moveDimension (never insertDimension mid-sheet)
    const insertions = monthPlan.filter(p => p.extraRowsToInsert > 0).sort((a, b) => b.m.rowNum - a.m.rowNum);
    if (insertions.length > 0) {
      let currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5002;
      const trueLastRow = await retFindTrueLastRow(sheets, sheetIdClean, rows);
      const totalExtra = insertions.reduce((sum, p) => sum + p.extraRowsToInsert, 0);
      const dimRequests = [];
      const requiredRows = Math.max(5002, trueLastRow + totalExtra + 15);
      if (currentMaxRows < requiredRows) {
        dimRequests.push({ insertDimension: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: requiredRows }, inheritFromBefore: true } }); // tail-capacity-append-only
        const calcsSheet = (metaResp.data?.sheets || []).find((s) => s.properties?.title === "ConfCalcs");
        const calcsRowCount = calcsSheet?.properties?.gridProperties?.rowCount || 0;
        if (calcsSheet?.properties?.sheetId !== undefined && calcsRowCount < requiredRows) {
          dimRequests.push({ insertDimension: { range: { sheetId: calcsSheet.properties.sheetId, dimension: "ROWS", startIndex: calcsRowCount, endIndex: requiredRows }, inheritFromBefore: true } }); // tail-capacity-append-only
        }
        currentMaxRows = requiredRows;
      }
      for (const p of insertions) {
        const lastRowNum = p.m.overflowRows.length > 0 ? p.m.overflowRows[p.m.overflowRows.length - 1].rowNum : p.m.rowNum;
        dimRequests.push(buildBlankPoolRowMoveRequest({ tabName: "Confirmed", sheetId: gridSheetId, destStartIndex0: lastRowNum, count: p.extraRowsToInsert, maxActiveRow1: trueLastRow + totalExtra, sheetRowCount: currentMaxRows }));
        dimRequests.push({ updateDimensionProperties: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: lastRowNum, endIndex: lastRowNum + p.extraRowsToInsert }, properties: { hiddenByUser: false }, fields: "hiddenByUser" } });
      }
      await withRetry(() => sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetIdClean, requestBody: { requests: dimRequests }, _skipFormulaRecompute: true }));
      // Update rowNum offsets after bottom-up insertions
      for (const ins of insertions) {
        const insertAfter = ins.m.overflowRows.length > 0
          ? ins.m.overflowRows[ins.m.overflowRows.length - 1].rowNum
          : ins.m.rowNum;
        const delta = ins.extraRowsToInsert;
        const justInserted = new Set();
        for (let k = 0; k < delta; k++) {
          const rec = { rowNum: insertAfter + 1 + k, row: [], newlyInserted: true };
          ins.m.overflowRows.push(rec);
          justInserted.add(rec);
        }
        for (const other of monthPlan) {
          if (other.m.rowNum > insertAfter) other.m.rowNum += delta;
          for (const ov of other.m.overflowRows) {
            if (!justInserted.has(ov) && ov.rowNum > insertAfter) ov.rowNum += delta;
          }
        }
        for (const tm of rowsToTrim) {
          if (tm.rowNum > insertAfter) tm.rowNum += delta;
          for (const ov of tm.overflowRows) {
            if (ov.rowNum > insertAfter) ov.rowNum += delta;
          }
        }
      }
      const fReload = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:BJ5000",
        valueRenderOption: "FORMULA",
      });
      formRows = fReload.data?.values || formRows;
    }

    // Forecast override map keyed by original rowNumber from UI
    const forecastEditMap = new Map();
    for (const vf of (Array.isArray(job.varMonthForecasts) ? job.varMonthForecasts : [])) {
      const rn = parseInt(vf.rowNumber, 10);
      if (rn >= 2) forecastEditMap.set(rn, vf);
    }

    const cleanProjectCode = sanitizeFormulaInput(String(job.projectCode ?? "").trim());
    const cleanLeadSrc = sanitizeFormulaInput(String(job.leadSource ?? "").trim());
    const cleanVat = sanitizeFormulaInput(String(job.vat || "Yes").trim() || "Yes");
    const cleanProdLine = sanitizeFormulaInput(String(job.productLine ?? "").trim());
    const parsedDateConf = job.dateConfirmed ? retParseSheetDate(job.dateConfirmed) : null;
    const formattedDateConf = parsedDateConf ? retFmtDate(parsedDateConf) : "";
    const hasAnyExistingDateConf = keptMonthsRaw.some(km => String(km.row[3] ?? "").trim() !== "");

    const sbCtxForSeriesExt = await resolveSupabaseSheetContext({
      spreadsheetId: sheetIdClean,
      clientName: verifiedClientName || clientName || "",
    }).catch(() => null);
    const extLinksSeriesMap = sbCtxForSeriesExt?.clientId
      ? await getExternalSheetLinksMapForClient(sbCtxForSeriesExt.clientId).catch(() => ({ byTabRow: {} }))
      : { byTabRow: {} };

    const batchData = [];
    const safeClientCell = sanitizeFormulaInput(newClient);

    for (let idx = 0; idx < monthPlan.length; idx++) {
      const plan = monthPlan[idx];
      const { origRowNum, m, nextInvs, nextExps, invsChanged, expsChanged } = plan;
      const rNum = m.rowNum;
      const rowExtLinks = extLinksSeriesMap?.byTabRow?.[`Confirmed:${origRowNum}`] || extLinksSeriesMap?.byTabRow?.[`Confirmed:${rNum}`] || null;
      const fRow = formRows[rNum - 1] || [];
      const mJobName = formatVarRetainerMonthJobName(newSeriesName, m.mStart);
      const safeJobCell = sanitizeFormulaInput(mJobName);
      const hadDateConf = String(m.row[3] ?? "").trim() !== "";
      const isEffectiveBase = effMonthVal === null || m.mMonthVal >= effMonthVal;

      // Update shared parent fields
      batchData.push(
        { range: `Confirmed!A${rNum}:C${rNum}`, values: [[safeClientCell, safeJobCell, cleanProjectCode]] },
        { range: `Confirmed!E${rNum}`, values: [[cleanLeadSrc]] },
        { range: `Confirmed!AI${rNum}:AJ${rNum}`, values: [[cleanVat, "Retainer"]] },
        { range: `Confirmed!AK${rNum}`, values: [[cleanProdLine]] }
      );
      if (hadDateConf || (!hasAnyExistingDateConf && idx === 0 && formattedDateConf)) {
        batchData.push({ range: `Confirmed!D${rNum}`, values: [[formattedDateConf]] });
      }
      for (const ov of m.overflowRows) {
        batchData.push(
          { range: `Confirmed!A${ov.rowNum}:B${ov.rowNum}`, values: [[safeClientCell, safeJobCell]] },
          { range: `Confirmed!AI${ov.rowNum}`, values: [[cleanVat]] }
        );
      }

      // Evaluate real invoices & real bills for this month (after any incoming changes)
      const effInvs = invsChanged ? nextInvs : readExistingInvsForMonth_(m);
      const realInvs = effInvs.filter(inv => {
        const r = String(inv.ref || "").trim();
        const st = String(inv.status || "").trim().toLowerCase();
        return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
      });
      const realInvFeeTotal = Math.round(realInvs.reduce((s, inv) => s + Math.max(0, (inv.amount || 0) - (inv.ofWhichRechgd || 0)), 0) * 100) / 100;

      const effExps = expsChanged ? nextExps : readExistingExpsForMonth_(m);
      const realBillsTotal = Math.round(
        effExps
          .filter(exp => {
            const st = String(exp.status || "").trim().toLowerCase();
            return (exp.amount || 0) > 0 && (!isPlaceholderExpense(exp.appId, exp.desc, st) || st === "paid" || st === "received");
          })
          .reduce((s, exp) => s + (exp.amount || 0), 0) * 100
      ) / 100;

      // Determine revenue, recharged expenses & direct costs forecast / override for this month
      const curRev = Math.round(retParseMoney(m.row[32]) * 100) / 100;
      const curDC = Math.round(retParseMoney(m.row[33]) * 100) / 100;
      const curRech = Math.round(retParseMoney(m.row[17]) * 100) / 100;
      const curJcContractor = isJobCosting ? Math.round(retParseMoney(m.row[10]) * 100) / 100 : curDC;
      const curJcExternal = isJobCosting ? Math.round(retParseMoney(m.row[16]) * 100) / 100 : 0;
      const vf = forecastEditMap.get(origRowNum);

      let targetRev = curRev;
      let targetDC = curDC;
      let targetRech = curRech;
      let targetJcContractor = curJcContractor;
      let targetJcExternal = curJcExternal;
      const hasJcSplitEdit = Boolean(
        isJobCosting && vf && (vf.contractorCosts !== undefined || vf.externalCosts !== undefined)
      );
      let nextOverrideRev = Boolean(m.vrMeta?.overrideRev);
      let nextOverrideDc = Boolean(m.vrMeta?.overrideDc);

      if (vf?.resetToBase) {
        targetRev = newBaseRev;
        targetDC = newBaseDC;
        targetRech = 0;
        targetJcContractor = newBaseDC;
        targetJcExternal = 0;
        nextOverrideRev = false;
        nextOverrideDc = false;
      } else {
        const uiRev = vf ? Math.round(retParseMoney(vf.revenue) * 100) / 100 : curRev;
        const uiOrigRev = vf ? Math.round(retParseMoney(vf.origRevenue) * 100) / 100 : curRev;
        const uiDc = vf ? Math.round(retParseMoney(vf.directCosts) * 100) / 100 : curDC;
        const uiOrigDc = vf ? Math.round(retParseMoney(vf.origDirectCosts) * 100) / 100 : curDC;

        if (vf && Math.abs(uiRev - uiOrigRev) > 0.01) {
          targetRev = uiRev;
          nextOverrideRev = Math.abs(uiRev - newBaseRev) > 0.005;
        } else if (isEffectiveBase && realInvs.length === 0 && !nextOverrideRev) {
          targetRev = newBaseRev;
        }

        if (hasJcSplitEdit) {
          targetJcContractor = vf.contractorCosts !== undefined
            ? Math.max(0, Math.round(retParseMoney(vf.contractorCosts) * 100) / 100)
            : curJcContractor;
          targetJcExternal = vf.externalCosts !== undefined
            ? Math.max(0, Math.round(retParseMoney(vf.externalCosts) * 100) / 100)
            : curJcExternal;
          const splitTotalDc = Math.round((targetJcContractor + targetJcExternal) * 100) / 100;
          if (Math.abs(splitTotalDc - uiOrigDc) > 0.01 || Math.abs(targetJcContractor - curJcContractor) > 0.01 || Math.abs(targetJcExternal - curJcExternal) > 0.01) {
            targetDC = splitTotalDc;
            nextOverrideDc = Math.abs(targetDC - newBaseDC) > 0.005;
          }
        } else if (vf && Math.abs(uiDc - uiOrigDc) > 0.01) {
          targetDC = uiDc;
          nextOverrideDc = Math.abs(uiDc - newBaseDC) > 0.005;
        } else if (isEffectiveBase && !nextOverrideDc && realBillsTotal <= newBaseDC + 0.01) {
          targetDC = newBaseDC;
        }

        if (vf && vf.rechargedExpenses !== undefined) {
          targetRech = Math.max(0, Math.round(retParseMoney(vf.rechargedExpenses) * 100) / 100);
        }
      }

      if (invsChanged && realInvs.length > 0 && realInvFeeTotal > 0 && !vf?.resetToBase) {
        targetRev = realInvFeeTotal;
      }
      if (realBillsTotal > targetDC + 0.01) {
        targetDC = realBillsTotal;
        if (isJobCosting) {
          targetJcContractor = Math.max(0, Math.round((targetDC - targetJcExternal) * 100) / 100);
        }
      }

      const revFormula = String(fRow[32] ?? "").trim();
      const dcFormula = String(fRow[isJobCosting ? 10 : 33] ?? "").trim();
      const rechFormula = String(fRow[17] ?? "").trim();
      const apFormula = String(fRow[41] ?? "").trim();

      if (rowExtLinks?.revenue) {
        targetRev = curRev;
        nextOverrideRev = Boolean(m.vrMeta?.overrideRev);
      }
      if (rowExtLinks?.directCosts) {
        targetDC = curDC;
        targetJcContractor = curJcContractor;
        targetJcExternal = curJcExternal;
        nextOverrideDc = Boolean(m.vrMeta?.overrideDc);
      }
      if (rowExtLinks?.rechargedExpenses || rechFormula.startsWith("=")) {
        targetRech = curRech;
      }

      if (!rowExtLinks?.revenue && !revFormula.startsWith("=") && Math.abs(targetRev - curRev) > 0.01) {
        batchData.push({ range: `Confirmed!AG${rNum}`, values: [[targetRev]] });
      }
      if (!rowExtLinks?.rechargedExpenses && !rechFormula.startsWith("=") && Math.abs(targetRech - curRech) > 0.01) {
        batchData.push({ range: `Confirmed!R${rNum}`, values: [[targetRech > 0 ? targetRech : ""]] });
      }
      const jcSplitChanged =
        isJobCosting &&
        (Math.abs(targetJcContractor - curJcContractor) > 0.01 || Math.abs(targetJcExternal - curJcExternal) > 0.01);
      if (!rowExtLinks?.directCosts && !dcFormula.startsWith("=") && (Math.abs(targetDC - curDC) > 0.01 || jcSplitChanged)) {
        if (isJobCosting) {
          const effK = hasJcSplitEdit || vf?.resetToBase || targetJcExternal > 0 ? targetJcContractor : targetDC;
          batchData.push({ range: `Confirmed!K${rNum}`, values: [[effK > 0 ? effK : ""]] });
          batchData.push({ range: `Confirmed!Q${rNum}`, values: [[targetJcExternal > 0 ? targetJcExternal : ""]] });
        } else {
          batchData.push({ range: `Confirmed!AH${rNum}`, values: [[targetDC]] });
        }
      }

      const monthBaseRevTag = isEffectiveBase ? newBaseRev : (m.vrMeta?.baseRev ?? newBaseRev);
      const monthBaseDcTag = isEffectiveBase ? newBaseDC : (m.vrMeta?.baseDC ?? newBaseDC);
      const newTag = formatVariableRetainerTag({
        seriesName: newSeriesName,
        baseRev: monthBaseRevTag,
        baseDC: monthBaseDcTag,
        endDate: formattedEnd,
        noEndDate: isNoEnd,
        sendDay: newSendDay,
        overrideRev: nextOverrideRev,
        overrideDc: nextOverrideDc,
      });
      batchData.push({ range: `Confirmed!AE${rNum}`, values: [[newTag]] });

      // Write changed invoices across parent + overflow rows (or update Slot 1 planned forecast if rev changed)
      if (invsChanged) {
        const allMonthRows = [m, ...m.overflowRows];
        const invCols = [
          { start: "AP", end: "AV" },
          { start: "AW", end: "BC" },
          { start: "BD", end: "BJ" },
        ];
        allMonthRows.forEach((mr, rOffset) => {
          const mrForm = formRows[mr.rowNum - 1] || [];
          invCols.forEach((sc, sIdx) => {
            const slotIdx = rOffset * 3 + sIdx;
            const item = nextInvs[slotIdx];
            const firstCellFormula = sIdx === 0 && rOffset === 0 ? String(mrForm[41] ?? "").trim() : "";
            if (item) {
              const refFormatted = formatInvoiceRefForSheet(item.ref);
              const amtVal = (firstCellFormula.startsWith("=") && sIdx === 0 && rOffset === 0) ? firstCellFormula : item.amount;
              batchData.push({
                range: `Confirmed!${sc.start}${mr.rowNum}:${sc.end}${mr.rowNum}`,
                values: [[
                  amtVal,
                  sanitizeFormulaInput(refFormatted),
                  sanitizeFormulaInput(item.sendDate),
                  resolveZeroSafeDaysString(item.days, String(defaultDaysToPay ?? "30")),
                  sanitizeFormulaInput(item.status),
                  item.ofWhichRechgd > 0 ? item.ofWhichRechgd : "",
                  sanitizeFormulaInput(item.costMonth),
                ]],
              });
            } else if (!firstCellFormula.startsWith("=")) {
              batchData.push({
                range: `Confirmed!${sc.start}${mr.rowNum}:${sc.end}${mr.rowNum}`,
                values: [["", "", "", "", "", "", ""]],
              });
            }
          });
        });
      } else if (realInvs.length === 0 && !apFormula.startsWith("=")) {
        const s1Ref = String(m.row[42] ?? "").trim();
        const s1Status = String(m.row[45] ?? "").trim().toLowerCase();
        if ((!s1Ref || isPlaceholderInvoice(s1Ref, s1Status)) && !s1Status.includes("sent") && !s1Status.includes("paid")) {
          const totalBillableMonth = Math.round((targetRev + targetRech) * 100) / 100;
          const maxDim = new Date(m.mStart.getFullYear(), m.mStart.getMonth() + 1, 0).getDate();
          const sendDateStr = retFmtDate(new Date(m.mStart.getFullYear(), m.mStart.getMonth(), Math.min(newSendDay, maxDim)));
          batchData.push(
            { range: `Confirmed!AP${rNum}`, values: [[totalBillableMonth]] },
            { range: `Confirmed!AR${rNum}`, values: [[sendDateStr]] },
            { range: `Confirmed!AU${rNum}`, values: [[targetRech > 0 ? targetRech : ""]] }
          );
        }
      }

      // Write changed direct expenses across parent + overflow rows
      if (expsChanged) {
        const allMonthRows = [m, ...m.overflowRows];
        const expCols = [
          { start: "BX", end: "CD" },
          { start: "CE", end: "CK" },
          { start: "CL", end: "CR" },
        ];
        allMonthRows.forEach((mr, rOffset) => {
          expCols.forEach((sc, sIdx) => {
            const slotIdx = rOffset * 3 + sIdx;
            const item = nextExps[slotIdx];
            if (item) {
              batchData.push({
                range: `Confirmed!${sc.start}${mr.rowNum}:${sc.end}${mr.rowNum}`,
                values: [[
                  formatTextForSheetUserEntered(item.desc),
                  item.amount,
                  formatTextForSheetUserEntered(item.vat || "Yes"),
                  sanitizeFormulaInput(item.recDate),
                  resolveZeroSafeDaysString(item.days, String(defaultDaysToPay ?? "30")),
                  formatTextForSheetUserEntered(item.status),
                  formatTextForSheetUserEntered(item.appId),
                ]],
              });
            } else {
              batchData.push({
                range: `Confirmed!${sc.start}${mr.rowNum}:${sc.end}${mr.rowNum}`,
                values: [["", "", "", "", "", "", ""]],
              });
            }
          });
        });
      }
    }

    // Clear any shortened tail months (already verified safe above)
    const clearRowNums = [];
    for (const m of rowsToTrim) {
      clearRowNums.push(m.rowNum, ...m.overflowRows.map(o => o.rowNum));
    }
    if (clearRowNums.length > 0) {
      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: "Confirmed",
        rowNums: clearRowNums,
        isJobCosting,
        includeCopiedCol: false,
      });
      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { ranges: clearRanges },
        })
      );
      if (restoreData.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: sheetIdClean,
            _skipFormulaRecompute: true,
            requestBody: { valueInputOption: "USER_ENTERED", data: restoreData },
          })
        );
      }
    }

    // Grow future runway if extended up to min(endDate, currentMonth + 18)
    const lastKept = monthPlan[monthPlan.length - 1];
    if (lastKept) {
      const maxFutureMonthVal = nowDt.getFullYear() * 12 + nowDt.getMonth() + 18;
      const targetLastVal = Math.min(newEndMonthVal, maxFutureMonthVal);
      const lastKeptVal = lastKept.m.mMonthVal;
      if (targetLastVal > lastKeptVal) {
        const freshAfterOps = (await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:CR5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        })).data?.values || rows;
        const trueLastRow = await retFindTrueLastRow(sheets, sheetIdClean, freshAfterOps);
        const currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
        const toGrow = targetLastVal - lastKeptVal;
        if (currentMaxRows - (trueLastRow + 1) < toGrow) {
          await withRetry(() =>
            sheets.spreadsheets.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: {
                requests: [{
                  insertDimension: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + (toGrow - (currentMaxRows - (trueLastRow + 1)) + 5) },
                    inheritFromBefore: true,
                  },
                }],
              },
              _skipFormulaRecompute: true,
            })
          );
        }
        const aeTagNew = formatVariableRetainerTag({
          seriesName: newSeriesName,
          baseRev: newBaseRev,
          baseDC: newBaseDC,
          endDate: formattedEnd,
          noEndDate: isNoEnd,
          sendDay: newSendDay,
        });
        for (let k = 1; k <= toGrow; k++) {
          const mVal = lastKeptVal + k;
          const yr = Math.floor(mVal / 12);
          const mo = ((mVal % 12) + 12) % 12;
          const mStart = new Date(yr, mo, 1);
          const mEnd = new Date(yr, mo + 1, 0);
          const rNum = trueLastRow + k;
          const mJobName = formatVarRetainerMonthJobName(newSeriesName, mStart);
          const maxDim = mEnd.getDate();
          const invDateStr = retFmtDate(new Date(yr, mo, Math.min(newSendDay, maxDim)));
          const expDateStr = retFmtDate(new Date(yr, mo, Math.min(expDay, maxDim)));
          batchData.push(
            { range: `Confirmed!A${rNum}:C${rNum}`, values: [[safeClientCell, sanitizeFormulaInput(mJobName), cleanProjectCode]] },
            { range: `Confirmed!E${rNum}`, values: [[cleanLeadSrc]] },
            { range: `Confirmed!AE${rNum}`, values: [[aeTagNew]] },
            { range: `Confirmed!AI${rNum}:AK${rNum}`, values: [[cleanVat, "Retainer", cleanProdLine]] },
            { range: `Confirmed!AP${rNum}:AT${rNum}`, values: [[newBaseRev, "", invDateStr, defaultDaysToPay, ""]] }
          );
          if (isJobCosting) {
            batchData.push(
              { range: `Confirmed!AG${rNum}`, values: [[newBaseRev]] },
              { range: `Confirmed!AL${rNum}:AM${rNum}`, values: [[retFmtDate(mStart), retFmtDate(mEnd)]] },
              ...(newBaseDC > 0 ? [{ range: `Confirmed!K${rNum}`, values: [[newBaseDC]] }] : [])
            );
            const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rNum, { hasExplicitContractorCosts: newBaseDC > 0 });
            for (const [fCol, fStr] of Object.entries(jcMap)) {
              batchData.push({ range: `Confirmed!${fCol}${rNum}`, values: [[fStr]] });
            }
          } else {
            batchData.push(
              { range: `Confirmed!AG${rNum}:AH${rNum}`, values: [[newBaseRev, newBaseDC]] },
              { range: `Confirmed!AL${rNum}:AM${rNum}`, values: [[retFmtDate(mStart), retFmtDate(mEnd)]] }
            );
          }
          if (newBaseDC > 0) {
            const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mo];
            const rand4 = Math.floor(1000 + Math.random() * 9000);
            batchData.push({
              range: `Confirmed!BX${rNum}:CD${rNum}`,
              values: [["Placeholder - Direct cost", newBaseDC, cleanVat, expDateStr, defaultDaysToPay, "", `PLACE-EXP-${mShort}-${String(yr).slice(-2)}-${rand4}`]],
            });
          }
        }
      }
    }

    if (batchData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { valueInputOption: "USER_ENTERED", data: batchData },
        })
      );
    }

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, resolvedMasterId, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]);
    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: verifiedClientName || clientName || "Client",
      category: "JOB",
      action: "JOB_MODIFIED",
      summary: `Updated variable retainer series "${newSeriesName}" for ${newClient}`,
      details: { client: newClient, jobName: newSeriesName, baseRevenue: newBaseRev, baseDirectCosts: newBaseDC },
      user: sessionUser?.name || sessionUser?.email || "",
    }).catch(() => { });

    return res.status(200).json({ success: true, sheetName: "Confirmed", childRowNumbers: [] });
  } catch (err) {
    console.error("❌ handleSaveVariableRetainerSeries_ error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleConvertJobToVariableRetainer(req, res, sheets) {
  const {
    clientSheetId,
    masterSheetId = "",
    clientName = "",
    tabName = "Confirmed",
    rowNum: rawRowNum = null,
    rowNumber: rawRowNumber = null,
    jobUuid = null,
    client = "",
    jobName = "",
    expectedClient = "",
    expectedJobName = "",
    expectedProjectCode = "",
    projectCode,
    leadSource,
    productLine,
    vat,
    baseRevenue,
    baseDirectCosts,
    startDate,
    endDate,
    noEndDate = false,
    invoiceSendDay = null,
    dateConfirmed = "",
    likelihood,
    isPortal = false,
  } = req.body || {};

  const effectiveRowNum = rawRowNum ?? rawRowNumber ?? null;
  if (!clientSheetId || (effectiveRowNum === null && !jobUuid)) {
    return res.status(400).json({ success: false, error: "Missing required job identifier." });
  }

  const callerSession = req._liveSessionUser || req.sessionUser || getSessionUser(req);
  const callerIsAdmin = Boolean(!callerSession?.isReadOnly && (callerSession?.isAdmin || callerSession?.role === "Admin"));
  const effectiveTab = String(tabName || "").trim().toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";

  try {
    const rawSheet = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const sheetIdClean = unwrapSheetId(rawSheet) || rawSheet;
    const rawMaster = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
    const masterIdClean = rawMaster ? (unwrapSheetId(rawMaster) || rawMaster) : "";

    const directRes = await convertJobToVariableRetainerDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: masterIdClean,
      clientName,
      tabName: effectiveTab,
      rowNum: effectiveRowNum,
      jobUuid,
      client,
      jobName,
      expectedClient,
      expectedJobName,
      expectedProjectCode,
      projectCode,
      leadSource,
      productLine,
      vat,
      baseRevenue,
      baseDirectCosts,
      startDate,
      endDate,
      noEndDate,
      invoiceSendDay,
      dateConfirmed,
      likelihood,
      isAdmin: callerIsAdmin,
    });

    if (directRes?.handled) {
      if (!directRes.success) {
        return res.status(directRes.statusCode || 400).json({
          success: false,
          error: directRes.error || "Failed to convert job to variable retainer",
          ...(directRes.code ? { code: directRes.code } : {}),
        });
      }
      memoryCache.del(`deleted_job_rows:${sheetIdClean}:${effectiveTab.toLowerCase()}`);
      const tenantClient = directRes.clientName || clientName || "Client";
      await flushAndInvalidateRetainerCache_(
        sheets,
        sheetIdClean,
        masterIdClean || directRes.masterSheetId,
        ["retainers", "jobs", "invoices", "outgoings", "cash", "views"],
        tenantClient
      );
      if (isPortal) {
        const { logPulseActivity } = await import("./pulseLogger.js");
        logPulseActivity(sheets, {
          clientName: tenantClient,
          category: "JOB",
          action: "JOB_CONVERTED_VARIABLE_RETAINER",
          summary: `Converted ${effectiveTab} job "${directRes.seriesName || jobName || "Job"}" to variable-rate retainer`,
          details: {
            tabName: effectiveTab,
            seriesName: directRes.seriesName,
            rowNumber: directRes.rowNumber,
            preservedInvoiceCount: directRes.preservedInvoiceCount,
            preservedExpenseCount: directRes.preservedExpenseCount,
          },
          user: callerSession?.name || callerSession?.email || "",
        }).catch(() => { });
      } else {
        logPmaActivity(sheets, {
          automationCommanderSheetId: req.body?.automationCommanderSheetId,
          clientName: tenantClient,
          category: "RETAINER",
          action: "Converted to Variable Retainer",
          summary: `Converted ${effectiveTab} job "${directRes.seriesName || jobName || "Job"}" to variable-rate retainer`,
          details: {
            tabName: effectiveTab,
            seriesName: directRes.seriesName,
            rowNumber: directRes.rowNumber,
            preservedInvoiceCount: directRes.preservedInvoiceCount,
            preservedExpenseCount: directRes.preservedExpenseCount,
          },
          user: callerSession?.name || callerSession?.email || "",
        }).catch(() => { });
      }
      const { handled: _h, statusCode: _s, ...payload } = directRes;
      return res.status(200).json(payload);
    }

    // Legacy Google Sheets conversion path
    const resolvedMasterId =
      masterIdClean || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, clientName));
    if (resolvedMasterId) {
      const locks = await checkAllGASLocks(sheets, resolvedMasterId);
      if (locks.invoice.locked) return res.status(400).json({ success: false, error: locks.invoice.message });
      if (locks.expense.locked) return res.status(400).json({ success: false, error: locks.expense.message });
      if (locks.crm.locked) return res.status(400).json({ success: false, error: locks.crm.message });
    }

    const parsedRow = parseInt(effectiveRowNum, 10);
    let relationalAnchor = null;
    if (jobUuid) {
      relationalAnchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName,
        jobUuid,
        expectedTabName: effectiveTab,
        fallbackRowNum: !isNaN(parsedRow) && parsedRow >= 2 ? parsedRow : null,
      }).catch(() => null);
    }
    const targetRow = relationalAnchor?.rowNum || (!isNaN(parsedRow) && parsedRow >= 2 ? parsedRow : null);
    if (!targetRow || targetRow < 2) {
      return res.status(400).json({ success: false, error: "Valid job row is required." });
    }

    const [metaResp, valResp, formResp, kiResp, tolerance, sbCtxForExt] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: sheetIdClean,
          fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${effectiveTab}!A1:CR5000`,
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${effectiveTab}!A1:AN5000`,
          valueRenderOption: "FORMULA",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "KeyInfo!Q8:Q9",
          valueRenderOption: "FORMATTED_VALUE",
        })
      ).catch(() => null),
      getToleranceValues(sheets, resolvedMasterId || sheetIdClean),
      resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean, clientName }).catch(() => null),
    ]);

    const targetSheetObj = (metaResp.data?.sheets || []).find((s) => s.properties?.title === effectiveTab);
    if (!targetSheetObj) {
      return res.status(404).json({ success: false, error: `${effectiveTab} tab not found` });
    }
    const gridSheetId = targetSheetObj.properties.sheetId;
    const rows = valResp.data?.values || [];
    const formRows = formResp.data?.values || [];
    const parentIdx = targetRow - 1;
    const parentRow = rows[parentIdx] || [];
    const parentFormRow = formRows[parentIdx] || [];
    const parentClient = String(parentRow[0] || "").trim();
    const parentJobName = String(parentRow[1] || "").trim();
    if (!parentClient && !parentJobName) {
      return res.status(404).json({ success: false, error: "Job not found." });
    }

    const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
    const anchorRowSet = new Set(
      Array.isArray(relationalAnchor?.rowNums)
        ? relationalAnchor.rowNums.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 2)
        : []
    );

    const groupRowNums = [targetRow];
    for (let ci = parentIdx + 1; ci < rows.length; ci++) {
      if (
        isContiguousJobChildRow({
          row: rows[ci] || [],
          candidateRowNum: ci + 1,
          parentClient,
          parentJobName,
          isConfirmedTab: effectiveTab === "Confirmed",
          isJobCosting,
          anchorRowSet,
        })
      ) {
        groupRowNums.push(ci + 1);
      } else {
        break;
      }
    }

    const rawInvoices = [];
    const rawExpenses = [];
    for (const rNum of groupRowNums) {
      const rArr = rows[rNum - 1] || [];
      for (const base of [41, 48, 55]) {
        const amt = rArr[base];
        const ref = rArr[base + 1];
        const sd = rArr[base + 2];
        const days = rArr[base + 3];
        const st = rArr[base + 4];
        const rech = effectiveTab === "Confirmed" ? rArr[base + 5] : 0;
        const cm = effectiveTab === "Confirmed" ? rArr[base + 6] : "";
        if (String(ref ?? "").trim() || retParseMoney(amt) !== 0 || String(sd ?? "").trim() || String(st ?? "").trim() || retParseMoney(rech) !== 0) {
          rawInvoices.push({ amount: amt, ref, sendDate: sd, days, status: st, ofWhichRechgd: rech, costMonth: cm });
        }
      }
      for (const base of [75, 82, 89]) {
        const desc = rArr[base];
        const amt = rArr[base + 1];
        const eVat = rArr[base + 2];
        const rd = rArr[base + 3];
        const days = rArr[base + 4];
        const st = rArr[base + 5];
        const appId = rArr[base + 6];
        if (String(desc ?? "").trim() || retParseMoney(amt) !== 0 || String(rd ?? "").trim() || String(st ?? "").trim() || String(appId ?? "").trim()) {
          rawExpenses.push({ desc, amount: amt, vat: eVat, recDate: rd, days, status: st, appId });
        }
      }
    }

    const kiRows = kiResp?.data?.values || [];
    const crmTool = String(kiRows[0]?.[0] || "None").trim() || "None";
    const crmDrives = String(kiRows[1]?.[0] || "NA").trim() || "NA";
    const hasCrmCode = Boolean(String(parentRow[2] || "").trim());
    const isCrmBlocked = Boolean(hasCrmCode && hasActiveCrmIntegration(crmTool) && isCrmDrivenTab(effectiveTab.toLowerCase(), crmDrives));
    const extLinks = sbCtxForExt?.clientId
      ? await getJobExternalSheetLinks({ clientId: sbCtxForExt.clientId, jobUuid, tabName: effectiveTab, rowNum: targetRow }).catch(() => null)
      : null;
    const hasExternalSheetLinks = Boolean(
      extLinks?.revenue?.spreadsheetId || extLinks?.directCosts?.spreadsheetId || extLinks?.revenue?.linked || extLinks?.directCosts?.linked
    );
    const copiedVal = effectiveTab === "Pipeline" ? String(parentRow[107] || "").trim() : "";

    const elig = evaluateVariableRetainerConversionEligibility({
      isVariableRetainer: Boolean(parseVariableRetainerTag(parentRow[30])),
      isVariableRetainerSeries: false,
      isPipeline: effectiveTab === "Pipeline",
      isReadOnly: false,
      isCrmDeal: isCrmBlocked,
      copiedToConf: /** @type {any} */ (copiedVal),
      hasExternalSheetLinks,
      invoices: rawInvoices,
      expenses: rawExpenses,
      isAdmin: callerIsAdmin,
    });
    if (!elig.eligible) {
      return res.status(400).json({ success: false, error: elig.reason, code: elig.code });
    }

    const finalClientRaw = String(client || parentClient).trim();
    const finalJobNameRaw = String(jobName || parentJobName).replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
    if (!finalClientRaw || !finalJobNameRaw) {
      return res.status(400).json({ success: false, error: "Client name and job name are required." });
    }
    const finalProjectCode = sanitizeFormulaInput(String(projectCode !== undefined ? projectCode : (parentRow[2] || "")).trim());
    const finalLeadSource = sanitizeFormulaInput(String(leadSource !== undefined ? leadSource : (parentRow[4] || "")).trim());
    const finalProductLine = sanitizeFormulaInput(String(productLine !== undefined ? productLine : (parentRow[36] || "")).trim());
    const finalVat = sanitizeFormulaInput(String(vat !== undefined ? vat : (parentRow[34] || "Yes")).trim() || "Yes");

    const rawRevInput = baseRevenue !== undefined && baseRevenue !== null && String(baseRevenue).trim() !== ""
      ? baseRevenue
      : (parentRow[32] || (isJobCosting ? parentRow[8] : ""));
    const rawDcInput = baseDirectCosts !== undefined && baseDirectCosts !== null && String(baseDirectCosts).trim() !== ""
      ? baseDirectCosts
      : (isJobCosting ? (parentRow[10] || parentRow[33]) : parentRow[33]);
    const finalBaseRev = Math.round(retParseMoney(rawRevInput) * 100) / 100;
    const finalBaseDC = Math.round(retParseMoney(rawDcInput) * 100) / 100;
    if (!(finalBaseRev > 0) || finalBaseDC < 0) {
      return res.status(400).json({ success: false, error: "Base monthly revenue must be greater than zero and direct costs cannot be negative." });
    }

    const rawStartInput = startDate !== undefined && startDate !== null && String(startDate).trim() !== ""
      ? startDate
      : (parentRow[37] || (isJobCosting ? parentRow[5] : ""));
    const parsedStart = retParseSheetDate(rawStartInput);
    if (!parsedStart) {
      return res.status(400).json({ success: false, error: "Please enter a valid start date." });
    }

    const rawEndInput = endDate !== undefined && endDate !== null && String(endDate).trim() !== ""
      ? endDate
      : (parentRow[38] || (isJobCosting ? parentRow[6] : ""));
    const finalNoEndDate = Boolean(noEndDate || isNoEndDateSentinel(rawEndInput));
    const parsedEnd = finalNoEndDate ? new Date(2050, 11, 31) : retParseSheetDate(rawEndInput);
    if (!parsedEnd || parsedEnd.getTime() < parsedStart.getTime()) {
      return res.status(400).json({ success: false, error: "End date must be on or after the start date." });
    }
    const formattedStart = retFmtDate(parsedStart);
    const formattedEnd = finalNoEndDate ? NO_END_DATE_SHEET_VALUE : retFmtDate(parsedEnd);

    const b51Day = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
    const parsedDay = parseInt(invoiceSendDay, 10);
    const finalSendDay = !isNaN(parsedDay) && parsedDay >= 1 && parsedDay <= 31 ? parsedDay : b51Day;
    const parsedDefDays = parseInt(String(tolerance?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
    const defaultDaysToPay = !isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;
    const expDay = parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? parseInt(tolerance.retainerExpenseDay, 10) : 28;

    if (effectiveTab === "Pipeline") {
      const aeTag = formatVariableRetainerTag({
        seriesName: finalJobNameRaw,
        baseRev: finalBaseRev,
        baseDC: finalBaseDC,
        endDate: formattedEnd,
        noEndDate: finalNoEndDate,
        sendDay: finalSendDay,
      });

      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
      const propInvDate = parsedStart < currentMonthStart ? new Date(today.getFullYear(), today.getMonth(), 5) : parsedStart;
      const propInvDateStr = retFmtDate(propInvDate);
      const propExpDateStr = retFmtDate(
        new Date(parsedStart.getFullYear(), parsedStart.getMonth(), Math.min(expDay, new Date(parsedStart.getFullYear(), parsedStart.getMonth() + 1, 0).getDate()))
      );

      const nextInvs = [...elig.realInvoices];
      if (nextInvs.length === 0 && finalBaseRev > 0.01) {
        const rand4 = Math.floor(1000 + Math.random() * 9000);
        nextInvs.push(/** @type {any} */ ({
          amount: finalBaseRev,
          ref: `PLACE-INV-VAR-${rand4}`,
          sendDate: propInvDateStr,
          days: String(defaultDaysToPay),
          status: "",
        }));
      }
      const nextExps = [...elig.realExpenses];
      const realBillsTotal = Math.round(nextExps.reduce((s, e) => s + (parseFloat(String(e.amount)) || 0), 0) * 100) / 100;
      if (finalBaseDC - realBillsTotal > 0.05) {
        const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][parsedStart.getMonth()];
        const yShort = String(parsedStart.getFullYear()).slice(-2);
        const rand4 = Math.floor(1000 + Math.random() * 9000);
        nextExps.push(/** @type {any} */ ({
          desc: "Placeholder - Direct cost",
          amount: Math.round((finalBaseDC - realBillsTotal) * 100) / 100,
          vat: finalVat,
          recDate: propExpDateStr,
          days: String(defaultDaysToPay),
          status: "",
          appId: `PLACE-EXP-${mShort}-${yShort}-${rand4}`,
        }));
      }

      const rowsNeeded = Math.max(1, Math.ceil(nextInvs.length / 3), Math.ceil(nextExps.length / 3));
      const extraRowsToInsert = Math.max(0, rowsNeeded - groupRowNums.length);
      if (extraRowsToInsert > 0) {
        const insertAfter = groupRowNums[groupRowNums.length - 1];
        const canonicalRows = effectiveTab === "Pipeline" ? 1000 : 5002;
        let currentMaxRows = targetSheetObj.properties.gridProperties?.rowCount || canonicalRows;
        const trueLastRow = await retFindTrueLastRow(sheets, sheetIdClean, rows);
        const dimRequests = [];
        const requiredRows = Math.max(canonicalRows, Math.max(insertAfter, trueLastRow + 1) + extraRowsToInsert + 15);
        if (currentMaxRows < requiredRows) {
          dimRequests.push({ insertDimension: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: requiredRows }, inheritFromBefore: true } }); // tail-capacity-append-only
          const calcTitle = effectiveTab === "Pipeline" ? "PipeCalcs" : "ConfCalcs";
          const calcSheet = (metaResp.data?.sheets || []).find((s) => s.properties?.title === calcTitle);
          const calcRowCount = calcSheet?.properties?.gridProperties?.rowCount || 0;
          if (calcSheet?.properties?.sheetId !== undefined && calcRowCount < requiredRows) {
            dimRequests.push({ insertDimension: { range: { sheetId: calcSheet.properties.sheetId, dimension: "ROWS", startIndex: calcRowCount, endIndex: requiredRows }, inheritFromBefore: true } }); // tail-capacity-append-only
          }
          currentMaxRows = requiredRows;
        }
        dimRequests.push(buildBlankPoolRowMoveRequest({ tabName: effectiveTab, sheetId: gridSheetId, destStartIndex0: insertAfter, count: extraRowsToInsert, maxActiveRow1: Math.max(insertAfter, trueLastRow + 1), sheetRowCount: currentMaxRows }));
        dimRequests.push({ updateDimensionProperties: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: insertAfter, endIndex: insertAfter + extraRowsToInsert }, properties: { hiddenByUser: false }, fields: "hiddenByUser" } });
        await withRetry(() => sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetIdClean, requestBody: { requests: dimRequests }, _skipFormulaRecompute: true }));
        for (let k = 1; k <= extraRowsToInsert; k++) {
          groupRowNums.push(insertAfter + k);
        }
      }

      const safeClientCell = sanitizeFormulaInput(finalClientRaw);
      const safeJobCell = sanitizeFormulaInput(finalJobNameRaw);
      const pipeBatch = [
        { range: `Pipeline!A${targetRow}:C${targetRow}`, values: [[safeClientCell, safeJobCell, finalProjectCode]] },
        { range: `Pipeline!E${targetRow}`, values: [[finalLeadSource]] },
        { range: `Pipeline!AE${targetRow}`, values: [[aeTag]] },
        { range: `Pipeline!AI${targetRow}:AK${targetRow}`, values: [[finalVat, "Retainer", finalProductLine]] },
      ];
      if (isJobCosting) {
        pipeBatch.push(
          { range: `Pipeline!AG${targetRow}`, values: [[finalBaseRev]] },
          { range: `Pipeline!AL${targetRow}:AM${targetRow}`, values: [[formattedStart, formattedEnd]] },
          { range: `Pipeline!K${targetRow}`, values: [[finalBaseDC > 0 ? finalBaseDC : ""]] }
        );
        const jcMap = getJobCostingRowFormulasLetterMap("Pipeline", targetRow, { hasExplicitContractorCosts: finalBaseDC > 0 });
        for (const [fCol, fStr] of Object.entries(jcMap)) {
          pipeBatch.push({ range: `Pipeline!${fCol}${targetRow}`, values: [[fStr]] });
        }
      } else {
        pipeBatch.push(
          { range: `Pipeline!AG${targetRow}:AH${targetRow}`, values: [[finalBaseRev, finalBaseDC]] },
          { range: `Pipeline!AL${targetRow}:AM${targetRow}`, values: [[formattedStart, formattedEnd]] }
        );
      }
      if (likelihood !== undefined && String(likelihood).trim() !== "") {
        pipeBatch.push({ range: `Pipeline!AN${targetRow}`, values: [[sanitizeFormulaInput(String(likelihood).trim())]] });
      }

      const keptRowNums = groupRowNums.slice(0, rowsNeeded);
      const excessRowNums = groupRowNums.slice(rowsNeeded);
      keptRowNums.forEach((rNum, rOff) => {
        if (rOff > 0) {
          pipeBatch.push(
            { range: `Pipeline!A${rNum}:B${rNum}`, values: [[safeClientCell, safeJobCell]] },
            { range: `Pipeline!AI${rNum}`, values: [[finalVat]] }
          );
        }
        [
          { start: "AP", end: "AT" },
          { start: "AW", end: "BA" },
          { start: "BD", end: "BH" },
        ].forEach((sc, slotIdx) => {
          const item = nextInvs[rOff * 3 + slotIdx];
          if (item) {
            pipeBatch.push({
              range: `Pipeline!${sc.start}${rNum}:${sc.end}${rNum}`,
              values: [[
                parseFloat(String(item.amount)) || 0,
                formatInvoiceRefForSheet(item.ref || ""),
                sanitizeFormulaInput(item.sendDate || propInvDateStr),
                item.days || defaultDaysToPay,
                formatTextForSheetUserEntered(canonicalizeInvoiceStatus(item.status || "") || ""),
              ]],
            });
          } else {
            pipeBatch.push({ range: `Pipeline!${sc.start}${rNum}:${sc.end}${rNum}`, values: [["", "", "", "", ""]] });
          }
        });
        [
          { start: "BX", end: "CD" },
          { start: "CE", end: "CK" },
          { start: "CL", end: "CR" },
        ].forEach((sc, slotIdx) => {
          const item = nextExps[rOff * 3 + slotIdx];
          if (item) {
            pipeBatch.push({
              range: `Pipeline!${sc.start}${rNum}:${sc.end}${rNum}`,
              values: [[
                formatTextForSheetUserEntered(item.desc || ""),
                parseFloat(String(item.amount)) || 0,
                formatTextForSheetUserEntered(item.vat || finalVat),
                sanitizeFormulaInput(item.recDate || propExpDateStr),
                item.days || defaultDaysToPay,
                formatTextForSheetUserEntered(canonicalizeExpenseStatus(item.status || "") || ""),
                formatTextForSheetUserEntered(item.appId || ""),
              ]],
            });
          } else {
            pipeBatch.push({ range: `Pipeline!${sc.start}${rNum}:${sc.end}${rNum}`, values: [["", "", "", "", "", "", ""]] });
          }
        });
      });

      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { valueInputOption: "USER_ENTERED", data: pipeBatch },
        })
      );

      if (excessRowNums.length > 0) {
        const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
          sheetName: "Pipeline",
          rowNums: excessRowNums,
          isJobCosting,
          includeCopiedCol: true,
        });
        await withRetry(() =>
          sheets.spreadsheets.values.batchClear({
            spreadsheetId: sheetIdClean,
            _skipFormulaRecompute: true,
            requestBody: { ranges: clearRanges },
          })
        );
        if (restoreData.length > 0) {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: sheetIdClean,
              _skipFormulaRecompute: true,
              requestBody: { valueInputOption: "USER_ENTERED", data: restoreData },
            })
          );
        }
      }

      memoryCache.del(`deleted_job_rows:${sheetIdClean}:pipeline`);
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, resolvedMasterId, ["retainers", "jobs", "invoices", "outgoings", "cash", "views"], clientName);
      if (isPortal) {
        const { logPulseActivity } = await import("./pulseLogger.js");
        logPulseActivity(sheets, {
          clientName: clientName || finalClientRaw || "Client",
          category: "JOB",
          action: "JOB_CONVERTED_VARIABLE_RETAINER",
          summary: `Converted Pipeline job "${finalJobNameRaw}" to variable-rate retainer`,
          details: { tabName: "Pipeline", seriesName: finalJobNameRaw, rowNumber: targetRow, preservedInvoiceCount: elig.realInvoiceCount, preservedExpenseCount: elig.realExpenseCount },
          user: callerSession?.name || callerSession?.email || "",
        }).catch(() => { });
      } else {
        logPmaActivity(sheets, {
          automationCommanderSheetId: req.body?.automationCommanderSheetId,
          clientName: clientName || finalClientRaw || "Client",
          category: "RETAINER",
          action: "Converted to Variable Retainer",
          summary: `Converted Pipeline job "${finalJobNameRaw}" to variable-rate retainer`,
          details: { tabName: "Pipeline", seriesName: finalJobNameRaw, rowNumber: targetRow, preservedInvoiceCount: elig.realInvoiceCount, preservedExpenseCount: elig.realExpenseCount },
          user: callerSession?.name || callerSession?.email || "",
        }).catch(() => { });
      }
      return res.status(200).json({
        success: true,
        tabName: "Pipeline",
        rowNumber: targetRow,
        isVariableRetainer: true,
        seriesName: finalJobNameRaw,
        preservedInvoiceCount: elig.realInvoiceCount,
        preservedExpenseCount: elig.realExpenseCount,
        preservedMonthLabel: elig.actualMonthLabel,
      });
    }

    // Confirmed legacy Google Sheets branch
    const allSeries = retFindVariableRetainerSeries(rows);
    const duplicateSeries = allSeries.find(
      (s) => s.client.toLowerCase() === finalClientRaw.toLowerCase() && s.seriesName.toLowerCase() === finalJobNameRaw.toLowerCase()
    );
    if (duplicateSeries) {
      return res.status(400).json({
        success: false,
        error: `A variable-rate retainer named "${finalJobNameRaw}" for ${finalClientRaw} already exists. Please use a different job name before converting.`,
      });
    }

    const parsedDateConf = dateConfirmed ? retParseSheetDate(dateConfirmed) : retParseSheetDate(parentRow[3]);
    const effectiveDateConf = parsedDateConf ? retFmtDate(parsedDateConf) : "";
    const totalRech =
      Math.round(elig.realInvoices.reduce((s, inv) => s + Math.max(0, Number(inv.ofWhichRechgd) || 0), 0) * 100) / 100;

    const varRes = await createVariableRetainerSeries_(sheets, {
      clientSheetId: sheetIdClean,
      masterSheetId: resolvedMasterId,
      clientName,
      client: finalClientRaw,
      jobName: finalJobNameRaw,
      projectCode: finalProjectCode,
      leadSource: finalLeadSource,
      productLine: finalProductLine,
      baseRevenue: finalBaseRev,
      baseDirectCosts: finalBaseDC,
      vat: finalVat,
      startDate: formattedStart,
      endDate: formattedEnd,
      noEndDate: finalNoEndDate,
      invoiceSendDay: finalSendDay,
      initialInvoices: elig.realInvoices,
      initialExpenses: elig.realExpenses,
      setDateConf: true,
      initialActualsMonthYm: elig.actualMonthYm,
      dateConfirmedOverride: effectiveDateConf,
      initialRechargedExpenses: totalRech,
    });
    if (!varRes.success) {
      return res.status(400).json({ success: false, error: varRes.error || "Failed to convert job to variable retainer" });
    }

    // Clear old Confirmed parent & child rows (matching handleDeleteRetainer cleanup pattern)
    const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
      sheetName: "Confirmed",
      rowNums: groupRowNums,
      isJobCosting,
      includeCopiedCol: false,
    });
    const cleanupRequests = [];
    if (groupRowNums.length > 1) {
      const childStart = groupRowNums[1] - 1;
      const childEnd = groupRowNums[groupRowNums.length - 1];
      const existingGroups = targetSheetObj.rowGroups || [];
      const matchGroup = existingGroups.find((g) => g.range?.startIndex <= childStart && g.range?.endIndex >= childEnd);
      if (matchGroup) {
        cleanupRequests.push(
          {
            deleteDimensionGroup: {
              range: {
                sheetId: gridSheetId,
                dimension: "ROWS",
                startIndex: matchGroup.range.startIndex,
                endIndex: matchGroup.range.endIndex,
              },
            },
          },
          {
            updateDimensionProperties: {
              range: {
                sheetId: gridSheetId,
                dimension: "ROWS",
                startIndex: matchGroup.range.startIndex,
                endIndex: matchGroup.range.endIndex,
              },
              properties: { hiddenByUser: false },
              fields: "hiddenByUser",
            },
          }
        );
      }
    }
    if (groupRowNums.length > 0) {
      cleanupRequests.push({
        updateDimensionProperties: {
          range: {
            sheetId: gridSheetId,
            dimension: "ROWS",
            startIndex: groupRowNums[0] - 1,
            endIndex: groupRowNums[groupRowNums.length - 1],
          },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
    }
    if (cleanupRequests.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests: cleanupRequests },
          _skipFormulaRecompute: true,
        })
      ).catch(() => { });
    }
    await withRetry(() =>
      sheets.spreadsheets.values.batchClear({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { ranges: clearRanges },
      })
    );
    if (restoreData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { valueInputOption: "USER_ENTERED", data: restoreData },
        })
      );
    }

    memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, resolvedMasterId, ["retainers", "jobs", "invoices", "outgoings", "cash", "views"], clientName);

    if (isPortal) {
      const { logPulseActivity } = await import("./pulseLogger.js");
      logPulseActivity(sheets, {
        clientName: clientName || finalClientRaw || "Client",
        category: "JOB",
        action: "JOB_CONVERTED_VARIABLE_RETAINER",
        summary: `Converted Confirmed job "${varRes.seriesName}" to variable-rate retainer`,
        details: { tabName: "Confirmed", seriesName: varRes.seriesName, rowNumber: varRes.firstRowNum, preservedInvoiceCount: elig.realInvoiceCount, preservedExpenseCount: elig.realExpenseCount },
        user: callerSession?.name || callerSession?.email || "",
      }).catch(() => { });
    } else {
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body?.automationCommanderSheetId,
        clientName: clientName || finalClientRaw || "Client",
        category: "RETAINER",
        action: "Converted to Variable Retainer",
        summary: `Converted Confirmed job "${varRes.seriesName}" to variable-rate retainer`,
        details: { tabName: "Confirmed", seriesName: varRes.seriesName, rowNumber: varRes.firstRowNum, preservedInvoiceCount: elig.realInvoiceCount, preservedExpenseCount: elig.realExpenseCount },
        user: callerSession?.name || callerSession?.email || "",
      }).catch(() => { });
    }

    return res.status(200).json({
      success: true,
      tabName: "Confirmed",
      isVariableRetainer: true,
      seriesName: varRes.seriesName,
      firstRowNum: varRes.firstRowNum,
      rowNumber: varRes.firstRowNum,
      createdRowNums: varRes.createdRowNums,
      monthCount: varRes.monthCount,
      preservedInvoiceCount: elig.realInvoiceCount,
      preservedExpenseCount: elig.realExpenseCount,
      preservedMonthLabel: elig.actualMonthLabel,
    });
  } catch (err) {
    console.error("❌ convert_job_to_variable_retainer error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
