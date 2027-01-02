// Split module from services/workspacesJobsService.js — verbatim extraction (no logic changes).

import { waitUntil } from "@vercel/functions";
import { withRetry, extractSheetIdFromUrl, colIndexToLetter, getSheetGid } from "./sheetsClient.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { isPlaceholderInvoice, isPlaceholderExpense, formatInvoiceRefForSheet, stripSheetTextEscape, formatTextForSheetUserEntered, toSheetDateFormat, parseSheetDate, validateDateRange, canonicalizeInvoiceStatus, canonicalizeExpenseStatus, hasActiveCrmIntegration, isCrmDrivenTab, getCrmDisplayName, NO_END_DATE_SHEET_VALUE, isNoEndDateSentinel, isJobCostingStyle, getJobCostingRowFormulasLetterMap, buildJobRowClearAndRestorePlan, normalizeLikelihoodInput, parseVariableRetainerTag, formatVariableRetainerTag, resolveEditableJobSheetMeta, normalizeClientJobCreationOrigin, sanitizeSpreadsheetTerms, DEFAULT_DIRECT_COST_VAT, parseDefaultDirectCostVat, sanitizeInheritedPlaceholderDefaults, resolveDirectCostPlaceholderVat } from "../utils/helpers.js";
import { sanitizeFormulaInput, resolveClientNameBySheetId, resolveClientSheetIdByClientName, resolveMasterSheetIdByClientName, assertSetupClientSheetBinding, unwrapSheetId } from "./userPermissions.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSessionUser } from "./authService.js";
import { redisClient } from "./redisClient.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import { resolveAuthoritativeJobAnchor } from "./relationalJobsService.js";
import { markPipelineCopiedDirect, addNewJobDirect, deleteJobDirect, createJobFromInvoiceDirect, markPipelineAlreadyConfirmedDirect, reconcileAndPersistJobSlotsDirect_, remapNormResForResponse_ } from "./relationalWorkspaceService.js";
import { recomputeClientComparisonsInSupabase } from "./masterSyncEngine.js";
import { memoryCache, invalidatePmaClientCache } from "./cacheService.js";
import { resolveAssignedAlertsInMemoryAndCache, reopenUnassignedAlertsInMemory } from "./alertState.js";
import { buildRetainerChildRowsWritePlan, groupAndCollapseRetainerChildRows_, createVariableRetainerSeries_ } from "./retainers.js";
import { createFixedRetainerJobDirect } from "./relationalRetainersService.js";
import { canUserOverrideCrm } from "../utils/crmSyncPermissions.js";
import { resolveMasterSheetIdForClient_, resolveFullJobRowGroup_, generateAutoPlaceholderRef_, hasNonZeroMoney_, resetInvoiceSlotFormatting_, calculateRevenueSplit, getAllClients, runAdjustAndNormalizeJobSlots_, mergeSlotBatchWrites_, ungroupTrailingEmptyProjectRows_, ungroupClearedProjectRowsIfNeeded_, applySlotNoteAndFormattingRelocations_ } from "./workspacesShared.js";
import { isClientUnevenSplitEnabled_ } from "./workspacesJobsService.js";
import { recordVatResolutionFeedback, recordInvoicePlacementFeedback } from "./matchingLearningFeedbackHooks.js";
import { normalizeEditableClientName } from "../utils/noClientNameHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/workspacesJobsCreationAndLifecycleService.js must never run in browser code.");
}

