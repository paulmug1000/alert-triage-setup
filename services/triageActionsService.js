// Split module from triageEngine.js (triageActionsService.js)
import { waitUntil } from "@vercel/functions";
import { invalidatePmaClientCache } from "./cacheService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes, resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { saveClientSettings } from "./clientSettingsService.js";
import { recordTriageOptionAcceptedFeedback, recordAlertIgnoreFeedback } from "./matchingLearningFeedbackHooks.js";
import { computeAndPersistNativeMasterComparisons } from "./nativeMasterComparisonService.js";
import {
  extractSheetIdFromUrl,
  withRetry,
  getSheetsClient,
  getSheetId,
  applySheetFontFormat,
  sanitizeFormulaInput,
} from "./sheetsClient.js";
import {
  buildAlertFingerprint,
  extractCrmComparisonSnapshot,
  ensureAlertMemoryTab,
  queryAlertMemoryTargeted,
  findMemoryRow,
  appendAlertMemoryRow,
  updateAlertMemoryRow,
  updateHandledAlertHash,
} from "./alertMemory.js";
import {
  handleFireOutgoingsPull,
  handleMarkExpenseAssigned,
  getAllClients,
  resolveLiveInvoiceSlot_,
  resolveLiveExpenseSlot_,
  runAdjustAndNormalizeJobSlots_,
  mergeSlotBatchWrites_,
  applySlotNoteAndFormattingRelocations_,
  resolveFullJobRowGroup_,
  isAutoInvoicePlaceholderRef_,
  isAutoExpensePlaceholderId_,
  cleanNoteBlockField_,
  buildUpdatedCosNote_,
  sanitizeOutgNotesVal_,
} from "./workspaces.js";
import { provisionRetainerScheduleInBackground } from "./retainers.js";
import { applyAlertRemovalToTriageData, prunePrecomputedInBackground_, buildScopedPrecomputedRemovalTargetIds_, buildClientScopedRemovalCheck_, scheduleWaitUntil_, reopenUnassignedAlertsInMemory, mergeActionedSnapshotJson_, TRIAGE_SESSION_TTL_SECONDS } from "./alertState.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { toSerialOrNull } from "./utils/sheetPrimitives.js";
import { redisClient } from "./redisClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  isDraftExpense,
  isDraftInvoice,
  isFixedScheduleRetainer,
  parseYearMonth,
  toSheetDateFormat,
  formatTextForSheetUserEntered,
  isJobCostingStyle,
  getJobCostingRowFormulasMap,
  buildJobRowClearAndRestorePlan,
  isVariableRetainerRow,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers.js";
import { computeJobCostingContractorFromBills, sumRealInvoicesFromGridRows } from "../utils/jobItemsHelpers.js";
import { getSessionUser } from "./authService.js";
import { matchesClientName, isUserAuthorizedForClient, canViewSalariesAndDividends, isReadOnlySession } from "./userPermissions.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { deleteJobDirect, writeOutgoingsExpenseDirect } from "./relationalWorkspaceService.js";
import {
  deleteExtraJobAndAdjustInvoiceDirect,
  createTriageJobDirect,
  applyTriageCellUpdatesDirect,
  applyTriageSplitInvoiceDirect,
  applyFormulaPreservingUpdates_,
  parseRecommendedActionCellUpdates_,
} from "./relationalTriageService.js";
import { invalidatePrecomputedMemoryCache, hasNonZeroMoney_ } from "./triageShared.js";

export function checkAlertMemoryRowOwnership_(mr, { alertClientName = "", callerUser = null, isSystemAuthorized = false } = {}) {
  if (!mr || !mr.clientName) return { ok: true };
  if (!isSystemAuthorized && callerUser && !callerUser.isAdmin && !isUserAuthorizedForClient(callerUser, mr.clientName)) {
    return { ok: false, status: 403, error: "Forbidden: Not authorized to modify alerts for this client." };
  }
  if (alertClientName && !matchesClientName(alertClientName, mr.clientName)) {
    return { ok: false, status: 403, error: "Forbidden: Alert identifier does not match target client." };
  }
  return { ok: true };
}

async function upsertScopedAlertMemoryAccepted_({
  sheets,
  acId,
  fp,
  alert,
  alertType,
  alertSummary,
  callerUser,
  isSystemAuthorized = false,
  actionTaken = "",
}) {
  await ensureAlertMemoryTab(sheets, acId);
  const memRows = await queryAlertMemoryTargeted(sheets, acId, { hashes: [fp] });
  const mr = findMemoryRow(memRows, fp);
  const ownership = checkAlertMemoryRowOwnership_(mr, {
    alertClientName: alert?.clientName || "",
    callerUser,
    isSystemAuthorized,
  });
  if (!ownership.ok) {
    const err = new Error(ownership.error);
    err.statusCode = ownership.status;
    throw err;
  }
  const snapStr = mergeActionedSnapshotJson_(mr?.dataSnapshot || alert, {}, callerUser, {
    actionKind: "actioned",
    actionTaken: actionTaken || "Applied option",
  });
  if (mr) {
    await updateAlertMemoryRow(sheets, acId, mr.rowIndex, { ...mr, status: "accepted", dataSnapshot: snapStr });
  } else {
    await appendAlertMemoryRow(sheets, acId, {
      fingerprintHash: fp,
      alertType: alertType || "unknown",
      clientName: alert?.clientName || "",
      alertSummary: alertSummary || "",
      cachedOptionsJSON: "",
      status: "accepted",
      ignoreReason: "",
      dataSnapshot: snapStr,
    });
  }
  scheduleWaitUntil_(async () => {
    const { mirrorAcceptedAlertToPulseAlerts } = await import("./relationalAlertsService.js");
    await mirrorAcceptedAlertToPulseAlerts({
      alert,
      fingerprintHash: fp,
      alertType: alertType || "",
      clientName: alert?.clientName || "",
      summary: alertSummary || "",
      actionKind: "actioned",
      actionTaken: actionTaken || "Applied option",
      sessionUser: callerUser,
    });
  }, 0);
}

// Apply bold + italic formatting to a range of cells via batchUpdate
async function applyBoldItalic(sheets, spreadsheetId, sheetId, startRowIndex, endRowIndex, startColIndex, endColIndex) {
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [{
        repeatCell: {
          range: { sheetId, startRowIndex, endRowIndex, startColumnIndex: startColIndex, endColumnIndex: endColIndex },
          cell: { userEnteredFormat: { textFormat: { bold: true, italic: true } } },
          fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.italic",
        },
      }],
    },
  });
}

export const TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS = new Set([
  "A", "B", "C", "E", "H", "AB", "AE", "AI", "AJ", "AK",
  "AQ", "AT", "AX", "BA", "BE", "BH",
  "BX", "BZ", "CC", "CD", "CE", "CG", "CJ", "CK", "CL", "CN", "CQ", "CR",
]);

function formatTriageCellValueForSheet_(cell, val, { normalizeJsIsoDates = true, escapeText = true } = {}) {
  const colMatch = String(cell || "").toUpperCase().match(/^([A-Z]+)/);
  const col = colMatch ? colMatch[1] : "";
  const isTextOnlyCol = TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS.has(col);
  let v = String(val ?? "");
  if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  if (isTextOnlyCol) {
    return escapeText ? formatTextForSheetUserEntered(v) : sanitizeFormulaInput(v);
  }
  v = v.replace(/^[£$€]/, "");
  if (normalizeJsIsoDates) {
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const jsDateMatch = v.match(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\w{3})\s+(\d{1,2})\s+(\d{4})/);
    if (jsDateMatch) {
      const month = jsDateMatch[1];
      const day = jsDateMatch[2].padStart(2, "0");
      const year = jsDateMatch[3].slice(-2);
      return `${day}-${month}-${year}`;
    }
    const isoDateMatch = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
    if (isoDateMatch) {
      const year = isoDateMatch[1].slice(-2);
      const month = MONTHS[parseInt(isoDateMatch[2], 10) - 1] || isoDateMatch[2];
      const day = isoDateMatch[3];
      return `${day}-${month}-${year}`;
    }
  }
  return sanitizeFormulaInput(v);
}

async function writeOutgoingsExpense(sheets, clientSheetId, outgoingsData) {
  const { categoryName, expenseMonth, transactionId, amount, description, status, recDate, payDate, vatCharged, mode = "add_alongside" } = outgoingsData;
  const directRes = await writeOutgoingsExpenseDirect({
    clientSheetId,
    clientName: outgoingsData?.clientName || "",
    outgoingsData,
  });
  if (directRes?.handled) {
    return directRes;
  }

  console.log(`  📝 Writing Outgoings expense: ${categoryName} / ${expenseMonth} / £${amount} (mode: ${mode})`);

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const sheetRange = "Outgoings!A1:AX500";
  const valuesResp = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetIdClean,
    range: sheetRange,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const rows = valuesResp.data.values || [];
  if (rows.length === 0) throw new Error("Outgoings tab is empty");

  // Parse target month using robust parseYearMonth
  const ym = parseYearMonth(expenseMonth || recDate);
  if (!ym) throw new Error(`Could not parse month from "${expenseMonth || recDate}"`);
  const targetYear = ym.year;
  const targetMonth = ym.month;

  // Find the column index whose header date matches the target month.
  const headerRow = rows[0];
  let targetColIndex = -1;
  for (let c = 0; c < headerRow.length; c++) {
    const headerVal = headerRow[c];
    if (headerVal === null || headerVal === undefined || headerVal === "") continue;
    let parsedYM = null;
    if (typeof headerVal === "number") {
      const d = new Date((headerVal - 25569) * 86400 * 1000);
      if (!isNaN(d.getTime())) {
        parsedYM = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
      }
    } else {
      parsedYM = parseYearMonth(headerVal);
    }
    if (parsedYM && parsedYM.year === targetYear && parsedYM.month === targetMonth) {
      targetColIndex = c;
      break;
    }
  }

  if (targetColIndex === -1) {
    throw new Error(`Could not find column for month ${expenseMonth} in Outgoings header row`);
  }

  // Find the vendor row in the contractor section (rows 13-110, 0-indexed 12-109)
  const categoryLower = categoryName.toLowerCase().trim();
  let targetRowIndex = -1;
  let lastFilledRowIndex = -1; // track last row with a vendor name

  for (let r = 12; r <= Math.min(109, rows.length - 1); r++) {
    const rowVendorName = String(rows[r][0] || "").toLowerCase().trim();
    if (rowVendorName === categoryLower) {
      targetRowIndex = r;
      break;
    }
    if (rowVendorName) lastFilledRowIndex = r;
  }

  let isNewVendor = false;
  if (targetRowIndex === -1) {
    // Vendor not found - use the first blank row AFTER the last existing vendor
    const nextBlankIndex = lastFilledRowIndex + 1;
    if (lastFilledRowIndex === -1 || nextBlankIndex > 109) {
      throw new Error(`No existing row for "${categoryName}" and no blank rows available in contractor section (rows 13-110)`);
    }
    targetRowIndex = nextBlankIndex;
    isNewVendor = true;
    console.log(`  New vendor - using blank row ${targetRowIndex + 1} (after last vendor at row ${lastFilledRowIndex + 1})`);
  }

  const sheetRow = targetRowIndex + 1; // 1-indexed
  const sheetCol = targetColIndex + 1;

  // Convert column index to A1 letter notation
  const colLetter = (() => {
    let col = sheetCol;
    let letter = "";
    while (col > 0) {
      const r = (col - 1) % 26;
      letter = String.fromCharCode(65 + r) + letter;
      col = Math.floor((col - 1) / 26);
    }
    return letter;
  })();

  const cellA1 = `Outgoings!${colLetter}${sheetRow}`;
  console.log(`  Target: row ${sheetRow} ("${categoryName}"), col ${colLetter} (month ${expenseMonth}), newVendor=${isNewVendor}`);

  // If new vendor, write the fixed fields first (A=name, B=VAT, C=Next, D=Next, E=100%, F=100%)
  if (isNewVendor) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Outgoings!A${sheetRow}:F${sheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[formatTextForSheetUserEntered(String(categoryName || "")), sanitizeFormulaInput(String(vatCharged || "No")), "Next", "Next", "100%", "100%"]] },
      _skipFormulaRecompute: true,
    });
    await applySheetFontFormat(sheets, sheetIdClean, "Outgoings", sheetRow - 1, sheetRow, 0, 50, "Arial", 9);
    console.log(`  ✅ New vendor row written: ${categoryName}`);
  }

  // Read existing cell value and note
  const cellResp = await sheets.spreadsheets.get({
    spreadsheetId: sheetIdClean,
    ranges: [cellA1],
    fields: "sheets(data(rowData(values(userEnteredValue,note))))",
  });

  const cellData = cellResp.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0];
  const existingValueRaw = cellData?.userEnteredValue?.numberValue
    ?? cellData?.userEnteredValue?.stringValue
    ?? 0;
  const existingNote = cellData?.note || "";
  const existingValue = parseFloat(existingValueRaw) || 0;

  console.log(`  Existing cell value: ${existingValue}, note length: ${existingNote.length}`);

  // Parse note parts
  const parseNoteParts = (note) => {
    if (!note) return { topNote: "", blocks: [] };
    const firstBlockIdx = note.indexOf("{App ID:");
    let topNote = "";
    let blockText = "";
    if (firstBlockIdx !== -1) {
      topNote = note.substring(0, firstBlockIdx).trim();
      blockText = note.substring(firstBlockIdx);
    } else if (note.includes("{") && note.includes("}")) {
      blockText = note;
    } else {
      topNote = note.trim();
    }

    const blocks = [];
    const blockRegex = /\{App ID:\s*([^}]+)\}\{Amt:\s*([^}]+)\}(?:\{Status:\s*([^}]*)\})?(?:\{Rec date:\s*([^}]*)\})?(?:\{Pay date:\s*([^}]*)\})?(?:\{Description:\s*([^}]*)\})?/g;
    let match;
    while ((match = blockRegex.exec(blockText)) !== null) {
      blocks.push({
        appId: match[1]?.trim() || "",
        amount: parseFloat(String(match[2] || "").replace(/[£$€,\s]/g, "")) || 0,
        status: match[3]?.trim() || "",
        recDate: match[4]?.trim() || "",
        payDate: match[5]?.trim() || "",
        description: match[6]?.trim() || "",
      });
    }
    return { topNote, blocks };
  };

  const { topNote, blocks: existingBlocks } = parseNoteParts(existingNote);
  const placeholderBlocks = existingBlocks.filter(b => isPlaceholderExpense(b.appId, b.description, b.status));
  const nonPlaceholderBlocks = existingBlocks.filter(b => !isPlaceholderExpense(b.appId, b.description, b.status));

  const placedAmount = parseFloat(amount) || 0;
  const newBlock = {
    appId: transactionId || `EXP-${Date.now()}`,
    amount: placedAmount,
    status: status ? String(status).trim() : "",
    recDate: recDate ? String(recDate).trim() : "",
    payDate: payDate ? String(payDate).trim() : "",
    description: description ? String(description).trim() : ""
  };

  let resultingBlocks = [];
  const placementMode = mode || "add_alongside";

  if (placementMode === "replace") {
    // Strip all placeholder blocks, keep real expense blocks, append new block
    resultingBlocks = [...nonPlaceholderBlocks, newBlock];
  } else if (placementMode === "use_up") {
    // Reduce placeholder blocks by placedAmount
    let remainingToDeduct = placedAmount;
    const reducedPlaceholders = [];
    for (const pb of placeholderBlocks) {
      const pbAmount = parseFloat(String(pb.amount)) || 0;
      const used = Math.min(remainingToDeduct, pbAmount);
      const newAmount = Math.round((pbAmount - used) * 100) / 100;
      remainingToDeduct -= used;
      if (newAmount > 0.004) {
        reducedPlaceholders.push({ ...pb, amount: newAmount });
      }
    }
    resultingBlocks = [...nonPlaceholderBlocks, ...reducedPlaceholders, newBlock];
  } else {
    // "add_alongside": keep all existing blocks, append new block (or update if same appId)
    const existingIndex = existingBlocks.findIndex(b => b.appId && b.appId === newBlock.appId);
    if (existingIndex >= 0) {
      resultingBlocks = [...existingBlocks];
      resultingBlocks[existingIndex] = newBlock;
    } else {
      resultingBlocks = [...existingBlocks, newBlock];
    }
  }

  const newValue = Math.round(resultingBlocks.reduce((sum, b) => sum + (parseFloat(String(b.amount)) || 0), 0) * 100) / 100;

  const blockStr = resultingBlocks.map(b => {
    const safeId = cleanNoteBlockField_(b.appId);
    const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanNoteBlockField_(b.amount);
    const safeStatus = cleanNoteBlockField_(b.status);
    const safeRec = cleanNoteBlockField_(b.recDate);
    const safePay = cleanNoteBlockField_(b.payDate);
    const safeDesc = cleanNoteBlockField_(b.description);
    return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
  }).join("\n");

  const newNote = topNote ? `${topNote}\n\n${blockStr}` : blockStr;

  // Write value
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetIdClean,
    range: cellA1,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [[newValue]] },
  });
  console.log(`  ✅ Value written: ${existingValue} → ${newValue} (${placementMode})`);

  let newCosNote = null;
  if (sheetRow >= 13 && sheetRow <= 110) {
    try {
      const cosCellResp = await withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: sheetIdClean,
          ranges: [`Outgoings!${colLetter}1`, `Outgoings!C111:D111`, `Outgoings!${colLetter}111`],
          includeGridData: true,
          fields: "sheets.data.rowData.values(effectiveValue,formattedValue,note)",
        })
      );
      const gridArr = cosCellResp.data.sheets?.[0]?.data || [];
      const hCellStr = gridArr[0]?.rowData?.[0]?.values?.[0]?.formattedValue || "";
      const cosTimingsRow = gridArr[1]?.rowData?.[0]?.values || [];
      const cosInvTiming = cosTimingsRow[0]?.formattedValue || "Curr";
      const cosPayTiming = cosTimingsRow[1]?.formattedValue || "Curr";
      const cosCell = gridArr[2]?.rowData?.[0]?.values?.[0];
      newCosNote = buildUpdatedCosNote_(cosCell, hCellStr, cosInvTiming, cosPayTiming, colLetter);
    } catch (cosErr) {
      console.warn("Could not inspect Row 111 Making up CoS (writeOutgoingsExpense):", cosErr.message);
    }
  }

  // Write note + apply bold/italic formatting in one batchUpdate
  const outgoingsSheetId = await getSheetId(sheets, sheetIdClean, "Outgoings");
  const formatRequests = [
    {
      repeatCell: {
        range: {
          sheetId: outgoingsSheetId,
          startRowIndex: sheetRow - 1, endRowIndex: sheetRow,
          startColumnIndex: sheetCol - 1, endColumnIndex: sheetCol,
        },
        cell: { userEnteredFormat: { textFormat: { bold: true, italic: true } } },
        fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.italic",
      },
    },
    {
      updateCells: {
        range: {
          sheetId: outgoingsSheetId,
          startRowIndex: sheetRow - 1, endRowIndex: sheetRow,
          startColumnIndex: sheetCol - 1, endColumnIndex: sheetCol,
        },
        rows: [{ values: [{ note: newNote }] }],
        fields: "note",
      },
    },
  ];

  if (newCosNote !== null) {
    formatRequests.push({
      updateCells: {
        range: {
          sheetId: outgoingsSheetId,
          startRowIndex: 110, endRowIndex: 111,
          startColumnIndex: sheetCol - 1, endColumnIndex: sheetCol,
        },
        rows: [{ values: [{ note: newCosNote }] }],
        fields: "note",
      },
    });
  }

  if (isNewVendor) {
    formatRequests.push({
      repeatCell: {
        range: {
          sheetId: outgoingsSheetId,
          startRowIndex: sheetRow - 1, endRowIndex: sheetRow,
          startColumnIndex: 0, endColumnIndex: 6,
        },
        cell: { userEnteredFormat: { textFormat: { bold: true, italic: true } } },
        fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.italic",
      },
    });
  }

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetIdClean,
    requestBody: { requests: formatRequests },
  });
  const outgMirrorUpdates = [];
  if (sheetRow >= 13 && sheetRow <= 111) {
    outgMirrorUpdates.push({
      range: `OutgNotes!${colLetter}${sheetRow}`,
      values: [[sanitizeOutgNotesVal_(newNote)]],
    });
  }
  if (newCosNote !== null) {
    outgMirrorUpdates.push({
      range: `OutgNotes!${colLetter}111`,
      values: [[sanitizeOutgNotesVal_(newCosNote)]],
    });
  }
  if (outgMirrorUpdates.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      requestBody: { valueInputOption: "RAW", data: outgMirrorUpdates },
    }).catch((err) => console.warn("⚠️ OutgNotes mirror warning (writeOutgoingsExpense):", err.message));
  }
  console.log(`  ✅ Note written and formatting applied`);

  return { sheetRow, colLetter, newValue, prevValue: existingValue, isNewVendor, mode: placementMode, resultingBlocks };
}

function appendTriageLogBackground_(..._retiredArgs) {
  // Legacy Automation Commander TriageLog Google Sheet append retired in Phase 11 Stage 1.
}

