import { waitUntil } from "@vercel/functions";
import { getSheetsClient, withRetry, extractSheetIdFromUrl, sanitizeFormulaInput } from "./sheetsClient.js";
import { resolveZeroSafeDaysToPay } from "../utils/daysToPayHelpers.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { logPmaActivity } from "./pmaLogger.js";
import { resolveClientNameBySheetId, resolveMasterSheetIdForClient_ } from "./workspaces.js";
import {
  isPlaceholderInvoice,
  formatInvoiceRefForSheet,
  formatTextForSheetUserEntered,
  stripSheetTextEscape,
  canonicalizeInvoiceStatus,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  formatJobEndDateDisplay,
  isJobCostingStyle,
  getJobCostingRowFormulasLetterMap,
  buildJobRowClearAndRestorePlan,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  formatVarRetainerMonthJobName,
  computeInclusiveRetainerMonths,
  parseAccountingFloat,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers.js";
const parseMoneyStrict_ = (v) => { const n = parseAccountingFloat(v, { stripPercent: false, strict: true }); return n === null ? NaN : n; };
import { getSessionUser } from "./authService.js";
import { invalidatePmaClientCache, memoryCache } from "./cacheService.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import {
  renameRetainerJobDirect,
  changeRetainerEndDateDirect,
  changeRetainerStartDateDirect,
  changeRetainerSendDatesDirect,
  changeRetainerMonthlyAmountDirect,
  provisionRetainerChildRowsDirect,
} from "./relationalRetainersService.js";
import {
  RET_INV_SLOTS,
  buildRetainerUiChildRow_,
  flushAndInvalidateRetainerCache_,
  resolveRetainerAnchor_,
  resolveRetainerParentRow_,
  retDetectIntervalMonths,
  retDetectInvoiceTimingOffset_,
  retFindTrueLastRow,
  retFmtDate,
  retGeneratePlaceholderInvoiceRef,
  retParseMoney,
  retParseSheetDate,
  retRowHasRealData,
} from "./retainersCore.js";

export async function handleRenameRetainerJob(req, res, sheets) {
  let { clientSheetId, clientName, oldClient, oldJobName, newJobName, parentRowNum, jobUuid, retainerSeriesId, retainerPeriodId } = req.body;
  if (!clientSheetId || !newJobName || (!jobUuid && !retainerSeriesId && !retainerPeriodId && (!oldJobName || !parentRowNum))) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directRename = await renameRetainerJobDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      oldClient: oldClient || "",
      oldJobName: oldJobName || "",
      newJobName,
      parentRowNum,
      jobUuid: jobUuid || null,
      retainerSeriesId: retainerSeriesId || null,
      retainerPeriodId: retainerPeriodId || null,
    });
    if (directRename?.handled) {
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, null, ["jobs", "invoices", "retainers", "cash"], directRename.clientName || clientName || "");
      const tenantClient = directRename.clientName || clientName || "";
      const endClient = directRename.resolvedClient || oldClient || "";
      const prevJobName = directRename.resolvedOldJobName || oldJobName || "";
      const jobIdentifier = endClient ? `"${endClient} - ${prevJobName}"` : `"${prevJobName}"`;
      const newJobIdentifier = endClient ? `"${endClient} - ${newJobName}"` : `"${newJobName}"`;
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Renamed",
        summary: `Renamed retainer ${jobIdentifier} to ${newJobIdentifier}`,
        details: { oldJobName: prevJobName, newJobName, endClient, clientName: tenantClient, rowsUpdated: directRename.rowsUpdated },
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({
        success: true,
        rowsUpdated: directRename.rowsUpdated,
        ...(directRename.isVariableRetainer ? { isVariableRetainer: true } : {}),
      });
    }
    if (jobUuid || retainerSeriesId || retainerPeriodId) {
      const anchor = await resolveRetainerAnchor_(sheetIdClean, {
        clientName: clientName || "",
        jobUuid,
        retainerSeriesId,
        retainerPeriodId,
        fallbackParentRowNum: parentRowNum,
        fallbackClient: oldClient || "",
        fallbackJobName: oldJobName || "",
      });
      if (!parentRowNum && anchor.parentRowNum) parentRowNum = anchor.parentRowNum;
      if (!oldClient && anchor.client) oldClient = anchor.client;
      if (!oldJobName && anchor.jobName) oldJobName = anchor.jobName;
    }
    if (!oldJobName || !parentRowNum) {
      return res.status(400).json({ success: false, error: "Missing required fields" });
    }
    const pRow = parseInt(parentRowNum, 10) || 2;
    const winStart = Math.max(1, pRow - 20);
    const winEnd = pRow + 60;

    // Fast path: read local window (A:AM) around parentRowNum instead of 5000x96 cells
    let rows = [];
    let resolvedParent = null;
    try {
      const winResp = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: `Confirmed!A${winStart}:AM${winEnd}`,
        valueRenderOption: "FORMATTED_VALUE",
      });
      const winVals = winResp.data.values || [];
      const sparseRows = new Array(winStart - 1).fill([]);
      for (let i = 0; i < winVals.length; i++) sparseRows.push(winVals[i]);
      const candidate = resolveRetainerParentRow_(sparseRows, pRow, oldClient, oldJobName);
      if (candidate && candidate.rowNum < winEnd - 2) {
        rows = sparseRows;
        resolvedParent = candidate;
      }
    } catch (_) { }

    if (!resolvedParent) {
      const resp = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:AM5000",
        valueRenderOption: "FORMATTED_VALUE",
      });
      rows = resp.data.values || [];
      resolvedParent = resolveRetainerParentRow_(rows, parentRowNum, oldClient, oldJobName);
    }

    if (!resolvedParent) {
      return res.status(400).json({ success: false, error: "Row mismatch - job may have moved. Please refresh and try again." });
    }
    const effectiveParentRowNum = resolvedParent.rowNum;
    const effectiveOldClient = resolvedParent.resolvedClient;
    const effectiveOldJobName = resolvedParent.resolvedJobName;

    const vrMeta = parseVariableRetainerTag(resolvedParent.row?.[30]);
    if (vrMeta) {
      // Variable retainer series rename: fetch full Confirmed!A1:AM5000 if we only read a window
      if (winStart > 1) {
        const fullResp = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:AM5000",
          valueRenderOption: "FORMATTED_VALUE",
        });
        rows = fullResp.data.values || [];
      }
      const cleanNewSeries = String(newJobName || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
      const targetSeriesLower = (vrMeta.seriesName || effectiveOldJobName).toLowerCase();
      const targetClientLower = effectiveOldClient.toLowerCase();
      const data = [];
      let ri = 1;
      while (ri < rows.length) {
        const row = rows[ri] || [];
        const rc = String(row[0] || "").trim();
        const rj = String(row[1] || "").trim();
        const rMeta = parseVariableRetainerTag(row[30]);
        if (rc.toLowerCase() === targetClientLower && rMeta && (rMeta.seriesName || "").toLowerCase() === targetSeriesLower) {
          const rn = ri + 1;
          const mStart = retParseSheetDate(row[37]);
          const newMonthJobName = mStart ? formatVarRetainerMonthJobName(cleanNewSeries, mStart) : cleanNewSeries;
          const newTag = formatVariableRetainerTag({ ...rMeta, seriesName: cleanNewSeries });
          data.push({ range: `Confirmed!B${rn}`, values: [[sanitizeFormulaInput(newMonthJobName)]] });
          data.push({ range: `Confirmed!AE${rn}`, values: [[newTag]] });

          let cj = ri + 1;
          while (cj < rows.length) {
            const nx = rows[cj] || [];
            if (String(nx[0] || "").trim() === rc && String(nx[1] || "").trim() === rj &&
              !String(nx[32] || "").trim() && !String(nx[37] || "").trim() && !String(nx[35] || "").trim()) {
              data.push({ range: `Confirmed!B${cj + 1}`, values: [[sanitizeFormulaInput(newMonthJobName)]] });
              cj++;
            } else break;
          }
          ri = cj;
        } else {
          ri++;
        }
      }

      if (data.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { valueInputOption: "USER_ENTERED", data },
        });
      }
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, null, ["jobs", "invoices", "retainers", "cash"]);
      return res.status(200).json({ success: true, rowsUpdated: data.length, isVariableRetainer: true });
    }

    const targetRows = [effectiveParentRowNum];
    let cj = effectiveParentRowNum;
    while (cj < rows.length) {
      const next = rows[cj] || [];
      if (String(next[0] || "").trim() === effectiveOldClient && String(next[1] || "").trim() === effectiveOldJobName &&
        !String(next[32] || "").trim() && !String(next[37] || "").trim()) {
        targetRows.push(cj + 1);
        cj++;
      } else break;
    }

    const data = targetRows.map(rn => ({ range: `Confirmed!B${rn}`, values: [[newJobName]] }));
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      _skipFormulaRecompute: true,
      requestBody: { valueInputOption: "RAW", data },
    });

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, null, ["jobs", "invoices", "retainers", "cash"]);

    (async () => {
      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
      }
      const endClient = oldClient || "";
      const jobIdentifier = endClient ? `"${endClient} - ${oldJobName}"` : `"${oldJobName}"`;
      const newJobIdentifier = endClient ? `"${endClient} - ${newJobName}"` : `"${newJobName}"`;

      await logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Renamed",
        summary: `Renamed retainer ${jobIdentifier} to ${newJobIdentifier}`,
        details: { oldJobName, newJobName, endClient, clientName: tenantClient, rowsUpdated: targetRows.length }
      });
    })().catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, rowsUpdated: targetRows.length });
  } catch (err) {
    console.error("❌ rename_retainer_job error:", err);
    const sessionUserErr = req._liveSessionUser || req.sessionUser || getSessionUser(req);
    const isAdminErr = !sessionUserErr?.isReadOnly && Boolean(sessionUserErr?.isAdmin || sessionUserErr?.role === "Admin");
    return res.status(500).json({
      success: false,
      error: isAdminErr ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed renaming retainer"),
    });
  }
}