export async function handleCreateJobFromInvoice(req, res, sheets) {
  const { clientSheetId, jobName, projectCode, revenue, directCosts, vatYesNo, projectType, startDate, endDate, invoice } = req.body;
  if (!clientSheetId || !invoice) return res.status(400).json({ success: false, error: "Missing clientSheetId or invoice" });
  const _origJsonCji = typeof res?.json === "function" ? res.json.bind(res) : null;
  let _resolvedCjiClient = String(req.body?.clientName || "").trim();
  let _resolvedCjiClientId = String(req.body?.clientId || "").trim();
  if (_origJsonCji && invoice?.client) {
    res.json = (p) => {
      if (p?.success) {
        try {
          const cName = _resolvedCjiClient || p?.clientName || "";
          const cId = _resolvedCjiClientId || p?.clientId || "";
          const cleanInvClient = normalizeEditableClientName(invoice.client);
          if (cleanInvClient) {
            if (vatYesNo) waitUntil(recordVatResolutionFeedback({ clientId: cId, clientName: cName, partyScope: "inv_contact", partyName: cleanInvClient, vatApplicable: vatYesNo, userEmail: getSessionUser(req)?.email || "" }));
            waitUntil(recordInvoicePlacementFeedback({ clientId: cId, clientName: cName, invoice: { ...invoice, client: cleanInvClient }, targetJob: { id: p?.jobUuid || null, client: cleanInvClient, jobName: jobName || invoice.job || "" }, userEmail: getSessionUser(req)?.email || "" }));
          }
        } catch (_) {}
      }
      return _origJsonCji(p);
    };
  }
  const createFromInvDateCheck = validateDateRange(startDate, endDate, {
    allowNoEndDate: Boolean(String(projectType || "").trim().toLowerCase() === "retainer" && isNoEndDateSentinel(endDate)),
    requireStart: false,
    requireEnd: false,
  });
  if (!createFromInvDateCheck.valid) {
    return res.status(400).json({
      success: false,
      error: createFromInvDateCheck.error || "End date cannot be earlier than start date.",
    });
  }
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const startRow = 2;

    // Scan Confirmed tab across full width A1:CR5000 to find the true next available row
    const isRetainerReq = String(projectType || "").trim().toLowerCase() === "retainer";
    let targetMasterId = (req.body.masterSheetId || invoice.masterSheetId)
      ? (extractSheetIdFromUrl(req.body.masterSheetId || invoice.masterSheetId) || req.body.masterSheetId || invoice.masterSheetId)
      : null;

    if (!isRetainerReq) {
      const directCreateRes = await createJobFromInvoiceDirect({
        clientSheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        masterSheetId: targetMasterId || "",
        jobName,
        projectCode,
        revenue,
        directCosts,
        vatYesNo,
        projectType,
        startDate,
        endDate,
        daysToPay: req.body.daysToPay,
        rechargedExpenses: req.body.rechargedExpenses,
        invoice,
      });
      if (directCreateRes?.handled) {
        const endClient = invoice?.client || "";
        const createdJob = jobName || invoice?.job || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directCreateRes.clientName || req.body.clientName || "";
        _resolvedCjiClient = tenantClient;
        if (invoice?.invoiceNo) {
          await resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            invoiceNos: [invoice.invoiceNo],
            sessionId: req.body.sessionId || null,
          }).catch(() => { });
        }
        const logPromise = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Job Created from Invoice",
          summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${directCreateRes.newRowNum})`,
          details: {
            jobName: createdJob,
            endClient,
            clientName: tenantClient,
            invoiceNumber: invoice?.invoiceNo,
            amount: invoice?.amount,
            projectCode,
            revenue,
            row: directCreateRes.newRowNum,
          },
        }).catch(e => console.error("PMA log failed:", e));
        if (typeof waitUntil === "function") {
          try { waitUntil(logPromise); } catch (_) { }
        }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        await invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directCreateRes.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          newRowNum: directCreateRes.newRowNum,
          jobUuid: directCreateRes.jobUuid,
          backgroundProvisioning: false,
        });
      }
    } else {
      const formatSheetDatePre = (dStr) => toSheetDateFormat(dStr);
      const rawInvRech = Math.round((parseFloat(invoice.ofWhichRechgd ?? 0) || 0) * 100) / 100;
      const rawJobRech = Math.round((parseFloat(req.body.rechargedExpenses ?? invoice.ofWhichRechgd) || 0) * 100) / 100;
      const parsedRevPre = (revenue !== undefined && revenue !== null && String(revenue).trim() !== "")
        ? (parseFloat(revenue) || 0)
        : Math.max(0, Math.round(((parseFloat(invoice.amount) || 0) - rawInvRech) * 100) / 100);
      let preDaysToPay = undefined;
      const explicitDaysPre = req.body.daysToPay !== undefined ? req.body.daysToPay : invoice.daysToPay;
      const looksLikeDatePre = (val) => {
        if (!val) return false;
        const s = String(val).trim();
        return /^[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}/.test(s) ||
          /^[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}/.test(s) ||
          /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s) ||
          /[A-Za-z]{3,9}/.test(s);
      };
      if (explicitDaysPre !== undefined && explicitDaysPre !== null && explicitDaysPre !== "" && !looksLikeDatePre(explicitDaysPre)) {
        const parsedDaysPre = parseInt(String(explicitDaysPre).replace(/[^\d-]/g, ""), 10);
        if (!Number.isNaN(parsedDaysPre) && parsedDaysPre >= 0 && parsedDaysPre <= 365) {
          preDaysToPay = Math.min(365, Math.max(0, parsedDaysPre));
        }
      } else if (invoice.sentDate && invoice.dueDate) {
        const sentPre = parseSheetDate(invoice.sentDate);
        const duePre = parseSheetDate(invoice.dueDate);
        if (sentPre && duePre) {
          const diffPre = Math.round((duePre.getTime() - sentPre.getTime()) / 86400000);
          if (!Number.isNaN(diffPre)) {
            if (diffPre > 0) preDaysToPay = Math.min(365, Math.max(0, diffPre));
            else if (invoice.status?.toLowerCase() === "paid") preDaysToPay = 0;
          }
        }
      }
      const directFixedCreate = await createFixedRetainerJobDirect({
        clientSheetId: sheetIdClean,
        masterSheetId: targetMasterId || "",
        clientName: req.body.clientName || "",
        client: invoice.client || "",
        jobName: jobName || invoice.job || "",
        projectCode: projectCode || "",
        monthlyRevenue: parsedRevPre,
        monthlyDirectCosts: parseFloat(directCosts) || 0,
        rechargedExpenses: rawJobRech,
        vat: vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"),
        startDate: formatSheetDatePre(startDate || invoice.sentDate),
        endDate: (endDate && !req.body.noEndDate && !isNoEndDateSentinel(endDate))
          ? formatSheetDatePre(endDate)
          : NO_END_DATE_SHEET_VALUE,
        noEndDate: Boolean(!endDate || req.body.noEndDate || isNoEndDateSentinel(endDate)),
        invoiceSendDay: undefined,
        initialInvoices: [
          {
            amount: parseFloat(invoice.amount) || 0,
            ref: sanitizeFormulaInput(stripSheetTextEscape(invoice.invoiceNo || "")),
            sentDate: formatSheetDatePre(invoice.sentDate),
            daysToPay: preDaysToPay,
            status: canonicalizeInvoiceStatus(invoice.status) || "",
            ofWhichRechgd: rawInvRech > 0 ? rawInvRech : "",
            costMonth: rawInvRech > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "",
          },
        ],
        useJobCostingCols: true,
      });
      if (directFixedCreate?.handled) {
        if (!directFixedCreate.success) {
          return res.status(directFixedCreate.statusCode || 400).json({ success: false, error: directFixedCreate.error || "Failed creating retainer job from invoice" });
        }
        const endClient = invoice?.client || "";
        const createdJob = jobName || invoice?.job || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directFixedCreate.clientName || req.body.clientName || "";
        _resolvedCjiClient = tenantClient;
        if (invoice?.invoiceNo) {
          await resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            invoiceNos: [invoice.invoiceNo],
            sessionId: req.body.sessionId || null,
          }).catch(() => { });
        }
        const logPromise = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Job Created from Invoice",
          summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${directFixedCreate.parentRowNum})`,
          details: {
            jobName: createdJob,
            endClient,
            clientName: tenantClient,
            invoiceNumber: invoice?.invoiceNo,
            amount: invoice?.amount,
            projectCode,
            revenue,
            row: directFixedCreate.parentRowNum,
          },
        }).catch(e => console.error("PMA log failed:", e));
        if (typeof waitUntil === "function") {
          try { waitUntil(logPromise); } catch (_) { }
        }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        await invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directFixedCreate.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          newRowNum: directFixedCreate.parentRowNum,
          jobUuid: directFixedCreate.jobUuid || null,
          backgroundProvisioning: false,
        });
      }
    }

    const [resp, metaResp, tols] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:BJ5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      isRetainerReq
        ? sheets.spreadsheets
          .get(
            {
              spreadsheetId: sheetIdClean,
              fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
            },
            { timeout: 8000, retry: false }
          )
          .catch(() => null)
        : getSheetGid(sheets, sheetIdClean, "Confirmed").catch(() => null),
      (async () => {
        try {
          if (!targetMasterId && sheetIdClean) {
            targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName);
          }
          return await getToleranceValues(sheets, targetMasterId || sheetIdClean);
        } catch (e) {
          return null;
        }
      })(),
    ]);
    const allRows = resp.data.values || [];
    const confirmedSheetMeta = resolveEditableJobSheetMeta(metaResp?.data?.sheets || [], "confirmed");

    // Step 1: Find the last row with active job data
    let lastJobRow = startRow - 1;
    for (let i = startRow - 1; i < allRows.length; i++) {
      const row = allRows[i] || [];
      const hasA = row[0] !== undefined && String(row[0]).trim() !== "";
      const hasB = row[1] !== undefined && String(row[1]).trim() !== "";
      const hasRev = row[32] !== undefined && String(row[32]).trim() !== "";
      const hasRech = hasNonZeroMoney_(row[17]);
      const hasDates = (row[37] !== undefined && String(row[37]).trim() !== "") || (row[38] !== undefined && String(row[38]).trim() !== "");

      let hasSlotData = false;
      for (let c = 41; c <= 61; c++) {
        if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
      }
      if (!hasSlotData) {
        for (let c = 75; c <= 95; c++) {
          if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
        }
      }

      if (hasA || hasB || hasRev || hasDates || hasSlotData || hasRech) {
        lastJobRow = i + 1; // 1-indexed
      }
    }

    // Step 2: Find the FIRST blank row beneath all existing jobs
    let newRow = Math.max(startRow, lastJobRow + 1);
    for (let r = lastJobRow; r < allRows.length; r++) {
      const row = allRows[r] || [];
      const isBlank = [0, 1, 2, 3, 4, 17, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 46, 47, 48, 55, 75, 82, 89].every(idx => {
        const v = row[idx];
        if (idx === 17) return !hasNonZeroMoney_(v);
        return v === undefined || v === null || String(v).trim() === "";
      });
      if (isBlank) {
        newRow = r + 1; // 1-indexed
        break;
      }
    }

    // Read client's default days to pay from DataChgAlert!B52 (Master Sheet)
    let clientDefaultDays = 30;
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    if (!isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
      clientDefaultDays = b52Val;
    }

    // Days to pay calculation and sanitisation:
    // MUST strictly be an integer number of days (defaulting to DataChgAlert!B52), NEVER a date string.
    let finalDaysToPay = clientDefaultDays;
    const explicitDays = req.body.daysToPay !== undefined ? req.body.daysToPay : invoice.daysToPay;

    const looksLikeDate = (val) => {
      if (!val) return false;
      const s = String(val).trim();
      return /^[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}/.test(s) || // ISO YYYY-MM-DD
        /^[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}/.test(s) || // 15-Oct-26
        /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s) || // 15/10/2026
        /[A-Za-z]{3,9}/.test(s); // contains month text
    };

    if (explicitDays !== undefined && explicitDays !== null && explicitDays !== "" && !looksLikeDate(explicitDays)) {
      const parsedDays = parseInt(String(explicitDays).replace(/[^\d-]/g, ""), 10);
      if (!isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365) {
        finalDaysToPay = parsedDays;
      }
    } else if (invoice.sentDate && invoice.dueDate) {
      const sent = parseSheetDate(invoice.sentDate);
      const due = parseSheetDate(invoice.dueDate);
      if (sent && due) {
        const diff = Math.round((due.getTime() - sent.getTime()) / 86400000);
        if (!isNaN(diff)) {
          finalDaysToPay = diff > 0 ? diff : (invoice.status?.toLowerCase() === "paid" ? 0 : clientDefaultDays);
        }
      }
    }

    finalDaysToPay = typeof finalDaysToPay === "number" && !isNaN(finalDaysToPay) ? Math.min(365, Math.max(0, finalDaysToPay)) : clientDefaultDays;

    const formatSheetDate = (dStr) => toSheetDateFormat(dStr);
    const todayFormatted = formatSheetDate(new Date());
    const isRetainer = String(projectType || "").trim().toLowerCase() === "retainer";
    const resolvedRetainerEndDate = (endDate && !req.body.noEndDate && !isNoEndDateSentinel(endDate))
      ? formatSheetDate(endDate)
      : NO_END_DATE_SHEET_VALUE;

    const isJobCosting = isJobCostingStyle({ headers: allRows?.[0] || [] });
    const rawRechgd = req.body.rechargedExpenses ?? invoice.ofWhichRechgd;
    const parsedRechgd = Math.round((parseFloat(rawRechgd) || 0) * 100) / 100;
    const invRechgd = Math.round((parseFloat(invoice.ofWhichRechgd ?? 0) || 0) * 100) / 100;
    const parsedRev = (revenue !== undefined && revenue !== null && String(revenue).trim() !== "")
      ? (parseFloat(revenue) || 0)
      : Math.max(0, Math.round(((parseFloat(invoice.amount) || 0) - invRechgd) * 100) / 100);
    const parsedDir = parseFloat(directCosts) || 0;
    const resolvedStartStr = formatSheetDate(startDate || invoice.sentDate);
    const resolvedEndStr = isRetainer ? resolvedRetainerEndDate : formatSheetDate(endDate || invoice.dueDate);

    const updateData = [
      { range: `Confirmed!A${newRow}`, values: [[sanitizeFormulaInput(invoice.client || "")]] },
      { range: `Confirmed!B${newRow}`, values: [[sanitizeFormulaInput(jobName || invoice.job || "")]] },
      { range: `Confirmed!C${newRow}`, values: [[sanitizeFormulaInput(projectCode || "")]] },
      { range: `Confirmed!D${newRow}`, values: [[todayFormatted]] },
      { range: `Confirmed!AI${newRow}`, values: [[sanitizeFormulaInput(vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"))]] },
      { range: `Confirmed!AJ${newRow}`, values: [[sanitizeFormulaInput(projectType || "Project")]] },
    ];
    if (parsedRechgd > 0) {
      updateData.push({ range: `Confirmed!R${newRow}`, values: [[parsedRechgd]] });
    }

    if (isJobCosting) {
      updateData.push(
        { range: `Confirmed!AG${newRow}`, values: [[parsedRev]] },
        { range: `Confirmed!AL${newRow}`, values: [[resolvedStartStr]] },
        { range: `Confirmed!AM${newRow}`, values: [[resolvedEndStr]] },
      );
      if (parsedDir > 0) {
        updateData.push({ range: `Confirmed!K${newRow}`, values: [[parsedDir]] });
      }
      const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newRow, { hasExplicitContractorCosts: parsedDir > 0 });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        updateData.push({ range: `Confirmed!${fCol}${newRow}`, values: [[fStr]] });
      }
    } else {
      updateData.push(
        { range: `Confirmed!AG${newRow}`, values: [[parsedRev]] },
        { range: `Confirmed!AH${newRow}`, values: [[parsedDir]] },
        { range: `Confirmed!AL${newRow}`, values: [[resolvedStartStr]] },
        { range: `Confirmed!AM${newRow}`, values: [[resolvedEndStr]] },
      );
    }

    let retainerPlan = null;
    if (isRetainer) {
      retainerPlan = buildRetainerChildRowsWritePlan({
        parentRowNum: newRow,
        client: invoice.client || "",
        jobName: jobName || invoice.job || "",
        monthlyRevenue: parsedRev,
        vat: vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"),
        startDate: formatSheetDate(startDate || invoice.sentDate),
        endDate: resolvedRetainerEndDate,
        b51TargetDay: tols?.retainerInvoiceDay || 28,
        defaultDaysToPay: clientDefaultDays,
        retainerDurationMode: tols?.retainerDurationMode || "Raw date rounding",
        initialInvoices: [
          {
            amount: parseFloat(invoice.amount) || 0,
            ref: invoice.invoiceNo || "",
            sentDate: formatSheetDate(invoice.sentDate),
            daysToPay: finalDaysToPay,
            status: canonicalizeInvoiceStatus(invoice.status) || "",
            ofWhichRechgd: invRechgd > 0 ? invRechgd : "",
            costMonth: invRechgd > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "",
          },
        ],
        confirmedTabTitle: "Confirmed",
      });
      if (retainerPlan.writeData.length > 0) {
        updateData.push(...retainerPlan.writeData);
      }
    } else {
      updateData.push(
        { range: `Confirmed!AP${newRow}`, values: [[parseFloat(invoice.amount) || 0]] },
        { range: `Confirmed!AQ${newRow}`, values: [[formatInvoiceRefForSheet(invoice.invoiceNo || "")]] },
        { range: `Confirmed!AR${newRow}`, values: [[formatSheetDate(invoice.sentDate)]] },
        { range: `Confirmed!AS${newRow}`, values: [[finalDaysToPay]] },
        { range: `Confirmed!AT${newRow}`, values: [[formatTextForSheetUserEntered(canonicalizeInvoiceStatus(invoice.status) || "")]] },
        ...(invRechgd > 0 ? [
          { range: `Confirmed!AU${newRow}`, values: [[invRechgd]] },
          { range: `Confirmed!AV${newRow}`, values: [[sanitizeFormulaInput(String(invoice.costMonth || "").trim())]] },
        ] : []),
      );
    }

    // Format / group FIRST while sheet is idle (<1s), then write cell values SECOND so formatting never waits behind formula recalculation
    if (retainerPlan?.rowsToCreate > 0) {
      await groupAndCollapseRetainerChildRows_(
        sheets,
        sheetIdClean,
        retainerPlan.startWriteRow,
        retainerPlan.endWriteRow,
        confirmedSheetMeta
      );
    }
    if (!isRetainer) {
      await resetInvoiceSlotFormatting_(sheets, sheetIdClean, "Confirmed", newRow, 1);
    }
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updateData,
        },
      })
    );

    const endClient = invoice?.client || "";
    const createdJob = jobName || invoice?.job || "Job";
    const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    if (invoice?.invoiceNo) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        invoiceNos: [invoice.invoiceNo],
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const logPromise = logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "INVOICES",
      action: "Job Created from Invoice",
      summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${newRow})`,
      details: {
        jobName: createdJob,
        endClient,
        clientName: tenantClient,
        invoiceNumber: invoice?.invoiceNo,
        amount: invoice?.amount,
        projectCode,
        revenue,
        row: newRow
      }
    }).catch(e => console.error("PMA log failed:", e));
    if (typeof waitUntil === "function") {
      try { waitUntil(logPromise); } catch (_) { }
    }

    memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
    await invalidatePmaClientCache(
      sheetIdClean,
      targetMasterId,
      ["jobs", "invoices", "retainers", "cash"]
    ).catch(() => { });

    return res.status(200).json({ success: true, newRowNum: newRow, backgroundProvisioning: isRetainer });
  } catch (err) {
    console.error("❌ create_job_from_invoice error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleAddNewJob(req, res, sheets) {
  const { clientSheetId, tabName, jobData } = req.body;
  if (!clientSheetId || !jobData || !jobData.jobName) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or required job data" });
  }
  const addJobDateCheck = validateDateRange(jobData.startDate, jobData.endDate, {
    allowNoEndDate: Boolean(
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer" &&
      (jobData.noEndDate || isNoEndDateSentinel(jobData.endDate))
    ),
    requireStart: false,
    requireEnd: false,
  });
  if (!addJobDateCheck.valid) {
    return res.status(400).json({
      success: false,
      error: addJobDateCheck.error || "End date cannot be earlier than start date.",
    });
  }

  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const targetTab = (jobData.status || tabName || "Confirmed") === "Pipeline" ? "Pipeline" : "Confirmed";
    const creationOrigin = normalizeClientJobCreationOrigin(jobData?.creationOrigin, "manual");
    const startRow = 2;

    const isConfirmedRetainer =
      targetTab === "Confirmed" &&
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer";
    const parsedVarTag = parseVariableRetainerTag(jobData.unevenSplit || jobData.splitStr);
    const isVarRetainerMode = Boolean(
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer" &&
      (jobData.isVariableRetainer || String(jobData.retainerMode || "").toLowerCase() === "variable" || parsedVarTag)
    );

    if (isConfirmedRetainer && isVarRetainerMode) {
      const varRes = await createVariableRetainerSeries_(sheets, {
        clientSheetId: sheetIdClean,
        masterSheetId: jobData.masterSheetId || req.body.masterSheetId,
        clientName: req.body.clientName || "",
        client: jobData.client || "",
        jobName: parsedVarTag?.seriesName || jobData.jobName || "",
        projectCode: jobData.projectCode || "",
        leadSource: jobData.leadSource || "",
        productLine: jobData.productLine || "",
        baseRevenue: parsedVarTag?.baseRev ?? (parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0),
        baseDirectCosts: parsedVarTag?.baseDC ?? (parseFloat(jobData.directCosts) || 0),
        vat: jobData.vat || "Yes",
        startDate: jobData.startDate,
        endDate: jobData.endDate,
        noEndDate: Boolean(jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        invoiceSendDay: jobData.invoiceSendDay ?? parsedVarTag?.sendDay ?? null,
        setDateConf: true,
        dateConfirmedOverride: jobData.dateConfirmed ? toSheetDateFormat(jobData.dateConfirmed) : "",
        addedSource: creationOrigin,
      });
      if (!varRes.success) {
        return res.status(400).json({ success: false, error: varRes.error || "Failed to create variable retainer" });
      }
      /** @type {any} */
      const firstUi = varRes.createdRowsForUi?.[0] || {};
      return res.status(200).json({
        success: true,
        targetRow: varRes.firstRowNum,
        targetTab: "Confirmed",
        isVariableRetainer: true,
        childRowCount: varRes.monthCount,
        backgroundProvisioning: false,
        newJob: {
          id: `confirmed_${varRes.firstRowNum}`,
          tabName: "Confirmed",
          status: "Confirmed",
          client: jobData.client || "",
          jobName: firstUi.jobName || varRes.seriesName,
          projectCode: jobData.projectCode || "",
          addedAt: new Date().toISOString(),
          addedSource: creationOrigin,
          copiedToConf: null,
          note: "",
          isVariableRetainer: true,
          varRetainerMeta: parseVariableRetainerTag(firstUi.unevenSplit),
          rows: [firstUi],
        },
        createdRows: varRes.createdRowsForUi,
      });
    }

    if (!isConfirmedRetainer && isVarRetainerMode && !parsedVarTag) {
      jobData.unevenSplit = formatVariableRetainerTag({
        seriesName: jobData.jobName || "",
        baseRev: parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0,
        baseDC: parseFloat(jobData.directCosts) || 0,
        endDate: jobData.endDate,
        noEndDate: Boolean(jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        sendDay: jobData.invoiceSendDay || 28,
      });
    }

    let targetMasterId = (jobData.masterSheetId || req.body.masterSheetId)
      ? (extractSheetIdFromUrl(jobData.masterSheetId || req.body.masterSheetId) || jobData.masterSheetId || req.body.masterSheetId)
      : null;

    if (!isConfirmedRetainer) {
      let fastTols = null;
      try {
        if (!targetMasterId && sheetIdClean) {
          targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName || jobData.client);
        }
        fastTols = await getToleranceValues(sheets, targetMasterId || sheetIdClean);
      } catch { }
      const directNewJob = await addNewJobDirect({
        clientSheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        targetTab,
        jobData,
        defaultDaysToPay: parseInt(fastTols?.defaultDaysToPay, 10) || 30,
        tolerances: fastTols,
        addedSource: creationOrigin,
      });
      if (directNewJob?.handled) {
        const endClient = jobData.client || "";
        const createdJob = jobData.jobName || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const summaryAdditions = [];
        if (jobData.unevenSplit || jobData.splitStr) summaryAdditions.push("custom revenue split");
        if (directNewJob.writtenInvoicesCount > 0) summaryAdditions.push(`${directNewJob.writtenInvoicesCount} invoice(s)`);
        if (directNewJob.writtenExpensesCount > 0) summaryAdditions.push(`${directNewJob.writtenExpensesCount} expense(s)`);
        const detailsExtra = summaryAdditions.length > 0 ? ` with ${summaryAdditions.join(" and ")}` : "";
        const bgNewJobLog = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: directNewJob.clientName || req.body.clientName || "",
          category: "JOB",
          action: "Job Created",
          summary: `Created new ${targetTab} job ${jobIdentifier} (£${parseFloat(jobData.revenue) || 0})${detailsExtra} (Row ${directNewJob.targetRow})`,
          details: {
            tabName: targetTab,
            row: directNewJob.targetRow,
            client: endClient,
            jobName: createdJob,
            projectCode: jobData.projectCode,
            revenue: jobData.revenue,
            directCosts: jobData.directCosts,
            vat: jobData.vat,
            projectRetainer: jobData.projectRetainer,
            productLine: jobData.productLine,
            leadSource: jobData.leadSource,
            startDate: jobData.startDate,
            endDate: jobData.endDate,
            likelihood: jobData.likelihood,
            invoicesCount: directNewJob.writtenInvoicesCount,
            expensesCount: directNewJob.writtenExpensesCount,
            clientName: directNewJob.clientName || req.body.clientName || "",
          },
        }).catch(e => console.error("PMA log failed:", e));
        try { waitUntil(bgNewJobLog); } catch (_) { }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`);
        await invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directNewJob.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          targetRow: directNewJob.targetRow,
          targetTab: directNewJob.targetTab,
          childRowCount: directNewJob.childRowCount || 0,
          jobUuid: directNewJob.jobUuid || null,
          backgroundProvisioning: false,
          newJob: directNewJob.newJob,
        });
      }
    } else if (isConfirmedRetainer && !isVarRetainerMode) {
      const revPre = parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0;
      const dcPre = parseFloat(jobData.directCosts) || 0;
      const directFixedNew = await createFixedRetainerJobDirect({
        clientSheetId: sheetIdClean,
        masterSheetId: targetMasterId || "",
        clientName: req.body.clientName || "",
        client: jobData.client || "",
        jobName: jobData.jobName || "",
        projectCode: jobData.projectCode || "",
        leadSource: jobData.leadSource || "",
        productLine: jobData.productLine || "",
        unevenSplit: jobData.unevenSplit || jobData.splitStr || "",
        dateConfirmed: jobData.dateConfirmed || jobData.dateAdded || new Date(),
        monthlyRevenue: revPre,
        monthlyDirectCosts: dcPre,
        rechargedExpenses: parseFloat(jobData.rechargedExpenses) || 0,
        vat: jobData.vat || "Yes",
        startDate: toSheetDateFormat(jobData.startDate),
        endDate: (jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate))
          ? toSheetDateFormat(jobData.endDate)
          : NO_END_DATE_SHEET_VALUE,
        noEndDate: Boolean(!jobData.endDate || jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        invoiceSendDay: jobData.invoiceSendDay ?? sanitizeInheritedPlaceholderDefaults(jobData?.inheritedPlaceholderDefaults)?.invoiceSendDay ?? null,
        initialInvoices: Array.isArray(jobData.invoices) ? jobData.invoices : [],
        initialExpenses: Array.isArray(jobData.expenses)
          ? jobData.expenses
          : (Array.isArray(jobData.directExpenses) ? jobData.directExpenses : []),
        useJobCostingCols: true,
        fixedVariable: jobData.fixedVariable,
        contractorCosts: jobData.contractorCosts,
        externalCosts: jobData.externalCosts,
        propSuccFeePct: jobData.propSuccFeePct,
        propSuccFeeRec: jobData.propSuccFeeRec,
        invNo: jobData.invNo,
        addedSource: creationOrigin,
      });
      if (directFixedNew?.handled) {
        if (!directFixedNew.success) {
          return res.status(directFixedNew.statusCode || 400).json({ success: false, error: directFixedNew.error || "Failed creating retainer job" });
        }
        const endClient = jobData.client || "";
        const createdJob = jobData.jobName || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directFixedNew.clientName || req.body.clientName || "";
        const bgNewJobLog = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "JOB",
          action: "Job Created",
          summary: `Created new Confirmed job ${jobIdentifier} (£${revPre}) (Row ${directFixedNew.parentRowNum})`,
          details: {
            tabName: "Confirmed",
            row: directFixedNew.parentRowNum,
            client: endClient,
            jobName: createdJob,
            projectCode: jobData.projectCode,
            revenue: jobData.revenue,
            directCosts: jobData.directCosts,
            vat: jobData.vat,
            projectRetainer: jobData.projectRetainer,
            productLine: jobData.productLine,
            leadSource: jobData.leadSource,
            startDate: jobData.startDate,
            endDate: jobData.endDate,
            likelihood: "100%",
            clientName: tenantClient,
          },
        }).catch(e => console.error("PMA log failed:", e));
        try { waitUntil(bgNewJobLog); } catch (_) { }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        await invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directFixedNew.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        const parentUiRow = {
          rowNum: directFixedNew.parentRowNum,
          isParent: true,
          tabName: "Confirmed",
          note: "",
          client: sanitizeFormulaInput(jobData.client || ""),
          jobName: sanitizeFormulaInput(jobData.jobName || ""),
          projectCode: sanitizeFormulaInput(jobData.projectCode || ""),
          dateConf: toSheetDateFormat(jobData.dateConfirmed || new Date()),
          leadSrc: sanitizeFormulaInput(jobData.leadSource || ""),
          unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
          revenue: `£${revPre.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          directCosts: `£${dcPre.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          vat: sanitizeFormulaInput(jobData.vat || "Yes"),
          projectRetainer: "Retainer",
          prodLine: sanitizeFormulaInput(jobData.productLine || ""),
          startDate: toSheetDateFormat(jobData.startDate),
          endDate: (jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate))
            ? toSheetDateFormat(jobData.endDate)
            : NO_END_DATE_SHEET_VALUE,
          likelihood: "100%",
          copiedToConf: null,
          leftToInvoice: "",
          costsOutstanding: "",
          invoiceSlots: [1, 2, 3].map(n => ({ slotNum: n, amount: "", ref: "", sentDate: "", daysToPay: "", status: "", highlighted: false, note: "" })),
          expenseSlots: [1, 2, 3].map(n => ({ slotNum: n, description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: "", highlighted: false, note: "" })),
        };
        return res.status(200).json({
          success: true,
          targetRow: directFixedNew.parentRowNum,
          targetTab: "Confirmed",
          childRowCount: directFixedNew.childRowCount || 0,
          jobUuid: directFixedNew.jobUuid || null,
          backgroundProvisioning: false,
          newJob: {
            id: `confirmed_${directFixedNew.parentRowNum}`,
            jobUuid: directFixedNew.jobUuid || null,
            tabName: "Confirmed",
            status: "Confirmed",
            client: parentUiRow.client,
            jobName: parentUiRow.jobName,
            projectCode: parentUiRow.projectCode,
            addedAt: new Date().toISOString(),
            addedSource: creationOrigin,
            copiedToConf: null,
            note: "",
            rows: [parentUiRow, ...(directFixedNew.childRowsForUi || [])],
          },
        });
      }
    }

    const [resp, metaResp, tols] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A1:CR5000`,
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      isConfirmedRetainer
        ? sheets.spreadsheets
          .get(
            {
              spreadsheetId: sheetIdClean,
              fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
            },
            { timeout: 8000, retry: false }
          )
          .catch(() => null)
        : Promise.resolve(null),
      (async () => {
        try {
          if (!targetMasterId && sheetIdClean) {
            targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName || jobData.client);
          }
          return await getToleranceValues(sheets, targetMasterId || sheetIdClean);
        } catch (e) {
          return null;
        }
      })(),
    ]);
    const allRows = resp.data.values || [];
    const confirmedSheetMeta = (metaResp?.data?.sheets || []).find(
      s => s.properties?.title === targetTab || s.properties?.title === "Confirmed"
    ) || null;

    const isConfTarget = targetTab === "Confirmed";
    // Step 1: Find the last row with active job data
    let lastJobRow = startRow - 1;
    for (let i = startRow - 1; i < allRows.length; i++) {
      const row = allRows[i] || [];
      const hasA = row[0] !== undefined && String(row[0]).trim() !== "";
      const hasB = row[1] !== undefined && String(row[1]).trim() !== "";
      const hasRech = isConfTarget && hasNonZeroMoney_(row[17]);
      const hasRev = row[32] !== undefined && String(row[32]).trim() !== "";
      const hasDates = (row[37] !== undefined && String(row[37]).trim() !== "") || (row[38] !== undefined && String(row[38]).trim() !== "");

      let hasSlotData = false;
      const maxInvCol = isConfTarget ? 61 : 59;
      for (let c = 41; c <= maxInvCol; c++) {
        if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
      }
      if (!hasSlotData) {
        for (let c = 75; c <= 95; c++) {
          if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
        }
      }

      if (hasA || hasB || hasRev || hasDates || hasSlotData || hasRech) {
        lastJobRow = i + 1; // 1-indexed
      }
    }

    // Step 2: Find the FIRST blank row beneath all existing jobs
    let targetRow = Math.max(startRow, lastJobRow + 1);
    const blankCheckCols = isConfTarget
      ? [0, 1, 2, 3, 4, 17, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 46, 47, 48, 55, 75, 82, 89]
      : [0, 1, 2, 3, 4, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 48, 55, 75, 82, 89];
    for (let r = lastJobRow; r < allRows.length; r++) {
      const row = allRows[r] || [];
      const isBlank = blankCheckCols.every(idx => {
        const v = row[idx];
        if (idx === 17) return !hasNonZeroMoney_(v);
        return v === undefined || v === null || String(v).trim() === "";
      });
      if (isBlank) {
        targetRow = r + 1; // 1-indexed
        break;
      }
    }

    const formatSheetDate = (dStr) => toSheetDateFormat(dStr);
    const isRetainerJob = String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer";
    const resolvedEndDate = isRetainerJob
      ? ((jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate)) ? formatSheetDate(jobData.endDate) : NO_END_DATE_SHEET_VALUE)
      : (isNoEndDateSentinel(jobData.endDate) ? NO_END_DATE_SHEET_VALUE : formatSheetDate(jobData.endDate));

    const isJobCosting = isJobCostingStyle({ headers: allRows?.[0] || [] });
    const parsedRev = parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0;
    const parsedDir = parseFloat(jobData.directCosts) || 0;
    const resolvedStartStr = formatSheetDate(jobData.startDate);

    const updateData = [
      { range: `${targetTab}!A${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.client || "")]] },
      { range: `${targetTab}!B${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.jobName || "")]] },
      { range: `${targetTab}!C${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.projectCode || "")]] },
      { range: `${targetTab}!D${targetRow}`, values: [[formatSheetDate(jobData.dateConfirmed || jobData.dateAdded || new Date())]] },
      { range: `${targetTab}!E${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.leadSource || "")]] },
      { range: `${targetTab}!AI${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.vat || "Yes")]] },
      { range: `${targetTab}!AJ${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.projectRetainer || "Project")]] },
      { range: `${targetTab}!AK${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.productLine || "")]] },
    ];

    const parsedRechgd = isConfTarget ? (Math.round((parseFloat(jobData.rechargedExpenses) || 0) * 100) / 100) : 0;
    if (isConfTarget && jobData.rechargedExpenses !== undefined && String(jobData.rechargedExpenses).trim() !== "") {
      updateData.push({ range: `${targetTab}!R${targetRow}`, values: [[parsedRechgd]] });
    }

    if (isJobCosting) {
      updateData.push(
        { range: `${targetTab}!AG${targetRow}`, values: [[parsedRev]] },
        { range: `${targetTab}!AL${targetRow}`, values: [[resolvedStartStr]] },
        { range: `${targetTab}!AM${targetRow}`, values: [[resolvedEndDate]] },
      );
      const hasExplicitContractor =
        (jobData.contractorCosts !== undefined && String(jobData.contractorCosts).trim() !== "") ||
        (jobData.contractorCosts === undefined && parsedDir > 0);
      if (hasExplicitContractor) {
        const cVal = jobData.contractorCosts !== undefined
          ? (parseFloat(String(jobData.contractorCosts).replace(/[£$€,\s]/g, "")) || 0)
          : parsedDir;
        updateData.push({ range: `${targetTab}!K${targetRow}`, values: [[cVal]] });
      }
      if (jobData.externalCosts !== undefined && String(jobData.externalCosts).trim() !== "") {
        updateData.push({
          range: `${targetTab}!Q${targetRow}`,
          values: [[parseFloat(String(jobData.externalCosts).replace(/[£$€,\s]/g, "")) || 0]],
        });
      }
      const jcFormulas = getJobCostingRowFormulasLetterMap(targetTab, targetRow, { hasExplicitContractorCosts: hasExplicitContractor });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        updateData.push({ range: `${targetTab}!${fCol}${targetRow}`, values: [[fStr]] });
      }
    } else {
      updateData.push(
        { range: `${targetTab}!AG${targetRow}`, values: [[parseFloat(jobData.revenue) || 0]] },
        { range: `${targetTab}!AH${targetRow}`, values: [[parsedDir]] },
        { range: `${targetTab}!AL${targetRow}`, values: [[resolvedStartStr]] },
        { range: `${targetTab}!AM${targetRow}`, values: [[resolvedEndDate]] },
      );
    }

    if (jobData.unevenSplit || jobData.splitStr) {
      const splitVal = sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || "");
      if (splitVal) {
        if (String(splitVal).trim().toLowerCase().startsWith("[split]")) {
          const splitAllowed = await isClientUnevenSplitEnabled_(sheets, sheetIdClean);
          if (!splitAllowed) {
            return res.status(400).json({
              success: false,
              error: "Uneven revenue splits are not enabled for this client.",
            });
          }
        }
        updateData.push({ range: `${targetTab}!AE${targetRow}`, values: [[splitVal]] });
      }
    }

    if (targetTab === "Pipeline" && jobData.likelihood !== undefined && jobData.likelihood !== null && jobData.likelihood !== "") {
      const normalizedL = normalizeLikelihoodInput(jobData.likelihood);
      if (normalizedL) {
        updateData.push({ range: `${targetTab}!AN${targetRow}`, values: [[normalizedL]] });
      }
    }

    // Read client's default days to pay from DataChgAlert!B52 (Master Sheet)
    let clientDefaultDays = 30;
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    if (!isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
      clientDefaultDays = b52Val;
    }

    // Invoice Slots - skipped on parent row for Confirmed Retainers (handled on child rows in background)
    const invoiceSlotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    };
    const finalInvoicesList = [];
    let writtenInvoicesCount = 0;
    if (!isConfirmedRetainer && jobData.invoices && Array.isArray(jobData.invoices)) {
      jobData.invoices.forEach((inv, idx) => {
        const amt = parseFloat(inv.amount) || 0;
        const rechAmt = isConfTarget ? (Math.round((parseFloat(inv.ofWhichRechgd) || 0) * 100) / 100) : 0;
        const costMonth = (isConfTarget && rechAmt > 0) ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
        const ref = formatInvoiceRefForSheet(inv.invoiceNo || "");
        const sent = formatSheetDate(inv.sentDate);
        let days = clientDefaultDays;
        if (inv.daysToPay !== undefined && inv.daysToPay !== null && inv.daysToPay !== "") {
          const sDays = String(inv.daysToPay).trim();
          if (!/^[0-9]{4}[-/]/.test(sDays) && !/[A-Za-z]{3}/.test(sDays)) {
            const p = parseInt(sDays.replace(/[^\d-]/g, ""), 10);
            if (!isNaN(p) && p >= 0 && p <= 365) days = p;
          }
        }
        const st = formatTextForSheetUserEntered(canonicalizeInvoiceStatus(inv.status) || "");
        if (amt > 0 || rechAmt > 0 || ref || sent || st) {
          writtenInvoicesCount++;
          const rowOffset = inv.rowOffset !== undefined ? inv.rowOffset : Math.floor(idx / 3);
          const slotNum = inv.slotNum || ((idx % 3) + 1);
          finalInvoicesList.push({ rowOffset, slotNum, amt, ref, sent, days, st, ofWhichRechgd: rechAmt, costMonth });
        }
      });
    }

    const isPipelineFixedRetainer =
      !isConfTarget &&
      isRetainerJob &&
      !parseVariableRetainerTag(jobData.unevenSplit || jobData.splitStr);
    const inherited = sanitizeInheritedPlaceholderDefaults(jobData?.inheritedPlaceholderDefaults);

    const billableRev = Math.round(((parseFloat(jobData.revenue ?? jobData.jobRevenue) || 0) + parsedRechgd) * 100) / 100;
    if (!isConfirmedRetainer && writtenInvoicesCount === 0 && billableRev > 0) {
      const feeRev = parseFloat(jobData.revenue ?? jobData.jobRevenue) || 0;
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      if (isPipelineFixedRetainer) {
        const defaultInvDay = parseInt(tols?.retainerInvoiceDay, 10) > 0 ? parseInt(tols.retainerInvoiceDay, 10) : 28;
        const retInvDay = inherited?.invoiceSendDay || defaultInvDay;
        const baseD = startDate instanceof Date && !isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let invDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retInvDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (invDate < curMonthStart) invDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: invDate, amt: feeRev }];
      } else {
        allocations = feeRev > 0
          ? calculateRevenueSplit(feeRev, tols?.invoiceLogicMode || "50-50", startDate, endDate, tols?.retainerInvoiceDay || 28, 0)
          : [{ date: endDate || startDate, amt: 0 }];
      }
      if (parsedRechgd > 0 && allocations.length > 0) {
        allocations[allocations.length - 1].amt = Math.round(((allocations[allocations.length - 1].amt || 0) + parsedRechgd) * 100) / 100;
      }

      const invDaysDefault = inherited?.invoiceDaysToPay ?? clientDefaultDays;
      allocations.forEach((alloc, idx) => {
        writtenInvoicesCount++;
        const autoRef = generateAutoPlaceholderRef_("PLACE-INV");
        const sent = toSheetDateFormat(alloc.date);
        const rowOffset = Math.floor(idx / 3);
        const slotNum = (idx % 3) + 1;
        const isLast = idx === allocations.length - 1;
        finalInvoicesList.push({
          rowOffset,
          slotNum,
          amt: alloc.amt,
          ref: autoRef,
          sent,
          days: invDaysDefault,
          st: "",
          ofWhichRechgd: (isConfTarget && isLast && parsedRechgd > 0) ? parsedRechgd : 0,
          costMonth: "",
        });
      });
    }

    // Expense / Direct Cost Slots
    const expenseSlotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
    };
    const finalExpensesList = [];
    let writtenExpensesCount = 0;
    if (jobData.expenses && Array.isArray(jobData.expenses)) {
      jobData.expenses.forEach((exp, idx) => {
        const desc = formatTextForSheetUserEntered(exp.description || "");
        const amt = parseFloat(exp.amount) || 0;
        const vatVal = formatTextForSheetUserEntered(exp.vat || "No");
        const dt = formatSheetDate(exp.date);
        let dp = clientDefaultDays;
        if (exp.daysToPay !== undefined && exp.daysToPay !== null && exp.daysToPay !== "") {
          const sDp = String(exp.daysToPay).trim();
          if (!/^[0-9]{4}[-/]/.test(sDp) && !/[A-Za-z]{3}/.test(sDp)) {
            const p = parseInt(sDp.replace(/[^\d-]/g, ""), 10);
            if (!isNaN(p) && p >= 0 && p <= 365) dp = p;
          }
        }
        const st = formatTextForSheetUserEntered(canonicalizeExpenseStatus(exp.status) || "");
        const txId = formatTextForSheetUserEntered(exp.transactionId || "");
        if (amt > 0 || desc || dt || txId) {
          writtenExpensesCount++;
          const rowOffset = exp.rowOffset !== undefined ? exp.rowOffset : Math.floor(idx / 3);
          const slotNum = exp.slotNum || ((idx % 3) + 1);
          finalExpensesList.push({ rowOffset, slotNum, desc, amt, vatVal, dt, dp, st, txId });
        }
      });
    }

    if (!isConfirmedRetainer && writtenExpensesCount === 0 && (parseFloat(jobData.directCosts) || 0) > 0) {
      const dc = parseFloat(jobData.directCosts) || 0;
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      let placeholderDesc = "Placeholder - Direct cost";
      if (isPipelineFixedRetainer) {
        const defaultExpDay = parseInt(tols?.retainerExpenseDay, 10) > 0 ? parseInt(tols.retainerExpenseDay, 10) : 28;
        const retExpDay = inherited?.expenseRecDay || defaultExpDay;
        const baseD = startDate instanceof Date && !isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let expDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retExpDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (expDate < curMonthStart) expDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: expDate, amt: dc }];
        placeholderDesc = "Placeholder Entry - Retainer Direct Cost";
      } else {
        allocations = calculateRevenueSplit(dc, tols?.expenseLogicMode || "100 at start", startDate, endDate, tols?.retainerExpenseDay || 28, 0);
      }

      const expVatResolved = resolveDirectCostPlaceholderVat({
        directCostVatOverride: inherited?.directCostVat || "",
        defaultDirectCostVat: tols?.defaultDirectCostVat,
        jobVat: jobData.vat || "Yes",
      });
      const expDaysDefault = inherited?.expenseDaysToPay ?? clientDefaultDays;
      allocations.forEach((alloc, idx) => {
        writtenExpensesCount++;
        const autoId = generateAutoPlaceholderRef_("PLACE-EXP");
        const dt = toSheetDateFormat(alloc.date);
        const rowOffset = Math.floor(idx / 3);
        const slotNum = (idx % 3) + 1;
        finalExpensesList.push({ rowOffset, slotNum, desc: placeholderDesc, amt: alloc.amt, vatVal: sanitizeFormulaInput(expVatResolved), dt, dp: expDaysDefault, st: "", txId: autoId });
      });
    }

    // Determine child rows needed for overflow invoices/expenses (more than 3 of either)
    const maxInvRowOffset = finalInvoicesList.reduce((max, i) => Math.max(max, i.rowOffset), 0);
    const maxExpRowOffset = finalExpensesList.reduce((max, e) => Math.max(max, e.rowOffset), 0);
    const nonRetainerChildRowsCount = isConfirmedRetainer ? 0 : Math.max(maxInvRowOffset, maxExpRowOffset, 0);

    if (nonRetainerChildRowsCount > 0) {
      for (let c = 1; c <= nonRetainerChildRowsCount; c++) {
        const cRow = targetRow + c;
        updateData.push(
          { range: `${targetTab}!A${cRow}`, values: [[formatTextForSheetUserEntered(jobData.client || "")]] },
          { range: `${targetTab}!B${cRow}`, values: [[formatTextForSheetUserEntered(jobData.jobName || "")]] },
          { range: `${targetTab}!AI${cRow}`, values: [[formatTextForSheetUserEntered(jobData.vat || "Yes")]] }
        );
      }
    }

    for (const inv of finalInvoicesList) {
      const rNum = targetRow + inv.rowOffset;
      const sCols = invoiceSlotCols[inv.slotNum];
      if (sCols) {
        updateData.push(
          { range: `${targetTab}!${sCols.a}${rNum}`, values: [[inv.amt]] },
          { range: `${targetTab}!${sCols.ref}${rNum}`, values: [[inv.ref]] },
          { range: `${targetTab}!${sCols.sent}${rNum}`, values: [[inv.sent]] },
          { range: `${targetTab}!${sCols.days}${rNum}`, values: [[inv.days]] },
          { range: `${targetTab}!${sCols.st}${rNum}`, values: [[inv.st]] },
          ...(isConfTarget && inv.ofWhichRechgd > 0 ? [
            { range: `${targetTab}!${sCols.rech}${rNum}`, values: [[inv.ofWhichRechgd]] },
            { range: `${targetTab}!${sCols.cm}${rNum}`, values: [[inv.costMonth || ""]] },
          ] : []),
        );
      }
    }

    for (const exp of finalExpensesList) {
      const rNum = targetRow + exp.rowOffset;
      const eCols = expenseSlotCols[exp.slotNum];
      if (eCols) {
        updateData.push(
          { range: `${targetTab}!${eCols.d}${rNum}`, values: [[exp.desc]] },
          { range: `${targetTab}!${eCols.a}${rNum}`, values: [[exp.amt]] },
          { range: `${targetTab}!${eCols.v}${rNum}`, values: [[exp.vatVal]] },
          { range: `${targetTab}!${eCols.dt}${rNum}`, values: [[exp.dt]] },
          { range: `${targetTab}!${eCols.dp}${rNum}`, values: [[exp.dp]] },
          { range: `${targetTab}!${eCols.st}${rNum}`, values: [[exp.st]] },
          { range: `${targetTab}!${eCols.id}${rNum}`, values: [[exp.txId]] }
        );
      }
    }

    let retainerPlan = null;
    if (isConfirmedRetainer) {
      retainerPlan = buildRetainerChildRowsWritePlan({
        parentRowNum: targetRow,
        client: jobData.client || "",
        jobName: jobData.jobName || "",
        monthlyRevenue: parseFloat(jobData.revenue) || 0,
        vat: jobData.vat || "Yes",
        startDate: formatSheetDate(jobData.startDate),
        endDate: resolvedEndDate,
        b51TargetDay: tols?.retainerInvoiceDay || 28,
        defaultDaysToPay: clientDefaultDays,
        retainerDurationMode: tols?.retainerDurationMode || "Raw date rounding",
        initialInvoices: Array.isArray(jobData.invoices) ? jobData.invoices : [],
        confirmedTabTitle: targetTab,
      });
      if (retainerPlan.writeData.length > 0) {
        updateData.push(...retainerPlan.writeData);
      }
    }

    // Group FIRST while sheet is idle (<1s), then write cell values SECOND so grouping never waits behind formula recalculation
    if (retainerPlan?.rowsToCreate > 0) {
      await groupAndCollapseRetainerChildRows_(
        sheets,
        sheetIdClean,
        retainerPlan.startWriteRow,
        retainerPlan.endWriteRow,
        confirmedSheetMeta
      );
    } else if (nonRetainerChildRowsCount > 0) {
      try {
        await groupAndCollapseRetainerChildRows_(
          sheets,
          sheetIdClean,
          targetRow + 1,
          targetRow + nonRetainerChildRowsCount,
          confirmedSheetMeta
        );
      } catch (gErr) {
        console.warn("Non-retainer child row grouping warning:", gErr.message);
      }
    }
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updateData,
        },
      })
    );

    const endClient = jobData.client || "";
    const createdJob = jobData.jobName || "Job";
    const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;

    const summaryAdditions = [];
    if (jobData.unevenSplit || jobData.splitStr) summaryAdditions.push("custom revenue split");
    if (writtenInvoicesCount > 0) summaryAdditions.push(`${writtenInvoicesCount} invoice(s)`);
    if (writtenExpensesCount > 0) summaryAdditions.push(`${writtenExpensesCount} expense(s)`);
    const detailsExtra = summaryAdditions.length > 0 ? ` with ${summaryAdditions.join(" and ")}` : "";

    const logPromise = (async () => {
      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "JOB",
        action: "Job Created",
        summary: `Created new ${targetTab} job ${jobIdentifier} (£${parseFloat(jobData.revenue) || 0})${detailsExtra} (Row ${targetRow})`,
        details: {
          tabName: targetTab,
          row: targetRow,
          client: endClient,
          jobName: createdJob,
          projectCode: jobData.projectCode,
          revenue: jobData.revenue,
          directCosts: jobData.directCosts,
          vat: jobData.vat,
          projectRetainer: jobData.projectRetainer,
          productLine: jobData.productLine,
          leadSource: jobData.leadSource,
          startDate: jobData.startDate,
          endDate: jobData.endDate,
          likelihood: jobData.likelihood,
          invoicesCount: writtenInvoicesCount,
          expensesCount: writtenExpensesCount,
          clientName: tenantClient
        }
      });
    })().catch(e => console.error("PMA log failed:", e));
    if (typeof waitUntil === "function") {
      try { waitUntil(logPromise); } catch (_) { }
    }

    // Clear any deleted_job_rows tombstones and invalidate PMA job caches immediately so the new job is visible right away
    memoryCache.del(`deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`);
    await invalidatePmaClientCache(sheetIdClean, targetMasterId, ["jobs", "invoices", "retainers", "cash"]).catch(() => { });

    const formattedDateConf = formatSheetDate(jobData.dateConfirmed || jobData.dateAdded || new Date());
    const formattedStartDate = formatSheetDate(jobData.startDate);
    const formattedRev = parseFloat(jobData.revenue) || 0;
    const formattedDc = parseFloat(jobData.directCosts) || 0;
    const formattedVat = sanitizeFormulaInput(jobData.vat || "Yes");
    const formattedType = sanitizeFormulaInput(jobData.projectRetainer || "Project");
    const formattedProdLine = sanitizeFormulaInput(jobData.productLine || "");
    const formattedLeadSrc = sanitizeFormulaInput(jobData.leadSource || "");
    const formattedCode = sanitizeFormulaInput(jobData.projectCode || "");
    const formattedClient = sanitizeFormulaInput(jobData.client || "");
    const formattedJobName = sanitizeFormulaInput(jobData.jobName || "");
    const formattedLikelihood = targetTab === "Pipeline"
      ? (normalizeLikelihoodInput(jobData.likelihood) || "50%")
      : "100%";

    const totalInvoicedAmt = finalInvoicesList.reduce((sum, i) => sum + (parseFloat(i.amt) || 0), 0);
    const totalExpensesAmt = finalExpensesList.reduce((sum, e) => sum + (parseFloat(e.amt) || 0), 0);

    const nonRetainerRows = [];
    for (let rIdx = 0; rIdx <= nonRetainerChildRowsCount; rIdx++) {
      const thisRowNum = targetRow + rIdx;
      const isParent = rIdx === 0;

      const rowInvoices = finalInvoicesList.filter(i => i.rowOffset === rIdx);
      const rowExpenses = finalExpensesList.filter(e => e.rowOffset === rIdx);

      const invoiceSlots = [1, 2, 3].map(n => {
        const inv = rowInvoices.find(i => i.slotNum === n);
        return {
          slotNum: n,
          amount: inv?.amt ? `£${parseFloat(inv.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          ref: inv?.ref || "",
          sentDate: inv?.sent || "",
          daysToPay: inv?.days !== undefined ? String(inv.days) : "",
          status: inv?.st ? canonicalizeInvoiceStatus(inv.st) : "",
          ofWhichRechgd: isConfTarget && inv?.ofWhichRechgd > 0 ? `£${parseFloat(inv.ofWhichRechgd).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          costMonth: isConfTarget && inv?.ofWhichRechgd > 0 ? (inv?.costMonth || "") : "",
          highlighted: false,
          note: ""
        };
      });

      const expenseSlots = [1, 2, 3].map(n => {
        const exp = rowExpenses.find(e => e.slotNum === n);
        return {
          slotNum: n,
          description: exp?.desc || "",
          amount: exp?.amt ? `£${parseFloat(exp.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          vat: exp?.vatVal || "",
          date: exp?.dt || "",
          daysToPay: exp?.dp !== undefined ? String(exp.dp) : "",
          status: exp?.st ? canonicalizeExpenseStatus(exp.st) : "",
          transactionId: exp?.txId || "",
          highlighted: false,
          note: ""
        };
      });

      if (isParent) {
        nonRetainerRows.push({
          rowNum: thisRowNum,
          isParent: true,
          tabName: targetTab,
          note: "",
          client: formattedClient,
          jobName: formattedJobName,
          projectCode: formattedCode,
          dateConf: formattedDateConf,
          leadSrc: formattedLeadSrc,
          unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
          rechargedExpenses: isConfTarget && parsedRechgd > 0 ? `£${parsedRechgd.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          revenue: `£${formattedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          directCosts: `£${formattedDc.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          vat: formattedVat,
          projectRetainer: formattedType,
          prodLine: formattedProdLine,
          startDate: formattedStartDate,
          endDate: resolvedEndDate,
          likelihood: formattedLikelihood,
          copiedToConf: targetTab === "Pipeline" ? "" : null,
          leftToInvoice: `£${Math.max(0, (formattedRev + parsedRechgd) - totalInvoicedAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          costsOutstanding: `£${Math.max(0, formattedDc - totalExpensesAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          invoiceSlots,
          expenseSlots,
        });
      } else {
        nonRetainerRows.push({
          rowNum: thisRowNum,
          isParent: false,
          tabName: targetTab,
          note: "",
          client: formattedClient,
          jobName: formattedJobName,
          projectCode: formattedCode,
          vat: formattedVat,
          invoiceSlots,
          expenseSlots,
        });
      }
    }

    const newJob = {
      id: `${targetTab.toLowerCase()}_${targetRow}`,
      tabName: targetTab,
      status: targetTab,
      client: formattedClient,
      jobName: formattedJobName,
      projectCode: formattedCode,
      copiedToConf: targetTab === "Pipeline" ? "" : null,
      note: "",
      rows: isConfirmedRetainer
        ? [
          {
            rowNum: targetRow,
            isParent: true,
            tabName: targetTab,
            note: "",
            client: formattedClient,
            jobName: formattedJobName,
            projectCode: formattedCode,
            dateConf: formattedDateConf,
            leadSrc: formattedLeadSrc,
            unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
            revenue: `£${formattedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            directCosts: `£${formattedDc.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            vat: formattedVat,
            projectRetainer: formattedType,
            prodLine: formattedProdLine,
            startDate: formattedStartDate,
            endDate: resolvedEndDate,
            likelihood: formattedLikelihood,
            copiedToConf: /** @type {string} */ (targetTab) === "Pipeline" ? "" : null,
            leftToInvoice: "",
            costsOutstanding: "",
            invoiceSlots: [1, 2, 3].map(n => ({
              slotNum: n,
              amount: "",
              ref: "",
              sentDate: "",
              daysToPay: "",
              status: "",
              highlighted: false,
              note: ""
            })),
            expenseSlots: [1, 2, 3].map(n => ({
              slotNum: n,
              description: "",
              amount: "",
              vat: "",
              date: "",
              daysToPay: "",
              status: "",
              transactionId: "",
              highlighted: false,
              note: ""
            })),
          },
          ...(retainerPlan?.childRowsForUi || []),
        ]
        : nonRetainerRows
    };

    return res.status(200).json({
      success: true,
      targetRow,
      targetTab,
      childRowCount: retainerPlan?.rowsToCreate || 0,
      backgroundProvisioning: false,
      newJob,
    });
  } catch (err) {
    console.error("❌ add_new_job error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleMarkPipelineCopied(req, res, sheets) {
  const { clientSheetId: pipeClientSheetId, pipelineRow, jobUuid } = req.body;
  let parsedPipeRow = parseInt(pipelineRow, 10);
  if (!pipeClientSheetId || (!jobUuid && (!pipelineRow || isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 1000000))) {
    return res.status(400).json({ success: false, error: "Missing or invalid clientSheetId or pipelineRow" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(pipeClientSheetId) || pipeClientSheetId;
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body?.clientName || "",
        jobUuid,
        expectedTabName: "Pipeline",
        fallbackRowNum: pipelineRow,
      });
      if (anchor?.resolved && anchor.parentRowNum) {
        parsedPipeRow = anchor.parentRowNum;
      }
    }
    if (!jobUuid && (!parsedPipeRow || isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 1000000)) {
      return res.status(400).json({ success: false, error: "Missing or invalid clientSheetId or pipelineRow" });
    }

    const directPipeRes = await markPipelineCopiedDirect({
      clientSheetId: sheetIdClean,
      pipelineRow: parsedPipeRow,
      jobUuid: jobUuid || null,
      clientName: req.body?.clientName || "",
      endClientName: req.body?.endClientName || "",
      jobName: req.body?.jobName || "",
      projectCode: req.body?.projectCode || "",
    });
    if (directPipeRes?.handled) {
      await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "cash"]);
      return res.status(200).json({ success: true });
    }
    if (Number.isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 1000000) {
      return res.status(404).json({ success: false, error: "Pipeline job not found." });
    }

    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Pipeline!DD${parsedPipeRow}`,
      valueInputOption: "RAW",
      requestBody: { values: [["Yes"]] },
    });

    await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "cash"]);

    console.log(`  ✅ mark_pipeline_copied: wrote Yes to Pipeline!DD${parsedPipeRow}`);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ mark_pipeline_copied error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleDeleteDirectJob(req, res, sheets) {
  const { clientSheetId, tabName, rowNums, clientName, jobName, endClientName, jobUuid } = req.body;
  if (!clientSheetId || (!jobUuid && (!rowNums || !Array.isArray(rowNums) || rowNums.length === 0))) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNums" });
  }

  const targetTab = tabName ? String(tabName).trim() : "Confirmed";
  if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName" });
  }
  const minJobRow = 2;
  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;

  const isSysAdminDel = Boolean(
    !req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin")
  );
  const allowAdminCrmOverride = Boolean(isSysAdminDel && req.body?.crmOverride === true);

  try {
    const directDel = await deleteJobDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      targetTab,
      jobUuid: jobUuid || null,
      rowNum: Array.isArray(rowNums) && rowNums.length > 0 ? rowNums[0] : null,
      checkCrmGuard: !allowAdminCrmOverride,
      expectedEndClientName: endClientName || "",
      expectedJobName: jobName || "",
    });
    if (directDel?.blockedByCrmGuard) {
      const rawBlocked = directDel.error || "Cannot delete a CRM-linked job directly.";
      return res.status(directDel.statusCode || 409).json({
        success: false,
        error: isSysAdminDel ? rawBlocked : sanitizeSpreadsheetTerms(rawBlocked),
      });
    }
    if (directDel?.statusCode && !directDel?.success) {
      const rawErr = directDel.error || "Could not delete job.";
      return res.status(directDel.statusCode).json({
        success: false,
        error: isSysAdminDel ? rawErr : sanitizeSpreadsheetTerms(rawErr),
      });
    }
    if (directDel?.handled) {
      const delCacheKey = `deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`;
      const prevDel = memoryCache.get(delCacheKey) || [];
      const delClientLower = String(directDel.endClient || endClientName || "").trim().toLowerCase();
      const delJobLower = String(directDel.jobName || jobName || "").trim().toLowerCase();
      const newSigs = (directDel.rowsToClear || []).map((r) => `${Number(r)}:${delClientLower}:${delJobLower}`);
      memoryCache.set(delCacheKey, Array.from(new Set([...prevDel, ...newSigs])), 15);

      if (!directDel.didInvalidateCache) {
        await invalidatePmaClientCache(
          sheetIdClean,
          directDel.masterSheetId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });
      }

      if (targetTab === "Confirmed" && (directDel.clientName || clientName)) {
        const delInvNos = (directDel.unassignedInvoices || []).map((u) => u?.invoiceNo).filter(Boolean);
        const delExpIds = (directDel.unassignedExpenses || []).map((u) => u?.appId).filter(Boolean);
        if (delInvNos.length > 0 || delExpIds.length > 0) {
          await reopenUnassignedAlertsInMemory(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: directDel.clientName || clientName,
            clientSheetId: sheetIdClean,
            invoiceNos: delInvNos,
            expenseIds: delExpIds,
          }).catch(() => { });
        }
      }

      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directDel.clientName || clientName || "",
        category: "JOBS",
        action: "JOB_DELETED",
        summary: `Deleted job "${(directDel.endClient || endClientName) ? `${directDel.endClient || endClientName} - ` : ""}${directDel.jobName || jobName || "Job"}" from ${targetTab} (cleared ${directDel.clearedRowsCount} row${directDel.clearedRowsCount === 1 ? "" : "s"}: ${(directDel.rowsToClear || []).join(", ")})`,
        details: {
          jobName: directDel.jobName || jobName,
          endClientName: directDel.endClient || endClientName,
          tabName: targetTab,
          clearedRows: directDel.rowsToClear,
          jobUuid: directDel.jobUuid,
        },
      }).catch((e) => console.error("PMA log failed:", e));

      return res.status(200).json({ success: true, unassignedInvoices: directDel.unassignedInvoices, didInvalidateCache: true });
    }

    const anchor = jobUuid
      ? await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: clientName || "",
        jobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: Array.isArray(rowNums) ? rowNums[0] : null,
      })
      : null;
    const effectiveRowNums =
      anchor?.resolved && Array.isArray(anchor.rowNums) && anchor.rowNums.length > 0
        ? anchor.rowNums
        : (Array.isArray(rowNums) ? rowNums : []);
    if (effectiveRowNums.length === 0) {
      return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNums" });
    }
    const unassignedInvoices = [];
    const unassignedExpenseIds = [];
    const validScanRows = effectiveRowNums.map(Number).filter(n => n >= minJobRow);
    const minR = validScanRows.length > 0 ? Math.min(...validScanRows) : minJobRow;
    const maxR = validScanRows.length > 0 ? Math.max(...validScanRows) : minJobRow;

    const [scanResp, metaResp] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: sheetIdClean,
          ranges: [`${targetTab}!AP${minR}:${targetTab === "Confirmed" ? "CR" : "BH"}${maxR}`, `${targetTab}!A1:M1`],
          valueRenderOption: "UNFORMATTED_VALUE"
        })
      ).catch((e) => {
        console.warn("Pre-delete scan for real invoices failed (non-fatal):", e.message);
        return null;
      }),
      rowNums.length > 0
        ? withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            fields: "sheets(properties,rowGroups)",
          })
        ).catch(() => null)
        : Promise.resolve(null),
    ]);

    const scanData = scanResp?.data?.valueRanges?.[0]?.values || scanResp?.data?.values || [];
    const headerRow = scanResp?.data?.valueRanges?.[1]?.values?.[0] || [];
    const isJobCosting = isJobCostingStyle({ headers: headerRow });
    for (const rNum of validScanRows) {
      const rIdx = Number(rNum) - minR;
      const rowVals = scanData[rIdx] || [];
      for (let s = 1; s <= 3; s++) {
        const base = s === 1 ? 0 : s === 2 ? 7 : 14;
        const a = rowVals[base];
        const ref = String(rowVals[base + 1] || "").trim();
        const sent = rowVals[base + 2];
        const st = String(rowVals[base + 4] || "").trim();
        if (ref && !isPlaceholderInvoice(ref, st)) {
          unassignedInvoices.push({
            invoiceNo: ref,
            amount: parseFloat(a) || 0,
            sentDate: sent || "",
            status: st || "",
            slotNum: s,
            rowNum: rNum
          });
        }
      }
      if (targetTab === "Confirmed") {
        for (const base of [34, 41, 48]) {
          const extId = String(rowVals[base + 6] || "").trim();
          if (extId && !isPlaceholderExpense(extId, String(rowVals[base] || ""), String(rowVals[base + 5] || ""))) {
            unassignedExpenseIds.push(extId);
          }
        }
      }
    }

    // 1. Clean up dimension groups and unhide rows FIRST while the sheet is idle (<1s),
    // before values.batchClear triggers formula recalculation.
    if (rowNums.length > 0 && metaResp) {
      try {
        const sheetMetaList = metaResp.data?.sheets || [];
        const sheetObj = sheetMetaList.find(s => s.properties?.title === targetTab);
        if (sheetObj && sheetObj.properties?.sheetId !== undefined) {
          const sortedRows = [...rowNums].map(Number).sort((a, b) => a - b);
          const cleanupRequests = [];
          if (sortedRows.length > 1 && sheetObj.rowGroups) {
            const childStartIndex = sortedRows[1] - 1;
            const childEndIndex = sortedRows[sortedRows.length - 1];
            const matchingGroup = (sheetObj.rowGroups || []).find(
              g => g.range?.startIndex <= childStartIndex && g.range?.endIndex >= childEndIndex
            );
            if (matchingGroup) {
              cleanupRequests.push(
                {
                  deleteDimensionGroup: {
                    range: {
                      sheetId: sheetObj.properties.sheetId,
                      dimension: "ROWS",
                      startIndex: matchingGroup.range.startIndex,
                      endIndex: matchingGroup.range.endIndex,
                    },
                  },
                },
                {
                  updateDimensionProperties: {
                    range: {
                      sheetId: sheetObj.properties.sheetId,
                      dimension: "ROWS",
                      startIndex: matchingGroup.range.startIndex,
                      endIndex: matchingGroup.range.endIndex,
                    },
                    properties: { hiddenByUser: false },
                    fields: "hiddenByUser",
                  },
                }
              );
            }
          }
          for (const rNum of sortedRows) {
            cleanupRequests.push({
              updateDimensionProperties: {
                range: {
                  sheetId: sheetObj.properties.sheetId,
                  dimension: "ROWS",
                  startIndex: rNum - 1,
                  endIndex: rNum,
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
            );
          }
        }
      } catch (groupErr) {
        console.warn("⚠️ Group cleanup non-fatal warning in delete job:", groupErr.message);
      }
    }

    // 2. Clear cell data SECOND while preserving all formula columns (and restoring JobCosting row formulas when applicable)
    const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
      sheetName: targetTab,
      rowNums: validScanRows,
      isJobCosting,
      includeCopiedCol: true,
    });

    if (clearRanges.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: sheetIdClean,
          requestBody: { ranges: clearRanges },
        })
      );
    }
    if (restoreData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: restoreData,
          },
        })
      );
    }

    // Invalidate caches & record deleted row signatures briefly (15s) to avoid stale Sheets API read replicas
    // Scoped by row + client + jobName so a new job immediately created on the same blanked row is never suppressed
    const delCacheKey = `deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`;
    const prevDel = memoryCache.get(delCacheKey) || [];
    const delClientLower = String(endClientName || "").trim().toLowerCase();
    const delJobLower = String(jobName || "").trim().toLowerCase();
    const newSigs = validScanRows.map(r => `${Number(r)}:${delClientLower}:${delJobLower}`);
    const updatedDel = Array.from(new Set([...prevDel, ...newSigs]));
    memoryCache.set(delCacheKey, updatedDel, 15); // 15s TTL

    const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId));
    const sbCtx = tenantClient
      ? await resolveSupabaseSheetContext({ clientName: tenantClient, spreadsheetId: sheetIdClean }).catch(() => null)
      : null;
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
    await invalidatePmaClientCache(sheetIdClean, sbCtx?.masterSheetId || null, ["jobs", "invoices", "retainers", "cash"]);
    if (targetTab === "Confirmed" && tenantClient) {
      const legacyDelInvNos = unassignedInvoices.map((u) => u?.invoiceNo).filter(Boolean);
      if (legacyDelInvNos.length > 0 || unassignedExpenseIds.length > 0) {
        await reopenUnassignedAlertsInMemory(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          clientSheetId: sheetIdClean,
          invoiceNos: legacyDelInvNos,
          expenseIds: unassignedExpenseIds,
        }).catch(() => { });
      }
    }

    // Log activity
    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "JOBS",
      action: "JOB_DELETED",
      summary: `Deleted job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" from ${targetTab} (cleared ${validScanRows.length} row${validScanRows.length === 1 ? "" : "s"}: ${validScanRows.join(", ")})`,
      details: {
        jobName,
        endClientName,
        tabName: targetTab,
        clearedRows: validScanRows,
      }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, unassignedInvoices });
  } catch (err) {
    console.error("❌ handleDeleteDirectJob error:", err);
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: isSysAdminDel ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed deleting job."),
    });
  }
}