export function resolveVerifiedDeleteParentRowIdx_(tabRows, {
  optJobRow = undefined,
  targetCode = "",
  targetClient = "",
  targetJob = "",
  tenantName = "",
  minJobRow = 2,
} = {}) {
  if (!Array.isArray(tabRows) || tabRows.length < minJobRow) return -1;
  const rawCode = String(targetCode || "").trim().toLowerCase();
  const cleanCode = ["-", "n/a", "none"].includes(rawCode) ? "" : rawCode;
  const normClient = String(targetClient || "").trim().toLowerCase();
  const normJob = String(targetJob || "").trim().toLowerCase();
  const normTenant = String(tenantName || "").trim().toLowerCase();

  const isBlankRow = (r) => {
    if (!Array.isArray(r)) return true;
    return (
      !String(r[0] || "").trim() &&
      !String(r[1] || "").trim() &&
      !String(r[2] || "").trim()
    );
  };

  const rowMatches = (r, { allowCodeFallbackToName = false, effectiveClient = "" } = {}) => {
    if (isBlankRow(r)) return false;
    const rClient = String(r[0] || "").trim().toLowerCase();
    const rJob = String(r[1] || "").trim().toLowerCase();
    const rCode = String(r[2] || "").trim().toLowerCase();
    if (cleanCode && rCode) return rCode === cleanCode;
    if (cleanCode && !rCode && !allowCodeFallbackToName) return false;
    if (normJob) {
      if (normClient) {
        return rJob === normJob && (rClient === normClient || (!rClient && effectiveClient === normClient));
      }
      return rJob === normJob && !rClient;
    }
    if (normClient && !normJob) {
      return rClient === normClient && !rJob;
    }
    if (!cleanCode && !normJob && !normClient) return true;
    return false;
  };

  // Step 1: Verify optJobRow hint against row identity
  if (Number.isInteger(optJobRow) && optJobRow >= minJobRow && optJobRow <= tabRows.length) {
    const row = tabRows[optJobRow - 1] || [];
    let effectiveClient = "";
    if (normClient && !String(row[0] || "").trim()) {
      for (let k = optJobRow - 2; k >= minJobRow - 1; k--) {
        const c = String(tabRows[k]?.[0] || "").trim();
        if (c) {
          effectiveClient = c.toLowerCase();
          break;
        }
      }
    }
    if (rowMatches(row, { allowCodeFallbackToName: true, effectiveClient })) {
      return optJobRow - 1;
    }
  }

  // Step 2: Full-tab Pass 1 — exact project code
  if (cleanCode) {
    for (let i = minJobRow - 1; i < tabRows.length; i++) {
      const rCode = String(tabRows[i]?.[2] || "").trim().toLowerCase();
      if (rCode === cleanCode) return i;
    }
  }

  // Step 3: Full-tab Pass 2 — trimmed client + job name
  if (normJob || normClient) {
    let lastSeenClient = "";
    for (let i = minJobRow - 1; i < tabRows.length; i++) {
      const r = tabRows[i] || [];
      const rClientRaw = String(r[0] || "").trim();
      if (rClientRaw) lastSeenClient = rClientRaw.toLowerCase();
      if (rowMatches(r, { allowCodeFallbackToName: true, effectiveClient: lastSeenClient })) {
        return i;
      }
    }
    if (normJob && !normClient) {
      const jobOnlyMatches = [];
      for (let i = minJobRow - 1; i < tabRows.length; i++) {
        if (String(tabRows[i]?.[1] || "").trim().toLowerCase() === normJob) {
          jobOnlyMatches.push(i);
        }
      }
      if (jobOnlyMatches.length === 1) return jobOnlyMatches[0];
    }
    if (normJob && normClient && normTenant && normClient === normTenant) {
      const blankClientMatches = [];
      for (let i = minJobRow - 1; i < tabRows.length; i++) {
        const r = tabRows[i] || [];
        if (!String(r[0] || "").trim() && String(r[1] || "").trim().toLowerCase() === normJob) {
          blankClientMatches.push(i);
        }
      }
      if (blankClientMatches.length === 1) return blankClientMatches[0];
    }
  }

  return -1;
}