export async function executeChangeRetainerEndDate(sheets, params = {}) {
  let { clientSheetId, masterSheetId, client, jobName, parentRowNum, newEndDate: rawNewEndDate, noEndDate, clientName, automationCommanderSheetId, preloadedTolerances, previousEndDate, isAdmin = false, jobUuid = null, retainerSeriesId = null, sessionUser = null, bookingOptions = null } = params;
  const newEndDate = (noEndDate || isNoEndDateSentinel(rawNewEndDate)) ? NO_END_DATE_SHEET_VALUE : rawNewEndDate;
  if (!clientSheetId || !newEndDate || (!jobUuid && !retainerSeriesId && (!jobName || !parentRowNum))) {
    return { success: false, error: "Missing required fields" };
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    /** @type {any} */
    const directEnd = await changeRetainerEndDateDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: masterSheetId || "",
      client: client || "",
      jobName: jobName || "",
      parentRowNum,
      newEndDate,
      noEndDate: Boolean(noEndDate),
      clientName: clientName || "",
      preloadedTolerances: preloadedTolerances || null,
      previousEndDate: previousEndDate || null,
      isAdmin: Boolean(isAdmin),
      jobUuid: jobUuid || null,
      retainerSeriesId: retainerSeriesId || null,
      sessionUser: sessionUser || null,
      bookingOptions: bookingOptions || null,
    });
    if (directEnd?.handled) {
      if (!directEnd.success) {
        return {
          success: false,
          ...(directEnd.blocked ? { blocked: true } : {}),
          error: directEnd.error || "Failed changing retainer end date",
        };
      }
      const tenantClient = directEnd.clientName || clientName || "";
      const endClient = directEnd.resolvedClient || client || "";
      const effJobName = directEnd.resolvedJobName || jobName || "";
      const jobIdentifier = endClient ? `"${endClient} - ${effJobName}"` : `"${effJobName}"`;
      const dispNewEnd = formatJobEndDateDisplay(directEnd.formattedNewEndDate || newEndDate);
      const summary = directEnd.trimmed > 0
        ? `Shortened end date for ${jobIdentifier} to ${dispNewEnd} (${directEnd.trimmed} rows trimmed)`
        : directEnd.grown > 0
          ? `Extended end date for ${jobIdentifier} to ${dispNewEnd} (${directEnd.grown} rows added)`
          : `Updated end date for ${jobIdentifier} to ${dispNewEnd}`;
      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer End Date Changed",
        summary,
        details: { jobName: effJobName, newEndDate: dispNewEnd, endClient, clientName: tenantClient, trimmed: directEnd.trimmed, grown: directEnd.grown },
      }).catch(e => console.error("PMA log failed:", e));
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId || directEnd.masterSheetId, ["jobs", "invoices", "retainers", "cash"], tenantClient);
      return {
        success: true,
        trimmed: directEnd.trimmed,
        grown: directEnd.grown,
        trimmedRowNums: directEnd.trimmedRowNums || [],
        addedChildRows: directEnd.addedChildRows || [],
      };
    }
    if (jobUuid || retainerSeriesId) {
      const anchor = await resolveRetainerAnchor_(sheetIdClean, {
        clientName: clientName || "",
        jobUuid,
        retainerSeriesId,
        fallbackParentRowNum: parentRowNum,
        fallbackClient: client || "",
        fallbackJobName: jobName || "",
      });
      if (!parentRowNum && anchor.parentRowNum) parentRowNum = anchor.parentRowNum;
      if (!client && anchor.client) client = anchor.client;
      if (!jobName && anchor.jobName) jobName = anchor.jobName;
    }
    if (!jobName || !parentRowNum) {
      return { success: false, error: "Missing required fields" };
    }

    // Fetch Confirmed rows, tab metadata (including rowGroups), and tolerance settings in PARALLEL
    const [resp, metaResp, tolerance] = await Promise.all([
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      }),
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
      }),
      preloadedTolerances ? Promise.resolve(preloadedTolerances) : getToleranceValues(sheets, masterSheetId || sheetIdClean),
    ]);

    const rows = resp.data.values || [];
    const resolvedParent = resolveRetainerParentRow_(rows, parentRowNum, client, jobName);
    if (!resolvedParent) {
      return { success: false, error: "Row mismatch - job may have moved." };
    }
    parentRowNum = resolvedParent.rowNum;
    client = resolvedParent.resolvedClient;
    jobName = resolvedParent.resolvedJobName;
    const parentRow = resolvedParent.row;

    const confirmedSheet = (metaResp.data.sheets || []).find(s => s.properties.title === "Confirmed");
    if (!confirmedSheet) {
      return { success: false, error: "Confirmed tab not found" };
    }
    const gridSheetId = confirmedSheet.properties.sheetId;
    let currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
    const rowGroups = confirmedSheet.rowGroups || [];

    const oldEndDate = previousEndDate !== undefined ? retParseSheetDate(previousEndDate) : retParseSheetDate(parentRow[38]);
    const newEnd = retParseSheetDate(newEndDate);
    if (!newEnd) return { success: false, error: "Invalid new end date" };
    const formattedNewEndDate = retFmtDate(newEnd);
    const displayNewEndDate = formatJobEndDateDisplay(formattedNewEndDate);

    const revenue = retParseMoney(parentRow[32]);
    const vat = parentRow[34];
    const startDate = retParseSheetDate(parentRow[37]);
    if (startDate && !isNoEndDateSentinel(newEndDate) && newEnd.getTime() < startDate.getTime()) {
      return { success: false, error: "End date cannot be earlier than start date." };
    }

    const childRows = [];
    let cj = parentRowNum;
    while (cj < rows.length) {
      const next = rows[cj] || [];
      if (String(next[0] || "").trim() === client && String(next[1] || "").trim() === jobName &&
        !String(next[32] ?? "").trim() && !String(next[17] ?? "").trim() && !String(next[37] ?? "").trim()) {
        childRows.push({ rowNum: cj + 1, row: next });
        cj++;
      } else break;
    }
    const childDates = childRows.map(cr => retParseSheetDate(cr.row[43])).filter(Boolean);
    const childAmounts = childRows.map(cr => Math.max(0, retParseMoney(cr.row[41]) - retParseMoney(cr.row[46]))).filter(a => a > 0);

    const intervalMonthsForOffset = retDetectIntervalMonths(childDates, parentRow[35], { monthlyFee: revenue, childAmounts });
    const invoiceTimingOffset = retDetectInvoiceTimingOffset_(childDates, startDate, intervalMonthsForOffset);
    const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : (invoiceTimingOffset === "after" ? -1 : 0);

    const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
    const endDateCol = "AM";
    const isNewFiniteEnd = !isNoEndDateSentinel(newEndDate) && newEnd.getFullYear() < 2035;
    const durationMonths = (isNewFiniteEnd && startDate) ? computeInclusiveRetainerMonths(startDate, newEnd, tolerance?.retainerDurationMode) : 1;
    const effectiveEndVal = isNewFiniteEnd
      ? (startDate
        ? (startDate.getFullYear() * 12 + startDate.getMonth() + durationMonths - 1)
        : (newEnd.getFullYear() * 12 + newEnd.getMonth()))
      : (2050 * 12 + 11);
    const hasChildBeyondNewEnd = isNewFiniteEnd && childDates.some(d => (d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust) > effectiveEndVal);
    const isGrowing = !hasChildBeyondNewEnd && (!oldEndDate || newEnd > oldEndDate);

    if (!isGrowing) {
      const newEndVal = effectiveEndVal;
      // Anchor to infer scheduled period month if any trailing empty child row has blank AR
      let anchorIdx = -1;
      let anchorPeriodMonthVal = null;
      for (let k = 0; k < childRows.length; k++) {
        const d = retParseSheetDate(childRows[k].row[43]);
        const ref = String(childRows[k].row[42] ?? "").trim();
        if (d && ref && !isPlaceholderInvoice(ref)) {
          anchorIdx = k;
          anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
          break;
        }
      }
      if (anchorIdx === -1 && !startDate) {
        for (let k = 0; k < childRows.length; k++) {
          const d = retParseSheetDate(childRows[k].row[43]);
          if (d) {
            anchorIdx = k;
            anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
            break;
          }
        }
      }

      const toTrim = [];
      for (let c = childRows.length - 1; c >= 0; c--) {
        const cr = childRows[c];
        const invDate = retParseSheetDate(cr.row[43]);
        let rowMonthVal = invDate ? (invDate.getFullYear() * 12 + invDate.getMonth() + timingMonthAdjust) : null;
        if (rowMonthVal === null && !retRowHasRealData(cr.row)) {
          if (anchorIdx !== -1 && anchorPeriodMonthVal !== null) {
            rowMonthVal = anchorPeriodMonthVal + (c - anchorIdx) * intervalMonthsForOffset;
          } else if (startDate) {
            rowMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() + c * intervalMonthsForOffset;
          }
        }
        if (rowMonthVal !== null && rowMonthVal > newEndVal) {
          toTrim.push(cr);
        } else {
          break;
        }
      }

      const blockedRow = toTrim.find(cr => retRowHasRealData(cr.row));
      if (blockedRow) {
        return {
          success: false, blocked: true,
          error: isAdmin
            ? `Cannot shorten this retainer - row ${blockedRow.rowNum} already has a real invoice or expense recorded.`
            : "Cannot shorten this retainer because a billing period after that end date already has an invoice or expense recorded.",
        };
      }

      if (toTrim.length === 0) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean, range: `Confirmed!${endDateCol}${parentRowNum}`,
          valueInputOption: "USER_ENTERED", _skipFormulaRecompute: true, requestBody: { values: [[sanitizeFormulaInput(formattedNewEndDate)]] },
        });
        await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);
        return { success: true, trimmed: 0, grown: 0, trimmedRowNums: [], addedChildRows: [] };
      }

      const groupTrimCounts = new Map();
      for (const cr of toTrim) {
        const rowIdx0 = cr.rowNum - 1;
        const coveringGroup = rowGroups.find(g => g.range?.startIndex <= rowIdx0 && g.range?.endIndex > rowIdx0);
        if (!coveringGroup) continue;
        const alreadyCounted = groupTrimCounts.get(coveringGroup) || 0;
        if (rowIdx0 === coveringGroup.range.endIndex - 1 - alreadyCounted) {
          groupTrimCounts.set(coveringGroup, alreadyCounted + 1);
        }
      }

      const trimRowNums = toTrim.map(cr => cr.rowNum).sort((a, b) => a - b);

      // Compute trueLastRow in memory skipping trimmed rows (eliminates redundant 5k-row download)
      const trimSet = new Set(trimRowNums);
      let trueLastRow = 0;
      for (let r = rows.length - 1; r >= 0; r--) {
        if (trimSet.has(r + 1)) continue;
        const row = rows[r] || [];
        const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
        const hasRech = Math.abs(retParseMoney(row[17])) > 0.001;
        const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
        const z3 = row.slice(41, 62).some(c => c !== "" && c != null);
        const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
        if (z1 || z2 || z3 || z4 || hasRech) { trueLastRow = r + 1; break; }
      }

      const blockStartIdx0 = trimRowNums[0] - 1;
      const blockEndIdx0 = trimRowNums[trimRowNums.length - 1];
      const trimLen = blockEndIdx0 - blockStartIdx0;

      // 1. Execute ALL structural operations (group adjustment + row move) FIRST in a single API call
      // before any cell values are modified or cleared (avoids waiting on formula recalculations).
      const requests = [];
      for (const [group, trimCount] of groupTrimCounts.entries()) {
        const groupSize = group.range.endIndex - group.range.startIndex;
        requests.push({ deleteDimensionGroup: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: group.range.endIndex } } });
        if (trimCount < groupSize) {
          const newEnd = group.range.endIndex - trimCount;
          requests.push({
            addDimensionGroup: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: newEnd },
            },
          });
          if (group.collapsed) {
            requests.push(
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: newEnd },
                    depth: group.depth || 1,
                    collapsed: true,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: newEnd },
                  properties: { hiddenByUser: true },
                  fields: "hiddenByUser",
                },
              }
            );
          } else {
            requests.push({
              updateDimensionProperties: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: newEnd },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
        } else {
          requests.push({
            updateDimensionProperties: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: group.range.endIndex },
              properties: { hiddenByUser: false },
              fields: "hiddenByUser",
            },
          });
        }
      }
      // Always unhide trimmed rows before moving them to the bottom blank pool
      requests.push({
        updateDimensionProperties: {
          range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: blockStartIdx0, endIndex: blockEndIdx0 },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
      const movedToEnd = blockStartIdx0 <= trueLastRow;
      const destIdx0 = trueLastRow + trimLen;
      if (movedToEnd) {
        if (destIdx0 > currentMaxRows) {
          requests.push({
            insertDimension: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: destIdx0 + 5 },
              inheritFromBefore: true,
            },
          });
          currentMaxRows = destIdx0 + 5;
        }
        requests.push({
          moveDimension: {
            source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: blockStartIdx0, endIndex: blockEndIdx0 },
            destinationIndex: destIdx0,
          },
        });
      }
      if (requests.length > 0) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests },
          _skipFormulaRecompute: true,
        });
      }

      // 2. Clear the trimmed rows (at their post-move positions) and update parent end date
      const clearRowNums = movedToEnd
        ? Array.from({ length: trimLen }, (_, i) => trueLastRow + 1 + i)
        : trimRowNums;
      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: "Confirmed",
        rowNums: clearRowNums,
        isJobCosting,
        includeCopiedCol: false,
      });
      await sheets.spreadsheets.values.batchClear({
        spreadsheetId: sheetIdClean,
        requestBody: { ranges: clearRanges },
        _skipFormulaRecompute: true,
      });
      const parentUpdateData = [
        {
          range: `Confirmed!${endDateCol}${parentRowNum}`,
          values: [[sanitizeFormulaInput(formattedNewEndDate)]],
        },
        ...restoreData,
      ];
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: parentUpdateData },
      });

      let tenantClient = clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId);
      }
      const endClient = client || "";
      const jobIdentifier = endClient ? `"${endClient} - ${jobName}"` : `"${jobName}"`;

      logPmaActivity(sheets, {
        automationCommanderSheetId: automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer End Date Changed",
        summary: `Shortened end date for ${jobIdentifier} to ${displayNewEndDate} (${trimRowNums.length} rows trimmed)`,
        details: { jobName, newEndDate: displayNewEndDate, endClient, clientName: tenantClient, trimmed: trimRowNums.length, grown: 0 }
      }).catch(e => console.error("PMA log failed:", e));

      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);

      return { success: true, trimmed: trimRowNums.length, grown: 0, trimmedRowNums: trimRowNums, addedChildRows: [] };

    } else {
      const intervalMonths = retDetectIntervalMonths(childDates, parentRow[35], { monthlyFee: revenue, childAmounts }) || 1;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
      const pastCount = childDates.filter(d => (d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust) <= currentMonthVal).length;
      const maxFuturePeriods = Math.ceil(18 / intervalMonths);
      const targetCount = pastCount + maxFuturePeriods;

      const lastChildDate = childDates.length > 0 ? childDates[childDates.length - 1] : null;
      const lastChildVal = lastChildDate
        ? (lastChildDate.getFullYear() * 12 + lastChildDate.getMonth() + timingMonthAdjust)
        : null;
      const alreadyCoversEnd = lastChildVal !== null && lastChildVal >= effectiveEndVal;

      let rowsNeeded = Math.max(0, targetCount - childRows.length);
      if (isNewFiniteEnd && startDate) {
        const maxTotalRows = Math.max(1, Math.ceil(durationMonths / intervalMonths));
        const maxByRowCount = Math.max(0, maxTotalRows - childRows.length);
        const coveredMonths = childRows.reduce((acc, cr) => {
          const net = Math.max(0, retParseMoney(cr.row[41]) - retParseMoney(cr.row[46]));
          return acc + ((net > 0 && revenue > 0) ? Math.max(1, Math.round(net / revenue)) : intervalMonths);
        }, 0);
        const maxByCovered = Math.ceil(Math.max(0, durationMonths - coveredMonths) / intervalMonths);
        rowsNeeded = Math.min(rowsNeeded, maxByRowCount, maxByCovered);
      }

      if ((childRows.length >= targetCount && alreadyCoversEnd) || rowsNeeded <= 0) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean, range: `Confirmed!${endDateCol}${parentRowNum}`,
          valueInputOption: "USER_ENTERED", _skipFormulaRecompute: true, requestBody: { values: [[formattedNewEndDate]] },
        });
        await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);
        return { success: true, trimmed: 0, grown: 0, trimmedRowNums: [], addedChildRows: [] };
      }

      const rawDefaultDaysToPay = tolerance?.defaultDaysToPay;
      const defaultDaysToPay = parseInt(String(rawDefaultDaysToPay || "").replace(/[^\d.-]/g, ""), 10) || 30;
      const targetSendDay = (parseInt(tolerance?.retainerInvoiceDay, 10) > 0) ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
      const sendDay = childDates.length > 0 ? childDates[childDates.length - 1].getDate() : targetSendDay;

      let lastDate;
      if (childDates.length > 0) {
        lastDate = childDates[childDates.length - 1];
      } else {
        const baseStart = startDate || newEnd;
        const prevMonth = new Date(baseStart.getFullYear(), baseStart.getMonth() - intervalMonths, 1);
        const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
        lastDate = new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(sendDay, maxDayPrev));
      }

      const newRowDates = [];
      for (let k = 0; k < rowsNeeded; k++) {
        const monthOffset = (k + 1) * intervalMonths;
        const targetMonthFirst = new Date(lastDate.getFullYear(), lastDate.getMonth() + monthOffset, 1);
        const testVal = targetMonthFirst.getFullYear() * 12 + targetMonthFirst.getMonth();
        if ((testVal + timingMonthAdjust) > effectiveEndVal) break;
        const maxDaysInMonth = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth() + 1, 0).getDate();
        const nextTestDate = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth(), Math.min(sendDay, maxDaysInMonth));
        newRowDates.push(nextTestDate);
      }
      const perInvoiceAmount = Math.round(revenue * intervalMonths * 100) / 100;

      if (newRowDates.length === 0) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean, range: `Confirmed!${endDateCol}${parentRowNum}`,
          valueInputOption: "USER_ENTERED", _skipFormulaRecompute: true, requestBody: { values: [[formattedNewEndDate]] },
        });
        await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);
        return { success: true, trimmed: 0, grown: 0, trimmedRowNums: [], addedChildRows: [] };
      }

      // Compute trueLastRow in memory from already-fetched rows (no redundant 5000-row read!)
      let trueLastRow = await retFindTrueLastRow(null, null, rows);
      const insertAfterRowNum = childRows.length > 0 ? childRows[childRows.length - 1].rowNum : parentRowNum;

      const structuralRequests = [];
      if ((currentMaxRows - (trueLastRow + 1)) < newRowDates.length) {
        const toAdd = newRowDates.length - (currentMaxRows - (trueLastRow + 1)) + 5;
        structuralRequests.push({
          insertDimension: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + toAdd }, inheritFromBefore: true },
        });
        currentMaxRows += toAdd;
      }

      if (newRowDates.length > 0 && trueLastRow > insertAfterRowNum) {
        structuralRequests.push({
          moveDimension: {
            source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: trueLastRow, endIndex: trueLastRow + newRowDates.length },
            destinationIndex: insertAfterRowNum,
          },
        });
        trueLastRow += newRowDates.length;
      }

      if (structuralRequests.length > 0) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests: structuralRequests },
          _skipFormulaRecompute: true,
        });
      }

      // Update row grouping using rowGroups from the initial parallel fetch BEFORE writing cell data
      // (prevents blocking on Google Sheets formula recalculation)
      try {
        const anchorIdx0 = insertAfterRowNum - 1;
        const coveringGroup = rowGroups.find(g => g.range?.startIndex <= anchorIdx0 && g.range?.endIndex > anchorIdx0);
        const newRangeEnd = insertAfterRowNum + newRowDates.length;
        if (coveringGroup) {
          /** @type {any[]} */
          const groupReqs = [
            {
              deleteDimensionGroup: {
                range: {
                  sheetId: gridSheetId, dimension: "ROWS",
                  startIndex: coveringGroup.range.startIndex, endIndex: coveringGroup.range.endIndex,
                }
              }
            },
            {
              addDimensionGroup: {
                range: {
                  sheetId: gridSheetId, dimension: "ROWS",
                  startIndex: coveringGroup.range.startIndex, endIndex: newRangeEnd,
                }
              }
            },
          ];
          if (coveringGroup.collapsed) {
            groupReqs.push(
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: newRangeEnd },
                    depth: coveringGroup.depth || 1,
                    collapsed: true,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: newRangeEnd },
                  properties: { hiddenByUser: true },
                  fields: "hiddenByUser",
                },
              }
            );
          } else {
            groupReqs.push({
              updateDimensionProperties: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: newRangeEnd },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: { requests: groupReqs },
            _skipFormulaRecompute: true,
          });
        } else {
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: {
              requests: [
                {
                  addDimensionGroup: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: insertAfterRowNum, endIndex: newRangeEnd } },
                },
                {
                  updateDimensionGroup: {
                    dimensionGroup: {
                      range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: insertAfterRowNum, endIndex: newRangeEnd },
                      depth: 1,
                      collapsed: true,
                    },
                    fields: "collapsed",
                  },
                },
                {
                  updateDimensionProperties: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: insertAfterRowNum, endIndex: newRangeEnd },
                    properties: { hiddenByUser: true },
                    fields: "hiddenByUser",
                  },
                },
              ]
            },
            _skipFormulaRecompute: true,
          });
        }
      } catch (groupErr) {
        console.log(`  ⚠ Row grouping for grown retainer rows failed:`, groupErr.message);
      }

      // Consolidate all writes (new child rows + parent end date) into a SINGLE batchUpdate
      const allWrites = [];
      const addedChildRows = [];
      for (let m = 0; m < newRowDates.length; m++) {
        const rn = insertAfterRowNum + 1 + m;
        const formattedSent = retFmtDate(newRowDates[m]);
        const autoRef = retGeneratePlaceholderInvoiceRef({ sendDate: formattedSent, intervalMonths: intervalMonthsForOffset });
        allWrites.push(
          { range: `Confirmed!A${rn}`, values: [[sanitizeFormulaInput(String(client || ""))]] },
          { range: `Confirmed!B${rn}`, values: [[sanitizeFormulaInput(String(jobName || ""))]] },
          { range: `Confirmed!AI${rn}`, values: [[sanitizeFormulaInput(String(vat || ""))]] },
          { range: `Confirmed!AP${rn}`, values: [[perInvoiceAmount]] },
          { range: `Confirmed!AQ${rn}`, values: [[autoRef]] },
          { range: `Confirmed!AS${rn}`, values: [[defaultDaysToPay]] },
          { range: `Confirmed!AR${rn}`, values: [[formattedSent]] }
        );
        addedChildRows.push(
          buildRetainerUiChildRow_({
            rowNum: rn,
            client,
            jobName,
            vat,
            isJobCosting,
            amount: perInvoiceAmount,
            sentDate: formattedSent,
            daysToPay: defaultDaysToPay,
            ref: autoRef,
          })
        );
      }
      allWrites.push({
        range: `Confirmed!${endDateCol}${parentRowNum}`,
        values: [[sanitizeFormulaInput(formattedNewEndDate)]],
      });

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: allWrites },
      });

      let tenantClient = clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId);
      }
      const endClient = client || "";
      const jobIdentifier = endClient ? `"${endClient} - ${jobName}"` : `"${jobName}"`;

      logPmaActivity(sheets, {
        automationCommanderSheetId: automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer End Date Changed",
        summary: `Extended end date for ${jobIdentifier} to ${displayNewEndDate} (${newRowDates.length} rows added)`,
        details: { jobName, newEndDate: displayNewEndDate, endClient, clientName: tenantClient, trimmed: 0, grown: newRowDates.length }
      }).catch(e => console.error("PMA log failed:", e));

      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);

      return { success: true, trimmed: 0, grown: newRowDates.length, trimmedRowNums: [], addedChildRows };
    }
  } catch (err) {
    console.error("❌ executeChangeRetainerEndDate error:", err);
    return { success: false, error: err.message };
  }
}