export async function handleMarkPipelineAlreadyConfirmed(req, res, sheets) {
  const { clientSheetId, rowNum, clientName, jobName, endClientName, updates, jobUuid } = req.body;
  if (!clientSheetId || (!rowNum && !jobUuid)) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNum" });
  }

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const parsedPRow = rowNum ? parseInt(rowNum, 10) : NaN;
  if (!jobUuid && (isNaN(parsedPRow) || parsedPRow < 2)) {
    return res.status(400).json({ success: false, error: "Invalid rowNum" });
  }

  try {
    const anchor = jobUuid
      ? await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: clientName || "",
        jobUuid,
        expectedTabName: "Pipeline",
        fallbackRowNum: !isNaN(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      })
      : null;
    const pRow = anchor?.resolved && anchor.rowNum ? anchor.rowNum : parsedPRow;
    if (!jobUuid && (isNaN(pRow) || pRow < 2)) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }

    const isSysAdmin = Boolean(
      !req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin")
    );
    const canOverrideCrm = canUserOverrideCrm(req._liveSessionUser) || Boolean(req.isSystemAuthorized);
    const allowAdminCrmOverride = Boolean((canOverrideCrm || isSysAdmin) && req.body?.crmOverride === true);
    const crmOverrideNote = String(req.body?.crmOverrideNote || "").slice(0, 300);
    const userEmail = req._liveSessionUser?.email || "PMA User";
    const userRole = req._liveSessionUser?.role || (isSysAdmin ? "Admin" : "");

    /** @type {any} */
    const directMarkConfRes = await markPipelineAlreadyConfirmedDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      rowNum: Number.isInteger(pRow) && pRow >= 2 ? pRow : null,
      originalRowNum: !isNaN(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      jobUuid: jobUuid || null,
      endClientName: endClientName || "",
      jobName: jobName || "",
      updates,
      isSysAdmin,
      canOverrideCrm,
      crmOverride: allowAdminCrmOverride,
      crmOverrideNote,
      userEmail,
      userRole,
    });
    if (directMarkConfRes?.handled) {
      const tenantClient = directMarkConfRes.clientName || clientName || "";
      await invalidatePmaClientCache(
        sheetIdClean,
        directMarkConfRes.masterSheetId || null,
        ["jobs", "retainers", "invoices", "cash"]
      ).catch(() => { });
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "JOBS",
        action: "JOB_MARKED_ALREADY_CONFIRMED",
        summary: `Marked job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" as already confirmed (Pipeline Row ${directMarkConfRes.rowNum}: Likelihood = 100%, Copied = Yes)${directMarkConfRes.crmOverrideUsed ? " (CRM override)" : ""}`,
        details: {
          jobName,
          endClientName,
          rowNum: directMarkConfRes.rowNum,
          ...(directMarkConfRes.crmOverrideUsed ? { crmOverride: true, ...(isSysAdmin ? { adminCrmOverride: true } : {}) } : {}),
        },
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, rowNum: directMarkConfRes.rowNum, jobUuid: directMarkConfRes.jobUuid });
    }
    const rowDelta = !isNaN(parsedPRow) && parsedPRow >= 2 ? pRow - parsedPRow : 0;
    let legacyCrmOverrideUsed = false;
    // Guard: Prevent manual promotion of CRM-originated pipeline deals (unless unlocked by admin)
    try {
      const codeResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Pipeline!C${pRow}`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const parentProjectCode = (codeResp.data?.values?.[0]?.[0] || "").trim();
      if (parentProjectCode) {
        let crmTool = "None";
        let crmDrives = "NA";
        try {
          const kiResp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: "KeyInfo!Q8:Q9",
              valueRenderOption: "FORMATTED_VALUE",
            })
          );
          const kiRows = kiResp.data?.values || [];
          if (kiRows[0]?.[0]) crmTool = String(kiRows[0][0]).trim();
          if (kiRows[1]?.[0]) crmDrives = String(kiRows[1][0]).trim();
        } catch (kiErr) {
          if (redisClient?.isOpen && clientName) {
            try {
              const normKey = String(clientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
              const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
              if (rawCfg) {
                const parsed = JSON.parse(rawCfg);
                if (parsed.crmTool) crmTool = parsed.crmTool;
                if (parsed.crmDrives) crmDrives = parsed.crmDrives;
              }
            } catch (e) { }
          }
        }

        if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)) {
          if (allowAdminCrmOverride) {
            legacyCrmOverrideUsed = true;
          } else {
            return res.status(400).json({
              success: false,
              error: `Cannot manually confirm a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
            });
          }
        }
      }
    } catch (crmCheckErr) {
      console.warn("⚠️ CRM check warning in handleMarkPipelineAlreadyConfirmed:", crmCheckErr.message);
    }

    let likelihoodCol = "AN";
    let copiedStatusCol = "DD";
    let isJobCosting = false;
    try {
      const pHeaderResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Pipeline!1:1",
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const rows = pHeaderResp.data?.values || [];
      isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
      const headerRow = rows[0] || [];
      const lIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s === "% likel." || s === "% likelihood" || s === "% likely" || s === "likelihood";
      });
      if (lIdx !== -1) likelihoodCol = colIndexToLetter(lIdx + 1);
      const cIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s.includes("copied") || s.includes("conf?");
      });
      if (cIdx !== -1) copiedStatusCol = colIndexToLetter(cIdx + 1);
    } catch (e) {
      console.warn("⚠️ Failed to detect pipeline header columns, falling back to AN & DD:", e.message);
    }

    const batchData = [
      {
        range: `Pipeline!${likelihoodCol}${pRow}`,
        values: [["100%"]],
      },
      {
        range: `Pipeline!${copiedStatusCol}${pRow}`,
        values: [["Yes"]],
      },
    ];

    if (Array.isArray(updates) && updates.length > 0) {
      const ALLOWED_UPDATE_COLS = new Set(["A", "B", "C", "D", "E", "F", "G", "H", "I", "K", "Q", "R", "T", "V", "AB", "AE", "AG", "AH", "AI", "AJ", "AK", "AL", "AM", "AN", "DD"]);
      for (const u of updates) {
        const match = String(u?.cellRef || "").trim().toUpperCase().match(/^([A-Z]{1,2})(\d{1,4})$/);
        const shiftedMatchRow = match ? parseInt(match[2], 10) + rowDelta : NaN;
        if (match && ALLOWED_UPDATE_COLS.has(match[1]) && shiftedMatchRow === pRow && u.value !== undefined) {
          let targetCol = match[1];
          if (isJobCosting) {
            if (targetCol === "AL") targetCol = "F";
            else if (targetCol === "AM") targetCol = "G";
            else if (targetCol === "AG") targetCol = "I";
            else if (targetCol === "AH") targetCol = "K";
          }
          const PIPE_TEXT_COLS = new Set(["A", "B", "C", "E", "H", "AB", "AE", "AI", "AJ", "AK"]);
          const safeVal = typeof u.value === "number"
            ? (PIPE_TEXT_COLS.has(targetCol) ? formatTextForSheetUserEntered(u.value) : u.value)
            : (PIPE_TEXT_COLS.has(targetCol) ? formatTextForSheetUserEntered(String(u.value)) : sanitizeFormulaInput(String(u.value)));
          batchData.push({
            range: `Pipeline!${targetCol}${pRow}`,
            values: [[safeVal]],
          });
        }
      }
    }

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: batchData,
        },
      })
    );

    const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId));
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });

    // Invalidate caches after recomputes flush
    await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "invoices", "cash"]).catch(() => { });

    // Log activity
    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "JOBS",
      action: "JOB_MARKED_ALREADY_CONFIRMED",
      summary: `Marked job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" as already confirmed (Pipeline Row ${pRow}: Likelihood = 100%, Copied = Yes)${legacyCrmOverrideUsed ? " (CRM override)" : ""}`,
      details: {
        jobName,
        endClientName,
        rowNum: pRow,
        ...(legacyCrmOverrideUsed ? { adminCrmOverride: true } : {}),
      }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ handleMarkPipelineAlreadyConfirmed error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleGetDefaultDaysToPay(req, res, sheets) {
  const { clientSheetId, masterSheetId, clientName } = req.body || {};
  let sheetIdClean = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : null;
  let masterIdClean = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;

  if (!masterIdClean && (sheetIdClean || clientName)) {
    try {
      const sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: sheetIdClean || undefined,
        clientName: clientName || "",
      }).catch(() => null);
      if (sbCtx?.masterSheetId) {
        masterIdClean = extractSheetIdFromUrl(sbCtx.masterSheetId) || sbCtx.masterSheetId;
      }
      if (!masterIdClean) {
        const { clientsArray } = await getAllClients(sheets, { isAdmin: true }, false);
        const found = clientsArray?.find(c =>
          (sheetIdClean && (extractSheetIdFromUrl(c.clientSheetId) === sheetIdClean || extractSheetIdFromUrl(c.masterSheetId) === sheetIdClean)) ||
          (clientName && c.clientName?.toLowerCase() === clientName.toLowerCase())
        );
        if (found?.masterSheetId) {
          masterIdClean = extractSheetIdFromUrl(found.masterSheetId) || found.masterSheetId;
        }
      }
    } catch (lookupErr) {
      console.warn("Could not resolve masterSheetId in handleGetDefaultDaysToPay:", lookupErr.message);
    }
  }

  try {
    const tols = await getToleranceValues(sheets, masterIdClean || sheetIdClean);
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    const defaultDays = !isNaN(b52Val) && b52Val >= 0 && b52Val <= 365 ? b52Val : 30;
    const defaultDirectCostVat = parseDefaultDirectCostVat(tols?.defaultDirectCostVat, DEFAULT_DIRECT_COST_VAT);
    const retainerInvoiceDay = parseInt(tols?.retainerInvoiceDay, 10) > 0 ? parseInt(tols.retainerInvoiceDay, 10) : 28;
    const retainerExpenseDay = parseInt(tols?.retainerExpenseDay, 10) > 0 ? parseInt(tols.retainerExpenseDay, 10) : 28;
    return res.status(200).json({
      success: true,
      defaultDaysToPay: defaultDays,
      defaultDirectCostVat,
      retainerInvoiceDay,
      retainerExpenseDay,
    });
  } catch (err) {
    return res.status(200).json({
      success: true,
      defaultDaysToPay: 30,
      defaultDirectCostVat: DEFAULT_DIRECT_COST_VAT,
      retainerInvoiceDay: 28,
      retainerExpenseDay: 28,
    });
  }
}