export async function handleAcceptOption(req, res, sheetsArg = null, sessionUserArg = null) {
  const { alert, option, automationCommanderSheetId } = req.body;
  const rememberMapping = Boolean(req.body?.rememberMapping);
  const origJson_ = typeof res?.json === "function" ? res.json.bind(res) : null;
  if (origJson_ && alert && option && option.matchType !== "ignore") {
    res.json = (payload) => {
      if (payload?.success) {
        try { waitUntil(recordTriageOptionAcceptedFeedback({ clientName: alert.clientName || "", alert, option, pinExplicit: rememberMapping, userEmail: (req?._liveSessionUser || sessionUserArg || getSessionUser(req))?.email || "" })); } catch (_) { }
      }
      return origJson_(payload);
    };
  }
  const updateJobRevenue = Boolean(req.body?.updateJobRevenue ?? option?.updateJobRevenue);
  const keepJobRevenue = Boolean(req.body?.keepJobRevenue ?? option?.keepJobRevenue);
  const acceptCallerUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
  const acceptDirectSessionUser = acceptCallerUser;
  const isAdminAcceptCaller = Boolean(
    req?.isSystemAuthorized ||
    (acceptCallerUser && !acceptCallerUser.isReadOnly && (acceptCallerUser.isAdmin || acceptCallerUser.role === "Admin"))
  );

  if (!alert || !option || !automationCommanderSheetId) {
    return res.status(400).json({
      success: false,
      error: "Missing alert, option, or automationCommanderSheetId"
    });
  }

  try {
    console.log(`\n✅ ACCEPTING OPTION for alert:`, alert.clientName);
    console.log(`   Option: ${option.title}, matchType: ${option.matchType}`);
    console.log(`   recommendedActions:`, JSON.stringify(option.recommendedActions));

    let sheets = sheetsArg || null;
    const getLazySheets_ = async () => (sheets || (sheets = await getSheetsClient()));
    const supaControlPlaneActive = await isSupabaseControlPlaneActive().catch(() => false);
    if (!supaControlPlaneActive) await getLazySheets_();

    // ── IGNORE - mark alert as ignored in AlertMemory ────────────────────
    if (option.matchType === "ignore") {
      console.log(`  → Ignoring alert (${alert.clientName} - ${option.title || "discrepancy ignored"})`);
      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const fp = alert.fingerprintHash || buildAlertFingerprint(alert);
      const memRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fp] });
      const mr = findMemoryRow(memRows, fp);
      const alertSummary = alert.summary?.summary || alert.summary || mr?.alertSummary || `${alert.type || alert.flagType || "Alert"} - ${alert.clientName || ""}`.trim();
      const ignoreReason = option.title || "Accepted IGNORE option";

      const callerUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      const ignoredAtIso = new Date().toISOString();
      const ignoredByEmail = String(callerUser?.email || "").trim();
      const ignoredByName = String(callerUser?.name || "").trim();

      const crmIgnSnap = (alert.type === "crm" || String(alert.flagType || alert.alertType || "").startsWith("crm"))
        ? extractCrmComparisonSnapshot(alert)
        : null;
      let dataSnapshot = mr?.dataSnapshot || "";
      try {
        const existingSnap = JSON.parse(dataSnapshot || "{}");
        dataSnapshot = JSON.stringify({
          ...existingSnap,
          alertType: alert.type || alert.flagType || existingSnap.alertType || "",
          flagType: alert.flagType || alert.alertType || existingSnap.flagType || "",
          subType: alert.subType || existingSnap.subType || "",
          crmJobName: crmIgnSnap?.jobName || existingSnap.crmJobName || "",
          crmEndClient: crmIgnSnap?.clientName || existingSnap.crmEndClient || "",
          masterSheetId: alert.masterSheetId || existingSnap.masterSheetId || "",
          ignoredAt: ignoredAtIso,
          ignoredByEmail,
          ignoredByName,
          ignoreOptionTitle: option.title || ""
        });
      } catch (e) {
        dataSnapshot = JSON.stringify({
          alertType: alert.type || alert.flagType || "",
          flagType: alert.flagType || alert.alertType || "",
          subType: alert.subType || "",
          crmJobName: crmIgnSnap?.jobName || "",
          crmEndClient: crmIgnSnap?.clientName || "",
          masterSheetId: alert.masterSheetId || "",
          ignoredAt: ignoredAtIso,
          ignoredByEmail,
          ignoredByName,
        });
      }

      const ownership = checkAlertMemoryRowOwnership_(mr, {
        alertClientName: alert.clientName || "",
        callerUser,
        isSystemAuthorized: Boolean(req.isSystemAuthorized),
      });
      if (!ownership.ok) {
        return res.status(ownership.status || 403).json({
          success: false,
          error: ownership.error,
        });
      }

      if (mr) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, mr.rowIndex, { ...mr, status: "ignored", ignoreReason, dataSnapshot });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash: fp, alertType: alert.type || alert.flagType || "discrepancy",
          clientName: alert.clientName || "", alertSummary,
          cachedOptionsJSON: "", status: "ignored",
          ignoreReason, dataSnapshot,
        });
      }
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        "",
        sanitizeFormulaInput(JSON.stringify({ jobName: option.jobName })),
        "IGNORED",
        sanitizeFormulaInput(String(option.title || ""))
      ]);

      // Clear RAM cache immediately and prune shared precomputed cache in background via waitUntil
      try {
        const canRemoveClient = buildClientScopedRemovalCheck_(req, callerUser, alert.clientName ? [alert.clientName] : []);
        const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fp]);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(ignore)",
        });
      } catch (rErr) { }

      const ignoreAlertCat = (() => {
        const t = String(alert.type || alert.alertType || alert.flagType || "").toLowerCase();
        if (t.includes("inv")) return "INVOICES";
        if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor") || t.includes("out")) return "EXPENSES";
        if (t.includes("crm")) return "CRM";
        if (t.includes("ret")) return "RETAINER";
        return "TRIAGE";
      })();
      await logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: alert.clientName || "",
        category: ignoreAlertCat,
        action: "Alert ignored",
        summary: `Ignored alert (${alert.clientName || "Client"}): ${ignoreReason}`,
        details: {
          alertType: alert.type || alert.alertType || alert.flagType || "",
          flagType: alert.flagType || "",
          ignoreReason,
          optionTitle: option.title || "",
          jobName: option.jobName || "",
          clientName: alert.clientName || "",
        },
        userEmail: callerUser?.email || "",
        fingerprintHash: fp,
      }).catch((e) => console.error("PMA log failed:", e));

      try {
        waitUntil(recordAlertIgnoreFeedback({ clientName: alert.clientName || "", alert, ignoreReason, pinExplicit: rememberMapping, userEmail: callerUser?.email || "" }));
      } catch (_) {}

      return res.status(200).json({ success: true, message: "Alert marked as ignored", cellsWritten: 0 });
    }

    // ── DELETE - blank all cells for the job in Pipeline/Confirmed tab ──
    if (option.matchType === "delete") {
      const isPipelineDelete =
        alert.mode === "Pipeline" ||
        alert.alertType === "crmPipeAppDiscr" ||
        alert.flagType === "crmPipeAppDiscr" ||
        alert.alertType === "crmPipeDashDiscr" ||
        alert.flagType === "crmPipeDashDiscr";
      const tabName = isPipelineDelete ? "Pipeline" : "Confirmed";
      const minJobRow = 2;
      const optJobRow = parseInt(option.jobRow, 10);
      const sheetData = Array.isArray(alert.data?.sheetData) ? alert.data.sheetData : [];
      const isDashDiscr = String(alert.alertType || alert.flagType || "").endsWith("DashDiscr");
      const targetClient = String(
        option.clientName ||
        option.matchingDetails?.unmatchedJobSummary?.clientName ||
        (isDashDiscr ? sheetData[1] : sheetData[0]) ||
        ""
      ).trim();
      const targetJob = String(
        option.jobName ||
        option.matchingDetails?.unmatchedJobSummary?.jobName ||
        (isDashDiscr ? sheetData[2] : sheetData[1]) ||
        ""
      ).trim();
      const targetCode = String(
        option.matchingDetails?.unmatchedJobSummary?.projectCode ||
        (isDashDiscr ? sheetData[0] : sheetData[2]) ||
        ""
      ).trim();

      /** @type {any} */
      const directDelRes = await deleteJobDirect({
        clientSheetId: alert.clientId,
        clientName: alert.clientName || "",
        targetTab: tabName,
        jobUuid: option.jobUuid || alert.jobUuid || alert.meta?.jobUuid || null,
        rowNum: !isNaN(optJobRow) && optJobRow >= 2 ? optJobRow : null,
        checkCrmGuard: false,
        expectedEndClientName: targetClient,
        expectedJobName: targetJob,
        expectedProjectCode: targetCode,
      }).catch((directErr) => {
        if (directErr?.statusCode) {
          return {
            handled: true,
            success: false,
            statusCode: directErr.statusCode,
            error: directErr.error || directErr.message || "Job data has changed since it was opened. Please refresh and try again.",
          };
        }
        throw directErr;
      });
      if (directDelRes?.handled && directDelRes.statusCode && !directDelRes.success) {
        const isAdminDelErr = Boolean(req?.isSystemAuthorized || acceptDirectSessionUser?.isAdmin);
        const msg = directDelRes.error || "Could not delete job.";
        return res.status(directDelRes.statusCode).json({
          success: false,
          error: isAdminDelErr ? msg : sanitizeSpreadsheetTerms(msg),
        });
      }
      if (directDelRes?.handled) {
        const rowsToClear = directDelRes.rowsToClear || [];
        const fp2 = alert.fingerprintHash || buildAlertFingerprint(alert);
        const summary2 = `CRM ${alert.alertType} ${alert.clientName} - ${option.jobName || ""}`.trim();
        try {
          await upsertScopedAlertMemoryAccepted_({
            sheets,
            acId: automationCommanderSheetId,
            fp: fp2,
            alert,
            alertType: alert.type || alert.flagType || "crm",
            alertSummary: summary2,
            callerUser: acceptDirectSessionUser,
            isSystemAuthorized: Boolean(req?.isSystemAuthorized),
            actionTaken: option?.title || `Removed job "${option.jobName || ""}"`.trim(),
          });
        } catch (ownErr) {
          if (ownErr?.statusCode === 403) {
            return res.status(403).json({ success: false, error: ownErr.message });
          }
          throw ownErr;
        }
        appendTriageLogBackground_(sheets, automationCommanderSheetId, [
          new Date().toISOString(),
          sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
          sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
          sanitizeFormulaInput(String(alert.clientName || "")),
          "",
          sanitizeFormulaInput(JSON.stringify({ jobName: option.jobName, rowsCleared: rowsToClear })),
          "ACCEPTED",
          sanitizeFormulaInput(String(option.title || ""))
        ]);
        try {
          const sessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
          const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
          const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fp2]);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleAcceptOption(delete:direct)",
          });
        } catch (rErr) { }
        if (tabName === "Confirmed") {
          const optDelInvNos = (directDelRes.unassignedInvoices || []).map((i) => i.invoiceNo).filter(Boolean);
          const optDelExpIds = (directDelRes.unassignedExpenses || []).map((e) => e.appId).filter(Boolean);
          if (optDelInvNos.length > 0 || optDelExpIds.length > 0) {
            await reopenUnassignedAlertsInMemory(sheets, {
              acSheetId: automationCommanderSheetId,
              clientName: alert?.clientName || "",
              clientSheetId: alert.clientId,
              invoiceNos: optDelInvNos,
              expenseIds: optDelExpIds,
            }).catch(() => { });
          }
        }
        if (!directDelRes.didInvalidateCache) {
          await invalidatePmaClientCache(
            directDelRes.clientSheetId || alert.clientId,
            directDelRes.masterSheetId || alert.masterSheetId || alert.masterId || null,
            ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
          ).catch(() => { });
        }
        return res.status(200).json({
          success: true,
          message: isAdminAcceptCaller
            ? `Cleared ${rowsToClear.length} row(s) from ${tabName} tab`
            : `Removed job from ${tabName}`,
          cellsWritten: directDelRes.clearedRowsCount || rowsToClear.length,
          didInvalidateCache: true,
        });
      }

      await getLazySheets_();
      const tabResp = await sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: `${tabName}!A1:${tabName === "Confirmed" ? "CR" : "AM"}5000`,
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      const tabRows = tabResp.data.values || [];
      const parentRowIdx = resolveVerifiedDeleteParentRowIdx_(tabRows, {
        optJobRow,
        targetCode,
        targetClient,
        targetJob,
        tenantName: alert.clientName || "",
        minJobRow,
      });

      if (parentRowIdx === -1) {
        return res.status(404).json({
          success: false,
          error: `Job "${option.jobName || targetCode || "Job"}" was not found in ${tabName} tab — it may have already been deleted or moved.`,
        });
      }

      const jobRowNum = parentRowIdx + 1;
      if (!isNaN(optJobRow) && optJobRow !== jobRowNum) {
        console.log(`  ↪ Stale option.jobRow ${optJobRow} did not match "${targetJob || targetCode}"; verified at ${tabName} row ${jobRowNum}`);
      } else {
        console.log(`  → Deleting job row(s) from ${tabName} tab, starting at row ${jobRowNum}`);
      }

      const isJobCosting = isJobCostingStyle({ headers: tabRows[0] || [] });
      const parentRowArr = tabRows[parentRowIdx] || [];
      const parentClientLower = String(parentRowArr[0] || "").trim().toLowerCase();
      const parentJobLower = String(parentRowArr[1] || "").trim().toLowerCase();

      // Collect parent row + contiguous child rows
      const rowsToClear = [jobRowNum];
      for (let ri = parentRowIdx + 1; ri < tabRows.length; ri++) {
        const r = tabRows[ri] || [];
        const rc = String(r[0] || "").trim().toLowerCase();
        const rj = String(r[1] || "").trim().toLowerCase();
        const hasContent = r.some(c => String(c || "").trim() !== "");
        const isChild =
          (!rc && !rj && hasContent) ||
          (parentClientLower && rc === parentClientLower && rj === parentJobLower);
        if (!isChild) break;
        if (!r[32] && !(tabName === "Confirmed" && r[17]) && !r[33] && !r[37]) {
          rowsToClear.push(ri + 1);
        } else {
          break;
        }
      }
      console.log(`  Clearing ${rowsToClear.length} rows: ${rowsToClear.join(", ")}`);

      const optDelInvNos = [];
      const optDelExpIds = [];
      if (tabName === "Confirmed") {
        for (const rNum of rowsToClear) {
          const rArr = tabRows[rNum - 1] || [];
          for (const baseCol of [41, 48, 55]) {
            const ref = String(rArr[baseCol + 1] || "").trim();
            const st = String(rArr[baseCol + 4] || "").trim();
            if (ref && !isPlaceholderInvoice(ref, st)) optDelInvNos.push(ref);
          }
          for (const baseCol of [75, 82, 89]) {
            const extId = String(rArr[baseCol + 6] || "").trim();
            const desc = String(rArr[baseCol] || "").trim();
            const st = String(rArr[baseCol + 5] || "").trim();
            if (extId && !isPlaceholderExpense(extId, desc, st)) optDelExpIds.push(extId);
          }
        }
      }

      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: tabName,
        rowNums: rowsToClear,
        isJobCosting,
        includeCopiedCol: true,
      });
      await sheets.spreadsheets.values.batchClear({
        spreadsheetId: alert.clientId,
        requestBody: { ranges: clearRanges },
        _skipFormulaRecompute: restoreData.length > 0,
        _deferBackgroundRecompute: restoreData.length === 0,
      });
      if (restoreData.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: alert.clientId,
          _deferBackgroundRecompute: true,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: restoreData,
          },
        });
      }

      // Mark alert as accepted in AlertMemory
      const fp2 = alert.fingerprintHash || buildAlertFingerprint(alert);
      const summary2 = `CRM ${alert.alertType} ${alert.clientName} - ${option.jobName || ""}`.trim();
      const legacyCaller = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      try {
        await upsertScopedAlertMemoryAccepted_({
          sheets,
          acId: automationCommanderSheetId,
          fp: fp2,
          alert,
          alertType: alert.type || alert.flagType || "crm",
          alertSummary: summary2,
          callerUser: legacyCaller,
          isSystemAuthorized: Boolean(req?.isSystemAuthorized),
          actionTaken: option?.title || `Removed job "${option.jobName || ""}"`.trim(),
        });
      } catch (ownErr) {
        if (ownErr?.statusCode === 403) {
          return res.status(403).json({ success: false, error: ownErr.message });
        }
        throw ownErr;
      }
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        "",
        sanitizeFormulaInput(JSON.stringify({ jobName: option.jobName, rowsCleared: rowsToClear })),
        "ACCEPTED",
        sanitizeFormulaInput(String(option.title || ""))
      ]);

      try {
        const sessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
        const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
        const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fp2]);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(delete)",
        });
      } catch (rErr) { }

      if (alert?.clientName) await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert.clientName).catch(() => { });
      if (tabName === "Confirmed" && (optDelInvNos.length > 0 || optDelExpIds.length > 0)) {
        await reopenUnassignedAlertsInMemory(sheets, {
          acSheetId: automationCommanderSheetId,
          clientName: alert?.clientName || "",
          clientSheetId: alert.clientId,
          invoiceNos: optDelInvNos,
          expenseIds: optDelExpIds,
        }).catch(() => { });
      }
      await invalidatePmaClientCache(
        alert.clientId,
        alert.masterSheetId || alert.masterId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      return res.status(200).json({
        success: true,
        message: isAdminAcceptCaller
          ? `Cleared ${rowsToClear.length} row(s) from ${tabName} tab`
          : `Removed job from ${tabName}`,
        cellsWritten: clearRanges.length,
      });
    }

    // ── DELETE EXTRA JOB + ADJUST KEPT INVOICE AMOUNT ──────────────────────
    if (option.matchType === "delete_and_update" && option.deleteExtraJob && option.keepInvoiceTarget) {
      const delExtra = option.deleteExtraJob;
      const keepInv = option.keepInvoiceTarget;
      const directDelUpd = await deleteExtraJobAndAdjustInvoiceDirect({
        clientSheetId: alert.clientId,
        clientName: alert.clientName || "",
        delExtra,
        keepInv,
      });
      if (directDelUpd?.handled) {
        if (directDelUpd.notFound || directDelUpd.statusCode === 404) {
          const callerDel = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
          const delIsAdmin = Boolean(req?.isSystemAuthorized || (!callerDel?.isReadOnly && (callerDel?.isAdmin || callerDel?.role === "Admin")));
          return res.status(404).json({
            success: false,
            error: delIsAdmin ? directDelUpd.error : sanitizeSpreadsheetTerms(directDelUpd.error || "Record not found."),
          });
        }
        const fp2 = alert.fingerprintHash || buildAlertFingerprint(alert);
        const summary2 = alert.summary?.summary || `Invoice ${keepInv.invoiceNo} (Deleted extra job and adjusted amount)`;
        try {
          await upsertScopedAlertMemoryAccepted_({
            sheets,
            acId: automationCommanderSheetId,
            fp: fp2,
            alert,
            alertType: alert.type || alert.flagType || "invoice",
            alertSummary: summary2,
            callerUser: acceptDirectSessionUser,
            isSystemAuthorized: Boolean(req?.isSystemAuthorized),
            actionTaken: option?.title || `Deleted extra job and adjusted invoice #${keepInv.invoiceNo}`,
          });
        } catch (ownErr) {
          if (ownErr?.statusCode === 403) {
            return res.status(403).json({ success: false, error: ownErr.message });
          }
          throw ownErr;
        }
        appendTriageLogBackground_(sheets, automationCommanderSheetId, [
          new Date().toISOString(),
          sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
          sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
          sanitizeFormulaInput(String(alert.clientName || "")),
          "",
          sanitizeFormulaInput(JSON.stringify({ deletedExtraJob: delExtra.jobName, rowsCleared: directDelUpd.rowsToClear, adjustedCell: directDelUpd.verifiedAmtCell, newAmount: directDelUpd.newAmountNum })),
          "ACCEPTED",
          sanitizeFormulaInput(String(option.title || ""))
        ]);
        try {
          const sessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
          const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
          const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fp2]);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleAcceptOption(delete_and_update:direct)",
          });
        } catch (rErr) { }
        const directReopenInvs = (directDelUpd.unassignedInvoices || []).map((i) => i.invoiceNo).filter(Boolean);
        const directReopenExps = (directDelUpd.unassignedExpenses || []).map((e) => e.appId).filter(Boolean);
        if (directReopenInvs.length > 0 || directReopenExps.length > 0) {
          await reopenUnassignedAlertsInMemory(sheets, {
            acSheetId: automationCommanderSheetId,
            clientName: alert?.clientName || "",
            clientSheetId: directDelUpd.clientSheetId || alert.clientId,
            invoiceNos: directReopenInvs,
            expenseIds: directReopenExps,
          }).catch(() => { });
        }
        if (!directDelUpd.didInvalidateCache) {
          await invalidatePmaClientCache(
            directDelUpd.clientSheetId || alert.clientId,
            directDelUpd.masterSheetId || alert.masterSheetId || alert.masterId || null,
            ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
          ).catch(() => { });
        }
        const extraJobLabel = delExtra.jobName || (isAdminAcceptCaller && directDelUpd.rowsToClear?.[0] ? `Row ${directDelUpd.rowsToClear[0]}` : "duplicate job");
        return res.status(200).json({
          success: true,
          message: `Deleted extra job "${extraJobLabel}" and adjusted invoice #${keepInv.invoiceNo} to £${directDelUpd.newAmountNum.toFixed(2)}`,
          cellsWritten: (directDelUpd.rowsToClear?.length || 1) + 1,
          didInvalidateCache: true,
        });
      }

      await getLazySheets_();
      const tabResp = await sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: "Confirmed!A1:BJ5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      const tabRows = tabResp.data.values || [];

      const extraParentIdx = resolveVerifiedDeleteParentRowIdx_(tabRows, {
        optJobRow: parseInt(delExtra.parentRowNum, 10),
        targetCode: String(delExtra.projectCode || "").trim(),
        targetClient: String(delExtra.clientName || "").trim(),
        targetJob: String(delExtra.jobName || "").trim(),
        tenantName: alert.clientName || "",
        minJobRow: 2,
      });
      if (extraParentIdx === -1) {
        return res.status(404).json({
          success: false,
          error: `Extra job "${delExtra.jobName || "Job"}" was not found in Confirmed tab — it may have already been deleted.`,
        });
      }

      const extraParentArr = tabRows[extraParentIdx] || [];
      const extraClientLower = String(extraParentArr[0] || "").trim().toLowerCase();
      const extraJobLower = String(extraParentArr[1] || "").trim().toLowerCase();
      const rowsToClear = [extraParentIdx + 1];
      for (let ri = extraParentIdx + 1; ri < tabRows.length; ri++) {
        const r = tabRows[ri] || [];
        const rc = String(r[0] || "").trim().toLowerCase();
        const rj = String(r[1] || "").trim().toLowerCase();
        const hasContent = r.some(c => String(c || "").trim() !== "");
        const isChild =
          (!rc && !rj && hasContent) ||
          (extraClientLower && rc === extraClientLower && rj === extraJobLower);
        if (!isChild) break;
        if (!r[32] && !r[17] && !r[33] && !r[37]) {
          rowsToClear.push(ri + 1);
        } else {
          break;
        }
      }
      const rowsToClearSet = new Set(rowsToClear);

      // Verify kept invoice slot outside rowsToClear
      const normKeepInvNo = String(keepInv.invoiceNo || "").replace(/^#/, "").trim().toLowerCase();
      const amtColBySlot = { 1: "AP", 2: "AW", 3: "BD" };
      const refColIdxBySlot = { 1: 42, 2: 49, 3: 56 };
      let verifiedKeepRow = null;
      let verifiedKeepSlot = null;

      const prefRow = parseInt(keepInv.rowNum, 10);
      const prefSlot = parseInt(keepInv.slotNum, 10);
      if (
        !isNaN(prefRow) &&
        prefRow >= 2 &&
        prefRow <= tabRows.length &&
        !rowsToClearSet.has(prefRow) &&
        refColIdxBySlot[prefSlot] !== undefined
      ) {
        const cellRef = String(tabRows[prefRow - 1]?.[refColIdxBySlot[prefSlot]] || "").replace(/^#/, "").trim().toLowerCase();
        if (cellRef === normKeepInvNo) {
          verifiedKeepRow = prefRow;
          verifiedKeepSlot = prefSlot;
        }
      }
      if (!verifiedKeepRow) {
        for (let ri = 1; ri < tabRows.length; ri++) {
          const rNum = ri + 1;
          if (rowsToClearSet.has(rNum)) continue;
          const r = tabRows[ri] || [];
          for (const sNum of [1, 2, 3]) {
            const cRef = String(r[refColIdxBySlot[sNum]] || "").replace(/^#/, "").trim().toLowerCase();
            if (cRef === normKeepInvNo) {
              verifiedKeepRow = rNum;
              verifiedKeepSlot = sNum;
              break;
            }
          }
          if (verifiedKeepRow) break;
        }
      }
      if (!verifiedKeepRow || !verifiedKeepSlot) {
        return res.status(404).json({
          success: false,
          error: `Could not locate invoice #${keepInv.invoiceNo} on the kept job in Confirmed tab.`,
        });
      }

      const verifiedAmtCell = `${amtColBySlot[verifiedKeepSlot]}${verifiedKeepRow}`;
      const newAmountNum = Math.round((Number(keepInv.newAmount) || 0) * 100) / 100;
      const isJobCosting = isJobCostingStyle({ headers: tabRows[0] || [] });
      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: "Confirmed",
        rowNums: rowsToClear,
        isJobCosting,
        includeCopiedCol: true,
      });

      await sheets.spreadsheets.values.batchClear({
        spreadsheetId: alert.clientId,
        requestBody: { ranges: clearRanges },
        _skipFormulaRecompute: true,
        _deferBackgroundRecompute: true,
      });
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: alert.clientId,
        _deferBackgroundRecompute: false,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: [
            ...restoreData,
            { range: `Confirmed!${verifiedAmtCell}`, values: [[newAmountNum]] },
          ],
        },
      });

      const fp2 = alert.fingerprintHash || buildAlertFingerprint(alert);
      const summary2 = alert.summary?.summary || `Invoice ${keepInv.invoiceNo} (Deleted extra job and adjusted amount)`;
      const legacyCallerDelUpd = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      try {
        await upsertScopedAlertMemoryAccepted_({
          sheets,
          acId: automationCommanderSheetId,
          fp: fp2,
          alert,
          alertType: alert.type || alert.flagType || "invoice",
          alertSummary: summary2,
          callerUser: legacyCallerDelUpd,
          isSystemAuthorized: Boolean(req?.isSystemAuthorized),
          actionTaken: option?.title || `Deleted extra job and adjusted invoice #${keepInv.invoiceNo}`,
        });
      } catch (ownErr) {
        if (ownErr?.statusCode === 403) {
          return res.status(403).json({ success: false, error: ownErr.message });
        }
        throw ownErr;
      }
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        "",
        sanitizeFormulaInput(JSON.stringify({ deletedExtraJob: delExtra.jobName, rowsCleared: rowsToClear, adjustedCell: verifiedAmtCell, newAmount: newAmountNum })),
        "ACCEPTED",
        sanitizeFormulaInput(String(option.title || ""))
      ]);

      try {
        const sessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
        const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
        const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fp2]);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(delete_and_update)",
        });
      } catch (rErr) { }

      if (alert?.clientName) await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert.clientName).catch(() => { });
      await invalidatePmaClientCache(
        alert.clientId,
        alert.masterSheetId || alert.masterId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      const extraJobLabel = delExtra.jobName || (isAdminAcceptCaller && rowsToClear?.[0] ? `Row ${rowsToClear[0]}` : "duplicate job");
      return res.status(200).json({
        success: true,
        message: `Deleted extra job "${extraJobLabel}" and adjusted invoice #${keepInv.invoiceNo} to £${newAmountNum.toFixed(2)}`,
        cellsWritten: clearRanges.length + 1,
      });
    }

    // ── OUTGOINGS WRITE (expense category match) ─────────────────────────
    // When an expense is matched to an Outgoings category (not a Confirmed job),
    // we use structured outgoingsData from the option rather than cell references.
    if (
      (alert.type === "expense" || alert.sheetName === "DirComp") &&
      option.matchType === "category" &&
      option.outgoingsData
    ) {
      console.log(`  → Outgoings category write`);

      const rawPayDate = option.outgoingsData.payDate
        || alert.summary?.datePaid
        || alert.summary?.payDate
        || alert.data?.accounting?.[7]
        || (option.outgoingsData.status === "Paid" ? (option.outgoingsData.recDate || alert.summary?.date) : "");
      const rawTxnId = option.outgoingsData.transactionId
        || alert.summary?.transactionId
        || alert.summary?.appId
        || alert.data?.accounting?.[6]
        || alert.data?.accounting?.[11]
        || "";

      const outgoingsData = {
        ...option.outgoingsData,
        clientName: alert.clientName || "",
        payDate: rawPayDate ? String(rawPayDate).trim() : "",
        transactionId: rawTxnId ? String(rawTxnId).trim() : "",
        mode: req.body.mode || option.outgoingsData.mode || "add_alongside",
      };
      await getLazySheets_();
      const result = await writeOutgoingsExpense(sheets, alert.clientId, outgoingsData);
      console.log(`  ✅ Outgoings write complete: row ${result.sheetRow}, col ${result.colLetter}, £${result.prevValue} → £${result.newValue} (mode: ${result.mode})`);

      // Mark alert as accepted in AlertMemory
      const fp = alert.fingerprintHash || buildAlertFingerprint(alert);
      const alertSummary = alert.summary?.summary || `Expense ${alert.summary?.date || outgoingsData.recDate || ""} • £${alert.summary?.amount || outgoingsData.amount || ""} • ${alert.summary?.description || outgoingsData.description || ""}`.trim();
      const outgCaller = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      try {
        await upsertScopedAlertMemoryAccepted_({
          sheets,
          acId: automationCommanderSheetId,
          fp,
          alert,
          alertType: (alert.flagType && alert.flagType !== "expenseDashboardDiscr")
            ? alert.flagType
            : (alert.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr"),
          alertSummary,
          callerUser: outgCaller,
          isSystemAuthorized: Boolean(req?.isSystemAuthorized),
          actionTaken: option?.title || `Recorded under ${outgoingsData.category || "Outgoings"}`,
        });
      } catch (memErr) {
        if (memErr?.statusCode === 403) {
          return res.status(403).json({ success: false, error: memErr.message });
        }
        console.warn(`  ⚠️ Could not update AlertMemory on outgoings accept: ${memErr.message}`);
      }

      // Record as assigned expense to suppress on frontend by transactionId/appId
      if (rawTxnId && alert.clientName) {
        try {
          await handleMarkExpenseAssigned({
            body: {
              automationCommanderSheetId,
              clientName: alert.clientName,
              appId: String(rawTxnId).trim()
            }
          }, { status: () => ({ json: () => { } }) }, sheets);
        } catch (aeErr) {
          console.warn(`  ⚠️ Could not mark expense assigned: ${aeErr.message}`);
        }
      }

      // Remove alert from caller Redis session synchronously; prune shared precomputed cache in background
      const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fp, String(rawTxnId).trim()]);
      try {
        const sessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
        const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
        if (req.body.sessionId) {
          const sRaw = await redisClient?.get(`triage_alerts:${req.body.sessionId}`);
          if (sRaw) {
            const sData = JSON.parse(sRaw);
            applyAlertRemovalToTriageData(sData, targetIds, canRemoveClient);
            await redisClient?.set(`triage_alerts:${req.body.sessionId}`, JSON.stringify(sData), { EX: TRIAGE_SESSION_TTL_SECONDS });
          }
        }
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(outgoings)",
        });
      } catch (rErr) {
        console.warn(`  ⚠️ Could not sync Redis on outgoings accept: ${rErr.message}`);
      }

      // Fire GAS outgoings pull non-blockingly via waitUntil so Master Sheet syncs notes and clears DirComp
      if (alert.masterSheetId) {
        const pullPromise = handleFireOutgoingsPull({
          body: { clientSheetId: alert.clientId, masterSheetId: alert.masterSheetId }
        }, { status: () => ({ json: () => { } }) }, sheets).catch(() => { });
        try { waitUntil(pullPromise); } catch (_) { }
      }

      // Log to TriageLog in background (gated to legacy/dual-write) and invalidate caches
      const timestamp = new Date().toISOString();
      const logRow = [
        timestamp,
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        sanitizeFormulaInput(String(alert.summary?.amount || "")),
        sanitizeFormulaInput(JSON.stringify({ matchAnalysis: option.matchAnalysis, outgoingsData })),
        "ACCEPTED",
        sanitizeFormulaInput(`Option: ${option.title}`),
      ];
      appendTriageLogBackground_(sheets, automationCommanderSheetId, logRow);

      if (alert?.clientName) await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert.clientName).catch(() => { });
      await invalidatePmaClientCache(
        alert.clientId,
        alert.masterSheetId || alert.masterId || null,
        ["outgoings", "expenses", "cash", "views"]
      ).catch(() => { });

      return res.status(200).json({
        success: true,
        message: `Outgoings write complete: £${result.newValue} in ${option.outgoingsData.categoryName} for ${option.outgoingsData.expenseMonth}`,
        cellsWritten: 1,
      });
    }

    // ── CREATE NEW JOB ────────────────────────────────────────────────────
    // Detect create_new either from matchType field OR from recommendedActions content
    // (Claude sometimes puts matchType inside the action string rather than as a JSON field)
    const isCreateNew = option.matchType === "create_new" ||
      (option.recommendedActions || []).some(a =>
        /create.new|new.row|new.job|add.new.row/i.test(a) || /matchType:\s*create_new/i.test(a)
      );

    if (isCreateNew) {
      console.log(`  → Create new job in Confirmed tab`);
      console.log(`  newJobData present: ${!!option.newJobData}`);
      console.log(`  option keys: ${Object.keys(option).join(", ")}`);
      if (option.newJobData) console.log(`  newJobData: ${JSON.stringify(option.newJobData)}`);

      // If Claude didn't return newJobData, reconstruct it from facts + alert summary
      if (!option.newJobData && option.facts) {
        const f = option.facts;
        const parseAmt = (v) => String(v ?? "").replace(/[£,]/g, "").trim();
        option.newJobData = {
          clientName: String(f.clientName || alert.summary?.client || "").trim(),
          jobName: String(f.jobName || f.jobDescription || option.jobName || "").trim(),
          projectCode: String(f.projectCode || "").trim(),
          revenue: parseAmt(f.totalRevenue || f.revenue || alert.summary?.amount || ""),
          directCosts: "0",
          vatYesNo: String(f.vatYesNo || f.vat || f.vatStatus || "No").trim(),
          projectType: String(f.jobType || f.projectType || "Project").trim(),
          startDate: String(f.startDate || alert.summary?.sentDate || "").trim(),
          endDate: String(f.endDate || "").trim(),
          inv1Ref: String(alert.summary?.invoiceNo || "").trim(),
          inv1Amount: parseAmt(alert.summary?.amount || ""),
          inv1SentDate: String(alert.summary?.sentDate || "").trim(),
          inv1DaysToPay: String(f.daysToPayValue || "30").trim(),
          inv1Status: String(alert.summary?.status || "").trim(),
        };
        console.log(`  Reconstructed newJobData from facts: ${JSON.stringify(option.newJobData)}`);
      }

      // Read client's default days to pay from DataChgAlert!B52 (Master Sheet)
      let clientDefaultDays = 30;
      let targetMasterId = alert.masterSheetId ? (extractSheetIdFromUrl(alert.masterSheetId) || alert.masterSheetId) : null;
      if (!targetMasterId && (alert.clientId || alert.clientName)) {
        try {
          const { clientsArray } = await getAllClients(sheets, { isAdmin: true }, false);
          const found = clientsArray?.find(c =>
            (alert.clientId && (extractSheetIdFromUrl(c.clientSheetId) === alert.clientId || extractSheetIdFromUrl(c.masterSheetId) === alert.clientId)) ||
            (alert.clientName && c.clientName?.toLowerCase() === alert.clientName.toLowerCase())
          );
          if (found?.masterSheetId) {
            targetMasterId = extractSheetIdFromUrl(found.masterSheetId) || found.masterSheetId;
          }
        } catch (e) { }
      }
      try {
        const tols = await getToleranceValues(sheets, targetMasterId || alert.clientId);
        const b52Val = parseInt(tols?.defaultDaysToPay, 10);
        if (!isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
          clientDefaultDays = b52Val;
        }
      } catch (e) { }

      if (option.newJobData && (!option.newJobData.inv1DaysToPay || option.newJobData.inv1DaysToPay === "30")) {
        option.newJobData.inv1DaysToPay = String(clientDefaultDays);
      }

      const directCreateTriage = await createTriageJobDirect({
        clientSheetId: alert.clientId,
        masterSheetId: targetMasterId || alert.masterSheetId || alert.masterId || "",
        clientName: alert.clientName || "",
        option,
        alert,
        clientDefaultDays,
      });
      if (directCreateTriage?.handled) {
        if (directCreateTriage.statusCode && !directCreateTriage.success) {
          const callerCr = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
          const crIsAdmin = Boolean(req?.isSystemAuthorized || (!callerCr?.isReadOnly && (callerCr?.isAdmin || callerCr?.role === "Admin")));
          return res.status(directCreateTriage.statusCode).json({
            success: false,
            error: crIsAdmin ? directCreateTriage.error : sanitizeSpreadsheetTerms(directCreateTriage.error || "Failed creating job."),
          });
        }
        const fingerprintHash2 = alert.fingerprintHash || buildAlertFingerprint(alert);
        const createCaller = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
        try {
          const checkRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fingerprintHash2] });
          const existingRow = findMemoryRow(checkRows, fingerprintHash2);
          const own = checkAlertMemoryRowOwnership_(existingRow, {
            alertClientName: alert.clientName || "",
            callerUser: createCaller,
            isSystemAuthorized: Boolean(req?.isSystemAuthorized),
          });
          if (!own.ok) {
            return res.status(403).json({ success: false, error: own.error });
          }
        } catch (ownCheckErr) {
          if (ownCheckErr?.statusCode === 403) return res.status(403).json({ success: false, error: ownCheckErr.message });
        }
        await updateHandledAlertHash(automationCommanderSheetId, fingerprintHash2, "accepted").catch(() => { });
        try {
          const sessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
          const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
          const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fingerprintHash2]);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleAcceptOption(isCreateNew:direct)",
          });
        } catch (rErr) { }
        if (!directCreateTriage.didInvalidateCache) {
          await invalidatePmaClientCache(
            directCreateTriage.clientSheetId || alert.clientId,
            directCreateTriage.masterSheetId || alert.masterSheetId || alert.masterId || null,
            ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
          ).catch(() => { });
        }
        appendTriageLogBackground_(sheets, automationCommanderSheetId, [
          new Date().toISOString(),
          sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
          sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
          sanitizeFormulaInput(String(alert.clientName || "")),
          sanitizeFormulaInput(String(alert.summary?.amount || "")),
          sanitizeFormulaInput(JSON.stringify({ matchAnalysis: option.matchAnalysis })),
          "ACCEPTED",
          sanitizeFormulaInput(`Created new job at row ${directCreateTriage.newRow}: ${option.title}`),
        ]);
        const postLogPromise = (async () => {
          try {
            await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
            const memoryRows2 = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, {
              hashes: [fingerprintHash2],
            });
            const memoryRow2 = findMemoryRow(memoryRows2, fingerprintHash2);
            const alertSummary2 = alert.summary?.summary || `${alert.type} ${fingerprintHash2}`;
            const snap2 = mergeActionedSnapshotJson_(memoryRow2?.dataSnapshot || alert, {}, createCaller, {
              actionKind: "actioned",
              actionTaken: option?.title || option?.label || "Created new job",
            });
            if (memoryRow2 && (!memoryRow2.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow2.clientName))) {
              await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow2.rowIndex, { ...memoryRow2, status: "accepted", dataSnapshot: snap2 });
            } else {
              await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
                fingerprintHash: fingerprintHash2, alertType: alert.type || alert.flagType || "unknown",
                clientName: alert.clientName || "", alertSummary: alertSummary2,
                cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: snap2,
              });
            }
          } catch (postWriteErr) {
            console.log(`  ⚠️ Post-write logging failed (job was still created): ${postWriteErr.message}`);
          }
        })();
        if (typeof waitUntil === "function") waitUntil(postLogPromise);
        else await postLogPromise;
        const isAdminCallerCreate = Boolean(req.isSystemAuthorized || (req?._liveSessionUser || sessionUserArg || getSessionUser(req))?.isAdmin);
        return res.status(200).json({
          success: true,
          message: isAdminCallerCreate
            ? `Created new job at row ${directCreateTriage.newRow} in ${directCreateTriage.writeTab} tab`
            : `Created new job "${option.jobName || option.clientName || "Job"}"`,
          cellsWritten: directCreateTriage.cellsWritten,
          ...(isAdminCallerCreate ? { newRow: directCreateTriage.newRow } : {}),
          didInvalidateCache: true,
        });
      }

      const writeTab = (alert.type === "crm" || alert.sheetName === "CRMComp")
        ? (alert.mode === "Pipeline" ? "Pipeline" : "Confirmed")
        : "Confirmed";
      const startRow = 2;

      // Read target tab across full width A1:CR5000 to find next available row safely
      await getLazySheets_();
      const tabResp = await sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: `${writeTab}!A1:CR5000`,
      });
      const allRows = tabResp.data.values || [];

      // Step 1: Find the last row with active job or slot data
      let lastJobRow = startRow - 1;
      const maxSlotCheckCol = writeTab === "Confirmed" ? 61 : 59;
      for (let i = startRow - 1; i < allRows.length; i++) {
        const row = allRows[i] || [];
        const hasA = row[0] !== undefined && String(row[0]).trim() !== "";
        const hasB = row[1] !== undefined && String(row[1]).trim() !== "";
        const hasRev = row[32] !== undefined && String(row[32]).trim() !== "";
        const hasRech = writeTab === "Confirmed" && hasNonZeroMoney_(row[17]);
        const hasDates = (row[37] !== undefined && String(row[37]).trim() !== "") || (row[38] !== undefined && String(row[38]).trim() !== "");

        let hasSlotData = false;
        for (let c = 41; c <= maxSlotCheckCol; c++) {
          if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
        }
        if (!hasSlotData) {
          for (let c = 75; c <= 95; c++) {
            if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
          }
        }

        if (hasA || hasB || hasRev || hasRech || hasDates || hasSlotData) {
          lastJobRow = i + 1; // 1-indexed
        }
      }

      // Step 2: Find the FIRST blank row beneath all existing jobs
      let newRow = Math.max(startRow, lastJobRow + 1);
      const blankIndices = [
        0, 1, 2, 3, 4,
        ...(writeTab === "Confirmed" ? [17, 46, 53, 60] : []),
        32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 48, 55, 75, 82, 89
      ];
      for (let r = lastJobRow; r < allRows.length; r++) {
        const row = allRows[r] || [];
        const isBlank = blankIndices.every(idx => {
          const v = row[idx];
          if (idx === 17) return !hasNonZeroMoney_(v);
          return v === undefined || v === null || String(v).trim() === "";
        });
        if (isBlank) {
          newRow = r + 1; // 1-indexed
          break;
        }
      }
      console.log(`  Next available row on ${writeTab}: ${newRow}`);

      // Days to pay resolution: strictly integer number (0 to 365), never a date string, defaults to DataChgAlert!B52
      const daysVal = (v) => {
        if (v === undefined || v === null || v === "") return String(clientDefaultDays);
        const s = String(v).trim();
        if (/^[0-9]{4}[-/]/.test(s) || /[A-Za-z]{3}/.test(s) || /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s)) {
          return String(clientDefaultDays);
        }
        const p = parseInt(s.replace(/[^\d-]/g, ""), 10);
        return !isNaN(p) && p >= 0 && p <= 365 ? String(p) : String(clientDefaultDays);
      };

      // Parse cell updates from newJobData (structured) or fall back to text parsing
      const isJobCostingTabForCreate = isJobCostingStyle({ headers: allRows[0] || [] });
      const createCellUpdates = [];
      const jobCostingFormulaUpdates = [];

      if (option.newJobData && typeof option.newJobData === "object") {
        // Primary path: Claude returned structured newJobData - map fields to columns
        const d = option.newJobData;
        const strVal = (v) => String(v ?? "").trim();
        const numVal = (v) => String(v ?? "").replace(/[£,]/g, "").trim();

        const isJobCosting = isJobCostingTabForCreate;
        const confRechargedPairs = writeTab === "Confirmed"
          ? [
            ["R", numVal(d.rechargedExpenses)],
            ["AU", numVal(d.inv1OfWhichRechgd)],
            ["AV", strVal(d.inv1CostMonth)],
            ["BB", numVal(d.inv2OfWhichRechgd)],
            ["BC", strVal(d.inv2CostMonth)],
            ["BI", numVal(d.inv3OfWhichRechgd)],
            ["BJ", strVal(d.inv3CostMonth)],
          ]
          : [];
        const rawExtCost = numVal(d.externalCosts ?? d.directCosts ?? d.directCostBudget ?? "");
        const hasNonZeroExternalCost =
          rawExtCost !== "" && !Number.isNaN(Number(rawExtCost)) && Number(rawExtCost) !== 0;
        const fieldMap = isJobCosting
          ? [
            ["A", strVal(d.clientName)],
            ["B", strVal(d.jobName)],
            ["C", strVal(d.projectCode)],
            ["D", toSheetDateFormat(new Date())],
            ...(hasNonZeroExternalCost ? [["Q", rawExtCost]] : []),
            ["AG", numVal(d.revenue)],
            ["AI", strVal(d.vatYesNo || "No")],
            ["AJ", strVal(d.projectType || "Project")],
            ["AL", strVal(d.startDate)],
            ["AM", strVal(d.endDate)],
            ...(writeTab === "Pipeline" && strVal(d.likelihood) ? [["AN", strVal(d.likelihood)]] : []),
            // Inv1
            ["AP", numVal(d.inv1Amount)],
            ["AQ", strVal(d.inv1Ref)],
            ["AR", strVal(d.inv1SentDate)],
            ["AS", daysVal(d.inv1DaysToPay)],
            ["AT", strVal(d.inv1Status || (d.inv1Amount ? "Sent" : ""))],
            // Inv2 (if present)
            ["AW", numVal(d.inv2Amount || "")],
            ["AX", strVal(d.inv2Ref || "")],
            ["AY", strVal(d.inv2SentDate || "")],
            ["AZ", d.inv2Amount ? daysVal(d.inv2DaysToPay) : ""],
            ["BA", strVal(d.inv2Status || "")],
            // Inv3 (if present)
            ["BD", numVal(d.inv3Amount || "")],
            ["BE", strVal(d.inv3Ref || "")],
            ["BF", strVal(d.inv3SentDate || "")],
            ["BG", d.inv3Amount ? daysVal(d.inv3DaysToPay) : ""],
            ["BH", strVal(d.inv3Status || "")],
            ...confRechargedPairs,
          ]
          : [
            ["A", strVal(d.clientName)],
            ["B", strVal(d.jobName)],
            ["C", strVal(d.projectCode)],
            ["D", toSheetDateFormat(new Date())],
            ["AG", numVal(d.revenue)],
            ["AH", numVal(d.directCosts ?? d.directCostBudget ?? "0")],
            ["AI", strVal(d.vatYesNo || "No")],
            ["AJ", strVal(d.projectType || "Project")],
            ["AL", strVal(d.startDate)],
            ["AM", strVal(d.endDate)],
            ...(writeTab === "Pipeline" && strVal(d.likelihood) ? [["AN", strVal(d.likelihood)]] : []),
            // Inv1
            ["AP", numVal(d.inv1Amount)],
            ["AQ", strVal(d.inv1Ref)],
            ["AR", strVal(d.inv1SentDate)],
            ["AS", daysVal(d.inv1DaysToPay)],
            ["AT", strVal(d.inv1Status || (d.inv1Amount ? "Sent" : ""))],
            // Inv2 (if present)
            ["AW", numVal(d.inv2Amount || "")],
            ["AX", strVal(d.inv2Ref || "")],
            ["AY", strVal(d.inv2SentDate || "")],
            ["AZ", d.inv2Amount ? daysVal(d.inv2DaysToPay) : ""],
            ["BA", strVal(d.inv2Status || "")],
            // Inv3 (if present)
            ["BD", numVal(d.inv3Amount || "")],
            ["BE", strVal(d.inv3Ref || "")],
            ["BF", strVal(d.inv3SentDate || "")],
            ["BG", d.inv3Amount ? daysVal(d.inv3DaysToPay) : ""],
            ["BH", strVal(d.inv3Status || "")],
            ...confRechargedPairs,
          ];

        for (const [col, val] of fieldMap) {
          if (val !== "") createCellUpdates.push({ cell: `${col}${newRow}`, value: val });
        }

        if (isJobCosting) {
          const formulasMap = getJobCostingRowFormulasMap(writeTab, newRow);
          const colIdxToColLetter = (idx) => {
            let temp = idx + 1;
            let letter = "";
            while (temp > 0) {
              let mod = (temp - 1) % 26;
              letter = String.fromCharCode(65 + mod) + letter;
              temp = Math.floor((temp - mod) / 26);
            }
            return letter;
          };
          for (const [colIdxStr, formula] of Object.entries(formulasMap)) {
            const colLetter = colIdxToColLetter(parseInt(colIdxStr, 10));
            jobCostingFormulaUpdates.push({ cell: `${colLetter}${newRow}`, value: formula });
          }
        }
        console.log(`  newJobData parsed: ${createCellUpdates.length} fields (+${jobCostingFormulaUpdates.length} formulas)`);

      } else if (Array.isArray(option?.cellUpdates) && option.cellUpdates.length > 0) {
        for (const u of option.cellUpdates) {
          if (u && u.cell && u.value !== undefined) {
            createCellUpdates.push({ cell: String(u.cell).toUpperCase(), value: String(u.value) });
          }
        }
      } else {
        // Fallback: try to parse from recommendedActions text
        for (const actionString of (option.recommendedActions || [])) {
          // Format 1: "write VALUE to Col X"
          const regex1 = /\bwrite\s+(?:"([^"]*)"|'([^']*)'|([^\s"',()][^"']*?))\s+to\s+Col(?:umn)?\s+([A-Z]{1,3})(?=\s*[,.()\n]|$)/gi;
          let match1;
          while ((match1 = regex1.exec(actionString)) !== null) {
            const val1 = match1[1] !== undefined ? match1[1].trim() : match1[2] !== undefined ? match1[2].trim() : String(match1[3] ?? "").trim();
            if (match1[3] !== undefined && /\bto\s+[A-Z]{1,3}\d+/i.test(val1)) continue;
            if (val1 !== undefined) {
              createCellUpdates.push({ cell: `${match1[4]}${newRow}`, value: val1 });
            }
          }
        }
        if (createCellUpdates.length === 0) {
          // Format 2: "write VALUE to A251"
          for (const u of parseRecommendedActionCellUpdates_(option.recommendedActions || [])) {
            createCellUpdates.push(u);
          }
        }
        console.log(`  Text fallback parsed: ${createCellUpdates.length} fields`);
      }

      if (createCellUpdates.length === 0 && jobCostingFormulaUpdates.length === 0) {
        return res.status(400).json({ success: false, error: "Could not parse any cell writes from create_new recommendedActions. Check the Claude output format." });
      }

      // Sanitise and write
      const MONTHS_NEW = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const DAYS_TO_PAY_COLS = new Set(["AS", "AZ", "BG", "CB", "CI", "CP"]);

      const sanitiseNew = (cell, val) => {
        const colLetters = String(cell || "").replace(/[0-9]/g, "").toUpperCase();
        if (DAYS_TO_PAY_COLS.has(colLetters)) {
          return daysVal(val);
        }
        return formatTriageCellValueForSheet_(cell, val, { normalizeJsIsoDates: true, escapeText: true });
      };

      const isProtectedJobCol = (colLetters) => {
        const colIdx0 = colLetters.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        const revFormulaProtected = colIdx0 >= (writeTab === "Confirmed" ? 62 : 60) && colIdx0 <= 74;
        const dirCostTotalProtected = (colIdx0 >= 96 && colIdx0 <= 106) || colIdx0 === 40;
        if (revFormulaProtected || dirCostTotalProtected) return true;
        if (isJobCostingTabForCreate) {
          return (
            (colIdx0 >= 5 && colIdx0 <= 15) ||
            (colIdx0 >= 18 && colIdx0 <= 29 && !(writeTab === "Confirmed" && colIdx0 === 17)) ||
            colIdx0 === 31 ||
            colIdx0 === 33
          );
        }
        return (colIdx0 >= 5 && colIdx0 <= 29 && !(writeTab === "Confirmed" && colIdx0 === 17)) || colIdx0 === 31;
      };
      const safeCreateUpdates = createCellUpdates.filter(({ cell }) => {
        const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
        if (!m) return false;
        const rowNum = parseInt(m[2], 10);
        const colIdx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        if (rowNum < 2 || rowNum > 5000 || colIdx0 < 0 || colIdx0 >= 200) return false;
        if ((writeTab === "Confirmed" || writeTab === "Pipeline") && isProtectedJobCol(m[1])) return false;
        return true;
      });

      const createdTypeCell = safeCreateUpdates.find(u => String(u.cell || "").toUpperCase() === `AJ${newRow}`);
      const isCreatedRetainer =
        writeTab === "Confirmed" &&
        (String(option?.newJobData?.projectType || "").trim().toLowerCase() === "retainer" ||
          String(createdTypeCell?.value || "").trim().toLowerCase() === "retainer");

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: alert.clientId,
        _deferBackgroundRecompute: !isCreatedRetainer,
        requestBody: {
          data: [
            ...safeCreateUpdates.map(({ cell, value }) => ({
              range: `${writeTab}!${cell}`,
              values: [[sanitiseNew(cell, value)]],
            })),
            ...jobCostingFormulaUpdates.map(({ cell, value }) => ({
              range: `${writeTab}!${cell}`,
              values: [[value]],
            })),
          ],
          valueInputOption: "USER_ENTERED",
        },
      });

      console.log(`  ✅ Created new job at row ${newRow} with ${safeCreateUpdates.length + jobCostingFormulaUpdates.length} fields`);

      if (isCreatedRetainer) {
        provisionRetainerScheduleInBackground(sheets, {
          clientSheetId: alert.clientId,
          masterSheetId: alert.masterSheetId || alert.masterId,
          clientName: alert.clientName || "",
          parentRowNum: newRow,
          client: option?.newJobData?.clientName || "",
          jobName: option?.newJobData?.jobName || "",
        });
      }

      // Update handled hash & caches synchronously before returning so immediate reloads don't flash this alert
      const fingerprintHash2 = alert.fingerprintHash || buildAlertFingerprint(alert);
      const legacyCreateCaller = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      try {
        const checkRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fingerprintHash2] });
        const existingRow = findMemoryRow(checkRows, fingerprintHash2);
        const own = checkAlertMemoryRowOwnership_(existingRow, {
          alertClientName: alert.clientName || "",
          callerUser: legacyCreateCaller,
          isSystemAuthorized: Boolean(req?.isSystemAuthorized),
        });
        if (!own.ok) {
          return res.status(403).json({ success: false, error: own.error });
        }
      } catch (ownCheckErr) {
        if (ownCheckErr?.statusCode === 403) return res.status(403).json({ success: false, error: ownCheckErr.message });
      }
      await updateHandledAlertHash(automationCommanderSheetId, fingerprintHash2, "accepted").catch(() => { });
      try {
        const sessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
        const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
        const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fingerprintHash2]);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(isCreateNew)",
        });
      } catch (rErr) { }
      if (alert?.clientName) await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert.clientName).catch(() => { });
      await invalidatePmaClientCache(
        alert.clientId,
        alert.masterSheetId || alert.masterId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        sanitizeFormulaInput(String(alert.summary?.amount || "")),
        sanitizeFormulaInput(JSON.stringify({ matchAnalysis: option.matchAnalysis })),
        "ACCEPTED",
        sanitizeFormulaInput(`Created new job at row ${newRow}: ${option.title}`),
      ]);

      // Sync full AlertMemory row in background via waitUntil
      const postLogPromise = (async () => {
        try {
          await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
          const memoryRows2 = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, {
            hashes: [fingerprintHash2],
          });
          const memoryRow2 = findMemoryRow(memoryRows2, fingerprintHash2);
          const alertSummary2 = alert.summary?.summary || `${alert.type} ${fingerprintHash2}`;
          const snap2 = mergeActionedSnapshotJson_(memoryRow2?.dataSnapshot || alert, {}, legacyCreateCaller, {
            actionKind: "actioned",
            actionTaken: option?.title || option?.label || "Created new job",
          });
          if (memoryRow2 && (!memoryRow2.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow2.clientName))) {
            await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow2.rowIndex, { ...memoryRow2, status: "accepted", dataSnapshot: snap2 });
          } else {
            await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
              fingerprintHash: fingerprintHash2, alertType: alert.type || alert.flagType || "unknown",
              clientName: alert.clientName || "", alertSummary: alertSummary2,
              cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: snap2,
            });
          }
        } catch (postWriteErr) {
          console.log(`  ⚠️ Post-write logging failed (job was still created): ${postWriteErr.message}`);
        }
      })();
      if (typeof waitUntil === "function") {
        waitUntil(postLogPromise);
      } else {
        await postLogPromise;
      }

      const isAdminCallerCreate = Boolean(req.isSystemAuthorized || (req?._liveSessionUser || sessionUserArg || getSessionUser(req))?.isAdmin);
      return res.status(200).json({
        success: true,
        message: isAdminCallerCreate
          ? `Created new job at row ${newRow} in ${writeTab} tab`
          : `Created new job "${option.jobName || option.clientName || "Job"}"`,
        cellsWritten: createCellUpdates.length,
        ...(isAdminCallerCreate ? { newRow } : {}),
      });
    }

    // ── SPLIT INVOICE (1-click multi-job placement) ──────────────────────
    if (option.matchType === "split_invoice") {
      if (!req.isSystemAuthorized && acceptDirectSessionUser && isReadOnlySession(acceptDirectSessionUser)) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: Read-only sessions cannot modify invoices.",
        });
      }
      if (
        alert.clientName &&
        !req.isSystemAuthorized &&
        acceptDirectSessionUser &&
        !acceptDirectSessionUser.isAdmin &&
        !isUserAuthorizedForClient(acceptDirectSessionUser, alert.clientName)
      ) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: Not authorized to modify alerts for this client.",
        });
      }

      const splitRes = await applyTriageSplitInvoiceDirect({
        clientSheetId: alert.clientId,
        masterSheetId: alert.masterSheetId || alert.masterId || "",
        clientName: alert.clientName || "",
        option,
        alert,
        sessionUser: acceptDirectSessionUser,
        isSystemAuthorized: Boolean(req?.isSystemAuthorized),
      });
      if (!splitRes?.handled) {
        return res.status(400).json({
          success: false,
          error: "Split invoice placement requires relational mode.",
        });
      }
      const isAdminCallerSplit = Boolean(req.isSystemAuthorized || acceptDirectSessionUser?.isAdmin);
      if (!splitRes.success) {
        const errText = isAdminCallerSplit ? splitRes.error : sanitizeSpreadsheetTerms(splitRes.error);
        return res.status(splitRes.statusCode || 400).json({ success: false, error: errText });
      }

      const splitFpHash = alert.fingerprintHash || buildAlertFingerprint(alert);
      const splitInvNo = String(alert.summary?.invoiceNo || "").trim();
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        sanitizeFormulaInput(String(splitRes.totalAllocated || "")),
        sanitizeFormulaInput(JSON.stringify({ allocationsWritten: splitRes.allocationsWritten, isFullSplit: splitRes.isFullSplit })),
        splitRes.isFullSplit ? "ACCEPTED" : "PARTIAL_SPLIT",
        sanitizeFormulaInput(`Split invoice ${splitInvNo} across ${splitRes.allocationsWritten} job(s)`),
      ]);

      try {
        await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
        const memRowsSplit = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [splitFpHash] });
        const memRowSplit = findMemoryRow(memRowsSplit, splitFpHash);
        const splitSummaryText = alert.summary?.summary || `Invoice ${splitInvNo} split`;
        const splitActionSnap = mergeActionedSnapshotJson_(memRowSplit?.dataSnapshot || alert, {}, acceptDirectSessionUser, {
          actionKind: "actioned",
          actionTaken: `Split invoice #${splitInvNo} across ${splitRes.allocationsWritten} job(s)`,
        });
        if (splitRes.isFullSplit) {
          if (memRowSplit && (!memRowSplit.clientName || !alert.clientName || matchesClientName(alert.clientName, memRowSplit.clientName))) {
            await updateAlertMemoryRow(sheets, automationCommanderSheetId, memRowSplit.rowIndex, {
              ...memRowSplit,
              status: "accepted",
              dataSnapshot: splitActionSnap,
            });
          } else {
            await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
              fingerprintHash: splitFpHash,
              alertType: alert.type || alert.flagType || "invoice",
              clientName: alert.clientName || "",
              alertSummary: splitSummaryText,
              cachedOptionsJSON: "",
              status: "accepted",
              ignoreReason: "",
              dataSnapshot: splitActionSnap,
            });
          }
        } else if (memRowSplit && (!memRowSplit.clientName || !alert.clientName || matchesClientName(alert.clientName, memRowSplit.clientName))) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, memRowSplit.rowIndex, {
            ...memRowSplit,
            cachedOptionsJSON: "",
          });
        }
      } catch (memSplitErr) {
        console.log(`  ⚠ AlertMemory split update failed (non-fatal): ${memSplitErr.message}`);
      }

      if (splitRes.isFullSplit) {
        try {
          const canRemoveClient = buildClientScopedRemovalCheck_(req, acceptDirectSessionUser, alert.clientName ? [alert.clientName] : []);
          const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [splitFpHash]);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleAcceptOption(split_invoice)",
          });
        } catch (rErr) { }
      }

      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: alert.clientName || "",
        category: "INVOICES",
        action: "Split invoice placed",
        summary: `Placed £${splitRes.totalAllocated.toFixed(2)} of invoice #${splitInvNo} across ${splitRes.allocationsWritten} job(s) (${alert.clientName || "Client"})`,
        details: {
          invoiceNo: splitInvNo,
          allocationsWritten: splitRes.allocationsWritten,
          existingJobsPlaced: splitRes.existingJobsPlaced || 0,
          pipelineJobsPromoted: splitRes.pipelineJobsPromoted || 0,
          newJobsCreated: splitRes.newJobsCreated || 0,
          totalAllocated: splitRes.totalAllocated,
          isFullSplit: splitRes.isFullSplit,
        },
        userEmail: acceptDirectSessionUser?.email || "",
        fingerprintHash: splitFpHash,
      }).catch((e) => console.error("PMA log failed:", e));

      if (!splitRes.didInvalidateCache) {
        await invalidatePmaClientCache(
          splitRes.clientSheetId || alert?.clientId || alert?.clientSheetId || null,
          splitRes.masterSheetId || alert?.masterSheetId || alert?.masterId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });
      }

      const splitDetailParts = [];
      if (splitRes.newJobsCreated > 0) {
        splitDetailParts.push(`${splitRes.newJobsCreated} new ${splitRes.newJobsCreated === 1 ? "job" : "jobs"} created`);
      }
      if (splitRes.pipelineJobsPromoted > 0) {
        splitDetailParts.push(`${splitRes.pipelineJobsPromoted} confirmed from pipeline`);
      }
      const splitDetailSuffix = splitDetailParts.length > 0 ? ` (${splitDetailParts.join(", ")})` : "";

      return res.status(200).json({
        success: true,
        partialSplit: !splitRes.isFullSplit,
        allocationsWritten: splitRes.allocationsWritten,
        existingJobsPlaced: splitRes.existingJobsPlaced || 0,
        pipelineJobsPromoted: splitRes.pipelineJobsPromoted || 0,
        newJobsCreated: splitRes.newJobsCreated || 0,
        totalAllocated: splitRes.totalAllocated,
        cellsWritten: splitRes.cellsWritten,
        didInvalidateCache: true,
        message: splitRes.isFullSplit
          ? `Placed split invoice across ${splitRes.allocationsWritten} ${splitRes.allocationsWritten === 1 ? "job" : "jobs"}${splitDetailSuffix}`
          : `Placed £${splitRes.totalAllocated.toFixed(2)} across ${splitRes.allocationsWritten} ${splitRes.allocationsWritten === 1 ? "job" : "jobs"}${splitDetailSuffix}; remaining lines remain open for assignment`,
      });
    }

    const directCellRes = await applyTriageCellUpdatesDirect({
      clientSheetId: alert.clientId,
      masterSheetId: alert.masterSheetId || alert.masterId || "",
      clientName: alert.clientName || "",
      option,
      alert,
      sessionUser: acceptDirectSessionUser,
      isSystemAuthorized: Boolean(req?.isSystemAuthorized),
      updateJobRevenue,
      keepJobRevenue,
    });
    if (directCellRes?.handled) {
      if (directCellRes.statusCode && !directCellRes.success) {
        const isAdminCallerErr = Boolean(req.isSystemAuthorized || acceptDirectSessionUser?.isAdmin);
        const errText = isAdminCallerErr
          ? directCellRes.error
          : sanitizeSpreadsheetTerms(directCellRes.error);
        return res.status(directCellRes.statusCode).json({ success: false, error: errText });
      }
      const timestamp = new Date().toISOString();
      const alertAmount = alert.summary?.amount || alert.data?.amount || alert.data?.revenue || "";
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        timestamp,
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        sanitizeFormulaInput(String(alertAmount)),
        sanitizeFormulaInput(JSON.stringify({
          matchAnalysis: option.matchAnalysis,
          allocationBreakdown: option.allocationBreakdown,
        })),
        "ACCEPTED",
        sanitizeFormulaInput(`Option: ${option.title}`),
      ]);
      const fpHashFinal = alert.fingerprintHash || buildAlertFingerprint(alert);
      try {
        await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
        const memoryRowsFinal = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fpHashFinal] });
        const memRowFinal = findMemoryRow(memoryRowsFinal, fpHashFinal);
        const alertSummaryFinal = alert.summary?.summary || `${alert.type || alert.flagType} ${fpHashFinal}`;
        const directSnapFinal = mergeActionedSnapshotJson_(memRowFinal?.dataSnapshot || alert, {}, acceptDirectSessionUser, {
          actionKind: "actioned",
          actionTaken: option.title || option.label || "Applied option",
        });
        if (memRowFinal && (!memRowFinal.clientName || !alert.clientName || matchesClientName(alert.clientName, memRowFinal.clientName))) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, memRowFinal.rowIndex, {
            ...memRowFinal, status: "accepted", dataSnapshot: directSnapFinal,
          });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash: fpHashFinal,
            alertType: alert.type || alert.flagType || "unknown",
            clientName: alert.clientName || "",
            alertSummary: alertSummaryFinal,
            cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: directSnapFinal,
          });
        }
      } catch (memErr) {
        console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
      }
      try {
        const canRemoveClient = buildClientScopedRemovalCheck_(req, acceptDirectSessionUser, alert.clientName ? [alert.clientName] : []);
        const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fpHashFinal]);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(final:direct)",
        });
      } catch (rErr) { }
      const alertCat = (() => {
        const t = String(alert.type || alert.alertType || alert.flagType || "").toLowerCase();
        if (t.includes("inv")) return "INVOICES";
        if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor")) return "EXPENSES";
        if (t.includes("crm")) return "CRM";
        if (t.includes("ret")) return "RETAINER";
        return "TRIAGE";
      })();
      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: alert.clientName || "",
        category: alertCat,
        action: "Alert Option Accepted",
        summary: `Accepted option for ${alert.clientName || "Client"} (${alert.type || alert.flagType || "alert"}): "${option.title || option.label || "Option"}"`,
        details: {
          alertType: alert.type || alert.alertType || alert.flagType,
          optionTitle: option.title || option.label,
          matchType: option.matchType,
          clientName: alert.clientName,
          cellsWritten: directCellRes.cellsWritten,
          updatedJobRevenue: Boolean(directCellRes.updatedJobRevenue),
        },
        userEmail: acceptDirectSessionUser?.email || "",
        fingerprintHash: fpHashFinal,
      }).catch(e => console.error("PMA log failed:", e));
      if (!directCellRes.didInvalidateCache) {
        await invalidatePmaClientCache(
          directCellRes.clientSheetId || alert?.clientId || alert?.clientSheetId || null,
          directCellRes.masterSheetId || alert?.masterSheetId || alert?.masterId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });
      }
      const isAdminCallerFinal = Boolean(req.isSystemAuthorized || acceptDirectSessionUser?.isAdmin);
      return res.status(200).json({
        success: true,
        message: isAdminCallerFinal ? "Option accepted and applied" : "Option accepted and applied",
        cellsWritten: directCellRes.cellsWritten,
        didInvalidateCache: true,
      });
    }

    await getLazySheets_();
    const cellUpdates = [];
    if (Array.isArray(option?.cellUpdates) && option.cellUpdates.length > 0) {
      for (const u of option.cellUpdates) {
        if (u && u.cell && !cellUpdates.some((x) => x.cell === String(u.cell).toUpperCase())) {
          cellUpdates.push({ cell: String(u.cell).toUpperCase(), value: u.value });
        }
      }
    }

    if (option.vatUpdate && Array.isArray(option.vatUpdate.cells)) {
      for (const cell of option.vatUpdate.cells) {
        const upperCell = String(cell || "").trim().toUpperCase();
        if (upperCell && !cellUpdates.some(u => u.cell === upperCell)) {
          cellUpdates.push({ cell: upperCell, value: option.vatUpdate.newValue });
        }
      }
    }

    if (!Array.isArray(option?.cellUpdates) || option.cellUpdates.length === 0) {
      for (const u of parseRecommendedActionCellUpdates_(option.recommendedActions || [])) {
        if (!cellUpdates.some((x) => x.cell === u.cell)) {
          cellUpdates.push(u);
        }
      }
    }

    // Safety fallback: if this is an Outgoings tab update but no cells were parsed from recommendedActions,
    // resolve the vendor row directly in handleAcceptOption!
    if (cellUpdates.length === 0 && (option.tabName === "Outgoings" || alert.sheetName === "DirComp" || alert.type === "expense")) {
      const isVatAction = (option.title && /vat/i.test(option.title)) || (option.recommendedActions && option.recommendedActions.some(a => /vat/i.test(a)));
      if (isVatAction) {
        const newVatVal = (option.title && /to\s+["']?no["']?/i.test(option.title)) ? "No" : "Yes";
        const txId = String(alert.data?.confirmed?.[0] || alert.data?.accounting?.[6] || alert.summary?.appId || alert.summary?.transactionId || "").trim();
        const expectedVendor = String(option.jobName || alert.summary?.job || alert.data?.confirmed?.[3] || "").trim().toLowerCase();

        let resolvedRow = -1;
        try {
          const ogResp = await sheets.spreadsheets.get({
            spreadsheetId: alert.clientId,
            ranges: ["Outgoings!A13:AV110"],
            fields: "sheets(data(rowData(values(note,formattedValue))))",
          });
          const ogRows = ogResp?.data?.sheets?.[0]?.data?.[0]?.rowData || [];

          if (txId) {
            for (let i = 0; i < ogRows.length; i++) {
              const vals = ogRows[i]?.values || [];
              if (vals.some(c => (c?.note || "").includes(txId))) {
                resolvedRow = i + 13;
                break;
              }
            }
          }
          if (resolvedRow === -1 && expectedVendor) {
            const cleanExpected = expectedVendor.replace(/[^a-z0-9]/g, "");
            for (let i = 0; i < ogRows.length; i++) {
              const rowV = String(ogRows[i]?.values?.[0]?.formattedValue || "").toLowerCase().replace(/[^a-z0-9]/g, "");
              if (rowV && (rowV === cleanExpected || rowV.includes(cleanExpected) || cleanExpected.includes(rowV))) {
                resolvedRow = i + 13;
                break;
              }
            }
          }
          if (resolvedRow !== -1) {
            console.log(`  ✅ Safety fallback resolved Outgoings vendor row: B${resolvedRow} = "${newVatVal}"`);
            cellUpdates.push({ cell: `B${resolvedRow}`, value: newVatVal });
          }
        } catch (fbErr) {
          console.warn("Outgoings safety fallback resolution error:", fbErr.message);
        }
      }
    }

    console.log(`  Parsed ${cellUpdates.length} cell updates`);

    if (cellUpdates.length === 0) {
      console.error(`  ❌ No cell updates could be parsed or resolved for option: "${option.title}"`);
      return res.status(400).json({
        success: false,
        error: `Could not identify any cells to update in the spreadsheet for "${option.jobName || option.title}". No changes were written.`,
      });
    }

    // ── ROW RE-VERIFICATION ──────────────────────────────────────────────
    // Cell references were generated at analysis time pointing to Confirmed tab rows.
    // Before writing, verify the job is still at the expected row by matching
    // client + job name. If rows have shifted, remap all cell references.
    if (cellUpdates.length > 0) {
      const alertType = alert.type || alert.sheetName;

      if (alertType === "invoice" || alert.sheetName === "InvComp" ||
        alertType === "expense" || alert.sheetName === "DirComp" ||
        alertType === "crm" || alert.sheetName === "CRMComp") {

        // Determine which tab the cell references point to
        const verifyTab = option.tabName || ((alertType === "crm" || alert.sheetName === "CRMComp")
          ? (alert.mode === "Pipeline" ? "Pipeline" : "Confirmed")
          : "Confirmed");

        // Extract the expected row number from the first cell reference
        // e.g. "AP52" → row 52
        const firstCell = cellUpdates[0]?.cell || "";
        const firstRowMatch = firstCell.match(/^[A-Z]+(\d+)$/);
        if (firstRowMatch) {
          const expectedRow = parseInt(firstRowMatch[1], 10);

          // Determine the expected job name from the option
          const expectedJobName = (option.jobName || option.matchingDetails?.unmatchedJobSummary?.jobName || "").trim().toLowerCase();
          const expectedClient = (option.matchingDetails?.unmatchedJobSummary?.clientName || alert.clientName || "").trim().toLowerCase();

          if (verifyTab === "Outgoings") {
            try {
              const outgoingsResp = await sheets.spreadsheets.values.get({
                spreadsheetId: alert.clientId,
                range: "Outgoings!A13:B110",
              });
              const ogRows = outgoingsResp.data.values || [];
              const expectedVendor = expectedJobName.toLowerCase().trim();
              let foundRow = -1;
              for (let i = 0; i < ogRows.length; i++) {
                const v = String(ogRows[i]?.[0] || "").toLowerCase().trim();
                if (!v) continue;
                if (v === expectedVendor || (expectedVendor && (v.includes(expectedVendor) || expectedVendor.includes(v)))) {
                  foundRow = i + 13;
                  break;
                }
              }
              if (foundRow !== -1 && foundRow !== expectedRow) {
                const rowShift = foundRow - expectedRow;
                console.log(`  ⚠️ Vendor row shift in Outgoings: was ${expectedRow}, now ${foundRow}`);
                for (const update of cellUpdates) {
                  update.cell = update.cell.replace(/^([A-Z]+)(\d+)$/, (_, col, row) =>
                    `${col}${parseInt(row, 10) + rowShift}`
                  );
                }
              }
            } catch (ogErr) {
              console.log(`  ⚠ Outgoings row verification error: ${ogErr.message}`);
            }
          } else if (expectedJobName) {
            // Re-read the Confirmed/Pipeline tab fresh - cols A:AM covers client, job, revenue (AG), start date (AL)
            const verifyResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: `${verifyTab}!A1:AM5000`,
            });
            const verifyRows = verifyResp.data.values || [];

            // Check if the expected row still has the right job
            const currentRow = verifyRows[expectedRow - 1] || [];
            const currentClient = String(currentRow[0] || "").trim().toLowerCase();
            const currentJob = String(currentRow[1] || "").trim().toLowerCase();
            const currentRevenue = String(currentRow[32] || "").trim(); // AG = index 32
            const currentStart = String(currentRow[37] || "").trim(); // AL = index 37

            // Expected customer, revenue and start date from the option
            const expectedCustomer = String(option.matchingDetails?.unmatchedJobSummary?.clientName || "").trim().toLowerCase();
            const expectedRevenue = String(option.matchingDetails?.unmatchedJobSummary?.revenue || "").trim();
            const expectedStart = String(option.matchingDetails?.unmatchedJobSummary?.startDate || "").trim();
            const parseRevNum = (v) => {
              const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
              if (!s) return null;
              const n = parseFloat(s);
              return Number.isFinite(n) ? n : null;
            };
            const datesMatch_ = (a, b) => {
              const sa = String(a ?? "").trim();
              const sb = String(b ?? "").trim();
              if (!sa || !sb) return true;
              if (sa.toLowerCase() === sb.toLowerCase()) return true;
              const na = toSerialOrNull(sa);
              const nb = toSerialOrNull(sb);
              return na !== null && nb !== null && Math.floor(na) === Math.floor(nb);
            };
            const expectedRevNum = parseRevNum(expectedRevenue);

            const jobMatches = (r, { requireParentFields = false, ignoreRevenue = false, requireCustomerIfAvailable = false } = {}) => {
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              const rRevenue = String(r[32] || "").trim();
              const rStart = String(r[37] || "").trim();
              if (rJob !== expectedJobName) return false;
              if (requireCustomerIfAvailable && expectedCustomer && rClient && rClient !== expectedCustomer) return false;
              if (!ignoreRevenue) {
                if (expectedRevNum !== null) {
                  const rRevNum = parseRevNum(rRevenue);
                  if (rRevNum !== null) {
                    if (Math.abs(rRevNum - expectedRevNum) > 0.01) return false;
                  } else if (requireParentFields) {
                    return false;
                  }
                } else if (expectedRevenue) {
                  if (rRevenue && rRevenue.toLowerCase() !== expectedRevenue.toLowerCase()) return false;
                  if (requireParentFields && !rRevenue) return false;
                }
              }
              if (expectedStart && rStart && !datesMatch_(rStart, expectedStart)) return false;
              if (requireParentFields && expectedStart && !rStart) return false;
              return true;
            };

            if (!jobMatches(currentRow, { requireParentFields: false })) {
              // Row has shifted - find the job parent row first by name + revenue + start date
              console.log(`  ⚠️ Job not at expected row ${expectedRow}.`);
              console.log(`  Expected: job="${expectedJobName}" revenue="${expectedRevenue}" start="${expectedStart}"`);
              console.log(`  Found at row ${expectedRow}: job="${String(currentRow[1] || "").trim()}" revenue="${String(currentRow[32] || "").trim()}" start="${String(currentRow[37] || "").trim()}"`);
              let foundRow = -1;
              for (let i = 0; i < verifyRows.length; i++) {
                if (jobMatches(verifyRows[i], { requireParentFields: true })) {
                  foundRow = i + 1; // 1-indexed
                  break;
                }
              }
              if (foundRow === -1) {
                for (let i = 0; i < verifyRows.length; i++) {
                  if (jobMatches(verifyRows[i], { requireParentFields: false })) {
                    foundRow = i + 1; // 1-indexed
                    break;
                  }
                }
              }
              if (foundRow === -1) {
                // Safe revenue-drift fallback: first check expected row, then unique match across verifyRows
                if (jobMatches(currentRow, { requireParentFields: false, ignoreRevenue: true, requireCustomerIfAvailable: true })) {
                  foundRow = expectedRow;
                } else {
                  const driftRows = [];
                  for (let i = 0; i < verifyRows.length; i++) {
                    if (jobMatches(verifyRows[i], { requireParentFields: true, ignoreRevenue: true, requireCustomerIfAvailable: true })) {
                      driftRows.push(i + 1);
                    }
                  }
                  if (driftRows.length === 1) {
                    foundRow = driftRows[0];
                  }
                }
              }
              if (foundRow === -1) {
                // Log nearby rows to help diagnose format mismatches
                for (let i = Math.max(0, expectedRow - 3); i < Math.min(verifyRows.length, expectedRow + 3); i++) {
                  const r = verifyRows[i] || [];
                  console.log(`  Nearby row ${i + 1}: client="${String(r[0] || "").trim()}" job="${String(r[1] || "").trim()}" revenue="${String(r[32] || "").trim()}" start="${String(r[37] || "").trim()}"`);
                }
                const isAdminCaller = Boolean(req.isSystemAuthorized || acceptDirectSessionUser?.isAdmin);
                const rawNotFoundErr = `Job "${option.jobName || expectedJobName}" could not be found in the ${verifyTab} tab. Please click "Re-run analysis" or go back to the alert list and reopen this alert to refresh before accepting.`;
                return res.status(409).json({
                  success: false,
                  error: isAdminCaller ? rawNotFoundErr : sanitizeSpreadsheetTerms(rawNotFoundErr),
                });
              }
              const rowShift = foundRow - expectedRow;
              if (rowShift !== 0) {
                console.log(`  ⚠️ Row shift detected for "${expectedJobName}": was row ${expectedRow}, now row ${foundRow} (shift: ${rowShift > 0 ? "+" : ""}${rowShift})`);
                for (const update of cellUpdates) {
                  update.cell = update.cell.replace(/^([A-Z]+)(\d+)$/, (_, col, row) =>
                    `${col}${parseInt(row, 10) + rowShift}`
                  );
                }
              } else {
                console.log(`  ✓ Job "${expectedJobName}" confirmed at row ${expectedRow} in ${verifyTab} (after revenue drift check)`);
              }
            } else {
              console.log(`  ✓ Job "${expectedJobName}" confirmed at row ${expectedRow} in ${verifyTab}`);
            }
          }
        }
      }
    }

    // Determine which tab to write to based on alert type (strictly allowlisted)
    const ALLOWED_WRITE_TABS = new Set(["Confirmed", "Pipeline", "Outgoings"]);
    const defaultWriteTab = (alert.type === "crm" || alert.sheetName === "CRMComp")
      ? (alert.mode === "Pipeline" ? "Pipeline" : "Confirmed")
      : "Confirmed";
    const writeTab = ALLOWED_WRITE_TABS.has(option.tabName) ? option.tabName : defaultWriteTab;

    // ── LIVE SLOT RESOLUTION (for Confirmed/Pipeline invoice & expense placements) ──
    let liveResolvedSlotInfo = null;
    if ((writeTab === "Confirmed" || writeTab === "Pipeline") && cellUpdates.length > 0) {
      const invColToSlot = writeTab === "Confirmed"
        ? {
          AP: { s: 1, f: "a" }, AQ: { s: 1, f: "ref" }, AR: { s: 1, f: "sent" }, AS: { s: 1, f: "days" }, AT: { s: 1, f: "st" }, AU: { s: 1, f: "rech" }, AV: { s: 1, f: "cm" },
          AW: { s: 2, f: "a" }, AX: { s: 2, f: "ref" }, AY: { s: 2, f: "sent" }, AZ: { s: 2, f: "days" }, BA: { s: 2, f: "st" }, BB: { s: 2, f: "rech" }, BC: { s: 2, f: "cm" },
          BD: { s: 3, f: "a" }, BE: { s: 3, f: "ref" }, BF: { s: 3, f: "sent" }, BG: { s: 3, f: "days" }, BH: { s: 3, f: "st" }, BI: { s: 3, f: "rech" }, BJ: { s: 3, f: "cm" },
        }
        : {
          AP: { s: 1, f: "a" }, AQ: { s: 1, f: "ref" }, AR: { s: 1, f: "sent" }, AS: { s: 1, f: "days" }, AT: { s: 1, f: "st" },
          AW: { s: 2, f: "a" }, AX: { s: 2, f: "ref" }, AY: { s: 2, f: "sent" }, AZ: { s: 2, f: "days" }, BA: { s: 2, f: "st" },
          BD: { s: 3, f: "a" }, BE: { s: 3, f: "ref" }, BF: { s: 3, f: "sent" }, BG: { s: 3, f: "days" }, BH: { s: 3, f: "st" },
        };
      const invSlotToCol = writeTab === "Confirmed"
        ? {
          1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
          2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
          3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
        }
        : {
          1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT" },
          2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA" },
          3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH" },
        };
      const expColToSlot = {
        BX: { s: 1, f: "d" }, BY: { s: 1, f: "a" }, BZ: { s: 1, f: "v" }, CA: { s: 1, f: "dt" }, CB: { s: 1, f: "dp" }, CC: { s: 1, f: "st" }, CD: { s: 1, f: "id" },
        CE: { s: 2, f: "d" }, CF: { s: 2, f: "a" }, CG: { s: 2, f: "v" }, CH: { s: 2, f: "dt" }, CI: { s: 2, f: "dp" }, CJ: { s: 2, f: "st" }, CK: { s: 2, f: "id" },
        CL: { s: 3, f: "d" }, CM: { s: 3, f: "a" }, CN: { s: 3, f: "v" }, CO: { s: 3, f: "dt" }, CP: { s: 3, f: "dp" }, CQ: { s: 3, f: "st" }, CR: { s: 3, f: "id" },
      };
      const expSlotToCol = {
        1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
        2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
        3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
      };

      const nonBlankSlotWrites = cellUpdates.filter(u => String(u.value ?? "").trim() !== "");
      const firstInvWrite = nonBlankSlotWrites.find(u => {
        const m = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
        return m && invColToSlot[m[1]];
      });
      const firstExpWrite = !firstInvWrite && nonBlankSlotWrites.find(u => {
        const m = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
        return m && expColToSlot[m[1]];
      });

      if (firstInvWrite) {
        const m = String(firstInvWrite.cell).match(/^([A-Z]+)(\d+)$/);
        const origSlot = invColToSlot[m[1]].s;
        const origRow = parseInt(m[2], 10);
        const seedRows = [option.parentJobRow, option.jobRow, origRow].filter(Boolean);
        try {
          const resolved = await resolveLiveInvoiceSlot_(
            sheets,
            alert.clientId,
            writeTab,
            seedRows,
            origRow,
            origSlot,
            {
              amount: alert.summary?.amount || 0,
              invoiceNo: alert.summary?.invoiceNo || "",
              sentDate: alert.summary?.sentDate || alert.summary?.date || "",
              status: alert.summary?.status || "Sent",
              allocatedInvoiceNumbers: Array.isArray(alert.allocatedInvoiceNumbers)
                ? alert.allocatedInvoiceNumbers
                : (Array.isArray(alert.summary?.allocatedInvoiceNumbers) ? alert.summary.allocatedInvoiceNumbers : []),
            },
            {
              preferRequestedIfValid: false,
              jobClient: option.jobDetails?.clientName || alert.summary?.client || "",
              jobName: option.jobName || option.jobDetails?.jobName || ""
            }
          );
          if (resolved?.rowNum && resolved?.slotNum) {
            const writesInvRef = cellUpdates.some((u) => {
              const um = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
              return um && invColToSlot[um[1]]?.f === "ref" && String(u.value ?? "").trim() !== "";
            });
            let resolvedRow = resolved.rowNum;
            let resolvedSlot = resolved.slotNum;
            if (!writesInvRef && (resolvedRow !== origRow || resolvedSlot !== origSlot)) {
              const origRefCol = origSlot === 1 ? 42 : origSlot === 2 ? 49 : 56;
              const tgtRefCol = resolvedSlot === 1 ? 42 : resolvedSlot === 2 ? 49 : 56;
              const origSlotRef = String(resolved.group?.allRows?.[origRow - 1]?.[origRefCol] || "").trim();
              const tgtSlotRef = String(resolved.group?.allRows?.[resolvedRow - 1]?.[tgtRefCol] || "").trim();
              if (
                origSlotRef &&
                !isPlaceholderInvoice(origSlotRef) &&
                origSlotRef.replace(/^#/, "").toLowerCase() !== tgtSlotRef.replace(/^#/, "").toLowerCase()
              ) {
                resolvedRow = origRow;
                resolvedSlot = origSlot;
              }
            }
            liveResolvedSlotInfo = { type: "invoice", rowNum: resolvedRow, slotNum: resolvedSlot, allRowNums: resolved.allRowNums || [resolvedRow], group: resolved.group || null };
            if (resolvedRow !== origRow || resolvedSlot !== origSlot) {
              console.log(`  🔄 Live invoice slot remapped from Row ${origRow} Slot ${origSlot} -> Row ${resolvedRow} Slot ${resolvedSlot}`);
              for (const u of cellUpdates) {
                const um = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
                if (um && parseInt(um[2], 10) === origRow && invColToSlot[um[1]]?.s === origSlot && String(u.value ?? "").trim() !== "") {
                  const fieldKey = invColToSlot[um[1]].f;
                  u.cell = `${invSlotToCol[resolvedSlot][fieldKey]}${resolvedRow}`;
                }
              }
            }
            if (writeTab === "Confirmed" && resolved.parentRowNum) {
              for (const u of cellUpdates) {
                const rm = String(u.cell || "").match(/^R(\d+)$/i);
                if (rm && parseInt(rm[1], 10) !== resolved.parentRowNum) {
                  console.log(`  🔄 Anchored job recharged cell ${u.cell} -> R${resolved.parentRowNum}`);
                  u.cell = `R${resolved.parentRowNum}`;
                }
              }
            }
            if (alert.type === "invoice" || alert.sheetName === "InvComp") {
              const authInvClient = String(alert.summary?.client || alert.data?.accounting?.[0] || "").trim();
              const existingParentClient = String(resolved.parentClient || "").trim();
              if (authInvClient && authInvClient.toLowerCase() !== existingParentClient.toLowerCase()) {
                const clientRowsToSync = resolved.explicitClientRowNums?.length
                  ? resolved.explicitClientRowNums
                  : [resolved.parentRowNum || origRow];
                for (const r of clientRowsToSync) {
                  const targetCell = `A${r}`;
                  if (!cellUpdates.some(u => String(u.cell || "").toUpperCase() === targetCell)) {
                    cellUpdates.push({ cell: targetCell, value: authInvClient });
                  }
                }
              }
            }
          }
        } catch (liveInvErr) {
          console.warn("handleAcceptOption live invoice slot check skipped:", liveInvErr.message);
        }
      } else if (firstExpWrite) {
        const m = String(firstExpWrite.cell).match(/^([A-Z]+)(\d+)$/);
        const origSlot = expColToSlot[m[1]].s;
        const origRow = parseInt(m[2], 10);
        const seedRows = [option.jobRow, origRow].filter(Boolean);
        try {
          const resolved = await resolveLiveExpenseSlot_(
            sheets,
            alert.clientId,
            writeTab,
            seedRows,
            origRow,
            origSlot,
            {
              amount: alert.summary?.amount || 0,
              description: alert.summary?.description || alert.summary?.reference || "",
              appId: alert.summary?.transactionId || alert.summary?.appId || "",
              status: alert.summary?.status || ""
            },
            {
              preferRequestedIfValid: false,
              jobClient: option.jobDetails?.clientName || alert.clientName || "",
              jobName: option.jobName || option.jobDetails?.jobName || ""
            }
          );
          if (resolved?.rowNum && resolved?.slotNum) {
            liveResolvedSlotInfo = { type: "expense", rowNum: resolved.rowNum, slotNum: resolved.slotNum, allRowNums: resolved.allRowNums || [resolved.rowNum], group: resolved.group || null };
            if (resolved.rowNum !== origRow || resolved.slotNum !== origSlot) {
              console.log(`  🔄 Live expense slot remapped from Row ${origRow} Slot ${origSlot} -> Row ${resolved.rowNum} Slot ${resolved.slotNum}`);
              for (const u of cellUpdates) {
                const um = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
                if (um && parseInt(um[2], 10) === origRow && expColToSlot[um[1]]?.s === origSlot && String(u.value ?? "").trim() !== "") {
                  const fieldKey = expColToSlot[um[1]].f;
                  u.cell = `${expSlotToCol[resolved.slotNum][fieldKey]}${resolved.rowNum}`;
                }
              }
            }
          }
        } catch (liveExpErr) {
          console.warn("handleAcceptOption live expense slot check skipped:", liveExpErr.message);
        }
      }
    }

    // Batch write all cells, always prefixed with the tab name
    if (cellUpdates.length > 0) {

      const sanitiseValue = (val, cell = "") => {
        if (writeTab === "Confirmed" || writeTab === "Pipeline") {
          return formatTriageCellValueForSheet_(cell, val, { normalizeJsIsoDates: true, escapeText: false });
        }
        let v = String(val ?? "");
        if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
        v = v.replace(/^[£$€]/, "");
        const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const jsDateMatch = v.match(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\w{3})\s+(\d{1,2})\s+(\d{4})/);
        if (jsDateMatch) {
          const month = jsDateMatch[1];
          const day = jsDateMatch[2].padStart(2, "0");
          const year = jsDateMatch[3].slice(-2);
          return `${day}-${month}-${year}`;
        }
        const isoDateMatch = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
        if (isoDateMatch) {
          const year = isoDateMatch[1].slice(-2);
          const month = MONTHS[parseInt(isoDateMatch[2], 10) - 1] || isoDateMatch[2];
          const day = isoDateMatch[3];
          return `${day}-${month}-${year}`;
        }
        return sanitizeFormulaInput(v);
      };

      const forceText = (cell, val) => {
        const colMatch = String(cell || "").toUpperCase().match(/^([A-Z]+)/);
        const col = colMatch ? colMatch[1] : "";
        if ((writeTab === "Confirmed" || writeTab === "Pipeline") && TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS.has(col)) {
          return formatTextForSheetUserEntered(val);
        }
        if (writeTab === "Outgoings" && (col === "A" || col === "B" || col === "C" || col === "D")) {
          return formatTextForSheetUserEntered(val);
        }
        return sanitizeFormulaInput(String(val ?? ""));
      };

      let isJobCostingWriteTab = false;
      if (writeTab === "Confirmed" || writeTab === "Pipeline") {
        const touchesRange5to38 = cellUpdates.some(({ cell }) => {
          const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
          if (!m) return false;
          const idx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
          return idx0 >= 5 && idx0 <= 39;
        });
        if (touchesRange5to38) {
          try {
            const hdrResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: `${writeTab}!A1:AZ1`,
            });
            const hdrRow = hdrResp.data?.values?.[0] || [];
            isJobCostingWriteTab = isJobCostingStyle({ headers: hdrRow });
          } catch (hdrErr) {
            console.warn(`Header lookup skipped for ${writeTab}:`, hdrErr.message);
          }
        }
      }

      const protectedOutgoingsRows = new Set();
      if (writeTab === "Outgoings") {
        const touchesRechRowRange = cellUpdates.some(({ cell }) => {
          const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
          if (!m) return false;
          const rn = parseInt(m[2], 10);
          return rn >= 220 && rn <= 235;
        });
        if (touchesRechRowRange) {
          try {
            const ogSysResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: "Outgoings!A220:A235",
            });
            const ogSysRows = ogSysResp.data?.values || [];
            ogSysRows.forEach((r, idx) => {
              const label = String(r?.[0] || "").trim().toLowerCase();
              if (label === "recharged expenses (forecast)" || label === "recharged expenses recovery") {
                protectedOutgoingsRows.add(220 + idx);
              }
            });
          } catch (ogSysErr) {
            console.warn("Outgoings protected row check skipped:", ogSysErr.message);
          }
        }
      }

      const isProtectedJobCol2 = (colLetters) => {
        const colIdx0 = colLetters.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        const revFormulaProtected = colIdx0 >= (writeTab === "Confirmed" ? 62 : 60) && colIdx0 <= 74;
        const dirCostTotalProtected = (colIdx0 >= 96 && colIdx0 <= 106) || colIdx0 === 40;
        if (revFormulaProtected || dirCostTotalProtected) return true;
        if (isJobCostingWriteTab) {
          return (
            (colIdx0 >= 5 && colIdx0 <= 15) ||
            (colIdx0 >= 18 && colIdx0 <= 29 && !(writeTab === "Confirmed" && colIdx0 === 17)) ||
            colIdx0 === 31 ||
            colIdx0 === 33
          );
        }
        return (colIdx0 >= 5 && colIdx0 <= 29 && !(writeTab === "Confirmed" && colIdx0 === 17)) || colIdx0 === 31;
      };
      const acceptSessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      const callerCanViewSalaries = Boolean(req?.isSystemAuthorized || canViewSalariesAndDividends(acceptSessionUser));
      const minAllowedRow = writeTab === "Outgoings" ? 13 : 2;
      const maxAllowedRow = writeTab === "Outgoings" ? 238 : 5000;
      const isEditableOutgoingsCol_ = (colIdx0) =>
        (colIdx0 >= 0 && colIdx0 <= 5) ||
        (colIdx0 >= 6 && colIdx0 <= 17) ||
        (colIdx0 >= 21 && colIdx0 <= 32) ||
        (colIdx0 >= 36 && colIdx0 <= 47);
      const safeCellUpdates = cellUpdates.filter(({ cell }) => {
        const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
        if (!m) return false;
        const rowNum = parseInt(m[2], 10);
        const colIdx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        if (rowNum < minAllowedRow || rowNum > maxAllowedRow) return false;
        if (colIdx0 < 0 || colIdx0 >= 200) return false;
        if (writeTab === "Outgoings") {
          if (protectedOutgoingsRows.has(rowNum)) return false;
          if (!isEditableOutgoingsCol_(colIdx0)) return false;
          const isAllowedOutgRow =
            (rowNum >= 13 && rowNum <= 110) ||
            (rowNum >= 126 && rowNum <= 224) ||
            (callerCanViewSalaries && ((rowNum >= 115 && rowNum <= 123) || (rowNum >= 230 && rowNum <= 238)));
          if (!isAllowedOutgRow) return false;
        }
        if ((writeTab === "Confirmed" || writeTab === "Pipeline") && isProtectedJobCol2(m[1])) return false;
        return true;
      });

      const baseUpdates = safeCellUpdates.map((u) => ({
        ...u,
        sanitisedValue: sanitiseValue(u.value, u.cell),
      }));

      let liveFormulasByCell = {};
      let liveValuesByCell = {};
      const formulaInspectCells = [
        ...new Set(
          baseUpdates
            .map((u) => String(u.cell || "").trim().toUpperCase())
            .filter((c) => /^(?:R|AP|AW|BD|AU|BB|BI)\d+$/.test(c))
        ),
      ];

      if (writeTab === "Confirmed" && formulaInspectCells.length > 0) {
        try {
          const inspectRanges = formulaInspectCells.map((c) => `${writeTab}!${c}`);
          const [fBatchResp, uBatchResp] = await Promise.all([
            sheets.spreadsheets.values.batchGet({
              spreadsheetId: alert.clientId,
              ranges: inspectRanges,
              valueRenderOption: "FORMULA",
            }),
            sheets.spreadsheets.values.batchGet({
              spreadsheetId: alert.clientId,
              ranges: inspectRanges,
              valueRenderOption: "UNFORMATTED_VALUE",
            }),
          ]);
          const fRanges = fBatchResp?.data?.valueRanges || [];
          const uRanges = uBatchResp?.data?.valueRanges || [];
          formulaInspectCells.forEach((cellKey, idx) => {
            liveFormulasByCell[cellKey] = fRanges[idx]?.values?.[0]?.[0] ?? "";
            liveValuesByCell[cellKey] = uRanges[idx]?.values?.[0]?.[0] ?? "";
          });
        } catch (formulaReadErr) {
          console.warn("handleAcceptOption live formula lookup skipped:", formulaReadErr.message);
        }
      }

      const preparedUpdates = applyFormulaPreservingUpdates_({
        updates: baseUpdates,
        liveFormulasByCell,
        liveValuesByCell,
      });

      const sanitisedMap = new Map();
      for (const u of preparedUpdates) {
        const cellKey = String(u.cell || "").toUpperCase();
        sanitisedMap.set(
          cellKey,
          u.numericValue !== null && u.numericValue !== undefined ? String(u.numericValue) : u.writeValue
        );
      }

      const writtenCellUpdates = preparedUpdates.filter((u) => !u.skipWrite);
      let finalBatchData = writtenCellUpdates.map((u) => ({
        range: `${writeTab}!${u.cell}`,
        values: [[u.isFormulaWrite ? u.writeValue : forceText(u.cell, u.writeValue)]],
      }));
      let acceptNormGroup = null;
      let acceptRelocations = [];

      const willAdjustPlaceholders = Boolean(
        liveResolvedSlotInfo && (writeTab === "Confirmed" || writeTab === "Pipeline")
      );
      if (willAdjustPlaceholders) {
        try {
          acceptNormGroup =
            liveResolvedSlotInfo.group ||
            (await resolveFullJobRowGroup_(sheets, alert.clientId, writeTab, liveResolvedSlotInfo.allRowNums).catch(() => null));
          if (acceptNormGroup?.allRows) {
            for (const u of safeCellUpdates) {
              const um = String(u.cell || "").match(/^([A-Z]{1,3})(\d+)$/);
              if (!um) continue;
              const rn = parseInt(um[2], 10);
              const ci0 = um[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
              if (!acceptNormGroup.allRows[rn - 1]) acceptNormGroup.allRows[rn - 1] = [];
              acceptNormGroup.allRows[rn - 1][ci0] = sanitisedMap.get(String(u.cell || "").toUpperCase()) ?? "";
            }
            let didLegacyUpdateJobRevenue = false;
            if (
              updateJobRevenue &&
              writeTab === "Confirmed" &&
              liveResolvedSlotInfo?.type === "invoice" &&
              acceptNormGroup?.parentRow &&
              !isFixedScheduleRetainer(acceptNormGroup.parentRow)
            ) {
              let hasOtherInvoices = false;
              let hasOtherManualPlaceholder = false;
              for (const rNum of acceptNormGroup.allRowNums || []) {
                const rArr = acceptNormGroup.allRows?.[rNum - 1] || [];
                for (const [sIdx0, base] of [41, 48, 55].entries()) {
                  if (rNum === liveResolvedSlotInfo.rowNum && sIdx0 + 1 === liveResolvedSlotInfo.slotNum) continue;
                  const amt = parseFloat(String(rArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
                  const ref = String(rArr[base + 1] || "").trim();
                  const stStr = String(rArr[base + 4] || "").trim().toLowerCase();
                  const isAuto = isAutoInvoicePlaceholderRef_(ref);
                  const isReal = Boolean(ref && !isPlaceholderInvoice(ref, stStr) && !isDraftInvoice(ref, stStr));
                  if (isReal || (!isAuto && Math.abs(amt) > 0.01)) {
                    hasOtherInvoices = true;
                  }
                  if (!isReal && !isAuto && Math.abs(amt) > 0.01) {
                    hasOtherManualPlaceholder = true;
                  }
                }
              }
              const allowMultiInvoiceUpdate = Boolean(option?.revenueMatchPrompt?.isMultiInvoiceJob) && !hasOtherManualPlaceholder;
              if (!hasOtherInvoices || allowMultiInvoiceUpdate) {
                const pRowNum = acceptNormGroup.parentRowNum;
                const tgtBase = liveResolvedSlotInfo.slotNum === 1 ? 41 : liveResolvedSlotInfo.slotNum === 2 ? 48 : 55;
                const tgtRowArr = acceptNormGroup.allRows?.[liveResolvedSlotInfo.rowNum - 1] || [];
                const newInvAmt = parseFloat(String(tgtRowArr[tgtBase] || "0").replace(/[£$€,\s]/g, "")) || 0;
                const newInvRech = Math.max(0, parseFloat(String(tgtRowArr[tgtBase + 5] || "0").replace(/[£$€,\s]/g, "")) || 0);
                const targetFeeRevenue = hasOtherInvoices
                  ? Math.max(0, Math.round(sumRealInvoicesFromGridRows(acceptNormGroup.allRows, acceptNormGroup.allRowNums).realFeeInvoiced * 100) / 100)
                  : Math.max(0, Math.round((newInvAmt - newInvRech) * 100) / 100);
                if (!acceptNormGroup.allRows[pRowNum - 1]) acceptNormGroup.allRows[pRowNum - 1] = [];
                acceptNormGroup.allRows[pRowNum - 1][32] = targetFeeRevenue;
                finalBatchData = mergeSlotBatchWrites_(finalBatchData, [
                  { range: `Confirmed!AG${pRowNum}`, values: [[targetFeeRevenue]] },
                ]);
                didLegacyUpdateJobRevenue = true;
              }
            }
            const normRes = await runAdjustAndNormalizeJobSlots_(
              sheets,
              alert.clientId,
              writeTab,
              acceptNormGroup,
              liveResolvedSlotInfo.type,
              { masterSheetId: alert.masterSheetId }
            );
            if (Array.isArray(normRes?.batchData) && normRes.batchData.length > 0) {
              finalBatchData = mergeSlotBatchWrites_(finalBatchData, normRes.batchData);
            }

            // Variable retainer auto-adjustment on Triage acceptance (AG for invoices, AH upward-only for expenses)
            if (!didLegacyUpdateJobRevenue && !keepJobRevenue && writeTab === "Confirmed" && acceptNormGroup?.parentRow && isVariableRetainerRow(acceptNormGroup.parentRow)) {
              const pRowNum = acceptNormGroup.parentRowNum;
              if (liveResolvedSlotInfo.type === "invoice") {
                let realFee = 0;
                let hasReal = false;
                for (const rNum of acceptNormGroup.allRowNums || []) {
                  const rArr = acceptNormGroup.allRows?.[rNum - 1] || [];
                  for (const base of [41, 48, 55]) {
                    const amt = parseFloat(String(rArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
                    const ref = String(rArr[base + 1] || "").trim();
                    const st = String(rArr[base + 4] || "").trim();
                    const rech = parseFloat(String(rArr[base + 5] || "0").replace(/[£$€,\s]/g, "")) || 0;
                    if (ref && !isAutoInvoicePlaceholderRef_(ref) && !isPlaceholderInvoice(ref, st) && st.toLowerCase() !== "draft") {
                      realFee += amt < 0 ? amt - rech : Math.max(0, amt - rech);
                      hasReal = true;
                    }
                  }
                }
                realFee = Math.round(realFee * 100) / 100;
                if (hasReal && !isJobCostingWriteTab) {
                  const fResp = await sheets.spreadsheets.values.get({
                    spreadsheetId: alert.clientId,
                    range: `Confirmed!AG${pRowNum}`,
                    valueRenderOption: "FORMULA",
                  }).catch(() => null);
                  const agForm = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
                  if (!agForm.startsWith("=")) {
                    finalBatchData = mergeSlotBatchWrites_(finalBatchData, [{ range: `Confirmed!AG${pRowNum}`, values: [[realFee]] }]);
                  }
                }
              } else if (liveResolvedSlotInfo.type === "expense") {
                let realExp = 0;
                for (const rNum of acceptNormGroup.allRowNums || []) {
                  const rArr = acceptNormGroup.allRows?.[rNum - 1] || [];
                  for (const base of [75, 82, 89]) {
                    const desc = String(rArr[base] || "").trim();
                    const amt = parseFloat(String(rArr[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
                    const st = String(rArr[base + 5] || "").trim();
                    const id = String(rArr[base + 6] || "").trim();
                    if (amt !== 0 && !isDraftExpense(id, st) && !isAutoExpensePlaceholderId_(id) && !isPlaceholderExpense(id, desc, st)) {
                      realExp += amt;
                    }
                  }
                }
                realExp = Math.round(realExp * 100) / 100;
                if (isJobCostingWriteTab) {
                  const extCosts = parseFloat(String(acceptNormGroup.parentRow?.[16] || "0").replace(/[£$€,\s]/g, "")) || 0;
                  const nextK = computeJobCostingContractorFromBills({ realAttachedBills: realExp, externalCosts: extCosts, legacyPropSuccFeeAmt: 0 });
                  const curK = parseFloat(String(acceptNormGroup.parentRow?.[10] || "0").replace(/[£$€,\s]/g, "")) || 0;
                  if (nextK > curK + 0.01) {
                    const fResp = await sheets.spreadsheets.values.get({
                      spreadsheetId: alert.clientId,
                      range: `Confirmed!K${pRowNum}`,
                      valueRenderOption: "FORMULA",
                    }).catch(() => null);
                    const kForm = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
                    if (!kForm.startsWith("=")) {
                      finalBatchData = mergeSlotBatchWrites_(finalBatchData, [{ range: `Confirmed!K${pRowNum}`, values: [[nextK]] }]);
                    }
                  }
                } else {
                  const curAH = parseFloat(String(acceptNormGroup.parentRow?.[33] || "0").replace(/[£$€,\s]/g, "")) || 0;
                  if (realExp > curAH + 0.01) {
                    const fResp = await sheets.spreadsheets.values.get({
                      spreadsheetId: alert.clientId,
                      range: `Confirmed!AH${pRowNum}`,
                      valueRenderOption: "FORMULA",
                    }).catch(() => null);
                    const ahForm = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
                    if (!ahForm.startsWith("=")) {
                      finalBatchData = mergeSlotBatchWrites_(finalBatchData, [{ range: `Confirmed!AH${pRowNum}`, values: [[realExp]] }]);
                    }
                  }
                }
              }
            }
            if (Array.isArray(normRes?.relocations) && normRes.relocations.length > 0) {
              acceptRelocations = normRes.relocations;
            }
          }
        } catch (adjErr) {
          console.warn("handleAcceptOption pre-write placeholder/normalization skipped:", adjErr.message);
        }
      }

      if (finalBatchData.length > 0) {
        console.log(`  Writing ${finalBatchData.length} ranges to ${writeTab} tab of Client Sheet...`);
        console.log(`  Cell updates: ${safeCellUpdates.map(u => `${u.cell}=${JSON.stringify(u.value)}`).join(", ")}`);
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: alert.clientId,
          requestBody: {
            data: finalBatchData,
            valueInputOption: "USER_ENTERED",
          },
          _deferBackgroundRecompute: true,
        });
        console.log(`  ✅ Cells written successfully`);
      }

      // Apply slot note/formatting relocations + bold + italic formatting in background via waitUntil
      scheduleWaitUntil_(async () => {
        try {
          if (acceptNormGroup && acceptRelocations.length > 0) {
            await applySlotNoteAndFormattingRelocations_(
              sheets,
              alert.clientId,
              writeTab,
              acceptNormGroup,
              liveResolvedSlotInfo.type,
              acceptRelocations
            );
          }

          const writeTabSheetId = await getSheetId(sheets, alert.clientId, writeTab);
          const slotBases = liveResolvedSlotInfo?.type === "invoice" ? [41, 48, 55] : [75, 82, 89];
          const slotWidth = liveResolvedSlotInfo?.type === "invoice" ? (writeTab === "Confirmed" ? 7 : 5) : 7;
          const formatReqs = writtenCellUpdates.map(({ cell }) => {
            // Parse cell reference e.g. "B23" → row 22, col 1 (0-indexed)
            const colMatch = cell.match(/^([A-Z]+)(\d+)$/);
            if (!colMatch) return null;
            let row1 = parseInt(colMatch[2], 10);
            let colNum = colMatch[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
            if (willAdjustPlaceholders && acceptRelocations.length > 0) {
              const sIdx = slotBases.findIndex((b) => colNum >= b && colNum < b + slotWidth);
              if (sIdx !== -1) {
                const rel = acceptRelocations.find((r) => !r.isEmpty && r.fromRow === row1 && r.fromSlot === sIdx + 1);
                if (rel) {
                  row1 = rel.toRow;
                  colNum = slotBases[rel.toSlot - 1] + (colNum - slotBases[sIdx]);
                }
              }
            }
            const rowNum = row1 - 1;
            if (rowNum < 0 || colNum < 0) return null;
            return {
              repeatCell: {
                range: { sheetId: writeTabSheetId, startRowIndex: rowNum, endRowIndex: rowNum + 1, startColumnIndex: colNum, endColumnIndex: colNum + 1 },
                cell: { userEnteredFormat: { textFormat: { bold: true, italic: true } } },
                fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.italic",
              },
            };
          }).filter(Boolean);

          if (formatReqs.length > 0) {
            await sheets.spreadsheets.batchUpdate({
              spreadsheetId: alert.clientId,
              requestBody: { requests: formatReqs },
              _skipFormulaRecompute: true,
            });
            console.log(`  ✅ Formatting applied (bold+italic) to ${formatReqs.length} cells`);
          }
        } catch (fmtErr) {
          console.warn("handleAcceptOption formatting warning:", fmtErr.message);
        }
      }, 50);

      if (writeTab === "Outgoings" && alert.masterSheetId) {
        const pullPromise = handleFireOutgoingsPull({
          body: {
            clientSheetId: alert.clientId,
            masterSheetId: alert.masterSheetId,
            clientName: alert.clientName,
          }
        }, { status: () => ({ json: () => { } }) }, sheets).catch(() => { });
        try { waitUntil(pullPromise); } catch (_) { }
      }
    }

    // Record decision to TriageLog
    const timestamp = new Date().toISOString();
    const alertAmount = alert.summary?.amount || alert.data?.amount || alert.data?.revenue || "";

    const logRow = [
      timestamp,
      sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
      sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
      sanitizeFormulaInput(String(alert.clientName || "")),
      sanitizeFormulaInput(String(alertAmount)),
      sanitizeFormulaInput(JSON.stringify({
        matchAnalysis: option.matchAnalysis,
        allocationBreakdown: option.allocationBreakdown,
      })),
      "ACCEPTED",
      sanitizeFormulaInput(`Option: ${option.title}`),
    ];

    appendTriageLogBackground_(sheets, automationCommanderSheetId, logRow);

    // Update AlertMemory to "accepted" so runFullSweep doesn't re-raise this flag
    let fpHashFinal = alert.fingerprintHash || buildAlertFingerprint(alert);
    try {
      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const memoryRowsFinal = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fpHashFinal] });
      const memRowFinal = findMemoryRow(memoryRowsFinal, fpHashFinal);
      const alertSummaryFinal = alert.summary?.summary || `${alert.type || alert.flagType} ${fpHashFinal}`;
      const finalCaller = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      const finalSnap = mergeActionedSnapshotJson_(memRowFinal?.dataSnapshot || alert, {}, finalCaller, {
        actionKind: "actioned",
        actionTaken: option.title || option.label || "Applied option",
      });
      if (memRowFinal && (!memRowFinal.clientName || !alert.clientName || matchesClientName(alert.clientName, memRowFinal.clientName))) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memRowFinal.rowIndex, {
          ...memRowFinal, status: "accepted", dataSnapshot: finalSnap,
        });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash: fpHashFinal,
          alertType: alert.type || alert.flagType || "unknown",
          clientName: alert.clientName || "",
          alertSummary: alertSummaryFinal,
          cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: finalSnap,
        });
      }
      console.log(`  ✅ AlertMemory updated to accepted`);
    } catch (memErr) {
      console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
    }

    try {
      const sessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
      const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fpHashFinal]);
      invalidatePrecomputedMemoryCache();
      prunePrecomputedInBackground_({
        targetIds,
        canRemoveClient,
        label: "handleAcceptOption(final)",
      });
    } catch (rErr) { }

    const alertCat = (() => {
      const t = String(alert.type || alert.alertType || alert.flagType || "").toLowerCase();
      if (t.includes("inv")) return "INVOICES";
      if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor")) return "EXPENSES";
      if (t.includes("crm")) return "CRM";
      if (t.includes("ret")) return "RETAINER";
      return "TRIAGE";
    })();

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: alert.clientName || "",
      category: alertCat,
      action: "Alert Option Accepted",
      summary: `Accepted option for ${alert.clientName || "Client"} (${alert.type || alert.flagType || "alert"}): "${option.title || option.label || "Option"}"`,
      details: {
        alertType: alert.type || alert.alertType || alert.flagType,
        optionTitle: option.title || option.label,
        matchType: option.matchType,
        clientName: alert.clientName,
        cellsWritten: cellUpdates.length
      },
      userEmail: (req?._liveSessionUser || sessionUserArg || getSessionUser(req))?.email || "",
      fingerprintHash: fpHashFinal,
    }).catch(e => console.error("PMA log failed:", e));

    if (alert?.clientName) await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert.clientName).catch(() => { });
    await invalidatePmaClientCache(
      alert?.clientId || alert?.clientSheetId || null,
      alert?.masterSheetId || alert?.masterId || null,
      ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
    ).catch(() => { });

    const isAdminCallerFinal = Boolean(req.isSystemAuthorized || (req?._liveSessionUser || sessionUserArg || getSessionUser(req))?.isAdmin);
    return res.status(200).json({
      success: true,
      message: isAdminCallerFinal ? "Option accepted and written to sheet" : "Option accepted and applied",
      cellsWritten: cellUpdates.length,
    });
  } catch (err) {
    console.error(`❌ Error accepting option:`, err);
    const isAdminCallerErr = Boolean(req.isSystemAuthorized || (req?._liveSessionUser || sessionUserArg || getSessionUser(req))?.isAdmin);
    const rawMsg = `Failed to apply option: ${err.message}`;
    return res.status(500).json({
      success: false,
      error: isAdminCallerErr ? `Failed to write to sheet: ${err.message}` : sanitizeSpreadsheetTerms(rawMsg),
      ...(isAdminCallerErr ? { details: err.toString() } : {}),
    });
  }
}