export async function handleChangeRetainerEndDate(req, res, sheets) {
  const isAdmin = Boolean(!req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"));
  try {
    /** @type {any} */
    const result = await executeChangeRetainerEndDate(sheets, {
      ...req.body,
      isAdmin,
      sessionUser: req._liveSessionUser || null,
      bookingOptions: req.body?.bookingOptions || null,
      automationCommanderSheetId: req.body.automationCommanderSheetId
    });
    if (!result.success && !result.blocked) {
      return res.status(400).json({
        ...result,
        error: isAdmin ? result.error : sanitizeSpreadsheetTerms(result.error || "Failed changing retainer end date."),
      });
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error("❌ change_retainer_end_date error:", err);
    return res.status(500).json({ success: false, error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed changing retainer end date.") });
  }
}

export async function executeChangeRetainerStartDate(sheets, params = {}) {
  let {
    clientSheetId, masterSheetId, client, jobName, parentRowNum,
    newStartDate, newEndDate, noEndDate, newMonthlyAmount,
    clientName, automationCommanderSheetId, preloadedTolerances, isAdmin = false,
    jobUuid = null, retainerSeriesId = null, sessionUser = null, bookingOptions = null,
  } = params;
  if (!clientSheetId || !newStartDate || (!jobUuid && !retainerSeriesId && (!jobName || !parentRowNum))) {
    return { success: false, error: "Missing required fields" };
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    /** @type {any} */
    const directStart = await changeRetainerStartDateDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: masterSheetId || "",
      client: client || "",
      jobName: jobName || "",
      parentRowNum,
      newStartDate,
      newEndDate,
      noEndDate: noEndDate !== undefined ? Boolean(noEndDate) : undefined,
      newMonthlyAmount,
      clientName: clientName || "",
      preloadedTolerances: preloadedTolerances || null,
      isAdmin: Boolean(isAdmin),
      jobUuid: jobUuid || null,
      retainerSeriesId: retainerSeriesId || null,
      sessionUser: sessionUser || null,
      bookingOptions: bookingOptions || null,
    });
    if (directStart?.handled) {
      if (!directStart.success) {
        return {
          success: false,
          ...(directStart.blocked ? { blocked: true } : {}),
          error: directStart.error || "Failed changing retainer start date",
        };
      }
      const tenantClient = directStart.clientName || clientName || "";
      const endClient = directStart.resolvedClient || client || "";
      const effJobName = directStart.resolvedJobName || jobName || "";
      const jobIdentifier = endClient ? `"${endClient} - ${effJobName}"` : `"${effJobName}"`;
      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Start Date Changed",
        summary: `Changed start date for ${jobIdentifier} to ${directStart.formattedNewStart || newStartDate}`,
        details: {
          jobName: effJobName,
          newStartDate: directStart.formattedNewStart || newStartDate,
          newEndDate: directStart.formattedFinalEnd || newEndDate,
          newMonthlyAmount,
          endClient,
          clientName: tenantClient,
        },
      }).catch(e => console.error("PMA log failed:", e));
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId || directStart.masterSheetId, ["jobs", "invoices", "retainers", "cash"], tenantClient);
      return {
        success: true,
        trimmed: directStart.trimmed,
        grown: directStart.grown,
        trimmedRowNums: directStart.trimmedRowNums || [],
        addedChildRows: directStart.addedChildRows || [],
        updatedChildSlots: directStart.updatedChildSlots || [],
        shiftedExistingRows: Boolean(directStart.shiftedExistingRows),
      };
    }
    if (jobUuid || retainerSeriesId) {
      const anchor = await resolveRetainerAnchor_(sheetIdClean, {
        clientName: clientName || "",
        jobUuid,
        retainerSeriesId,
        fallbackParentRowNum: parentRowNum,
        fallbackClient: client || "",
        fallbackJobName: jobName || "",
      });
      if (!parentRowNum && anchor.parentRowNum) parentRowNum = anchor.parentRowNum;
      if (!client && anchor.client) client = anchor.client;
      if (!jobName && anchor.jobName) jobName = anchor.jobName;
    }
    if (!jobName || !parentRowNum) {
      return { success: false, error: "Missing required fields" };
    }

    // Fetch Confirmed rows, tab metadata (including rowGroups), and tolerance settings in PARALLEL
    const [resp, metaResp, tolerance] = await Promise.all([
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      }),
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
      }),
      preloadedTolerances ? Promise.resolve(preloadedTolerances) : getToleranceValues(sheets, masterSheetId || sheetIdClean),
    ]);

    const rows = resp.data.values || [];
    const resolvedParent = resolveRetainerParentRow_(rows, parentRowNum, client, jobName);
    if (!resolvedParent) {
      return { success: false, error: "Row mismatch - job may have moved." };
    }
    parentRowNum = resolvedParent.rowNum;
    client = resolvedParent.resolvedClient;
    jobName = resolvedParent.resolvedJobName;
    const parentRow = resolvedParent.row;

    const confirmedSheet = (metaResp.data.sheets || []).find(s => s.properties.title === "Confirmed");
    if (!confirmedSheet) {
      return { success: false, error: "Confirmed tab not found" };
    }
    const gridSheetId = confirmedSheet.properties.sheetId;
    let currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
    const rowGroups = confirmedSheet.rowGroups || [];

    const newStart = retParseSheetDate(newStartDate);
    if (!newStart) return { success: false, error: "Invalid new start date" };
    const formattedNewStart = retFmtDate(newStart);

    const currentEndDate = retParseSheetDate(parentRow[38]);
    const effectiveNoEndDate = Boolean(noEndDate) || (
      newEndDate !== undefined ? isNoEndDateSentinel(newEndDate) : isNoEndDateSentinel(parentRow[38])
    );
    const finalEnd = effectiveNoEndDate
      ? new Date(2050, 11, 31)
      : (newEndDate ? retParseSheetDate(newEndDate) : (currentEndDate || new Date(2050, 11, 31)));
    if (!effectiveNoEndDate && finalEnd && newStart.getTime() > finalEnd.getTime()) {
      return { success: false, error: "Start date cannot be after end date." };
    }
    const formattedFinalEnd = effectiveNoEndDate
      ? NO_END_DATE_SHEET_VALUE
      : (finalEnd ? retFmtDate(finalEnd) : NO_END_DATE_SHEET_VALUE);

    // Find child rows
    const childRows = [];
    let cj = parentRowNum;
    while (cj < rows.length) {
      const next = rows[cj] || [];
      if (String(next[0] || "").trim() === client && String(next[1] || "").trim() === jobName &&
        !String(next[32] ?? "").trim() && !String(next[17] ?? "").trim() && !String(next[37] ?? "").trim()) {
        childRows.push({ rowNum: cj + 1, row: next });
        cj++;
      } else break;
    }

    const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
    const startDateCol = "AL";
    const endDateCol = "AM";
    const revCol = "AG";
    const oldStartDate = retParseSheetDate(parentRow[37]);
    const childDates = childRows.map(cr => retParseSheetDate(cr.row[43])).filter(Boolean);
    const realChildRows = childRows.filter(cr => retRowHasRealData(cr.row));
    const realChildDates = realChildRows
      .map(cr => RET_INV_SLOTS.map(s => retParseSheetDate(cr.row[s.sent])).find(Boolean))
      .filter(Boolean);

    const realChildAmounts = realChildRows
      .map(cr => Math.max(0, retParseMoney(cr.row[41]) - retParseMoney(cr.row[46])))
      .filter(a => a > 0);
    const allChildAmounts = childRows
      .map(cr => Math.max(0, retParseMoney(cr.row[41]) - retParseMoney(cr.row[46])))
      .filter(a => a > 0);
    const parentFeeForDetect = retParseMoney(parentRow[32]);

    const intervalMonths = retDetectIntervalMonths(
      realChildDates.length > 0 ? realChildDates : childDates,
      parentRow[35],
      { monthlyFee: parentFeeForDetect, childAmounts: realChildAmounts.length > 0 ? realChildAmounts : allChildAmounts }
    ) || 1;
    const b51TargetDay = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
    const parsedExplicitDay = parseInt(params?.invoiceSendDay, 10);
    const defaultSendDay = (!isNaN(parsedExplicitDay) && parsedExplicitDay >= 1 && parsedExplicitDay <= 31)
      ? parsedExplicitDay
      : realChildDates.length > 0
        ? realChildDates[realChildDates.length - 1].getDate()
        : (childDates.length > 0 && (!oldStartDate || childDates[0].getDate() !== oldStartDate.getDate()))
          ? childDates[childDates.length - 1].getDate()
          : b51TargetDay;

    const timingSampleDates = childDates.length > 0 ? childDates : realChildDates;
    const invoiceTimingOffset = retDetectInvoiceTimingOffset_(timingSampleDates, oldStartDate || newStart, intervalMonths);
    const invToPeriodAdjust = invoiceTimingOffset === "before" ? 1 : (invoiceTimingOffset === "after" ? -1 : 0);
    const periodToInvAdjust = -invToPeriodAdjust;

    const hasExplicitAmount = newMonthlyAmount !== undefined && newMonthlyAmount !== null && newMonthlyAmount !== "";
    const revenue = hasExplicitAmount ? parseMoneyStrict_(newMonthlyAmount) : retParseMoney(parentRow[32]);
    const perInvoiceAmount = Math.round(revenue * intervalMonths * 100) / 100;
    const vat = parentRow[34];

    const rawDefaultDaysToPay = tolerance?.defaultDaysToPay;
    const defaultDaysToPay = parseInt(String(rawDefaultDaysToPay || "").replace(/[^\d.-]/g, ""), 10) || 30;

    // Calculate target service periods (inclusive calendar months; open-ended capped at pastCount + 18m horizon)
    const periodMonths = [];
    const firstTargetYm = newStart.getFullYear() * 12 + newStart.getMonth();
    let cursorYm = firstTargetYm;
    const hasFiniteEnd = Boolean(finalEnd && !effectiveNoEndDate && finalEnd.getFullYear() < 2035);
    const endMonthVal = hasFiniteEnd
      ? (firstTargetYm + computeInclusiveRetainerMonths(newStart, finalEnd, tolerance?.retainerDurationMode) - 1)
      : (2050 * 12 + 11);
    while (cursorYm <= endMonthVal) {
      periodMonths.push(cursorYm);
      cursorYm += intervalMonths;
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
    const pastCount = periodMonths.filter(ym => ym <= currentMonthVal).length;
    const targetPeriodCount = Math.min(periodMonths.length, pastCount + Math.ceil(18 / intervalMonths));
    const cappedPeriodMonths = periodMonths.slice(0, targetPeriodCount);

    const makeInvDateForPeriodYm = (ym) => {
      const invTotal = ym + periodToInvAdjust;
      const targetYear = Math.floor(invTotal / 12);
      const targetMonth = ((invTotal % 12) + 12) % 12;
      const maxDays = new Date(targetYear, targetMonth + 1, 0).getDate();
      return new Date(targetYear, targetMonth, Math.min(defaultSendDay, maxDays));
    };

    const newRowDates = cappedPeriodMonths.map(makeInvDateForPeriodYm);
    const targetCount = newRowDates.length;
    const currentCount = childRows.length;
    let trimmedRowNums = [];
    const addedChildRows = [];
    const updatedChildSlots = [];
    let shiftedExistingRows = false;
    const shouldWriteEndCol = newEndDate !== undefined || noEndDate !== undefined || !currentEndDate;

    if (realChildRows.length > 0) {
      // Invoice-preserving start-date schedule reconciliation:
      // Real Xero/QuickBooks invoices and expenses stay untouched; only placeholder periods around them adjust.
      const expSentIndices = [78, 85, 92];
      const annotatedChildren = childRows.map(cr => {
        const hasReal = retRowHasRealData(cr.row);
        const invSent = RET_INV_SLOTS.map(s => retParseSheetDate(cr.row[s.sent])).find(Boolean);
        const expSent = expSentIndices.map(idx => retParseSheetDate(cr.row[idx])).find(Boolean);
        const rowDate = invSent || expSent || null;
        const rawYm = rowDate ? (rowDate.getFullYear() * 12 + rowDate.getMonth() + invToPeriodAdjust) : null;
        return { ...cr, _hasReal: hasReal, _rawYm: rawYm, _effYm: null };
      });

      const hasDirectFirstYm = annotatedChildren.some(cr => cr._hasReal && cr._rawYm === firstTargetYm);
      for (const cr of annotatedChildren) {
        if (!cr._hasReal) continue;
        const effYm = (cr._rawYm === firstTargetYm - 1 && !hasDirectFirstYm) ? firstTargetYm : cr._rawYm;
        if (effYm !== null && effYm < firstTargetYm) {
          return {
            success: false,
            blocked: true,
            error: isAdmin
              ? `Cannot change start date - row ${cr.rowNum} already has a real invoice or expense recorded before ${formattedNewStart}.`
              : `Cannot move start date to ${formattedNewStart} because an earlier billing period already has an invoice or expense recorded.`,
          };
        }
        if (hasFiniteEnd && effYm !== null && effYm > endMonthVal) {
          return {
            success: false,
            blocked: true,
            error: isAdmin
              ? `Cannot shorten this retainer - row ${cr.rowNum} already has a real invoice or expense recorded.`
              : "Cannot shorten this retainer because a billing period after that end date already has an invoice or expense recorded.",
          };
        }
        cr._effYm = effYm;
      }

      const coveredSet = new Set(annotatedChildren.filter(cr => cr._hasReal && cr._effYm !== null).map(cr => cr._effYm));
      for (const cr of annotatedChildren) {
        if (cr._hasReal && cr._effYm === null) {
          const fallbackYm = cappedPeriodMonths.find(ym => !coveredSet.has(ym));
          if (fallbackYm !== undefined) {
            cr._effYm = fallbackYm;
            coveredSet.add(fallbackYm);
          }
        }
      }

      const firstRealIdx = annotatedChildren.findIndex(cr => cr._hasReal);
      const lastRealIdx = annotatedChildren.map(cr => cr._hasReal).lastIndexOf(true);
      const realYms = [...coveredSet].sort((a, b) => a - b);
      const minRealYm = realYms.length > 0 ? realYms[0] : firstTargetYm;
      const maxRealYm = realYms.length > 0 ? realYms[realYms.length - 1] : firstTargetYm;

      const uncoveredPeriods = cappedPeriodMonths.filter(ym => !coveredSet.has(ym));
      const leadingPeriods = uncoveredPeriods.filter(ym => ym < minRealYm);
      const middlePeriodsRaw = uncoveredPeriods.filter(ym => ym >= minRealYm && ym <= maxRealYm);
      const trailingPeriodsRaw = uncoveredPeriods.filter(ym => ym > maxRealYm);

      const leadingPlaceholders = annotatedChildren.slice(0, firstRealIdx);
      const middlePlaceholders = annotatedChildren.slice(firstRealIdx, lastRealIdx + 1).filter(cr => !cr._hasReal);
      const trailingPlaceholders = annotatedChildren.slice(lastRealIdx + 1);

      const middlePeriods = middlePeriodsRaw.slice(0, middlePlaceholders.length);
      const trailingPeriods = [...middlePeriodsRaw.slice(middlePlaceholders.length), ...trailingPeriodsRaw];

      const L_want = leadingPeriods.length;
      const L_have = leadingPlaceholders.length;
      const T_want = trailingPeriods.length;
      const T_have = trailingPlaceholders.length;

      let trueLastRow = await retFindTrueLastRow(null, null, rows);
      const totalExtraRowsNeeded = Math.max(0, L_want - L_have) + Math.max(0, T_want - T_have);
      if (totalExtraRowsNeeded > 0 && (currentMaxRows - (trueLastRow + 1)) < totalExtraRowsNeeded) {
        const toAdd = totalExtraRowsNeeded - (currentMaxRows - (trueLastRow + 1)) + 5;
        await sheets.spreadsheets.batchUpdate({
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
        });
        currentMaxRows += toAdd;
      }

      let rowShiftAfterLeading = 0;
      const restoreDataAll = [];

      // Leading structural adjustment
      if (L_want < L_have) {
        const trimL = L_have - L_want;
        const toTrimLead = leadingPlaceholders.slice(0, trimL);
        const blockStartIdx0 = toTrimLead[0].rowNum - 1;
        const blockEndIdx0 = toTrimLead[toTrimLead.length - 1].rowNum;
        trimmedRowNums.push(...toTrimLead.map(cr => cr.rowNum));

        /** @type {any[]} */
        const leadReqs = [{
          updateDimensionProperties: {
            range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: blockStartIdx0, endIndex: blockEndIdx0 },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        }];
        const movedToEnd = blockStartIdx0 <= trueLastRow;
        const leadDestIdx0 = trueLastRow + trimL;
        if (movedToEnd) {
          if (leadDestIdx0 > currentMaxRows) {
            leadReqs.push({
              insertDimension: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: leadDestIdx0 + 5 },
                inheritFromBefore: true,
              },
            });
            currentMaxRows = leadDestIdx0 + 5;
          }
          leadReqs.push({
            moveDimension: {
              source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: blockStartIdx0, endIndex: blockEndIdx0 },
              destinationIndex: leadDestIdx0,
            },
          });
        }
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests: leadReqs },
          _skipFormulaRecompute: true,
        });

        const clearLeadRows = movedToEnd
          ? Array.from({ length: trimL }, (_, i) => trueLastRow + 1 + i)
          : toTrimLead.map(cr => cr.rowNum);
        const leadClearPlan = buildJobRowClearAndRestorePlan({
          sheetName: "Confirmed",
          rowNums: clearLeadRows,
          isJobCosting,
          includeCopiedCol: false,
        });
        await sheets.spreadsheets.values.batchClear({
          spreadsheetId: sheetIdClean,
          requestBody: { ranges: leadClearPlan.clearRanges },
          _skipFormulaRecompute: true,
        });
        if (leadClearPlan.restoreData.length > 0) restoreDataAll.push(...leadClearPlan.restoreData);
        if (movedToEnd) trueLastRow = Math.max(0, trueLastRow - trimL);
        rowShiftAfterLeading = -trimL;
        shiftedExistingRows = true;
      } else if (L_want > L_have) {
        const addL = L_want - L_have;
        const insertAfterLead = parentRowNum + L_have;
        if (trueLastRow > insertAfterLead) {
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: {
              requests: [{
                moveDimension: {
                  source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: trueLastRow, endIndex: trueLastRow + addL },
                  destinationIndex: insertAfterLead,
                },
              }],
            },
            _skipFormulaRecompute: true,
          });
          trueLastRow += addL;
        }
        rowShiftAfterLeading = addL;
        shiftedExistingRows = true;
      }

      // Trailing structural adjustment (using row numbers shifted by rowShiftAfterLeading)
      const lastRealRowShifted = annotatedChildren[lastRealIdx].rowNum + rowShiftAfterLeading;
      let insertAfterTrail = T_have > 0
        ? (trailingPlaceholders[T_have - 1].rowNum + rowShiftAfterLeading)
        : lastRealRowShifted;

      if (T_want < T_have) {
        const trimT = T_have - T_want;
        const toTrimTrail = trailingPlaceholders.slice(T_want);
        const shiftedTrimNums = toTrimTrail.map(cr => cr.rowNum + rowShiftAfterLeading);
        trimmedRowNums.push(...shiftedTrimNums);
        const blockStartIdx0 = shiftedTrimNums[0] - 1;
        const blockEndIdx0 = shiftedTrimNums[shiftedTrimNums.length - 1];
        /** @type {any[]} */
        const trailReqs = [{
          updateDimensionProperties: {
            range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: blockStartIdx0, endIndex: blockEndIdx0 },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        }];
        const movedToEnd = blockStartIdx0 <= trueLastRow;
        const trailDestIdx0 = trueLastRow + trimT;
        if (movedToEnd) {
          if (trailDestIdx0 > currentMaxRows) {
            trailReqs.push({
              insertDimension: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: trailDestIdx0 + 5 },
                inheritFromBefore: true,
              },
            });
            currentMaxRows = trailDestIdx0 + 5;
          }
          trailReqs.push({
            moveDimension: {
              source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: blockStartIdx0, endIndex: blockEndIdx0 },
              destinationIndex: trailDestIdx0,
            },
          });
        }
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests: trailReqs },
          _skipFormulaRecompute: true,
        });

        const clearTrailRows = movedToEnd
          ? Array.from({ length: trimT }, (_, i) => trueLastRow + 1 + i)
          : shiftedTrimNums;
        const trailClearPlan = buildJobRowClearAndRestorePlan({
          sheetName: "Confirmed",
          rowNums: clearTrailRows,
          isJobCosting,
          includeCopiedCol: false,
        });
        await sheets.spreadsheets.values.batchClear({
          spreadsheetId: sheetIdClean,
          requestBody: { ranges: trailClearPlan.clearRanges },
          _skipFormulaRecompute: true,
        });
        if (trailClearPlan.restoreData.length > 0) restoreDataAll.push(...trailClearPlan.restoreData);
        if (movedToEnd) trueLastRow = Math.max(0, trueLastRow - trimT);
      } else if (T_want > T_have) {
        const addT = T_want - T_have;
        if (trueLastRow > insertAfterTrail) {
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: {
              requests: [{
                moveDimension: {
                  source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: trueLastRow, endIndex: trueLastRow + addT },
                  destinationIndex: insertAfterTrail,
                },
              }],
            },
            _skipFormulaRecompute: true,
          });
          trueLastRow += addT;
        }
      }

      const finalTotalChildren = L_want + (lastRealIdx - firstRealIdx + 1) + T_want;
      if (L_want !== L_have || T_want !== T_have) {
        try {
          const freshMeta = await sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            fields: "sheets(properties.sheetId,properties.title,rowGroups)",
          });
          const freshConfSheet = (freshMeta.data.sheets || []).find(s => s.properties.title === "Confirmed");
          const freshGroups = freshConfSheet?.rowGroups || [];
          const spanStart = parentRowNum;
          const spanEnd = parentRowNum + Math.max(finalTotalChildren, childRows.length, 1) + Math.max(L_have, L_want, T_have, T_want, 1);
          const overlappingGroups = freshGroups.filter(
            g => g.range?.endIndex > spanStart && g.range?.startIndex < spanEnd
          );
          const preCollapsed = rowGroups.find(
            g => g.range?.startIndex <= parentRowNum && g.range?.endIndex > parentRowNum
          )?.collapsed;
          const keepCollapsed = preCollapsed !== undefined ? Boolean(preCollapsed) : true;
          const groupReqs = overlappingGroups.map(g => ({
            deleteDimensionGroup: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: g.range.startIndex, endIndex: g.range.endIndex },
            },
          }));
          if (finalTotalChildren > 0) {
            const newGroupEnd = parentRowNum + finalTotalChildren;
            groupReqs.push(
              {
                addDimensionGroup: {
                  range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: parentRowNum, endIndex: newGroupEnd },
                },
              },
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: parentRowNum, endIndex: newGroupEnd },
                    depth: 1,
                    collapsed: keepCollapsed,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: parentRowNum, endIndex: newGroupEnd },
                  properties: { hiddenByUser: keepCollapsed },
                  fields: "hiddenByUser",
                },
              }
            );
          }
          if (groupReqs.length > 0) {
            await sheets.spreadsheets.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: { requests: groupReqs },
              _skipFormulaRecompute: true,
            });
          }
        } catch (groupErr) {
          console.log("  ⚠ Row grouping reconciliation failed:", groupErr.message);
        }
      }

      const allUpdates = [];
      const pushPlaceholderRowUpdate = (rn, rawRow, ym) => {
        const formattedSent = retFmtDate(makeInvDateForPeriodYm(ym));
        allUpdates.push({ range: `Confirmed!AR${rn}`, values: [[formattedSent]] });
        const slotUpdate = { rowNum: rn, slotNum: 1, sentDate: formattedSent };
        if (hasExplicitAmount || !String(rawRow?.[41] ?? "").trim()) {
          allUpdates.push({ range: `Confirmed!AP${rn}`, values: [[perInvoiceAmount]] });
          slotUpdate.amount = String(perInvoiceAmount);
        }
        updatedChildSlots.push(slotUpdate);
      };
      const pushNewChildRowWrites = (rn, ym) => {
        const formattedSent = retFmtDate(makeInvDateForPeriodYm(ym));
        const autoRef = retGeneratePlaceholderInvoiceRef({ sendDate: formattedSent, intervalMonths });
        allUpdates.push(
          { range: `Confirmed!A${rn}`, values: [[sanitizeFormulaInput(String(client || ""))]] },
          { range: `Confirmed!B${rn}`, values: [[sanitizeFormulaInput(String(jobName || ""))]] },
          { range: `Confirmed!AI${rn}`, values: [[sanitizeFormulaInput(String(vat || ""))]] },
          { range: `Confirmed!AP${rn}`, values: [[perInvoiceAmount]] },
          { range: `Confirmed!AQ${rn}`, values: [[autoRef]] },
          { range: `Confirmed!AS${rn}`, values: [[defaultDaysToPay]] },
          { range: `Confirmed!AR${rn}`, values: [[formattedSent]] }
        );
        addedChildRows.push(
          buildRetainerUiChildRow_({
            rowNum: rn,
            client,
            jobName,
            vat,
            isJobCosting,
            amount: perInvoiceAmount,
            sentDate: formattedSent,
            daysToPay: defaultDaysToPay,
            ref: autoRef,
          })
        );
      };

      const keptLeading = leadingPlaceholders.slice(Math.max(0, L_have - L_want));
      for (let i = 0; i < keptLeading.length; i++) {
        const rn = keptLeading[i].rowNum + rowShiftAfterLeading;
        pushPlaceholderRowUpdate(rn, keptLeading[i].row, leadingPeriods[i]);
      }
      for (let m = L_have; m < L_want; m++) {
        const rn = parentRowNum + m + 1;
        pushNewChildRowWrites(rn, leadingPeriods[m]);
      }
      for (let i = 0; i < middlePeriods.length; i++) {
        const cr = middlePlaceholders[i];
        const rn = cr.rowNum + rowShiftAfterLeading;
        pushPlaceholderRowUpdate(rn, cr.row, middlePeriods[i]);
      }
      const keptTrailCount = Math.min(T_want, T_have);
      for (let i = 0; i < keptTrailCount; i++) {
        const cr = trailingPlaceholders[i];
        const rn = cr.rowNum + rowShiftAfterLeading;
        pushPlaceholderRowUpdate(rn, cr.row, trailingPeriods[i]);
      }
      for (let m = T_have; m < T_want; m++) {
        const rn = insertAfterTrail + 1 + (m - T_have);
        pushNewChildRowWrites(rn, trailingPeriods[m]);
      }

      allUpdates.push({ range: `Confirmed!${startDateCol}${parentRowNum}`, values: [[sanitizeFormulaInput(formattedNewStart)]] });
      if (shouldWriteEndCol) {
        allUpdates.push({ range: `Confirmed!${endDateCol}${parentRowNum}`, values: [[sanitizeFormulaInput(formattedFinalEnd)]] });
      }
      if (hasExplicitAmount) {
        allUpdates.push({ range: `Confirmed!${revCol}${parentRowNum}`, values: [[revenue]] });
      }
      if (restoreDataAll.length > 0) {
        allUpdates.push(...restoreDataAll);
      }

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: allUpdates },
      });

      let tenantClient = clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId);
      }
      const endClient = client || "";
      const jobIdentifier = endClient ? `"${endClient} - ${jobName}"` : `"${jobName}"`;

      logPmaActivity(sheets, {
        automationCommanderSheetId: automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Start Date Changed",
        summary: `Changed start date for ${jobIdentifier} to ${formattedNewStart}`,
        details: { jobName, newStartDate: formattedNewStart, newEndDate: formattedFinalEnd, newMonthlyAmount, endClient, clientName: tenantClient },
      }).catch(e => console.error("PMA log failed:", e));

      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);

      return {
        success: true,
        trimmed: Math.max(0, L_have - L_want) + Math.max(0, T_have - T_want),
        grown: Math.max(0, L_want - L_have) + Math.max(0, T_want - T_have),
        trimmedRowNums,
        addedChildRows,
        updatedChildSlots,
        shiftedExistingRows,
      };
    }

    if (targetCount < currentCount) {
      // Need to trim excess rows from the end of childRows
      const toTrim = childRows.slice(targetCount);
      const blockedRow = toTrim.find((cr) => retRowHasRealData(cr.row));
      if (blockedRow) {
        return {
          success: false,
          blocked: true,
          error: isAdmin
            ? `Cannot change start date - row ${blockedRow.rowNum} already has a real invoice or expense recorded.`
            : "Cannot shorten this retainer because a billing period already has an invoice or expense recorded.",
        };
      }
      const groupTrimCounts = new Map();
      for (const cr of toTrim) {
        const rowIdx0 = cr.rowNum - 1;
        const coveringGroup = rowGroups.find(g => g.range?.startIndex <= rowIdx0 && g.range?.endIndex > rowIdx0);
        if (!coveringGroup) continue;
        const alreadyCounted = groupTrimCounts.get(coveringGroup) || 0;
        if (rowIdx0 === coveringGroup.range.endIndex - 1 - alreadyCounted) {
          groupTrimCounts.set(coveringGroup, alreadyCounted + 1);
        }
      }

      const trimRowNums = toTrim.map(cr => cr.rowNum).sort((a, b) => a - b);
      trimmedRowNums = trimRowNums;
      const trimSet = new Set(trimRowNums);
      let trueLastRow = 0;
      for (let r = rows.length - 1; r >= 0; r--) {
        if (trimSet.has(r + 1)) continue;
        const row = rows[r] || [];
        const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
        const hasRech = Math.abs(retParseMoney(row[17])) > 0.001;
        const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
        const z3 = row.slice(41, 62).some(c => c !== "" && c != null);
        const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
        if (z1 || z2 || z3 || z4 || hasRech) { trueLastRow = r + 1; break; }
      }

      const blockStartIdx0 = trimRowNums[0] - 1;
      const blockEndIdx0 = trimRowNums[trimRowNums.length - 1];
      const trimLen = blockEndIdx0 - blockStartIdx0;

      // 1. Execute ALL structural operations (group adjustment + unhide + moveDimension) FIRST
      const requests = [];
      for (const [group, trimCount] of groupTrimCounts.entries()) {
        const groupSize = group.range.endIndex - group.range.startIndex;
        requests.push({ deleteDimensionGroup: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: group.range.endIndex } } });
        if (trimCount < groupSize) {
          const newEnd = group.range.endIndex - trimCount;
          requests.push({
            addDimensionGroup: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: newEnd },
            },
          });
          if (group.collapsed) {
            requests.push(
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: newEnd },
                    depth: group.depth || 1,
                    collapsed: true,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: newEnd },
                  properties: { hiddenByUser: true },
                  fields: "hiddenByUser",
                },
              }
            );
          } else {
            requests.push({
              updateDimensionProperties: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: newEnd },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
        } else {
          requests.push({
            updateDimensionProperties: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: group.range.startIndex, endIndex: group.range.endIndex },
              properties: { hiddenByUser: false },
              fields: "hiddenByUser",
            },
          });
        }
      }
      // Ensure trimmed rows are unhidden before moving them to the bottom pool
      requests.push({
        updateDimensionProperties: {
          range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: blockStartIdx0, endIndex: blockEndIdx0 },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
      const movedToEnd = blockStartIdx0 <= trueLastRow;
      const destIdx0 = trueLastRow + trimLen;
      if (movedToEnd) {
        if (destIdx0 > currentMaxRows) {
          requests.push({
            insertDimension: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: destIdx0 + 5 },
              inheritFromBefore: true,
            },
          });
          currentMaxRows = destIdx0 + 5;
        }
        requests.push({
          moveDimension: {
            source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: blockStartIdx0, endIndex: blockEndIdx0 },
            destinationIndex: destIdx0,
          },
        });
      }
      if (requests.length > 0) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests },
          _skipFormulaRecompute: true,
        });
      }

      // 2. Clear the trimmed rows (at their post-move positions) and update kept child & parent rows SECOND
      const clearRowNums = movedToEnd
        ? Array.from({ length: trimLen }, (_, i) => trueLastRow + 1 + i)
        : trimRowNums;
      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: "Confirmed",
        rowNums: clearRowNums,
        isJobCosting,
        includeCopiedCol: false,
      });
      await sheets.spreadsheets.values.batchClear({
        spreadsheetId: sheetIdClean,
        requestBody: { ranges: clearRanges },
        _skipFormulaRecompute: true,
      });

      // Consolidate restoreData + child updates + parent updates into ONE batchUpdate
      const allUpdates = [];
      for (let i = 0; i < targetCount; i++) {
        const rn = childRows[i].rowNum;
        const formattedSent = retFmtDate(newRowDates[i]);
        allUpdates.push(
          { range: `Confirmed!AR${rn}`, values: [[formattedSent]] },
          { range: `Confirmed!AP${rn}`, values: [[perInvoiceAmount]] }
        );
        updatedChildSlots.push({ rowNum: rn, slotNum: 1, amount: String(perInvoiceAmount), sentDate: formattedSent });
      }
      allUpdates.push({ range: `Confirmed!${startDateCol}${parentRowNum}`, values: [[sanitizeFormulaInput(formattedNewStart)]] });
      if (shouldWriteEndCol) {
        allUpdates.push({ range: `Confirmed!${endDateCol}${parentRowNum}`, values: [[sanitizeFormulaInput(formattedFinalEnd)]] });
      }
      if (hasExplicitAmount) {
        allUpdates.push({ range: `Confirmed!${revCol}${parentRowNum}`, values: [[revenue]] });
      }
      if (restoreData.length > 0) {
        allUpdates.push(...restoreData);
      }
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: allUpdates },
      });

    } else if (targetCount > currentCount) {
      // Need to add extra child rows
      const rowsNeeded = targetCount - currentCount;
      const insertAfterRowNum = childRows.length > 0 ? childRows[childRows.length - 1].rowNum : parentRowNum;

      let trueLastRow = await retFindTrueLastRow(null, null, rows);

      const structuralRequests = [];
      if ((currentMaxRows - (trueLastRow + 1)) < rowsNeeded) {
        const toAdd = rowsNeeded - (currentMaxRows - (trueLastRow + 1)) + 5;
        structuralRequests.push({
          insertDimension: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + toAdd }, inheritFromBefore: true },
        });
        currentMaxRows += toAdd;
      }

      if (trueLastRow > insertAfterRowNum) {
        structuralRequests.push({
          moveDimension: {
            source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: trueLastRow, endIndex: trueLastRow + rowsNeeded },
            destinationIndex: insertAfterRowNum,
          },
        });
      }

      if (structuralRequests.length > 0) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: { requests: structuralRequests },
          _skipFormulaRecompute: true,
        });
      }

      // Update row grouping using rowGroups from the initial parallel fetch BEFORE writing cell data
      try {
        const anchorIdx0 = insertAfterRowNum - 1;
        const coveringGroup = rowGroups.find(g => g.range?.startIndex <= anchorIdx0 && g.range?.endIndex > anchorIdx0);
        const newRangeEnd = insertAfterRowNum + rowsNeeded;
        if (coveringGroup) {
          /** @type {any[]} */
          const groupReqs = [
            { deleteDimensionGroup: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: coveringGroup.range.endIndex } } },
            { addDimensionGroup: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: newRangeEnd } } },
          ];
          if (coveringGroup.collapsed) {
            groupReqs.push(
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: newRangeEnd },
                    depth: coveringGroup.depth || 1,
                    collapsed: true,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: newRangeEnd },
                  properties: { hiddenByUser: true },
                  fields: "hiddenByUser",
                },
              }
            );
          } else {
            groupReqs.push({
              updateDimensionProperties: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: newRangeEnd },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: { requests: groupReqs },
            _skipFormulaRecompute: true,
          });
        } else {
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: {
              requests: [
                {
                  addDimensionGroup: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: insertAfterRowNum, endIndex: newRangeEnd } },
                },
                {
                  updateDimensionGroup: {
                    dimensionGroup: {
                      range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: insertAfterRowNum, endIndex: newRangeEnd },
                      depth: 1,
                      collapsed: true,
                    },
                    fields: "collapsed",
                  },
                },
                {
                  updateDimensionProperties: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: insertAfterRowNum, endIndex: newRangeEnd },
                    properties: { hiddenByUser: true },
                    fields: "hiddenByUser",
                  },
                },
              ]
            },
            _skipFormulaRecompute: true,
          });
        }
      } catch (groupErr) {
        console.log(`  ⚠ Row grouping for grown retainer rows failed:`, groupErr.message);
      }

      // Consolidate child updates AND parent updates into ONE batchUpdate
      const allUpdates = [];
      for (let i = 0; i < currentCount; i++) {
        const rn = childRows[i].rowNum;
        const formattedSent = retFmtDate(newRowDates[i]);
        allUpdates.push(
          { range: `Confirmed!AR${rn}`, values: [[formattedSent]] },
          { range: `Confirmed!AP${rn}`, values: [[perInvoiceAmount]] }
        );
        updatedChildSlots.push({ rowNum: rn, slotNum: 1, amount: String(perInvoiceAmount), sentDate: formattedSent });
      }
      for (let m = 0; m < rowsNeeded; m++) {
        const rn = insertAfterRowNum + 1 + m;
        const dateIdx = currentCount + m;
        const formattedSent = retFmtDate(newRowDates[dateIdx]);
        const autoRef = retGeneratePlaceholderInvoiceRef({ sendDate: formattedSent, intervalMonths });
        allUpdates.push(
          { range: `Confirmed!A${rn}`, values: [[sanitizeFormulaInput(String(client || ""))]] },
          { range: `Confirmed!B${rn}`, values: [[sanitizeFormulaInput(String(jobName || ""))]] },
          { range: `Confirmed!AI${rn}`, values: [[sanitizeFormulaInput(String(vat || ""))]] },
          { range: `Confirmed!AP${rn}`, values: [[perInvoiceAmount]] },
          { range: `Confirmed!AQ${rn}`, values: [[autoRef]] },
          { range: `Confirmed!AS${rn}`, values: [[defaultDaysToPay]] },
          { range: `Confirmed!AR${rn}`, values: [[formattedSent]] }
        );
        addedChildRows.push(
          buildRetainerUiChildRow_({
            rowNum: rn,
            client,
            jobName,
            vat,
            isJobCosting,
            amount: perInvoiceAmount,
            sentDate: formattedSent,
            daysToPay: defaultDaysToPay,
            ref: autoRef,
          })
        );
      }
      allUpdates.push({ range: `Confirmed!${startDateCol}${parentRowNum}`, values: [[sanitizeFormulaInput(formattedNewStart)]] });
      if (shouldWriteEndCol) {
        allUpdates.push({ range: `Confirmed!${endDateCol}${parentRowNum}`, values: [[sanitizeFormulaInput(formattedFinalEnd)]] });
      }
      if (hasExplicitAmount) {
        allUpdates.push({ range: `Confirmed!${revCol}${parentRowNum}`, values: [[revenue]] });
      }

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: allUpdates },
      });

    } else {
      // Exactly same number of rows: update dates & amounts in place
      const allUpdates = [];
      for (let i = 0; i < targetCount; i++) {
        const rn = childRows[i].rowNum;
        const formattedSent = retFmtDate(newRowDates[i]);
        allUpdates.push(
          { range: `Confirmed!AR${rn}`, values: [[formattedSent]] },
          { range: `Confirmed!AP${rn}`, values: [[perInvoiceAmount]] }
        );
        updatedChildSlots.push({ rowNum: rn, slotNum: 1, amount: String(perInvoiceAmount), sentDate: formattedSent });
      }
      allUpdates.push({ range: `Confirmed!${startDateCol}${parentRowNum}`, values: [[sanitizeFormulaInput(formattedNewStart)]] });
      if (shouldWriteEndCol) {
        allUpdates.push({ range: `Confirmed!${endDateCol}${parentRowNum}`, values: [[sanitizeFormulaInput(formattedFinalEnd)]] });
      }
      if (hasExplicitAmount) {
        allUpdates.push({ range: `Confirmed!${revCol}${parentRowNum}`, values: [[revenue]] });
      }
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: allUpdates },
      });
    }

    let tenantClient = clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId);
    }
    const endClient = client || "";
    const jobIdentifier = endClient ? `"${endClient} - ${jobName}"` : `"${jobName}"`;

    logPmaActivity(sheets, {
      automationCommanderSheetId: automationCommanderSheetId,
      clientName: tenantClient,
      category: "RETAINER",
      action: "Retainer Start Date Changed",
      summary: `Changed start date for ${jobIdentifier} to ${formattedNewStart}`,
      details: { jobName, newStartDate: formattedNewStart, newEndDate: formattedFinalEnd, newMonthlyAmount, endClient, clientName: tenantClient }
    }).catch(e => console.error("PMA log failed:", e));

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers", "cash"]);

    return {
      success: true,
      trimmed: Math.max(0, currentCount - targetCount),
      grown: Math.max(0, targetCount - currentCount),
      trimmedRowNums,
      addedChildRows,
      updatedChildSlots,
      shiftedExistingRows,
    };
  } catch (err) {
    console.error("❌ executeChangeRetainerStartDate error:", err);
    return { success: false, error: err.message };
  }
}