export async function handleTidyJobLayout(req, res, sheets) {
  const {
    clientSheetId,
    masterSheetId,
    clientName,
    tabName = "Confirmed",
    confirmedRow,
    endClientName,
    jobName,
    automationCommanderSheetId,
  } = req.body || {};

  const rawClientSheetId = clientSheetId ? unwrapSheetId(clientSheetId) : "";
  const rawMasterSheetId = masterSheetId ? unwrapSheetId(masterSheetId) : "";
  if (
    rawClientSheetId === "__INVALID_WS_TOKEN__" ||
    rawClientSheetId === "__RAW_SHEET_ID_FORBIDDEN__" ||
    rawMasterSheetId === "__INVALID_WS_TOKEN__" ||
    rawMasterSheetId === "__RAW_SHEET_ID_FORBIDDEN__"
  ) {
    return res.status(403).json({ success: false, error: "Forbidden: Invalid or unauthorized workspace reference" });
  }

  let resolvedClientSheetId = (extractSheetIdFromUrl(rawClientSheetId) || rawClientSheetId || "").trim();
  let resolvedMasterSheetId = (extractSheetIdFromUrl(rawMasterSheetId) || rawMasterSheetId || "").trim();

  if (!resolvedClientSheetId && clientName) {
    resolvedClientSheetId = (await resolveClientSheetIdByClientName(sheets, clientName).catch(() => "")) || "";
    if (!resolvedClientSheetId) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      resolvedClientSheetId = supaCtx?.clientSheetId || "";
      if (!resolvedMasterSheetId && supaCtx?.masterSheetId) {
        resolvedMasterSheetId = supaCtx.masterSheetId;
      }
    }
  }
  if (!resolvedMasterSheetId && clientName) {
    resolvedMasterSheetId = (await resolveMasterSheetIdByClientName(sheets, clientName).catch(() => "")) || "";
    if (!resolvedMasterSheetId) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      if (supaCtx?.masterSheetId) {
        resolvedMasterSheetId = supaCtx.masterSheetId;
      }
    }
  }

  if (!resolvedClientSheetId) {
    return res.status(400).json({ success: false, error: "Could not find client spreadsheet ID for this job." });
  }

  const sessionUser = req._liveSessionUser || getSessionUser(req);
  if (!req.isSystemAuthorized && !sessionUser?.isAdmin) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Admin privileges required for this action.",
    });
  }
  if (!req.isSystemAuthorized) {
    const binding = await assertSetupClientSheetBinding(sessionUser, {
      clientName: clientName || "",
      masterSheetId: resolvedMasterSheetId,
      clientSheetId: resolvedClientSheetId,
      sheets,
    });
    if (!binding.authorized) {
      return res.status(binding.status || 403).json({
        success: false,
        error: binding.error || "Forbidden",
      });
    }
  }

  const targetTab = String(tabName || "Confirmed").trim();
  if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName" });
  }

  try {
    const sheetIdClean = resolvedClientSheetId;
    const norm = (s) => String(s || "").trim().toLowerCase();
    const targetClient = norm(endClientName);
    const targetJob = norm(jobName);

    let seedRow = parseInt(confirmedRow, 10);
    if (isNaN(seedRow) || seedRow < 2) seedRow = 0;

    const tidySbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: sheetIdClean,
      clientName: clientName || "",
    }).catch(() => null);

    if (
      tidySbCtx?.clientId &&
      tidySbCtx.clientMode === "supabase" &&
      tidySbCtx.jobsMode === "relational" &&
      tidySbCtx.jobsReadMode === "relational"
    ) {
      if (tidySbCtx.sheetBridgeMode === "off") {
        return res.status(200).json({
          success: true,
          skippedBridgeOff: true,
          changed: false,
          message: "Sheet layout tidy skipped — Google Sheet Bridge is off for this client.",
        });
      }
      const [{ repackClientBridgeLayoutMap }, { pushSupabaseClientToSheet }, { getSupabaseAdmin, fetchAllPagedRows }] =
        await Promise.all([
          import("./phase8BridgeLayoutService.js"),
          import("./clientSheetBridgeService.js"),
          import("./supabaseClient.js"),
        ]);
      const supabase = getSupabaseAdmin();
      const tabType = targetTab === "Pipeline" ? "pipeline" : "confirmed";
      const { data: tabJobs, error: jobsErr } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select("id, sheet_row_num, customer_name, job_name, job_type, uneven_split")
          .eq("client_id", tidySbCtx.clientId)
          .eq("tab_type", tabType)
          .order("id", { ascending: true })
      );
      if (jobsErr) throw new Error(`Failed loading ${targetTab} jobs: ${jobsErr.message}`);

      const reqJobUuid = String(req.body?.jobUuid || "").trim();
      let matchedJob = reqJobUuid ? (tabJobs || []).find((j) => j.id === reqJobUuid) : null;
      if (!matchedJob && seedRow > 0) {
        const atSeed = (tabJobs || []).find((j) => Number(j.sheet_row_num) === seedRow);
        if (
          atSeed &&
          (!targetJob || norm(atSeed.job_name) === targetJob) &&
          (!targetClient || norm(atSeed.customer_name) === targetClient)
        ) {
          matchedJob = atSeed;
        }
      }
      if (!matchedJob && targetClient && targetJob) {
        matchedJob = (tabJobs || []).find(
          (j) => norm(j.customer_name) === targetClient && norm(j.job_name) === targetJob
        );
      }
      if (!matchedJob && targetJob) {
        matchedJob = (tabJobs || []).find((j) => norm(j.job_name) === targetJob);
      }
      if (!matchedJob) {
        return res.status(404).json({ success: false, error: "Could not locate this job in Pulse." });
      }

      let normalizedInvoiceSlots = [];
      let normalizedExpenseSlots = [];
      let invoicePlaceholderAdjustment = null;
      let expensePlaceholderAdjustment = null;
      let clearedEmptyChildRows = [];
      let didSlotNormChange = false;

      const isFixedRet =
        targetTab === "Confirmed" &&
        String(matchedJob.job_type || "").trim().toLowerCase().includes("retainer") &&
        !parseVariableRetainerTag(matchedJob.uneven_split);
      if (!isFixedRet) {
        const { data: fullMatchedJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("id", matchedJob.id)
          .eq("client_id", tidySbCtx.clientId)
          .maybeSingle();
        if (fullMatchedJob?.id) {
          const slotReconc = await reconcileAndPersistJobSlotsDirect_({
            sbCtx: tidySbCtx,
            supabase,
            tabName: targetTab,
            job: fullMatchedJob,
            normalizeKind: "both",
            repackSlots: true,
            skipCommit: true,
            skipBridgeSync: true,
            mutateProjectedGridFn: async () => ({ pruneEmptyChildRows: true }),
          }).catch(() => null);
          if (slotReconc?.handled) {
            const pRowResp = Number(slotReconc.job?.sheet_row_num) || seedRow || 2;
            const invNormR = slotReconc.normRes?.byKind?.invoice
              ? remapNormResForResponse_(slotReconc.normRes.byKind.invoice, pRowResp, 2)
              : null;
            const expNormR = slotReconc.normRes?.byKind?.expense
              ? remapNormResForResponse_(slotReconc.normRes.byKind.expense, pRowResp, 2)
              : null;
            normalizedInvoiceSlots = invNormR?.normalizedSlots || [];
            normalizedExpenseSlots = expNormR?.normalizedSlots || [];
            invoicePlaceholderAdjustment = invNormR?.placeholderAdjustment || null;
            expensePlaceholderAdjustment = expNormR?.placeholderAdjustment || null;
            clearedEmptyChildRows = slotReconc.normRes?.clearedEmptyChildRows || [];
            didSlotNormChange = Boolean(
              (slotReconc.normRes?.relocations || []).length > 0 ||
                invoicePlaceholderAdjustment ||
                expensePlaceholderAdjustment ||
                clearedEmptyChildRows.length > 0
            );
          }
        }
      }

      const repackRes = await repackClientBridgeLayoutMap(
        tidySbCtx,
        {
          tabNames: [targetTab],
          targetJobId: matchedJob.id,
          recompute: true,
          deferComparisonRecompute: true,
          autoRecordInsertOps: tidySbCtx.sheetBridgeMode === "live",
        }
      );
      if (didSlotNormChange && Number(repackRes?.repackedJobs || 0) === 0) {
        const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
        await commitDirectRelationalProjectionToEngine_(tidySbCtx, [targetTab], {
          deferComparisonRecompute: true,
        }).catch(() => { });
      }
      const changed = Number(repackRes?.repackedJobs || 0) > 0 || didSlotNormChange;
      if (tidySbCtx.sheetBridgeMode === "live" && changed) {
        const bgPush = pushSupabaseClientToSheet(tidySbCtx.clientName, {
          tabNames: [targetTab],
          waitForLockMs: 15000,
        }).catch((err) => {
          console.warn(`[workspacesJobs] Live sheet bridge sync warning (${tidySbCtx.clientName}):`, err?.message);
        });
        try {
          if (typeof waitUntil === "function") waitUntil(bgPush);
        } catch { }
      }

      const resolvedJobLabel = `${String(matchedJob.customer_name || endClientName || "").trim()} - ${String(matchedJob.job_name || jobName || "").trim()}`.replace(/^ - | - $/g, "");
      const summary = changed
        ? `Tidied sheet layout for "${resolvedJobLabel || "Job"}"`
        : `Sheet layout for "${resolvedJobLabel || "Job"}" is already tidy`;

      await invalidatePmaClientCache(
        sheetIdClean,
        resolvedMasterSheetId || tidySbCtx.masterSheetId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      if (changed) {
        logPmaActivity(sheets, {
          automationCommanderSheetId,
          clientName: tidySbCtx.clientName || clientName || "",
          category: "JOBS",
          action: "Sheet layout tidied",
          summary,
          details: {
            endClient: matchedJob.customer_name || endClientName || "",
            jobName: matchedJob.job_name || jobName || "",
            tabName: targetTab,
            jobUuid: matchedJob.id,
            sheetBridgePushed: tidySbCtx.sheetBridgeMode === "live",
          },
        }).catch((logErr) => console.error("PMA log failed:", logErr));
      }

      return res.status(200).json({
        success: true,
        changed,
        summary,
        normalizedInvoiceSlots,
        normalizedExpenseSlots,
        invoicePlaceholderAdjustment,
        expensePlaceholderAdjustment,
        clearedEmptyChildRows,
      });
    }

    let group = seedRow
      ? await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [seedRow]).catch(() => null)
      : null;

    const groupClient = norm(group?.parentRow?.[0]);
    const groupJob = norm(group?.parentRow?.[1]);
    const matchesIdentity = Boolean(
      group &&
      (!targetJob || groupJob === targetJob) &&
      (!targetClient || groupClient === targetClient)
    );

    if (!matchesIdentity && (targetJob || targetClient)) {
      const scanResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A2:B5000`,
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      );
      const rows = scanResp.data?.values || [];
      let foundRow = 0;
      for (let i = 0; i < rows.length; i++) {
        const c = norm(rows[i]?.[0]);
        const j = norm(rows[i]?.[1]);
        if (targetClient && targetJob && c === targetClient && j === targetJob) {
          foundRow = i + 2;
          break;
        }
        if (!foundRow && targetJob && j === targetJob) {
          foundRow = i + 2;
        }
      }
      if (foundRow) {
        group = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [foundRow]).catch(() => null);
      }
    }

    if (!group || !Array.isArray(group.allRowNums) || group.allRowNums.length === 0) {
      return res.status(404).json({ success: false, error: "Could not locate this job in Pulse." });
    }

    const resolvedMasterId = resolvedMasterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, clientName).catch(() => ""));
    const preloadedTolerances = resolvedMasterId
      ? await getToleranceValues(sheets, resolvedMasterId).catch(() => null)
      : null;

    const invNorm = await runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, group, "invoice", {
      masterSheetId: resolvedMasterId,
      preloadedTolerances,
      skipUngroup: true,
    });
    const expNorm = await runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, group, "expense", {
      masterSheetId: resolvedMasterId,
      preloadedTolerances,
      skipUngroup: true,
    });

    const trailingEmptyChildRows = Array.from(
      new Set([...(invNorm.clearedEmptyChildRows || []), ...(expNorm.clearedEmptyChildRows || [])])
    ).sort((a, b) => a - b);

    const allWriteData = mergeSlotBatchWrites_(invNorm.batchData, expNorm.batchData);
    const hasTrailingRowCleanup = trailingEmptyChildRows.length > 0;
    const changed = Boolean(allWriteData.length > 0 || invNorm.changed || expNorm.changed);

    const supaCtx = hasTrailingRowCleanup
      ? await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null)
      : null;
    const isSupabaseClient = supaCtx?.clientMode === "supabase";

    if (hasTrailingRowCleanup && !isSupabaseClient) {
      await ungroupTrailingEmptyProjectRows_(sheets, sheetIdClean, targetTab, trailingEmptyChildRows);
    }

    if (allWriteData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: allWriteData,
          },
        })
      );
    }

    const resolvedJobLabel = `${String(group.parentRow?.[0] || endClientName || "").trim()} - ${String(group.parentRow?.[1] || jobName || "").trim()}`.replace(/^ - | - $/g, "");
    const summary = changed
      ? `Tidied job layout for "${resolvedJobLabel || "Job"}"`
      : `Job layout for "${resolvedJobLabel || "Job"}" is already tidy`;

    const bgTasks = (async () => {
      if (hasTrailingRowCleanup && isSupabaseClient) {
        await ungroupClearedProjectRowsIfNeeded_(sheets, sheetIdClean, targetTab, trailingEmptyChildRows);
      }
      if (invNorm.relocations.length > 0 || expNorm.relocations.length > 0) {
        await Promise.all([
          invNorm.relocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, group, "invoice", invNorm.relocations)
            : Promise.resolve(),
          expNorm.relocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, group, "expense", expNorm.relocations)
            : Promise.resolve(),
        ]);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, resolvedMasterId, ["jobs", "invoices", "outgoings", "retainers", "cash"]);
      } catch (_) { }
      if (changed) {
        try {
          const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId));
          await logPmaActivity(sheets, {
            automationCommanderSheetId,
            clientName: tenantClient,
            category: "JOBS",
            action: "Job layout tidied",
            summary,
            details: {
              endClient: group.parentRow?.[0] || endClientName || "",
              jobName: group.parentRow?.[1] || jobName || "",
              tabName: targetTab,
              invoiceRelocations: invNorm.relocations.length,
              expenseRelocations: expNorm.relocations.length,
              ...(trailingEmptyChildRows.length > 0 ? { clearedEmptyChildRows: trailingEmptyChildRows } : {}),
            },
          });
        } catch (logErr) {
          console.error("PMA log failed:", logErr);
        }
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      changed,
      summary,
      normalizedInvoiceSlots: invNorm.normalizedSlots,
      normalizedExpenseSlots: expNorm.normalizedSlots,
      clearedEmptyChildRows: trailingEmptyChildRows,
    });
  } catch (err) {
    console.error("❌ handleTidyJobLayout error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