export async function handleDeleteJob(req, res, sheetsArg = null) {
  // Blank out all cells for a job (parent + child rows) in the Confirmed or Pipeline tab.
  // NEVER deletes rows - only clears cell content.
  // Child rows: same client (col A) + same job name (col B) + no revenue (AG=32) + no direct costs (AH=33) + no start date (AL=37)
  // Blanked columns: A:G (0-6), AG:AM (32-38), AP:BH (41-59), BX:CR (75-94)
  const { alert, option, automationCommanderSheetId } = req.body;
  if (!alert || !option || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing alert, option, or automationCommanderSheetId" });
  }

  try {
    console.log(`\n🗑️ DELETE_JOB for ${alert.clientName}: ${option.jobName}`);
    let sheets = sheetsArg || null;
    const getLazySheets_ = async () => (sheets || (sheets = await getSheetsClient()));
    const supaControlPlaneActive = await isSupabaseControlPlaneActive().catch(() => false);
    if (!supaControlPlaneActive) await getLazySheets_();

    const isPipelineDelete =
      alert.mode === "Pipeline" ||
      alert.alertType === "crmPipeAppDiscr" ||
      alert.flagType === "crmPipeAppDiscr" ||
      alert.alertType === "crmPipeDashDiscr" ||
      alert.flagType === "crmPipeDashDiscr";
    const tabName = isPipelineDelete ? "Pipeline" : "Confirmed";
    const clientSheetId = alert.clientId;

    if (!clientSheetId) {
      console.error("  ❌ clientSheetId missing from alert");
      return res.status(400).json({ success: false, error: "Cannot delete: clientSheetId missing from alert - please re-analyse this alert and try again." });
    }

    const sheetData = Array.isArray(alert.data?.sheetData) ? alert.data.sheetData : [];
    const isDashDiscr = String(alert.alertType || alert.flagType || "").endsWith("DashDiscr");
    const targetClient = (
      option.clientName ||
      option.matchingDetails?.unmatchedJobSummary?.clientName ||
      (isDashDiscr ? sheetData[1] : sheetData[0]) ||
      ""
    ).trim().toLowerCase();
    const targetJob = (
      option.jobName ||
      option.matchingDetails?.unmatchedJobSummary?.jobName ||
      (isDashDiscr ? sheetData[2] : sheetData[1]) ||
      ""
    ).trim().toLowerCase();
    const targetCode = (
      option.matchingDetails?.unmatchedJobSummary?.projectCode ||
      (isDashDiscr ? sheetData[0] : sheetData[2]) ||
      ""
    ).trim().toLowerCase();

    const minJobRow = 2;
    const optJobRow = parseInt(option.jobRow, 10);
    const candJobUuid = option.jobUuid || alert.jobUuid || alert.meta?.jobUuid || null;

    if (candJobUuid || (!isNaN(optJobRow) && optJobRow >= 2 && (targetClient || targetJob || targetCode)) || (targetClient && targetJob) || targetCode) {
      let directDel = { handled: false };
      try {
        directDel = await deleteJobDirect({
          clientSheetId,
          clientName: alert.clientName || "",
          targetTab: tabName,
          jobUuid: candJobUuid,
          rowNum: !isNaN(optJobRow) && optJobRow >= 2 ? optJobRow : null,
          checkCrmGuard: false,
          expectedEndClientName: candJobUuid ? "" : targetClient,
          expectedJobName: candJobUuid ? "" : targetJob,
          expectedProjectCode: candJobUuid ? "" : targetCode,
        });
      } catch (directErr) {
        if (directErr?.statusCode) {
          const isAdminDel = Boolean(req?.isSystemAuthorized || getSessionUser(req)?.isAdmin);
          const msg = directErr.error || directErr.message || "Job data has changed since it was opened. Please refresh and try again.";
          return res.status(directErr.statusCode).json({
            success: false,
            error: isAdminDel ? msg : sanitizeSpreadsheetTerms(msg),
          });
        }
        throw directErr;
      }
      if (directDel?.handled && directDel.statusCode && !directDel.success) {
        const isAdminDel = Boolean(req?.isSystemAuthorized || getSessionUser(req)?.isAdmin);
        const msg = directDel.error || "Could not delete job.";
        return res.status(directDel.statusCode).json({
          success: false,
          error: isAdminDel ? msg : sanitizeSpreadsheetTerms(msg),
        });
      }
      if (directDel?.handled) {
        const deletedLabel = option.jobName || directDel.jobName || "Job";
        appendTriageLogBackground_(sheets, automationCommanderSheetId, [
          new Date().toISOString(),
          sanitizeFormulaInput(String(alert.alertType || alert.type || "crm")),
          sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
          sanitizeFormulaInput(String(alert.clientName || "")),
          "",
          sanitizeFormulaInput(JSON.stringify({ deletedJob: deletedLabel, tabName, rowsBlank: directDel.rowsToClear })),
          "ACCEPTED",
          sanitizeFormulaInput(`Deleted job: ${deletedLabel} from ${tabName} tab`),
        ]);

        const delFpHash = alert.fingerprintHash || buildAlertFingerprint(alert);
        try {
          await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
          const memoryRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [delFpHash] });
          const memoryRow = findMemoryRow(memoryRows, delFpHash);
          const delCaller = req?._liveSessionUser || getSessionUser(req);
          const delSnap = mergeActionedSnapshotJson_(memoryRow?.dataSnapshot || alert, {}, delCaller, {
            actionKind: "actioned",
            actionTaken: option?.title || `Deleted job "${deletedLabel}"`,
          });
          if (memoryRow && (!memoryRow.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow.clientName))) {
            await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
              ...memoryRow, status: "accepted", dataSnapshot: delSnap,
            });
          } else {
            await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
              fingerprintHash: delFpHash,
              alertType: alert.alertType || alert.type || "crm",
              clientName: alert.clientName || "",
              alertSummary: `Deleted: ${deletedLabel}`,
              cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: delSnap,
            });
          }
        } catch (memErr) {
          console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
        }

        try {
          const sessionUser = req?._liveSessionUser || getSessionUser(req);
          const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
          const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [delFpHash]);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleDeleteJob",
          });
        } catch (rErr) { }

        logPmaActivity(sheets, {
          automationCommanderSheetId,
          clientName: alert.clientName || "",
          category: "JOB",
          action: "Job Deleted via Triage",
          summary: `Deleted job '${deletedLabel}' for ${alert.clientName || "Client"} from ${tabName}`,
          details: {
            jobName: deletedLabel,
            tabName,
            clientName: alert.clientName,
            rowsBlanked: directDel.clearedRowsCount,
            rowsBlank: directDel.rowsToClear,
            jobUuid: directDel.jobUuid,
          },
        }).catch((e) => console.error("PMA log failed:", e));

        if (alert?.clientName) await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert.clientName).catch(() => { });
        if (tabName === "Confirmed") {
          const directDelInvNos = (directDel.unassignedInvoices || []).map((i) => i.invoiceNo).filter(Boolean);
          const directDelExpIds = (directDel.unassignedExpenses || []).map((e) => e.appId).filter(Boolean);
          if (directDelInvNos.length > 0 || directDelExpIds.length > 0) {
            await reopenUnassignedAlertsInMemory(sheets, {
              acSheetId: automationCommanderSheetId,
              clientName: alert?.clientName || "",
              clientSheetId,
              invoiceNos: directDelInvNos,
              expenseIds: directDelExpIds,
            }).catch(() => { });
          }
        }
        if (!directDel.didInvalidateCache) {
          await invalidatePmaClientCache(
            clientSheetId || null,
            directDel.masterSheetId || alert?.masterSheetId || alert?.masterId || null,
            ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
          ).catch(() => { });
        }

        const isAdminCallerDelOk = Boolean(req.isSystemAuthorized || (req?._liveSessionUser || getSessionUser(req))?.isAdmin);
        return res.status(200).json({
          success: true,
          message: isAdminCallerDelOk
            ? `Job "${deletedLabel}" blanked across ${directDel.clearedRowsCount} row(s) in ${tabName} tab`
            : `Removed job "${deletedLabel}"`,
          ...(isAdminCallerDelOk ? { rowsBlank: directDel.rowsToClear } : {}),
          didInvalidateCache: true,
        });
      }
    }

    // Read A1:CR5000 so rows beyond 2000, moved rows, and invoice/expense slots for alert reopening are captured reliably
    await getLazySheets_();
    const tabResp = await sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: `${tabName}!A1:${tabName === "Confirmed" ? "CR" : "AM"}5000`,
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const tabRows = tabResp.data.values || [];
    console.log(`  Tab read complete, ${tabRows.length} rows`);
    const parentRowIdx = resolveVerifiedDeleteParentRowIdx_(tabRows, {
      optJobRow,
      targetCode,
      targetClient,
      targetJob,
      tenantName: alert.clientName || "",
      minJobRow,
    });

    if (parentRowIdx === -1) {
      const isAdminCallerDel = Boolean(req.isSystemAuthorized || (req?._liveSessionUser || getSessionUser(req))?.isAdmin);
      const sample = tabRows.slice(1, 4).map(r => `"${r[0] || ""}/${r[1] || ""}"`).join(", ");
      return res.status(404).json({
        success: false,
        error: isAdminCallerDel
          ? `Job "${option.jobName || targetCode || "Job"}" not found in ${tabName} tab - it may have already been deleted or moved. Nearby rows: ${sample}`
          : `Job "${option.jobName || targetCode || "Job"}" not found - it may have already been deleted or moved.`,
      });
    }

    const parentSheetRow = parentRowIdx + 1;
    if (!isNaN(optJobRow) && optJobRow !== parentSheetRow) {
      console.log(`  ↪ Stale option.jobRow ${optJobRow} did not match "${option.jobName || targetCode}"; resolved via full-tab search to row ${parentSheetRow}`);
    } else {
      console.log(`  Found verified parent at row ${parentSheetRow}`);
    }

    // Collect child rows using verified parent row's actual client + job
    const parentRowArr = tabRows[parentRowIdx] || [];
    const parentClient = String(parentRowArr[0] || "").trim().toLowerCase();
    const parentJob = String(parentRowArr[1] || "").trim().toLowerCase();
    const rowsToBlank = [parentRowIdx];
    let ci = parentRowIdx + 1;
    while (ci < tabRows.length) {
      const next = tabRows[ci] || [];
      const nc = String(next[0] || "").trim().toLowerCase();
      const nj = String(next[1] || "").trim().toLowerCase();
      const hasContent = next.some(c => String(c || "").trim() !== "");
      const isChild = (!nc && !nj && hasContent) || (parentClient && nc === parentClient && nj === parentJob);
      if (isChild && !next[32] && !(tabName === "Confirmed" && next[17]) && !next[33] && !next[37]) {
        rowsToBlank.push(ci);
        ci++;
      } else { break; }
    }
    console.log(`  Rows to blank: ${rowsToBlank.map(r => r + 1).join(", ")} (${rowsToBlank.length} rows)`);

    const isJobCosting = isJobCostingStyle({ headers: tabRows[0] || [] });
    const rowNumsToClear = rowsToBlank.map(r => r + 1);
    const triageDelInvNos = [];
    const triageDelExpIds = [];
    if (tabName === "Confirmed") {
      for (const rIdx of rowsToBlank) {
        const rArr = tabRows[rIdx] || [];
        for (const baseCol of [41, 48, 55]) {
          const ref = String(rArr[baseCol + 1] || "").trim();
          const st = String(rArr[baseCol + 4] || "").trim();
          if (ref && !isPlaceholderInvoice(ref, st)) triageDelInvNos.push(ref);
        }
        for (const baseCol of [75, 82, 89]) {
          const extId = String(rArr[baseCol + 6] || "").trim();
          const desc = String(rArr[baseCol] || "").trim();
          const st = String(rArr[baseCol + 5] || "").trim();
          if (extId && !isPlaceholderExpense(extId, desc, st)) triageDelExpIds.push(extId);
        }
      }
    }
    const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
      sheetName: tabName,
      rowNums: rowNumsToClear,
      isJobCosting,
      includeCopiedCol: true,
    });

    // Use batchClear (not batchUpdate with "") - batchClear truly empties cells,
    // preserving formatting and not leaving empty-string values that would
    // trigger conditional formatting rules checking <>0 or <>"".
    await sheets.spreadsheets.values.batchClear({
      spreadsheetId: clientSheetId,
      requestBody: { ranges: clearRanges },
      _skipFormulaRecompute: restoreData.length > 0,
      _deferBackgroundRecompute: restoreData.length === 0,
    });
    if (restoreData.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: restoreData,
        },
      });
    }
    console.log(`  ✅ Cleared ${rowsToBlank.length} rows (${clearRanges.length} ranges)`);

    // Log to TriageLog
    appendTriageLogBackground_(sheets, automationCommanderSheetId, [
      new Date().toISOString(),
      sanitizeFormulaInput(String(alert.alertType || alert.type || "crm")),
      sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
      sanitizeFormulaInput(String(alert.clientName || "")),
      "",
      sanitizeFormulaInput(JSON.stringify({ deletedJob: option.jobName, tabName, rowsBlank: rowsToBlank.map(r => r + 1) })),
      "ACCEPTED",
      sanitizeFormulaInput(`Deleted job: ${option.jobName} from ${tabName} tab`),
    ]);

    // Update AlertMemory so runFullSweep doesn't re-raise this flag
    let delFpHash = alert.fingerprintHash || buildAlertFingerprint(alert);
    try {
      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const memoryRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [delFpHash] });
      const memoryRow = findMemoryRow(memoryRows, delFpHash);
      const delCaller2 = req?._liveSessionUser || getSessionUser(req);
      const delSnap2 = mergeActionedSnapshotJson_(memoryRow?.dataSnapshot || alert, {}, delCaller2, {
        actionKind: "actioned",
        actionTaken: option?.title || `Deleted job "${option.jobName || ""}"`,
      });
      if (memoryRow && (!memoryRow.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow.clientName))) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
          ...memoryRow, status: "accepted", dataSnapshot: delSnap2,
        });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash: delFpHash,
          alertType: alert.alertType || alert.type || "crm",
          clientName: alert.clientName || "",
          alertSummary: `Deleted: ${option.jobName}`,
          cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: delSnap2,
        });
      }
    } catch (memErr) {
      console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
    }

    try {
      const sessionUser = req?._liveSessionUser || getSessionUser(req);
      const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
      const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [delFpHash]);
      invalidatePrecomputedMemoryCache();
      prunePrecomputedInBackground_({
        targetIds,
        canRemoveClient,
        label: "handleDeleteJob",
      });
    } catch (rErr) { }

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: alert.clientName || "",
      category: "JOB",
      action: "Job Deleted via Triage",
      summary: `Deleted job '${option.jobName || "Job"}' for ${alert.clientName || "Client"} from ${tabName}`,
      details: {
        jobName: option.jobName,
        tabName,
        clientName: alert.clientName,
        rowsBlanked: rowsToBlank.length,
        rowsBlank: rowNumsToClear,
      }
    }).catch(e => console.error("PMA log failed:", e));

    if (alert?.clientName) await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert.clientName).catch(() => { });
    if (tabName === "Confirmed" && (triageDelInvNos.length > 0 || triageDelExpIds.length > 0)) {
      await reopenUnassignedAlertsInMemory(sheets, {
        acSheetId: automationCommanderSheetId,
        clientName: alert?.clientName || "",
        clientSheetId,
        invoiceNos: triageDelInvNos,
        expenseIds: triageDelExpIds,
      }).catch(() => { });
    }
    await invalidatePmaClientCache(
      clientSheetId || null,
      alert?.masterSheetId || alert?.masterId || null,
      ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
    ).catch(() => { });

    const isAdminCallerDelOk = Boolean(req.isSystemAuthorized || (req?._liveSessionUser || getSessionUser(req))?.isAdmin);
    return res.status(200).json({
      success: true,
      message: isAdminCallerDelOk
        ? `Job "${option.jobName}" blanked across ${rowsToBlank.length} row(s) in ${tabName} tab`
        : `Removed job "${option.jobName}"`,
      ...(isAdminCallerDelOk ? { rowsBlank: rowsToBlank.map(r => r + 1) } : {}),
    });
  } catch (err) {
    console.error(`❌ Error in delete_job:`, err);
    const isAdminCallerDelErr = Boolean(req.isSystemAuthorized || (req?._liveSessionUser || getSessionUser(req))?.isAdmin);
    const rawMsg = `Failed to delete job: ${err.message}`;
    return res.status(500).json({
      success: false,
      error: isAdminCallerDelErr ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}

export async function handleMapUnmappedCrmValue(req, res, sheets, sessionUserArg = null) {
  const { alert, mappings, automationCommanderSheetId } = req.body || {};
  const callerUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
  const isAdminCaller = Boolean(
    req?.isSystemAuthorized ||
    (callerUser && !callerUser.isReadOnly && (callerUser.isAdmin || callerUser.role === "Admin"))
  );

  if (isReadOnlySession(callerUser) && !req?.isSystemAuthorized) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify mappings." });
  }
  if (!alert || !Array.isArray(mappings) || mappings.length === 0 || (!automationCommanderSheetId && !isSupabaseControlPlaneActive())) {
    return res.status(400).json({ success: false, error: "Missing alert, mappings, or automationCommanderSheetId." });
  }
  if (mappings.length > 4) {
    return res.status(400).json({ success: false, error: "Too many mapping updates requested." });
  }

  try {
    const clientNameClaim = String(req.body?.clientName || alert.clientName || "").trim();
    const masterSheetClaim = String(req.body?.masterSheetId || alert.masterSheetId || alert.masterId || "").trim();
    const clientSheetClaim = String(req.body?.clientId || alert.clientId || "").trim();
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: clientNameClaim,
      spreadsheetId: masterSheetClaim || clientSheetClaim,
    }).catch(() => null);
    if (!sbCtx?.clientId) {
      return res.status(400).json({ success: false, error: "Could not resolve target client workspace." });
    }

    const sb = getSupabaseAdmin();
    const tki = (await loadTenantKeyInfo(sbCtx.clientId, { supabase: sb }).catch(() => null)) || {};

    const nextProductLines = (Array.isArray(tki.product_lines) ? tki.product_lines : [])
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    const nextProductLineMappings = (Array.isArray(tki.product_line_mappings) ? tki.product_line_mappings : [])
      .map((m) => ({
        crmProductLine: String(m?.crmProductLine || "").trim(),
        mappedTo: String(m?.mappedTo || "").trim(),
      }))
      .filter((m) => m.crmProductLine || m.mappedTo);
    const standardLeadSources = (Array.isArray(tki.standard_lead_sources) ? tki.standard_lead_sources : [])
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    const nextClientLeadSources = (Array.isArray(tki.key_info_extra?.clientLeadSources) ? tki.key_info_extra.clientLeadSources : [])
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    const nextLeadSourceMappings = (Array.isArray(tki.lead_source_mappings) ? tki.lead_source_mappings : [])
      .map((m) => ({
        crmSource: String(m?.crmSource || "").trim(),
        mappedTo: String(m?.mappedTo || "").trim(),
      }))
      .filter((m) => m.crmSource || m.mappedTo);

    let productLinesChanged = false;
    let productLineMappingsChanged = false;
    let clientLeadSourcesChanged = false;
    let leadSourceMappingsChanged = false;
    const resolvedMappings = [];
    const createdItems = [];

    for (const item of mappings) {
      if (!item || typeof item !== "object") {
        return res.status(400).json({ success: false, error: "Invalid mapping entry." });
      }
      const fieldType = String(item.fieldType || "").trim();
      const mode = String(item.mode || "").trim();
      const cleanRawCrm = String(sanitizeFormulaInput(String(item.rawCrmValue || "").trim())).trim();
      if (!cleanRawCrm) {
        return res.status(400).json({ success: false, error: "Missing raw CRM value to map." });
      }
      if (fieldType !== "productLine" && fieldType !== "leadSource") {
        return res.status(400).json({ success: false, error: `Unsupported mapping field type "${fieldType}".` });
      }
      if (mode !== "existing" && mode !== "create") {
        return res.status(400).json({ success: false, error: `Invalid mapping mode "${mode}".` });
      }

      if (fieldType === "productLine") {
        let resolvedTarget = "";
        if (mode === "create") {
          const stripped = String(item.newName || "").trim().replace(/^PL\d+\s*[-–—]\s*/i, "").trim();
          const cleanName = String(sanitizeFormulaInput(stripped)).trim();
          if (!cleanName) {
            return res.status(400).json({ success: false, error: "Please enter a name for the new product line." });
          }
          const existIdx = nextProductLines.findIndex((p) => p.toLowerCase() === cleanName.toLowerCase());
          if (existIdx >= 0) {
            resolvedTarget = `PL${existIdx + 1} - ${nextProductLines[existIdx]}`;
          } else {
            if (nextProductLines.length >= 15) {
              return res.status(400).json({
                success: false,
                error: "Maximum of 15 product lines reached — map to an existing product line instead.",
              });
            }
            nextProductLines.push(cleanName);
            productLinesChanged = true;
            resolvedTarget = `PL${nextProductLines.length} - ${cleanName}`;
            createdItems.push({ fieldType: "productLine", label: resolvedTarget });
          }
        } else {
          const cand = String(item.mappedTo || "").trim();
          const candLower = cand.toLowerCase();
          const hitIdx = nextProductLines.findIndex((name, i) => {
            const code = `PL${i + 1} - ${name}`.toLowerCase();
            return code === candLower || name.toLowerCase() === candLower;
          });
          if (hitIdx < 0) {
            return res.status(400).json({ success: false, error: "Selected product line was not found for this client." });
          }
          resolvedTarget = `PL${hitIdx + 1} - ${nextProductLines[hitIdx]}`;
        }

        const existingMapIdx = nextProductLineMappings.findIndex(
          (m) => m.crmProductLine.toLowerCase() === cleanRawCrm.toLowerCase()
        );
        if (existingMapIdx >= 0) {
          nextProductLineMappings[existingMapIdx] = { crmProductLine: cleanRawCrm, mappedTo: resolvedTarget };
        } else {
          nextProductLineMappings.push({ crmProductLine: cleanRawCrm, mappedTo: resolvedTarget });
        }
        productLineMappingsChanged = true;
        resolvedMappings.push({
          fieldType: "productLine",
          fieldLabel: "Product line",
          rawCrmValue: cleanRawCrm,
          mappedTo: resolvedTarget,
          col: "AK",
          updateJob: item.updateJob !== false,
        });
      } else {
        const allExistingLeads = [...standardLeadSources, ...nextClientLeadSources];
        let resolvedTarget = "";
        if (mode === "create") {
          const cleanName = String(sanitizeFormulaInput(String(item.newName || "").trim())).trim();
          if (!cleanName) {
            return res.status(400).json({ success: false, error: "Please enter a name for the new lead source." });
          }
          const existingLead = allExistingLeads.find((s) => s.toLowerCase() === cleanName.toLowerCase());
          if (existingLead) {
            resolvedTarget = existingLead;
          } else {
            if (nextClientLeadSources.length >= 200) {
              return res.status(400).json({
                success: false,
                error: "Maximum of 200 custom lead sources reached — map to an existing lead source instead.",
              });
            }
            nextClientLeadSources.push(cleanName);
            clientLeadSourcesChanged = true;
            resolvedTarget = cleanName;
            createdItems.push({ fieldType: "leadSource", label: resolvedTarget });
          }
        } else {
          const cand = String(item.mappedTo || "").trim();
          const hit = allExistingLeads.find((s) => s.toLowerCase() === cand.toLowerCase());
          if (!hit) {
            return res.status(400).json({ success: false, error: "Selected lead source was not found for this client." });
          }
          resolvedTarget = hit;
        }

        const existingMapIdx = nextLeadSourceMappings.findIndex(
          (m) => m.crmSource.toLowerCase() === cleanRawCrm.toLowerCase()
        );
        if (existingMapIdx >= 0) {
          nextLeadSourceMappings[existingMapIdx] = { crmSource: cleanRawCrm, mappedTo: resolvedTarget };
        } else {
          nextLeadSourceMappings.push({ crmSource: cleanRawCrm, mappedTo: resolvedTarget });
        }
        leadSourceMappingsChanged = true;
        resolvedMappings.push({
          fieldType: "leadSource",
          fieldLabel: "Lead source",
          rawCrmValue: cleanRawCrm,
          mappedTo: resolvedTarget,
          col: "E",
          updateJob: item.updateJob !== false,
        });
      }
    }

    const jobsPatch = {};
    if (productLinesChanged) jobsPatch.productLines = nextProductLines;
    if (productLineMappingsChanged) jobsPatch.productLineMappings = nextProductLineMappings;
    if (clientLeadSourcesChanged) jobsPatch.leadSources = nextClientLeadSources;
    if (leadSourceMappingsChanged) jobsPatch.leadSourceMappings = nextLeadSourceMappings;

    await saveClientSettings({
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId || masterSheetClaim,
      clientSheetId: sbCtx.clientSheetId || clientSheetClaim,
      settings: { jobs: jobsPatch },
      deferMasterRecompute: true,
    });

    const tabName =
      alert.mode === "Pipeline" || String(alert.alertType || alert.flagType || "").startsWith("crmPipe")
        ? "Pipeline"
        : "Confirmed";
    const toUpdate = resolvedMappings.filter((m) => m.updateJob);
    let jobUpdated = false;

    if (toUpdate.length > 0 && sb) {
      const tabType = tabName.toLowerCase();
      const jobRows = [];
      const PAGE_SIZE = 1000;
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await sb
          .from("pulse_jobs")
          .select("id, customer_name, job_name, project_code, product_line, lead_source, sheet_row_num")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", tabType)
          .order("id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (error) break;
        if (Array.isArray(data) && data.length > 0) jobRows.push(...data);
        if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
      }

      const alertJobUuid = alert.jobUuid || alert.meta?.jobUuid || req.body?.option?.jobUuid || null;
      const isDash = String(alert.alertType || alert.flagType || "").endsWith("DashDiscr");
      const crmArr = Array.isArray(alert.data?.crmData) ? alert.data.crmData : [];
      const shtArr = Array.isArray(alert.data?.sheetData) ? alert.data.sheetData : [];
      const rawCode = String((isDash ? crmArr[2] || shtArr[0] : shtArr[2] || crmArr[0]) || "").trim().toLowerCase();
      const targetCode = ["-", "n/a", "none"].includes(rawCode) ? "" : rawCode;
      const targetClient = String((isDash ? shtArr[1] || crmArr[0] : shtArr[0] || crmArr[1]) || "").trim().toLowerCase();
      const targetJobName = String((isDash ? shtArr[2] || crmArr[1] : shtArr[1] || crmArr[2]) || "").trim().toLowerCase();

      let targetJob = alertJobUuid ? jobRows.find((j) => j.id === alertJobUuid) : null;
      if (!targetJob && targetCode) {
        targetJob = jobRows.find((j) => String(j.project_code || "").trim().toLowerCase() === targetCode);
      }
      if (!targetJob && targetJobName) {
        targetJob = jobRows.find((j) => {
          const jName = String(j.job_name || "").trim().toLowerCase();
          const cName = String(j.customer_name || "").trim().toLowerCase();
          return jName === targetJobName && (!targetClient || !cName || cName === targetClient);
        });
      }

      if (targetJob) {
        const hasPinnedRow =
          targetJob.sheet_row_num !== null &&
          targetJob.sheet_row_num !== undefined &&
          targetJob.sheet_row_num !== "" &&
          Number.isInteger(Number(targetJob.sheet_row_num)) &&
          Number(targetJob.sheet_row_num) >= 2;
        const cellUpdates = [];
        /** @type {Record<string, string>} */
        const jobFields = {};
        for (const m of toUpdate) {
          const curVal = m.fieldType === "productLine"
            ? String(targetJob.product_line || "").trim()
            : String(targetJob.lead_source || "").trim();
          if (curVal.toLowerCase() !== m.mappedTo.toLowerCase()) {
            jobFields[m.fieldType === "productLine" ? "product_line" : "lead_source"] = m.mappedTo;
            if (hasPinnedRow) {
              cellUpdates.push({ cell: `${m.col}${targetJob.sheet_row_num}`, value: m.mappedTo });
            }
          }
        }
        if (Object.keys(jobFields).length > 0) {
          const directRes = await applyTriageCellUpdatesDirect({
            clientSheetId: sbCtx.clientSheetId || clientSheetClaim,
            masterSheetId: sbCtx.masterSheetId || masterSheetClaim,
            clientName: sbCtx.clientName,
            option: {
              tabName,
              matchType: "existing_job",
              jobRow: hasPinnedRow ? Number(targetJob.sheet_row_num) : null,
              jobUuid: targetJob.id,
              jobName: targetJob.job_name,
              cellUpdates,
              ...(!hasPinnedRow
                ? {
                    semanticAction: {
                      kind: "update_job_and_child",
                      jobId: targetJob.id,
                      jobFields,
                    },
                  }
                : {}),
            },
            alert,
            sessionUser: callerUser,
            isSystemAuthorized: Boolean(req?.isSystemAuthorized),
          });
          jobUpdated = Boolean(directRes?.success);
        }
      }
    }

    await computeAndPersistNativeMasterComparisons(sbCtx, {
      source: "db",
      domains: ["crm"],
    }).catch((err) => console.warn("CRM comparison refresh warning:", err.message));

    const fpHashFinal = alert.fingerprintHash || buildAlertFingerprint(alert);
    const summaryText = resolvedMappings
      .map((m) => `Map "${m.rawCrmValue}" to "${m.mappedTo}" (${m.fieldLabel})`)
      .join("; ");
    try {
      await upsertScopedAlertMemoryAccepted_({
        sheets,
        acId: automationCommanderSheetId || "",
        fp: fpHashFinal,
        alert: { ...alert, clientName: sbCtx.clientName },
        alertType: alert.type || alert.flagType || "crm",
        alertSummary: alert.summary?.summary || `${alert.type || alert.flagType} ${fpHashFinal}`,
        callerUser,
        isSystemAuthorized: Boolean(req?.isSystemAuthorized),
        actionTaken: summaryText,
      });
    } catch (memErr) {
      if (memErr?.statusCode === 403) {
        return res.status(403).json({ success: false, error: memErr.message });
      }
      console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
    }

    try {
      const canRemoveClient = buildClientScopedRemovalCheck_(req, callerUser, sbCtx.clientName ? [sbCtx.clientName] : []);
      const targetIds = buildScopedPrecomputedRemovalTargetIds_(
        { ...alert, clientName: sbCtx.clientName },
        [fpHashFinal]
      );
      if (req.body?.sessionId && redisClient?.isOpen) {
        const sRaw = await redisClient.get(`triage_alerts:${req.body.sessionId}`);
        if (sRaw) {
          const sData = JSON.parse(sRaw);
          applyAlertRemovalToTriageData(sData, targetIds, canRemoveClient);
          await redisClient.set(`triage_alerts:${req.body.sessionId}`, JSON.stringify(sData), {
            EX: TRIAGE_SESSION_TTL_SECONDS,
          });
        }
      }
      invalidatePrecomputedMemoryCache();
      prunePrecomputedInBackground_({
        targetIds,
        canRemoveClient,
        label: "handleMapUnmappedCrmValue",
      });
    } catch (_) { }

    await invalidatePmaClientCache(
      sbCtx.clientSheetId || clientSheetClaim || null,
      sbCtx.masterSheetId || masterSheetClaim || null,
      ["jobs", "views", "settings"]
    ).catch(() => { });

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: sbCtx.clientName,
      category: "CRM",
      action: "CRM Value Mapped",
      summary: `${sbCtx.clientName}: ${summaryText}${jobUpdated ? " (job updated in Pulse)" : ""}`,
      details: {
        resolvedMappings,
        createdItems,
        jobUpdated,
      },
      userEmail: callerUser?.email || "",
      fingerprintHash: fpHashFinal,
    }).catch((e) => console.error("PMA log failed:", e));

    let msg = "";
    if (resolvedMappings.length === 1) {
      const m = resolvedMappings[0];
      const wasCreated = createdItems.some((c) => c.fieldType === m.fieldType && c.label === m.mappedTo);
      msg = wasCreated
        ? `Created "${m.mappedTo}", mapped "${m.rawCrmValue}"${jobUpdated ? ", and updated job in Pulse" : ""}.`
        : `Mapped "${m.rawCrmValue}" to "${m.mappedTo}"${jobUpdated ? " and updated job in Pulse" : ""}.`;
    } else {
      msg = `Saved ${resolvedMappings.length} CRM mappings${jobUpdated ? " and updated job in Pulse" : ""}.`;
    }

    return res.status(200).json({
      success: true,
      resolvedMappings,
      createdItems,
      jobUpdated,
      message: msg,
    });
  } catch (err) {
    console.error(`❌ Error in map_unmapped_crm_value:`, err);
    const rawMsg = `Failed to save CRM mapping: ${err.message}`;
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: isAdminCaller ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