export async function handleChangeRetainerStartDate(req, res, sheets) {
  const isAdmin = Boolean(!req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"));
  try {
    /** @type {any} */
    const result = await executeChangeRetainerStartDate(sheets, {
      ...req.body,
      isAdmin,
      sessionUser: req._liveSessionUser || null,
      bookingOptions: req.body?.bookingOptions || null,
      automationCommanderSheetId: req.body.automationCommanderSheetId
    });
    if (!result.success && !result.blocked) {
      return res.status(400).json({
        ...result,
        error: isAdmin ? result.error : sanitizeSpreadsheetTerms(result.error || "Failed changing retainer start date."),
      });
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error("❌ change_retainer_start_date error:", err);
    return res.status(500).json({ success: false, error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed changing retainer start date.") });
  }
}

/**
 * Evaluates whether "Change send dates" moved the overdue retainer send date(s) strictly into the future.
 */
export function evaluateRetainerSendDatesMovedIntoFuture(updatedSlotsMeta, expectedByDate, todayDate = new Date()) {
  if (!Array.isArray(updatedSlotsMeta) || updatedSlotsMeta.length === 0) {
    return { movedIntoFuture: false, updatedExpectedDate: null };
  }
  const todayStart = new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate());
  const todayMs = todayStart.getTime();
  const expDate = expectedByDate ? retParseSheetDate(expectedByDate) : null;

  if (expDate) {
    const expY = expDate.getFullYear();
    const expM = expDate.getMonth();
    const expD = expDate.getDate();

    const matched =
      updatedSlotsMeta.find(
        (s) =>
          s.prevDate &&
          s.prevDate.getFullYear() === expY &&
          s.prevDate.getMonth() === expM &&
          s.prevDate.getDate() === expD
      ) ||
      updatedSlotsMeta.find(
        (s) => s.prevDate && s.prevDate.getFullYear() === expY && s.prevDate.getMonth() === expM
      ) ||
      updatedSlotsMeta.find(
        (s) => s.newDate && s.newDate.getFullYear() === expY && s.newDate.getMonth() === expM
      );

    if (matched) {
      return {
        movedIntoFuture: matched.newDate.getTime() > todayMs,
        updatedExpectedDate: matched.formattedDate || null,
      };
    }
  }

  const overduePrevSlots = updatedSlotsMeta.filter((s) => {
    if (!s.prevDate) return false;
    const prevStart = new Date(s.prevDate.getFullYear(), s.prevDate.getMonth(), s.prevDate.getDate());
    return prevStart.getTime() <= todayMs;
  });
  const targetSlots = overduePrevSlots.length > 0 ? overduePrevSlots : updatedSlotsMeta;

  return {
    movedIntoFuture: targetSlots.length > 0 && targetSlots.every((s) => s.newDate.getTime() > todayMs),
    updatedExpectedDate: targetSlots[0]?.formattedDate || null,
  };
}

export async function handleChangeRetainerSendDates(req, res, sheets) {
  let { clientSheetId, masterSheetId, client, clientName, jobName, parentRowNum, newSendDay, applyTo = "placeholders", expectedByDate, jobUuid, retainerSeriesId, retainerPeriodId } = req.body;
  if (!clientSheetId || (!jobUuid && !retainerSeriesId && !retainerPeriodId && (!jobName || !parentRowNum)) || newSendDay === undefined || newSendDay === null) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }

  const parsedDay = newSendDay === "end" ? "end" : parseInt(newSendDay, 10);
  if (parsedDay !== "end" && (isNaN(parsedDay) || parsedDay < 1 || parsedDay > 31)) {
    return res.status(400).json({ success: false, error: "Invalid newSendDay: must be between 1 and 31 or 'end'" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directSend = await changeRetainerSendDatesDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: masterSheetId || "",
      client: client || "",
      clientName: clientName || "",
      jobName: jobName || "",
      parentRowNum,
      newSendDay,
      applyTo,
      expectedByDate,
      jobUuid: jobUuid || null,
      retainerSeriesId: retainerSeriesId || null,
      retainerPeriodId: retainerPeriodId || null,
    });
    if (directSend?.handled) {
      if (!directSend.success) {
        return res.status(directSend.statusCode || 400).json({ success: false, error: directSend.error || "Failed changing retainer send dates" });
      }
      const tenantClient = directSend.clientName || clientName || "";
      const endClient = directSend.resolvedClient || client || "";
      const effJobName = directSend.resolvedJobName || jobName || "";
      const jobIdentifier = endClient ? `"${endClient} - ${effJobName}"` : `"${effJobName}"`;
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Send Dates Changed",
        summary: `Changed expected retainer invoice send dates for ${jobIdentifier} to day ${newSendDay} (${directSend.updatedCount} rows updated)`,
        details: {
          jobName: effJobName,
          endClient,
          clientName: tenantClient,
          newSendDay,
          applyTo,
          updatedCount: directSend.updatedCount,
          movedIntoFuture: directSend.movedIntoFuture,
          updatedExpectedDate: directSend.updatedExpectedDate,
        },
      }).catch(e => console.error("PMA log failed:", e));
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId || directSend.masterSheetId, ["jobs", "invoices", "retainers"], tenantClient);
      return res.status(200).json({
        success: true,
        updatedCount: directSend.updatedCount,
        slotUpdates: directSend.slotUpdates || [],
        movedIntoFuture: directSend.movedIntoFuture,
        updatedExpectedDate: directSend.updatedExpectedDate,
      });
    }
    if (jobUuid || retainerSeriesId || retainerPeriodId) {
      const anchor = await resolveRetainerAnchor_(sheetIdClean, {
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
    if (!jobName || !parentRowNum) {
      return res.status(400).json({ success: false, error: "Missing required fields" });
    }
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Confirmed!A1:BJ5000",
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const rows = resp.data.values || [];
    const resolvedParent = resolveRetainerParentRow_(rows, parentRowNum, client, jobName);
    if (!resolvedParent) {
      return res.status(400).json({ success: false, error: "Could not find retainer job on Confirmed tab" });
    }
    parentRowNum = resolvedParent.rowNum;
    client = resolvedParent.resolvedClient;
    jobName = resolvedParent.resolvedJobName;
    const parentRow = resolvedParent.row;

    const childRows = [];
    let cj = parentRowNum;
    while (cj < rows.length) {
      const next = rows[cj] || [];
      if (String(next[0] || "").trim() === client && String(next[1] || "").trim() === jobName &&
        !String(next[32] ?? "").trim() && !String(next[17] ?? "").trim() && !String(next[37] ?? "").trim()) {
        childRows.push({ rowNum: cj + 1, row: next });
        cj++;
      } else break;
    }

    const childDates = childRows.map(cr => retParseSheetDate(cr.row[43])).filter(Boolean);
    const parentInvDate = retParseSheetDate(parentRow[43]);
    const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
    const intervalMonths = retDetectIntervalMonths(allInvoiceDates, parentRow[35]) || 1;

    const jobStartDateForOffset = retParseSheetDate(parentRow[37]);
    const invoiceTimingOffset = retDetectInvoiceTimingOffset_(allInvoiceDates, jobStartDateForOffset, intervalMonths);
    const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : (invoiceTimingOffset === "after" ? -1 : 0);

    // Anchor calculation to reconstruct true scheduled month for child rows
    let anchorChildIdx = -1;
    let anchorMonthVal = null;
    for (let k = 0; k < childRows.length; k++) {
      const d = retParseSheetDate(childRows[k].row[43]);
      const ref = String(childRows[k].row[42] ?? "").trim();
      const st = String(childRows[k].row[45] ?? "").trim();
      const stLow = st.toLowerCase();
      if (d && ((ref && !isPlaceholderInvoice(ref, st)) || stLow.includes("sent") || stLow.includes("paid"))) {
        anchorChildIdx = k;
        anchorMonthVal = d.getFullYear() * 12 + d.getMonth();
        break;
      }
    }
    if (anchorChildIdx === -1 && jobStartDateForOffset && childRows.length > 0) {
      anchorChildIdx = 0;
      anchorMonthVal = jobStartDateForOffset.getFullYear() * 12 + jobStartDateForOffset.getMonth() - timingMonthAdjust;
    }

    const batchData = [];
    const slotUpdates = [];
    const updatedSlotsMeta = [];
    const rowsToProcess = childRows.length > 0 ? childRows : [{ rowNum: parentRowNum, row: parentRow }];

    for (let i = 0; i < rowsToProcess.length; i++) {
      const item = rowsToProcess[i];
      const rNum = item.rowNum;
      const rowArr = item.row;
      const ref1 = String(rowArr[42] ?? "").trim();
      const st1 = String(rowArr[45] ?? "").trim();
      const st1Low = st1.toLowerCase();
      const isPlaceholder = (!ref1 || isPlaceholderInvoice(ref1, st1)) && !st1Low.includes("sent") && !st1Low.includes("paid");

      if (applyTo === "placeholders" && !isPlaceholder) {
        continue;
      }

      const prevDate = retParseSheetDate(rowArr[43]);

      // Determine month and year for this slot
      let slotYear, slotMonth0;
      if (anchorChildIdx !== -1 && anchorMonthVal !== null && childRows.length > 0) {
        const childK = i;
        const schedMonthVal = anchorMonthVal + (childK - anchorChildIdx) * intervalMonths;
        slotYear = Math.floor(schedMonthVal / 12);
        slotMonth0 = ((schedMonthVal % 12) + 12) % 12;
      } else {
        const rawDate = prevDate;
        if (rawDate) {
          slotYear = rawDate.getFullYear();
          slotMonth0 = rawDate.getMonth();
        } else if (jobStartDateForOffset) {
          const mVal = jobStartDateForOffset.getFullYear() * 12 + jobStartDateForOffset.getMonth() + i * intervalMonths;
          slotYear = Math.floor(mVal / 12);
          slotMonth0 = ((mVal % 12) + 12) % 12;
        } else {
          continue;
        }
      }

      const maxDaysInMonth = new Date(slotYear, slotMonth0 + 1, 0).getDate();
      const dayToUse = parsedDay === "end" ? maxDaysInMonth : Math.min(parsedDay, maxDaysInMonth);
      const newDate = new Date(slotYear, slotMonth0, dayToUse);
      const formattedDate = retFmtDate(newDate);

      batchData.push({
        range: `Confirmed!AR${rNum}`,
        values: [[formattedDate]]
      });
      slotUpdates.push({
        rowNum: rNum,
        slotNum: 1,
        sentDate: formattedDate,
      });
      updatedSlotsMeta.push({
        rowNum: rNum,
        prevDate,
        newDate,
        formattedDate,
        isPlaceholder,
      });
    }

    if (batchData.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "USER_ENTERED", data: batchData },
      });
    }

    const { movedIntoFuture, updatedExpectedDate } = evaluateRetainerSendDatesMovedIntoFuture(
      updatedSlotsMeta,
      expectedByDate
    );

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
      action: "Retainer Send Dates Changed",
      summary: `Changed expected retainer invoice send dates for ${jobIdentifier} to day ${newSendDay} (${batchData.length} rows updated)`,
      details: { jobName, endClient, clientName: tenantClient, newSendDay, applyTo, updatedCount: batchData.length, movedIntoFuture, updatedExpectedDate }
    }).catch(e => console.error("PMA log failed:", e));

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, masterSheetId, ["jobs", "invoices", "retainers"]);

    return res.status(200).json({ success: true, updatedCount: batchData.length, slotUpdates, movedIntoFuture, updatedExpectedDate });
  } catch (err) {
    const isAdminSend = Boolean(!req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"));
    console.error("❌ change_retainer_send_dates error:", err);
    return res.status(500).json({ success: false, error: isAdminSend ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed changing retainer send dates.") });
  }
}

export async function handleChangeRetainerMonthlyAmount(req, res, sheets) {
  let {
    clientSheetId, client, clientName, jobName, parentRowNum, changeMonth, changeYear, newMonthlyAmount, newMonthlyDirectCosts,
    changeWholeRetainer, singleMonthOnly = false,
    sourceInvoiceRef, sourceInvoiceSentDate, sourceInvoiceDaysToPay, sourceInvoiceStatus, sourceConfirmedRow,
    jobUuid, retainerSeriesId, retainerPeriodId,
  } = req.body;
  const hasNewAmt =
    newMonthlyAmount !== undefined &&
    newMonthlyAmount !== null &&
    String(newMonthlyAmount).trim() !== "";
  if (!clientSheetId || !hasNewAmt || (!jobUuid && !retainerSeriesId && !retainerPeriodId && (!jobName || !parentRowNum))) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  if (!changeWholeRetainer && (changeMonth === undefined || !changeYear)) {
    return res.status(400).json({ success: false, error: "Missing required fields: changeMonth and changeYear" });
  }
  const callerSession = req._liveSessionUser || req.sessionUser || getSessionUser(req);
  const isAdmin = Boolean(!callerSession?.isReadOnly && (callerSession?.isAdmin || callerSession?.role === "Admin"));
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directAmt = await changeRetainerMonthlyAmountDirect({
      clientSheetId: sheetIdClean, client: client || "", clientName: clientName || "", jobName: jobName || "", parentRowNum,
      changeMonth, changeYear, newMonthlyAmount, newMonthlyDirectCosts, changeWholeRetainer: Boolean(changeWholeRetainer), singleMonthOnly: Boolean(singleMonthOnly),
      sourceInvoiceRef, sourceInvoiceSentDate, sourceInvoiceDaysToPay, sourceInvoiceStatus, sourceConfirmedRow,
      jobUuid: jobUuid || null, retainerSeriesId: retainerSeriesId || null, retainerPeriodId: retainerPeriodId || null,
      isAdmin, sessionUser: callerSession || null, bookingOptions: req.body?.bookingOptions || null,
    });
    if (directAmt?.handled) {
      if (!directAmt.success) {
        const rawErr = directAmt.error || "Failed changing retainer monthly amount";
        return res.status(directAmt.statusCode || 400).json({
          success: false,
          ...(directAmt.blocked ? { blocked: true } : {}),
          error: isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      const tenantClient = directAmt.clientName || clientName || "";
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, directAmt.masterSheetId || null, ["jobs", "invoices", "retainers", "cash"], tenantClient);
      const endClient = client || "";
      const effJobName = jobName || "";
      const jobIdentifier = endClient ? `"${endClient} - ${effJobName}"` : `"${effJobName}"`;
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Monthly Amount Changed",
        summary: `Changed monthly amount for ${jobIdentifier} to £${newMonthlyAmount}`,
        details: { jobName: effJobName, newMonthlyAmount, endClient, clientName: tenantClient, changeMonth, changeYear, changeWholeRetainer: !!changeWholeRetainer },
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({
        success: true,
        ...(directAmt.updatedInPlace
          ? { updatedInPlace: true, rowsUpdated: directAmt.rowsUpdated }
          : {}),
        newParentRowNum: directAmt.newParentRowNum,
        newJobName: directAmt.newJobName,
        relabelledRows: directAmt.relabelledRows,
      });
    }
    if (jobUuid || retainerSeriesId || retainerPeriodId) {
      const anchor = await resolveRetainerAnchor_(sheetIdClean, {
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
    if (!jobName || !parentRowNum) {
      return res.status(400).json({ success: false, error: "Missing required fields" });
    }
    const [resp, formulaResp, metaResp] = await Promise.all([
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "FORMATTED_VALUE",
      }),
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "FORMULA",
      }),
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
      }),
    ]);
    const rows = resp.data.values || [];
    const fRows = formulaResp.data.values || [];
    const resolvedParent = resolveRetainerParentRow_(rows, parentRowNum, client, jobName);
    if (!resolvedParent) {
      return res.status(400).json({ success: false, error: "Row mismatch" });
    }
    parentRowNum = resolvedParent.rowNum;
    client = resolvedParent.resolvedClient;
    jobName = resolvedParent.resolvedJobName;
    const parentRow = resolvedParent.row;

    const oldEndDate = retParseSheetDate(parentRow[38]);
    const startDateObj = retParseSheetDate(parentRow[37]);
    const startMonthVal = startDateObj ? (startDateObj.getFullYear() * 12 + startDateObj.getMonth()) : null;
    const changeMonthVal = (changeYear !== undefined && changeMonth !== undefined) ? (changeYear * 12 + changeMonth) : null;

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

    const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
    const startDateCol = "AL";
    const endDateCol = "AM";
    const revCol = "AG";
    const isWholeRetainerUpdate = !!changeWholeRetainer || (changeMonthVal !== null && startMonthVal !== null && changeMonthVal <= startMonthVal);

    if (isWholeRetainerUpdate) {
      const allRows = [{ rowNum: parentRowNum, row: parentRow }].concat(childRows);
      const blockedRow = allRows.find(r => retRowHasRealData(r.row));
      if (blockedRow) {
        return res.status(400).json({
          success: false,
          error: isAdmin
            ? `Cannot change the whole retainer monthly amount because row ${blockedRow.rowNum} already has a real invoice or expense recorded. Please select a future month to split.`
            : "Cannot change the whole retainer monthly amount because a billing period already has a real invoice or expense recorded. Please select a future month to split.",
        });
      }

      const childDates = childRows.map(cr => retParseSheetDate(cr.row[43])).filter(Boolean);
      const intervalMonths = retDetectIntervalMonths(childDates, parentRow[35]) || 1;
      const parsedAmount = parseMoneyStrict_(newMonthlyAmount);
      const perInvoiceAmount = parsedAmount * intervalMonths;

      const hasDcLeg = newMonthlyDirectCosts !== undefined && newMonthlyDirectCosts !== null && String(newMonthlyDirectCosts).trim() !== "";
      const parsedDcLeg = hasDcLeg ? parseMoneyStrict_(newMonthlyDirectCosts) : NaN;
      const updateData = [
        { range: `Confirmed!${revCol}${parentRowNum}`, values: [[parsedAmount]] },
        ...(hasDcLeg && Number.isFinite(parsedDcLeg) && parsedDcLeg >= 0 ? [{ range: `Confirmed!AH${parentRowNum}`, values: [[parsedDcLeg]] }] : []),
        ...childRows.map((cr) => {
          const rech1 = retParseMoney(cr.row[46]);
          const grossAmt = Math.round((perInvoiceAmount + rech1) * 100) / 100;
          return { range: `Confirmed!AP${cr.rowNum}`, values: [[grossAmt]] };
        }),
      ];

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { valueInputOption: "RAW", data: updateData },
      });

      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, null, ["jobs", "invoices", "retainers", "cash"]);

      return res.status(200).json({
        success: true,
        updatedInPlace: true,
        rowsUpdated: childRows.length + 1,
      });
    }

    const allRows = /** @type {Array<{ rowNum: any, row: any, isParent?: boolean }>} */ ([{ rowNum: parentRowNum, row: parentRow, isParent: true }]).concat(childRows);
    const childDates = childRows.map(cr => retParseSheetDate(cr.row[43])).filter(Boolean);
    const parentInvDate = retParseSheetDate(parentRow[43]);
    const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
    const intervalMonths = retDetectIntervalMonths(allInvoiceDates, parentRow[35]) || 1;

    const jobStartDateForOffset = retParseSheetDate(parentRow[37]);
    const invoiceTimingOffset = retDetectInvoiceTimingOffset_(allInvoiceDates, jobStartDateForOffset, intervalMonths);
    const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : (invoiceTimingOffset === "after" ? -1 : 0);

    // Anchor calculation to reconstruct true scheduled month for child rows whose send dates were
    // rolled forward to subsequent months (e.g. by updateStaleUnsentInvoices)
    let anchorChildIdx = -1;
    let anchorMonthVal = null;
    for (let k = 0; k < childRows.length; k++) {
      const d = retParseSheetDate(childRows[k].row[43]);
      const ref = String(childRows[k].row[42] || "").trim();
      if (d && ref && !isPlaceholderInvoice(ref)) {
        anchorChildIdx = k;
        anchorMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
        break;
      }
    }
    if (anchorChildIdx === -1 && jobStartDateForOffset && childRows.length > 0) {
      anchorChildIdx = 0;
      anchorMonthVal = jobStartDateForOffset.getFullYear() * 12 + jobStartDateForOffset.getMonth() + timingMonthAdjust;
    }

    const datedRows = allRows.map((r, idx) => {
      const rawDate = retParseSheetDate(r.row[43]);
      let rowMonthVal = rawDate ? (rawDate.getFullYear() * 12 + rawDate.getMonth() + timingMonthAdjust) : null;
      if (idx > 0 && anchorChildIdx !== -1 && anchorMonthVal !== null) {
        const childK = idx - 1;
        rowMonthVal = anchorMonthVal + (childK - anchorChildIdx) * intervalMonths;
      }
      return { ...r, invDate: rawDate, rowMonthVal };
    }).filter(r => r.rowMonthVal !== null || r.invDate);

    let matchedRow = null;
    let matchedRowPeriodStartVal = null;
    for (let i = datedRows.length - 1; i >= 0; i--) {
      const rowMonthVal = datedRows[i].rowMonthVal !== null
        ? datedRows[i].rowMonthVal
        : (datedRows[i].invDate.getFullYear() * 12 + datedRows[i].invDate.getMonth() + timingMonthAdjust);
      if (rowMonthVal <= changeMonthVal) { matchedRow = datedRows[i]; matchedRowPeriodStartVal = rowMonthVal; break; }
    }
    if (!matchedRow) return res.status(400).json({ success: false, error: "Could not find a row covering that month" });
    if (matchedRow.isParent) return res.status(400).json({ success: false, error: "Change month falls within parent row" });

    const matchedRowPeriodEndVal = matchedRowPeriodStartVal + intervalMonths - 1;
    if (changeMonthVal > matchedRowPeriodEndVal) {
      return res.status(200).json({ success: false, blocked: true, error: "Requested month doesn't have an invoice row yet." });
    }
    if (intervalMonths > 1 && changeMonthVal !== matchedRowPeriodStartVal) {
      return res.status(200).json({ success: false, blocked: true, error: "Change falls in the middle of an invoicing period." });
    }

    const confirmedSheet = (metaResp.data.sheets || []).find(s => s.properties.title === "Confirmed");
    if (!confirmedSheet) {
      return res.status(400).json({ success: false, error: "Confirmed tab not found" });
    }
    const gridSheetId = confirmedSheet.properties.sheetId;
    let currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
    const currentRowGroups = confirmedSheet.rowGroups || [];

    let trueLastRow = await retFindTrueLastRow(null, null, rows);
    const newParentDestIdx0 = matchedRow.rowNum - 1;
    const newParentRowNum = matchedRow.rowNum;
    const relabelStartRow = matchedRow.rowNum + 1;
    const relabelRows = childRows.filter(cr => cr.rowNum >= matchedRow.rowNum).map(cr => cr.rowNum + 1);

    // 1. Perform ALL structural & grouping changes FIRST (before any cell value writes trigger formula recalculation)
    const structuralRequests = [];
    if ((currentMaxRows - (trueLastRow + 1)) < 1) {
      structuralRequests.push({
        insertDimension: { range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + 5 }, inheritFromBefore: true },
      });
      currentMaxRows += 5;
    }

    const newGroupStart = relabelRows.length > 0 ? relabelRows[0] : null;
    const newGroupEnd = relabelRows.length > 0 ? relabelRows[relabelRows.length - 1] : null;
    const addRequestsAfterMove = [];

    if (newGroupStart !== null) {
      const oldFirstChildRowNum = childRows.length > 0 ? childRows[0].rowNum : parentRowNum;
      const scanStartIdx0 = oldFirstChildRowNum - 1;
      const scanEndIdx0 = (childRows.length > 0 ? childRows[childRows.length - 1].rowNum : parentRowNum);
      const overlappingGroups = currentRowGroups.filter(g =>
        g.range && g.range.startIndex < scanEndIdx0 && g.range.endIndex > scanStartIdx0
      );
      const shouldCollapseSplitGroups = overlappingGroups.length === 0 || overlappingGroups.some(g => g.collapsed);

      for (const g of overlappingGroups) {
        const spansSplitPoint = g.range.startIndex < (newParentRowNum - 1) && g.range.endIndex >= (newParentRowNum - 1);
        if (!spansSplitPoint) continue;
        structuralRequests.push({
          deleteDimensionGroup: {
            range: {
              sheetId: gridSheetId, dimension: "ROWS",
              startIndex: g.range.startIndex, endIndex: g.range.endIndex,
            }
          }
        });
        const keepEnd = Math.min(g.range.endIndex, newParentRowNum - 1);
        if (keepEnd > g.range.startIndex) {
          addRequestsAfterMove.push({
            addDimensionGroup: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: g.range.startIndex, endIndex: keepEnd }
            }
          });
          if (shouldCollapseSplitGroups) {
            addRequestsAfterMove.push(
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: g.range.startIndex, endIndex: keepEnd },
                    depth: g.depth || 1,
                    collapsed: true,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: g.range.startIndex, endIndex: keepEnd },
                  properties: { hiddenByUser: true },
                  fields: "hiddenByUser",
                },
              }
            );
          } else {
            addRequestsAfterMove.push({
              updateDimensionProperties: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: g.range.startIndex, endIndex: keepEnd },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
        }
      }
      addRequestsAfterMove.push({
        addDimensionGroup: {
          range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: newGroupStart - 1, endIndex: newGroupEnd }
        }
      });
      if (shouldCollapseSplitGroups) {
        addRequestsAfterMove.push(
          {
            updateDimensionGroup: {
              dimensionGroup: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: newGroupStart - 1, endIndex: newGroupEnd },
                depth: 1,
                collapsed: true,
              },
              fields: "collapsed",
            },
          },
          {
            updateDimensionProperties: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: newGroupStart - 1, endIndex: newGroupEnd },
              properties: { hiddenByUser: true },
              fields: "hiddenByUser",
            },
          }
        );
      } else {
        addRequestsAfterMove.push({
          updateDimensionProperties: {
            range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: newGroupStart - 1, endIndex: newGroupEnd },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        });
      }
    }

    // Ensure the new parent row moved from the bottom pool is visible
    addRequestsAfterMove.push({
      updateDimensionProperties: {
        range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: newParentDestIdx0, endIndex: newParentDestIdx0 + 1 },
        properties: { hiddenByUser: false },
        fields: "hiddenByUser",
      },
    });

    if (trueLastRow > newParentDestIdx0) {
      structuralRequests.push({
        moveDimension: {
          source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: trueLastRow, endIndex: trueLastRow + 1 },
          destinationIndex: newParentDestIdx0,
        },
      });
    }
    structuralRequests.push(...addRequestsAfterMove);

    if (structuralRequests.length > 0) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: { requests: structuralRequests },
        _skipFormulaRecompute: true,
      });
    }

    // 2. Consolidate ALL cell value updates into a SINGLE batchUpdate call
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const changeMonthLabel = `${months[changeMonth]} ${changeYear}`;
    const suffixPattern = /\s*\(\w{3} \d{4}-\)\s*$/;
    const baseJobName = jobName.replace(suffixPattern, "").trim();
    const newJobName = `${baseJobName} (${changeMonthLabel}-)`;

    const oldJobNewEndDate = new Date(changeYear, changeMonth, 0);
    const newJobStartDate = new Date(changeYear, changeMonth, 1);

    const copiedAE = parentRow.slice(0, 5);
    const copiedAGtoAM = parentRow.slice(32, 39);

    /** @type {any[]} */
    const allWriteData = [
      { range: `Confirmed!${endDateCol}${parentRowNum}`, values: [[retFmtDate(oldJobNewEndDate)]] },
    ];

    for (let i = 0; i < copiedAE.length; i++) {
      const colLetter = ["A", "B", "C", "D", "E"][i];
      const val = (colLetter === "B") ? newJobName : (copiedAE[i] !== undefined ? copiedAE[i] : "");
      allWriteData.push({ range: `Confirmed!${colLetter}${newParentRowNum}`, values: [[sanitizeFormulaInput(String(val))]] });
    }
    const agToAmCols = ["AG", "AH", "AI", "AJ", "AK", "AL", "AM"];
    const parsedAmount = parseMoneyStrict_(newMonthlyAmount);
    const hasDcSplit = newMonthlyDirectCosts !== undefined && newMonthlyDirectCosts !== null && String(newMonthlyDirectCosts).trim() !== "";
    const parsedDcSplit = hasDcSplit ? parseMoneyStrict_(newMonthlyDirectCosts) : NaN;
    const dirCostVal = hasDcSplit && Number.isFinite(parsedDcSplit) && parsedDcSplit >= 0 ? Math.round(parsedDcSplit * 100) / 100 : retParseMoney(copiedAGtoAM[1]);
    if (isJobCosting) {
      const newEndVal = oldEndDate ? retFmtDate(oldEndDate) : sanitizeFormulaInput(String(copiedAGtoAM[6] || ""));
      allWriteData.push(
        { range: `Confirmed!AG${newParentRowNum}`, values: [[parsedAmount]] },
        { range: `Confirmed!AI${newParentRowNum}`, values: [[sanitizeFormulaInput(String(copiedAGtoAM[2] ?? ""))]] },
        { range: `Confirmed!AJ${newParentRowNum}`, values: [[sanitizeFormulaInput(String(copiedAGtoAM[3] ?? ""))]] },
        { range: `Confirmed!AK${newParentRowNum}`, values: [[sanitizeFormulaInput(String(copiedAGtoAM[4] ?? ""))]] },
        { range: `Confirmed!AL${newParentRowNum}`, values: [[retFmtDate(newJobStartDate)]] },
        { range: `Confirmed!AM${newParentRowNum}`, values: [[newEndVal]] },
      );
      if (dirCostVal > 0) allWriteData.push({ range: `Confirmed!K${newParentRowNum}`, values: [[dirCostVal]] });
      const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newParentRowNum, { hasExplicitContractorCosts: dirCostVal > 0 });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) allWriteData.push({ range: `Confirmed!${fCol}${newParentRowNum}`, values: [[fStr]] });
    } else {
      for (let i = 0; i < agToAmCols.length; i++) {
        const colLetter = agToAmCols[i];
        let val = copiedAGtoAM[i] !== undefined ? copiedAGtoAM[i] : "";
        if (colLetter === "AG") val = parsedAmount;
        else if (colLetter === "AH") val = dirCostVal;
        else if (colLetter === "AL") val = retFmtDate(newJobStartDate);
        else if (colLetter === "AM") val = oldEndDate ? retFmtDate(oldEndDate) : sanitizeFormulaInput(String(copiedAGtoAM[i] || ""));
        else val = formatTextForSheetUserEntered(String(val));
        allWriteData.push({ range: `Confirmed!${colLetter}${newParentRowNum}`, values: [[val]] });
      }
    }

    const newPerInvoiceAmount = parsedAmount * (intervalMonths || 1);
    for (const rn of relabelRows) {
      allWriteData.push({ range: `Confirmed!B${rn}`, values: [[formatTextForSheetUserEntered(newJobName)]] });
      const srcOrigRow = rows[rn - 2] || [];
      const srcOrigF = fRows[rn - 2] || [];
      const srcApF = String(srcOrigF[41] ?? "").trim().startsWith("=");
      const srcRef1 = String(srcOrigRow[42] ?? "").trim();
      const srcSt1 = String(srcOrigRow[45] ?? "").trim();
      const srcSt1Low = srcSt1.toLowerCase();
      const srcIsReal = (!isPlaceholderInvoice(srcRef1, srcSt1) && srcRef1) || srcSt1Low.includes("sent") || srcSt1Low.includes("paid");
      if (!srcApF && !srcIsReal) {
        const effRech = retParseMoney(srcOrigRow[46]);
        allWriteData.push({ range: `Confirmed!AP${rn}`, values: [[Math.round((newPerInvoiceAmount + effRech) * 100) / 100]] });
      }
    }

    if (sourceInvoiceRef || sourceInvoiceSentDate) {
      allWriteData.push({ range: `Confirmed!AQ${relabelStartRow}`, values: [[formatInvoiceRefForSheet(String(sourceInvoiceRef || ""))]] });
      const parsedDaysToPay = parseInt(String(sourceInvoiceDaysToPay || "").replace(/[^\d.-]/g, ""), 10);
      allWriteData.push({ range: `Confirmed!AS${relabelStartRow}`, values: [[!isNaN(parsedDaysToPay) && parsedDaysToPay > 0 ? parsedDaysToPay : 30]] });
      allWriteData.push({ range: `Confirmed!AT${relabelStartRow}`, values: [[formatTextForSheetUserEntered(String(sourceInvoiceStatus || ""))]] });
      if (sourceInvoiceSentDate) {
        const parsedSourceSent = retParseSheetDate(sourceInvoiceSentDate);
        if (parsedSourceSent) allWriteData.push({ range: `Confirmed!AR${relabelStartRow}`, values: [[retFmtDate(parsedSourceSent)]] });
      }
    }

    const clearRanges = [];
    const restoreAfterClear = [];
    if (sourceConfirmedRow) {
      const srcRowNumOriginal = parseInt(sourceConfirmedRow, 10);
      if (srcRowNumOriginal && srcRowNumOriginal > 0) {
        const srcParentRowOriginal = rows[srcRowNumOriginal - 1] || [];
        const srcClient = String(srcParentRowOriginal[0] || "").trim();
        const srcJobName = String(srcParentRowOriginal[1] || "").trim();
        const srcRowsToClearOriginal = [srcRowNumOriginal];
        let srcChildIdx = srcRowNumOriginal;
        while (srcChildIdx < rows.length) {
          const next = rows[srcChildIdx] || [];
          if (String(next[0] || "").trim() === srcClient && String(next[1] || "").trim() === srcJobName &&
            !String(next[32] || "").trim() && !String(next[17] || "").trim() && !String(next[37] || "").trim()) {
            srcRowsToClearOriginal.push(srcChildIdx + 1);
            srcChildIdx++;
          } else break;
        }
        const adjustedRowNums = srcRowsToClearOriginal.map(originalRowNum => {
          const idx0Original = originalRowNum - 1;
          return idx0Original >= newParentDestIdx0 ? originalRowNum + 1 : originalRowNum;
        });
        const plan = buildJobRowClearAndRestorePlan({
          sheetName: "Confirmed",
          rowNums: adjustedRowNums,
          isJobCosting,
          includeCopiedCol: false,
        });
        clearRanges.push(...plan.clearRanges);
        restoreAfterClear.push(...plan.restoreData);
      }
    }

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      requestBody: { valueInputOption: "USER_ENTERED", data: allWriteData },
      _skipFormulaRecompute: true,
    });
    if (clearRanges.length > 0) {
      await sheets.spreadsheets.values.batchClear({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: { ranges: clearRanges },
      });
      if (restoreAfterClear.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { valueInputOption: "USER_ENTERED", data: restoreAfterClear },
        });
      }
    }

    await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, null, ["jobs", "invoices", "retainers", "cash"]);

    (async () => {
      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
      }
      const endClient = client || "";
      const jobIdentifier = endClient ? `"${endClient} - ${jobName}"` : `"${jobName}"`;

      await logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "RETAINER",
        action: "Retainer Monthly Amount Changed",
        summary: `Changed monthly amount for ${jobIdentifier} to £${newMonthlyAmount}`,
        details: { jobName, newMonthlyAmount, endClient, clientName: tenantClient, changeMonth, changeYear, changeWholeRetainer: !!changeWholeRetainer }
      });
    })().catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, newParentRowNum, newJobName, relabelledRows: relabelRows.length });
  } catch (err) {
    console.error("❌ change_retainer_monthly_amount error:", err);
    return res.status(500).json({
      success: false,
      error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed changing retainer monthly amount."),
    });
  }
}

export async function provisionRetainerChildRows_(sheets, params = {}) {
  const {
    clientSheetId,
    masterSheetId,
    clientName,
    parentRowNum,
    client: paramClient,
    jobName: paramJobName,
    monthlyRevenue: paramRevenue,
    vat: paramVat,
    startDate: paramStartDate,
    endDate: paramEndDate,
    invoiceFrequency = "monthly",
    invoiceIntervalMonths = null,
    invoiceSendDay,
    initialInvoices = [],
    initialExpenses = [],
  } = params;

  if (!clientSheetId) {
    return { success: false, error: "Missing clientSheetId" };
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directProv = await provisionRetainerChildRowsDirect(/** @type {any} */ (params));
    if (directProv?.handled) {
      if (directProv.success) {
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        await flushAndInvalidateRetainerCache_(
          sheets,
          sheetIdClean,
          masterSheetId || directProv.masterSheetId,
          ["retainers", "jobs", "invoices", "cash"],
          directProv.clientName || clientName || ""
        ).catch(() => { });
      }
      return {
        success: Boolean(directProv.success),
        ...(directProv.parentRowNum ? { parentRowNum: directProv.parentRowNum } : {}),
        ...(directProv.childRowCount !== undefined ? { childRowCount: directProv.childRowCount } : {}),
      };
    }
    const resolvedMasterId =
      (masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null) ||
      (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, clientName));

    const [resp, metaResp, tolerance] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:CR5000",
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: sheetIdClean,
          fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
        })
      ),
      getToleranceValues(sheets, resolvedMasterId || sheetIdClean),
    ]);

    const rows = resp.data?.values || [];
    const allMetaSheets = metaResp.data?.sheets || [];
    const confirmedSheet =
      allMetaSheets.find(s => s.properties?.title === "Confirmed") ||
      allMetaSheets.find(s => s.properties?.title === "ConfCalcs");
    if (!confirmedSheet) {
      return { success: false, error: "Confirmed sheet not found" };
    }
    const confirmedTabTitle = confirmedSheet.properties.title;
    const gridSheetId = confirmedSheet.properties.sheetId;
    let currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
    const existingRowGroups = confirmedSheet.rowGroups || [];

    const fuzzy = str =>
      String(str || "")
        .toLowerCase()
        .replace(/&/g, "and")
        .replace(/\s+/g, "");

    let actualParentRowNum = parseInt(parentRowNum, 10);
    const targetClientFuzzy = fuzzy(paramClient);
    const targetJobFuzzy = fuzzy(paramJobName);

    const isMatchingParentRow = rowArr => {
      if (!rowArr) return false;
      const rClient = fuzzy(rowArr[0]);
      const rJob = fuzzy(rowArr[1]);
      if (targetJobFuzzy && rJob !== targetJobFuzzy) return false;
      if (targetClientFuzzy && rClient && rClient !== targetClientFuzzy) return false;
      return true;
    };

    if (
      isNaN(actualParentRowNum) ||
      actualParentRowNum < 2 ||
      !isMatchingParentRow(rows[actualParentRowNum - 1])
    ) {
      let foundRow = -1;
      for (let r = rows.length - 1; r >= 1; r--) {
        const rowArr = rows[r] || [];
        const rType = String(rowArr[35] || "").trim().toLowerCase();
        const hasParentAttrs = retParseMoney(rowArr[32]) > 0 || Boolean(rowArr[37]);
        if (rType.includes("retainer") && hasParentAttrs && isMatchingParentRow(rowArr)) {
          foundRow = r + 1;
          break;
        }
      }
      if (foundRow !== -1) {
        actualParentRowNum = foundRow;
      } else if (isNaN(actualParentRowNum) || actualParentRowNum < 2) {
        return { success: false, error: "Could not locate retainer parent row on Confirmed" };
      }
    }

    const parentRow = rows[actualParentRowNum - 1] || [];
    const client = String(paramClient ?? parentRow[0] ?? "").trim();
    const jobName = String(paramJobName ?? parentRow[1] ?? "").trim();
    const monthlyFee = retParseMoney(
      paramRevenue !== undefined && paramRevenue !== "" ? paramRevenue : parentRow[32]
    );
    const vat = String(paramVat || parentRow[34] || "No").trim();

    if (monthlyFee <= 0 || (!client && !jobName)) {
      return { success: false, error: "Invalid retainer monthly fee or missing job identity" };
    }

    let start = retParseSheetDate(paramStartDate || parentRow[37]);
    let wroteFallbackStart = false;
    if (!start) {
      start = retParseSheetDate(parentRow[3]) || new Date();
      wroteFallbackStart = true;
    }

    const rawEnd = paramEndDate !== undefined && paramEndDate !== "" ? paramEndDate : parentRow[38];
    const parsedEnd = retParseSheetDate(rawEnd);
    if (parsedEnd && parsedEnd < start && !isNoEndDateSentinel(rawEnd)) {
      return { success: true, parentRowNum: actualParentRowNum, childRowCount: 0 };
    }
    const wroteFallbackEnd = !parsedEnd || !String(parentRow[38] ?? "").trim();
    const end = parsedEnd && parsedEnd >= start ? parsedEnd : new Date(2050, 11, 31);

    const parentJobFuzzy = fuzzy(jobName);
    const existingChildRows = [];
    const childDates = [];
    let totalInvoiced = 0;

    for (let j = actualParentRowNum; j < rows.length; j++) {
      const nextRow = rows[j] || [];
      if (nextRow[37] || retParseMoney(nextRow[32]) > 0 || retParseMoney(nextRow[17]) > 0) break;
      if (fuzzy(nextRow[1]) === parentJobFuzzy) {
        const cRowNum = j + 1;
        existingChildRows.push({ rowNum: cRowNum, row: nextRow });
        const amt = Math.max(0, retParseMoney(nextRow[41]) - retParseMoney(nextRow[46]));
        totalInvoiced += amt;
        const rowDate = retParseSheetDate(nextRow[43]);
        if (rowDate) {
          childDates.push(rowDate);
        }
      } else {
        break;
      }
    }

    const b51TargetDay =
      parseInt(tolerance?.retainerInvoiceDay, 10) > 0
        ? parseInt(tolerance.retainerInvoiceDay, 10)
        : 28;
    const defaultDaysToPay = resolveZeroSafeDaysToPay(tolerance?.defaultDaysToPay, 30);

    // Collect any real invoices from parent row slots 1-3 or initialInvoices,
    // and clear parent row invoice slots (AP:BH) so the parent row never holds invoices.
    const realInvoicesToPlace = [];
    const seenInvKeys = new Set();
    const addRealInvoice = inv => {
      if (!inv) return;
      const amt = retParseMoney(inv.amount);
      const ref = String(inv.ref ?? inv.invoiceNo ?? "").trim();
      const status = String(inv.status ?? "").trim();
      const sentRaw = inv.sendDate || inv.sentDate || "";
      if (isPlaceholderInvoice(ref, status)) return;
      if (amt <= 0 && !ref) return;
      const key = `${ref.toLowerCase()}|${amt}|${String(sentRaw).trim()}`;
      if (seenInvKeys.has(key)) return;
      seenInvKeys.add(key);

      let days = defaultDaysToPay;
      const rawDays = inv.days ?? inv.daysToPay;
      if (rawDays !== undefined && rawDays !== null && rawDays !== "") {
        const sDays = String(rawDays).trim();
        if (!/^[0-9]{4}[-/]/.test(sDays) && !/[A-Za-z]{3}/.test(sDays)) {
          const p = parseInt(sDays.replace(/[^\d-]/g, ""), 10);
          if (!isNaN(p) && p >= 0 && p <= 365) days = p;
        }
      }
      const parsedSent = retParseSheetDate(sentRaw);
      const rechNum = Math.round((retParseMoney(inv.ofWhichRechgd) || 0) * 100) / 100;
      realInvoicesToPlace.push({
        amount: amt,
        ref,
        sentDate: parsedSent,
        sentDateFormatted: parsedSent ? retFmtDate(parsedSent) : sanitizeFormulaInput(String(sentRaw || "").trim()),
        daysToPay: days,
        status: canonicalizeInvoiceStatus(status || "Sent") || "Sent",
        ofWhichRechgd: rechNum > 0 ? rechNum : "",
        costMonth: rechNum > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "",
      });
    };

    let parentHasInvoiceData = false;
    for (let c = 41; c <= 61; c++) {
      if (parentRow[c] !== undefined && parentRow[c] !== null && String(parentRow[c]).trim() !== "") {
        parentHasInvoiceData = true;
        break;
      }
    }
    for (const s of RET_INV_SLOTS) {
      const amt = retParseMoney(parentRow[s.amt]);
      const ref = String(parentRow[s.ref] || "").trim();
      const sent = parentRow[s.sent];
      const days = parentRow[s.days];
      const status = String(parentRow[s.status] || "").trim();
      const ofWhichRechgd = parentRow[s.rech];
      const costMonth = String(parentRow[s.costMonth] || "").trim();
      if (amt > 0 || ref) {
        addRealInvoice({ amount: amt, ref, sendDate: sent, days, status, ofWhichRechgd, costMonth });
      }
    }
    if (Array.isArray(initialInvoices)) {
      initialInvoices.forEach(addRealInvoice);
    }

    // Collect any direct expenses from parent row slots 1-3 (BX:CR) or initialExpenses,
    // so multi-row retainers never retain direct costs on the parent row.
    const expensesToPlace = [];
    const seenExpKeys = new Set();
    const addExpense = exp => {
      if (!exp) return;
      const desc = String(exp.desc ?? exp.description ?? "").trim();
      const amt = retParseMoney(exp.amount);
      const recRaw = exp.recDate || exp.date || "";
      const appId = String(exp.appId ?? exp.transactionId ?? "").trim();
      const status = String(exp.status ?? "").trim();
      if (!desc && amt <= 0 && !recRaw && !appId) return;
      const key = `${appId.toLowerCase()}|${desc.toLowerCase()}|${amt}|${String(recRaw).trim()}`;
      if (seenExpKeys.has(key)) return;
      seenExpKeys.add(key);

      let days = defaultDaysToPay;
      const rawDays = exp.days ?? exp.daysToPay;
      if (rawDays !== undefined && rawDays !== null && rawDays !== "") {
        const sDays = String(rawDays).trim();
        if (!/^[0-9]{4}[-/]/.test(sDays) && !/[A-Za-z]{3}/.test(sDays)) {
          const p = parseInt(sDays.replace(/[^\d-]/g, ""), 10);
          if (!isNaN(p) && p >= 0 && p <= 365) days = p;
        }
      }
      const parsedRec = retParseSheetDate(recRaw);
      expensesToPlace.push({
        desc,
        amount: amt,
        vat: String(exp.vat || vat || "No").trim() || "No",
        recDate: parsedRec,
        recDateFormatted: parsedRec ? retFmtDate(parsedRec) : sanitizeFormulaInput(String(recRaw || "").trim()),
        daysToPay: days,
        status: sanitizeFormulaInput(status),
        appId: sanitizeFormulaInput(appId),
      });
    };

    let parentHasExpenseData = false;
    for (let c = 75; c <= 95; c++) {
      if (parentRow[c] !== undefined && parentRow[c] !== null && String(parentRow[c]).trim() !== "") {
        parentHasExpenseData = true;
        break;
      }
    }
    for (const base of [75, 82, 89]) {
      addExpense({
        desc: parentRow[base],
        amount: parentRow[base + 1],
        vat: parentRow[base + 2],
        recDate: parentRow[base + 3],
        days: parentRow[base + 4],
        status: parentRow[base + 5],
        appId: parentRow[base + 6],
      });
    }
    if (Array.isArray(initialExpenses)) {
      initialExpenses.forEach(addExpense);
    }

    const explicitInterval = Number(invoiceIntervalMonths);
    const provChildAmts = [
      ...existingChildRows.map((cr) => Math.max(0, retParseMoney(cr.row[41]) - retParseMoney(cr.row[46]))).filter((a) => a > 0),
      ...realInvoicesToPlace.map((ri) => Math.max(0, (Number(ri.amount) || 0) - retParseMoney(ri.ofWhichRechgd))).filter((a) => a > 0),
    ];
    const intervalMonths =
      Number.isFinite(explicitInterval) && explicitInterval >= 1
        ? Math.round(explicitInterval)
        : retDetectIntervalMonths(childDates, invoiceFrequency || parentRow[35], {
          monthlyFee,
          childAmounts: provChildAmts,
        }) || 1;
    const perInvoiceAmount = monthlyFee * intervalMonths;

    const parsedExplicitDay = parseInt(invoiceSendDay, 10);
    const hasExplicitDay =
      !isNaN(parsedExplicitDay) && parsedExplicitDay >= 1 && parsedExplicitDay <= 31;
    const targetDay = hasExplicitDay ? parsedExplicitDay : b51TargetDay;
    const sendDay = hasExplicitDay
      ? parsedExplicitDay
      : childDates.length > 0
        ? Math.max(targetDay, ...childDates.map((d) => d.getDate()))
        : targetDay;

    let lastDate;
    if (childDates.length > 0) {
      lastDate = childDates[childDates.length - 1];
    } else {
      const anchorMonth = realInvoicesToPlace.find((ri) => ri.sentDate)?.sentDate || start;
      const prevMonth = new Date(anchorMonth.getFullYear(), anchorMonth.getMonth() - intervalMonths, 1);
      const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
      lastDate = new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(sendDay, maxDayPrev));
    }

    // True contract duration strictly governed by KeyInfo!F18 / ConfCalcs!ES
    const isOngoing = !parsedEnd || end.getFullYear() >= 2035;
    const durationMonths = computeInclusiveRetainerMonths(start, end, tolerance?.retainerDurationMode);
    const safeDuration = Math.max(1, durationMonths);

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
    const endVal = isOngoing
      ? (2050 * 12 + 11)
      : (start.getFullYear() * 12 + start.getMonth() + safeDuration - 1);
    const invoiceTimingOffset = retDetectInvoiceTimingOffset_(childDates, start, intervalMonths);
    const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : (invoiceTimingOffset === "after" ? -1 : 0);

    let pastCount = childDates.filter(
      d => (d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust) <= currentMonthVal
    ).length;
    if (childDates.length === 0) {
      let probeIdx = 1;
      while (true) {
        const probeDate = new Date(
          lastDate.getFullYear(),
          lastDate.getMonth() + probeIdx * intervalMonths,
          1
        );
        const probeVal = probeDate.getFullYear() * 12 + probeDate.getMonth();
        if (probeVal > currentMonthVal || probeVal > endVal) break;
        pastCount++;
        probeIdx++;
      }
    }
    const targetCount = pastCount + Math.ceil(18 / intervalMonths);

    const newRowDates = [];
    let maxToAdd = Math.max(0, targetCount - existingChildRows.length);
    if (!isOngoing) {
      if (endVal < currentMonthVal && existingChildRows.length > 0) {
        maxToAdd = 0;
      } else {
        const maxTotalRows = Math.max(1, Math.ceil(safeDuration / intervalMonths));
        const maxByRowCount = Math.max(0, maxTotalRows - existingChildRows.length);
        const existingCovered = existingChildRows.reduce((acc, cr) => {
          const net = Math.max(0, retParseMoney(cr.row[41]) - retParseMoney(cr.row[46]));
          return acc + ((net > 0 && monthlyFee > 0) ? Math.max(1, Math.round(net / monthlyFee)) : intervalMonths);
        }, 0);
        const initialPlacedCovered = existingChildRows.length === 0
          ? realInvoicesToPlace.reduce((acc, ri) => {
            const net = Math.max(0, retParseMoney(ri.amount) - retParseMoney(ri.ofWhichRechgd));
            return acc + ((net > 0 && monthlyFee > 0) ? Math.max(1, Math.round(net / monthlyFee)) : intervalMonths);
          }, 0)
          : 0;
        const maxByCovered = Math.ceil(Math.max(0, safeDuration - Math.max(existingCovered, initialPlacedCovered)) / intervalMonths);
        maxToAdd = Math.min(maxToAdd, maxByRowCount, maxByCovered);
      }
    }
    for (let k = 0; k < maxToAdd; k++) {
      const monthOffset = (k + 1) * intervalMonths;
      const targetMonthFirst = new Date(
        lastDate.getFullYear(),
        lastDate.getMonth() + monthOffset,
        1
      );
      const testVal = targetMonthFirst.getFullYear() * 12 + targetMonthFirst.getMonth();
      if ((testVal + timingMonthAdjust) > endVal) break;

      const maxDaysInMonth = new Date(
        targetMonthFirst.getFullYear(),
        targetMonthFirst.getMonth() + 1,
        0
      ).getDate();
      const invDate = new Date(
        targetMonthFirst.getFullYear(),
        targetMonthFirst.getMonth(),
        Math.min(sendDay, maxDaysInMonth)
      );
      newRowDates.push(invDate);
    }

    const rowsToCreate = newRowDates.length;
    if (rowsToCreate === 0 && !parentHasInvoiceData && !parentHasExpenseData && !wroteFallbackStart && !wroteFallbackEnd) {
      return { success: true, parentRowNum: actualParentRowNum, childRowCount: 0 };
    }

    let trueLastRow = await retFindTrueLastRow(null, null, rows);
    const insertAfterRowNum =
      existingChildRows.length > 0
        ? existingChildRows[existingChildRows.length - 1].rowNum
        : actualParentRowNum;
    const isAtBottom = insertAfterRowNum >= trueLastRow;

    if (rowsToCreate > 0) {
      const structuralRequests = [];
      if (isAtBottom) {
        // Parent row is at the bottom of existing data: place child rows directly at insertAfterRowNum + 1 onwards
        const requiredMax = insertAfterRowNum + rowsToCreate + 5;
        if (currentMaxRows < requiredMax) {
          const toAdd = requiredMax - currentMaxRows;
          structuralRequests.push({
            insertDimension: {
              range: {
                sheetId: gridSheetId,
                dimension: "ROWS",
                startIndex: currentMaxRows,
                endIndex: currentMaxRows + toAdd,
              },
              inheritFromBefore: true,
            },
          });
          currentMaxRows += toAdd;
        }
      } else {
        // Parent row is in the middle of existing data: move blank rows from trueLastRow + 2 up to insertAfterRowNum + 1 (1:1 with GAS sheet.moveRows)
        const availableEmpty = currentMaxRows - (trueLastRow + 1);
        if (availableEmpty < rowsToCreate) {
          const toAdd = rowsToCreate - availableEmpty + 5;
          structuralRequests.push({
            insertDimension: {
              range: {
                sheetId: gridSheetId,
                dimension: "ROWS",
                startIndex: currentMaxRows,
                endIndex: currentMaxRows + toAdd,
              },
              inheritFromBefore: true,
            },
          });
          currentMaxRows += toAdd;
        }
        const sourceStartIdx0 = trueLastRow + 1; // 1-based row trueLastRow + 2
        if (sourceStartIdx0 > insertAfterRowNum) {
          structuralRequests.push({
            moveDimension: {
              source: {
                sheetId: gridSheetId,
                dimension: "ROWS",
                startIndex: sourceStartIdx0,
                endIndex: sourceStartIdx0 + rowsToCreate,
              },
              destinationIndex: insertAfterRowNum, // 1-based row insertAfterRowNum + 1
            },
          });
          trueLastRow += rowsToCreate;
        }
      }

      if (structuralRequests.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: { requests: structuralRequests },
            _skipFormulaRecompute: true,
          })
        );
      }
    }

    // Match any real invoices (e.g. from create_job_from_invoice or Project->Retainer conversion) to child rows
    const matchedRealInvoicesByChildIdx = new Map();
    if (realInvoicesToPlace.length > 0 && rowsToCreate > 0) {
      for (const realInv of realInvoicesToPlace) {
        let matchedIdx = -1;
        if (realInv.sentDate) {
          const targetYm = realInv.sentDate.getFullYear() * 12 + realInv.sentDate.getMonth();
          matchedIdx = newRowDates.findIndex(
            (d, idx) =>
              !matchedRealInvoicesByChildIdx.has(idx) &&
              d.getFullYear() * 12 + d.getMonth() === targetYm
          );
        }
        if (matchedIdx === -1) {
          matchedIdx = newRowDates.findIndex((_, idx) => !matchedRealInvoicesByChildIdx.has(idx));
        }
        if (matchedIdx !== -1) {
          matchedRealInvoicesByChildIdx.set(matchedIdx, realInv);
        }
      }
    }

    const allWrites = [];
    if (wroteFallbackStart) {
      allWrites.push({
        range: `${confirmedTabTitle}!AL${actualParentRowNum}`,
        values: [[retFmtDate(start)]],
      });
    }
    if (wroteFallbackEnd) {
      allWrites.push({
        range: `${confirmedTabTitle}!AM${actualParentRowNum}`,
        values: [[retFmtDate(end)]],
      });
    }
    if (parentHasInvoiceData) {
      allWrites.push({
        range: `${confirmedTabTitle}!AP${actualParentRowNum}:BJ${actualParentRowNum}`,
        values: [new Array(21).fill("")],
      });
    }
    if (parentHasExpenseData && (rowsToCreate > 0 || existingChildRows.length > 0)) {
      allWrites.push({
        range: `${confirmedTabTitle}!BX${actualParentRowNum}:CR${actualParentRowNum}`,
        values: [new Array(21).fill("")],
      });
    }

    if (rowsToCreate > 0) {
      const startWriteRow = insertAfterRowNum + 1;
      const endWriteRow = startWriteRow + rowsToCreate - 1;
      const safeClientVal = formatTextForSheetUserEntered(client);
      const safeJobVal = formatTextForSheetUserEntered(jobName);
      const safeVatVal = formatTextForSheetUserEntered(vat);

      const abBlock = [];
      const aiBlock = [];
      const invBlock = [];

      for (let m = 0; m < rowsToCreate; m++) {
        abBlock.push([safeClientVal, safeJobVal]);
        aiBlock.push([safeVatVal]);
        const matchedReal = matchedRealInvoicesByChildIdx.get(m);
        if (matchedReal) {
          invBlock.push([
            matchedReal.amount || perInvoiceAmount,
            formatInvoiceRefForSheet(matchedReal.ref),
            matchedReal.sentDateFormatted || retFmtDate(newRowDates[m]),
            matchedReal.daysToPay,
            formatTextForSheetUserEntered(matchedReal.status),
            matchedReal.ofWhichRechgd || "",
            matchedReal.ofWhichRechgd ? sanitizeFormulaInput(matchedReal.costMonth || "") : "",
          ]);
        } else {
          const sentStr = retFmtDate(newRowDates[m]);
          invBlock.push([
            perInvoiceAmount,
            formatInvoiceRefForSheet(retGeneratePlaceholderInvoiceRef({ sendDate: sentStr, intervalMonths })),
            sentStr,
            defaultDaysToPay,
            "",
            "",
            "",
          ]);
        }
      }

      allWrites.push(
        {
          range: `${confirmedTabTitle}!A${startWriteRow}:B${endWriteRow}`,
          values: abBlock,
        },
        {
          range: `${confirmedTabTitle}!AI${startWriteRow}:AI${endWriteRow}`,
          values: aiBlock,
        },
        {
          range: `${confirmedTabTitle}!AP${startWriteRow}:AV${endWriteRow}`,
          values: invBlock,
        }
      );

      if (expensesToPlace.length > 0) {
        const expSlotsByChild = Array.from({ length: rowsToCreate }, () => []);
        const newRowYms = newRowDates.map(d => d.getFullYear() * 12 + d.getMonth());
        for (const exp of expensesToPlace) {
          const expYm = exp.recDate ? exp.recDate.getFullYear() * 12 + exp.recDate.getMonth() : null;
          let targetIdx = -1;
          if (expYm !== null) {
            targetIdx = newRowYms.findIndex((ym, idx) => ym === expYm && expSlotsByChild[idx].length < 3);
          }
          if (targetIdx === -1 && expYm !== null) {
            let bestDist = Infinity;
            for (let idx = 0; idx < newRowYms.length; idx++) {
              if (expSlotsByChild[idx].length >= 3) continue;
              const dist = Math.abs(newRowYms[idx] - expYm);
              if (dist < bestDist) {
                bestDist = dist;
                targetIdx = idx;
              }
            }
          }
          if (targetIdx === -1) {
            targetIdx = expSlotsByChild.findIndex(arr => arr.length < 3);
          }
          if (targetIdx !== -1) {
            expSlotsByChild[targetIdx].push(exp);
          }
        }

        const hasAnyPlacedExp = expSlotsByChild.some(arr => arr.length > 0);
        if (hasAnyPlacedExp) {
          const expBlock = expSlotsByChild.map(slotList => {
            const row21 = new Array(21).fill("");
            slotList.slice(0, 3).forEach((exp, sIdx) => {
              const off = sIdx * 7;
              row21[off] = formatTextForSheetUserEntered(exp.desc);
              row21[off + 1] = exp.amount;
              row21[off + 2] = formatTextForSheetUserEntered(exp.vat);
              row21[off + 3] = exp.recDateFormatted || "";
              row21[off + 4] = exp.daysToPay;
              row21[off + 5] = formatTextForSheetUserEntered(exp.status);
              row21[off + 6] = formatTextForSheetUserEntered(exp.appId);
            });
            return row21;
          });
          allWrites.push({
            range: `${confirmedTabTitle}!BX${startWriteRow}:CR${endWriteRow}`,
            values: expBlock,
          });
        }
      }
    }

    if (rowsToCreate > 0) {
      await groupAndCollapseRetainerChildRows_(
        sheets,
        sheetIdClean,
        actualParentRowNum + 1,
        insertAfterRowNum + rowsToCreate,
        confirmedSheet
      );
    }
    if (allWrites.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          _deferBackgroundRecompute: true,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: allWrites,
          },
        })
      );
    }

    // Invalidate PMA and Pulse Portal caches once provisioning finishes
    try {
      memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
      await flushAndInvalidateRetainerCache_(sheets, sheetIdClean, resolvedMasterId, [
        "retainers",
        "jobs",
        "invoices",
        "cash",
      ]);
    } catch (_) { }

    return {
      success: true,
      parentRowNum: actualParentRowNum,
      childRowCount: rowsToCreate,
    };
  } catch (err) {
    console.error("❌ provisionRetainerChildRows_ error:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Pure synchronous in-memory builder that computes the 18-month child-row schedule
 * and range writes for a newly created Confirmed Retainer job placed at the bottom of the sheet.
 * Allows callers (handleAddNewJob, handleCreateRetainerJob, handleCreateJobFromInvoice, confirm-job)
 * to include all child rows in the exact same values.batchUpdate call as the parent row.
 */
export function buildRetainerChildRowsWritePlan({
  parentRowNum = undefined,
  client = "",
  jobName = "",
  monthlyRevenue = 0,
  vat = "Yes",
  startDate = undefined,
  endDate = undefined,
  invoiceFrequency = "monthly",
  invoiceSendDay = undefined,
  b51TargetDay = 28,
  defaultDaysToPay = 30,
  retainerDurationMode = "Raw date rounding",
  initialInvoices = [],
  confirmedTabTitle = "Confirmed",
} = {}) {
  const monthlyFee = retParseMoney(monthlyRevenue);
  if (!parentRowNum || monthlyFee <= 0) {
    return {
      rowsToCreate: 0,
      startWriteRow: (parentRowNum || 0) + 1,
      endWriteRow: parentRowNum || 0,
      writeData: [],
      childRowNums: [],
      childRowsForUi: [],
    };
  }

  const start = retParseSheetDate(startDate) || new Date();
  const parsedEnd = retParseSheetDate(endDate);
  if (parsedEnd && parsedEnd < start && !isNoEndDateSentinel(endDate)) {
    return {
      rowsToCreate: 0,
      startWriteRow: parentRowNum + 1,
      endWriteRow: parentRowNum,
      writeData: [],
      childRowNums: [],
      childRowsForUi: [],
    };
  }
  const end = parsedEnd && parsedEnd >= start ? parsedEnd : new Date(2050, 11, 31);

  const initialNetAmts = (Array.isArray(initialInvoices) ? initialInvoices : [])
    .map((inv) => Math.max(0, retParseMoney(inv?.amount) - retParseMoney(inv?.ofWhichRechgd)))
    .filter((a) => a > 0);
  const intervalMonths =
    retDetectIntervalMonths([], invoiceFrequency, { monthlyFee, childAmounts: initialNetAmts }) || 1;
  const perInvoiceAmount = monthlyFee * intervalMonths;

  const parsedExplicitDay = parseInt(String(invoiceSendDay), 10);
  const parsedB51Day = parseInt(String(b51TargetDay), 10);
  const sendDay =
    !isNaN(parsedExplicitDay) && parsedExplicitDay >= 1 && parsedExplicitDay <= 31
      ? parsedExplicitDay
      : !isNaN(parsedB51Day) && parsedB51Day >= 1 && parsedB51Day <= 31
        ? parsedB51Day
        : 28;

  const parsedDefDays = parseInt(String(defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
  const resolvedDefaultDays =
    !isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;

  const prevMonth = new Date(start.getFullYear(), start.getMonth() - intervalMonths, 1);
  const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
  const lastDate = new Date(
    prevMonth.getFullYear(),
    prevMonth.getMonth(),
    Math.min(sendDay, maxDayPrev)
  );

  // True contract duration strictly governed by KeyInfo!F18 / ConfCalcs!ES
  const isOngoing = !parsedEnd || end.getFullYear() >= 2035;
  const durationMonths = computeInclusiveRetainerMonths(start, end, retainerDurationMode);
  const safeDuration = Math.max(1, durationMonths);

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
  const endVal = isOngoing
    ? (2050 * 12 + 11)
    : (start.getFullYear() * 12 + start.getMonth() + safeDuration - 1);

  let pastCount = 0;
  let probeIdx = 1;
  while (true) {
    const probeDate = new Date(
      lastDate.getFullYear(),
      lastDate.getMonth() + probeIdx * intervalMonths,
      1
    );
    const probeVal = probeDate.getFullYear() * 12 + probeDate.getMonth();
    if (probeVal > currentMonthVal || probeVal > endVal) break;
    pastCount++;
    probeIdx++;
  }
  const targetCount = pastCount + Math.ceil(18 / intervalMonths);

  const newRowDates = [];
  const maxCreateCount = !isOngoing
    ? Math.min(targetCount, Math.max(1, Math.ceil(safeDuration / intervalMonths)))
    : targetCount;
  for (let k = 0; k < maxCreateCount; k++) {
    const monthOffset = (k + 1) * intervalMonths;
    const targetMonthFirst = new Date(
      lastDate.getFullYear(),
      lastDate.getMonth() + monthOffset,
      1
    );
    const testVal = targetMonthFirst.getFullYear() * 12 + targetMonthFirst.getMonth();
    if (testVal > endVal) break;

    const maxDaysInMonth = new Date(
      targetMonthFirst.getFullYear(),
      targetMonthFirst.getMonth() + 1,
      0
    ).getDate();
    const invDate = new Date(
      targetMonthFirst.getFullYear(),
      targetMonthFirst.getMonth(),
      Math.min(sendDay, maxDaysInMonth)
    );
    newRowDates.push(invDate);
  }

  const rowsToCreate = newRowDates.length;
  if (rowsToCreate === 0) {
    return {
      rowsToCreate: 0,
      startWriteRow: parentRowNum + 1,
      endWriteRow: parentRowNum,
      writeData: [],
      childRowNums: [],
      childRowsForUi: [],
    };
  }

  // Match any real invoices (e.g. from create_job_from_invoice or JobsNewJobModal) to child rows
  const realInvoicesToPlace = [];
  const seenInvKeys = new Set();
  if (Array.isArray(initialInvoices)) {
    for (const inv of initialInvoices) {
      if (!inv) continue;
      const amt = retParseMoney(inv.amount);
      const ref = String(inv.ref ?? inv.invoiceNo ?? "").trim();
      const status = String(inv.status ?? "").trim();
      const sentRaw = inv.sendDate || inv.sentDate || "";
      if (isPlaceholderInvoice(ref, status)) continue;
      if (amt <= 0 && !ref) continue;
      const key = `${ref.toLowerCase()}|${amt}|${String(sentRaw).trim()}`;
      if (seenInvKeys.has(key)) continue;
      seenInvKeys.add(key);

      let days = resolvedDefaultDays;
      const rawDays = inv.days ?? inv.daysToPay;
      if (rawDays !== undefined && rawDays !== null && rawDays !== "") {
        const sDays = String(rawDays).trim();
        if (!/^[0-9]{4}[-/]/.test(sDays) && !/[A-Za-z]{3}/.test(sDays)) {
          const p = parseInt(sDays.replace(/[^\d-]/g, ""), 10);
          if (!isNaN(p) && p >= 0 && p <= 365) days = p;
        }
      }
      const parsedSent = retParseSheetDate(sentRaw);
      const rechNum = Math.round((retParseMoney(inv.ofWhichRechgd) || 0) * 100) / 100;
      realInvoicesToPlace.push({
        amount: amt,
        ref,
        sentDate: parsedSent,
        sentDateFormatted: parsedSent ? retFmtDate(parsedSent) : sanitizeFormulaInput(String(sentRaw || "").trim()),
        daysToPay: days,
        status: canonicalizeInvoiceStatus(status || "Sent") || "Sent",
        ofWhichRechgd: rechNum > 0 ? rechNum : "",
        costMonth: rechNum > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "",
      });
    }
  }

  const matchedRealInvoicesByChildIdx = new Map();
  for (const realInv of realInvoicesToPlace) {
    let matchedIdx = -1;
    if (realInv.sentDate) {
      const targetYm = realInv.sentDate.getFullYear() * 12 + realInv.sentDate.getMonth();
      matchedIdx = newRowDates.findIndex(
        (d, idx) =>
          !matchedRealInvoicesByChildIdx.has(idx) &&
          d.getFullYear() * 12 + d.getMonth() === targetYm
      );
    }
    if (matchedIdx === -1) {
      matchedIdx = newRowDates.findIndex((_, idx) => !matchedRealInvoicesByChildIdx.has(idx));
    }
    if (matchedIdx !== -1) {
      matchedRealInvoicesByChildIdx.set(matchedIdx, realInv);
    }
  }

  const startWriteRow = parentRowNum + 1;
  const endWriteRow = startWriteRow + rowsToCreate - 1;
  const safeClientVal = formatTextForSheetUserEntered(client);
  const safeJobVal = formatTextForSheetUserEntered(jobName);
  const safeVatVal = formatTextForSheetUserEntered(vat || "Yes");

  const abBlock = [];
  const aiBlock = [];
  const invBlock = [];
  const childRowNums = [];
  const childRowsForUi = [];

  for (let m = 0; m < rowsToCreate; m++) {
    const rNum = startWriteRow + m;
    childRowNums.push(rNum);
    abBlock.push([safeClientVal, safeJobVal]);
    aiBlock.push([safeVatVal]);

    const matchedReal = matchedRealInvoicesByChildIdx.get(m);
    const rowAmt = matchedReal ? (matchedReal.amount || perInvoiceAmount) : perInvoiceAmount;
    const rowSent = matchedReal
      ? (matchedReal.sentDateFormatted || retFmtDate(newRowDates[m]))
      : retFmtDate(newRowDates[m]);
    const rowRef = matchedReal
      ? formatInvoiceRefForSheet(matchedReal.ref)
      : formatInvoiceRefForSheet(retGeneratePlaceholderInvoiceRef({ sendDate: rowSent, intervalMonths }));
    const rowDays = matchedReal ? matchedReal.daysToPay : resolvedDefaultDays;
    const rowStatus = matchedReal ? formatTextForSheetUserEntered(matchedReal.status) : "";
    const rowRech = matchedReal && matchedReal.ofWhichRechgd ? matchedReal.ofWhichRechgd : "";
    const rowCm = matchedReal && rowRech ? sanitizeFormulaInput(matchedReal.costMonth || "") : "";

    invBlock.push([rowAmt, rowRef, rowSent, rowDays, rowStatus, rowRech, rowCm]);

    childRowsForUi.push({
      rowNum: rNum,
      isParent: false,
      tabName: confirmedTabTitle,
      note: "",
      client: stripSheetTextEscape(safeClientVal),
      jobName: stripSheetTextEscape(safeJobVal),
      projectCode: "",
      dateConf: "",
      leadSrc: "",
      unevenSplit: "",
      revenue: "",
      directCosts: "",
      vat: stripSheetTextEscape(safeVatVal),
      projectRetainer: "",
      prodLine: "",
      startDate: "",
      endDate: "",
      likelihood: "",
      copiedToConf: null,
      invoiceSlots: [
        {
          slotNum: 1,
          amount: `£${Number(rowAmt || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          invoiceNo: stripSheetTextEscape(rowRef),
          ref: stripSheetTextEscape(rowRef),
          sentDate: rowSent,
          daysToPay: String(rowDays),
          dueDate: "",
          status: stripSheetTextEscape(rowStatus),
          ofWhichRechgd: rowRech ? `£${Number(rowRech).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          costMonth: rowCm,
        },
        { slotNum: 2, amount: "", invoiceNo: "", sentDate: "", daysToPay: "", dueDate: "", status: "", ofWhichRechgd: "", costMonth: "" },
        { slotNum: 3, amount: "", invoiceNo: "", sentDate: "", daysToPay: "", dueDate: "", status: "", ofWhichRechgd: "", costMonth: "" },
      ],
      expenseSlots: [1, 2, 3].map(sNum => ({
        slotNum: sNum,
        description: "",
        amount: "",
        vat: "",
        date: "",
        daysToPay: "",
        status: "",
        transactionId: "",
      })),
    });
  }

  const writeData = [
    {
      range: `${confirmedTabTitle}!A${startWriteRow}:B${endWriteRow}`,
      values: abBlock,
    },
    {
      range: `${confirmedTabTitle}!AI${startWriteRow}:AI${endWriteRow}`,
      values: aiBlock,
    },
    {
      range: `${confirmedTabTitle}!AP${startWriteRow}:AV${endWriteRow}`,
      values: invBlock,
    },
  ];

  return {
    rowsToCreate,
    startWriteRow,
    endWriteRow,
    writeData,
    childRowNums,
    childRowsForUi,
  };
}

/**
 * Groups and collapses retainer child rows [startRowNum1..endRowNum1] in a single batchUpdate call.
 * MUST be called BEFORE values.batchUpdate writes the new retainer rows so the structural
 * spreadsheets.batchUpdate executes while the sheet is idle (<1s) rather than waiting behind
 * Google Sheets' 2-3 minute formula recalculation lock triggered by values.batchUpdate.
 */
export async function groupAndCollapseRetainerChildRows_(
  sheets,
  spreadsheetId,
  startRowNum1,
  endRowNum1,
  confirmedSheetMeta = null
) {
  if (!sheets || !spreadsheetId || !startRowNum1 || !endRowNum1 || endRowNum1 < startRowNum1) {
    return;
  }
  const groupStartIdx0 = startRowNum1 - 1;
  const groupEndIdx0 = endRowNum1;

  const groupTask = (async () => {
    let sheetObj = confirmedSheetMeta;
    if (!sheetObj || sheetObj.properties?.sheetId === undefined) {
      const metaResp = await sheets.spreadsheets.get(
        {
          spreadsheetId,
          fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
        },
        { timeout: 8000, retry: false }
      );
      const allMetaSheets = metaResp.data?.sheets || [];
      sheetObj =
        allMetaSheets.find(s => s.properties?.title === "Confirmed") ||
        allMetaSheets.find(s => s.properties?.title === "ConfCalcs");
    }
    if (!sheetObj || sheetObj.properties?.sheetId === undefined) return;

    const gridSheetId = sheetObj.properties.sheetId;
    const currentMaxRows = sheetObj.properties?.gridProperties?.rowCount || 5000;
    const existingRowGroups = sheetObj.rowGroups || [];
    const overlappingGroups = existingRowGroups.filter(
      g => g.range && g.range.startIndex < groupEndIdx0 && g.range.endIndex > groupStartIdx0
    );

    const groupRequests = [];
    if (currentMaxRows < endRowNum1 + 5) {
      const toAdd = endRowNum1 + 5 - currentMaxRows;
      groupRequests.push({
        insertDimension: {
          range: {
            sheetId: gridSheetId,
            dimension: "ROWS",
            startIndex: currentMaxRows,
            endIndex: currentMaxRows + toAdd,
          },
          inheritFromBefore: true,
        },
      });
    }

    for (const g of overlappingGroups) {
      groupRequests.push({
        deleteDimensionGroup: {
          range: {
            sheetId: gridSheetId,
            dimension: "ROWS",
            startIndex: g.range.startIndex,
            endIndex: g.range.endIndex,
          },
        },
      });
    }

    if (groupStartIdx0 >= 2) {
      groupRequests.push({
        updateDimensionProperties: {
          range: {
            sheetId: gridSheetId,
            dimension: "ROWS",
            startIndex: groupStartIdx0 - 1,
            endIndex: groupStartIdx0,
          },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
    }

    groupRequests.push(
      {
        addDimensionGroup: {
          range: {
            sheetId: gridSheetId,
            dimension: "ROWS",
            startIndex: groupStartIdx0,
            endIndex: groupEndIdx0,
          },
        },
      },
      {
        updateDimensionGroup: {
          dimensionGroup: {
            range: {
              sheetId: gridSheetId,
              dimension: "ROWS",
              startIndex: groupStartIdx0,
              endIndex: groupEndIdx0,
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
            sheetId: gridSheetId,
            dimension: "ROWS",
            startIndex: groupStartIdx0,
            endIndex: groupEndIdx0,
          },
          properties: { hiddenByUser: true },
          fields: "hiddenByUser",
        },
      }
    );

    await sheets.spreadsheets.batchUpdate(
      {
        spreadsheetId,
        requestBody: { requests: groupRequests },
        _skipFormulaRecompute: true,
      },
      { timeout: 10000, retry: false }
    );
  })();

  let timeoutId = null;
  try {
    await Promise.race([
      groupTask,
      new Promise((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error("Row grouping timed out after 10s")),
          10000
        );
      }),
    ]);
  } catch (groupErr) {
    console.warn("⚠ Row grouping for retainer child rows failed (non-fatal):", groupErr.message);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export function provisionRetainerScheduleInBackground(sheets, params = {}) {
  const bgPromise = (async () => {
    try {
      const clientInstance = sheets || (await getSheetsClient());
      const res = await provisionRetainerChildRows_(clientInstance, params);
      const flushClient =
        params?.clientName ||
        (await resolveSupabaseSheetContext({ spreadsheetId: params?.clientSheetId || params?.masterSheetId }).catch(() => null))?.clientName ||
        "";
      if (flushClient) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(clientInstance, flushClient).catch(() => { });
      }
      if (params?.clientSheetId || params?.masterSheetId) {
        await invalidatePmaClientCache(
          params.clientSheetId || null,
          params.masterSheetId || null,
          ["jobs", "invoices", "retainers", "cash", "views", "dashboard"]
        ).catch(() => { });
      }
      return res;
    } catch (err) {
      console.error("❌ Retainer schedule provisioning failed:", err);
      return { success: false, error: err.message };
    }
  })();
  if (typeof waitUntil === "function") {
    try {
      waitUntil(bgPromise);
    } catch (_) { }
  }
  return bgPromise;
}
